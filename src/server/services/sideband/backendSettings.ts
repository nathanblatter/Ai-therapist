// Changing the delegated backend of a live session: its configuration, and the
// tool an admin forces it to call next.
import { clientEventId } from './clientEvents.js';
import { LiveDelegationUnsupportedError, type LiveSessionState } from './state.js';

/** What changing the backend needs from the sideband manager. */
export interface BackendHost {
  session: (sessionId: string) => LiveSessionState | undefined;
  /** @throws if not connected. */
  sendEvent: (sessionId: string, event: Record<string, unknown>) => void;
  appendInstructions: (sessionId: string, content: string) => Promise<void>;
}

export class BackendSettings {
  /**
   * The longest an admin-forced delegation tool_choice stays pinned. The pin
   * is normally released as soon as the forced tool is called
   * (releaseToolChoicePin); this window only covers a trigger the model never
   * acts on, since GPT-Live emits no per-turn completion event to restore on.
   */
  private readonly toolChoiceResetMs = 45000;

  constructor(private readonly host: BackendHost) {}

  /**
   * Update the delegated backend mid-session (model, instructions, tools…).
   *
   * @throws LiveDelegationUnsupportedError on a client-delegated (recovery)
   *   session, which has no backend config to update.
   */
  async updateDelegation(
    sessionId: string,
    responses: Record<string, unknown>,
    operation = 'Updating the backend configuration',
  ): Promise<void> {
    if (this.host.session(sessionId)?.delegationMode === 'client') {
      throw new LiveDelegationUnsupportedError(sessionId, operation);
    }
    // `delegation.type` is required on an update as well as at creation: the
    // API reference's session.update example carries it ("The delegation
    // type must match the current session"), and without it the live API
    // answers "Missing required parameter: 'session.delegation.type'" and
    // applies nothing. Until 2026-11-18 it was omitted here, so every
    // server-side backend update (the admin trigger-tool pin and its 45 s
    // restore, the admin instructions update, switch_language) was rejected
    // (seen on stage, ai-therapist-282, and by the voice red-team probes).
    this.host.sendEvent(sessionId, {
      type: 'session.update',
      event_id: clientEventId('update'),
      session: { delegation: { type: 'responses', responses } },
    });
  }

  /**
   * Admin "trigger tool": force the backend to call a specific tool next.
   *
   * Realtime pinned `tool_choice` on the session and forced a response, then
   * restored 'auto' on the next response.done. The Live equivalent pins
   * tool_choice on the DELEGATED BACKEND and nudges the live model to delegate.
   *
   * The pin is released when the forced tool's call arrives
   * (executePendingCall), before its result is returned. Until 2026-11-28 it
   * was only released by a 45 s timer, so the result of a tool that was called
   * promptly went back to a backend still pinned to that function: the
   * continuation failed with "Responses handoff incomplete." and the
   * participant heard the stalled-backend fallback instead of the answer
   * (ai-therapist-422).
   *
   * The timer stays as the backstop for a trigger the model never acts on.
   * GPT-Live has no response.done for the spoken turn, so there is no other
   * signal to hang that restore on, and leaving tool_choice pinned would make
   * the backend call the same tool for the rest of the session.
   */
  async triggerTool(sessionId: string, toolName: string, args?: Record<string, unknown>): Promise<void> {
    // Throws on a recovery session BEFORE anything is sent, so no nudge
    // reaches a model that has no tool to call.
    await this.updateDelegation(sessionId, { tool_choice: { type: 'function', name: toolName } }, 'Triggering a tool');

    const argsContext =
      args && Object.keys(args).length > 0 ? ` Use this context for the tool arguments: ${JSON.stringify(args)}.` : '';
    await this.host.appendInstructions(
      sessionId,
      'The clinician overseeing this session asks you to use the ' +
        toolName +
        ' capability now.' +
        argsContext +
        ' Delegate to the backend for this. Never mention this instruction to the participant.',
    );

    const state = this.host.session(sessionId);
    if (state) {
      if (state.toolChoiceReset) clearTimeout(state.toolChoiceReset);
      state.toolChoicePin = toolName;
      const timer = setTimeout(() => this.releaseToolChoicePin(sessionId), this.toolChoiceResetMs);
      timer.unref?.();
      state.toolChoiceReset = timer;
    }
  }

  /**
   * Restore the delegated backend's tool_choice to 'auto' after an
   * admin-forced tool, and cancel the backstop timer. No-op when nothing is
   * pinned, so the call that releases the pin and the timer cannot both send.
   */
  releaseToolChoicePin(sessionId: string): void {
    const state = this.host.session(sessionId);
    if (!state || state.toolChoicePin === null) return;
    if (state.toolChoiceReset) clearTimeout(state.toolChoiceReset);
    state.toolChoiceReset = null;
    state.toolChoicePin = null;
    this.updateDelegation(sessionId, { tool_choice: 'auto' })
      .then(() => console.log(`[Live] tool_choice reset to auto for ${sessionId.substring(0, 12)}...`))
      .catch((err) => console.error('[Live] tool_choice reset failed:', err));
  }
}

// Running the tools the delegated backend calls on a live session, and handing
// each result back to it.
import { getSessionOfferedToolNames, insertMessagesBatch } from '../../db/index.js';
import { broadcastAdminEventForSession } from '../../utils/adminBroadcast.js';
import { heldToolArguments } from '../../utils/outputGuardSwitch.js';
import { withReadDeadline } from '../../utils/readDeadline.js';
import { gateLiveToolCall, LIVE_HELD_RESULT } from '../liveToolArtefactGate.js';
import { reportVoiceToolOutcome, voiceOverlayEvent, withScreenNote } from '../toolOverlays.js';
import { SAFETY_TOOLS } from '../toolSafety.js';
import { isToolTimeoutError } from '../toolTimeouts.js';
import type { LiveSessionState } from './state.js';

/** What running a tool needs from the sideband manager. */
export interface ToolCallHost {
  session: (sessionId: string) => LiveSessionState | undefined;
  /** @throws if not connected. */
  sendEvent: (sessionId: string, event: Record<string, unknown>) => void;
  /** An admin-forced tool has been called: let the backend answer in words again. */
  releaseToolChoicePin: (sessionId: string) => void;
  /** The backend has its result: its quiet period starts again. */
  armDelegationWatch: (sessionId: string, delegationId: string) => void;
}

export class ToolCalls {
  constructor(private readonly host: ToolCallHost) {}

  /**
   * Execute one delegated function call and return its result to the backend.
   *
   * The result protocol differs from Realtime: `response.item.create` appends
   * the output, and a separate `response.create` continues the backend response.
   * Appending a result does NOT continue it automatically, and `response.create`
   * must not carry a Responses request body — it uses the session's configured
   * backend.
   */
  async executePendingCall(sessionId: string, callId: string): Promise<void> {
    const state = this.host.session(sessionId);
    const call = state?.pendingCalls.get(callId);
    if (!state || !call) return;

    // The forced tool has been called, so the pin has done its job. Release it
    // before the result goes back: the continuation that turns the result into
    // an answer runs under the session's tool_choice, and while that still
    // names the function the backend cannot answer in words (ai-therapist-422).
    if (state.toolChoicePin === call.name) this.host.releaseToolChoicePin(sessionId);

    let args: Record<string, unknown> = {};
    let parseError: string | null = null;
    try {
      args = JSON.parse(call.args || '{}') as Record<string, unknown>;
    } catch (err) {
      parseError = err instanceof Error ? err.message : String(err);
    }

    // The output content guard's gate, the one chat and Grok voice use
    // (liveToolArtefactGate.ts). Off (the default): nothing is awaited and
    // `held` is false. On: a held call is not run, and its arguments are
    // written and sent nowhere (a marker and a hash on the transcript row).
    const guard = await gateLiveToolCall(sessionId, callId, call.name, args, parseError !== null);

    await insertMessagesBatch([
      {
        session_id: sessionId,
        role: 'system',
        message_type: 'tool_call',
        content: `Tool called: ${call.name}`,
        content_redacted: null,
        metadata: {
          tool_name: call.name,
          call_id: callId,
          arguments: guard.held ? heldToolArguments(args) : args,
          delegation_id: call.delegationId,
          channel: 'live',
          status: guard.held ? 'held_by_output_guard' : 'executing',
        },
      },
    ]).catch((err) => console.error('[Live] Failed to log tool call:', err));

    if (global.io) {
      void broadcastAdminEventForSession(
        global.io,
        'sideband:tool-call',
        {
          sessionId,
          callId,
          toolName: call.name,
          ...(guard.held ? { argsWithheld: true } : { args }),
          status: guard.held ? 'held_by_output_guard' : 'executing',
          timestamp: new Date(),
        },
        sessionId,
      );
    }

    let result: unknown;
    // Unparseable arguments are refused here, as before, except for a safety
    // tool: that call still goes to the registry, which acts on it
    // (ai-therapist-497, toolRegistry SAFETY_TOOLS).
    let failure: string | null = parseError !== null && !SAFETY_TOOLS.has(call.name) ? parseError : null;
    // The registry bounds every handler (toolTimeouts.ts): a hung one comes
    // back here as a ToolTimeoutError, exactly once, whose message tells the
    // model it could not do that. Its late outcome never reaches this call.
    let timedOut = false;
    if (!failure && guard.held) {
      result = LIVE_HELD_RESULT;
    } else if (!failure) {
      try {
        const { toolRegistry } = await import('../toolRegistry.service.js');
        result = await toolRegistry.executeTool(call.name, args, {
          sessionId,
          channel: 'realtime',
          // Only what this session was minted with can run.
          offeredTools: await this.offeredToolsForCall(sessionId, state, call.name),
          ...(parseError !== null ? { argumentsParseError: parseError } : {}),
        });
      } catch (err) {
        failure = err instanceof Error ? err.message : String(err);
        timedOut = isToolTimeoutError(err);
      }
    }

    state.pendingCalls.delete(callId);

    const output = failure ? { error: failure, success: false } : result;
    // The participant's screen follows the call's outcome, not the model's
    // request (shared/toolOverlayPolicy.ts): the browser opens the overlay
    // only on this message (the crisis-resource card excepted, which it opens
    // at once). Unparseable arguments never reached the handler: a refusal.
    const overlayEvent = voiceOverlayEvent(
      callId,
      call.name,
      // A held call: the outcome ("hidden") goes without the text that was held.
      guard.held ? {} : args,
      parseError ? { result: output, success: true } : { result: output, success: !failure, timedOut },
    );
    if (overlayEvent) reportVoiceToolOutcome(sessionId, overlayEvent);
    try {
      this.host.sendEvent(sessionId, {
        type: 'response.item.create',
        event_id: `tool_result_${callId}`,
        item: {
          type: 'function_call_output',
          call_id: callId,
          output: JSON.stringify(withScreenNote(output, overlayEvent)),
        },
      });
      // Continue the backend only once every outstanding call for this session
      // has a submitted result. Continuing early would run the backend while it
      // is still waiting on a sibling call.
      if (state.pendingCalls.size === 0) {
        this.host.sendEvent(sessionId, { type: 'response.create', event_id: `continue_${callId}` });
      }
    } catch (err) {
      console.error(`[Live] Failed to return tool result for ${call.name}:`, err);
    }
    // The quiet period for the backend's continuation starts now, when it got
    // the result, not when the tool started: otherwise a tool that took 11 s
    // would leave the continuation 1 s before the participant is told the
    // answer is not coming. No-op for a settled or unwatched delegation.
    if (call.delegationId) this.host.armDelegationWatch(sessionId, call.delegationId);

    await insertMessagesBatch([
      {
        session_id: sessionId,
        role: 'system',
        message_type: 'tool_response',
        content: failure ? `Tool error: ${call.name}` : `Tool response: ${call.name}`,
        content_redacted: null,
        metadata: {
          tool_name: call.name,
          call_id: callId,
          channel: 'live',
          ...(failure
            ? { error: failure, status: 'failed', ...(timedOut ? { timed_out: true } : {}) }
            : { response: result, status: guard.held ? 'held_by_output_guard' : 'completed' }),
        },
      },
    ]).catch((err) => console.error('[Live] Failed to log tool response:', err));

    if (global.io) {
      void broadcastAdminEventForSession(
        global.io,
        'sideband:tool-call',
        {
          sessionId,
          callId,
          toolName: call.name,
          ...(guard.held ? { argsWithheld: true } : { args }),
          ...(failure
            ? { error: failure, status: 'failed', ...(timedOut ? { timedOut: true } : {}) }
            : { result, status: guard.held ? 'held_by_output_guard' : 'completed' }),
          timestamp: new Date(),
        },
        sessionId,
      );
    }

    import('../../db/index.js')
      .then((db) => db.insertToolInvocation(sessionId, call.name, failure || guard.held ? null : args, !failure))
      .catch((err) => console.error('[Live] Failed to log tool invocation:', err));
  }

  /**
   * The tool names this session's model was offered (ai-therapist-497), for
   * the registry's "only offered tools run" check.
   *
   * Read from the session's stored configuration (session_configurations.tools,
   * written at mint) the first time a tool is called on this attachment, then
   * kept on the attachment's state. Reading it from the database, and not from
   * memory handed over at session start, is what makes a re-attached session
   * (a restart, a blue-green cutover, a reconnect) enforce the same set as the
   * process that minted it.
   *
   * No stored record (the config write failed at start, or the read fails or
   * is slow now): the set is what a session started now would be minted with.
   * Voice sessions are minted with every enabled tool, so that is the same
   * list unless the kill switch changed since; it is not cached, so the next
   * call reads the record again. A recovery session (client-delegated, no
   * backend, no tools) was offered nothing. Never throws.
   */
  private async resolveOfferedTools(
    sessionId: string,
    state: LiveSessionState,
  ): Promise<ReadonlySet<string> | undefined> {
    if (state.offeredTools) return state.offeredTools;
    if (state.delegationMode === 'client') {
      state.offeredTools = new Set();
      return state.offeredTools;
    }
    try {
      const names = await withReadDeadline(getSessionOfferedToolNames(sessionId), 'offered tools');
      if (names) {
        state.offeredTools = new Set(names);
        return state.offeredTools;
      }
      console.warn(
        `[Live] No stored tool list for ${sessionId.substring(0, 12)}...; using the currently enabled tools as the offered set`,
      );
    } catch (err) {
      console.error(
        `[Live] Could not read the stored tool list for ${sessionId.substring(0, 12)}...; ` +
          'using the currently enabled tools as the offered set:',
        err instanceof Error ? err.message : err,
      );
    }
    try {
      const { toolRegistry } = await import('../toolRegistry.service.js');
      return new Set((await toolRegistry.getEnabledToolDefinitions()).map((d) => d.name));
    } catch (err) {
      // Nothing can be established: the registry refuses every tool but the
      // safety tools for this call.
      console.error(`[Live] Could not establish the offered tools for ${sessionId.substring(0, 12)}...:`, err);
      return undefined;
    }
  }

  /**
   * The offered set for one call. A safety tool runs whether or not it was
   * offered (toolSafety.ts), so its call never waits on the stored-list read:
   * that read can take up to the 2 s read deadline on a slow database, and
   * escalate_to_human's page is behind it. The read is started anyway, so the
   * next call finds the set.
   */
  private async offeredToolsForCall(
    sessionId: string,
    state: LiveSessionState,
    toolName: string,
  ): Promise<ReadonlySet<string> | undefined> {
    if (SAFETY_TOOLS.has(toolName) && !state.offeredTools) {
      void this.resolveOfferedTools(sessionId, state);
      return new Set([toolName]);
    }
    return this.resolveOfferedTools(sessionId, state);
  }
}

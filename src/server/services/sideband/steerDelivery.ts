// Delivering clinical steers and other appends to a live call: capped, sent again
// if the vendor rejects one, and followed up if the model goes silent after it.
import { insertMessagesBatch } from '../../db/index.js';
import { broadcastAdminEventForSession } from '../../utils/adminBroadcast.js';
import { noteLiveOpeningCrisis } from '../liveOpening.service.js';
import { noteClinicalSteer } from '../videoPrototype.service.js';
import { clientEventId } from './clientEvents.js';
import { type LiveSessionState } from './state.js';
import {
  CLINICAL_STEER_MARKER,
  LIVE_STEER_KEEP_SPEAKING,
  LIVE_STEER_RESUME_COMMENTARY,
  STEER_RESUME_CHECK_MS,
  STEER_REPLY_OWED_WINDOW_MS,
  STEER_INTERRUPT_TAIL_MS,
  STEER_PARTICIPANT_TALKING_MS,
  STEER_TALKING_RECHECK_MS,
  STEER_TALKING_CEILING_MS,
  STEER_UNRESOLVED_AFTER_MS,
  clinicalSteerKind,
  LIVE_APPEND_MAX_CHARS,
  CLINICAL_STEER_MAX_CHARS,
  fitClinicalSteer,
  truncateForAppend,
} from './steers.js';

/** What steer delivery needs from the sideband manager. */
export interface SteerHost {
  session: (sessionId: string) => LiveSessionState | undefined;
  isConnected: (sessionId: string) => boolean;
  /** @throws if not connected. */
  sendEvent: (sessionId: string, event: Record<string, unknown>) => void;
}

export class SteerDelivery {
  /**
   * Clinical steers sent longer than LIVE_APPEND_MAX_CHARS and not yet
   * acknowledged, by event id: if the vendor rejects one, it is sent again
   * fitted to that cap (resendRejectedSteer). Entries go on acknowledgement,
   * on the error, or after a minute.
   */
  private oversizeSteers = new Map<
    string,
    { sessionId: string; content: string; delegationId: string | null; sentAt: number }
  >();

  constructor(private readonly host: SteerHost) {}

  /** The vendor accepted this append: nothing to resend. */
  acknowledged(clientEventId: string): void {
    this.oversizeSteers.delete(clientEventId);
  }

  /**
   * Append trusted application instructions. This is the GPT-Live equivalent of
   * the Realtime `conversation.item.create` + `role: 'system'` steer, and it is
   * how crisis steering reaches the model.
   *
   * Content is capped at 500 tokens by the API. The cap is enforced here on
   * characters rather than risking a rejected event — dropping a crisis steer
   * because it ran three words long is not an acceptable failure mode. A
   * clinical steer has its own, measured cap (CLINICAL_STEER_MAX_CHARS); one
   * sent longer than the generic cap is remembered until acknowledged, so a
   * rejection can be answered (resendRejectedSteer).
   */
  async appendInstructions(sessionId: string, content: string, delegationId: string | null = null): Promise<void> {
    const clinical = content.startsWith(CLINICAL_STEER_MARKER);
    const sent = truncateForAppend(content, clinical ? CLINICAL_STEER_MAX_CHARS : LIVE_APPEND_MAX_CHARS);
    const eventId = clientEventId('instr');
    try {
      this.host.sendEvent(sessionId, {
        type: 'session.instructions.append',
        event_id: eventId,
        delegation_id: delegationId,
        content: sent,
      });
    } finally {
      // Video prototype (stage only): a clinical steer ends a camera grant on
      // this call, whether or not the steer could be sent. After the send,
      // synchronous, never throws; a Map lookup that misses on every call
      // outside the prototype.
      if (clinical) noteClinicalSteer(sessionId);
    }
    if (clinical && sent.length > LIVE_APPEND_MAX_CHARS) {
      const now = Date.now();
      for (const [id, entry] of this.oversizeSteers) {
        if (now - entry.sentAt > 60_000) this.oversizeSteers.delete(id);
      }
      this.oversizeSteers.set(eventId, { sessionId, content: sent, delegationId, sentAt: now });
    }
    // Every clinical steer passes through here (tryInject and injectMessage);
    // the delegation watchdog stands down for a risk steer and waits one
    // period for any other (see delegationFallback). Only once it was sent:
    // sendEvent throws on a closed socket, and a steer that never left must
    // not hold back a fallback.
    const steered = this.host.session(sessionId);
    const kind = clinicalSteerKind(content);
    if (steered && kind === 'risk') steered.lastRiskSteerAt = Date.now();
    else if (steered && kind) steered.lastOtherSteerAt = Date.now();
    // A risk steer owns the next words: the opening watchdog stands down.
    if (kind === 'risk') noteLiveOpeningCrisis(sessionId);
  }

  /**
   * The vendor answered a clinical steer longer than LIVE_APPEND_MAX_CHARS with
   * an error: assume it was over the token limit (nothing of a rejected append
   * reaches the model) and send it once more, fitted to the generic cap at
   * sentence boundaries with every safety sentence kept (fitClinicalSteer).
   * Logged loudly: it means CLINICAL_STEER_MAX_CHARS is too high. Never throws.
   *
   * Not for `context_injection_incomplete`: that is what the API returns for
   * every append still pending when the session closes ("Closing the session
   * returns errors for appends that are still pending"; seen in production
   * after a content-filter stop, docs/gpt-live.md). A long steer stays pending
   * longest, so treating that as a rejection would resend into a closing
   * session and log a false "too high" that invites lowering the cap.
   */
  resendRejectedSteer(sessionId: string, clientEventIdOfError: string | undefined, code: string | undefined): void {
    if (!clientEventIdOfError) return;
    const rejected = this.oversizeSteers.get(clientEventIdOfError);
    if (!rejected || rejected.sessionId !== sessionId) return;
    this.oversizeSteers.delete(clientEventIdOfError);
    if (code === 'context_injection_incomplete') return;
    const tail = ` ${LIVE_STEER_KEEP_SPEAKING}`;
    const body = rejected.content.endsWith(tail) ? rejected.content.slice(0, -tail.length) : rejected.content;
    const fitted = rejected.content.endsWith(tail)
      ? `${fitClinicalSteer(body, LIVE_APPEND_MAX_CHARS - tail.length)}${tail}`
      : fitClinicalSteer(body, LIVE_APPEND_MAX_CHARS);
    console.error(
      `[Live] CLINICAL STEER REJECTED (${code ?? 'no code'}) at ${rejected.content.length} characters for ${sessionId.substring(0, 12)}...; ` +
        `sending it again at ${fitted.length} (safety sentences kept). CLINICAL_STEER_MAX_CHARS is too high.`,
    );
    try {
      this.host.sendEvent(sessionId, {
        type: 'session.instructions.append',
        event_id: clientEventId('instr'),
        delegation_id: rejected.delegationId,
        content: fitted,
      });
    } catch (err) {
      console.error(`[Live] Resending the rejected steer failed for ${sessionId.substring(0, 12)}...:`, err);
    }
  }

  /** Append quiet factual context the model can use but should not announce. */
  async appendThinking(sessionId: string, content: string, delegationId: string | null = null): Promise<void> {
    this.host.sendEvent(sessionId, {
      type: 'session.thinking.append',
      event_id: clientEventId('think'),
      delegation_id: delegationId,
      content: truncateForAppend(content),
    });
  }

  /** Append a verified result the model should say aloud (it may paraphrase). */
  async appendCommentary(sessionId: string, content: string, delegationId: string | null = null): Promise<void> {
    this.host.sendEvent(sessionId, {
      type: 'session.commentary.append',
      event_id: clientEventId('comm'),
      delegation_id: delegationId,
      content: truncateForAppend(content),
    });
  }

  /**
   * After a clinical steer, make sure the assistant is not left silent
   * (ai-therapist-313; see LIVE_STEER_KEEP_SPEAKING). Armed only when a reply
   * was owed at the moment the steer landed: the assistant was speaking, or
   * the participant had just finished. A steer that arrives while the
   * assistant is quietly listening must not make it talk over the participant.
   *
   * One chain of checks per session: the first prompt is due
   * STEER_RESUME_CHECK_MS[0] after the steer, each later one the listed gap
   * after the prompt before it, and STEER_UNRESOLVED_AFTER_MS after the last
   * the silence is recorded as unresolved. Chained, not armed all at once, so
   * a prompt that had to wait for the participant to finish is not followed
   * by the next one a moment later.
   */
  armSteerResume(sessionId: string, text: string): void {
    const state = this.host.session(sessionId);
    if (!state || !text.startsWith(CLINICAL_STEER_MARKER)) return;
    const steeredAt = Date.now();
    const lastActivity = Math.max(state.lastAssistantDeltaAt, state.lastUserDeltaAt);
    if (lastActivity === 0 || steeredAt - lastActivity > STEER_REPLY_OWED_WINDOW_MS) return;
    // One watch per session at a time: a second steer restarts it.
    this.scheduleSteerCheck(state, STEER_RESUME_CHECK_MS[0], () =>
      this.resumeAfterSteer(sessionId, { steeredAt, attempt: 1, prompts: 0, waitingSince: 0 }),
    );
  }

  /** Replace the session's pending steer check (there is at most one). */
  private scheduleSteerCheck(state: LiveSessionState, delayMs: number, check: () => Promise<void>): void {
    state.steerResumeTimers.forEach((t) => clearTimeout(t));
    const timer = setTimeout(() => {
      state.steerResumeTimers = [];
      void check();
    }, delayMs);
    timer.unref?.();
    state.steerResumeTimers = [timer];
  }

  private async resumeAfterSteer(
    sessionId: string,
    watch: {
      steeredAt: number;
      /** 1-based prompt this check would send; past the last it is the unresolved check. */
      attempt: number;
      /** Prompts actually sent so far. */
      prompts: number;
      /** When this check first found the participant talking (0 = it has not). */
      waitingSince: number;
    },
  ): Promise<void> {
    const state = this.host.session(sessionId);
    if (!state || state.finalized || !this.host.isConnected(sessionId)) return;
    // The assistant has spoken since the steer: nothing to do, and no later
    // check either. "Since" starts after a short tail: the last fragments of
    // the interrupted sentence still arrive for a moment after the append,
    // and counting them as "carried on" is how a reply cut at "It sounds"
    // was left unprompted in the first measured run of this watch.
    if (state.lastAssistantDeltaAt > watch.steeredAt + STEER_INTERRUPT_TAIL_MS) return;

    const now = Date.now();
    const short = sessionId.substring(0, 12);
    const again = (delayMs: number, next: typeof watch) =>
      this.scheduleSteerCheck(state, delayMs, () => this.resumeAfterSteer(sessionId, next));
    const gapAfter = (attempt: number) =>
      attempt < STEER_RESUME_CHECK_MS.length
        ? STEER_RESUME_CHECK_MS[attempt] - STEER_RESUME_CHECK_MS[attempt - 1]
        : STEER_UNRESOLVED_AFTER_MS;

    const last = watch.attempt > STEER_RESUME_CHECK_MS.length;

    // The participant is talking: the assistant should be listening. Look
    // again shortly instead of giving this check up; after the ceiling they
    // are not waiting on a reply, so this prompt is skipped and the chain
    // moves on (a later check still sees a model that never answered). At
    // the final check a participant still holding the floor ends the watch
    // with nothing recorded: an assistant that is listening is not silent.
    if (now - state.lastUserDeltaAt < STEER_PARTICIPANT_TALKING_MS) {
      const waitingSince = watch.waitingSince || now;
      if (now - waitingSince < STEER_TALKING_CEILING_MS) {
        again(STEER_TALKING_RECHECK_MS, { ...watch, waitingSince });
      } else if (!last) {
        again(gapAfter(watch.attempt), { ...watch, attempt: watch.attempt + 1, waitingSince: 0 });
      }
      return;
    }

    if (last) {
      await this.recordSteerSilenceUnresolved(sessionId, now - watch.steeredAt, watch.prompts);
      return;
    }

    const afterMs = now - watch.steeredAt;
    let sent = false;
    try {
      console.warn(
        `[Live] SILENT AFTER STEER for ${short}...: no assistant speech ${afterMs} ms after a clinical steer; ` +
          `telling the model to speak (attempt ${watch.attempt}/${STEER_RESUME_CHECK_MS.length}).`,
      );
      await this.appendCommentary(sessionId, LIVE_STEER_RESUME_COMMENTARY);
      sent = true;
      if (global.io) {
        void broadcastAdminEventForSession(
          global.io,
          'live:steer-silent',
          { sessionId, attempt: watch.attempt, afterMs, timestamp: new Date() },
          sessionId,
        );
      }
    } catch (err) {
      console.error(`[Live] Could not resume ${short}... after a steer:`, err);
    }
    // The state may have been replaced while the append was awaited (a
    // reconnect builds a fresh one and clears this one's timers).
    if (this.host.session(sessionId) !== state) return;
    again(gapAfter(watch.attempt), {
      steeredAt: watch.steeredAt,
      attempt: watch.attempt + 1,
      prompts: watch.prompts + (sent ? 1 : 0),
      waitingSince: 0,
    });
  }

  /**
   * The prompts did not bring the assistant back: the participant has now
   * heard nothing since a clinical steer cut its reply. Nothing further is
   * sent to the model (no approved wording exists for a third prompt, and the
   * two sent did not work); it is made visible instead: an error log, an
   * admin broadcast, and a system row in the session's messages, which is
   * where staff reading the session see it. Numbers only. Never throws.
   */
  private async recordSteerSilenceUnresolved(sessionId: string, afterMs: number, prompts: number): Promise<void> {
    const short = sessionId.substring(0, 12);
    console.error(
      `[Live] STEER SILENCE UNRESOLVED for ${short}...: no assistant speech ${afterMs} ms after a clinical steer ` +
        `(${prompts} prompt(s) sent).`,
    );
    if (global.io) {
      void broadcastAdminEventForSession(
        global.io,
        'live:steer-unresolved',
        { sessionId, afterMs, prompts, timestamp: new Date() },
        sessionId,
      );
    }
    const note = `No assistant speech ${Math.round(afterMs / 1000)} s after a clinical steer (${prompts} prompt(s) to speak sent)`;
    await insertMessagesBatch([
      {
        session_id: sessionId,
        role: 'system',
        message_type: 'system',
        content: note,
        content_redacted: note,
        metadata: { source: 'live-steer-unresolved', channel: 'live', afterMs, prompts },
      },
    ]).catch((err) => console.error(`[Live] Could not record the unresolved steer silence for ${short}...:`, err));
  }
}

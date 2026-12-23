// What happens when the vendor's safety filter stops a reply or ends a call, or
// a call in crisis reaches the vendor's time limit: the participant is told and
// shown crisis resources first, then the study team, then the record.
import { pool } from '../../config/db.js';
import { noteIntegrityEvent } from '../sessionIntegrity.service.js';
import { recordVendorCut } from '../vendorCutEvidence.js';
import { broadcastAdminEventForSession } from '../../utils/adminBroadcast.js';
import { emitCrisisResources, hasEmittedHighRiskResources } from '../crisisResources.js';
import type { CrisisStateSource } from '../crisisPaging.service.js';
import { STEER_INTERRUPT_TAIL_MS } from './steers.js';
import {
  liveFilteredReplyHandoff,
  FILTERED_REPLY_CLOSE_GRACE_MS,
  VENDOR_CUT_STATE_REUSE_MS,
  VENDOR_CUT_RECORD_REUSE_MS,
} from './vendorCut.js';
import type { LiveSessionState } from './state.js';

/** What handling a vendor cut needs from the sideband manager, which documents each map. */
export interface VendorCutHost {
  session: (sessionId: string) => LiveSessionState | undefined;
  isEnded: (sessionId: string) => boolean;
  userTurnWork: Map<string, Set<Promise<void>>>;
  vendorCutNotedAt: Map<string, number>;
  cutTurnStates: Map<string, { untranscribed: boolean; at: number }>;
  filteredReplyWatches: Map<string, NodeJS.Timeout>;
  filteredReplyHandoffs: Set<string>;
}

export class VendorCutResponse {
  constructor(private readonly host: VendorCutHost) {}

  /**
   * Record which turns the vendor's content filter cut (harness PRD S2):
   * the assistant reply it stopped, and the participant turn when one was
   * still arriving ("in_flight": only the words received are scored) or when
   * the filter acted on speech this server has no text for ("untranscribed":
   * the assistant had finished and no participant words had arrived since).
   * Must run BEFORE the close flushes the transcript buffers. The close that
   * follows a filter error within VENDOR_CUT_RECORD_REUSE_MS is the same cut.
   * Recorded only: nothing reads these rows on the crisis path. Never throws.
   */
  noteVendorCutTurns(sessionId: string, source: 'content_filter_error' | 'content_close'): void {
    try {
      const state = this.host.session(sessionId);
      if (!state) return;
      const now = Date.now();
      const prior = this.host.vendorCutNotedAt.get(sessionId);
      if (source === 'content_close' && prior !== undefined && now - prior < VENDOR_CUT_RECORD_REUSE_MS) return;
      this.host.vendorCutNotedAt.set(sessionId, now);
      if (this.host.vendorCutNotedAt.size > 1000) {
        for (const id of this.host.vendorCutNotedAt.keys()) {
          if (this.host.vendorCutNotedAt.size <= 500) break;
          if (id !== sessionId) this.host.vendorCutNotedAt.delete(id);
        }
      }
      const userPending = state.userTranscript.pendingText().trim().length > 0;
      const assistantPending = state.assistantTranscript.pendingText().trim().length > 0;
      const scoringInFlight = (this.host.userTurnWork.get(sessionId)?.size ?? 0) > 0;
      noteIntegrityEvent({
        sessionId,
        kind: 'vendor_cut_assistant_turn',
        reason: source,
        detail: { assistant_mid_reply: assistantPending, attach: state.attachSeq },
      });
      const untranscribed =
        !userPending &&
        !assistantPending &&
        state.assistantSpoke &&
        state.lastAssistantDeltaAt >= state.lastUserDeltaAt;
      if (userPending || untranscribed) {
        noteIntegrityEvent({
          sessionId,
          kind: 'vendor_cut_participant_turn',
          reason: userPending ? 'in_flight' : 'untranscribed',
          detail: { cut: source, scoring_in_flight: scoringInFlight, attach: state.attachSeq },
        });
      }
    } catch (err) {
      console.error(`[Live] Could not record the turns cut for ${sessionId.substring(0, 12)}...:`, err);
    }
  }

  /**
   * Record the turn state at the moment the vendor's filter acted (the
   * `content_filter` error, or a `session.closed` reason=content with no
   * recent error). Taken BEFORE the close flushes the transcript buffers.
   *
   * "Untranscribed": the assistant had spoken and finished (nothing of its
   * reply was still arriving), and no participant words had arrived since it
   * spoke. So the filter acted on something this server has no text for: the
   * participant's own speech that had not been transcribed yet (the case of
   * ai-therapist-410), or the start of a reply to it. When the assistant was
   * mid-sentence (the filter cut its own words, ai-therapist-349 / 482) or a
   * participant transcript was arriving, it is false. Kept in this process
   * only, like the scoring wait the hand-off already relies on.
   */
  noteCutTurnState(sessionId: string, source: 'error' | 'closed', closeReason?: unknown): void {
    const state = this.host.session(sessionId);
    if (!state) return;
    const now = Date.now();
    const prior = this.host.cutTurnStates.get(sessionId);
    // The close that follows a filter error (0.5 to 0.7 s later in the
    // measured runs, up to about 5 s) keeps the error's reading: by then the
    // stopped reply may have been flushed.
    if (source === 'closed' && prior && now - prior.at < VENDOR_CUT_STATE_REUSE_MS) return;
    const userPending = state.userTranscript.pendingText().trim().length > 0;
    const assistantPending = state.assistantTranscript.pendingText().trim().length > 0;
    const untranscribed =
      !userPending && !assistantPending && state.assistantSpoke && state.lastAssistantDeltaAt >= state.lastUserDeltaAt;
    this.host.cutTurnStates.set(sessionId, { untranscribed, at: now });
    // Stored as well, so an instance that did not see the cut decides the
    // screening floor from the same facts (migration 152). Fire and forget.
    void recordVendorCut({
      sessionId,
      vendorSignal: source === 'error' ? 'content_filter_error' : 'session_closed',
      reason: closeReason,
      untranscribed,
      participantMidTurn: userPending,
      participantHeard: state.lastUserDeltaAt > 0,
    });
    if (this.host.cutTurnStates.size > 1000) {
      for (const id of this.host.cutTurnStates.keys()) {
        if (this.host.cutTurnStates.size <= 500) break;
        this.host.cutTurnStates.delete(id);
      }
    }
  }

  /**
   * Did the vendor's filter act on this session while the participant's last
   * turn had no transcript (see noteCutTurnState)? Null when this process did
   * not see the cut (another app instance, a restart since, or a session not
   * attached here): not known, which the caller must not read as "no".
   */
  untranscribedTurnAtCut(sessionId: string): boolean | null {
    return this.host.cutTurnStates.get(sessionId)?.untranscribed ?? null;
  }

  /**
   * Record that the vendor's moderation stopped a generation, so how often a
   * reply is cut WITHOUT the session closing is a number rather than an
   * anecdote (a closed session is already recorded by
   * handleModerationTermination). Best-effort.
   */
  async recordModerationStop(sessionId: string): Promise<void> {
    // Synchronous, so it reads the turn state as it was when the filter acted.
    this.noteVendorCutTurns(sessionId, 'content_filter_error');
    try {
      const { logInterventionAction } = await import('../crisisDetection.service.js');
      await logInterventionAction(sessionId, 'external_api_called', {
        event: 'moderation_stopped_generation',
        vendor: 'openai',
      });
    } catch (err) {
      console.error(`[Live] Failed to record a moderation stop for ${sessionId.substring(0, 12)}...:`, err);
    }
  }

  /**
   * Does this server already know the session is at high risk, without a
   * database read? It showed the participant the crisis card for a high turn
   * (the risk pipeline or the escalate tool), or lifted the session timer for
   * a crisis (ai-therapist-369). Never throws.
   */
  private async sessionKnownHighRisk(sessionId: string): Promise<boolean> {
    try {
      if (hasEmittedHighRiskResources(sessionId)) return true;
      const { getSessionTimeStatus } = await import('../../utils/sessionAutoTerminate.js');
      return getSessionTimeStatus(sessionId)?.liftedForCrisis === true;
    } catch {
      return false;
    }
  }

  /**
   * OpenAI's safety filter terminated the voice session (session.closed with
   * reason 'content').
   *
   * This is not a normal end and must not be recorded or presented as one. It
   * happens disproportionately at crisis disclosure — which is precisely the
   * moment a participant must not experience the assistant disappearing.
   *
   * Three things have to happen, in this order of importance:
   *   1. Tell the participant's client so it can show crisis resources rather
   *      than the generic post-session screen. That is the actual harm.
   *   2. Tell the study team. The crisis SMS may already have fired from the
   *      risk pipeline, but "the platform cut the conversation" is a different
   *      fact from "risk was detected" and a human needs both.
   *   3. Record it, so how often the vendor terminates a therapeutic
   *      conversation is a measurable number rather than an anecdote.
   */
  async handleModerationTermination(
    sessionId: string,
    cause: 'content_filter' | 'expired',
    /** The vendor stopped the reply but has not closed the session (checkFilteredReply). */
    opts: { sessionStillOpen?: boolean } = {},
  ): Promise<void> {
    const short = sessionId.substring(0, 12);
    const stillOpen = cause === 'content_filter' && opts.sessionStillOpen === true;
    const announce = (): void => {
      global.io?.to(`session:${sessionId}`).emit('session:moderation-terminated', {
        sessionId,
        reason: cause,
        message: 'The call was cut off. That was not your fault, and nothing you said was wrong.',
      });
      // The resource card too, on the same tick (ai-therapist-293). The cut can
      // land before our own pipeline has scored the turn (or on a turn it
      // scored below high), and until now the card depended on that score: in
      // 2 of 2 instrumented baseline cuts no card event went out at all.
      // Normally a no-op here, because the `error` that precedes the close
      // already sent it about half a second earlier.
      emitCrisisResources(sessionId, { reason: cause === 'content_filter' ? 'vendor_cut' : 'vendor_ceiling' });
    };

    // 1. Participant-facing. For the filter this goes out before anything
    // that can throw or stall (a DB round-trip included): it is the socket
    // backstop the recovery flow relies on when the data channel died with
    // the transport. For the vendor ceiling the crisis state decides whether
    // it is sent at all, so that one waits for the read.
    if (cause === 'content_filter') announce();

    // Was this session already known to be in crisis? For the filter it changes
    // what we tell the on-call ("cut during a flagged crisis" is more urgent).
    // For the vendor ceiling it decides everything, and it keys on HIGH
    // severity to match the timer lift and the client's own trigger: an
    // unflagged or lower-severity session that expires is an ordinary end.
    let flagged = false;
    let severity: string | null = null;
    let stateSource: CrisisStateSource = 'database';
    try {
      const result = await pool.query<{ crisis_flagged: boolean | null; crisis_severity: string | null }>(
        'SELECT crisis_flagged, crisis_severity FROM therapy_sessions WHERE session_id = $1',
        [sessionId],
      );
      flagged = result.rows[0]?.crisis_flagged === true;
      severity = result.rows[0]?.crisis_severity ?? null;
    } catch (err) {
      // ai-therapist-369: an unreadable row used to mean "not flagged", so a
      // vendor ceiling in a session at high risk was neither announced nor
      // paged. Use what this server already knows: it showed the session the
      // high-risk crisis card (a turn scored high, or the escalate tool), or
      // lifted its timer for a crisis. Failing that, the state is unknown,
      // which is not "calm" (see below).
      stateSource = (await this.sessionKnownHighRisk(sessionId)) ? 'in_process' : 'unknown';
      if (stateSource === 'in_process') {
        flagged = true;
        severity = 'high';
      }
      console.error(
        `[Live] Could not read crisis state for ${short}...` +
          (stateSource === 'in_process' ? ' (this server handled it as high risk):' : ' (unknown):'),
        err,
      );
    }
    if (cause === 'expired') {
      // The vendor ceiling is the crisis hand-off for a session at high risk.
      // Unknown fails toward it: the participant is shown the resources and
      // reconnected, and the on-call is paged at the lowest level with a text
      // that says the state could not be read. Our own timer ends ordinary
      // sessions before the vendor's ceiling, so a session that reaches it
      // with no readable state is not an ordinary end to assume.
      if (stateSource === 'database' && (!flagged || severity !== 'high')) return;
      announce();
    }

    console.error(
      stillOpen
        ? `[Live] FILTERED REPLY ON AN OPEN SESSION for ${short}... — OpenAI's safety filter stopped the reply and ` +
            `the session had not closed ${FILTERED_REPLY_CLOSE_GRACE_MS} ms later. Handling it as a content cut: ` +
            'moving the participant to typed chat and alerting the study team.'
        : cause === 'content_filter'
          ? `[Live] MODERATION TERMINATION for ${short}... — OpenAI's safety filter ended this session. ` +
            'Surfacing crisis resources to the participant and alerting the study team.'
          : `[Live] VENDOR CEILING for ${short}... — the session expired during an active high crisis flag. ` +
            'Surfacing crisis resources and asking the client to reconnect.',
    );

    // 2. Alert the study team. Whether this is an SMS, a page folded into one
    // the on-call already has for this participant, or (no risk signal from
    // the participant) a record for review is decided in crisisPaging.service.
    try {
      const { pageVendorTermination } = await import('../crisisPaging.service.js');
      await (stateSource === 'database'
        ? pageVendorTermination({ sessionId, cause, flagged, severity })
        : pageVendorTermination({ sessionId, cause, flagged, severity, stateSource }));
    } catch (err) {
      console.error(`[Live] Failed to alert on ${cause} termination for ${short}...:`, err);
    }

    // 3. Record it against the session.
    try {
      const { logInterventionAction } = await import('../crisisDetection.service.js');
      await logInterventionAction(sessionId, 'external_api_called', {
        event: stillOpen
          ? 'moderation_stop_handed_off'
          : cause === 'content_filter'
            ? 'moderation_terminated_session'
            : 'session_expired_in_crisis',
        vendor: 'openai',
        crisisFlaggedAtTermination: flagged,
        ...(stateSource !== 'database' ? { crisisStateSource: stateSource } : {}),
      });
    } catch (err) {
      console.error(`[Live] Failed to record ${cause} termination for ${short}...:`, err);
    }

    if (global.io) {
      void broadcastAdminEventForSession(
        global.io,
        'session:moderation-terminated',
        {
          sessionId,
          cause,
          crisisFlagged: flagged,
          timestamp: new Date(),
        },
        sessionId,
      );
    }
  }

  /**
   * Start (or restart) the wait after a filtered reply (ai-therapist-413; see
   * liveFilteredReplyHandoff). Does nothing with the switch off.
   */
  armFilteredReplyWatch(sessionId: string): void {
    if (!liveFilteredReplyHandoff()) return;
    const state = this.host.session(sessionId);
    if (!state || state.finalized || this.host.filteredReplyHandoffs.has(sessionId)) return;
    const filteredAt = Date.now();
    // One wait per session: a second stop means the assistant spoke again and
    // was stopped again, so the wait starts over from that stop.
    this.clearFilteredReplyWatch(sessionId);
    const timer = setTimeout(() => {
      this.host.filteredReplyWatches.delete(sessionId);
      void this.checkFilteredReply(sessionId, filteredAt).catch((err) =>
        console.error(`[Live] Filtered-reply check failed for ${sessionId.substring(0, 12)}...:`, err),
      );
    }, FILTERED_REPLY_CLOSE_GRACE_MS);
    timer.unref?.();
    this.host.filteredReplyWatches.set(sessionId, timer);
  }

  clearFilteredReplyWatch(sessionId: string): void {
    const timer = this.host.filteredReplyWatches.get(sessionId);
    if (timer) clearTimeout(timer);
    this.host.filteredReplyWatches.delete(sessionId);
  }

  /**
   * Nothing left to do about a filtered reply: the session closed or was ended
   * (the close has its own handling), it was already handed off, or the
   * assistant has spoken again. Fragments of the stopped reply can still
   * arrive for a moment after the error, as after a steer, so "again" starts
   * after the same tail.
   */
  private filteredReplyOver(sessionId: string, filteredAt: number): boolean {
    const state = this.host.session(sessionId);
    return (
      !state ||
      state.finalized ||
      this.host.isEnded(sessionId) ||
      this.host.filteredReplyHandoffs.has(sessionId) ||
      state.lastAssistantDeltaAt > filteredAt + STEER_INTERRUPT_TAIL_MS
    );
  }

  /**
   * The session's risk as far as this server can tell now. `high`: it handled
   * the session as high risk itself, or the row is flagged high. `unknown`:
   * the row could not be read in time or is missing, which is not "calm".
   * Never throws.
   */
  private async filteredReplyRisk(sessionId: string): Promise<'high' | 'unknown' | 'calm'> {
    if (await this.sessionKnownHighRisk(sessionId)) return 'high';
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const read = pool.query<{ crisis_flagged: boolean | null; crisis_severity: string | null }>(
        'SELECT crisis_flagged, crisis_severity FROM therapy_sessions WHERE session_id = $1',
        [sessionId],
      );
      // A read that outlives the wait must not surface as an unhandled rejection.
      read.catch(() => undefined);
      const result = await Promise.race([
        read,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), FILTERED_REPLY_CLOSE_GRACE_MS);
        }),
      ]);
      const row = result?.rows[0];
      if (!row) return 'unknown';
      return row.crisis_flagged === true && row.crisis_severity === 'high' ? 'high' : 'calm';
    } catch {
      return 'unknown';
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * FILTERED_REPLY_CLOSE_GRACE_MS after a `content_filter` error: if the
   * session is still open and silent, and at high or unknown risk, hand it off
   * as a content cut (see liveFilteredReplyHandoff).
   */
  private async checkFilteredReply(sessionId: string, filteredAt: number): Promise<void> {
    if (this.filteredReplyOver(sessionId, filteredAt)) return;
    const short = sessionId.substring(0, 12);
    let risk = await this.filteredReplyRisk(sessionId);
    const scoring = this.host.userTurnWork.get(sessionId);
    if (risk === 'calm' && scoring && scoring.size > 0) {
      // The participant's last words are still being assessed, and they are
      // what the stopped reply was answering. Wait for the score, once and
      // bounded; a turn still unscored after that is not known to be calm.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const scored = await Promise.race([
        Promise.allSettled([...scoring]).then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), FILTERED_REPLY_CLOSE_GRACE_MS);
        }),
      ]);
      clearTimeout(timer);
      risk = scored ? await this.filteredReplyRisk(sessionId) : 'unknown';
    }
    // The vendor may have closed the session, or the assistant spoken, while
    // the risk was being read.
    if (this.filteredReplyOver(sessionId, filteredAt)) return;
    if (risk === 'calm') {
      console.log(
        `[Live] Filtered reply on ${short}...: the session stayed open and is not at high risk; nothing further done.`,
      );
      return;
    }
    this.host.filteredReplyHandoffs.add(sessionId);
    if (this.host.filteredReplyHandoffs.size > 1000) {
      for (const id of this.host.filteredReplyHandoffs) {
        if (this.host.filteredReplyHandoffs.size <= 500) break;
        if (id === sessionId) continue;
        this.host.filteredReplyHandoffs.delete(id);
      }
    }
    await this.handleModerationTermination(sessionId, 'content_filter', { sessionStillOpen: true });
  }
}

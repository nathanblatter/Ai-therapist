// Delegated questions that may never be answered (ai-therapist-348; see
// DELEGATION_STALL_MS in delegation.ts): watching each one, and telling the voice
// model when its answer is not coming. Per-session state stays in the manager's
// LiveSessionState, so a reconnect and teardown handle it with the rest.
import { pool } from '../../config/db.js';
import { broadcastAdminEventForSession } from '../../utils/adminBroadcast.js';
import { toolTimeoutMs } from '../toolTimeouts.js';
import {
  DELEGATION_DEFER_MS,
  DELEGATION_QUIET_CEILING_MS,
  RECONNECT_GAP_SETTLE_MS,
  SIDEBAND_REPLAY_COVERED_MS,
  TOOL_PAUSE_GRACE_MS,
  type DelegationFallbackReason,
  GAP_WATCH_KEY,
  recoveryNoLookupCommentary,
  delegationStalledCommentary,
  delegationGapCommentary,
  type DelegationWatch,
  newDelegationWatch,
} from './delegation.js';
import { type LiveSessionState } from './state.js';
import { STEER_PARTICIPANT_TALKING_MS } from './steers.js';

/** What the watcher needs from the sideband manager. */
export interface DelegationHost {
  session: (sessionId: string) => LiveSessionState | undefined;
  isConnected: (sessionId: string) => boolean;
  appendCommentary: (sessionId: string, content: string, delegationId?: string | null) => Promise<void>;
  /** When this session's sideband last closed without the session ending, if known; asking forgets it. */
  takeClosedAt: (sessionId: string) => number | undefined;
}

export class DelegationWatcher {
  constructor(private readonly host: DelegationHost) {}

  /** `session.delegation.created`: answer it ourselves (recovery) or watch it. */
  watchDelegation(sessionId: string, delegationId: string): void {
    const state = this.host.session(sessionId);
    // A replayed event must neither answer twice nor re-arm a finished watch.
    if (!state || state.finalized || state.delegationWatches.has(delegationId)) return;
    state.delegationWatches.set(delegationId, newDelegationWatch());
    if (state.delegationMode === 'client') {
      // No backend exists to wait for: the request is addressed to us.
      void this.delegationFallback(sessionId, delegationId, 'no_backend');
      return;
    }
    // The voice model is delegating again, and this one is watched: the
    // reconnect-gap watch has nothing left to add (see armReconnectGapWatch).
    this.settleGapWatch(state);
    this.armDelegationWatch(sessionId, delegationId);
  }

  private settleGapWatch(state: LiveSessionState): void {
    const gap = state.delegationWatches.get(GAP_WATCH_KEY);
    if (gap && !gap.settled) this.settleDelegationWatch(gap);
  }

  armDelegationWatch(sessionId: string, delegationId: string): void {
    const state = this.host.session(sessionId);
    const watch = state?.delegationWatches.get(delegationId);
    // Client delegation has no backend to time: its answer is sent at once.
    if (!state || !watch || watch.settled || state.delegationMode === 'client') return;
    if (watch.timer) clearTimeout(watch.timer);
    watch.timer = setTimeout(() => {
      void this.onDelegationQuiet(sessionId, delegationId);
    }, state.delegationStallMs);
    watch.timer.unref?.();
  }

  /**
   * Read what the watch needs to know about this session: how long its
   * backend may be quiet (by reasoning effort) and whether there is a
   * research team to point to. Called from handleOpen, so it also covers
   * reconnects and post-deploy reattaches. On any failure the defaults stand:
   * the longer quiet period and the wording that names nobody.
   */
  async loadDelegationContext(sessionId: string): Promise<void> {
    const state = this.host.session(sessionId);
    if (!state) return;
    try {
      const { getSystemConfig } = await import('../../utils/sessionHelpers.js');
      const { resolveBackendReasoningEffort, delegationStallMs, hasStudyContact } = await import(
        '../../utils/liveSessionConfig.js'
      );
      const config = (await getSystemConfig()) as Record<string, unknown>;
      state.delegationStallMs = delegationStallMs(
        resolveBackendReasoningEffort(config.live_backend_reasoning_effort, state.backendModel),
      );
      const row = await pool.query<{ is_demo: boolean | null }>(
        'SELECT is_demo FROM therapy_sessions WHERE session_id = $1',
        [sessionId],
      );
      const { peekCachedOrgConfigForSession } = await import('../../utils/orgConfig.js');
      const cachedOrg = peekCachedOrgConfigForSession(sessionId);
      state.studyContact =
        cachedOrg && !cachedOrg.isResearchOrg
          ? false
          : row.rows.length > 0 && hasStudyContact(config.deployment_mode, row.rows[0].is_demo === true);
    } catch (err) {
      console.error(`[Live] Could not read the delegation context for ${sessionId.substring(0, 12)}...:`, err);
    }
  }

  /**
   * A reconnect builds fresh state. Bring the delegations the old state knew
   * across, so a replayed event cannot answer one twice, and so an ordinary
   * session's unfinished delegation is still watched: its quiet period
   * starts again from the reconnect, since any events during the gap were
   * missed. (A recovery session's are all answered already; anything created
   * during the gap is coverRecoveryReconnectGap's on a recovery session and
   * armReconnectGapWatch's on an ordinary one.) The old state's gap watch is
   * not carried: each attach decides its own.
   */
  carryDelegationWatches(sessionId: string, from: LiveSessionState, to: LiveSessionState): void {
    to.lastRiskSteerAt = Math.max(to.lastRiskSteerAt, from.lastRiskSteerAt);
    to.lastOtherSteerAt = Math.max(to.lastOtherSteerAt, from.lastOtherSteerAt);
    for (const [delegationId, watch] of from.delegationWatches) {
      if (delegationId === GAP_WATCH_KEY || to.delegationWatches.has(delegationId)) continue;
      to.delegationWatches.set(delegationId, { ...watch, timer: null, quietWaitSince: 0 });
      this.armDelegationWatch(sessionId, delegationId);
    }
  }

  /**
   * An ordinary session's sideband rejoined after a gap (ai-therapist-364).
   *
   * A delegation created while nobody was attached is unknown here: the API
   * has no way to list pending delegations (the Live REST surface is create,
   * accept, reject, refer, hangup, fork and the recording download; checked
   * 2026-11-19), and the sideband replays only "events from the preceding 3
   * seconds" on attach. So:
   *  - a gap shorter than SIDEBAND_REPLAY_COVERED_MS is fully replayed, and
   *    nothing is armed;
   *  - a backend event for a delegation id this attach never saw created is
   *    a gap delegation whose backend is alive: it is adopted and watched
   *    like any other (noteDelegationProgress);
   *  - otherwise ONE watch with no delegation id is armed for one quiet
   *    period from the open. It stands down when the voice model delegates
   *    again, when a backend event adopts a gap delegation, or when any
   *    fallback goes out; if it runs out it sends LIVE_DELEGATION_GAP_COMMENTARY,
   *    which is conditional ("If you told the participant you were checking
   *    ..."), through the same rules as every fallback (risk steers suppress
   *    it, it waits for quiet, and so on).
   * Not covered: a gap delegation whose backend did answer while nobody was
   * attached (nothing is owed), and one whose backend died after this window.
   *
   * The crisis response matters more than an unanswered lookup (PR #80
   * review), so the watch is not armed at all, and the skip is logged, when
   * a risk or safety steer was delivered in the quiet period before the
   * reconnect or the session is crisis-flagged at high severity; a risk steer
   * after it suppresses the line (delegationFallback). A failed crisis-state
   * read arms it: the line is conditional and risk steers still suppress it.
   */
  async armReconnectGapWatch(sessionId: string): Promise<void> {
    const state = this.host.session(sessionId);
    if (!state || state.openingAttach || state.delegationMode !== 'responses' || state.finalized) return;
    if (state.delegationWatches.has(GAP_WATCH_KEY)) return;
    const closedAt = this.host.takeClosedAt(sessionId);
    const awayMs = closedAt === undefined ? null : Date.now() - closedAt;
    if (awayMs !== null && awayMs < SIDEBAND_REPLAY_COVERED_MS) return;

    let skip: 'recent_risk_steer' | 'crisis_flagged_high' | null =
      state.lastRiskSteerAt > 0 && Date.now() - state.lastRiskSteerAt < state.delegationStallMs
        ? 'recent_risk_steer'
        : null;
    if (!skip) {
      try {
        const { rows } = await pool.query<{ crisis_flagged: boolean; crisis_severity: string | null }>(
          'SELECT crisis_flagged, crisis_severity FROM therapy_sessions WHERE session_id = $1',
          [sessionId],
        );
        if (rows[0]?.crisis_flagged && rows[0].crisis_severity === 'high') skip = 'crisis_flagged_high';
      } catch (err) {
        console.error(`[Live] crisis state read failed before the reconnect-gap watch; arming it:`, err);
      }
    }
    // The read was async: the session may have moved on (a new attach, a
    // delegation that armed its own watch, the end).
    if (this.host.session(sessionId) !== state || state.finalized || state.delegationWatches.has(GAP_WATCH_KEY)) {
      return;
    }
    if (skip) {
      console.warn(
        '[Live] reconnect-gap watch not armed',
        JSON.stringify({ session: sessionId.substring(0, 12), reason: skip, awayMs }),
      );
      return;
    }
    state.delegationWatches.set(GAP_WATCH_KEY, newDelegationWatch());
    this.armDelegationWatch(sessionId, GAP_WATCH_KEY);
  }

  /**
   * A sideband that joins a recovery session already under way (a reconnect
   * after a drop, or a reattach after a deploy) cannot know whether a
   * delegation was created while nobody was attached: the event is not
   * replayed and the API has no way to list pending delegations. One such
   * delegation is a participant waiting on "I'm looking into it" for good.
   * So the general form of the answer is sent once, with no delegation id, as
   * commentary (the same channel as the per-delegation answer). Its wording is
   * safe when nothing was pending: it tells the model to respond to the
   * participant and stay with them, which is this session's whole job. It
   * waits RECONNECT_GAP_SETTLE_MS for transcript events to resume and then
   * until neither the participant nor the assistant is speaking (an answer
   * appended over the assistant's own reply would cut into it), for at most
   * DELEGATION_QUIET_CEILING_MS.
   */
  coverRecoveryReconnectGap(sessionId: string): void {
    const state = this.host.session(sessionId);
    if (!state || state.openingAttach || state.delegationMode !== 'client' || state.reconnectGapTimer) return;
    let waitingSince = 0;
    const attempt = (): void => {
      const current = this.host.session(sessionId);
      if (!current || current !== state || current.finalized || !this.host.isConnected(sessionId)) return;
      const now = Date.now();
      const someoneSpeaking =
        now - current.lastUserDeltaAt < STEER_PARTICIPANT_TALKING_MS ||
        now - current.lastAssistantDeltaAt < STEER_PARTICIPANT_TALKING_MS;
      if (someoneSpeaking) {
        if (waitingSince === 0) waitingSince = now;
        if (now - waitingSince < DELEGATION_QUIET_CEILING_MS) {
          current.reconnectGapTimer = setTimeout(attempt, DELEGATION_DEFER_MS);
          current.reconnectGapTimer.unref?.();
          return;
        }
      }
      current.reconnectGapTimer = null;
      const short = sessionId.substring(0, 12);
      void this.host
        .appendCommentary(sessionId, recoveryNoLookupCommentary(current.studyContact))
        .then(() => {
          console.warn(
            '[Live] delegation fallback',
            JSON.stringify({ session: short, delegationId: null, reason: 'reconnect_gap', delegationMode: 'client' }),
          );
          if (global.io) {
            void broadcastAdminEventForSession(
              global.io,
              'live:delegation-fallback',
              {
                sessionId,
                delegationId: null,
                reason: 'reconnect_gap',
                delegationMode: 'client',
                timestamp: new Date(),
              },
              sessionId,
            );
          }
        })
        .catch((err) => console.error(`[Live] Could not cover the reconnect gap for ${short}...:`, err));
    };
    state.reconnectGapTimer = setTimeout(attempt, RECONNECT_GAP_SETTLE_MS);
    state.reconnectGapTimer.unref?.();
  }

  private settleDelegationWatch(watch: DelegationWatch): void {
    if (watch.timer) clearTimeout(watch.timer);
    watch.timer = null;
    watch.settled = true;
  }

  /**
   * A nested backend event for a watched delegation. Any event is activity and
   * restarts the quiet timer. The delegation is finished, and the watch over,
   * when a response ends without having called a tool: a response that called
   * one is followed by a continuation (executePendingCall sends the result and
   * `response.create`), and that continuation is still owed.
   */
  noteDelegationProgress(
    sessionId: string,
    delegationId: string,
    inner: { type?: string; [key: string]: unknown },
  ): void {
    const state = this.host.session(sessionId);
    if (!state) return;
    let watch = state.delegationWatches.get(delegationId);
    if (!watch && !state.openingAttach && state.delegationMode === 'responses' && !state.finalized) {
      // A delegation this attach never saw created: one made during a
      // sideband gap, whose backend is still working. Watch it from here
      // (armReconnectGapWatch), and the gap watch has found what it was for.
      watch = newDelegationWatch();
      state.delegationWatches.set(delegationId, watch);
      this.settleGapWatch(state);
    }
    if (!watch || watch.settled) return;
    watch.sawBackend = true;
    if (inner.type === 'response.created') {
      watch.awaitingContinuation = false;
    } else if (inner.type === 'response.output_item.done') {
      if ((inner.item as { type?: string } | undefined)?.type === 'function_call') watch.awaitingContinuation = true;
    } else if (inner.type === 'response.completed' || inner.type === 'response.incomplete') {
      if (!watch.awaitingContinuation) {
        this.settleDelegationWatch(watch);
        return;
      }
    }
    this.armDelegationWatch(sessionId, delegationId);
  }

  /** The quiet period passed with no backend activity on an unfinished delegation. */
  private async onDelegationQuiet(sessionId: string, delegationId: string): Promise<void> {
    const state = this.host.session(sessionId);
    const watch = state?.delegationWatches.get(delegationId);
    if (!state || !watch || watch.settled) return;
    watch.timer = null;
    // The backend is waiting on a tool that is still running in THIS process:
    // that is our latency, not a lost answer. The watch is paused: this only
    // looks again a period from now, and executePendingCall restarts the
    // period when the result goes back. Every tool is bounded by its own
    // timeout (toolTimeouts.ts), which sends an error result back; a call
    // still pending TOOL_PAUSE_GRACE_MS after that is stuck somewhere around
    // the handler, and stops pausing the watch (ai-therapist-364).
    const now = Date.now();
    const toolRunning = [...state.pendingCalls.values()].some(
      (call) =>
        call.delegationId === delegationId && now - call.startedAt < toolTimeoutMs(call.name) + TOOL_PAUSE_GRACE_MS,
    );
    if (toolRunning) {
      this.armDelegationWatch(sessionId, delegationId);
      return;
    }
    const reason: DelegationFallbackReason =
      delegationId === GAP_WATCH_KEY ? 'reconnect_gap' : watch.sawBackend ? 'backend_stalled' : 'no_response';
    await this.delegationFallback(sessionId, delegationId, reason);
  }

  /**
   * Tell the voice model the answer is not coming, and say so everywhere a
   * human or a metric looks: the log, the admin dashboard, and
   * intervention_actions (event `delegation_fallback`), which is where the
   * voice evaluation counts it.
   *
   * Commentary, because it is the channel for "a result the model should say
   * aloud" and the one that has reliably made a quiet model speak here (see
   * resendRecoverySpeakFirst). On a recovery session it carries the client
   * delegation's id, which is how a client-delegated result is returned; with
   * Responses delegation the id must be null ("Non-null IDs are not accepted
   * with Responses delegation", sideband reference, session.commentary.append).
   *
   * It cannot cancel backend work. If a stalled backend does answer later, the
   * API still hands that answer to the voice model, and the participant hears
   * it after the apology, which is better than never.
   */
  private async delegationFallback(
    sessionId: string,
    delegationId: string,
    reason: DelegationFallbackReason,
  ): Promise<void> {
    const state = this.host.session(sessionId);
    const watch = state?.delegationWatches.get(delegationId);
    if (!state || !watch || watch.settled) return;
    const client = state.delegationMode === 'client';
    const gap = delegationId === GAP_WATCH_KEY;
    // A time-limit notice or the minor safeguard since this delegation
    // started has just given the model something else to say: let it, and
    // look again one quiet period later (once per such steer), rather than
    // drop the fallback for good as before ai-therapist-364. A backend answer
    // in the meantime still settles the watch.
    if (!client && state.lastOtherSteerAt >= watch.startedAt && state.lastOtherSteerAt > watch.steerDeferredFor) {
      watch.steerDeferredFor = state.lastOtherSteerAt;
      watch.quietWaitSince = 0;
      this.armDelegationWatch(sessionId, delegationId);
      return;
    }
    // Never talk over the participant. A delegation is often created while
    // their sentence is still arriving ("the notification may arrive before
    // the full sentence is transcribed"), and a stalled one can time out
    // while they are speaking again. Look again shortly; the watch stays
    // open, so a backend answer in the meantime still settles it. But not
    // for ever: after DELEGATION_QUIET_CEILING_MS of talking they are not
    // waiting on this answer. An ordinary session's watch is then settled
    // and recorded, and NOTHING is sent: commentary makes the model speak,
    // and it would speak over someone who may be in the middle of a
    // disclosure (PR #80 review). A recovery session's delegation is
    // addressed to us and still gets its (safety-first) answer.
    const now = Date.now();
    let cutShort = false;
    if (now - state.lastUserDeltaAt < STEER_PARTICIPANT_TALKING_MS) {
      if (watch.quietWaitSince === 0) watch.quietWaitSince = now;
      if (now - watch.quietWaitSince < DELEGATION_QUIET_CEILING_MS) {
        if (watch.timer) clearTimeout(watch.timer);
        watch.timer = setTimeout(() => {
          void this.delegationFallback(sessionId, delegationId, reason);
        }, DELEGATION_DEFER_MS);
        watch.timer.unref?.();
        return;
      }
      cutShort = true;
    }
    this.settleDelegationWatch(watch);
    // Never steer a session that has closed or lost its socket.
    if (state.finalized || !this.host.isConnected(sessionId)) return;

    const short = sessionId.substring(0, 12);
    // A risk or safety steer since this delegation started has just told the
    // model what to say about the participant's safety. "I could not get that
    // answer" must not follow it. (A recovery session answers at once, before
    // any steer could have been sent, and its text puts safety first itself.)
    // (The reconnect-gap watch is not even armed after a recent risk steer:
    // armReconnectGapWatch.) An ordinary session that reached the quiet
    // ceiling is recorded and left alone (see above).
    const suppressed =
      !client && state.lastRiskSteerAt >= watch.startedAt
        ? 'clinical_steer'
        : !client && cutShort
          ? 'participant_talking'
          : null;
    const details = {
      delegationId: gap ? null : delegationId,
      reason,
      afterMs: now - watch.startedAt,
      delegationMode: state.delegationMode,
      studyContact: state.studyContact,
      delivered: false,
      ...(suppressed ? { suppressed } : {}),
      ...(watch.steerDeferredFor ? { deferredForSteer: true } : {}),
      ...(cutShort ? { participantTalkingMs: now - watch.quietWaitSince } : {}),
    };
    if (!suppressed) {
      let text: string;
      if (client) text = recoveryNoLookupCommentary(state.studyContact);
      else if (gap) text = delegationGapCommentary(state.studyContact);
      else text = delegationStalledCommentary(state.studyContact);
      try {
        await this.host.appendCommentary(sessionId, text, client ? delegationId : null);
        details.delivered = true;
      } catch (err) {
        console.error(`[Live] Could not deliver the delegation fallback for ${short}...:`, err);
      }
    }
    // The model has now been told (or a steer told it): the reconnect-gap
    // watch, if one is open, would only say it again.
    if (!gap) this.settleGapWatch(state);
    console.warn('[Live] delegation fallback', JSON.stringify({ session: short, ...details }));
    if (global.io) {
      void broadcastAdminEventForSession(
        global.io,
        'live:delegation-fallback',
        { sessionId, ...details, timestamp: new Date() },
        sessionId,
      );
    }
    try {
      const { logInterventionAction } = await import('../crisisDetection.service.js');
      // `external_api_called` is shared with vendor terminations and pager
      // rows, and the IRB packet counts that type as one number. `origin`
      // marks this row as our own watchdog's action, not something the vendor
      // did, so a report can separate it (ai-therapist-364); the packet's
      // existing counts are deliberately unchanged.
      await logInterventionAction(sessionId, 'external_api_called', {
        event: 'delegation_fallback',
        origin: 'sideband_watchdog',
        vendor: 'openai',
        ...details,
      });
    } catch (err) {
      console.error(`[Live] Failed to record a delegation fallback for ${short}...:`, err);
    }
  }
}

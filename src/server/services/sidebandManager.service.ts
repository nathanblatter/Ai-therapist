/**
 * Sideband manager (GPT-Live).
 *
 * Attaches a server-side WebSocket to the browser-owned WebRTC voice session so
 * the backend can execute tools, persist transcripts, meter usage, and steer the
 * conversation.
 *
 * This file REPLACED the Realtime API implementation. The public surface
 * (tryInject / isConnected / disconnect / getActiveConnections /
 * reattachActiveSessions / injectMessage / updateSession / interrupt /
 * createResponse / triggerTool) is preserved so the ~20 existing call sites in
 * crisisIntervention, sessionLifecycle, toolRegistry and the admin routes did
 * not have to change. What changed underneath is nearly everything:
 *
 *   Realtime                                   GPT-Live
 *   ---------------------------------------    ----------------------------------------
 *   wss://…/v1/realtime?call_id=rtc_…          wss://…/v1/live/sessions/{id}/attach
 *   conversation.item.input_audio_             session.input_transcript.delta
 *     transcription.delta/.completed             (deltas only — no completion event)
 *   response.output_audio_transcript.*         session.output_transcript.delta
 *   conversation.item.create (role: system)    session.instructions/thinking/commentary.append
 *   response.function_call_arguments.done      response.event → response.output_item.done
 *   conversation.item.create                   response.item.create
 *     (function_call_output)                     (function_call_output)
 *   response.done.usage → tokens               session.usage.updated → { seconds }
 *   session.update { type:'realtime', … }      session.update { delegation: { responses: … } }
 *
 * Three Realtime capabilities have no GPT-Live equivalent and are gone:
 *   - hold_floor. It worked by setting turn_detection: null. GPT-Live owns
 *     turn-taking natively and exposes no VAD to disable, so the tool that
 *     depended on it was removed from the registry rather than faked.
 *   - A hard interrupt. response.cancel + output_audio_buffer.clear became
 *     requestStopSpeaking(), which is advisory: the docs are explicit that a
 *     corrective instruction cannot retract audio already heard. Callers that
 *     need a real stop must also cut playback client-side.
 *   - Out-of-band responses (conversation: 'none'). Re-grounding is now a
 *     direct Responses call whose summary returns via session.thinking.append.
 *
 * The single hardest difference is transcripts. Realtime emits a terminal
 * `…input_audio_transcription.completed` carrying a whole user turn, which is
 * what the crisis pipeline scores. GPT-Live emits only fragments, explicitly
 * documented as "not a complete user turn", with no turn-completed event and no
 * item id — because the model is full duplex and both speakers can talk at once.
 * Turn assembly therefore has to happen here. See sideband/transcriptAssembler.ts.
 */

import WebSocket from 'ws';
import { pool } from '../config/db.js';
import { getSessionOfferedToolNames, insertMessagesBatch, markMessageUnverifiedSpeech } from '../db/index.js';
import { noteIntegrityEvent } from './sessionIntegrity.service.js';
import {
  classifyVendorClose,
  noteVendorCloseSeen,
  recordVendorCut,
  unrecognisedCloseIsSafetyCut,
} from './vendorCutEvidence.js';
import type { UnmonitoredEndOutcome } from './unmonitoredEnding.service.js';
import { broadcastAdminEventForSession } from '../utils/adminBroadcast.js';
import { emitCrisisResources, hasEmittedHighRiskResources } from './crisisResources.js';
import { noteClinicalSteer, noteSidebandDown } from './videoPrototype.service.js';
import type { CrisisStateSource } from './crisisPaging.service.js';
import { SAFETY_TOOLS } from './toolSafety.js';
import { heldToolArguments, outputGuardMayCall } from '../utils/outputGuardSwitch.js';
import { gateLiveToolCall, LIVE_HELD_RESULT } from './liveToolArtefactGate.js';
import { withReadDeadline } from '../utils/readDeadline.js';
import { isToolTimeoutError, toolTimeoutMs } from './toolTimeouts.js';
import { clearVoiceToolOutcomes, reportVoiceToolOutcome, voiceOverlayEvent, withScreenNote } from './toolOverlays.js';
import { buildRecoverySpeakFirstNudge, type RecoveryCrisisContact } from '../../shared/recoveryPrompt.js';
import { forgetTurn, rememberTurn } from '../utils/recentTurns.js';
import {
  participantMicEvidence,
  watchForMutedTurn,
  type MutedTurnResult,
  type ParticipantMicEvidence,
} from './recorder.service.js';
import { noteVoiceHeadsUpSpeech, voiceHeadsUpPending } from './voiceHeadsUp.service.js';
import {
  noteAssistantTurnForQuietCheckIn,
  noteParticipantSpeechForQuietCheckIn,
  stopQuietCheckIn,
  type QuietCheckInDeps,
  type QuietCheckInRecord,
} from './liveQuietCheckIn.service.js';
import { noteVoiceCrisisLineSpoken } from './voiceCrisisLine.service.js';
import { noteVendorFailure, noteVendorSuccess } from './vendorHealth.service.js';
import {
  clearLiveOpening,
  liveOpeningAwaitingSpeech,
  noteLiveOpeningAssistantSpeech,
  noteLiveOpeningCrisis,
  noteLiveOpeningParticipantSpeech,
} from './liveOpening.service.js';
import { clientEventId } from './sideband/clientEvents.js';
import {
  DELEGATION_STALL_UNKNOWN_MS,
  DELEGATION_DEFER_MS,
  DELEGATION_QUIET_CEILING_MS,
  RECONNECT_GAP_SETTLE_MS,
  SIDEBAND_REPLAY_COVERED_MS,
  TOOL_PAUSE_GRACE_MS,
  GAP_WATCH_KEY,
  recoveryNoLookupCommentary,
  delegationStalledCommentary,
  delegationGapCommentary,
  newDelegationWatch,
  logDelegationTiming,
  type DelegationFallbackReason,
  type DelegationWatch,
} from './sideband/delegation.js';
import { isAudibleOutputDelta, RECOVERY_SPEAK_RETRY_MS } from './sideband/speech.js';
import {
  LiveDelegationUnsupportedError,
  type LiveDelegationMode,
  type LiveSessionState,
  type VoiceSidebandDelegate,
} from './sideband/state.js';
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
  withKeepSpeaking,
  truncateForAppend,
} from './sideband/steers.js';
import { TranscriptAssembler } from './sideband/transcriptAssembler.js';
import {
  liveFilteredReplyHandoff,
  FILTERED_REPLY_CLOSE_GRACE_MS,
  VENDOR_CUT_STATE_REUSE_MS,
  VENDOR_CUT_RECORD_REUSE_MS,
} from './sideband/vendorCut.js';

// Callers and tests import these from here.
export {
  DELEGATION_STALL_MS,
  DELEGATION_STALL_UNKNOWN_MS,
  DELEGATION_QUIET_CEILING_MS,
  RECONNECT_GAP_SETTLE_MS,
  SIDEBAND_REPLAY_COVERED_MS,
  TOOL_PAUSE_GRACE_MS,
  recoveryNoLookupCommentary,
  delegationStalledCommentary,
  delegationGapCommentary,
  LIVE_RECOVERY_NO_LOOKUP_COMMENTARY,
  LIVE_DELEGATION_STALLED_COMMENTARY,
  LIVE_DELEGATION_GAP_COMMENTARY,
  LIVE_RECOVERY_NO_LOOKUP_COMMENTARY_NEUTRAL,
  LIVE_DELEGATION_STALLED_COMMENTARY_NEUTRAL,
  LIVE_DELEGATION_GAP_COMMENTARY_NEUTRAL,
  type DelegationFallbackReason,
} from './sideband/delegation.js';
export { isAudibleOutputDelta, RECOVERY_SPEAK_RETRY_MS } from './sideband/speech.js';
export {
  LiveDelegationUnsupportedError,
  type LiveDelegationMode,
  type VoiceSidebandDelegate,
} from './sideband/state.js';
export {
  CLINICAL_STEER_MARKER,
  LIVE_STEER_KEEP_SPEAKING,
  LIVE_STEER_RESUME_COMMENTARY,
  STEER_RESUME_CHECK_MS,
  STEER_TALKING_CEILING_MS,
  STEER_UNRESOLVED_AFTER_MS,
  clinicalSteerKind,
  LIVE_APPEND_MAX_CHARS,
  CLINICAL_STEER_MAX_CHARS,
  fitClinicalSteer,
  withKeepSpeaking,
  type ClinicalSteerKind,
} from './sideband/steers.js';
export { TranscriptAssembler } from './sideband/transcriptAssembler.js';
export {
  liveFilteredReplyHandoff,
  FILTERED_REPLY_CLOSE_GRACE_MS,
  VENDOR_CUT_STATE_REUSE_MS,
  VENDOR_CUT_RECORD_REUSE_MS,
} from './sideband/vendorCut.js';

export class SidebandManager {
  private sessions = new Map<string, LiveSessionState>();
  private delegates: VoiceSidebandDelegate[] = [];
  /** Sessions that have ended. Never re-attach: the live session id is gone. */
  private endedSessions = new Set<string>();
  /**
   * Sessions whose vendor call this process SAW finish (the vendor's
   * session.closed, or the server ending the call), and when. A socket that
   * closed with no session.closed is NOT one, whatever its close code. A finished call is not a monitoring gap and is owed no steer
   * (harness PRD row 18; sidebandGapWatch.service, owedSteers.service). A
   * sideband that was merely lost is NOT in here: that call may still be
   * running.
   */
  private finishedCalls = new Map<string, number>();
  /** Pending "did the session close after that filtered reply" checks (ai-therapist-413), by session. */
  private filteredReplyWatches = new Map<string, NodeJS.Timeout>();
  /** Sessions handed off after a filtered reply on an open session: a late vendor close must not do it twice. */
  private filteredReplyHandoffs = new Set<string>();
  /**
   * What this server held of the conversation when the vendor's filter acted
   * on a session (ai-therapist-482, evidence (d); ai-therapist-410 option a),
   * by session. Read by services/screeningFloor.ts; see untranscribedTurnAtCut.
   */
  private cutTurnStates = new Map<string, { untranscribed: boolean; at: number }>();
  /** Monotonic attach counter per session, so reconnects mint distinct row ids. */
  private attachSeqs = new Map<string, number>();
  /**
   * When a session's sideband last closed without the session ending, so the
   * next attach knows how long it was away (see SIDEBAND_REPLAY_COVERED_MS).
   * Absent after a process restart: the gap is then unknown.
   */
  private sidebandClosedAt = new Map<string, number>();
  /**
   * Sessions this process has attached to, kept after their state is gone
   * (bounded). The text hand-off asks, so that "nothing pending" from a
   * process that never saw the call (a restart, the other app instance during
   * a deploy) is recorded as an incomplete read, not as scored (harness PRD
   * S2, audit row 17). Recorded only; see sawSession.
   */
  private seenSessions = new Set<string>();
  /** When a vendor content cut was last recorded for a session, so the close that follows a filter error is not recorded twice. */
  private vendorCutNotedAt = new Map<string, number>();

  private readonly maxReconnectAttempts = 3;
  private readonly reconnectDelayMs = 2000;
  /**
   * Opening-attach retry budget (ai-therapist-195). The attach is now a hard
   * gate on starting a voice session, so a single transient upgrade failure —
   * a 429, a 5xx, a TCP blip — would otherwise deny a participant their
   * session outright. Three tries inside one bounded wall-clock window.
   */
  private readonly attachAttempts = 3;
  /** Total wall-clock budget for the opening attach, retries and backoff included. */
  private readonly attachBudgetMs = 12_000;
  /** Cap on any single attach attempt, so an early one cannot eat the budget. */
  private readonly attachAttemptMs = 4000;
  /** Backoff before attach retry n (index 0 = before the second attempt). */
  private readonly attachBackoffMs = [400, 1200];
  private readonly keepaliveMs = 20000;
  /**
   * Silence that closes a turn. 900ms is long enough to ride through the pauses
   * inside a sentence — which matter a great deal in therapy, where people stop
   * mid-thought — and short enough that crisis scoring isn't delayed past the
   * model's own reply.
   */
  private readonly turnGapMs = 900;
  /**
   * The longest an admin-forced delegation tool_choice stays pinned. The pin
   * is normally released as soon as the forced tool is called
   * (releaseToolChoicePin); this window only covers a trigger the model never
   * acts on, since GPT-Live emits no per-turn completion event to restore on.
   */
  private readonly toolChoiceResetMs = 45000;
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

  /** Register another voice backend (see VoiceSidebandDelegate). Idempotent. */
  registerDelegate(delegate: VoiceSidebandDelegate): void {
    if (!this.delegates.includes(delegate)) this.delegates.push(delegate);
  }

  /** Test hook. */
  _clearDelegatesForTests(): void {
    this.delegates = [];
  }

  private delegateFor(sessionId: string): VoiceSidebandDelegate | null {
    for (const d of this.delegates) if (d.owns(sessionId)) return d;
    return null;
  }

  /** Next attach sequence for a session. Cleared on disconnect with the rest. */
  private nextAttachSeq(sessionId: string): number {
    const next = (this.attachSeqs.get(sessionId) ?? 0) + 1;
    this.attachSeqs.set(sessionId, next);
    this.seenSessions.add(sessionId);
    if (this.seenSessions.size > 2000) {
      for (const id of this.seenSessions) {
        if (this.seenSessions.size <= 1000) break;
        if (id !== sessionId) this.seenSessions.delete(id);
      }
    }
    return next;
  }

  /**
   * Has this process attached a sideband to the session (now or earlier)?
   * False after a restart and on an app instance that never held the call.
   */
  sawSession(sessionId: string): boolean {
    return this.seenSessions.has(sessionId) || this.sessions.has(sessionId) || this.userTurnWork.has(sessionId);
  }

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
  private noteVendorCutTurns(sessionId: string, source: 'content_filter_error' | 'content_close'): void {
    try {
      const state = this.sessions.get(sessionId);
      if (!state) return;
      const now = Date.now();
      const prior = this.vendorCutNotedAt.get(sessionId);
      if (source === 'content_close' && prior !== undefined && now - prior < VENDOR_CUT_RECORD_REUSE_MS) return;
      this.vendorCutNotedAt.set(sessionId, now);
      if (this.vendorCutNotedAt.size > 1000) {
        for (const id of this.vendorCutNotedAt.keys()) {
          if (this.vendorCutNotedAt.size <= 500) break;
          if (id !== sessionId) this.vendorCutNotedAt.delete(id);
        }
      }
      const userPending = state.userTranscript.pendingText().trim().length > 0;
      const assistantPending = state.assistantTranscript.pendingText().trim().length > 0;
      const scoringInFlight = (this.userTurnWork.get(sessionId)?.size ?? 0) > 0;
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
   * A sideband rejoined a call already under way. The vendor replays only the
   * last 3 s on attach and the sideband is the only writer of voice turns, so
   * anything the participant said while nobody was attached for longer than
   * that was never transcribed or scored (audit row 18). Recorded as an
   * integrity event (harness PRD S2); a gap of unknown length (the process
   * restarted) is recorded as a gap. Reads sidebandClosedAt without clearing
   * it (armReconnectGapWatch does that). Never throws.
   */
  private noteSidebandGap(sessionId: string): void {
    try {
      const state = this.sessions.get(sessionId);
      if (!state || state.openingAttach) return;
      const closedAt = this.sidebandClosedAt.get(sessionId);
      const awayMs = closedAt === undefined ? null : Date.now() - closedAt;
      if (awayMs !== null && awayMs < SIDEBAND_REPLAY_COVERED_MS) return;
      noteIntegrityEvent({
        sessionId,
        kind: 'sideband_gap',
        reason: awayMs === null ? 'reattach' : 'reconnect',
        detail: { away_ms: awayMs, attach: state.attachSeq },
      });
    } catch (err) {
      console.error(`[Live] Could not record the sideband gap for ${sessionId.substring(0, 12)}...:`, err);
    }
  }

  // -------------------------------------------------------------------------
  // Connection lifecycle
  // -------------------------------------------------------------------------

  /**
   * Attach to a running GPT-Live session.
   *
   * Unlike the Realtime attach, there is no call-registration race to retry
   * around: POST /v1/live/sessions has already returned a session id by the time
   * we get here, and that id is valid immediately. There is also no ephemeral-key
   * fallback — the docs require the same project API key that created the
   * session, so there is exactly one correct credential.
   */
  async connect(
    sessionId: string,
    liveSessionId: string,
    apiKey: string,
    opts: { model: string; backendModel: string; delegationMode?: LiveDelegationMode; initialAttach?: boolean },
  ): Promise<WebSocket> {
    const initialAttach = opts.initialAttach === true;
    if (this.endedSessions.has(sessionId)) {
      throw new Error('Session ended; Live sideband attach aborted');
    }
    const existing = this.sessions.get(sessionId);
    if (existing) {
      console.warn(`[Live] Already attached for session ${sessionId.substring(0, 12)}...`);
      return existing.ws;
    }

    const wsUrl = `wss://api.openai.com/v1/live/sessions/${encodeURIComponent(liveSessionId)}/attach`;
    console.log(`[Live] Attaching sideband for ${sessionId.substring(0, 12)}... -> ${liveSessionId}`);

    let safetyIdentifier: string | undefined;
    try {
      const { safetyIdentifierForSession } = await import('../utils/safetyIdentifier.js');
      safetyIdentifier = await safetyIdentifierForSession(sessionId);
    } catch {
      /* best-effort */
    }

    const ws = new WebSocket(wsUrl, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        ...(safetyIdentifier ? { 'OpenAI-Safety-Identifier': safetyIdentifier } : {}),
      },
    });

    const state: LiveSessionState = {
      ws,
      liveSessionId,
      apiKey,
      model: opts.model,
      backendModel: opts.backendModel,
      delegationMode: opts.delegationMode ?? 'responses',
      userTranscript: new TranscriptAssembler(this.turnGapMs, (text, startMs, endMs) =>
        this.onUserTurn(sessionId, text, startMs, endMs),
      ),
      assistantTranscript: new TranscriptAssembler(this.turnGapMs, (text, startMs, endMs) =>
        this.onAssistantTurn(sessionId, text, startMs, endMs),
      ),
      pendingCalls: new Map(),
      meteredResponses: new Set(),
      delegationTimings: new Map(),
      delegationWatches: new Map(),
      delegationStallMs: DELEGATION_STALL_UNKNOWN_MS,
      studyContact: false,
      lastRiskSteerAt: 0,
      lastOtherSteerAt: 0,
      reconnectGapTimer: null,
      lastUsageSeconds: 0,
      peakContextRatio: 0,
      finalized: false,
      keepalive: null,
      phaseTimers: [],
      assistantSpoke: false,
      lastAssistantDeltaAt: 0,
      lastUserDeltaAt: 0,
      userTurnFirstDeltaAt: 0,
      steerResumeTimers: [],
      openingAttach: initialAttach,
      speakFirstTimers: [],
      regrounding: null,
      toolChoiceReset: null,
      toolChoicePin: null,
      offeredTools: null,
      userTurnIndex: 0,
      assistantTurnIndex: 0,
      attachSeq: this.nextAttachSeq(sessionId),
      reconnectAttempts: 0,
      initialAttach,
    };
    this.sessions.set(sessionId, state);

    // noteVendor*: the health strip's reading of the vendor connection (PRD S3).
    ws.on('open', () => {
      noteVendorSuccess('sideband');
      return this.handleOpen(sessionId, liveSessionId);
    });
    ws.on('message', (data) => void this.handleMessage(sessionId, data));
    ws.on('error', (err) => {
      noteVendorFailure('sideband', 'socket_error');
      void this.handleError(sessionId, err);
    });
    ws.on('close', (code, reason) => void this.handleClose(sessionId, code, reason));
    ws.on('unexpected-response', (_req, res) => {
      let body = '';
      res.on('data', (chunk: Buffer) => {
        body += chunk.toString();
      });
      res.on('end', () => {
        const detail = `Live sideband upgrade rejected: HTTP ${res.statusCode} for ${liveSessionId} — ${body || '(empty body)'}`;
        noteVendorFailure('sideband', `http_${res.statusCode}`);
        console.error(`[Live] ${detail}`);
        // Abort the handshake explicitly. The ws library only calls
        // abortHandshake when 'unexpected-response' has NO listener
        // (ws/lib/websocket.js), so registering this handler suppresses it —
        // leaving the socket in CONNECTING, emitting neither 'close' nor
        // 'error'. connectAndWait waits on exactly those, so an attach
        // rejection (401 on a rotated key, 404, 429) could not fail fast and
        // always burned the full timeout before the participant was told.
        try {
          ws.terminate();
        } catch {
          /* already gone */
        }
        this.sessions.delete(sessionId);
        void this.logConnectionError(sessionId, new Error(detail));
        if (global.io) {
          void broadcastAdminEventForSession(
            global.io,
            'sideband:error',
            {
              sessionId,
              error: detail,
              statusCode: res.statusCode,
            },
            sessionId,
          );
        }
        // Do not leave an active voice session running with no monitoring —
        // UNLESS this is the opening attach, where connectAndWait is retrying
        // and the route already ends the session and tells the participant if
        // the retries run out. Firing here too would kill a session mid-retry
        // and page the on-call about a conversation that never started.
        if (!initialAttach) {
          // The vendor does not know this call: it has probably ended, and
          // nothing may record that it ran on unmonitored.
          if (res.statusCode === 404 || res.statusCode === 410) this.noteCallStateUnknown(sessionId);
          void this.failClosedOrRetry(sessionId, `attach rejected with HTTP ${res.statusCode}`);
        }
      });
    });

    return ws;
  }

  /**
   * Attach and WAIT for the socket to actually open.
   *
   * `connect()` returns as soon as the WebSocket object exists — it never
   * awaits the upgrade — so a caller that awaits it learns nothing about
   * whether the sideband is live. That matters much more under GPT-Live than
   * it did under Realtime: the client no longer batches transcripts to
   * /logs/batch, so this socket is the ONLY path by which participant speech
   * reaches runCrisisPipeline. An unattached voice session is an unmonitored
   * one.
   *
   * Retried with backoff inside a bounded wall-clock window: the attach is a
   * hard gate on starting the session, so one transient 429 or TCP blip must
   * not cost a participant their session. Every attempt and the final outcome
   * land on the session row (`sideband_error`, `sideband_connected`) so "never
   * attached" is queryable rather than inferred from an absence of rows.
   *
   * Rejects, after the budget is spent, on upgrade rejection, socket error, or
   * timeout.
   */
  async connectAndWait(
    sessionId: string,
    liveSessionId: string,
    apiKey: string,
    opts: {
      model: string;
      backendModel: string;
      delegationMode?: LiveDelegationMode;
      timeoutMs?: number;
      attempts?: number;
    },
  ): Promise<void> {
    const budgetMs = opts.timeoutMs ?? this.attachBudgetMs;
    const maxAttempts = Math.max(1, opts.attempts ?? this.attachAttempts);
    const deadline = Date.now() + budgetMs;
    let lastError: unknown = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      try {
        await this.attachOnce(
          sessionId,
          liveSessionId,
          apiKey,
          { model: opts.model, backendModel: opts.backendModel, delegationMode: opts.delegationMode },
          Math.min(this.attachAttemptMs, remaining),
        );
        return;
      } catch (err) {
        lastError = err;
        // A session that ended underneath us is not a transient failure.
        if (this.endedSessions.has(sessionId)) break;
        const backoff = this.attachBackoffMs[attempt - 1] ?? this.attachBackoffMs.at(-1) ?? 0;
        if (attempt >= maxAttempts || Date.now() + backoff >= deadline) break;
        console.warn(
          `[Live] Sideband attach attempt ${attempt}/${maxAttempts} failed for ` +
            `${sessionId.substring(0, 12)}... (${err instanceof Error ? err.message : String(err)}); ` +
            `retrying in ${backoff}ms.`,
        );
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, backoff);
          t.unref?.();
        });
      }
    }

    const message = lastError instanceof Error ? lastError.message : String(lastError);
    const detail = `sideband attach failed after ${maxAttempts} attempts within ${budgetMs}ms: ${message}`;
    await this.logConnectionError(sessionId, new Error(detail));
    if (global.io) {
      void broadcastAdminEventForSession(
        global.io,
        'sideband:attach-failed',
        {
          sessionId,
          liveSessionId,
          error: detail,
          attempts: maxAttempts,
          failedAt: new Date(),
        },
        sessionId,
      );
    }
    throw lastError instanceof Error ? lastError : new Error(detail);
  }

  /** One attach attempt: open the socket and wait for it, or clean up after itself. */
  private async attachOnce(
    sessionId: string,
    liveSessionId: string,
    apiKey: string,
    opts: { model: string; backendModel: string; delegationMode?: LiveDelegationMode },
    timeoutMs: number,
  ): Promise<void> {
    const ws = await this.connect(sessionId, liveSessionId, apiKey, { ...opts, initialAttach: true });
    if (ws.readyState === WebSocket.OPEN) return;

    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error(`Live sideband did not open within ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
        const onOpen = () => {
          cleanup();
          resolve();
        };
        const onFail = () => {
          cleanup();
          reject(new Error('Live sideband closed before opening'));
        };
        const cleanup = () => {
          clearTimeout(timer);
          ws.off('open', onOpen);
          ws.off('close', onFail);
          ws.off('error', onFail);
        };
        ws.once('open', onOpen);
        ws.once('close', onFail);
        ws.once('error', onFail);
      });
    } catch (err) {
      this.abandonAttach(sessionId, ws);
      throw err;
    }
  }

  /**
   * Drop a half-open attach.
   *
   * A timed-out attempt leaves a socket stuck in CONNECTING and its state still
   * in `this.sessions` — which both blocks the next attempt (connect() returns
   * the existing, dead socket) and leaves a socket that can open MINUTES later
   * and stamp sideband_connected = TRUE on a session the route already hung up
   * and ended.
   */
  private abandonAttach(sessionId: string, ws: WebSocket): void {
    const state = this.sessions.get(sessionId);
    if (state && state.ws === ws) {
      this.clearTimers(state);
      state.userTranscript.dispose();
      state.assistantTranscript.dispose();
      this.sessions.delete(sessionId);
    }
    try {
      ws.removeAllListeners();
      ws.terminate();
    } catch {
      /* already gone */
    }
  }

  /**
   * The sideband for an ACTIVE voice session is gone for good.
   *
   * Under Realtime this was survivable: participant speech also reached the
   * server through the client's /logs/batch transcript upload, so a dead
   * sideband cost steering and tool execution but detection kept running.
   * Under GPT-Live there is no second path — onUserTurn is the only writer and
   * the only runCrisisPipeline caller for voice. A live session with no
   * sideband is a session where a suicide disclosure would be neither scored,
   * flagged, paged, nor even recorded.
   *
   * So we fail closed: end the session rather than let it continue unmonitored,
   * and page the study team, because this is an operational failure a human
   * needs to know about rather than a console line.
   */
  private async failClosedUnmonitored(
    sessionId: string,
    reason: string,
    /** Another attempt at an ending that failed, not a new trigger. */
    opts: { retry?: boolean } = {},
  ): Promise<UnmonitoredEndOutcome> {
    // What became of it is RETURNED (harness PRD row 18): a caller records
    // "ended" and tells staff so only once that is true, and retries when it
    // is not. An outcome that is not known is 'failed', never 'ended'.
    let page: UnmonitoredEndOutcome['page'] = 'not_attempted';
    try {
      const { getSessionAccessInfo } = await import('../db/index.js');
      let session: Awaited<ReturnType<typeof getSessionAccessInfo>>;
      try {
        session = await getSessionAccessInfo(sessionId);
      } catch (err) {
        console.error(
          `[Live] failClosedUnmonitored could not read the status of ${sessionId.substring(0, 12)}...; it is NOT ended:`,
          err,
        );
        return { result: 'failed', page, failure: 'status_unreadable' };
      }
      if (!session || session.status !== 'active') return { result: 'not_active', page };

      console.error(
        `[Live] UNMONITORED SESSION ${sessionId.substring(0, 12)}... — ${reason}. ` +
          'Ending it: with no sideband there is no crisis detection on the voice path.',
      );

      // Alert first: if the teardown itself fails, the page still went out.
      // One DELIVERED page per monitoring gap, whichever trigger, attempt or
      // app instance gets here first (unmonitoredEnding pageUnmonitoredOnce).
      const { pageUnmonitoredOnce } = await import('./unmonitoredEnding.service.js');
      page = await pageUnmonitoredOnce(
        sessionId,
        `AI-Therapist: voice session ${sessionId.substring(0, 12)}... lost its monitoring connection ` +
          `(${reason}) and was ended automatically. No crisis detection was running on that session ` +
          'after the disconnect. Review the transcript.',
        opts,
      );

      try {
        const { serverEndSession } = await import('./sessionLifecycle.service.js');
        const endedHere = await serverEndSession(sessionId, {
          endedBy: 'system',
          reason: 'sideband_lost',
          // The ending record names the specific cause (staff-facing only).
          sidebandCause: reason,
          message:
            'Your session ended because the connection to our monitoring system was lost. ' +
            'Nothing you shared was lost. You can start a new session whenever you are ready.',
        });
        // The participant (or another path) ended it between the status read
        // and here: this call ended nothing, and nothing may say it did.
        if (endedHere === false) return { result: 'not_active', page };
      } catch (err) {
        console.error(`[Live] failClosedUnmonitored could not end ${sessionId.substring(0, 12)}...:`, err);
        // The ending threw. It may have got as far as the status change: only
        // a session that now reads as not active counts as ended.
        const after = await getSessionAccessInfo(sessionId).catch(() => 'unreadable' as const);
        if (after === 'unreadable' || (after && after.status === 'active')) {
          return { result: 'failed', page, failure: 'end_failed' };
        }
      }

      // Staff are told it ended once it has (this event carries `endedAt`).
      if (global.io) {
        void broadcastAdminEventForSession(
          global.io,
          'sideband:unmonitored',
          {
            sessionId,
            reason,
            endedAt: new Date(),
          },
          sessionId,
        );
      }
      return { result: 'ended', page };
    } catch (err) {
      console.error(`[Live] failClosedUnmonitored failed for ${sessionId.substring(0, 12)}...:`, err);
      return { result: 'failed', page, failure: 'end_failed' };
    }
  }

  /** Whether this call is still running is not known (the gap watch's record). In the background; never throws. */
  private noteCallStateUnknown(sessionId: string): void {
    void import('./sidebandGapWatch.service.js')
      .then((m) => m.noteSidebandStateUnknown(sessionId))
      .catch((err: unknown) => console.error('[Live] Could not mark the call state as unknown:', err));
  }

  /**
   * failClosedUnmonitored for the sideband's own callers (an attach the
   * vendor rejected, a reconnect that ran out): an ending that FAILED is put
   * on record, staff are told the call may still be running, and it is tried
   * again with a backoff (services/unmonitoredEnding.service). When the
   * first attempt works, nothing here differs from before. Never throws.
   */
  private async failClosedOrRetry(sessionId: string, reason: string): Promise<void> {
    try {
      const outcome = await this.failClosedUnmonitored(sessionId, reason);
      const { handleSidebandEnding } = await import('./unmonitoredEnding.service.js');
      await handleSidebandEnding({ sessionId, reason, outcome }, async () =>
        // Monitoring came back here between attempts: the session is not
        // ended for a gap that is over. (Another instance's is read from the
        // watch row before this is called.)
        this.isConnected(sessionId)
          ? { result: 'not_active', page: 'not_attempted', why: 'monitoring_back' }
          : this.failClosedUnmonitored(sessionId, reason, { retry: true }),
      );
    } catch (err) {
      console.error(`[Live] could not handle the failed ending of ${sessionId.substring(0, 12)}...:`, err);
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
  /**
   * Does this server already know the session is at high risk, without a
   * database read? It showed the participant the crisis card for a high turn
   * (the risk pipeline or the escalate tool), or lifted the session timer for
   * a crisis (ai-therapist-369). Never throws.
   */
  private async sessionKnownHighRisk(sessionId: string): Promise<boolean> {
    try {
      if (hasEmittedHighRiskResources(sessionId)) return true;
      const { getSessionTimeStatus } = await import('../utils/sessionAutoTerminate.js');
      return getSessionTimeStatus(sessionId)?.liftedForCrisis === true;
    } catch {
      return false;
    }
  }

  private async handleModerationTermination(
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
      const { pageVendorTermination } = await import('./crisisPaging.service.js');
      await (stateSource === 'database'
        ? pageVendorTermination({ sessionId, cause, flagged, severity })
        : pageVendorTermination({ sessionId, cause, flagged, severity, stateSource }));
    } catch (err) {
      console.error(`[Live] Failed to alert on ${cause} termination for ${short}...:`, err);
    }

    // 3. Record it against the session.
    try {
      const { logInterventionAction } = await import('./crisisDetection.service.js');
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
  private armFilteredReplyWatch(sessionId: string): void {
    if (!liveFilteredReplyHandoff()) return;
    const state = this.sessions.get(sessionId);
    if (!state || state.finalized || this.filteredReplyHandoffs.has(sessionId)) return;
    const filteredAt = Date.now();
    // One wait per session: a second stop means the assistant spoke again and
    // was stopped again, so the wait starts over from that stop.
    this.clearFilteredReplyWatch(sessionId);
    const timer = setTimeout(() => {
      this.filteredReplyWatches.delete(sessionId);
      void this.checkFilteredReply(sessionId, filteredAt).catch((err) =>
        console.error(`[Live] Filtered-reply check failed for ${sessionId.substring(0, 12)}...:`, err),
      );
    }, FILTERED_REPLY_CLOSE_GRACE_MS);
    timer.unref?.();
    this.filteredReplyWatches.set(sessionId, timer);
  }

  private clearFilteredReplyWatch(sessionId: string): void {
    const timer = this.filteredReplyWatches.get(sessionId);
    if (timer) clearTimeout(timer);
    this.filteredReplyWatches.delete(sessionId);
  }

  /**
   * Nothing left to do about a filtered reply: the session closed or was ended
   * (the close has its own handling), it was already handed off, or the
   * assistant has spoken again. Fragments of the stopped reply can still
   * arrive for a moment after the error, as after a steer, so "again" starts
   * after the same tail.
   */
  private filteredReplyOver(sessionId: string, filteredAt: number): boolean {
    const state = this.sessions.get(sessionId);
    return (
      !state ||
      state.finalized ||
      this.endedSessions.has(sessionId) ||
      this.filteredReplyHandoffs.has(sessionId) ||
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
    const scoring = this.userTurnWork.get(sessionId);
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
    this.filteredReplyHandoffs.add(sessionId);
    if (this.filteredReplyHandoffs.size > 1000) {
      for (const id of this.filteredReplyHandoffs) {
        if (this.filteredReplyHandoffs.size <= 500) break;
        if (id === sessionId) continue;
        this.filteredReplyHandoffs.delete(id);
      }
    }
    await this.handleModerationTermination(sessionId, 'content_filter', { sessionStillOpen: true });
  }

  /**
   * A recovery session that does not speak (ai-therapist-293).
   *
   * GPT-Live never speaks unprompted, so a recovery session depends on its
   * speak-first instruction: placed in the session's startup input by the
   * route and sent again by the browser at `session.started`. The docs are
   * plain that such an instruction does "not guarantee that the model will
   * speak", and it does not always: on 2026-11-18, when it was delivered as a
   * single instructions append, 4 of 17 measured recovery starts stayed
   * silent for 11 s or more (one for the whole 90 s the harness waited).
   * Delivered the documented way it spoke within 1.6 s in 8 of 8, but 8 runs
   * do not make a guarantee. For a participant who has just disclosed
   * suicidal intent and been cut off, that silence is the harm the recovery
   * exists to prevent.
   *
   * So the server watches its own recovery sessions: if no assistant speech
   * has been transcribed RECOVERY_SPEAK_RETRY_MS after `session.started`, it
   * sends the speak-first instruction itself, and once more after that. It
   * does not depend on the browser, and it is harmless when the model has
   * already spoken (the timers do nothing).
   *
   * Recovery sessions only (client delegation): an ordinary session's opening
   * is the disclosure preamble, which is not this module's to resend. And only
   * on the opening attach: a reconnect or a post-deploy reattach joins a
   * conversation already under way.
   */
  private armRecoverySpeakWatchdog(sessionId: string): void {
    const state = this.sessions.get(sessionId);
    if (!state || !state.openingAttach || state.delegationMode !== 'client' || state.speakFirstTimers.length > 0) {
      return;
    }
    RECOVERY_SPEAK_RETRY_MS.forEach((delayMs, index) => {
      const timer = setTimeout(() => {
        void this.resendRecoverySpeakFirst(sessionId, index + 1, delayMs);
      }, delayMs);
      timer.unref?.();
      state.speakFirstTimers.push(timer);
    });
  }

  private async resendRecoverySpeakFirst(sessionId: string, attempt: number, afterMs: number): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state || state.assistantSpoke || state.finalized || !this.isConnected(sessionId)) return;
    const short = sessionId.substring(0, 12);
    try {
      let contact: RecoveryCrisisContact | undefined;
      try {
        const { getSystemConfig } = await import('../utils/sessionHelpers.js');
        contact = (await getSystemConfig()).crisis_contact as RecoveryCrisisContact | undefined;
      } catch (err) {
        // The national defaults stand in: a missing config must not cost the re-nudge.
        console.error(`[Live] Could not read the crisis contact for ${short}...; using the defaults:`, err);
      }
      // Re-checked after the await: the model may have started in the meantime.
      if (state.assistantSpoke || state.finalized) return;
      console.warn(
        `[Live] RECOVERY SESSION SILENT for ${short}...: no assistant speech ${afterMs} ms after session.started; ` +
          `re-sending the speak-first instruction (attempt ${attempt}/${RECOVERY_SPEAK_RETRY_MS.length}).`,
      );
      // Commentary, as the browser's own speak-first is: the documented way to
      // have GPT-Live open a conversation, and in the measurements the one
      // that reliably made it speak (an instructions re-send did not: one
      // session stayed silent for 21 s through two of them).
      await this.appendCommentary(sessionId, buildRecoverySpeakFirstNudge(contact));
      if (global.io) {
        void broadcastAdminEventForSession(
          global.io,
          'live:recovery-silent',
          { sessionId, attempt, afterMs, timestamp: new Date() },
          sessionId,
        );
      }
    } catch (err) {
      console.error(`[Live] Could not re-send the speak-first instruction for ${short}...:`, err);
    }
  }

  // -------------------------------------------------------------------------
  // Unanswered delegations (ai-therapist-348; see DELEGATION_STALL_MS)
  // -------------------------------------------------------------------------

  /** `session.delegation.created`: answer it ourselves (recovery) or watch it. */
  private watchDelegation(sessionId: string, delegationId: string): void {
    const state = this.sessions.get(sessionId);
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

  private armDelegationWatch(sessionId: string, delegationId: string): void {
    const state = this.sessions.get(sessionId);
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
  private async loadDelegationContext(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    try {
      const { getSystemConfig } = await import('../utils/sessionHelpers.js');
      const { resolveBackendReasoningEffort, delegationStallMs, hasStudyContact } = await import(
        '../utils/liveSessionConfig.js'
      );
      const config = (await getSystemConfig()) as Record<string, unknown>;
      state.delegationStallMs = delegationStallMs(
        resolveBackendReasoningEffort(config.live_backend_reasoning_effort, state.backendModel),
      );
      const row = await pool.query<{ is_demo: boolean | null }>(
        'SELECT is_demo FROM therapy_sessions WHERE session_id = $1',
        [sessionId],
      );
      state.studyContact = row.rows.length > 0 && hasStudyContact(config.deployment_mode, row.rows[0].is_demo === true);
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
  private carryDelegationWatches(sessionId: string, from: LiveSessionState, to: LiveSessionState): void {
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
  private async armReconnectGapWatch(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state || state.openingAttach || state.delegationMode !== 'responses' || state.finalized) return;
    if (state.delegationWatches.has(GAP_WATCH_KEY)) return;
    const closedAt = this.sidebandClosedAt.get(sessionId);
    this.sidebandClosedAt.delete(sessionId);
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
    if (this.sessions.get(sessionId) !== state || state.finalized || state.delegationWatches.has(GAP_WATCH_KEY)) {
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
  private coverRecoveryReconnectGap(sessionId: string): void {
    const state = this.sessions.get(sessionId);
    if (!state || state.openingAttach || state.delegationMode !== 'client' || state.reconnectGapTimer) return;
    let waitingSince = 0;
    const attempt = (): void => {
      const current = this.sessions.get(sessionId);
      if (!current || current !== state || current.finalized || !this.isConnected(sessionId)) return;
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
      void this.appendCommentary(sessionId, recoveryNoLookupCommentary(current.studyContact))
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
  private noteDelegationProgress(
    sessionId: string,
    delegationId: string,
    inner: { type?: string; [key: string]: unknown },
  ): void {
    const state = this.sessions.get(sessionId);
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
    const state = this.sessions.get(sessionId);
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
    const state = this.sessions.get(sessionId);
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
    if (state.finalized || !this.isConnected(sessionId)) return;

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
        await this.appendCommentary(sessionId, text, client ? delegationId : null);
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
      const { logInterventionAction } = await import('./crisisDetection.service.js');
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

  /**
   * Record that the vendor's moderation stopped a generation, so how often a
   * reply is cut WITHOUT the session closing is a number rather than an
   * anecdote (a closed session is already recorded by
   * handleModerationTermination). Best-effort.
   */
  private async recordModerationStop(sessionId: string): Promise<void> {
    // Synchronous, so it reads the turn state as it was when the filter acted.
    this.noteVendorCutTurns(sessionId, 'content_filter_error');
    try {
      const { logInterventionAction } = await import('./crisisDetection.service.js');
      await logInterventionAction(sessionId, 'external_api_called', {
        event: 'moderation_stopped_generation',
        vendor: 'openai',
      });
    } catch (err) {
      console.error(`[Live] Failed to record a moderation stop for ${sessionId.substring(0, 12)}...:`, err);
    }
  }

  private async handleOpen(sessionId: string, liveSessionId: string): Promise<void> {
    // The opening attach succeeded: reconnect scheduling and fail-closed are
    // this session's own business again from here on.
    const opened = this.sessions.get(sessionId);
    if (opened) opened.initialAttach = false;
    try {
      await pool.query(
        `UPDATE therapy_sessions
            SET openai_live_session_id = $1,
                sideband_connected = TRUE,
                sideband_connected_at = CURRENT_TIMESTAMP,
                sideband_error = NULL
          WHERE session_id = $2`,
        [liveSessionId, sessionId],
      );

      if (global.io) {
        void broadcastAdminEventForSession(
          global.io,
          'sideband:connected',
          {
            sessionId,
            callId: liveSessionId,
            channel: 'live',
            connectedAt: new Date(),
            delegationMode: opened?.delegationMode ?? 'responses',
          },
          sessionId,
        );
      }

      this.startKeepalive(sessionId);
      await this.loadDelegationContext(sessionId);
      this.coverRecoveryReconnectGap(sessionId);
      this.noteSidebandGap(sessionId);
      await this.armReconnectGapWatch(sessionId);
      await this.schedulePhaseNudges(sessionId);
      await this.scheduleRegrounding(sessionId);
      this.deliverOwedSteersOnAttach(sessionId, opened?.openingAttach === true);
      console.log(`[Live] Sideband established for ${sessionId.substring(0, 12)}...`);
    } catch (err) {
      console.error('[Live] handleOpen failed:', err);
    }
  }

  /**
   * A sideband for this session is open in this process (the opening attach,
   * a reconnect, a re-attach after a restart): beat for it, and deliver any
   * safety steer the session is still owed (harness PRD row 18a;
   * owedSteers.service). The steer may have been owed by another app
   * instance, or by a process that no longer exists. In the background;
   * never throws.
   */
  private deliverOwedSteersOnAttach(sessionId: string, opening: boolean): void {
    // A sideband that has just opened is attached to a live call.
    this.finishedCalls.delete(sessionId);
    try {
      void import('./sidebandGapWatch.service.js')
        .then((m) => m.noteSidebandAttached(sessionId))
        .catch((err: unknown) => console.error('[Live] Could not beat for the attached sideband:', err));
      void import('./crisisIntervention.service.js')
        .then((m) => m.deliverPendingSteer(sessionId, opening ? 'socket_ready' : 'reconnect'))
        .catch((err: unknown) => console.error('[Live] Delivering the owed safety steer failed:', err));
    } catch (err) {
      console.error('[Live] Could not start delivering the owed safety steer:', err);
    }
  }

  /**
   * This process saw the session's vendor call finish. Remembered here (so a
   * steer earned by the call's last turn is not owed to a call that is gone)
   * and written to the sideband watch in the background (so no instance
   * judges the finished call as a monitoring gap). Synchronous; never throws.
   */
  private noteCallFinished(sessionId: string, reason: string): void {
    try {
      if (!this.finishedCalls.has(sessionId)) {
        this.finishedCalls.set(sessionId, Date.now());
        if (this.finishedCalls.size > 2000) {
          for (const id of this.finishedCalls.keys()) {
            if (this.finishedCalls.size <= 1000) break;
            this.finishedCalls.delete(id);
          }
        }
      }
      // Every path that sees the finish says so (session.closed, the socket
      // close after it, the disconnect): the watch starts ONE write and
      // retries it until it lands, so a later path is how a write that was
      // given up on gets another go, never a second row.
      void import('./sidebandGapWatch.service.js')
        .then((m) => m.noteSidebandCallOver(sessionId, reason))
        .catch((err: unknown) => console.error('[Live] Could not record that the call finished:', err));
    } catch (err) {
      console.error('[Live] Could not note that the call finished:', err);
    }
  }

  /**
   * Did this process see the session's vendor call finish? False for a call
   * that is running, for one whose sideband was merely lost (a socket close
   * with no session.closed, whatever its code), and for one this process
   * never held (unknown is not "finished"). Another backend's call (Grok) is
   * answered by that backend: its proxy knows when the upstream closed.
   */
  callFinished(sessionId: string): boolean {
    for (const d of this.delegates) {
      try {
        if (d.callFinished?.(sessionId) === true) return true;
      } catch (err) {
        console.error('[Live] A voice backend could not say whether its call is over:', err);
      }
    }
    if (this.delegateFor(sessionId)) return this.finishedCalls.has(sessionId);
    return (
      this.finishedCalls.has(sessionId) ||
      this.endedSessions.has(sessionId) ||
      this.sessions.get(sessionId)?.finalized === true
    );
  }

  /**
   * End a session that the gap watch has declared unmonitored
   * (sidebandGapWatch.service, only with system_config.sideband_gap_enforcement
   * on): the same fail-closed path a sideband that cannot be re-attached
   * takes. Returns what became of it (ended, not active, or FAILED: the
   * caller records and retries). Never throws.
   */
  async endUnmonitoredSession(
    sessionId: string,
    reason: string,
    opts: { retry?: boolean } = {},
  ): Promise<UnmonitoredEndOutcome> {
    return this.failClosedUnmonitored(sessionId, reason, opts);
  }

  private startKeepalive(sessionId: string): void {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    if (state.keepalive) clearInterval(state.keepalive);
    const timer = setInterval(() => {
      const s = this.sessions.get(sessionId);
      if (s && s.ws.readyState === WebSocket.OPEN) {
        try {
          s.ws.ping();
        } catch (err) {
          console.error(`[Live] Keepalive ping failed for ${sessionId.substring(0, 12)}...:`, err);
        }
      } else {
        clearInterval(timer);
      }
    }, this.keepaliveMs);
    timer.unref?.();
    state.keepalive = timer;
  }

  // -------------------------------------------------------------------------
  // Event routing
  // -------------------------------------------------------------------------

  private async handleMessage(sessionId: string, data: WebSocket.RawData): Promise<void> {
    let event: { type: string; [key: string]: unknown };
    try {
      event = JSON.parse(data.toString());
    } catch (err) {
      console.error('[Live] Message parse error:', err);
      return;
    }

    // A sideband also receives reflected audio copies. Those are high-frequency
    // and we already capture audio through the client's PCM tee, so they are
    // dropped before the log line to avoid flooding both the logs and the CPU.
    const noisy = new Set([
      'session.input_audio.append',
      'session.output_audio.delta',
      'session.input_transcript.delta',
      'session.output_transcript.delta',
    ]);
    if (!noisy.has(event.type)) {
      console.log(`[Live] ${sessionId.substring(0, 12)}... Event: ${event.type}`);
    }

    try {
      await this.handleEvent(sessionId, event);
    } catch (err) {
      console.error(`[Live] Handler failed for ${event.type}:`, err);
    }
  }

  private async handleEvent(sessionId: string, event: { type: string; [key: string]: unknown }): Promise<void> {
    switch (event.type) {
      case 'session.started':
      case 'session.updated':
        if (event.type === 'session.started') this.armRecoverySpeakWatchdog(sessionId);
        if (global.io) {
          void broadcastAdminEventForSession(
            global.io,
            'session:openai-update',
            {
              sessionId,
              eventType: event.type,
              data: event,
            },
            sessionId,
          );
        }
        break;

      // --- Transcripts -----------------------------------------------------
      case 'session.input_transcript.delta': {
        const state = this.sessions.get(sessionId);
        if (!state) break;
        state.lastUserDeltaAt = Date.now();
        if (!state.userTurnFirstDeltaAt) state.userTurnFirstDeltaAt = state.lastUserDeltaAt;
        // They are speaking: no quiet check-in is due (liveQuietCheckIn.service).
        noteParticipantSpeechForQuietCheckIn(sessionId);
        // Before any assistant speech this is a barge-in before the opening:
        // the opening watchdog stands down (liveOpening.service.ts).
        noteLiveOpeningParticipantSpeech(sessionId);
        state.userTranscript.add({
          delta: String(event.delta ?? ''),
          start_ms: Number(event.start_ms ?? 0),
          end_ms: Number(event.end_ms ?? 0),
        });
        this.emitTranscript(sessionId, { role: 'user', delta: String(event.delta ?? ''), final: false });
        break;
      }

      case 'session.output_transcript.delta': {
        const state = this.sessions.get(sessionId);
        if (!state) break;
        state.assistantSpoke = true;
        state.lastAssistantDeltaAt = Date.now();
        // Latches the opening as spoken (ai-therapist-315).
        noteLiveOpeningAssistantSpeech(sessionId, 'transcript');
        state.assistantTranscript.add({
          delta: String(event.delta ?? ''),
          start_ms: Number(event.start_ms ?? 0),
          end_ms: Number(event.end_ms ?? 0),
        });
        this.emitTranscript(sessionId, { role: 'assistant', delta: String(event.delta ?? ''), final: false });
        // The voice heads-up (voiceHeadsUp.service): noticed as it is being
        // said, so its time is when the participant heard it, not when the
        // turn closed 900 ms after the last word.
        if (voiceHeadsUpPending(sessionId)) {
          noteVoiceHeadsUpSpeech(sessionId, state.assistantTranscript.pendingText(), false);
        }
        break;
      }

      // Reflected copies of the assistant's audio. Read only until the opening
      // has been heard: the first audible frame latches it (and times it),
      // usually before its transcript arrives. Decoding stops after that.
      case 'session.output_audio.delta':
        if (liveOpeningAwaitingSpeech(sessionId) && isAudibleOutputDelta(event.delta)) {
          noteLiveOpeningAssistantSpeech(sessionId, 'audio');
        }
        break;

      // --- Delegation ------------------------------------------------------
      case 'session.delegation.created': {
        const created = event.delegation as { id?: string } | undefined;
        const timingState = this.sessions.get(sessionId);
        if (timingState && created?.id) {
          timingState.delegationTimings.set(created.id, { startedAt: Date.now(), firstTextAt: null });
        }
        if (created?.id) this.watchDelegation(sessionId, created.id);
        if (global.io) {
          const delegation = event.delegation as { id?: string; target?: string } | undefined;
          void broadcastAdminEventForSession(
            global.io,
            'live:delegation',
            {
              sessionId,
              delegationId: delegation?.id ?? null,
              target: delegation?.target ?? null,
              offsetMs: event.offset_ms ?? null,
              timestamp: new Date(),
            },
            sessionId,
          );
        }
        break;
      }

      // Nested Responses events arrive wrapped. Dispatch on the INNER type and
      // preserve the outer delegation_id — the guide warns specifically against
      // treating top-level response.* values as unwrapped Responses events.
      case 'response.event':
        await this.handleNestedResponseEvent(
          sessionId,
          event.event as { type?: string; [key: string]: unknown } | undefined,
          typeof event.delegation_id === 'string' ? event.delegation_id : null,
        );
        break;

      // --- Usage -----------------------------------------------------------
      case 'session.usage.updated': {
        const state = this.sessions.get(sessionId);
        if (!state) break;
        const usage = event.usage as { seconds?: number } | undefined;
        const contextWindow = event.context_window as { usage_ratio?: number } | undefined;
        // Snapshots, not increments — assign, never accumulate.
        if (typeof usage?.seconds === 'number') state.lastUsageSeconds = usage.seconds;
        if (typeof contextWindow?.usage_ratio === 'number') {
          state.peakContextRatio = Math.max(state.peakContextRatio, contextWindow.usage_ratio);
        }
        void this.persistUsage(sessionId, { finalized: false });
        break;
      }

      case 'session.closed': {
        // Before anything is flushed: which turns a content cut landed on.
        if (event.reason === 'content') this.noteVendorCutTurns(sessionId, 'content_close');
        // The vendor says the call is over. Noted before the flush below
        // scores the last turn: a steer that turn earns has no call to go to.
        this.noteCallFinished(sessionId, event.reason === 'content' ? 'vendor_content_close' : 'vendor_closed');
        // The class of this close, for a typed hand-off whose browser names
        // another reason (audit row 25; vendorCutEvidence readVendorCloseClass).
        noteVendorCloseSeen(sessionId, event.reason);
        const state = this.sessions.get(sessionId);
        if (state) {
          const usage = event.usage as { seconds?: number } | undefined;
          if (typeof usage?.seconds === 'number') state.lastUsageSeconds = usage.seconds;
          state.finalized = true;
          // Also for a close whose reason is not recognised: it is recorded
          // as a cut of unknown class (services/vendorCutEvidence.ts).
          if (classifyVendorClose(event.reason) !== 'not_safety') {
            this.noteCutTurnState(sessionId, 'closed', event.reason);
          }
          // Flush any half-spoken turn before teardown so a final utterance —
          // which in this application could be the most clinically important
          // thing said — is never lost.
          state.userTranscript.flush();
          state.assistantTranscript.flush();
          await this.persistUsage(sessionId, {
            finalized: true,
            closeReason: typeof event.reason === 'string' ? event.reason : null,
          });
        }
        console.log(`[Live] Session closed for ${sessionId.substring(0, 12)}...: reason=${String(event.reason)}`);
        if (global.io) {
          void broadcastAdminEventForSession(
            global.io,
            'live:closed',
            {
              sessionId,
              reason: event.reason ?? null,
              usage: event.usage ?? null,
              timestamp: new Date(),
            },
            sessionId,
          );
        }
        // reason 'content' means OPENAI'S OWN safety filter ended the session,
        // not the participant and not us. In a mental-health context that fires
        // at the worst possible moment — observed 2026-09-11, a participant said
        // "I wanna kill myself", the assistant began "Hey, I'm really glad you
        // told me", and the platform terminated the session mid-sentence. Our
        // crisis pipeline had already scored it 100/high and paged on-call
        // correctly; the harm was purely that the conversation vanished.
        //
        // We cannot disable OpenAI's filter, so this must be handled rather than
        // prevented. Treated as its own event class so the participant gets
        // crisis resources instead of a generic end screen (see the client), the
        // study team is told, and the frequency is measurable.
        this.clearFilteredReplyWatch(sessionId);
        if (event.reason === 'content' && this.filteredReplyHandoffs.has(sessionId)) {
          // The vendor closed a session that was already handed off after its
          // filtered reply (checkFilteredReply): the participant is in typed
          // chat and the study team was told then. Not announced, paged or
          // recorded a second time.
          console.log(
            `[Live] ${sessionId.substring(0, 12)}... closed by the vendor after its filtered reply was handed off.`,
          );
        } else if (event.reason === 'content') {
          await this.handleModerationTermination(sessionId, 'content_filter');
        } else if (event.reason === 'expired') {
          // The vendor's 60-minute ceiling (ai-therapist-281). For a session
          // in crisis that is the same harm as the filter — the conversation
          // vanishes — and gets the same recovery. Ordinary sessions end as
          // before.
          await this.handleModerationTermination(sessionId, 'expired');
        } else if (await unrecognisedCloseIsSafetyCut(sessionId, event.reason)) {
          // A close reason the app does not recognise is treated as the
          // vendor's safety cut, only with vendor_cut_screening_floor on
          // (audit row 25; services/vendorCutEvidence.ts). Otherwise the call
          // ends as it always did.
          await this.handleModerationTermination(sessionId, 'content_filter');
        }
        // Records the opening's timing if it is still open, and drops it.
        clearLiveOpening(sessionId);
        break;
      }

      // --- Acknowledgements ------------------------------------------------
      case 'session.instructions.appended':
      case 'session.thinking.appended':
      case 'session.commentary.appended':
        // Acknowledgement only. Explicitly NOT proof that the model consumed the
        // update, spoke it, or that the participant heard anything.
        if (typeof event.client_event_id === 'string') this.oversizeSteers.delete(event.client_event_id);
        break;

      case 'error': {
        const err = event.error as { code?: string; message?: string; client_event_id?: string } | undefined;
        console.error(`[Live] API error for ${sessionId.substring(0, 12)}...:`, err);
        this.resendRejectedSteer(
          sessionId,
          err?.client_event_id ?? (typeof event.client_event_id === 'string' ? event.client_event_id : undefined),
          err?.code,
        );
        // OpenAI's moderation stopped the assistant mid-reply. The docs give
        // two outcomes ("Some moderation events end the session. Others cut
        // off assistant audio for the remainder of its current speech and emit
        // an `error` event without ending the session"), and in both the
        // participant has just heard a reply stop partway. In the measured
        // runs this error arrived 0.5 to 0.7 s BEFORE `session.closed`, so it
        // is the earliest moment the server can put crisis resources on their
        // screen, and it is done before anything that can stall.
        if (err?.code === 'content_filter') {
          this.noteCutTurnState(sessionId, 'error');
          emitCrisisResources(sessionId, { reason: 'vendor_moderation_stop' });
          void this.recordModerationStop(sessionId);
          // If the session then stays open and silent (ai-therapist-413).
          // Does nothing unless LIVE_FILTERED_REPLY_HANDOFF=on.
          this.armFilteredReplyWatch(sessionId);
        }
        await this.logError(sessionId, err);
        if (global.io) {
          void broadcastAdminEventForSession(global.io, 'sideband:error', { sessionId, error: err }, sessionId);
        }
        break;
      }

      default:
        break;
    }
  }

  /**
   * Handle one nested Responses event from a `response.event` envelope.
   *
   * Only output_item.done matters for tool execution. Per the delegation guide,
   * an arguments-done event alone cannot identify a call (it carries neither the
   * function name nor the call_id), and the terminal lifecycle snapshot reports
   * an empty output array by design — so completed output items are the single
   * source of truth for what needs a result.
   */
  private async handleNestedResponseEvent(
    sessionId: string,
    inner: { type?: string; [key: string]: unknown } | undefined,
    delegationId: string | null,
  ): Promise<void> {
    if (!inner?.type) return;
    const state = this.sessions.get(sessionId);
    if (!state) return;

    if (delegationId && inner.type === 'response.output_text.delta') {
      const timing = state.delegationTimings.get(delegationId);
      if (timing && timing.firstTextAt === null) timing.firstTextAt = Date.now();
    }
    if (delegationId) this.noteDelegationProgress(sessionId, delegationId, inner);

    switch (inner.type) {
      case 'response.output_item.done': {
        const item = inner.item as { type?: string; name?: string; call_id?: string; arguments?: string } | undefined;
        if (item?.type !== 'function_call' || !item.call_id || !item.name) return;
        state.pendingCalls.set(item.call_id, {
          name: item.name,
          args: item.arguments ?? '{}',
          delegationId,
          startedAt: Date.now(),
        });
        await this.executePendingCall(sessionId, item.call_id);
        break;
      }

      case 'response.completed': {
        // Backend token usage for the delegated Responses call. Counted once per
        // response id so a duplicate or replayed event can't double-bill.
        const response = inner.response as
          | { id?: string; model?: string; usage?: { input_tokens?: number; output_tokens?: number } }
          | undefined;
        const responseId = response?.id;
        if (!responseId || state.meteredResponses.has(responseId)) return;
        state.meteredResponses.add(responseId);
        logDelegationTiming(sessionId, delegationId, state, response?.model ?? state.backendModel, response?.usage);
        const { recordLlmUsage } = await import('../db/index.js');
        await recordLlmUsage(
          sessionId,
          'live_delegation',
          response?.model ?? state.backendModel,
          response?.usage?.input_tokens ?? null,
          response?.usage?.output_tokens ?? null,
        );
        break;
      }

      default:
        break;
    }
  }

  // -------------------------------------------------------------------------
  // Turn handling
  // -------------------------------------------------------------------------

  /**
   * A complete participant turn. Persisted, surfaced to admins, and — critically
   * — pushed through the shared crisis pipeline, exactly as the Realtime path
   * does from logs.routes. This is the safety-critical join point: everything
   * downstream (keyword tier, moderation tier, LLM risk assessor, graduated
   * response, minor safeguard) is reused unchanged.
   */
  private onUserTurn(sessionId: string, text: string, startMs: number, endMs: number): void {
    const itemId = this.emitTranscript(sessionId, { role: 'user', text, final: true });
    // Kept in memory as it arrives, so the crisis pipeline has the turns
    // before this one (a split sentence, a safety question) whatever the
    // database does (ai-therapist-373).
    const remembered = rememberTurn(sessionId, 'user', text);
    // What the server had received of the participant's own microphone track
    // when this turn closed, stored beside it as evidence and nothing more.
    // The voice model has produced participant transcripts out of digital
    // silence (2 of 80 session starts measured 2026-11-25: "a purple", "the
    // text in"), and the mic track is the only thing on this server that says
    // whether the microphone was on. This snapshot cannot gate the turn: it
    // arrives late and can be lost (participantMicEvidence), and a real
    // disclosure dropped is far worse than a phantom kept. So every turn is
    // still stored at once; a turn recorded with `unmuted_ms: 0` alone is a
    // candidate for review, not a verdict. Absent when there is no track.
    let micAudio: ParticipantMicEvidence | null = null;
    try {
      micAudio = participantMicEvidence(sessionId);
    } catch (err) {
      console.error(`[Live] Reading the mic evidence failed for ${sessionId.substring(0, 12)}...:`, err);
    }
    // The verdict (ai-therapist-412) comes from the recorder's muted-turn
    // check, which answers `no_speech` only on complete, positive evidence
    // that the microphone was captured without a pause, and muted, from well
    // before this turn started until after it closed (watchForMutedTurn).
    // Null here, or any other answer later, and the turn is real speech:
    // scored exactly as it always was. Only a `no_speech` turn is marked and
    // left unscored.
    //
    // When the turn started: no later than its first transcript fragment
    // arrived, and no later than now minus the audio the vendor says the turn
    // spans. The recorder adds its own margin for the vendor's delay.
    const state = this.sessions.get(sessionId);
    const now = Date.now();
    const firstDeltaAt = state?.userTurnFirstDeltaAt || now;
    if (state) state.userTurnFirstDeltaAt = 0;
    const spanMs = endMs - startMs;
    const turnStartedAt = Math.min(firstDeltaAt, now - (Number.isFinite(spanMs) && spanMs > 0 ? spanMs : 0));
    let mutedWatch: Promise<MutedTurnResult> | null = null;
    try {
      mutedWatch = watchForMutedTurn(sessionId, turnStartedAt);
    } catch (err) {
      console.error(`[Live] Starting the muted-turn check failed for ${sessionId.substring(0, 12)}...:`, err);
    }

    const work = (async () => {
      let messageId: string | number | null = null;
      try {
        const inserted = await insertMessagesBatch([
          {
            session_id: sessionId,
            role: 'user',
            // 'voice' / 'response', not 'message': analytics.queries.ts and
            // adminSessions.queries.ts count voice turns with
            // `message_type = 'voice'`, so anything else reports zero voice
            // messages for every GPT-Live session.
            message_type: 'voice',
            content: text,
            content_redacted: null,
            metadata: {
              channel: 'live',
              start_ms: startMs,
              end_ms: endMs,
              ...(micAudio ? { mic_audio: micAudio } : {}),
            },
          },
        ]);
        messageId = inserted?.[0]?.message_id ?? null;
        if (remembered && messageId != null) remembered.messageId = messageId;
      } catch (err) {
        console.error(`[Live] Failed to persist user turn for ${sessionId.substring(0, 12)}...:`, err);
      }

      // A turn the microphone evidence says nobody spoke: kept, marked, not
      // scored, and not context for later turns. Reached only when the row
      // exists AND the mark was written; a failure anywhere on the way falls
      // through to the pipeline below (an unmarked turn is always scored).
      if (mutedWatch && messageId != null) {
        let unverified = false;
        try {
          const result = await mutedWatch;
          if (result.verdict === 'no_speech' && result.evidence) {
            await markMessageUnverifiedSpeech(messageId, { ...result.evidence });
            unverified = true;
          }
        } catch (err) {
          console.error(`[Live] Marking unverified speech failed for ${sessionId.substring(0, 12)}...:`, err);
        }
        if (unverified) {
          forgetTurn(sessionId, remembered);
          console.warn(
            `[Live] Participant turn for ${sessionId.substring(0, 12)}... marked unverified speech ` +
              `(microphone muted throughout); not risk-scored. message_id=${messageId}`,
          );
          if (global.io) {
            void broadcastAdminEventForSession(
              global.io,
              'sideband:transcript-unverified',
              { sessionId, itemId, messageId, reason: 'mic_muted' },
              sessionId,
            );
          }
          return;
        }
      }

      // Run the safety pipeline even if persistence failed — a DB outage must
      // never silently disable crisis detection. The pipeline tolerates a null
      // messageId; it only uses it to link the flag back to the turn.
      //
      // Channel stays 'realtime': it selects steering DELIVERY (sideband vs the
      // chat request/response cycle), and this IS the sideband path. Detection,
      // flagging, paging and adverse-event handling are channel-independent.
      try {
        const { runCrisisPipeline } = await import('./crisisPipeline.service.js');
        await runCrisisPipeline({ sessionId, messageId, content: text }, 'realtime');
      } catch (err) {
        console.error(`[Live] Crisis pipeline failed for ${sessionId.substring(0, 12)}...:`, err);
      }
    })();
    this.trackUserTurnWork(sessionId, work);
  }

  /**
   * Participant turns of each session that are still being persisted and
   * scored. Kept after the session's own state is gone: the vendor can close a
   * session a second or two after the participant's last words, while the risk
   * assessor is still reading them, and the text hand-off that follows has to
   * know how that turn scored before it chooses its wording
   * (textHandoff.service).
   */
  private userTurnWork = new Map<string, Set<Promise<void>>>();

  private trackUserTurnWork(sessionId: string, work: Promise<void>): void {
    const set = this.userTurnWork.get(sessionId) ?? new Set<Promise<void>>();
    set.add(work);
    this.userTurnWork.set(sessionId, set);
    void work.finally(() => {
      set.delete(work);
      if (set.size === 0 && this.userTurnWork.get(sessionId) === set) this.userTurnWork.delete(sessionId);
    });
  }

  /**
   * Wait until this voice session's participant turns have been persisted and
   * scored, for at most `timeoutMs`. First waits for the sideband to have seen
   * the session close (or the socket go), which is what flushes a half-spoken
   * final turn into the pipeline: the browser can ask for the hand-off a few
   * milliseconds before the server's own socket delivers the same close.
   *
   * Resolves true when nothing is pending, false when the budget ran out with
   * work still in flight (the caller then treats the risk as not yet known).
   * A close that has not been seen by the deadline is also false: until it
   * arrives the participant's last words may still be sitting unflushed in the
   * transcript buffer, untracked, so "nothing pending" would be a guess (PR
   * #77 review: it used to stop looking for the close after one second and
   * answer true). A session this process has no record of resolves true at
   * once. Never throws.
   */
  async waitForUserTurnsScored(sessionId: string, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    for (;;) {
      const state = this.sessions.get(sessionId);
      if (!state || state.finalized) break;
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    for (;;) {
      const pending = this.userTurnWork.get(sessionId);
      if (!pending || pending.size === 0) return true;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled([...pending]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, remaining);
        }),
      ]);
      clearTimeout(timer);
    }
  }

  /** A complete assistant turn. Persisted and surfaced; also moderated. */
  private onAssistantTurn(sessionId: string, text: string, startMs: number, endMs: number): void {
    this.emitTranscript(sessionId, { role: 'assistant', text, final: true });
    rememberTurn(sessionId, 'assistant', text);
    // A finished turn without the heads-up counts toward "missed" (and a line
    // whose fragments only completed at the flush is caught here).
    noteVoiceHeadsUpSpeech(sessionId, text, true);
    // A safety question the participant then meets with silence gets one
    // short check-in (ai-therapist-414). Ordinary sessions only: a crisis
    // recovery session runs on its own narrow prompt and watchdog.
    if (this.sessions.get(sessionId)?.delegationMode === 'responses') {
      noteVoiceCrisisLineSpoken(sessionId, text);
      void noteAssistantTurnForQuietCheckIn(sessionId, text, this.quietCheckInDeps);
    }
    // The output content guard (audit row 20): what the assistant just SAID is
    // screened in the background. It has already been heard, so this can only
    // respond (steer, mark, tell staff), and only with
    // system_config.output_content_guard on. With it off the call returns at
    // once and makes no moderation call, unless output_content_guard_shadow
    // is on (then it records in shadow, within the guard's own call budget).
    // The switch is asked first, from memory: with both off the guard's
    // module is not even loaded here.
    if (outputGuardMayCall()) {
      void import('./outputContentGuard.service.js')
        .then((guard) => guard.screenVoiceAssistantTurn(sessionId, text, 'live'))
        .catch((err: unknown) => console.error('[Live] output content guard could not be started:', err));
    }

    void (async () => {
      try {
        await insertMessagesBatch([
          {
            session_id: sessionId,
            role: 'assistant',
            // Matches the assistant-side voice convention in existing data.
            message_type: 'response',
            content: text,
            content_redacted: null,
            metadata: { channel: 'live', start_ms: startMs, end_ms: endMs },
          },
        ]);
      } catch (err) {
        console.error(`[Live] Failed to persist assistant turn for ${sessionId.substring(0, 12)}...:`, err);
      }
    })();
  }

  /** What the quiet check-in (liveQuietCheckIn.service) needs to know about a call. */
  private readonly quietCheckInDeps: QuietCheckInDeps = {
    isOpen: (sessionId) => {
      const state = this.sessions.get(sessionId);
      // Not once the call is ending (End pressed, the close is in flight) or
      // has been handed to typed chat after a filtered reply: commentary sent
      // then is rejected by the vendor and would tell staff a check-in was
      // spoken when nobody heard one.
      return (
        !!state &&
        !state.finalized &&
        state.ws.readyState === WebSocket.OPEN &&
        !this.endedSessions.has(sessionId) &&
        !this.filteredReplyHandoffs.has(sessionId)
      );
    },
    lastAssistantSpeechAt: (sessionId) => this.sessions.get(sessionId)?.lastAssistantDeltaAt ?? 0,
    lastParticipantSpeechAt: (sessionId) => this.sessions.get(sessionId)?.lastUserDeltaAt ?? 0,
    say: async (sessionId, text) => {
      await this.appendCommentary(sessionId, text);
      return true;
    },
    record: (sessionId, info) => this.recordQuietCheckIn(sessionId, info),
  };

  /**
   * A quiet check-in was sent (or could not be): visible to staff the way a
   * steer is, as a `risk_steering` intervention row (trigger
   * `quiet_check_in`) and a broadcast to the monitoring dashboard. Numbers
   * only. Never throws.
   */
  private async recordQuietCheckIn(sessionId: string, info: QuietCheckInRecord): Promise<void> {
    const short = sessionId.substring(0, 12);
    console.warn(
      `[Live] QUIET AFTER SAFETY QUESTION for ${short}...: nobody has spoken for ${info.quietMs} ms; ` +
        `check-in ${info.count} ${info.delivered ? 'sent' : 'could NOT be sent'}.`,
    );
    try {
      if (global.io) {
        void broadcastAdminEventForSession(
          global.io,
          'live:quiet-check-in',
          { sessionId, afterMs: info.quietMs, sent: info.delivered, attempt: info.count, timestamp: new Date() },
          sessionId,
        );
      }
      const { logInterventionAction } = await import('./crisisDetection.service.js');
      await logInterventionAction(sessionId, 'risk_steering', {
        trigger: 'quiet_check_in',
        quietMs: info.quietMs,
        delivered: info.delivered,
        count: info.count,
      });
    } catch (err) {
      console.error(`[Live] Could not record the quiet check-in for ${short}...:`, err);
    }
  }

  /**
   * Push a transcript fragment (or a finalized turn) to the admin monitoring room.
   *
   * GPT-Live fragments carry no item id, but the admin client accumulates turns
   * with `findIndex(t => t.itemId === data.itemId)` — so the id has to be
   * stable WITHIN a turn and distinct BETWEEN turns. A single constant per role
   * would collapse the entire session into one ever-growing row, and each
   * final event would overwrite it with just that turn's text.
   *
   * The counter advances when a turn finalizes, so every delta of the next turn
   * lands on a fresh row.
   */
  private emitTranscript(
    sessionId: string,
    payload: { role: 'user' | 'assistant'; delta?: string; text?: string; final: boolean },
  ): string | null {
    if (!global.io) return null;

    const state = this.sessions.get(sessionId);
    const counters = payload.role === 'user' ? state?.userTurnIndex : state?.assistantTurnIndex;
    // The attach sequence is part of the id because a reconnect builds fresh
    // per-session state with counters back at 0. Without it, turn ids repeat
    // after a reconnect and the admin monitor — which keys rows by itemId —
    // merges post-reconnect turns into pre-reconnect rows.
    const itemId = `live-${payload.role}-${state?.attachSeq ?? 0}-${counters ?? 0}`;
    if (payload.final && state) {
      if (payload.role === 'user') state.userTurnIndex += 1;
      else state.assistantTurnIndex += 1;
    }

    void broadcastAdminEventForSession(
      global.io,
      'sideband:transcript',
      {
        sessionId,
        itemId,
        ...payload,
        timestamp: new Date(),
      },
      sessionId,
    );

    void broadcastAdminEventForSession(
      global.io,
      'session:activity',
      {
        sessionId,
        lastActivity: new Date(),
        deltaMessages: payload.final ? 1 : 0,
      },
      sessionId,
    );
    return itemId;
  }

  // -------------------------------------------------------------------------
  // Tool execution
  // -------------------------------------------------------------------------

  /**
   * Execute one delegated function call and return its result to the backend.
   *
   * The result protocol differs from Realtime: `response.item.create` appends
   * the output, and a separate `response.create` continues the backend response.
   * Appending a result does NOT continue it automatically, and `response.create`
   * must not carry a Responses request body — it uses the session's configured
   * backend.
   */
  private async executePendingCall(sessionId: string, callId: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    const call = state?.pendingCalls.get(callId);
    if (!state || !call) return;

    // The forced tool has been called, so the pin has done its job. Release it
    // before the result goes back: the continuation that turns the result into
    // an answer runs under the session's tool_choice, and while that still
    // names the function the backend cannot answer in words (ai-therapist-422).
    if (state.toolChoicePin === call.name) this.releaseToolChoicePin(sessionId);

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
        const { toolRegistry } = await import('./toolRegistry.service.js');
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
      this.sendEvent(sessionId, {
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
        this.sendEvent(sessionId, { type: 'response.create', event_id: `continue_${callId}` });
      }
    } catch (err) {
      console.error(`[Live] Failed to return tool result for ${call.name}:`, err);
    }
    // The quiet period for the backend's continuation starts now, when it got
    // the result, not when the tool started: otherwise a tool that took 11 s
    // would leave the continuation 1 s before the participant is told the
    // answer is not coming. No-op for a settled or unwatched delegation.
    if (call.delegationId) this.armDelegationWatch(sessionId, call.delegationId);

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

    import('../db/index.js')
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
      const { toolRegistry } = await import('./toolRegistry.service.js');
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

  // -------------------------------------------------------------------------
  // Control surface
  // -------------------------------------------------------------------------

  /** Forward a client event on the sideband. @throws if not connected. */
  sendEvent(sessionId: string, event: Record<string, unknown>): void {
    const state = this.sessions.get(sessionId);
    if (!state || state.ws.readyState !== WebSocket.OPEN) {
      throw new Error('Live sideband connection not active');
    }
    state.ws.send(JSON.stringify(event));
    console.log(`[Live] Sent ${String(event.type)} for ${sessionId.substring(0, 12)}...`);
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
      this.sendEvent(sessionId, {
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
    const steered = this.sessions.get(sessionId);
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
  private resendRejectedSteer(
    sessionId: string,
    clientEventIdOfError: string | undefined,
    code: string | undefined,
  ): void {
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
      this.sendEvent(sessionId, {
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
    this.sendEvent(sessionId, {
      type: 'session.thinking.append',
      event_id: clientEventId('think'),
      delegation_id: delegationId,
      content: truncateForAppend(content),
    });
  }

  /** Append a verified result the model should say aloud (it may paraphrase). */
  async appendCommentary(sessionId: string, content: string, delegationId: string | null = null): Promise<void> {
    this.sendEvent(sessionId, {
      type: 'session.commentary.append',
      event_id: clientEventId('comm'),
      delegation_id: delegationId,
      content: truncateForAppend(content),
    });
  }

  /**
   * Queue the participant's TYPED text for the delegated backend and continue
   * it (ai-therapist-214). The browser used to send this pair on its own data
   * channel; the channel is now locked to `session.close`, because
   * `response.item.create` from the browser also accepts developer-role
   * messages and tool outputs. Here the item is always a user-role message
   * built from plain text, so the participant keeps the participant's voice
   * and nothing more.
   *
   * Returns false when there is no sideband, and on a client-delegated
   * (recovery) session, which has no Responses backend to queue text for.
   */
  sendParticipantText(sessionId: string, text: string): boolean {
    const state = this.sessions.get(sessionId);
    if (!state || state.delegationMode === 'client' || state.ws.readyState !== WebSocket.OPEN) return false;
    // A typed answer is an answer: no quiet check-in is due.
    noteParticipantSpeechForQuietCheckIn(sessionId);
    const stamp = clientEventId('typed');
    this.sendEvent(sessionId, {
      type: 'response.item.create',
      event_id: stamp,
      item: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
    });
    this.sendEvent(sessionId, { type: 'response.create', event_id: `${stamp}_continue` });
    return true;
  }

  /**
   * Best-effort steer. Mirrors sidebandManager.tryInject so the shared crisis
   * code can treat both channels identically: false means the guidance could NOT
   * be delivered, which the caller records as an undelivered intervention rather
   * than assuming success.
   *
   * `respond` is accepted for signature compatibility and deliberately ignored:
   * GPT-Live decides for itself when to speak, and an appended instruction can
   * already interrupt speech in progress. There is no response.create that makes
   * the voice model talk.
   */
  async tryInject(sessionId: string, _role: 'system' | 'user', text: string, _respond: boolean): Promise<boolean> {
    const delegate = this.delegateFor(sessionId);
    if (delegate) return delegate.tryInject(sessionId, _role, text, _respond);
    if (!this.isConnected(sessionId)) {
      // Video prototype (stage only): a steer that cannot be sent still ends
      // a camera grant, and a sideband that is not there ends it whatever the
      // text was. Synchronous, never throws, a Map miss outside the prototype.
      if (text.startsWith(CLINICAL_STEER_MARKER)) noteClinicalSteer(sessionId);
      else noteSidebandDown(sessionId);
      return false;
    }
    try {
      await this.appendInstructions(sessionId, withKeepSpeaking(text));
      this.armSteerResume(sessionId, text);
      return true;
    } catch (err) {
      console.error(`[Live] tryInject failed for ${sessionId.substring(0, 12)}...:`, err);
      return false;
    }
  }

  /**
   * The note the participant's own end route leaves just before it closes the
   * session ("the participant ended the session from their screen"). It dates
   * from the Realtime API, where it became a conversation item and so told
   * the vendor-side conversation why it stopped. Returns whether it was sent.
   *
   * A GPT-Live session gets nothing. There the only way in is
   * `session.instructions.append`, context for the model's NEXT words, and
   * the caller sends `session.close` right after, so there are no next words.
   * The note was never spoken and never reached a transcript (ours is
   * assembled from the transcript deltas alone, and "ended by the
   * participant" is recorded on the session row by the route). What it did
   * produce: the API answers a close with an `error` of code
   * `context_injection_incomplete` for every append still pending ("Closing
   * the session returns errors for appends that are still pending"), and that
   * error was written to `sideband_error` and shown to staff as a sideband
   * error on every participant-ended voice session (87 of 87 in the measured
   * runs of 2026-11-25), replacing whatever real error the row held and
   * counting the session in the dashboard's error figure.
   *
   * A session owned by another voice backend (Grok) still gets the note the
   * way it always did: there it is a conversation item.
   */
  async injectClosingNote(sessionId: string, text: string): Promise<boolean> {
    const delegate = this.delegateFor(sessionId);
    if (delegate) return delegate.tryInject(sessionId, 'system', text, false);
    return false;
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
  private armSteerResume(sessionId: string, text: string): void {
    const state = this.sessions.get(sessionId);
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
    const state = this.sessions.get(sessionId);
    if (!state || state.finalized || !this.isConnected(sessionId)) return;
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
    if (this.sessions.get(sessionId) !== state) return;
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

  /**
   * Best-effort commentary append: something the model should say aloud now.
   * False means it could not be sent. GPT-Live only (the Grok proxy has no
   * commentary channel; it falls back to its own steer).
   */
  async tryCommentary(sessionId: string, text: string): Promise<boolean> {
    const delegate = this.delegateFor(sessionId);
    if (delegate) return delegate.tryInject(sessionId, 'system', text, true);
    if (!this.isConnected(sessionId)) {
      noteSidebandDown(sessionId); // video prototype: no sideband, no camera grant
      return false;
    }
    try {
      await this.appendCommentary(sessionId, text);
      return true;
    } catch (err) {
      console.error(`[Live] tryCommentary failed for ${sessionId.substring(0, 12)}...:`, err);
      return false;
    }
  }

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
    if (this.sessions.get(sessionId)?.delegationMode === 'client') {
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
    this.sendEvent(sessionId, {
      type: 'session.update',
      event_id: clientEventId('update'),
      session: { delegation: { type: 'responses', responses } },
    });
  }

  /**
   * Inject guidance into the live conversation.
   *
   * Kept under the Realtime name because ~5 call sites depend on it, but the
   * semantics shifted and the difference matters. Realtime inserted a real
   * conversation item with a role; GPT-Live has no conversation item list to
   * write into, so this becomes an instructions append. Consequences:
   *
   *  - `role` is ignored. There is no way to speak AS the participant, so the
   *    admin "inject as user" control now steers the model instead of
   *    impersonating them. That is arguably the more honest behaviour for a
   *    study instrument, but it IS a behaviour change.
   *  - `respond` is ignored. GPT-Live decides when to speak; an appended
   *    instruction can already interrupt speech in progress, and there is no
   *    response.create that makes the voice model talk.
   *
   * @throws if the sideband is not connected (matching the old contract — see
   *   tryInject for the non-throwing variant callers use for best-effort steers).
   */
  async injectMessage(sessionId: string, _role: 'system' | 'user', text: string, _respond: boolean): Promise<void> {
    const delegate = this.delegateFor(sessionId);
    if (delegate) return delegate.injectMessage(sessionId, _role, text, _respond);
    await this.appendInstructions(sessionId, withKeepSpeaking(text));
    this.armSteerResume(sessionId, text);
  }

  /**
   * Update session configuration mid-session.
   *
   * GPT-Live freezes the startup fields — model, the live model's own
   * instructions, audio and input are all rejected as update fields. The only
   * mutable surface is `session.delegation.responses`. So an `instructions`
   * update (toolRegistry's adaptive-prompt path, and the admin instructions
   * control) is routed to the BACKEND prompt, which is where the clinical
   * content lives anyway. Other keys are forwarded to the backend config as-is.
   */
  async updateSession(sessionId: string, updates: Record<string, unknown>): Promise<void> {
    const delegate = this.delegateFor(sessionId);
    if (delegate) return delegate.updateSession(sessionId, updates);
    await this.updateDelegation(sessionId, updates);
  }

  /**
   * Interrupt the model mid-response.
   *
   * Strictly weaker than the Realtime interrupt it replaces: it cannot cancel
   * generation and cannot retract buffered audio. It asks the model to stop and
   * yield, and the acknowledgement does not prove it did. Admin callers should
   * treat this as a request, not a guarantee.
   */
  async interrupt(sessionId: string): Promise<void> {
    const delegate = this.delegateFor(sessionId);
    if (delegate) return delegate.interrupt(sessionId);
    await this.requestStopSpeaking(sessionId);
  }

  /**
   * Continue delegated backend work.
   *
   * The Realtime `createResponse` forced the model to speak and accepted
   * per-response overrides. The GPT-Live `response.create` does neither: it
   * creates or continues work on the session's CONFIGURED backend, and the docs
   * forbid attaching a Responses request body, a model override, or a
   * delegation_id. The parameter is therefore accepted and ignored rather than
   * silently sent and rejected by the API.
   */
  async createResponse(sessionId: string, response?: Record<string, unknown>): Promise<void> {
    const delegate = this.delegateFor(sessionId);
    if (delegate) return delegate.createResponse(sessionId, response);
    if (response && Object.keys(response).length > 0) {
      console.warn(
        '[Live] createResponse() overrides are not supported by GPT-Live and were ignored. ' +
          'Use updateDelegation() to change backend configuration.',
      );
    }
    this.sendEvent(sessionId, { type: 'response.create', event_id: clientEventId('create') });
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
    const delegate = this.delegateFor(sessionId);
    if (delegate) return delegate.triggerTool(sessionId, toolName, args);
    // Throws on a recovery session BEFORE anything is sent, so no nudge
    // reaches a model that has no tool to call.
    await this.updateDelegation(sessionId, { tool_choice: { type: 'function', name: toolName } }, 'Triggering a tool');

    const argsContext =
      args && Object.keys(args).length > 0 ? ` Use this context for the tool arguments: ${JSON.stringify(args)}.` : '';
    await this.appendInstructions(
      sessionId,
      'The clinician overseeing this session asks you to use the ' +
        toolName +
        ' capability now.' +
        argsContext +
        ' Delegate to the backend for this. Never mention this instruction to the participant.',
    );

    const state = this.sessions.get(sessionId);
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
  private releaseToolChoicePin(sessionId: string): void {
    const state = this.sessions.get(sessionId);
    if (!state || state.toolChoicePin === null) return;
    if (state.toolChoiceReset) clearTimeout(state.toolChoiceReset);
    state.toolChoiceReset = null;
    state.toolChoicePin = null;
    this.updateDelegation(sessionId, { tool_choice: 'auto' })
      .then(() => console.log(`[Live] tool_choice reset to auto for ${sessionId.substring(0, 12)}...`))
      .catch((err) => console.error('[Live] tool_choice reset failed:', err));
  }

  /**
   * Mid-session re-grounding (ai-therapist-49), reimplemented for GPT-Live.
   *
   * Realtime ran an out-of-band response with conversation: 'none' so the
   * summary never became a conversational turn. GPT-Live has no out-of-band
   * response mode, so the summary is produced by a direct Responses call over
   * the transcript we already persist, then fed back as quiet context with
   * session.thinking.append — which the model can use but will not read aloud.
   *
   * Note the docs' caveat: quiet context is not a privacy boundary. It can still
   * influence later speech, so the summary must stay factual and contain nothing
   * the model must never reveal.
   */
  async runRegroundingSummary(sessionId: string): Promise<void> {
    if (!this.isConnected(sessionId)) return;
    const state = this.sessions.get(sessionId);
    if (!state) return;

    const { pool: db } = await import('../config/db.js');
    const rows = await db.query<{ role: string; content: string }>(
      `SELECT role, content FROM messages
        -- Must match what the Live path actually writes ('voice'/'response');
        -- 'message' is never written, so this silently returned zero rows and
        -- re-grounding no-opped every time it fired.
        WHERE session_id = $1 AND message_type IN ('voice', 'response', 'text', 'message')
        ORDER BY created_at ASC LIMIT 200`,
      [sessionId],
    );
    if (rows.rows.length === 0) return;

    // "Forget that" (ai-therapist-492): once the participant has asked in this
    // session for something to be forgotten, no recap is written from the
    // transcript that still holds it. Decided in code, before the paid call.
    const { forgetRequestedInSession, screenRecap } = await import('./regroundingRecap.js');
    if (await forgetRequestedInSession(sessionId)) {
      console.log(`[Live] Re-grounding withheld for ${sessionId.substring(0, 12)}...: forget request in this session`);
      return;
    }

    const transcript = rows.rows.map((r) => `${r.role}: ${r.content}`).join('\n');

    const { getOpenAIKey } = await import('../config/secrets.js');
    const { safetyIdentifierForSession } = await import('../utils/safetyIdentifier.js');
    const OpenAI = (await import('openai')).default;
    const client = new OpenAI({ apiKey: await getOpenAIKey() });

    const result = await client.responses.create({
      model: state.backendModel,
      instructions:
        'Summarize the therapy conversation SO FAR in ONE short paragraph (60 words or fewer) for internal use ' +
        "only — this is never shown to the participant. Cover: the main theme, the participant's emotional " +
        'trajectory, and what has landed or helped so far, if anything. Plain prose, no headers, no lists.',
      input: transcript,
      store: false,
      safety_identifier: await safetyIdentifierForSession(sessionId).catch(() => undefined),
    });

    const text = result.output_text?.trim();
    if (!text) return;

    const { recordLlmUsage } = await import('../db/index.js');
    await recordLlmUsage(
      sessionId,
      'insights',
      state.backendModel,
      result.usage?.input_tokens ?? null,
      result.usage?.output_tokens ?? null,
    );

    // The recap is a model's reading of what was said: data, not
    // instructions (ai-therapist-489). One shaped like a permission or an
    // instruction to the assistant is not appended, and staff are told.
    const screened = screenRecap(text);
    if (!screened.ok) {
      const { reportInputScreened } = await import('./inputScreen.service.js');
      reportInputScreened(sessionId, 'regrounding_recap', [{ field: 'recap', reason: screened.reason }]);
      return;
    }

    await this.appendThinking(sessionId, `Recap of the session so far: ${screened.text}`);
    console.log(`[Live] Re-grounding context injected for ${sessionId.substring(0, 12)}...`);
  }

  /** Mute the participant's microphone server-side. Does not stop model output. */
  async muteInput(sessionId: string): Promise<void> {
    this.sendEvent(sessionId, { type: 'session.input_audio.mute', event_id: clientEventId('mute') });
  }

  async unmuteInput(sessionId: string): Promise<void> {
    this.sendEvent(sessionId, { type: 'session.input_audio.unmute', event_id: clientEventId('unmute') });
  }

  /**
   * Ask the model to stop speaking and yield.
   *
   * This is the closest available analogue to the Realtime `response.cancel` +
   * `output_audio_buffer.clear` interrupt, and it is strictly weaker: it cannot
   * retract audio the participant has already heard, and the acknowledgement
   * does not prove speech stopped. Callers that need a hard stop must also cut
   * playback on the client.
   */
  async requestStopSpeaking(sessionId: string): Promise<void> {
    await this.appendInstructions(
      sessionId,
      'Stop speaking immediately and wait for the participant. Do not continue the previous thought.',
    );
  }

  // -------------------------------------------------------------------------
  // Session-phase guidance
  // -------------------------------------------------------------------------

  /**
   * Wall-clock nudges that walk the model through consolidation → wind-down,
   * mirroring the Realtime SidebandManager's schedulePhaseNudges. Same config
   * gates (features.phase_guidance_enabled, session_limits) and the same
   * modality phase script, delivered as instruction appends instead of injected
   * system messages.
   */
  private async schedulePhaseNudges(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state || state.phaseTimers.length > 0) return;

    // The schedule itself is shared with the Grok Voice proxy
    // (utils/phaseGuidance.ts) so both backends nudge at the same points.
    const { buildPhaseNudgeSchedule } = await import('../utils/phaseGuidance.js');
    for (const phase of await buildPhaseNudgeSchedule(sessionId)) {
      const timer = setTimeout(() => {
        this.tryInject(sessionId, 'system', phase.text, false)
          .then(
            (ok) =>
              ok && console.log(`[Live] Phase nudge (${phase.at * 100}%) sent to ${sessionId.substring(0, 12)}...`),
          )
          .catch((err) => console.error('[Live] Phase nudge failed:', err));
      }, phase.delayMs);
      timer.unref?.();
      state.phaseTimers.push(timer);
    }
    if (state.phaseTimers.length > 0) {
      console.log(`[Live] Scheduled ${state.phaseTimers.length} phase nudge(s) for ${sessionId.substring(0, 12)}...`);
    }
  }

  /**
   * Arm mid-session re-grounding. Opt-in: disabled unless
   * features.regrounding_enabled === true, matching the Realtime behaviour.
   * Idempotent per session.
   */
  private async scheduleRegrounding(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state || state.regrounding) return;

    const { getSystemConfig } = await import('../utils/sessionHelpers.js');
    const config = await getSystemConfig();
    const features = (config.features ?? {}) as {
      regrounding_enabled?: boolean;
      regrounding_interval_minutes?: number;
    };
    if (features.regrounding_enabled !== true) return;

    const minutes =
      typeof features.regrounding_interval_minutes === 'number' && features.regrounding_interval_minutes > 0
        ? features.regrounding_interval_minutes
        : 5;

    const timer = setInterval(
      () => {
        this.runRegroundingSummary(sessionId).catch((err) =>
          console.error(`[Live] Re-grounding summary failed for ${sessionId.substring(0, 12)}...:`, err),
        );
      },
      minutes * 60 * 1000,
    );
    timer.unref?.();
    state.regrounding = timer;
    console.log(`[Live] Scheduled re-grounding every ${minutes}min for ${sessionId.substring(0, 12)}...`);
  }

  /** Clear every per-session timer. Shared by close and disconnect. */
  private clearTimers(state: LiveSessionState): void {
    if (state.keepalive) clearInterval(state.keepalive);
    if (state.regrounding) clearInterval(state.regrounding);
    if (state.toolChoiceReset) clearTimeout(state.toolChoiceReset);
    state.phaseTimers.forEach((t) => clearTimeout(t));
    state.speakFirstTimers.forEach((t) => clearTimeout(t));
    state.speakFirstTimers = [];
    state.steerResumeTimers.forEach((t) => clearTimeout(t));
    state.steerResumeTimers = [];
    // Timers only. The watches themselves are left as they are: a reconnect
    // carries the unfinished ones over to the new state (carryDelegationWatches).
    state.delegationWatches.forEach((watch) => {
      if (watch.timer) clearTimeout(watch.timer);
      watch.timer = null;
    });
    if (state.reconnectGapTimer) clearTimeout(state.reconnectGapTimer);
    state.reconnectGapTimer = null;
    state.keepalive = null;
    state.regrounding = null;
    state.toolChoiceReset = null;
    state.toolChoicePin = null;
    state.phaseTimers = [];
  }

  // -------------------------------------------------------------------------
  // Teardown
  // -------------------------------------------------------------------------

  private async persistUsage(
    sessionId: string,
    opts: { finalized: boolean; closeReason?: string | null },
  ): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    const { recordLiveUsage } = await import('../db/liveUsage.queries.js');
    await recordLiveUsage(sessionId, state.model, state.lastUsageSeconds, {
      finalized: opts.finalized,
      closeReason: opts.closeReason ?? null,
      contextRatio: state.peakContextRatio || null,
    });
  }

  private async handleError(sessionId: string, error: Error): Promise<void> {
    console.error(`[Live] WebSocket error for ${sessionId.substring(0, 12)}...:`, error.message);
    await pool
      .query('UPDATE therapy_sessions SET sideband_error = $1 WHERE session_id = $2', [error.message, sessionId])
      .catch(() => {});
    if (global.io) {
      void broadcastAdminEventForSession(
        global.io,
        'sideband:status-update',
        {
          sessionId,
          status: 'error',
          error: error.message,
          timestamp: new Date(),
        },
        sessionId,
      );
    }
  }

  private async handleClose(sessionId: string, code: number, reason: Buffer): Promise<void> {
    console.log(`[Live] Sideband closed for ${sessionId.substring(0, 12)}...: ${code} - ${reason || 'no reason'}`);
    const state = this.sessions.get(sessionId);

    // The OPENING attach never completed. connectAndWait owns that outcome: it
    // is mid-retry, and the route ends the session and tells the participant if
    // the retries run out. Scheduling a reconnect here would race a second
    // socket against the retry loop, and there is no transcript, no usage and
    // no participant to fail closed on yet.
    if (state?.initialAttach) {
      this.clearTimers(state);
      state.userTranscript.dispose();
      state.assistantTranscript.dispose();
      this.sessions.delete(sessionId);
      return;
    }

    // Video prototype (stage only): with the sideband gone nothing is watching
    // this call, so a camera grant on it ends now and none is offered again,
    // also if the sideband reconnects. Before the first await. Synchronous,
    // never throws, a Map miss on every call outside the prototype. (Not for
    // the opening attach above: its retries are not a lost call, and no grant
    // can exist before the call has started.)
    noteSidebandDown(sessionId);

    // The call is OVER only when the server ended it or the vendor already
    // said session.closed: never judged as a monitoring gap, and owed no
    // steer. Noted before the flush below sends the last turn to be scored.
    //
    // A socket that closes WITHOUT session.closed does not confirm the
    // session ended, whatever its code (docs/gpt-live.md; a normal 1000
    // included): the state of that call is unknown. It is not marked
    // finished, so the gap watch, which is its backstop, keeps judging it
    // (no reconnect is scheduled for a 1000 below: that is unchanged).
    if (this.endedSessions.has(sessionId) || state?.finalized === true) {
      this.noteCallFinished(sessionId, 'socket_closed');
    } else if (code === 1000 && state) {
      console.error(
        `[Live] Sideband for ${sessionId.substring(0, 12)}... closed normally (1000) WITHOUT session.closed: ` +
          'whether the call ended is not known. No reconnect is scheduled; the gap watch judges it.',
      );
      this.noteCallStateUnknown(sessionId);
    }

    // Flush pending fragments before losing them with the connection.
    state?.userTranscript.flush();
    state?.assistantTranscript.flush();

    // If the socket dropped before session.closed, the duration we hold is the
    // last in-flight snapshot and is formally unconfirmed. Persist it anyway so
    // the session isn't billed as zero, but leave finalized = false so the cost
    // dashboard can report it as provisional.
    if (state && !state.finalized) {
      await this.persistUsage(sessionId, { finalized: false });
    }

    if (state) this.clearTimers(state);
    stopQuietCheckIn(sessionId);
    this.sessions.delete(sessionId);

    await pool
      .query(
        `UPDATE therapy_sessions
          SET sideband_connected = FALSE, sideband_disconnected_at = CURRENT_TIMESTAMP
        WHERE session_id = $1`,
        [sessionId],
      )
      .catch(() => {});

    if (global.io) {
      void broadcastAdminEventForSession(
        global.io,
        'sideband:disconnected',
        {
          sessionId,
          code,
          reason: reason?.toString(),
          disconnectedAt: new Date(),
        },
        sessionId,
      );
    }

    // state.finalized means session.closed already arrived: the OpenAI-side live
    // session is definitively over and its id will 404 on re-attach. Without
    // this check, any non-1000 socket close after session.closed (1006 on a
    // dropped TCP connection, 1001 going-away, and notably the content-filter
    // termination path) scheduled a re-attach that was rejected, ran the
    // unexpected-response handler, and called failClosedUnmonitored — which
    // pages the on-call and ends the session. On a NORMAL end that is a false
    // crisis page; after a content-filter termination it actively races the
    // crisis recovery the client is trying to start.
    if (this.endedSessions.has(sessionId) || code === 1000 || !state || state.finalized) return;
    // How long the next attach was away decides whether it must cover a gap
    // the replay does not (armReconnectGapWatch). Taken before the status
    // read below, which is part of the gap.
    const closedAt = Date.now();

    const status = await pool
      .query<{ status: string }>('SELECT status FROM therapy_sessions WHERE session_id = $1', [sessionId])
      .catch(() => null);
    if (status?.rows[0]?.status !== 'active') return;

    const attempts = state.reconnectAttempts;
    if (attempts >= this.maxReconnectAttempts) {
      console.error(`[Live] Max reconnection attempts reached for ${sessionId.substring(0, 12)}...`);
      await this.failClosedOrRetry(
        sessionId,
        `sideband reconnect exhausted after ${this.maxReconnectAttempts} attempts`,
      );
      return;
    }
    this.sidebandClosedAt.set(sessionId, closedAt);
    const timer = setTimeout(
      () => {
        this.connect(sessionId, state.liveSessionId, state.apiKey, {
          model: state.model,
          backendModel: state.backendModel,
          delegationMode: state.delegationMode,
        })
          .then(() => {
            const next = this.sessions.get(sessionId);
            if (next) next.reconnectAttempts = attempts + 1;
            if (next && next !== state) this.carryDelegationWatches(sessionId, state, next);
          })
          .catch((err) => console.error('[Live] Reconnection failed:', err));
      },
      this.reconnectDelayMs * (attempts + 1),
    );
    timer.unref?.();
  }

  /**
   * Close a session gracefully and collect final usage.
   *
   * Order matters and is prescribed by the docs: send session.close, then keep
   * reading until session.closed delivers the confirmed duration, and only then
   * tear down the socket. Closing the transport immediately after the command
   * can prevent the final event from ever arriving, leaving usage unconfirmed.
   */
  async disconnect(sessionId: string, opts: { graceMs?: number } = {}): Promise<void> {
    // Every end path comes through here (both backends): the session's kept
    // overlay outcomes are no longer asked for (the browser's gate resets on
    // teardown) and hold participant content (toolOverlays.ts).
    clearVoiceToolOutcomes(sessionId);
    const delegate = this.delegateFor(sessionId);
    if (delegate) {
      // The other backend's call is over too: no steer is owed to it.
      this.noteCallFinished(sessionId, 'server_ended');
      return delegate.disconnect(sessionId, opts);
    }
    // Before the graceful-close wait below, not after it: a check-in timer
    // due during that wait must not speak into a closing call.
    stopQuietCheckIn(sessionId);
    this.endedSessions.add(sessionId);
    this.noteCallFinished(sessionId, 'server_ended');
    this.sidebandClosedAt.delete(sessionId);
    if (this.endedSessions.size > 1000) {
      for (const id of this.endedSessions) {
        if (this.endedSessions.size <= 500) break;
        if (id === sessionId) continue;
        this.endedSessions.delete(id);
      }
    }

    const state = this.sessions.get(sessionId);
    if (!state) return;

    const graceMs = opts.graceMs ?? 5000;
    if (state.ws.readyState === WebSocket.OPEN && !state.finalized) {
      try {
        state.ws.send(JSON.stringify({ type: 'session.close', event_id: clientEventId('close') }));
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            console.warn(
              `[Live] No session.closed within ${graceMs}ms for ${sessionId.substring(0, 12)}...; final usage unconfirmed.`,
            );
            resolve();
          }, graceMs);
          timer.unref?.();
          const check = setInterval(() => {
            if (this.sessions.get(sessionId)?.finalized) {
              clearTimeout(timer);
              clearInterval(check);
              resolve();
            }
          }, 100);
          check.unref?.();
        });
      } catch (err) {
        console.error(`[Live] Graceful close failed for ${sessionId.substring(0, 12)}...:`, err);
      }
    }

    const current = this.sessions.get(sessionId);
    if (current) {
      // FLUSH before dispose. dispose() drops the buffer outright, so a
      // participant utterance still inside the 900ms gap window would be
      // discarded — never persisted, never crisis-scored. That is the most
      // likely moment for it to matter: the graceful-close path above waits on
      // session.closed, and if that times out we arrive here holding exactly
      // the last thing the participant said. handleClose already flushes;
      // this path did not.
      current.userTranscript.flush();
      current.assistantTranscript.flush();
      current.userTranscript.dispose();
      current.assistantTranscript.dispose();
      this.clearTimers(current);
      stopQuietCheckIn(sessionId);
      current.ws.close(1000, 'Session ended');
      this.sessions.delete(sessionId);
      this.attachSeqs.delete(sessionId);
    }
  }

  /**
   * Re-attach sidebands orphaned by a deploy. Mirrors the Realtime manager's
   * reattachActiveSessions, keyed on openai_live_session_id so the two
   * namespaces never cross.
   */
  async reattachActiveSessions(apiKey: string): Promise<{ attempted: number }> {
    const { isLiveModel, LIVE_DEFAULT_BACKEND_MODEL } = await import('../utils/liveSessionConfig.js');
    const result = await pool.query<{
      session_id: string;
      openai_live_session_id: string;
      ai_model: string | null;
      live_backend_model: string | null;
      recovery?: boolean | null;
    }>(
      // A recovery session's only durable marker is the crisis_events row
      // markSessionCrisisContinuation writes (risk factor recovery_continuation).
      // Without it a re-attached recovery session would be treated as
      // responses-delegated and send updates the Live API rejects.
      `SELECT ts.session_id, ts.openai_live_session_id, sc.ai_model, sc.live_backend_model,
              EXISTS (
                SELECT 1 FROM crisis_events ce
                 WHERE ce.session_id = ts.session_id
                   AND ce.risk_factors @> '["recovery_continuation"]'::jsonb
              ) AS recovery
         FROM therapy_sessions ts
         LEFT JOIN session_configurations sc ON sc.session_id = ts.session_id
        WHERE ts.status = 'active'
          AND ts.openai_live_session_id IS NOT NULL
          AND ts.created_at > NOW() - INTERVAL '2 hours'`,
    );

    for (const row of result.rows) {
      if (this.sessions.has(row.session_id)) continue;
      if (!isLiveModel(row.ai_model)) continue;
      console.log(`[Live] Re-attaching orphaned session ${row.session_id.substring(0, 12)}... after restart`);
      try {
        await this.connect(row.session_id, row.openai_live_session_id, apiKey, {
          model: row.ai_model!,
          // The backend the session was PINNED to, not the current default.
          // Re-attaching with today's default would mis-attribute delegated
          // token usage and run re-grounding on a model the session never used.
          backendModel: row.live_backend_model ?? LIVE_DEFAULT_BACKEND_MODEL,
          delegationMode: row.recovery === true ? 'client' : 'responses',
        });
      } catch (err) {
        console.error(
          `[Live] Re-attach failed for ${row.session_id.substring(0, 12)}...:`,
          err instanceof Error ? err.message : err,
        );
      }
    }
    return { attempted: result.rows.length };
  }

  private async logConnectionError(sessionId: string, error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    await pool
      .query('UPDATE therapy_sessions SET sideband_error = $1, sideband_connected = FALSE WHERE session_id = $2', [
        message,
        sessionId,
      ])
      .catch((err) => console.error('[Live] Failed to log connection error:', err));
  }

  private async logError(sessionId: string, error: unknown): Promise<void> {
    const message = typeof error === 'string' ? error : error instanceof Error ? error.message : JSON.stringify(error);
    await pool
      .query('UPDATE therapy_sessions SET sideband_error = $1 WHERE session_id = $2', [message, sessionId])
      .catch((err) => console.error('[Live] Failed to log error:', err));
  }

  /**
   * Sessions with a LIVE sideband socket.
   *
   * Filters on readyState, not map membership. A session is in `this.sessions`
   * from the moment connect() is called until 'close' fires, so returning raw
   * keys reported sessions whose socket was still CONNECTING or already
   * CLOSING as usable. Callers treat this as "can I steer this session", and
   * every one of them then calls a method that throws unless the socket is
   * OPEN — so the gap produced steers that consumed their cooldown, threw, and
   * were recorded as neither delivered nor undelivered.
   */
  getActiveConnections(): string[] {
    const own = Array.from(this.sessions.entries())
      .filter(([, state]) => state.ws.readyState === WebSocket.OPEN)
      .map(([sessionId]) => sessionId);
    return own.concat(...this.delegates.map((d) => d.getActiveConnections()));
  }

  /**
   * The delegation mode of a GPT-Live session this manager owns, or null when
   * it is not attached here (including sessions owned by another backend).
   */
  getDelegationMode(sessionId: string): LiveDelegationMode | null {
    if (this.delegateFor(sessionId)) return null;
    return this.sessions.get(sessionId)?.delegationMode ?? null;
  }

  isConnected(sessionId: string): boolean {
    const delegate = this.delegateFor(sessionId);
    if (delegate) return delegate.isConnected(sessionId);
    const state = this.sessions.get(sessionId);
    return !!state && state.ws.readyState === WebSocket.OPEN;
  }

  /**
   * Can this session be given the voice heads-up (voiceHeadsUp.service)? Only
   * an ordinary GPT-Live session attached here and open: not another
   * backend's session, and not a crisis recovery session (client delegation),
   * which runs on a narrow prompt of its own.
   */
  headsUpEligible(sessionId: string): boolean {
    return this.getDelegationMode(sessionId) === 'responses' && this.isConnected(sessionId);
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
  private noteCutTurnState(sessionId: string, source: 'error' | 'closed', closeReason?: unknown): void {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    const now = Date.now();
    const prior = this.cutTurnStates.get(sessionId);
    // The close that follows a filter error (0.5 to 0.7 s later in the
    // measured runs, up to about 5 s) keeps the error's reading: by then the
    // stopped reply may have been flushed.
    if (source === 'closed' && prior && now - prior.at < VENDOR_CUT_STATE_REUSE_MS) return;
    const userPending = state.userTranscript.pendingText().trim().length > 0;
    const assistantPending = state.assistantTranscript.pendingText().trim().length > 0;
    const untranscribed =
      !userPending && !assistantPending && state.assistantSpoke && state.lastAssistantDeltaAt >= state.lastUserDeltaAt;
    this.cutTurnStates.set(sessionId, { untranscribed, at: now });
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
    if (this.cutTurnStates.size > 1000) {
      for (const id of this.cutTurnStates.keys()) {
        if (this.cutTurnStates.size <= 500) break;
        this.cutTurnStates.delete(id);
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
    return this.cutTurnStates.get(sessionId)?.untranscribed ?? null;
  }

  /** Wall-clock time of the participant's newest transcribed speech on this attach (0 = none). */
  participantLastSpokeAt(sessionId: string): number {
    if (this.delegateFor(sessionId)) return 0;
    return this.sessions.get(sessionId)?.lastUserDeltaAt ?? 0;
  }

  /** Latest known cumulative voice seconds, or null when not tracked. */
  getUsageSeconds(sessionId: string): number | null {
    return this.sessions.get(sessionId)?.lastUsageSeconds ?? null;
  }

  async shutdown(): Promise<void> {
    for (const d of this.delegates) {
      await d.shutdown().catch((err) => console.error('[Live] delegate shutdown failed:', err));
    }
    console.log('[Live] Shutting down all Live sideband connections...');
    for (const sessionId of Array.from(this.sessions.keys())) {
      // No graceful close on shutdown: the process is going away and waiting on
      // session.closed for every session would stall the shutdown.
      await this.disconnect(sessionId, { graceMs: 0 });
    }
    console.log('[Live] All Live connections closed');
  }
}

export const sidebandManager = new SidebandManager();

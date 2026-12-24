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

import os from 'node:os';
import WebSocket from 'ws';
import { pool } from '../config/db.js';
import { noteIntegrityEvent } from './sessionIntegrity.service.js';
import { classifyVendorClose, noteVendorCloseSeen, unrecognisedCloseIsSafetyCut } from './vendorCutEvidence.js';
import type { UnmonitoredEndOutcome } from './unmonitoredEnding.service.js';
import { broadcastAdminEventForSession } from '../utils/adminBroadcast.js';
import { emitCrisisResources } from './crisisResources.js';
import { noteClinicalSteer, noteSidebandDown } from './videoPrototype.service.js';
import { clearVoiceToolOutcomes } from './toolOverlays.js';
import { buildRecoverySpeakFirstNudge, type RecoveryCrisisContact } from '../../shared/recoveryPrompt.js';
import { noteVoiceHeadsUpSpeech, voiceHeadsUpPending } from './voiceHeadsUp.service.js';
import { noteParticipantSpeechForQuietCheckIn, stopQuietCheckIn } from './liveQuietCheckIn.service.js';
import { noteVendorFailure, noteVendorSuccess } from './vendorHealth.service.js';
import {
  claimReleasedSidebands,
  isHandoverMark,
  putBackSideband,
  readSidebandSigns,
  SILENT_S,
  type ReleasedCall,
} from '../db/sidebandHandover.queries.js';
import { INSTANCE } from '../utils/instanceId.js';
import {
  CLOSE_STATUS_MS,
  CLOSE_WRITES_MS,
  END_STATUS_MS,
  endIsShown,
  endQuietlyIfOver,
  endRequested,
  finishRequestedEnd,
  markSidebandDisconnected,
  OPEN_STEPS_MS,
  readStatusAtClose,
  REJECT_BODY_MS,
  SIDEBAND_HANDSHAKE_MS,
  STATUS_SLOW_MS,
  within,
} from './sidebandCloseStatus.js';
import {
  clearLiveOpening,
  liveOpeningAwaitingSpeech,
  noteLiveOpeningAssistantSpeech,
  noteLiveOpeningParticipantSpeech,
} from './liveOpening.service.js';
import { BackendSettings } from './sideband/backendSettings.js';
import { clientEventId } from './sideband/clientEvents.js';
import { DELEGATION_STALL_UNKNOWN_MS, SIDEBAND_REPLAY_COVERED_MS, logDelegationTiming } from './sideband/delegation.js';
import { DelegationWatcher } from './sideband/delegationWatcher.js';
import { SessionGuidance } from './sideband/sessionGuidance.js';
import { isAudibleOutputDelta, RECOVERY_SPEAK_RETRY_MS } from './sideband/speech.js';
import { type LiveDelegationMode, type LiveSessionState, type VoiceSidebandDelegate } from './sideband/state.js';
import { CLINICAL_STEER_MARKER, withKeepSpeaking } from './sideband/steers.js';
import { SteerDelivery } from './sideband/steerDelivery.js';
import { ToolCalls } from './sideband/toolCalls.js';
import { TranscriptAssembler } from './sideband/transcriptAssembler.js';
import { LiveTurns } from './sideband/turns.js';
import { VendorCutResponse } from './sideband/vendorCutResponse.js';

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

/** Between two dials of calls taken from another instance, plus as much again at random. */
const TAKEOVER_SPREAD_MS = 100;
/** One attempt to attach to such a call. */
const TAKEOVER_ATTEMPT_MS = 6_000;
/** Wait after a refused attempt: doubled each time up to the limit, give or take a quarter. */
const TAKEOVER_RETRY_MS = 2_000;
const TAKEOVER_RETRY_MAX_MS = 30_000;
/** A call with a silent holder that nobody could be attached to for this long is handled as nobody's. */
const SILENT_TRY_MS = 30_000;
/** Further looks are 2 s apart: with none done for this long, this instance could not read the watch. */
const LOOK_GAP_MS = 10_000;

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
  /** Calls taken from a holder that was silent, and that holder: if it beats after all, this instance lets go. */
  private silentHolders = new Map<string, string>();
  /** The first start-up look: the calls there were, and which of them have been attached to as nobody's. */
  private startupCalls = new Map<string, { attached: boolean }>();
  /** The last further look, and until when silence is not believed because the database was away: it was for the holders too. */
  private lookedAt = 0;
  private holdersMayBeatUntil = 0;
  /** Since when this instance has tried to get a call whose holder is silent, or that was on offer at the first look. */
  private silentSince = new Map<string, number>();
  /** Offered calls this instance could not attach to: failed attempts, and when the next is due. */
  private takeoverRetries = new Map<string, { failed: number; due: number }>();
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
  /** Sends steers and other appends, and follows up a steer that left the model silent. */
  private readonly steers = new SteerDelivery({
    session: (sessionId) => this.sessions.get(sessionId),
    isConnected: (sessionId) => this.isConnected(sessionId),
    sendEvent: (sessionId, event) => this.sendEvent(sessionId, event),
  });

  /** Watches delegated questions for an answer that is not coming. */
  private readonly delegations = new DelegationWatcher({
    session: (sessionId) => this.sessions.get(sessionId),
    isConnected: (sessionId) => this.isConnected(sessionId),
    appendCommentary: (...args) => this.appendCommentary(...args),
    takeClosedAt: (sessionId) => {
      const closedAt = this.sidebandClosedAt.get(sessionId);
      this.sidebandClosedAt.delete(sessionId);
      return closedAt;
    },
  });

  /** Runs the tools the backend calls. */
  private readonly toolCalls = new ToolCalls({
    session: (sessionId) => this.sessions.get(sessionId),
    sendEvent: (sessionId, event) => this.sendEvent(sessionId, event),
    releaseToolChoicePin: (sessionId) => this.backend.releaseToolChoicePin(sessionId),
    armDelegationWatch: (sessionId, delegationId) => this.delegations.armDelegationWatch(sessionId, delegationId),
  });

  /**
   * Participant turns of each session that are still being persisted and
   * scored. Kept after the session's own state is gone: the vendor can close a
   * session a second or two after the participant's last words, while the risk
   * assessor is still reading them, and the text hand-off that follows has to
   * know how that turn scored before it chooses its wording
   * (textHandoff.service).
   */
  private userTurnWork = new Map<string, Set<Promise<void>>>();

  /** Stores, shows and scores each finished spoken turn. */
  private readonly turns = new LiveTurns({
    session: (sessionId) => this.sessions.get(sessionId),
    userTurnWork: this.userTurnWork,
    appendCommentary: (sessionId, content) => this.appendCommentary(sessionId, content),
    isOver: (sessionId) => this.endedSessions.has(sessionId) || this.filteredReplyHandoffs.has(sessionId),
  });

  /** Responds to the vendor stopping a reply or ending a call. */
  private readonly vendorCuts = new VendorCutResponse({
    session: (sessionId) => this.sessions.get(sessionId),
    isEnded: (sessionId) => this.endedSessions.has(sessionId),
    userTurnWork: this.userTurnWork,
    vendorCutNotedAt: this.vendorCutNotedAt,
    cutTurnStates: this.cutTurnStates,
    filteredReplyWatches: this.filteredReplyWatches,
    filteredReplyHandoffs: this.filteredReplyHandoffs,
  });

  private noteVendorCutTurns(sessionId: string, source: 'content_filter_error' | 'content_close'): void {
    this.vendorCuts.noteVendorCutTurns(sessionId, source);
  }

  private noteCutTurnState(sessionId: string, source: 'error' | 'closed', closeReason?: unknown): void {
    this.vendorCuts.noteCutTurnState(sessionId, source, closeReason);
  }

  private handleModerationTermination(sessionId: string, cause: 'content_filter' | 'expired'): Promise<void> {
    return this.vendorCuts.handleModerationTermination(sessionId, cause);
  }

  /** Did the filter act while the participant's last turn had no transcript? Null: this process did not see the cut. */
  untranscribedTurnAtCut(sessionId: string): boolean | null {
    return this.vendorCuts.untranscribedTurnAtCut(sessionId);
  }

  /** Changes the delegated backend's configuration mid-session. */
  private readonly backend = new BackendSettings({
    session: (sessionId) => this.sessions.get(sessionId),
    sendEvent: (sessionId, event) => this.sendEvent(sessionId, event),
    appendInstructions: (sessionId, content) => this.appendInstructions(sessionId, content),
  });

  /** Phase nudges and recaps, on their timers. */
  private readonly guidance = new SessionGuidance({
    session: (sessionId) => this.sessions.get(sessionId),
    isConnected: (sessionId) => this.isConnected(sessionId),
    tryInject: (...args) => this.tryInject(...args),
    appendThinking: (sessionId, content) => this.appendThinking(sessionId, content),
  });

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
    opts: {
      model: string;
      backendModel: string;
      delegationMode?: LiveDelegationMode;
      initialAttach?: boolean;
      /** A reconnect made although the session may have been ending. */
      statusUnsure?: boolean;
      /** A call offered by another instance (takeOverReleased). */
      takeover?: boolean;
    },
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
      handshakeTimeout: SIDEBAND_HANDSHAKE_MS,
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
        this.turns.onUserTurn(sessionId, text, startMs, endMs),
      ),
      assistantTranscript: new TranscriptAssembler(this.turnGapMs, (text, startMs, endMs) =>
        this.turns.onAssistantTurn(sessionId, text, startMs, endMs),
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
      // A taken-over call is under way: only its failures are an opening's.
      openingAttach: initialAttach && !opts.takeover,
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
    // Set once the vendor has refused the attach, which decides what follows:
    // a close that comes first carries the refusal out, and finds no session
    // left to reconnect. Both run in one go, without an await between them.
    let refused: (() => void) | null = null;
    ws.on('close', (code, reason) => {
      refused?.();
      void this.handleClose(sessionId, code, reason);
    });
    ws.on('unexpected-response', (_req, res) => {
      let body = '';
      res.on('data', (chunk: Buffer) => {
        body += chunk.toString();
      });
      let handled = false;
      const rejected = () => {
        if (handled) return;
        handled = true;
        clearTimeout(limit);
        // Given up, closed or replaced meanwhile: whoever did that owns it.
        if (this.sessions.get(sessionId) !== state) return;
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
        if (opts.takeover && (res.statusCode === 404 || res.statusCode === 410)) this.noteCallStateUnknown(sessionId);
        if (!initialAttach) {
          // The vendor does not know this call: it has probably ended, and
          // nothing may record that it ran on unmonitored.
          const gone = res.statusCode === 404 || res.statusCode === 410;
          if (gone) this.noteCallStateUnknown(sessionId);
          const failClosed = () => this.failClosedOrRetry(sessionId, `attach rejected with HTTP ${res.statusCode}`);
          if (gone && (opts.statusUnsure || endRequested(sessionId))) {
            // There is no call left to monitor, so waiting for a slow ending
            // to show costs none, and a page now could be about a session that
            // ended normally.
            void endIsShown(sessionId, () => this.endedSessions.has(sessionId))
              .then((over) => {
                // Monitored again meanwhile: nothing here is about that call.
                if (this.isConnected(sessionId)) return;
                if (!over) return failClosed();
                if (endRequested(sessionId)) finishRequestedEnd(sessionId, () => this.isConnected(sessionId));
                return this.disconnect(sessionId);
              })
              .catch((err) => console.error('[Live] After the rejected attach:', err));
          } else {
            void failClosed();
          }
        }
      };
      // The answer is known from the status line. Its body is only for the
      // log, and may never end: whatever comes first, once.
      const limit = setTimeout(rejected, REJECT_BODY_MS);
      limit.unref?.();
      refused = rejected;
      for (const event of ['end', 'aborted', 'close', 'error']) res.on(event, rejected);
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
    opts: { model: string; backendModel: string; delegationMode?: LiveDelegationMode; takeover?: boolean },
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
      // A socket keeps an 'error' listener for as long as it can emit one,
      // which includes being terminated while it is still connecting.
      ws.on('error', () => {});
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
        session = await within(getSessionAccessInfo(sessionId), END_STATUS_MS);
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
        const after = await within(getSessionAccessInfo(sessionId), END_STATUS_MS).catch(() => 'unreadable' as const);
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
      // Only an attempt after one that got as far as the page is a retry.
      let pageTried = outcome?.page !== 'not_attempted';
      const { handleSidebandEnding } = await import('./unmonitoredEnding.service.js');
      await handleSidebandEnding({ sessionId, reason, outcome }, async () => {
        // Monitoring came back here between attempts: the session is not
        // ended for a gap that is over. (Another instance's is read from the
        // watch row before this is called.)
        if (this.isConnected(sessionId)) return { result: 'not_active', page: 'not_attempted', why: 'monitoring_back' };
        const next = await this.failClosedUnmonitored(sessionId, reason, { retry: pageTried });
        pageTried ||= next.page !== 'not_attempted';
        return next;
      });
    } catch (err) {
      console.error(`[Live] could not handle the failed ending of ${sessionId.substring(0, 12)}...:`, err);
    }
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

  private async handleOpen(sessionId: string, liveSessionId: string): Promise<void> {
    // The opening attach succeeded: reconnect scheduling and fail-closed are
    // this session's own business again from here on.
    const opened = this.sessions.get(sessionId);
    if (opened) opened.initialAttach = false;
    // What needs no database comes first. Every step after it stands alone:
    // one that fails, or is still running when the time is up, holds back none
    // of the others (it goes on in the background).
    this.startKeepalive(sessionId);
    this.noteSidebandGap(sessionId);
    const until = Date.now() + OPEN_STEPS_MS;
    const step = async (what: string, work: () => unknown): Promise<void> => {
      try {
        await within(Promise.resolve(work()), until - Date.now());
      } catch (err) {
        console.error(`[Live] After the sideband opened for ${sessionId.substring(0, 12)}..., ${what}:`, err);
      }
    };
    await step('marking it connected', () =>
      pool.query(
        `UPDATE therapy_sessions
            SET openai_live_session_id = $1,
                sideband_connected = TRUE,
                sideband_connected_at = CURRENT_TIMESTAMP,
                sideband_error = NULL
          WHERE session_id = $2`,
        [liveSessionId, sessionId],
      ),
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
    await step('the delegation context', () => this.delegations.loadDelegationContext(sessionId));
    await step('the recovery gap message', () => this.delegations.coverRecoveryReconnectGap(sessionId));
    await step('the reconnect-gap watch', () => this.delegations.armReconnectGapWatch(sessionId));
    await step('the phase nudges', () => this.schedulePhaseNudges(sessionId));
    await step('re-grounding', () => this.scheduleRegrounding(sessionId));
    // It closed again meanwhile: there is nothing to deliver to or beat for.
    if (opened && this.sessions.get(sessionId) !== opened) return;
    this.deliverOwedSteersOnAttach(sessionId, opened?.openingAttach === true);
    console.log(`[Live] Sideband established for ${sessionId.substring(0, 12)}...`);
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
        this.turns.emitTranscript(sessionId, { role: 'user', delta: String(event.delta ?? ''), final: false });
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
        this.turns.emitTranscript(sessionId, { role: 'assistant', delta: String(event.delta ?? ''), final: false });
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
        if (created?.id) this.delegations.watchDelegation(sessionId, created.id);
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
        this.vendorCuts.clearFilteredReplyWatch(sessionId);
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
        if (typeof event.client_event_id === 'string') this.steers.acknowledged(event.client_event_id);
        break;

      case 'error': {
        const err = event.error as { code?: string; message?: string; client_event_id?: string } | undefined;
        console.error(`[Live] API error for ${sessionId.substring(0, 12)}...:`, err);
        this.steers.resendRejectedSteer(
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
          void this.vendorCuts.recordModerationStop(sessionId);
          // If the session then stays open and silent (ai-therapist-413).
          // Does nothing unless LIVE_FILTERED_REPLY_HANDOFF=on.
          this.vendorCuts.armFilteredReplyWatch(sessionId);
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
    if (delegationId) this.delegations.noteDelegationProgress(sessionId, delegationId, inner);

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
        await this.toolCalls.executePendingCall(sessionId, item.call_id);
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
  // Control surface
  // -------------------------------------------------------------------------

  /** Wait, for at most `timeoutMs`, until this session's participant turns are stored and scored (sideband/turns.ts). */
  waitForUserTurnsScored(sessionId: string, timeoutMs: number): Promise<boolean> {
    return this.turns.waitForUserTurnsScored(sessionId, timeoutMs);
  }

  /** Forward a client event on the sideband. @throws if not connected. */
  sendEvent(sessionId: string, event: Record<string, unknown>): void {
    const state = this.sessions.get(sessionId);
    if (!state || state.ws.readyState !== WebSocket.OPEN) {
      throw new Error('Live sideband connection not active');
    }
    state.ws.send(JSON.stringify(event));
    console.log(`[Live] Sent ${String(event.type)} for ${sessionId.substring(0, 12)}...`);
  }

  /** Append trusted application instructions, which is how crisis steering reaches the model (sideband/steerDelivery.ts). */
  appendInstructions(sessionId: string, content: string, delegationId: string | null = null): Promise<void> {
    return this.steers.appendInstructions(sessionId, content, delegationId);
  }

  /** Append quiet factual context the model can use but should not announce. */
  appendThinking(sessionId: string, content: string, delegationId: string | null = null): Promise<void> {
    return this.steers.appendThinking(sessionId, content, delegationId);
  }

  /** Append a verified result the model should say aloud (it may paraphrase). */
  appendCommentary(sessionId: string, content: string, delegationId: string | null = null): Promise<void> {
    return this.steers.appendCommentary(sessionId, content, delegationId);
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
      this.steers.armSteerResume(sessionId, text);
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
    this.steers.armSteerResume(sessionId, text);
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

  /**
   * Update the delegated backend mid-session (model, instructions, tools…).
   *
   * @throws LiveDelegationUnsupportedError on a client-delegated (recovery) session.
   */
  updateDelegation(sessionId: string, responses: Record<string, unknown>, operation?: string): Promise<void> {
    return this.backend.updateDelegation(sessionId, responses, operation);
  }

  /** Admin "trigger tool": force the backend to call a specific tool next. */
  async triggerTool(sessionId: string, toolName: string, args?: Record<string, unknown>): Promise<void> {
    const delegate = this.delegateFor(sessionId);
    if (delegate) return delegate.triggerTool(sessionId, toolName, args);
    return this.backend.triggerTool(sessionId, toolName, args);
  }

  // -------------------------------------------------------------------------
  // Session-phase guidance
  // -------------------------------------------------------------------------

  private schedulePhaseNudges(sessionId: string): Promise<void> {
    return this.guidance.schedulePhaseNudges(sessionId);
  }

  private scheduleRegrounding(sessionId: string): Promise<void> {
    return this.guidance.scheduleRegrounding(sessionId);
  }

  /** Give the model a recap of the session so far, as quiet context. */
  runRegroundingSummary(sessionId: string): Promise<void> {
    return this.guidance.runRegroundingSummary(sessionId);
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

    // How long the next attach was away decides whether it must cover a gap
    // the replay does not (armReconnectGapWatch). Taken before the database is
    // used below, which is part of the gap: monitoring waits for none of it
    // longer than sidebandCloseStatus allows.
    const closedAt = Date.now();
    const writesLeft = () => closedAt + CLOSE_WRITES_MS - Date.now();

    // If the socket dropped before session.closed, the duration we hold is the
    // last in-flight snapshot and is formally unconfirmed. Persist it anyway so
    // the session isn't billed as zero, but leave finalized = false so the cost
    // dashboard can report it as provisional.
    if (state && !state.finalized) {
      await within(this.persistUsage(sessionId, { finalized: false }), writesLeft()).catch(() => {});
    }

    if (state) this.clearTimers(state);
    stopQuietCheckIn(sessionId);
    this.sessions.delete(sessionId);

    await within(markSidebandDisconnected(sessionId, closedAt), writesLeft()).catch(() => {});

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

    /** Reconnect number `attempts` + 1, due from `since`. */
    const reconnect = async (attempts: number, since: number): Promise<void> => {
      const status = await readStatusAtClose(sessionId, since + CLOSE_STATUS_MS - Date.now());
      if (status === 'over' || this.endedSessions.has(sessionId)) return;
      const statusUnsure = status === 'unknown' || Date.now() - since >= STATUS_SLOW_MS;
      if (status === 'unknown') {
        // Not known is not over: monitoring comes first. If it had ended, the
        // call is closed quietly once the status can be read.
        endQuietlyIfOver(
          sessionId,
          () => this.endedSessions.has(sessionId),
          () => this.disconnect(sessionId),
        );
      }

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
            statusUnsure,
          })
            .then(
              () => {
                const next = this.sessions.get(sessionId);
                if (next) next.reconnectAttempts = attempts + 1;
                if (next && next !== state) this.delegations.carryDelegationWatches(sessionId, state, next);
              },
              (err) => {
                console.error('[Live] Reconnection failed:', err);
                // No socket was made, so no close will follow: go on from here.
                return reconnect(attempts + 1, Date.now());
              },
            )
            .catch((err) => console.error('[Live] After the reconnect:', err));
        },
        Math.max(0, since + this.reconnectDelayMs * (attempts + 1) - Date.now()),
      );
      timer.unref?.();
    };
    await reconnect(state.reconnectAttempts, closedAt);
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
   * Re-attach the sidebands orphaned by a deploy or a restart, keyed on
   * openai_live_session_id so the Realtime and Live namespaces never cross.
   * Made 5 s after the start, and again for some minutes (backgroundJobs):
   *
   * - A call that nobody has (its last holder was this container, or it has no
   *   watch row) is attached to at the first look, once. What follows if that
   *   fails is what follows any lost sideband: the session is ended and paged.
   * - A call another instance beats for is left alone.
   * - A call whose holder is another instance that is silent is taken the way an
   *   offered one is: a failure ends and pages nothing. Silent is not gone, so
   *   it is let go again if that holder beats (letGoOfHeldElsewhere). Only when
   *   nobody could attach to it for SILENT_TRY_MS is it handled as nobody's.
   *   The same for one that was on offer at the first look; a later offer is
   *   never ended from here.
   */
  async reattachActiveSessions(apiKey: string, { again = false } = {}): Promise<{ attempted: number }> {
    const { isLiveModel, LIVE_DEFAULT_BACKEND_MODEL } = await import('../utils/liveSessionConfig.js');
    const result = await pool.query<{
      session_id: string;
      openai_live_session_id: string;
      ai_model: string | null;
      live_backend_model: string | null;
      recovery?: boolean | null;
      just_created?: boolean | null;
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
              ) AS recovery,
              ts.created_at > NOW() - make_interval(secs => ${SILENT_S}) AS just_created
         FROM therapy_sessions ts
         LEFT JOIN session_configurations sc ON sc.session_id = ts.session_id
        WHERE ts.status = 'active'
          AND ts.openai_live_session_id IS NOT NULL
          AND ts.created_at > NOW() - INTERVAL '2 hours'`,
    );

    const signs = new Map(
      (await readSidebandSigns(result.rows.map((r) => r.session_id))).map((r) => [r.session_id, r]),
    );
    if (!again)
      this.startupCalls = new Map(
        result.rows.map((r) => [r.session_id, { attached: this.sessions.has(r.session_id) }]),
      );
    const now = Date.now();
    if (!again) this.holdersMayBeatUntil = 0;
    else if (now - this.lookedAt > LOOK_GAP_MS) {
      this.holdersMayBeatUntil = now + SILENT_S * 1000;
      for (const id of this.silentSince.keys()) this.silentSince.set(id, now);
    }
    this.lookedAt = now;
    const silent: string[] = [];

    for (const row of result.rows) {
      const id = row.session_id;
      // Held here, or this instance is reconnecting to it.
      if (this.sessions.has(id) || this.sidebandClosedAt.has(id)) continue;
      if (!isLiveModel(row.ai_model)) continue;
      const sign = signs.get(id);
      const holder = sign?.seen_by ?? null;
      const elsewhere = holder !== null && !holder.startsWith(`${os.hostname()}:`);
      if (sign && elsewhere && !(sign.over && !this.silentSince.has(id))) {
        const offered = isHandoverMark(holder);
        if (!offered && (!sign.silent || now < this.holdersMayBeatUntil)) {
          this.silentSince.delete(id);
          continue;
        }
        // Offered since the first look: takeOverReleased alone sees to it.
        if (offered && again && !this.silentSince.has(id)) continue;
        const since = this.silentSince.get(id) ?? now;
        this.silentSince.set(id, since);
        if (now - since < SILENT_TRY_MS) {
          silent.push(id);
          if (!offered) this.silentHolders.set(id, holder);
          continue;
        }
      } else if (sign ? again : row.just_created) {
        // Finished, or taken and lost here, since the first look; or its start
        // is under way and its first beat is still to come.
        continue;
      }
      // One look has asked for it: from there on it is like any other call.
      const known = this.startupCalls.get(id);
      if (!known || known.attached) continue;
      known.attached = true;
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
    // A harness child takes no calls from other instances.
    if (silent.length > 0 && process.env.SOCKET_PG_ADAPTER !== 'off') await this.takeOverReleased(apiKey, silent);
    return { attempted: result.rows.length };
  }

  /**
   * Attach to the calls another instance has offered (sidebandHandover.service).
   * One that cannot be attached to is never ended or paged from here, whatever
   * the vendor answers: it is offered again and tried again, and until somebody
   * has it the gap watch judges it like any other gap. Throws when the
   * database cannot be asked.
   */
  async takeOverReleased(apiKey: string, silent: string[] = []): Promise<void> {
    const now = Date.now();
    for (const [id, r] of this.takeoverRetries) if (now - r.due > 60_000) this.takeoverRetries.delete(id);
    const waiting = [...this.takeoverRetries].filter(([, r]) => r.due > now).map(([id]) => id);
    const attaching = [...this.sessions.keys()].filter((id) => !this.isConnected(id));
    const calls = await claimReleasedSidebands(
      INSTANCE,
      [...waiting, ...attaching, ...this.endedSessions, ...this.finishedCalls.keys()],
      silent,
    );
    const { isLiveModel, LIVE_DEFAULT_BACKEND_MODEL } = await import('../utils/liveSessionConfig.js');
    let wait = 0;
    for (const call of calls) {
      // Attached since the start-up look: the beat says so to the one that offers it.
      if (this.isConnected(call.session_id)) {
        void import('../db/harnessState.queries.js').then((m) => m.beatSidebandWatch([call.session_id], INSTANCE));
        continue;
      }
      if (!isLiveModel(call.ai_model)) continue;
      setTimeout(
        () => void this.takeOver(call, apiKey, call.live_backend_model ?? LIVE_DEFAULT_BACKEND_MODEL),
        wait,
      ).unref?.();
      wait += TAKEOVER_SPREAD_MS * (1 + Math.random());
    }
  }

  private async takeOver(call: ReleasedCall, apiKey: string, backendModel: string): Promise<void> {
    const id = call.session_id;
    if (this.sessions.has(id)) return;
    console.log(`[Live] Taking over ${id.substring(0, 12)}... from another instance`);
    try {
      this.sidebandClosedAt.set(id, Date.now() - call.gap_ms);
      await this.attachOnce(
        id,
        call.openai_live_session_id,
        apiKey,
        {
          model: call.ai_model as string,
          backendModel,
          delegationMode: call.recovery ? 'client' : 'responses',
          takeover: true,
        },
        TAKEOVER_ATTEMPT_MS,
      );
      this.takeoverRetries.delete(id);
    } catch (err) {
      this.sidebandClosedAt.delete(id);
      const failed = (this.takeoverRetries.get(id)?.failed ?? 0) + 1;
      const delay = Math.min(TAKEOVER_RETRY_MAX_MS, TAKEOVER_RETRY_MS * 2 ** (failed - 1)) * (0.75 + Math.random() / 2);
      this.takeoverRetries.set(id, { failed, due: Date.now() + delay });
      console.warn(
        `[Live] Could not take over ${id.substring(0, 12)}... (attempt ${failed}); tried again:`,
        err instanceof Error ? err.message : err,
      );
      // Not written: the claim runs out by itself.
      await putBackSideband(id, INSTANCE).catch(() => undefined);
    }
  }

  /**
   * Before this instance beats: a call it took from a silent holder and that
   * this holder has beaten for since is monitored there. Only the newcomer lets
   * go, and only for that holder, so one of them always keeps the call.
   */
  async letGoOfHeldElsewhere(): Promise<void> {
    const taken = [...this.silentHolders.keys()].filter((id) => this.isConnected(id));
    if (taken.length === 0) return;
    for (const { session_id: id, seen_by, silent, over } of await readSidebandSigns(taken)) {
      if (seen_by !== this.silentHolders.get(id) || silent || over) continue;
      console.log(`[Live] ${id.substring(0, 12)}... is monitored by the instance it was taken from; letting go`);
      this.silentHolders.delete(id);
      this.silentSince.delete(id);
      this.letGo(id);
    }
  }

  /** What this instance holds, as it is about to stop: monitored calls, lost ones, and whether one is opening. */
  callsToHandOver(): { held: string[]; lost: string[]; opening: boolean } {
    const held = [...this.sessions.keys()].filter((id) => this.isConnected(id));
    return {
      held,
      lost: [...this.sidebandClosedAt.keys()].filter((id) => !held.includes(id)),
      opening: [...this.sessions.values()].some((s) => s.initialAttach && s.ws.readyState === WebSocket.CONNECTING),
    };
  }

  /**
   * Stop monitoring a call here because this instance is stopping. The vendor
   * call goes on: nothing is ended. What has been heard of an unfinished turn
   * is stored and scored first. The instance that takes the call hears the
   * vendor's replay of the last 3 s, so words from around the change can be on
   * record twice, with the same start_ms and end_ms; they are never missing.
   */
  letGo(sessionId: string): void {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    state.userTranscript.flush();
    state.assistantTranscript.flush();
    stopQuietCheckIn(sessionId);
    this.abandonAttach(sessionId, state.ws);
  }

  /** Every participant turn heard so far is stored and scored. */
  async turnsSettled(): Promise<void> {
    await Promise.allSettled([...this.userTurnWork.values()].flatMap((work) => [...work]));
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

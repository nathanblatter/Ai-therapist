// A finished spoken turn on a live session: stored, shown to staff and, for the
// participant's, then handed to the crisis pipeline. That work is recorded in
// userTurnWork in the tick the turn closes, so a hand-off can wait for its score.
import WebSocket from 'ws';
import { insertMessagesBatch, markMessageUnverifiedSpeech } from '../../db/index.js';
import { broadcastAdminEventForSession } from '../../utils/adminBroadcast.js';
import { outputGuardMayCall } from '../../utils/outputGuardSwitch.js';
import { forgetTurn, rememberTurn } from '../../utils/recentTurns.js';
import {
  participantMicEvidence,
  watchForMutedTurn,
  type MutedTurnResult,
  type ParticipantMicEvidence,
} from '../recorder.service.js';
import { noteVoiceHeadsUpSpeech } from '../voiceHeadsUp.service.js';
import {
  noteAssistantTurnForQuietCheckIn,
  type QuietCheckInDeps,
  type QuietCheckInRecord,
} from '../liveQuietCheckIn.service.js';
import { noteVoiceCrisisLineSpoken } from '../voiceCrisisLine.service.js';
import type { LiveSessionState } from './state.js';

/** What turn handling needs from the sideband manager. */
export interface TurnHost {
  session: (sessionId: string) => LiveSessionState | undefined;
  /** Participant turns still being persisted and scored, by session (see SidebandManager.userTurnWork). */
  userTurnWork: Map<string, Set<Promise<void>>>;
  appendCommentary: (sessionId: string, content: string) => Promise<void>;
  /** The call has ended, or was handed to typed chat after a filtered reply. */
  isOver: (sessionId: string) => boolean;
}

export class LiveTurns {
  constructor(private readonly host: TurnHost) {}

  /**
   * A complete participant turn. Persisted, surfaced to admins, and — critically
   * — pushed through the shared crisis pipeline, exactly as the Realtime path
   * does from logs.routes. This is the safety-critical join point: everything
   * downstream (keyword tier, moderation tier, LLM risk assessor, graduated
   * response, minor safeguard) is reused unchanged.
   */
  onUserTurn(sessionId: string, text: string, startMs: number, endMs: number): void {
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
    const state = this.host.session(sessionId);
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
        const { runCrisisPipeline } = await import('../crisisPipeline.service.js');
        await runCrisisPipeline({ sessionId, messageId, content: text }, 'realtime');
      } catch (err) {
        console.error(`[Live] Crisis pipeline failed for ${sessionId.substring(0, 12)}...:`, err);
      }
    })();
    this.trackUserTurnWork(sessionId, work);
  }

  private trackUserTurnWork(sessionId: string, work: Promise<void>): void {
    const set = this.host.userTurnWork.get(sessionId) ?? new Set<Promise<void>>();
    set.add(work);
    this.host.userTurnWork.set(sessionId, set);
    void work.finally(() => {
      set.delete(work);
      if (set.size === 0 && this.host.userTurnWork.get(sessionId) === set) this.host.userTurnWork.delete(sessionId);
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
      const state = this.host.session(sessionId);
      if (!state || state.finalized) break;
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    for (;;) {
      const pending = this.host.userTurnWork.get(sessionId);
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
  onAssistantTurn(sessionId: string, text: string, startMs: number, endMs: number): void {
    this.emitTranscript(sessionId, { role: 'assistant', text, final: true });
    rememberTurn(sessionId, 'assistant', text);
    // A finished turn without the heads-up counts toward "missed" (and a line
    // whose fragments only completed at the flush is caught here).
    noteVoiceHeadsUpSpeech(sessionId, text, true);
    // A safety question the participant then meets with silence gets one
    // short check-in (ai-therapist-414). Ordinary sessions only: a crisis
    // recovery session runs on its own narrow prompt and watchdog.
    if (this.host.session(sessionId)?.delegationMode === 'responses') {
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
      void import('../outputContentGuard.service.js')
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
      const state = this.host.session(sessionId);
      // Not once the call is ending (End pressed, the close is in flight) or
      // has been handed to typed chat after a filtered reply: commentary sent
      // then is rejected by the vendor and would tell staff a check-in was
      // spoken when nobody heard one.
      return !!state && !state.finalized && state.ws.readyState === WebSocket.OPEN && !this.host.isOver(sessionId);
    },
    lastAssistantSpeechAt: (sessionId) => this.host.session(sessionId)?.lastAssistantDeltaAt ?? 0,
    lastParticipantSpeechAt: (sessionId) => this.host.session(sessionId)?.lastUserDeltaAt ?? 0,
    say: async (sessionId, text) => {
      await this.host.appendCommentary(sessionId, text);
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
      const { logInterventionAction } = await import('../crisisDetection.service.js');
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
  emitTranscript(
    sessionId: string,
    payload: { role: 'user' | 'assistant'; delta?: string; text?: string; final: boolean },
  ): string | null {
    if (!global.io) return null;

    const state = this.host.session(sessionId);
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
}

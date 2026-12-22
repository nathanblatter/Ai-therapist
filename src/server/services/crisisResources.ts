// Participant-facing crisis resources: the one place that emits
// `session:crisis-emergency` to a participant's session room, the event the
// browser answers by opening the crisis resource card (988, the text line, 911).
//
// Why this is its own module (ai-therapist-293). The card used to be emitted at
// the END of executeHighRiskResponse: after the intervention log, the on-call
// page, the safety-protocol steer and its log. On GPT-Live the vendor's content
// filter closes the voice session within about half a second of the model
// starting its crisis reply, so in 2 of 4 measured runs the card event went out
// after the session had already closed, and on a cut the server had not yet
// scored (or had scored below high) it never went out at all. The card is the
// one crisis response that does not depend on the voice session surviving, so
// it is now emitted FIRST, from every place that learns the participant needs
// it:
//
//   - the crisis pipeline, the moment a turn scores high (before any DB write);
//   - the crisis pipeline, once per typed-chat session, when a turn scores
//     medium (ai-therapist-401, see 'medium_risk' below);
//   - executeHighRiskResponse, as before (deduplicated against the line above);
//   - the sideband, when the vendor stops a generation (`error` with code
//     content_filter) or closes the session for content or, in a crisis, at
//     its ceiling.
//
//
// A MEDIUM turn on VOICE has its own event, `session:crisis-resources`
// (harness PRD P5, ai-therapist-495; emitVoiceMediumResources below), behind
// system_config.voice_medium_crisis_card, off by default. It is deliberately
// not `session:crisis-emergency`: on voice that event is also read by the
// opening watch (server liveOpening.service and the browser's own), which
// gives up the unspoken opening line for it, and by the browser's speaker
// counters, which count it as a crisis signal for the study. A medium card
// must open the card and do nothing else.
//
// DELIVERY (harness PRD wave 3, audit rows 1 and 2). This module decides when
// a card is sent and makes the first emit. Every card carries an `emitId`;
// services/crisisCardDelivery.service.ts keeps sending THAT card until the
// participant's browser confirms it is on screen, and tells staff when a high
// card is not confirmed. The dedup below is unchanged and still prevents a
// second card for the same severity: a re-send is the same card, not a new
// one, and never passes through emitCrisisResources.
//
// Nothing here throws: an emission problem must never break a crisis path.

import { noteLiveOpeningCrisis } from './liveOpening.service.js';
import { VOICE_MEDIUM_RESOURCES_EVENT } from '../../shared/crisisCardEvents.js';
import { trackBackground } from '../utils/backgroundWork.js';
import { noteSafetyWriteLost } from '../utils/safetyWriteLoss.js';
import { noteCrisisRaised } from '../utils/modelEndAuthorization.js';
import { noteHighRiskSeen } from '../utils/highRiskSeen.js';
import { newEmitKey, registerCardEmit } from './crisisCardDelivery.service.js';

export type CrisisResourceReason =
  /** Our own pipeline scored the turn high. */
  | 'high_risk'
  /** Our own pipeline scored a typed-chat turn medium (passive ideation and the
   *  like). ai-therapist-401: the first reply to "I don't want to be here
   *  anymore" sometimes carried no crisis line, and at medium nothing but the
   *  model's wording put one on screen. The card now does, by code. Chat only,
   *  once per session, never after the high card; it does not mark the session
   *  as in crisis (`severity` is 'medium', and the browser reads 'high'). */
  | 'medium_risk'
  /** The vendor's moderation stopped the assistant mid-reply (session may live on). */
  | 'vendor_moderation_stop'
  /** The vendor closed the session for content. */
  | 'vendor_cut'
  /** The vendor's session ceiling ended a session flagged high. */
  | 'vendor_ceiling';

export interface CrisisResourcePayload {
  reason: CrisisResourceReason;
  /** 'high' or 'medium' when our pipeline scored it; null when only the vendor acted. */
  severity?: 'high' | 'medium' | null;
  riskScore?: number | null;
}

/** Repeat emissions of the same kind inside this window are dropped: one
 *  crisis moment is reported by several paths within a second or two of each
 *  other, and the browser should not re-open a card the participant just
 *  closed. Our own high flag and the vendor's actions are tracked separately,
 *  so a vendor stop never swallows the high flag that follows it (the browser
 *  reads `severity: 'high'` to know the session is in crisis). */
export const CRISIS_RESOURCE_DEDUPE_MS = 10_000;

type Kind = 'high' | 'medium' | 'vendor';
const lastEmittedAt = new Map<string, Partial<Record<Kind, number>>>();

// The card for a high flag raised BEFORE the participant's browser is in the
// session room. That is what a pre-session check-in does: its text is scored
// while the session is being started (on chat, before /api/chat/start has even
// answered), so the emit below goes to an empty room and is lost, while
// hasEmittedHighRiskResources then reports the card as shown and the pipeline
// does not send it again for later high turns. The payload is kept here and
// handed to the first participant socket that joins (noteParticipantJoined).
// Per process: a join handled by another node finds nothing here, and in that
// case the room emit has already reached that node through the adapter.
export const CRISIS_RESOURCE_JOIN_REPLAY_MS = 10 * 60 * 1000;
const participantJoined = new Set<string>();
const pendingForJoin = new Map<string, { at: number; event: Record<string, unknown> }>();

// Unit tests only (the arrangement of sessionIntegrity.service.ts): most
// suites that reach the emitter leave the database pool unmocked, so under
// NODE_ENV=test nothing is written unless the test asked for it. There is no
// switch that turns the record off outside tests.
let recordInTests = false;

/** Test hook: let the card record through to the (mocked) pool in this test file. */
export function _recordCrisisResourceEmitsInTests(on: boolean): void {
  recordInTests = on;
}

/**
 * Record that the card was sent (crisis_resource_emits, migration 149), for
 * the session trace. In the background, after the emit, and never throwing:
 * the record must not delay or break the card it records.
 */
function noteCrisisResourceEmit(
  event: Record<string, unknown>,
  delivery: 'room_emit' | 'replayed_on_join',
  /** The reason to record, when it is not the event's own (the voice medium card). */
  recordedReason?: string,
  /** Record the card's own id (the first emit). A legacy replay row has none:
   *  it is a second row about the same card, not a card to confirm. */
  withEmitKey = false,
): void {
  if (process.env.NODE_ENV === 'test' && !recordInTests) return;
  try {
    trackBackground(
      import('../db/sessionTrace.queries.js')
        .then((m) =>
          m.insertCrisisResourceEmit({
            sessionId: String(event.sessionId),
            reason: recordedReason ?? String(event.reason),
            severity: typeof event.severity === 'string' ? event.severity : null,
            riskScore: typeof event.riskScore === 'number' ? Math.round(event.riskScore) : null,
            delivery,
            emitKey: withEmitKey && typeof event.emitId === 'string' ? event.emitId : null,
          }),
        )
        // insertCrisisResourceEmit does not throw: false is "not written",
        // which it has already logged. Counted for the health strip.
        .then((written) => {
          if (written === false) noteSafetyWriteLost('crisis_card_emit');
        })
        .catch((err: unknown) => {
          noteSafetyWriteLost('crisis_card_emit');
          console.error('[CrisisResources] could not record the card sent:', err);
        }),
    );
  } catch (err) {
    noteSafetyWriteLost('crisis_card_emit');
    console.error('[CrisisResources] could not start recording the card sent:', err);
  }
}

/**
 * How the voice medium card (`session:crisis-resources`) is recorded in
 * crisis_resource_emits. Its own reason values, so the session trace never
 * reads it as the typed-chat medium card or as the card of a high verdict;
 * the event the browser receives keeps its own `reason`.
 */
export const VOICE_MEDIUM_RECORD_REASON: Record<string, string> = {
  medium_risk: 'voice_medium_risk',
  unknown_turn: 'voice_unknown_turn',
};

function kindOf(reason: CrisisResourceReason): Kind {
  return reason === 'high_risk' ? 'high' : reason === 'medium_risk' ? 'medium' : 'vendor';
}

/**
 * Tell the participant's browser to show crisis resources now.
 *
 * @returns true when the event was emitted, false when it was deduplicated or
 *   there is no socket server (tests, scripts).
 */
export function emitCrisisResources(sessionId: string, payload: CrisisResourcePayload, now = Date.now()): boolean {
  try {
    // Our own high flag and a vendor stop or cut take priority over a GPT-Live
    // opening that has not been spoken yet (ai-therapist-315).
    noteLiveOpeningCrisis(sessionId);
    const kind = kindOf(payload.reason);
    // Our own verdict is a crisis signal the end_session guard can know about
    // before the flag reaches the database (ai-therapist-487). A vendor stop or
    // cut is not one. Bookkeeping only: it must never cost the card below.
    if (kind !== 'vendor') {
      try {
        // Our own HIGH flag, remembered past the end of the session for the
        // ending record (utils/highRiskSeen.ts): read only when the database
        // cannot say whether the session was at high risk.
        if (kind === 'high') noteHighRiskSeen(sessionId, 'server_memory', now);
        noteCrisisRaised(sessionId, now);
      } catch (err) {
        console.error('[CrisisResources] could not record the crisis signal:', err);
      }
    }
    const entry = lastEmittedAt.get(sessionId) ?? {};
    const last = entry[kind];
    if (last !== undefined && now - last < CRISIS_RESOURCE_DEDUPE_MS) return false;
    if (!global.io) return false;
    entry[kind] = now;
    lastEmittedAt.set(sessionId, entry);
    if (lastEmittedAt.size > 500) {
      const cutoff = now - 60 * 60 * 1000;
      for (const [id, e] of lastEmittedAt) {
        if (Math.max(e.high ?? 0, e.medium ?? 0, e.vendor ?? 0) < cutoff) lastEmittedAt.delete(id);
      }
    }
    const event = {
      sessionId,
      severity: payload.severity ?? null,
      riskScore: payload.riskScore ?? null,
      reason: payload.reason,
      // What the browser sends back once the card is on screen.
      emitId: newEmitKey(),
    };
    global.io.to(`session:${sessionId}`).emit('session:crisis-emergency', event);
    noteCrisisResourceEmit(event, 'room_emit', undefined, true);
    // From here the card is re-sent until the browser confirms it (never throws).
    registerCardEmit({ sessionId, emitKey: event.emitId, eventName: 'session:crisis-emergency', event, now });
    // A medium card raised before the join is held the same way, but never
    // replaces a high one already waiting (the browser reads its severity).
    const holdsHigh = kind === 'medium' && pendingForJoin.get(sessionId)?.event.severity === 'high';
    if ((kind === 'high' || kind === 'medium') && !holdsHigh && !participantJoined.has(sessionId)) {
      pendingForJoin.set(sessionId, { at: now, event });
      if (pendingForJoin.size > 500) {
        for (const [id, p] of pendingForJoin) {
          if (now - p.at > CRISIS_RESOURCE_JOIN_REPLAY_MS) pendingForJoin.delete(id);
        }
      }
    }
    return true;
  } catch (err) {
    console.error(`[CrisisResources] emit failed for ${sessionId.substring(0, 12)}...:`, err);
    return false;
  }
}

// ---- the medium card on voice (harness PRD P5) ------------------------------

export { VOICE_MEDIUM_RESOURCES_EVENT };

const voiceMediumEmitted = new Set<string>();
const voiceMediumPendingForJoin = new Map<string, { at: number; event: Record<string, unknown> }>();

/** Has this voice session's browser already been sent the medium card? */
export function hasEmittedVoiceMediumResources(sessionId: string): boolean {
  return voiceMediumEmitted.has(sessionId);
}

/**
 * Tell a VOICE participant's browser to show the crisis card for a medium
 * turn: `reason` 'medium_risk' (the turn scored medium) or 'unknown_turn' (it
 * could not be assessed and the unknown-turn floor handles it as medium).
 * Once per session, and never after the high card. Unlike
 * emitCrisisResources it does not touch the opening watch, and the browser
 * neither marks the session as in crisis nor counts a crisis signal for it.
 * Held for the first participant socket when nobody has joined yet, like the
 * high card.
 *
 * @returns true when the event was emitted.
 */
export function emitVoiceMediumResources(
  sessionId: string,
  payload: { reason: 'medium_risk' | 'unknown_turn'; riskScore?: number | null },
  now = Date.now(),
): boolean {
  try {
    if (voiceMediumEmitted.has(sessionId) || hasEmittedHighRiskResources(sessionId)) return false;
    if (!global.io) return false;
    voiceMediumEmitted.add(sessionId);
    if (voiceMediumEmitted.size > 5000) {
      for (const id of voiceMediumEmitted) {
        if (voiceMediumEmitted.size <= 2500) break;
        voiceMediumEmitted.delete(id);
      }
    }
    const event = {
      sessionId,
      severity: 'medium',
      riskScore: payload.riskScore ?? null,
      reason: payload.reason,
      emitId: newEmitKey(),
    };
    global.io.to(`session:${sessionId}`).emit(VOICE_MEDIUM_RESOURCES_EVENT, event);
    noteCrisisResourceEmit(event, 'room_emit', VOICE_MEDIUM_RECORD_REASON[payload.reason], true);
    registerCardEmit({ sessionId, emitKey: event.emitId, eventName: VOICE_MEDIUM_RESOURCES_EVENT, event, now });
    if (!participantJoined.has(sessionId)) {
      voiceMediumPendingForJoin.set(sessionId, { at: now, event });
      if (voiceMediumPendingForJoin.size > 500) {
        for (const [id, p] of voiceMediumPendingForJoin) {
          if (now - p.at > CRISIS_RESOURCE_JOIN_REPLAY_MS) voiceMediumPendingForJoin.delete(id);
        }
      }
    }
    return true;
  } catch (err) {
    console.error(`[CrisisResources] voice medium card emit failed for ${sessionId.substring(0, 12)}...:`, err);
    return false;
  }
}

/** Has this session's browser already been sent the card for our own high flag? */
export function hasEmittedHighRiskResources(sessionId: string): boolean {
  return lastEmittedAt.get(sessionId)?.high !== undefined;
}

/** Has this session's browser already been sent the card for a medium or a
 *  high flag of ours? The medium card is sent once, and never after either. */
export function hasEmittedRiskResources(sessionId: string): boolean {
  const entry = lastEmittedAt.get(sessionId);
  return entry?.high !== undefined || entry?.medium !== undefined;
}

/**
 * A participant's socket has joined the session room. If our own high flag
 * was raised before anyone could receive the card (see pendingForJoin), send
 * it to that socket now. `send` emits to the joining socket only. Returns true
 * when the card was sent. Never throws.
 *
 * `confirms`: the socket is a browser that confirms cards
 * (crisisCardDelivery.service onParticipantJoined sends it every unconfirmed
 * card, on this and every later join). The join is noted and what was held
 * for a first join is dropped, but nothing is sent or recorded from here, so
 * that browser is not sent the same card twice. A browser from before
 * confirmation existed takes the path below exactly as it always did.
 */
export function noteParticipantJoined(
  sessionId: string,
  send: (
    event: 'session:crisis-emergency' | typeof VOICE_MEDIUM_RESOURCES_EVENT,
    data: Record<string, unknown>,
  ) => void,
  now = Date.now(),
  confirms = false,
): boolean {
  try {
    participantJoined.add(sessionId);
    if (participantJoined.size > 5000) {
      for (const id of participantJoined) {
        if (participantJoined.size <= 2500) break;
        participantJoined.delete(id);
      }
    }
    if (confirms) {
      pendingForJoin.delete(sessionId);
      voiceMediumPendingForJoin.delete(sessionId);
      return false;
    }
    const pending = pendingForJoin.get(sessionId);
    // The voice medium card raised before the join (harness PRD P5), unless
    // the high card is waiting too: that one is sent instead, below.
    const voiceMedium = voiceMediumPendingForJoin.get(sessionId);
    voiceMediumPendingForJoin.delete(sessionId);
    if (voiceMedium && pending?.event.severity !== 'high' && now - voiceMedium.at <= CRISIS_RESOURCE_JOIN_REPLAY_MS) {
      send(VOICE_MEDIUM_RESOURCES_EVENT, voiceMedium.event);
      noteCrisisResourceEmit(
        voiceMedium.event,
        'replayed_on_join',
        VOICE_MEDIUM_RECORD_REASON[String(voiceMedium.event.reason)] ?? VOICE_MEDIUM_RECORD_REASON.medium_risk,
      );
      if (!pending) return true;
    }
    if (!pending) return false;
    pendingForJoin.delete(sessionId);
    if (now - pending.at > CRISIS_RESOURCE_JOIN_REPLAY_MS) return false;
    send('session:crisis-emergency', pending.event);
    noteCrisisResourceEmit(pending.event, 'replayed_on_join');
    return true;
  } catch (err) {
    console.error(`[CrisisResources] replay on join failed for ${sessionId.substring(0, 12)}...:`, err);
    return false;
  }
}

/** Drop a session's state (session end / tests). */
export function clearCrisisResourceState(sessionId?: string): void {
  if (sessionId === undefined) {
    lastEmittedAt.clear();
    participantJoined.clear();
    pendingForJoin.clear();
    voiceMediumEmitted.clear();
    voiceMediumPendingForJoin.clear();
  } else {
    lastEmittedAt.delete(sessionId);
    participantJoined.delete(sessionId);
    pendingForJoin.delete(sessionId);
    voiceMediumEmitted.delete(sessionId);
    voiceMediumPendingForJoin.delete(sessionId);
  }
}

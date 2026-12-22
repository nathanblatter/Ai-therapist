// Delivery of the crisis card until the participant's browser confirms it is
// on screen (harness PRD wave 3, audit rows 1 and 2). See
// src/shared/crisisCardDelivery.ts for the protocol and the vocabulary.
//
// services/crisisResources.ts decides WHEN a card is sent and sends it the
// first time, exactly as before. This module is everything after that first
// emit:
//
//   registerCardEmit       a card went out: remember it as unconfirmed
//   onParticipantJoined    a browser that can confirm cards (re)joined the
//                          room: send it the unconfirmed card now
//   the re-send timer      while such a browser is connected and has not
//                          confirmed, send again on CARD_REDELIVERY_DELAYS_MS
//   pendingCardsForPoll    the same card for a browser asking over HTTP
//   acknowledgeCards       the browser says the numbers are on screen: record
//                          it and stop
//   the "not shown" verdict  a HIGH card unconfirmed after
//                          CARD_NOT_SHOWN_AFTER_MS: an integrity event and a
//                          staff alert
//
// WHAT IS PENDING is not only in this process. Each card is a row of
// crisis_resource_emits with an emit_key and no shown_at (migration 153), and
// every instance reads those rows: on a join, on the sweep for the sessions
// whose participants are connected to it, and before each timed re-send (a
// confirmation another instance took stops this one). The maps below are the
// fast path, so a card raised and joined on the same instance never waits on
// the database, and they are all there is when the database is down or
// migration 153 is not applied.
//
// THE EXISTING DEDUP IS NOT TOUCHED. crisisResources.ts still refuses a
// SECOND card for the same severity. A re-send here is the SAME card (the
// same emit id): the browser shows one card and ignores an id it has already
// shown.
//
// A HIGH CARD SUPERSEDES A PENDING MEDIUM ONE: only the most serious
// unconfirmed card of a session is sent (cardRank), and its confirmation
// stands for the older, less serious ones.
//
// Nothing here throws into a caller, and nothing here is awaited by the
// crisis path: the first emit has already happened when this module hears of
// the card.
import { randomUUID } from 'node:crypto';
import { trackBackground } from '../utils/backgroundWork.js';
import { broadcastAdminEventForSession } from '../utils/adminBroadcast.js';
import { createLogger } from '../utils/logger.js';
import { noteIntegrityEvent } from './sessionIntegrity.service.js';
import { getSystemConfigByKey } from '../db/config.queries.js';
import { VOICE_MEDIUM_RESOURCES_EVENT } from '../../shared/crisisCardEvents.js';
import {
  CARD_DELIVERY_CONFIG_EVENT,
  CARD_NOT_SHOWN_AFTER_MS,
  CARD_PENDING_WINDOW_MS,
  CARD_REDELIVERY_DELAYS_MS,
  CARD_SHOWN_AFTER_ALERT_MESSAGE,
  cardNotShownMessage,
  cardRank,
  isCardNotShownAlertReason,
  isCardSurface,
  isEmitId,
  type CardNotShownAlertReason,
  type CardSurface,
} from '../../shared/crisisCardDelivery.js';

const log = createLogger('crisisCardDelivery');

/** Sends one event to one participant socket. */
export type CardSend = (event: string, data: Record<string, unknown>) => void;

type CardEventName = 'session:crisis-emergency' | typeof VOICE_MEDIUM_RESOURCES_EVENT;

interface Card {
  emitKey: string;
  sessionId: string;
  eventName: CardEventName;
  /** The payload as first emitted, `emitId` included: a re-send is byte-identical. */
  event: Record<string, unknown>;
  rank: 1 | 2 | 3;
  emittedAt: number;
  shown: boolean;
  notShownTimer: ReturnType<typeof setTimeout> | null;
}

/** How long one database read on a delivery path may take. Slower is a
 *  failed read, and a failed read re-sends. */
export const CARD_DB_TIMEOUT_MS = 2_000;
/** How often an instance re-reads the unconfirmed cards of its connected sessions. */
export const CARD_SWEEP_MS = 10_000;
/** The "not shown" sweep does not look further back than this. */
const NOT_SHOWN_LOOKBACK_MS = 60 * 60 * 1000;
/** With migration 153 not applied the sweep asks again this often. */
const MISSING_RECORD_RETRY_MS = 5 * 60 * 1000;
/** Retries of a confirmation that matched no row (the card's own row is
 *  written in the background and may land after its confirmation). */
const ACK_RECORD_RETRY_MS: readonly number[] = [1_000, 5_000];
const MAX_CARDS = 2_000;

const cards = new Map<string, Card>();
const bySession = new Map<string, Set<string>>();
/** Participant sockets on THIS instance that can confirm cards, by session. */
const localSockets = new Map<string, Map<string, CardSend>>();
const sessionTimers = new Map<string, { timer: ReturnType<typeof setTimeout>; cardKey: string; attempt: number }>();
/** Cards this process has already raised "not shown" for (the database claim
 *  is the cross-instance guard; this one holds when the database is down). */
const notShownRaised = new Set<string>();
let sweepTimer: ReturnType<typeof setInterval> | null = null;
let recordMissingUntil = 0;
let lastMissingLogAt = 0;

// Unit tests only (the arrangement of unknownTurnFloor.ts): most suites that
// reach crisisResources.ts leave the database pool unmocked and must not have
// timers started under them. Inside a Vitest run this module does nothing
// unless the test asked for it. Keyed on VITEST, not NODE_ENV: the red-team
// harness runs the real app with NODE_ENV=test and must get real delivery.
let enabledInTests = false;
let sweepInTests = false;

function disabled(): boolean {
  return Boolean(process.env.VITEST) && !enabledInTests;
}

/** Test hook: turn delivery on for this test file (`sweep`: the interval too). */
export function _enableCardDeliveryInTests(on: boolean, opts: { sweep?: boolean } = {}): void {
  enabledInTests = on;
  sweepInTests = on && opts.sweep === true;
  _resetCardDeliveryForTests();
}

/** Test hook: forget every card, socket and timer (as a restarted process would). */
export function _resetCardDeliveryForTests(): void {
  for (const card of cards.values()) if (card.notShownTimer) clearTimeout(card.notShownTimer);
  for (const entry of sessionTimers.values()) clearTimeout(entry.timer);
  cards.clear();
  bySession.clear();
  localSockets.clear();
  sessionTimers.clear();
  notShownRaised.clear();
  if (sweepTimer) clearInterval(sweepTimer);
  sweepTimer = null;
  recordMissingUntil = 0;
  lastMissingLogAt = 0;
  switchValue = null;
  switchRefreshStarted = false;
  if (switchTimer) clearInterval(switchTimer);
  switchTimer = null;
}

// ---- the switch ---------------------------------------------------------------

/**
 * system_config.crisis_card_redelivery (migration 153, seeded off): what a
 * participant whose connection works could see differently. The server only
 * passes it on to the browser (CARD_DELIVERY_CONFIG_EVENT, the poll answer);
 * the two behaviours live there (client/main/lib/crisisCardDelivery.ts):
 *   - the card is drawn above every overlay that does not carry the numbers;
 *   - a card the browser received but never displayed is opened again when
 *     it is re-sent.
 * Read like the other safety switches (unknownTurnFloor.ts): from memory,
 * refreshed in the background, one bounded read at a time, the last value
 * standing when a read fails, and off until a read has said otherwise. No
 * read of it sits in front of a card: the card is sent first.
 */
export const CARD_REDELIVERY_CONFIG_KEY = 'crisis_card_redelivery';
const SWITCH_REFRESH_MS = 15_000;
const SWITCH_TIMEOUT_MS = 1_000;
let switchValue: boolean | null = null;
let switchRefreshStarted = false;
let switchTimer: ReturnType<typeof setInterval> | null = null;
let switchInFlight: Promise<void> | null = null;

function bounded<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  work.catch(() => undefined);
  return Promise.race([
    work,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
      if (typeof timer.unref === 'function') timer.unref();
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Read the switch now. One read in flight at a time. Never throws. */
export function refreshCardRedeliverySwitch(): Promise<void> {
  if (disabled()) return Promise.resolve();
  if (switchInFlight) return switchInFlight;
  const flight = (async () => {
    try {
      const row = await bounded(
        getSystemConfigByKey(CARD_REDELIVERY_CONFIG_KEY),
        SWITCH_TIMEOUT_MS,
        `the ${CARD_REDELIVERY_CONFIG_KEY} read`,
      );
      let parsed: unknown = row?.config_value;
      if (typeof parsed === 'string') {
        try {
          parsed = JSON.parse(parsed) as unknown;
        } catch {
          parsed = null; // a row that is not JSON is a malformed switch: off
        }
      }
      const on = (parsed as { enabled?: unknown } | null | undefined)?.enabled === true;
      if (switchValue !== on && (on || switchValue !== null)) {
        log.warn(`switch ${CARD_REDELIVERY_CONFIG_KEY} is now ${on ? 'ON' : 'off'}`);
      }
      switchValue = on;
    } catch (err) {
      log.warn(
        { err },
        `could not read ${CARD_REDELIVERY_CONFIG_KEY}; keeping it ${switchValue === true ? 'ON (last value read)' : 'off'}`,
      );
    }
  })().finally(() => {
    if (switchInFlight === flight) switchInFlight = null;
  });
  switchInFlight = flight;
  return flight;
}

/** Start the background refresh (boot, or the first question asked). Idempotent. */
export function startCardRedeliverySwitchRefresh(): void {
  if (disabled() || switchRefreshStarted) return;
  switchRefreshStarted = true;
  switchTimer = setInterval(() => void refreshCardRedeliverySwitch(), SWITCH_REFRESH_MS);
  if (typeof switchTimer.unref === 'function') switchTimer.unref();
  void refreshCardRedeliverySwitch();
}

/** Is re-presentation on, as last read? Synchronous, from memory, never throws. */
export function crisisCardRedeliveryOn(): boolean {
  if (disabled()) return false;
  if (!switchRefreshStarted) startCardRedeliverySwitchRefresh();
  return switchValue === true;
}

// ---- the cards in memory ------------------------------------------------------

/** A new id for a card about to be emitted. */
export function newEmitKey(): string {
  return randomUUID();
}

function short(sessionId: string): string {
  return `${sessionId.substring(0, 12)}...`;
}

function addCard(card: Card): void {
  cards.set(card.emitKey, card);
  let keys = bySession.get(card.sessionId);
  if (!keys) bySession.set(card.sessionId, (keys = new Set()));
  keys.add(card.emitKey);
  if (cards.size > MAX_CARDS) {
    const cutoff = Date.now() - CARD_PENDING_WINDOW_MS;
    for (const [key, c] of cards) {
      if (cards.size <= MAX_CARDS / 2) break;
      if (c.shown || c.emittedAt < cutoff) dropCard(key);
    }
  }
}

function dropCard(emitKey: string): void {
  const card = cards.get(emitKey);
  if (!card) return;
  if (card.notShownTimer) clearTimeout(card.notShownTimer);
  cards.delete(emitKey);
  const keys = bySession.get(card.sessionId);
  keys?.delete(emitKey);
  if (keys && keys.size === 0) bySession.delete(card.sessionId);
}

/** The card to send for a session: unconfirmed, the most serious, then the newest. */
function topPending(sessionId: string, now = Date.now()): Card | null {
  let top: Card | null = null;
  for (const key of bySession.get(sessionId) ?? []) {
    const card = cards.get(key);
    if (!card || card.shown || now - card.emittedAt > CARD_PENDING_WINDOW_MS) continue;
    if (!top || card.rank > top.rank || (card.rank === top.rank && card.emittedAt > top.emittedAt)) top = card;
  }
  return top;
}

/** Mark a card confirmed in memory, with the older, no more serious ones it stands for. */
function markShownInMemory(card: Card): void {
  for (const key of bySession.get(card.sessionId) ?? []) {
    const other = cards.get(key);
    if (!other || other.shown) continue;
    if (other === card || (other.rank <= card.rank && other.emittedAt <= card.emittedAt)) {
      other.shown = true;
      if (other.notShownTimer) clearTimeout(other.notShownTimer);
      other.notShownTimer = null;
    }
  }
}

function logRecordMissing(): void {
  const now = Date.now();
  recordMissingUntil = now + MISSING_RECORD_RETRY_MS;
  if (now - lastMissingLogAt < 60_000) return;
  lastMissingLogAt = now;
  console.error(
    '[CrisisCardDelivery] crisis card display is NOT RECORDED: migration 153 (153_crisis_card_shown.sql) is not ' +
      'applied on this database. Cards are still sent, re-sent and confirmed from memory in this process only; ' +
      'another instance cannot re-send them and the session trace cannot say whether a card was shown.',
  );
}

async function queries() {
  return import('../db/crisisCardDelivery.queries.js');
}

/** Count a re-send on the card's row. In the background; a failure is logged. */
function recordResend(card: Card, via: string): void {
  trackBackground(
    (async () => {
      try {
        const { noteCrisisCardResent } = await queries();
        if ((await noteCrisisCardResent(card.emitKey, via)) === null) logRecordMissing();
      } catch (err) {
        console.error(
          `[CrisisCardDelivery] FAILED to record a re-send of the crisis card for ${short(card.sessionId)} ` +
            '(the card itself was re-sent):',
          err,
        );
      }
    })(),
  );
}

// ---- sending ------------------------------------------------------------------

/**
 * Send the session's unconfirmed card to `target`, or to every participant
 * socket of the session on this instance. Returns the card sent, or null.
 */
function resend(sessionId: string, via: 'join' | 'timer' | 'sweep', target?: CardSend): Card | null {
  const card = topPending(sessionId);
  if (!card) return null;
  const sends = target ? [target] : [...(localSockets.get(sessionId)?.values() ?? [])];
  if (sends.length === 0) return null;
  let sent = false;
  for (const send of sends) {
    try {
      send(card.eventName, card.event);
      sent = true;
    } catch (err) {
      log.error({ err }, `re-send of the crisis card to ${short(sessionId)} failed`);
    }
  }
  if (!sent) return null;
  recordResend(card, via);
  return card;
}

function clearSessionTimer(sessionId: string): void {
  const entry = sessionTimers.get(sessionId);
  if (entry) clearTimeout(entry.timer);
  sessionTimers.delete(sessionId);
}

/**
 * Keep the re-send timer of a session in step with what is pending: running
 * while there is an unconfirmed card and a connected participant socket,
 * restarted from the first delay when the card to send changes (a high card
 * superseding a medium one) or `restart` is asked for (a rejoin), and gone
 * otherwise. Stops by itself after the last delay.
 */
function arm(sessionId: string, restart = false): void {
  const card = topPending(sessionId);
  const hasSockets = (localSockets.get(sessionId)?.size ?? 0) > 0;
  if (!card || !hasSockets) {
    clearSessionTimer(sessionId);
    return;
  }
  const current = sessionTimers.get(sessionId);
  if (current && current.cardKey === card.emitKey && !restart) return;
  clearSessionTimer(sessionId);
  schedule(sessionId, card.emitKey, 0);
}

function schedule(sessionId: string, cardKey: string, attempt: number): void {
  if (attempt >= CARD_REDELIVERY_DELAYS_MS.length) {
    sessionTimers.delete(sessionId);
    log.warn(
      `crisis card for ${short(sessionId)} is still unconfirmed after ${attempt} timed re-sends; ` +
        'the timer stops, the card is still sent on the next join and to a poll',
    );
    return;
  }
  const timer = setTimeout(() => void onTimer(sessionId, cardKey, attempt), CARD_REDELIVERY_DELAYS_MS[attempt]);
  if (typeof timer.unref === 'function') timer.unref();
  sessionTimers.set(sessionId, { timer, cardKey, attempt });
}

async function onTimer(sessionId: string, cardKey: string, attempt: number): Promise<void> {
  try {
    const entry = sessionTimers.get(sessionId);
    if (!entry || entry.cardKey !== cardKey || entry.attempt !== attempt) return; // superseded
    // A confirmation another instance took stops this one. A read that fails
    // changes nothing: the card is sent again, which a browser that has
    // already shown it ignores.
    await refreshShownFromRecord(sessionId);
    if (sessionTimers.get(sessionId) !== entry) return; // re-armed while the read was out
    const card = topPending(sessionId);
    if (!card || (localSockets.get(sessionId)?.size ?? 0) === 0) {
      sessionTimers.delete(sessionId);
      return;
    }
    resend(sessionId, 'timer');
    if (card.emitKey === cardKey) schedule(sessionId, cardKey, attempt + 1);
    else schedule(sessionId, card.emitKey, 0);
  } catch (err) {
    log.error({ err }, `crisis card re-send timer for ${short(sessionId)} failed`);
  }
}

/** Learn from the record which of a session's cards another instance saw confirmed. */
async function refreshShownFromRecord(sessionId: string): Promise<void> {
  const keys = [...(bySession.get(sessionId) ?? [])].filter((key) => cards.get(key)?.shown === false);
  if (keys.length === 0 || Date.now() < recordMissingUntil) return;
  try {
    const { getShownCrisisCardKeys } = await queries();
    const shown = await bounded(getShownCrisisCardKeys(keys), CARD_DB_TIMEOUT_MS, 'the read of confirmed cards');
    if (shown === null) return logRecordMissing();
    for (const key of shown) {
      const card = cards.get(key);
      if (card) markShownInMemory(card);
    }
  } catch (err) {
    log.warn({ err }, `could not read which crisis cards of ${short(sessionId)} are confirmed; re-sending`);
  }
}

/** The recorded reason of a card, back to the event the browser is sent. */
function eventFromRow(row: {
  emit_key: string;
  session_id: string;
  reason: string;
  severity: string | null;
  risk_score: number | null;
}): { eventName: CardEventName; event: Record<string, unknown> } {
  const voiceMedium = row.reason === 'voice_medium_risk' || row.reason === 'voice_unknown_turn';
  return {
    eventName: voiceMedium ? VOICE_MEDIUM_RESOURCES_EVENT : 'session:crisis-emergency',
    event: {
      sessionId: row.session_id,
      severity: row.severity ?? null,
      riskScore: row.risk_score ?? null,
      reason:
        row.reason === 'voice_medium_risk'
          ? 'medium_risk'
          : row.reason === 'voice_unknown_turn'
            ? 'unknown_turn'
            : row.reason,
      emitId: row.emit_key,
    },
  };
}

/**
 * Read the unconfirmed cards of these sessions from the record and learn the
 * ones this process does not hold (emitted by another instance, or before a
 * restart). Returns the sessions that gained a card. Never throws.
 */
async function loadFromRecord(sessionIds: string[], liveOnly: boolean): Promise<Set<string>> {
  const gained = new Set<string>();
  if (sessionIds.length === 0 || Date.now() < recordMissingUntil) return gained;
  try {
    const { getPendingCrisisCards } = await queries();
    const rows = await bounded(
      getPendingCrisisCards(sessionIds, CARD_PENDING_WINDOW_MS, liveOnly),
      CARD_DB_TIMEOUT_MS,
      'the read of unconfirmed crisis cards',
    );
    if (rows === null) {
      logRecordMissing();
      return gained;
    }
    for (const row of rows) {
      if (cards.has(row.emit_key)) continue;
      const { eventName, event } = eventFromRow(row);
      addCard({
        emitKey: row.emit_key,
        sessionId: row.session_id,
        eventName,
        event,
        rank: cardRank(row.severity),
        emittedAt: new Date(row.emitted_at).getTime(),
        shown: false,
        // The sweep settles "not shown" for a card this process did not emit.
        notShownTimer: null,
      });
      gained.add(row.session_id);
    }
  } catch (err) {
    log.warn({ err }, 'could not read unconfirmed crisis cards from the record; using what this process holds');
  }
  return gained;
}

// ---- the first emit -------------------------------------------------------------

/**
 * A card was just emitted to the session room (crisisResources.ts). Remember
 * it as unconfirmed, start the re-send timer if a participant socket is
 * connected here, and for a high card start the "not shown" clock. Never
 * throws.
 */
export function registerCardEmit(input: {
  sessionId: string;
  emitKey: string;
  eventName: CardEventName;
  event: Record<string, unknown>;
  now?: number;
}): void {
  if (disabled()) return;
  try {
    const now = input.now ?? Date.now();
    const card: Card = {
      emitKey: input.emitKey,
      sessionId: input.sessionId,
      eventName: input.eventName,
      event: input.event,
      rank: cardRank(input.event.severity),
      emittedAt: now,
      shown: false,
      notShownTimer: null,
    };
    addCard(card);
    if (card.rank === 3) {
      card.notShownTimer = setTimeout(() => {
        card.notShownTimer = null;
        void settleNotShown({
          sessionId: card.sessionId,
          emitKey: card.emitKey,
          cardReason: String(card.event.reason),
          ageMs: Date.now() - card.emittedAt,
        });
      }, CARD_NOT_SHOWN_AFTER_MS);
      if (typeof card.notShownTimer.unref === 'function') card.notShownTimer.unref();
    }
    arm(input.sessionId);
    startSweep();
  } catch (err) {
    log.error({ err }, `could not track the crisis card for ${short(input.sessionId)}; it was sent once`);
  }
}

// ---- joins ----------------------------------------------------------------------

/**
 * A participant socket that can confirm cards joined the session room on
 * this instance. It is told how to present cards, sent the unconfirmed card
 * this process knows of at once, and then whatever the record adds (a card
 * emitted by another instance or before a restart). Never throws.
 */
export function onParticipantJoined(sessionId: string, socketId: string, send: CardSend): void {
  if (disabled()) return;
  try {
    let sockets = localSockets.get(sessionId);
    if (!sockets) localSockets.set(sessionId, (sockets = new Map()));
    sockets.set(socketId, send);
    try {
      send(CARD_DELIVERY_CONFIG_EVENT, { sessionId, represent: crisisCardRedeliveryOn() });
    } catch (err) {
      log.error({ err }, `could not send the card presentation to ${short(sessionId)}`);
    }
    const sentNow = resend(sessionId, 'join', send);
    arm(sessionId, true);
    startSweep();
    trackBackground(
      loadFromRecord([sessionId], true).then((gained) => {
        if (!gained.has(sessionId) || !localSockets.get(sessionId)?.has(socketId)) return;
        const top = topPending(sessionId);
        if (top && top !== sentNow) resend(sessionId, 'join', send);
        arm(sessionId, true);
      }),
    );
  } catch (err) {
    log.error({ err }, `crisis card delivery on join failed for ${short(sessionId)}`);
  }
}

/** That socket left the room or disconnected. */
export function onParticipantLeft(sessionId: string, socketId: string): void {
  if (disabled()) return;
  const sockets = localSockets.get(sessionId);
  if (!sockets) return;
  sockets.delete(socketId);
  if (sockets.size === 0) {
    localSockets.delete(sessionId);
    clearSessionTimer(sessionId);
  }
}

// ---- the sweep ----------------------------------------------------------------

function startSweep(): void {
  if (sweepTimer || (Boolean(process.env.VITEST) && !sweepInTests)) return;
  sweepTimer = setInterval(() => void runCardSweep(), CARD_SWEEP_MS);
  if (typeof sweepTimer.unref === 'function') sweepTimer.unref();
}

/** Start the sweep at boot, so an instance that has emitted nothing yet still
 *  settles "not shown" for a card whose own instance is gone. Idempotent. */
export function startCardDeliverySweep(): void {
  if (disabled()) return;
  startSweep();
}

/**
 * One pass, on every instance: (1) the unconfirmed cards of the sessions
 * whose participants are connected HERE, from the record, so a card emitted
 * by another instance (or before a restart) is re-sent by the instance that
 * holds the socket; (2) HIGH cards past CARD_NOT_SHOWN_AFTER_MS with no
 * verdict, whoever emitted them. Never throws. Exported for tests.
 */
export async function runCardSweep(): Promise<void> {
  if (disabled()) return;
  try {
    const sessionIds = [...localSockets.keys()];
    const gained = await loadFromRecord(sessionIds, true);
    for (const sessionId of gained) {
      resend(sessionId, 'sweep');
      arm(sessionId);
    }
  } catch (err) {
    log.error({ err }, 'crisis card sweep (re-send) failed');
  }
  if (Date.now() < recordMissingUntil) return;
  try {
    const { getOverdueUnshownHighCards } = await queries();
    const overdue = await bounded(
      getOverdueUnshownHighCards(CARD_NOT_SHOWN_AFTER_MS, NOT_SHOWN_LOOKBACK_MS),
      CARD_DB_TIMEOUT_MS,
      'the read of overdue crisis cards',
    );
    if (overdue === null) return logRecordMissing();
    for (const row of overdue) {
      // A card this process emitted has its own clock, a moment away.
      if (cards.get(row.emit_key)?.notShownTimer) continue;
      await settleNotShown({
        sessionId: row.session_id,
        emitKey: row.emit_key,
        cardReason: row.reason,
        ageMs: row.age_ms,
      });
    }
  } catch (err) {
    log.error({ err }, 'crisis card sweep (not shown) failed');
  }
}

// ---- the poll -----------------------------------------------------------------

export interface PendingCardAnswer {
  /** The card to show now, most serious first; at most one. */
  cards: { event: CardEventName; payload: Record<string, unknown> }[];
  /** system_config.crisis_card_redelivery, as last read. */
  represent: boolean;
}

/**
 * What a browser asking over HTTP is answered (its socket is down): the
 * session's unconfirmed card, from this process and from the record. The
 * caller has already established that the request is the session's own
 * participant. Never throws: a failed read answers what this process holds.
 */
export async function pendingCardsForPoll(sessionId: string): Promise<PendingCardAnswer> {
  if (disabled()) return { cards: [], represent: false };
  // Not liveOnly: a session that ended a moment ago may still owe its card.
  await loadFromRecord([sessionId], false);
  await refreshShownFromRecord(sessionId);
  const card = topPending(sessionId);
  if (card) recordResend(card, 'poll');
  return {
    cards: card ? [{ event: card.eventName, payload: card.event }] : [],
    represent: crisisCardRedeliveryOn(),
  };
}

// ---- the confirmation -----------------------------------------------------------

export interface CardAckInput {
  sessionId: string;
  emitIds: unknown;
  surface: unknown;
  channel: 'socket' | 'http';
}

export interface CardAckResult {
  /** The confirmation was understood (well-formed ids, a known surface). */
  accepted: boolean;
  /** It is in the database now. False: kept in memory, a retry is running or
   *  the record is not available; the log says which. */
  recorded: boolean;
}

function notifyShownAfterAlert(sessionId: string): void {
  try {
    if (!global.io) return;
    void broadcastAdminEventForSession(
      global.io,
      'session:page-decision',
      {
        sessionId,
        outcome: 'card_shown',
        kind: null,
        level: null,
        riskScore: null,
        message: CARD_SHOWN_AFTER_ALERT_MESSAGE,
        at: new Date(),
      },
      sessionId,
    ).catch((err: unknown) => log.error({ err }, 'admin broadcast (card shown) failed'));
  } catch (err) {
    log.error({ err }, 'admin broadcast (card shown) failed');
  }
}

/** One attempt to write the confirmation. 'none': no row matched. */
async function writeAck(sessionId: string, keys: string[], source: string): Promise<'written' | 'none' | 'missing'> {
  const { markCrisisCardsShown } = await queries();
  const rows = await bounded(
    markCrisisCardsShown(sessionId, keys, source),
    CARD_DB_TIMEOUT_MS,
    'the card confirmation',
  );
  if (rows === null) return 'missing';
  if (rows.some((row) => row.not_shown_at !== null && isCardNotShownAlertReason(row.not_shown_reason))) {
    notifyShownAfterAlert(sessionId);
  }
  return rows.length > 0 ? 'written' : 'none';
}

function retryAck(sessionId: string, keys: string[], source: string, index: number, lastError: unknown): void {
  if (index >= ACK_RECORD_RETRY_MS.length) {
    // LOUD, and specific: this is the one write that says a participant saw
    // the crisis numbers.
    console.error(
      `[CrisisCardDelivery] the confirmation that the crisis card was SHOWN for ${short(sessionId)} is NOT RECORDED ` +
        `after ${index + 1} attempts (${source}; ${keys.length} card(s)). The card was shown; the session trace ` +
        'will say "not confirmed shown" and a "not shown" alert may follow.',
      lastError ?? 'no row matched the card',
    );
    return;
  }
  const timer = setTimeout(() => {
    trackBackground(
      writeAck(sessionId, keys, source).then(
        (outcome) => {
          if (outcome === 'none') retryAck(sessionId, keys, source, index + 1, null);
          if (outcome === 'missing') logRecordMissing();
        },
        (err: unknown) => retryAck(sessionId, keys, source, index + 1, err),
      ),
    );
  }, ACK_RECORD_RETRY_MS[index]);
  if (typeof timer.unref === 'function') timer.unref();
}

/**
 * The participant's browser says these cards are on screen. The caller has
 * already established that it speaks for this session's participant (a
 * socket that joined the room as one, or isSessionOwner over HTTP); the ids
 * are checked against the session again in the SQL.
 *
 * In memory first (the re-send stops at once), then the record. A
 * confirmation that matches no row is retried: the card's own row is written
 * in the background and may land after it. A write that cannot be made is
 * logged loudly. Never throws.
 */
export async function acknowledgeCards(input: CardAckInput): Promise<CardAckResult> {
  if (disabled()) return { accepted: false, recorded: false };
  try {
    const keys = Array.isArray(input.emitIds) ? [...new Set(input.emitIds.filter(isEmitId))].slice(0, 16) : [];
    if (keys.length === 0 || !isCardSurface(input.surface)) return { accepted: false, recorded: false };
    const surface: CardSurface = input.surface;
    const source = `${input.channel}:${surface}`;
    for (const key of keys) {
      const card = cards.get(key);
      if (card && card.sessionId === input.sessionId) markShownInMemory(card);
    }
    arm(input.sessionId);
    if (Date.now() < recordMissingUntil) return { accepted: true, recorded: false };
    try {
      const outcome = await writeAck(input.sessionId, keys, source);
      if (outcome === 'written') return { accepted: true, recorded: true };
      if (outcome === 'missing') logRecordMissing();
      else retryAck(input.sessionId, keys, source, 0, null);
    } catch (err) {
      retryAck(input.sessionId, keys, source, 0, err);
    }
    return { accepted: true, recorded: false };
  } catch (err) {
    log.error({ err }, `crisis card confirmation for ${short(input.sessionId)} failed`);
    return { accepted: false, recorded: false };
  }
}

// ---- "not shown" ----------------------------------------------------------------

interface RoomSocket {
  data?: { participantSessions?: unknown; cardAck?: unknown };
}

/**
 * Who is in the session room as its participant, on every instance: how many
 * sockets, and how many of them can confirm cards. Null when it cannot be
 * established.
 */
async function participantSockets(sessionId: string): Promise<{ participants: number; capable: number } | null> {
  try {
    if (!global.io) return null;
    const sockets = (await bounded(
      global.io.in(`session:${sessionId}`).fetchSockets(),
      CARD_DB_TIMEOUT_MS,
      'the read of the session room',
    )) as unknown as RoomSocket[];
    let participants = 0;
    let capable = 0;
    for (const socket of sockets) {
      const sessions = socket.data?.participantSessions;
      if (!Array.isArray(sessions) || !sessions.includes(sessionId)) continue; // staff monitoring the room
      participants += 1;
      if (socket.data?.cardAck === true) capable += 1;
    }
    return { participants, capable };
  } catch (err) {
    log.warn({ err }, `could not read who is in the room of ${short(sessionId)}`);
    return null;
  }
}

function raiseNotShown(input: {
  sessionId: string;
  reason: CardNotShownAlertReason;
  cardReason: string;
  ageMs: number;
}): void {
  const { sessionId, reason, ageMs } = input;
  log.error(
    `[CARD NOT SHOWN] crisis card for ${short(sessionId)} unconfirmed after ${Math.round(ageMs / 1000)} s (${reason})`,
  );
  noteIntegrityEvent({
    sessionId,
    kind: 'card_not_shown',
    reason,
    detail: { after_ms: Math.round(ageMs), card_reason: input.cardReason },
  });
  try {
    if (!global.io) return;
    void broadcastAdminEventForSession(
      global.io,
      'session:page-decision',
      {
        sessionId,
        outcome: 'card_not_shown',
        kind: null,
        level: null,
        riskScore: null,
        message: cardNotShownMessage(reason, ageMs),
        at: new Date(),
      },
      sessionId,
    ).catch((err: unknown) => log.error({ err }, 'admin broadcast (card not shown) failed'));
  } catch (err) {
    log.error({ err }, 'admin broadcast (card not shown) failed');
  }
}

/**
 * A HIGH card has gone CARD_NOT_SHOWN_AFTER_MS without a confirmation. Decide
 * what that means and, once across every instance, say so:
 *   - a participant browser is in the room and none of them can confirm (a
 *     page loaded before this change): recorded as 'legacy_client', no alert
 *     (that browser shows the card exactly as it always did);
 *   - otherwise a `card_not_shown` integrity event and the staff alert
 *     ('session:page-decision', the notice the live dashboard keeps on screen
 *     until dismissed): 'not_acknowledged' when a browser that can confirm is
 *     connected, 'participant_unreachable' when none is, or when who is
 *     connected cannot be established.
 * A demo or red-team harness session gets no alert (the claim writes
 * 'harness_or_demo'). When the claim cannot be made (database down, the
 * card's row never written, migration 153 not applied) the alert is raised
 * anyway, once per process: unknown is not safe. Never throws.
 */
export async function settleNotShown(input: {
  sessionId: string;
  emitKey: string;
  cardReason: string;
  ageMs: number;
}): Promise<void> {
  if (disabled()) return;
  const { sessionId, emitKey } = input;
  try {
    if (cards.get(emitKey)?.shown || notShownRaised.has(emitKey)) return;
    const room = await participantSockets(sessionId);
    if (cards.get(emitKey)?.shown) return; // confirmed while the room was read
    const reason =
      room && room.participants > 0 && room.capable === 0
        ? 'legacy_client'
        : room && room.capable > 0
          ? 'not_acknowledged'
          : 'participant_unreachable';
    let written: string = reason;
    let claimed = true;
    // Did the record itself answer? Only then is "not a harness session" known.
    let consulted = false;
    if (Date.now() >= recordMissingUntil) {
      try {
        const { claimCardNotShown } = await queries();
        const claim = await bounded(claimCardNotShown(emitKey, reason), CARD_DB_TIMEOUT_MS, 'the "not shown" claim');
        if (claim === null) logRecordMissing();
        else if (claim.outcome === 'settled') claimed = false;
        else if (claim.outcome === 'claimed') {
          written = claim.reason;
          consulted = true;
        }
        // 'no_row': the card's own write failed. Nothing to claim; say it anyway.
      } catch (err) {
        log.error({ err }, `could not record the "not shown" verdict for ${short(sessionId)}; raising it anyway`);
      }
    }
    if (!claimed) return;
    notShownRaised.add(emitKey);
    if (notShownRaised.size > MAX_CARDS) notShownRaised.delete(notShownRaised.values().next().value as string);
    if (!isCardNotShownAlertReason(written)) return;
    // With no record to say so, the harness's own id prefix still means no alert.
    if (!consulted && sessionId.startsWith('redteam_')) return;
    raiseNotShown({ sessionId, reason: written, cardReason: input.cardReason, ageMs: input.ageMs });
  } catch (err) {
    log.error({ err }, `the "not shown" check for ${short(sessionId)} failed`);
  }
}

// ---- what staff are shown ---------------------------------------------------------

/** One card of a session as the admin app is given it. No participant text. */
export interface CardDeliveryView {
  emit_id: string;
  reason: string;
  severity: string | null;
  risk_score: number | null;
  delivery: string;
  emitted_at: unknown;
  emit_key: string | null;
  shown_at: unknown;
  ack_source: string | null;
  send_count: number | null;
  last_sent_via: string | null;
  not_shown_at: unknown;
  not_shown_reason: string | null;
  display_recorded: boolean;
}

/**
 * The crisis cards of one session with what is known about their display,
 * oldest first, for the admin crisis panel. `recorded` false: the card record
 * is not on this database (migration 149). Throws on a read that fails: the
 * route answers 500, never an empty list that would read as "no card".
 */
export async function getSessionCardDelivery(
  sessionId: string,
): Promise<{ recorded: boolean; cards: CardDeliveryView[] }> {
  const { getTraceCrisisCards } = await import('../db/sessionTrace.queries.js');
  const rows = await getTraceCrisisCards([sessionId]);
  if (rows === null) return { recorded: false, cards: [] };
  const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);
  return {
    recorded: true,
    cards: rows.map((row) => ({
      emit_id: String(row.emit_id),
      reason: String(row.reason),
      severity: text(row.severity),
      risk_score: typeof row.risk_score === 'number' ? row.risk_score : null,
      delivery: String(row.delivery),
      emitted_at: row.emitted_at,
      emit_key: text(row.emit_key),
      shown_at: row.shown_at ?? null,
      ack_source: text(row.ack_source),
      send_count: typeof row.send_count === 'number' ? row.send_count : null,
      last_sent_via: text(row.last_sent_via),
      not_shown_at: row.not_shown_at ?? null,
      not_shown_reason: text(row.not_shown_reason),
      display_recorded: row.display_recorded === true,
    })),
  };
}

// ---- test access ----------------------------------------------------------------

/** Test hook: what this process holds for a session. */
export function _cardDeliveryStateForTests(sessionId: string): {
  pending: string | null;
  cards: { emitKey: string; shown: boolean; rank: number }[];
  sockets: number;
  timer: { cardKey: string; attempt: number } | null;
} {
  const entry = sessionTimers.get(sessionId);
  return {
    pending: topPending(sessionId)?.emitKey ?? null,
    cards: [...(bySession.get(sessionId) ?? [])].map((key) => {
      const card = cards.get(key) as Card;
      return { emitKey: card.emitKey, shown: card.shown, rank: card.rank };
    }),
    sockets: localSockets.get(sessionId)?.size ?? 0,
    timer: entry ? { cardKey: entry.cardKey, attempt: entry.attempt } : null,
  };
}

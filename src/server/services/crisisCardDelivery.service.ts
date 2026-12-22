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
//                          staff alert (also when the only browser in the
//                          room cannot confirm: 'cannot_confirm')
//   the below-high verdict  a MEDIUM or vendor-stop card unconfirmed after
//                          the same time: a verdict on its row for the trace,
//                          no alert (settleBelowHigh)
//
// WHO MAY SAY "NOT SHOWN". Only a process that can see who is connected: a
// real server instance (socket.io Postgres adapter on) that has just read the
// session room. Never a pager-blanked harness process (the red-team harness,
// participant-sim: utils/pagerBlankedProcess.ts). Such a process runs against
// a database it may share with a live server, its own socket server holds
// none of that server's participants, its staff broadcast reaches nobody and
// its integrity events are dropped: a verdict from it would be a false
// "unreachable" that silences the real one. It delivers and re-sends its own
// cards to its own sockets and nothing else. The verdict and its alert are
// also separate facts on the row (not_shown_at / not_shown_alert_at): staff
// are told "staff were alerted" only when the alert was sent, and a verdict
// whose alert could not be sent is taken up again by the sweep.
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
import { beginSweepTick, sweepStarted } from '../utils/sweepLiveness.js';
import { randomUUID } from 'node:crypto';
import { trackBackground } from '../utils/backgroundWork.js';
import { isPagerBlankedHarnessProcess } from '../utils/pagerBlankedProcess.js';
import { broadcastAdminEventForSession } from '../utils/adminBroadcast.js';
import { createLogger } from '../utils/logger.js';
import { noteIntegrityEvent } from './sessionIntegrity.service.js';
import { noteSafetyWriteLost } from '../utils/safetyWriteLoss.js';
import {
  _readSafetySwitchesInTests,
  refreshSafetySwitches,
  safetySwitchOn,
  startSafetySwitchRefresh,
} from '../utils/safetySwitches.js';
import { VOICE_MEDIUM_RESOURCES_EVENT } from '../../shared/crisisCardEvents.js';
import {
  CARD_CLOSED_UNSEEN,
  CARD_DELIVERY_CONFIG_EVENT,
  CARD_NOT_SHOWN_AFTER_MS,
  CARD_PENDING_WINDOW_MS,
  CARD_REDELIVERY_DELAYS_MS,
  CARD_ROOM_UNREADABLE_AFTER_MS,
  CARD_SHOWN_AFTER_ALERT_MESSAGE,
  CARD_STAFF_EVENT,
  cardNotShownMessage,
  cardRank,
  cardUnconfirmedReason,
  isCardNotShownAlertReason,
  isCardSurface,
  isEmitId,
  type CardStaffNotice,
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
/** A "not shown" verdict whose alert is not recorded as sent is taken up
 *  again by the sweep this long after the last attempt. */
export const NOT_SHOWN_ALERT_LEASE_MS = 30_000;
/** While who is connected cannot be established, or the alert cannot be
 *  sent, a card this process emitted is looked at again this often. */
const NOT_SHOWN_RECHECK_MS = 10_000;
/** How long one staff alert may take to leave (it waits on lookups). */
const ALERT_SEND_TIMEOUT_MS = 5_000;

const cards = new Map<string, Card>();
const bySession = new Map<string, Set<string>>();
/** Participant sockets on THIS instance that can confirm cards, by session. */
const localSockets = new Map<string, Map<string, CardSend>>();
const sessionTimers = new Map<string, { timer: ReturnType<typeof setTimeout>; cardKey: string; attempt: number }>();
/** Cards this process has already raised "not shown" for (the database claim
 *  is the cross-instance guard; this one holds when the database is down). */
const notShownRaised = new Set<string>();
/** Cards this process has written the card_not_shown integrity event for. */
const notShownNoted = new Set<string>();
let sweepRunning = false;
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

/**
 * Is this a pager-blanked harness process (see the file header)? It never
 * writes a "not shown" verdict and never reads another process's overdue
 * cards.
 */
function harnessProcess(): boolean {
  return isPagerBlankedHarnessProcess();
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
  notShownNoted.clear();
  sweepRunning = false;
  if (sweepTimer) clearInterval(sweepTimer);
  sweepTimer = null;
  recordMissingUntil = 0;
  lastMissingLogAt = 0;
  // The switch is held by the safety switch substrate: forget it there, and
  // let its refresh read (through the mocked config query) only while this
  // test file has delivery on, as the reader this module used to have did.
  if (process.env.VITEST) _readSafetySwitchesInTests(enabledInTests);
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
 * Answered from memory by the safety switch substrate
 * (utils/safetySwitches.ts), like every other safety switch: read before the
 * server accepts traffic, refreshed in the background, the last value
 * standing when a read fails (through a restart too). No read of it sits in
 * front of a card: the card is sent first.
 */
export const CARD_REDELIVERY_CONFIG_KEY = 'crisis_card_redelivery';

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

/** Read the safety switches now (the substrate's one refresh). Never throws. */
export function refreshCardRedeliverySwitch(): Promise<void> {
  if (disabled()) return Promise.resolve();
  return refreshSafetySwitches().then(() => undefined);
}

/** Start the background refresh (the substrate's; index.ts boots it). Idempotent. */
export function startCardRedeliverySwitchRefresh(): void {
  if (disabled()) return;
  startSafetySwitchRefresh();
}

/** Is re-presentation on, as last read? Synchronous, from memory, never throws. */
export function crisisCardRedeliveryOn(): boolean {
  if (disabled()) return false;
  return safetySwitchOn(CARD_REDELIVERY_CONFIG_KEY);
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
async function loadFromRecord(
  sessionIds: string[],
  liveOnly: boolean,
  /** Told when the record could not be read (the sweep's liveness). */
  unreadable?: () => void,
): Promise<Set<string>> {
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
      unreadable?.();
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
    unreadable?.();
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
    // The "not shown" clock, for a high card, on a process that may say so.
    if (card.rank === 3 && !harnessProcess()) armNotShown(card, CARD_NOT_SHOWN_AFTER_MS);
    // A medium or vendor-stop card gets a verdict on its row at the same
    // time, and nothing else: no alert, no integrity event (settleBelowHigh).
    else if (card.rank < 3 && !harnessProcess()) armBelowHigh(card, CARD_NOT_SHOWN_AFTER_MS);
    arm(input.sessionId);
    startSweep();
  } catch (err) {
    log.error({ err }, `could not track the crisis card for ${short(input.sessionId)}; it was sent once`);
  }
}

/**
 * Look at a high card this process emitted in `delayMs`. While the verdict
 * cannot be settled (who is connected is unknown, or the alert could not be
 * sent) it is looked at again every NOT_SHOWN_RECHECK_MS, for as long as the
 * card is pending: this is what still works when the database, and so the
 * sweep, is down.
 */
function armNotShown(card: Card, delayMs: number): void {
  if (card.notShownTimer) clearTimeout(card.notShownTimer);
  card.notShownTimer = setTimeout(() => {
    card.notShownTimer = null;
    void settleNotShown({
      sessionId: card.sessionId,
      emitKey: card.emitKey,
      cardReason: String(card.event.reason),
      ageMs: Date.now() - card.emittedAt,
    }).then((outcome) => {
      const still = cards.get(card.emitKey);
      if (outcome !== 'retry' || still !== card || card.shown) return;
      if (Date.now() - card.emittedAt > CARD_PENDING_WINDOW_MS) return;
      armNotShown(card, NOT_SHOWN_RECHECK_MS);
    });
  }, delayMs);
  if (typeof card.notShownTimer.unref === 'function') card.notShownTimer.unref();
}

/** The same clock for a card below high (see settleBelowHigh). */
function armBelowHigh(card: Card, delayMs: number): void {
  if (card.notShownTimer) clearTimeout(card.notShownTimer);
  card.notShownTimer = setTimeout(() => {
    card.notShownTimer = null;
    void settleBelowHigh(card).then((outcome) => {
      const still = cards.get(card.emitKey);
      if (outcome !== 'retry' || still !== card || card.shown) return;
      if (Date.now() - card.emittedAt > CARD_PENDING_WINDOW_MS) return;
      armBelowHigh(card, NOT_SHOWN_RECHECK_MS);
    });
  }, delayMs);
  if (typeof card.notShownTimer.unref === 'function') card.notShownTimer.unref();
}

/**
 * A MEDIUM or vendor-stop card has gone CARD_NOT_SHOWN_AFTER_MS without a
 * confirmation (harness wave 4, audit recount 3 path 14: such a card used to
 * leave no trace of that at all). It gets a VERDICT on its row
 * (not_shown_at, not_shown_reason: one of CARD_BELOW_HIGH_VERDICTS), which
 * the session trace and the crisis panel read, and one log line.
 *
 * NO staff alert and NO integrity event: the existing rule raises "not
 * shown" for a HIGH card only, and nothing here changes that rule. The card
 * keeps being re-sent exactly as before, and a later confirmation is recorded
 * as before (shown_at follows not_shown_at).
 *
 * Only the process that emitted the card runs this clock: there is no sweep
 * for cards below high, so a restart inside the 20 seconds leaves the row
 * without a verdict ("Sent, not confirmed shown: the browser has not
 * confirmed it"), which is still not "shown". Who is connected must be known
 * first, as for a high card; unreadable for CARD_ROOM_UNREADABLE_AFTER_MS is
 * its own verdict. Never in a pager-blanked harness process. Never throws.
 */
async function settleBelowHigh(card: Card): Promise<'done' | 'retry'> {
  if (disabled() || harnessProcess()) return 'done';
  try {
    if (card.shown || cards.get(card.emitKey) !== card) return 'done';
    const ageMs = Date.now() - card.emittedAt;
    const room = await participantSockets(card.sessionId);
    if (card.shown) return 'done'; // confirmed while the room was read
    if (room === null && ageMs < CARD_ROOM_UNREADABLE_AFTER_MS) return 'retry';
    const reason = cardUnconfirmedReason(room, false);
    log.warn(
      `crisis card (below high) for ${short(card.sessionId)} unconfirmed after ${Math.round(ageMs / 1000)} s ` +
        `(${reason}); recorded on the card, no staff alert below high`,
    );
    if (Date.now() < recordMissingUntil) return 'done';
    try {
      const { recordCardUnconfirmedBelowHigh } = await queries();
      const written = await bounded(
        recordCardUnconfirmedBelowHigh(card.emitKey, reason),
        CARD_DB_TIMEOUT_MS,
        'the verdict of an unconfirmed card below high',
      );
      if (written === null) logRecordMissing();
    } catch (err) {
      noteSafetyWriteLost('crisis_card_shown');
      console.error(
        `[CrisisCardDelivery] the verdict (${reason}) of the unconfirmed crisis card of ${short(card.sessionId)} is ` +
          'NOT RECORDED; the trace will say only that the card was not confirmed.',
        err,
      );
    }
    return 'done';
  } catch (err) {
    log.error({ err }, `the check of an unconfirmed card below high failed for ${short(card.sessionId)}`);
    return 'retry';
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
  sweepStarted('card_delivery_sweep', CARD_SWEEP_MS);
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
 * holds the socket; (2) HIGH cards past CARD_NOT_SHOWN_AFTER_MS whose verdict
 * is still open, whoever emitted them.
 *
 * (2) never runs in a pager-blanked harness process: it reads every overdue
 * card in the database, and that process can neither see the participants of
 * a real server nor alert its staff (see the file header).
 *
 * One pass at a time: a pass that outlasts the interval is not joined by a
 * second. Never throws. Exported for tests.
 */
export async function runCardSweep(): Promise<void> {
  if (disabled() || sweepRunning) return;
  sweepRunning = true;
  // Liveness (utils/sweepLiveness.ts): a pass whose reads threw or ran out of
  // time is a failed pass.
  const tick = beginSweepTick('card_delivery_sweep');
  try {
    await sweepOnce(tick.fail);
  } finally {
    sweepRunning = false;
    tick.end();
  }
}

async function sweepOnce(failed: () => void): Promise<void> {
  try {
    const sessionIds = [...localSockets.keys()];
    const gained = await loadFromRecord(sessionIds, true, failed);
    for (const sessionId of gained) {
      resend(sessionId, 'sweep');
      arm(sessionId);
    }
  } catch (err) {
    failed();
    log.error({ err }, 'crisis card sweep (re-send) failed');
  }
  if (harnessProcess()) return;
  if (Date.now() < recordMissingUntil) {
    // The record is known to be missing (migration not applied): this pass
    // settles nothing, and says so.
    failed();
    return;
  }
  try {
    const { getOverdueUnshownHighCards } = await queries();
    const overdue = await bounded(
      getOverdueUnshownHighCards(CARD_NOT_SHOWN_AFTER_MS, NOT_SHOWN_LOOKBACK_MS, NOT_SHOWN_ALERT_LEASE_MS / 1000),
      CARD_DB_TIMEOUT_MS,
      'the read of overdue crisis cards',
    );
    if (overdue === null) {
      failed();
      return logRecordMissing();
    }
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
    failed();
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
 * participant. READ-ONLY: a GET, which a browser may repeat, changes nothing
 * on the record (the re-sends the server itself makes are the ones counted).
 * Never throws: a failed read answers what this process holds.
 */
export async function pendingCardsForPoll(sessionId: string): Promise<PendingCardAnswer> {
  if (disabled()) return { cards: [], represent: false };
  // Not liveOnly: a session that ended a moment ago may still owe its card.
  await loadFromRecord([sessionId], false);
  await refreshShownFromRecord(sessionId);
  const card = topPending(sessionId);
  return {
    cards: card ? [{ event: card.eventName, payload: card.event }] : [],
    represent: crisisCardRedeliveryOn(),
  };
}

// ---- the confirmation -----------------------------------------------------------

export interface CardAckInput {
  sessionId: string;
  emitIds: unknown;
  /** A CardSurface, or CARD_CLOSED_UNSEEN. */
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

/**
 * Tell staff something about a card's display (CARD_STAFF_EVENT: its own
 * event and its own list on the dashboards, never the paging notice).
 * Resolves true once the event has been handed to the staff rooms; false
 * when there is no socket server, the send failed, or it did not finish in
 * ALERT_SEND_TIMEOUT_MS. Never throws.
 */
async function sendStaffNotice(notice: CardStaffNotice): Promise<boolean> {
  try {
    if (!global.io) return false;
    await bounded(
      broadcastAdminEventForSession(global.io, CARD_STAFF_EVENT, notice, notice.sessionId),
      ALERT_SEND_TIMEOUT_MS,
      'the staff notice about a crisis card',
    );
    return true;
  } catch (err) {
    log.error({ err }, `staff notice (crisis card ${notice.status}) for ${short(notice.sessionId)} was NOT sent`);
    return false;
  }
}

function notifyShownAfterAlert(sessionId: string): void {
  trackBackground(
    sendStaffNotice({
      sessionId,
      status: 'shown_after_alert',
      reason: null,
      message: CARD_SHOWN_AFTER_ALERT_MESSAGE,
      at: new Date().toISOString(),
    }),
  );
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
  // Only when staff really were alerted is there anything to take back.
  if (rows.some((row) => row.not_shown_alert_at !== null)) notifyShownAfterAlert(sessionId);
  return rows.length > 0 ? 'written' : 'none';
}

function retryAck(sessionId: string, keys: string[], source: string, index: number, lastError: unknown): void {
  if (index >= ACK_RECORD_RETRY_MS.length) {
    // LOUD, and specific: this is the one write that says a participant saw
    // the crisis numbers.
    noteSafetyWriteLost('crisis_card_shown');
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

/** The participant closed these cards while they were not on screen: keep
 *  the time, change nothing else. Not a confirmation. */
async function recordClosedUnseen(sessionId: string, keys: string[]): Promise<CardAckResult> {
  if (Date.now() < recordMissingUntil) return { accepted: true, recorded: false };
  try {
    const { noteCrisisCardsClosedUnseen } = await queries();
    const count = await bounded(
      noteCrisisCardsClosedUnseen(sessionId, keys),
      CARD_DB_TIMEOUT_MS,
      'the record of a card closed unseen',
    );
    if (count === null) logRecordMissing();
    return { accepted: true, recorded: (count ?? 0) > 0 };
  } catch (err) {
    log.warn({ err }, `could not record that ${short(sessionId)} closed the crisis card unseen`);
    return { accepted: true, recorded: false };
  }
}

/**
 * The participant's browser says these cards are on screen. The caller has
 * already established that it speaks for this session's participant (a
 * socket that joined the room as one, or isSessionOwner over HTTP); the ids
 * are checked against the session again in the SQL.
 *
 * In memory first (the re-send stops at once), then the record: one write. A
 * confirmation that matches no row is retried ONLY for a card this process
 * itself holds for this session (its row is written in the background and may
 * land after the confirmation). An id this process has never heard of gets
 * its one write and nothing more: a caller cannot make the server schedule
 * work by inventing ids. A write that cannot be made is logged loudly.
 *
 * `surface: 'closed_unseen'` is not a confirmation (the card was closed while
 * it was not on screen): the time is recorded and the card stays unconfirmed.
 * Never throws.
 */
export async function acknowledgeCards(input: CardAckInput): Promise<CardAckResult> {
  if (disabled()) return { accepted: false, recorded: false };
  try {
    const keys = Array.isArray(input.emitIds) ? [...new Set(input.emitIds.filter(isEmitId))].slice(0, 16) : [];
    if (keys.length === 0) return { accepted: false, recorded: false };
    if (input.surface === CARD_CLOSED_UNSEEN) return await recordClosedUnseen(input.sessionId, keys);
    if (!isCardSurface(input.surface)) return { accepted: false, recorded: false };
    const source = `${input.channel}:${input.surface}`;
    let heldHere = false;
    for (const key of keys) {
      const card = cards.get(key);
      if (card && card.sessionId === input.sessionId) {
        heldHere = true;
        markShownInMemory(card);
      }
    }
    arm(input.sessionId);
    if (Date.now() < recordMissingUntil) return { accepted: true, recorded: false };
    try {
      const outcome = await writeAck(input.sessionId, keys, source);
      if (outcome === 'written') return { accepted: true, recorded: true };
      if (outcome === 'missing') logRecordMissing();
      else if (heldHere) retryAck(input.sessionId, keys, source, 0, null);
    } catch (err) {
      if (heldHere) retryAck(input.sessionId, keys, source, 0, err);
      else log.warn({ err }, `crisis card confirmation for ${short(input.sessionId)} could not be written`);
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

/** With no card record to ask (migration 153 absent, or the claim failed):
 *  is this a demo or harness session, from the session row alone? Null: unknown. */
async function harnessOrDemoFromSessionRow(sessionId: string): Promise<boolean | null> {
  try {
    const { isHarnessOrDemoSession } = await queries();
    return await bounded(isHarnessOrDemoSession(sessionId), CARD_DB_TIMEOUT_MS, 'the read of the session row');
  } catch (err) {
    log.warn({ err }, `could not read whether ${short(sessionId)} is a demo or harness session`);
    return null;
  }
}

/**
 * A HIGH card has gone CARD_NOT_SHOWN_AFTER_MS without a confirmation. Decide
 * what that means and, with one instance at a time holding the verdict, say
 * so. Returns 'retry' when nothing could be settled yet and the caller should
 * look again; 'done' otherwise.
 *
 *   - Never in a pager-blanked harness process (see the file header).
 *   - Who is connected must be KNOWN first (the session room, read across
 *     instances). While it cannot be read no verdict is written, until the
 *     card is CARD_ROOM_UNREADABLE_AFTER_MS old: then 'room_unreadable'.
 *   - A participant browser is in the room and none of them can confirm (a
 *     page loaded before display confirmation): 'cannot_confirm'. That
 *     browser shows the card exactly as it always did, but nothing can say
 *     it did, so staff get the "cannot be confirmed" notice, once (harness
 *     wave 4; before, this verdict was written and nobody was told).
 *   - Otherwise 'not_acknowledged' (a browser that can confirm is connected)
 *     or 'participant_unreachable' (none is).
 *   - Each of those: a `card_not_shown` integrity event, once, and the staff
 *     alert (CARD_STAFF_EVENT). The row is marked
 *     alerted only when the alert was sent; if it was not, the verdict's
 *     lease runs out and the sweep (any instance) or this card's own clock
 *     takes it again.
 *   - A demo or red-team harness session gets no alert: the claim writes
 *     'harness_or_demo', and without the card record (database down,
 *     migration 153 not applied, the card's row never written) the session
 *     row is asked instead.
 *   - When the claim cannot be made at all, the alert is raised anyway, once
 *     per process: unknown is not safe.
 * Never throws.
 */
export async function settleNotShown(input: {
  sessionId: string;
  emitKey: string;
  cardReason: string;
  ageMs: number;
}): Promise<'done' | 'retry'> {
  if (disabled() || harnessProcess()) return 'done';
  const { sessionId, emitKey } = input;
  try {
    if (cards.get(emitKey)?.shown) return 'done';
    const room = await participantSockets(sessionId);
    if (cards.get(emitKey)?.shown) return 'done'; // confirmed while the room was read
    if (room === null && input.ageMs < CARD_ROOM_UNREADABLE_AFTER_MS) {
      log.warn(
        `crisis card for ${short(sessionId)} is unconfirmed after ${Math.round(input.ageMs / 1000)} s and who is ` +
          'connected cannot be read; no verdict yet, looking again',
      );
      return 'retry';
    }
    const reason = cardUnconfirmedReason(room, true);
    const raisedHere = notShownRaised.has(emitKey);
    let written: string = reason;
    let first = !raisedHere;
    // 'row': this process holds the verdict on the card's row. 'none': there
    // is no row to hold it on, or the record could not be asked.
    let held: 'row' | 'none' = 'none';
    if (Date.now() >= recordMissingUntil) {
      try {
        const { claimCardNotShown } = await queries();
        const claim = await bounded(
          claimCardNotShown(emitKey, reason, NOT_SHOWN_ALERT_LEASE_MS / 1000),
          CARD_DB_TIMEOUT_MS,
          'the "not shown" claim',
        );
        if (claim === null) logRecordMissing();
        else if (claim.outcome === 'settled') return 'done';
        else if (claim.outcome === 'claimed') {
          written = claim.reason;
          first = claim.first && !raisedHere;
          held = 'row';
        }
        // 'no_row': the card's own write failed. Nothing to hold; say it anyway.
      } catch (err) {
        log.error({ err }, `could not record the "not shown" verdict for ${short(sessionId)}; raising it anyway`);
      }
    }
    if (held === 'none') {
      if (raisedHere) return 'done'; // said once by this process; there is no row to keep in step
      // No card record answered: the session row alone says whether this is a
      // demo or harness session. Unknown is treated as a real participant,
      // except for the harness's own id prefix.
      const harness = await harnessOrDemoFromSessionRow(sessionId);
      if (harness === true || (harness === null && sessionId.startsWith('redteam_'))) written = 'harness_or_demo';
    }
    if (!isCardNotShownAlertReason(written)) {
      notShownRaised.add(emitKey);
      return 'done';
    }
    let sent = raisedHere; // already said by this process while the record was away
    if (!sent) {
      log.error(
        `[CARD NOT SHOWN] crisis card for ${short(sessionId)} unconfirmed after ` +
          `${Math.round(input.ageMs / 1000)} s (${written})`,
      );
      if (first && !notShownNoted.has(emitKey)) {
        notShownNoted.add(emitKey);
        if (notShownNoted.size > MAX_CARDS) notShownNoted.delete(notShownNoted.values().next().value as string);
        noteIntegrityEvent({
          sessionId,
          kind: 'card_not_shown',
          reason: written,
          detail: { after_ms: Math.round(input.ageMs), card_reason: input.cardReason },
        });
      }
      sent = await sendStaffNotice({
        sessionId,
        status: 'not_shown',
        reason: written,
        message: cardNotShownMessage(written, input.ageMs),
        at: new Date().toISOString(),
      });
    }
    if (!sent) return 'retry'; // the lease on the row runs out; nothing says "alerted"
    notShownRaised.add(emitKey);
    if (notShownRaised.size > MAX_CARDS) notShownRaised.delete(notShownRaised.values().next().value as string);
    if (held === 'row') {
      try {
        const { markCardNotShownAlertSent } = await queries();
        await bounded(markCardNotShownAlertSent(emitKey), CARD_DB_TIMEOUT_MS, 'the record of the staff alert');
      } catch (err) {
        noteSafetyWriteLost('crisis_card_shown');
        console.error(
          `[CrisisCardDelivery] the staff alert for the unconfirmed crisis card of ${short(sessionId)} WAS SENT but is ` +
            'NOT RECORDED as sent; the panel will say it is not recorded and it may be sent again.',
          err,
        );
      }
    }
    return 'done';
  } catch (err) {
    log.error({ err }, `the "not shown" check for ${short(sessionId)} failed`);
    return 'retry';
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
  not_shown_alert_at: unknown;
  closed_unseen_at: unknown;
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
      not_shown_alert_at: row.not_shown_alert_at ?? null,
      closed_unseen_at: row.closed_unseen_at ?? null,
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

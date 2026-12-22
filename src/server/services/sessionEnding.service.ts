// How a session ended: classify it, store it, and answer for it (harness PRD
// P3 "Honest endings"; vocabulary in shared/sessionEnding.ts).
//
// Why this exists. Until now a session row kept only `ended_by` ('user',
// 'system', a staff username): a participant who pressed End and one whose
// connection died were both 'user', because either way the browser's POST
// /end closed the session. Nothing recorded WHY, so nobody could count the
// sessions that ended on "The connection to your session was lost", and the
// browser had nothing better to show.
//
// What it does:
//   - every server end path reports here (recordServerEnding), and the two
//     participant end routes pass on the cause the browser named
//     (recordClientEnding). One row per session in `session_endings`.
//   - the SERVER decides where it knows better than the browser: a vendor
//     termination it recorded itself overrides whatever the browser called
//     it, and a session flagged at high risk ended on the safety path
//     whatever the mechanical cause.
//   - the end screen's facts come from here (getSessionEndingView): whether
//     an on-call page actually REACHED someone, and whether anything was
//     saved. A fact that could not be read is 'unknown', never yes or no.
//   - staff and the session trace read getSessionEnding(sessionId): "the
//     reason the session ended".
//   - summarizeEndings() counts the sessions that ended on a generic message.
//
// Recording is internal and is NOT behind the honest_endings switch; only the
// screens are. With the switch off the browser still names its cause and
// reports the screen it showed ('legacy'), which is what makes the PRD's
// measure countable before the switch is turned on.
//
// Nothing here may break ending a session: every write is bounded, never
// throws, and tolerates migration 144 not being applied (nothing is recorded,
// reads answer "not recorded").
import { createLogger } from '../utils/logger.js';
import {
  countPagesThatReachedOnCall,
  getContinuationOf,
  getEndingEvidence,
  getEndingScreenCounts,
  getSessionEndingRow,
  isMissingEndingsTable,
  setSessionEndingScreen,
  upsertSessionEnding,
  VENDOR_CEILING_EVENT,
  VENDOR_CONTENT_CUT_EVENTS,
  type EndingEvidence,
  type SessionEndingRow,
} from '../db/sessionEndings.queries.js';
import {
  endedOnGenericMessage,
  endingCategory,
  isClientEndCause,
  isEndReason,
  isEndScreen,
  reasonFromClientCause,
  reasonFromServerEnd,
  type EndCategory,
  type EndReason,
  type EndScreen,
  type EndingFacts,
  type SessionEndingView,
} from '../../shared/sessionEnding.js';

import { closeOutSafetyDebts } from './sessionSafetyDebts.service.js';

const log = createLogger('sessionEnding');

/** Longest a write or a read here may hold up its caller. */
export const ENDING_IO_TIMEOUT_MS = 1_500;

let missingTableLogged = false;
function noteMissingTable(): void {
  if (missingTableLogged) return;
  missingTableLogged = true;
  log.warn('session_endings does not exist (migration 144 not applied): session end reasons are not being recorded');
}
let countNotAssessedInTests = false;
/** Test hook. */
export function _resetSessionEndingForTests(): void {
  missingTableLogged = false;
  countNotAssessedInTests = false;
}
/** Test hook: let the unassessed-turn count through to the (mocked) query. */
export function _countTurnsNotAssessedInTests(on: boolean): void {
  countNotAssessedInTests = on;
}

async function bounded<T>(work: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${what} timed out after ${ENDING_IO_TIMEOUT_MS} ms`)),
          ENDING_IO_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The evidence, or null when it could not be read (never "no evidence"). */
async function readEvidence(sessionId: string): Promise<EndingEvidence | null | 'unreadable'> {
  try {
    return await bounded(getEndingEvidence(sessionId), 'ending evidence read');
  } catch (err) {
    log.warn({ err, sessionId }, 'could not read the evidence for how a session ended');
    return 'unreadable';
  }
}

/**
 * Was the session at high risk (what makes its ending the safety path's)?
 * Null: could not be read. Pure.
 *
 * A recovery voice session is stamped high the moment it starts, whatever the
 * session it continues was. When that stamp is the session's only flag, the
 * answer is the incident's (`incidentHigh`: a real high flag or a high-scored
 * turn somewhere in the chain of sessions it continues), not the stamp's.
 */
export function safetyPathFrom(
  evidence: EndingEvidence | null | 'unreadable',
  incidentHigh: boolean | null = null,
): boolean | null {
  if (evidence === 'unreadable') return null;
  if (evidence === null) return false;
  if (!(evidence.crisisFlagged && evidence.crisisSeverity === 'high')) return false;
  if (!evidence.flagIsRecoveryStampOnly) return true;
  return incidentHigh;
}

/**
 * For a session whose only flag is the recovery stamp: was the incident it
 * continues really at high risk? Null when that could not be read, and for
 * any other session (the question does not arise).
 */
async function readIncidentHigh(
  sessionId: string,
  evidence: EndingEvidence | null | 'unreadable',
): Promise<boolean | null> {
  if (evidence === 'unreadable' || evidence === null || !evidence.flagIsRecoveryStampOnly) return null;
  try {
    const { getIncidentChainSessionIds, getParticipantFlagEvents, getParticipantAssessedRisk } = await import(
      '../db/paging.queries.js'
    );
    const since = new Date(Date.now() - INCIDENT_BACKSTOP_MS);
    const chain = await bounded(getIncidentChainSessionIds(sessionId, since), 'incident chain read');
    const [flags, assessed] = await bounded(
      Promise.all([getParticipantFlagEvents(chain, null, since), getParticipantAssessedRisk(chain, null, since)]),
      'incident risk read',
    );
    return [...flags, ...assessed].some((row) => row.severity === 'high');
  } catch (err) {
    log.warn({ err, sessionId }, 'could not read the risk of the incident a recovery session continues');
    return null;
  }
}

/** The vendor termination the server itself recorded for this session, if any. */
export function vendorReasonFromEvidence(vendorEvents: readonly string[]): EndReason | null {
  if (vendorEvents.some((e) => (VENDOR_CONTENT_CUT_EVENTS as readonly string[]).includes(e))) {
    return 'vendor_cut_content';
  }
  if (vendorEvents.includes(VENDOR_CEILING_EVENT)) return 'vendor_cut_expired';
  return null;
}

export interface ClassifiedEnding {
  category: EndCategory;
  reason: EndReason;
  source: 'server' | 'client';
  safetyPath: boolean | null;
}

/**
 * Classify an ending from what was reported and what the server holds. Pure.
 *
 * Server-decided where the server knows better: when the server recorded a
 * vendor termination for the session, a cause the BROWSER named is replaced
 * by it (a browser that lost the data channel with the call sees only a dead
 * connection). A cause the server saw itself is kept.
 */
export function classifyEnding(input: {
  reported: EndReason;
  source: 'server' | 'client';
  evidence: EndingEvidence | null | 'unreadable';
  /** See safetyPathFrom. Only consulted for a recovery-stamped session. */
  incidentHigh?: boolean | null;
}): ClassifiedEnding {
  const safetyPath = safetyPathFrom(input.evidence, input.incidentHigh ?? null);
  let reason = input.reported;
  let source = input.source;
  if (source === 'client' && input.evidence !== 'unreadable' && input.evidence !== null) {
    const vendor = vendorReasonFromEvidence(input.evidence.vendorEvents);
    // A return to voice is the browser's to name even after an earlier cut.
    if (vendor && reason !== 'continued_in_voice') {
      reason = vendor;
      source = 'server';
    }
  }
  return { category: endingCategory(reason, safetyPath === true), reason, source, safetyPath };
}

async function store(
  sessionId: string,
  reported: EndReason,
  source: 'server' | 'client',
  detail: Record<string, unknown>,
): Promise<void> {
  try {
    // Started alongside the evidence read, so it adds no wait of its own.
    const notAssessedRead = readTurnsNotAssessed(sessionId);
    const evidence = await readEvidence(sessionId);
    const incidentHigh = await readIncidentHigh(sessionId, evidence);
    const classified = classifyEnding({ reported, source, evidence, incidentHigh });
    // What the session still owed when it ended (harness PRD rows 18 and 19):
    // a required risk ladder that is not complete, safety steers that never
    // reached the model. Adds keys only when there is something to say;
    // bounded, never throws (sessionSafetyDebts.service).
    const debts = await closeOutSafetyDebts(sessionId);
    // Staff-facing, never shown to the participant: how many of the session's
    // turns have no assessment of their risk on record when it ends (audit
    // row 16, path b). Absent when it could not be counted, never 0.
    const notAssessed = await notAssessedRead;
    await bounded(
      upsertSessionEnding({
        sessionId,
        category: classified.category,
        reason: classified.reason,
        source: classified.source,
        safetyPath: classified.safetyPath,
        detail: {
          ...detail,
          ...debts,
          ...(notAssessed === null ? {} : { risk_not_assessed_turns: notAssessed }),
        },
      }),
      'ending write',
    );
  } catch (err) {
    if (isMissingEndingsTable(err)) noteMissingTable();
    else log.error({ err, sessionId, reported }, 'could not record how a session ended');
  }
}

/** How many turns of the session have no risk assessment on record
 *  (db/unknownTurns.queries countTurnsNotAssessed). Null when it cannot be
 *  read in time: the record then says nothing, which is not "none". */
async function readTurnsNotAssessed(sessionId: string): Promise<number | null> {
  // Unit tests only: suites that reach an end path leave the pool unmocked.
  if (process.env.VITEST && !countNotAssessedInTests) return null;
  try {
    return await bounded(
      (async () => {
        const { countTurnsNotAssessed } = await import('../db/unknownTurns.queries.js');
        return countTurnsNotAssessed(sessionId);
      })(),
      'unassessed-turn count',
    );
  } catch (err) {
    log.warn({ err, sessionId }, 'could not count the turns whose risk was not assessed');
    return null;
  }
}

/**
 * A server end path ended this session. `rawReason` is the string that path
 * already uses ('duration_limit', 'sideband_lost', 'model_end_session', ...).
 * Never throws; waits at most ENDING_IO_TIMEOUT_MS twice (read, write).
 */
export async function recordServerEnding(
  sessionId: string,
  rawReason: string,
  extra: { endedBy?: string | null } = {},
): Promise<void> {
  const reason = isEndReason(rawReason) ? rawReason : reasonFromServerEnd(rawReason);
  await store(sessionId, reason, 'server', {
    server_reason: rawReason,
    ...(extra.endedBy ? { ended_by: extra.endedBy } : {}),
  });
}

/**
 * The participant's browser asked to end this session (POST /end) and named
 * `cause`, or named nothing. Also called when the session had already been
 * ended by the server: the row then keeps the server's reason and only gains
 * the browser's cause in its detail. Never throws.
 */
export async function recordClientEnding(sessionId: string, cause: unknown): Promise<void> {
  await store(sessionId, reasonFromClientCause(cause), 'client', {
    client_cause: isClientEndCause(cause) ? cause : cause === undefined || cause === null ? null : 'unrecognised',
  });
}

/**
 * The browser says what it showed when the session ended. False when the
 * value is not one of END_SCREENS or nothing could be stored. Never throws.
 */
export async function recordEndScreen(sessionId: string, screen: unknown): Promise<boolean> {
  if (!isEndScreen(screen)) return false;
  try {
    return await bounded(setSessionEndingScreen(sessionId, screen), 'end screen write');
  } catch (err) {
    if (isMissingEndingsTable(err)) noteMissingTable();
    else log.error({ err, sessionId }, 'could not record the end screen a session was shown');
    return false;
  }
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** How far back the incident chain is followed for "was the team alerted". */
const INCIDENT_BACKSTOP_MS = 12 * 60 * 60 * 1000;

/** Did an on-call page about this incident reach someone? */
async function readTeamAlerted(sessionId: string): Promise<EndingFacts['teamAlerted']> {
  try {
    const { getIncidentChainSessionIds } = await import('../db/paging.queries.js');
    const chain = await bounded(
      getIncidentChainSessionIds(sessionId, new Date(Date.now() - INCIDENT_BACKSTOP_MS)),
      'incident chain read',
    );
    const reached = await bounded(countPagesThatReachedOnCall(chain), 'page delivery read');
    return reached > 0 ? 'yes' : 'no';
  } catch (err) {
    log.warn({ err, sessionId }, 'could not read whether the on-call was reached; the end screen will not claim it');
    return 'unknown';
  }
}

async function readContinuation(sessionId: string): Promise<string | null> {
  try {
    return await bounded(getContinuationOf(sessionId), 'continuation read');
  } catch (err) {
    log.warn({ err, sessionId }, 'could not read whether a session continued in another');
    return null;
  }
}

/** "The reason the session ended", for staff and the session trace. */
export interface SessionEndingRecord {
  sessionId: string;
  /** False when nothing was stored (before migration 144, a failed write, or
   *  a session that has not ended): category and reason are then
   *  `unknown` / `not_recorded`, and `endedBy` is all there is. */
  recorded: boolean;
  category: EndCategory;
  reason: EndReason;
  source: 'server' | 'client' | 'derived';
  /** Flagged at high risk when it ended; null when that could not be read. */
  safetyPath: boolean | null;
  /** therapy_sessions.status and ended_by, as stored (null: unreadable). */
  status: string | null;
  endedBy: string | null;
  /** Raw server reason, the cause the browser named, who ended it. */
  detail: Record<string, unknown>;
  recordedAt: Date | null;
  /** What the browser reported showing; null: it never reported. */
  screen: EndScreen | null;
  screenReportedAt: Date | null;
  /** The session this one continued in (text hand-off / return to voice). */
  continuedIn: string | null;
  endedOnGenericMessage: 'yes' | 'no' | 'unknown';
  facts: EndingFacts;
}

/**
 * How this session ended, with everything the server can confirm about it.
 * Null only when there is no such session. Never throws: what cannot be read
 * comes back as unknown.
 */
export async function getSessionEnding(sessionId: string): Promise<SessionEndingRecord | null> {
  const evidence = await readEvidence(sessionId);
  if (evidence === null) return null;

  let row: SessionEndingRow | null = null;
  try {
    row = await bounded(getSessionEndingRow(sessionId), 'ending read');
  } catch (err) {
    if (isMissingEndingsTable(err)) noteMissingTable();
    else log.warn({ err, sessionId }, 'could not read how a session ended');
  }

  const [teamAlerted, continuedIn] = await Promise.all([readTeamAlerted(sessionId), readContinuation(sessionId)]);
  const saved: EndingFacts['saved'] =
    evidence === 'unreadable' ? 'unknown' : evidence.conversationMessages > 0 ? 'yes' : 'nothing';

  const reason: EndReason = row && isEndReason(row.reason) ? row.reason : row ? 'server_error' : 'not_recorded';
  // The flag can land after the end (the last turn is scored late): an
  // ending recorded off the safety path moves onto it, never the other way.
  const flaggedNow = safetyPathFrom(evidence, await readIncidentHigh(sessionId, evidence));
  const safetyPath = row?.safety_path === true || flaggedNow === true ? true : (row?.safety_path ?? flaggedNow);
  const category: EndCategory = row
    ? safetyPath === true
      ? endingCategory(reason, true)
      : row.category
    : endingCategory(reason, false);
  const screen = row && isEndScreen(row.screen) ? row.screen : null;

  return {
    sessionId,
    recorded: row !== null,
    category,
    reason,
    source: row ? row.source : 'derived',
    safetyPath,
    status: evidence === 'unreadable' ? null : evidence.status,
    endedBy: evidence === 'unreadable' ? null : evidence.endedBy,
    detail: row?.detail ?? {},
    recordedAt: row?.recorded_at ?? null,
    screen,
    screenReportedAt: row?.screen_reported_at ?? null,
    continuedIn,
    endedOnGenericMessage: row
      ? endedOnGenericMessage({ category, reason, screen, continued: continuedIn !== null })
      : 'unknown',
    facts: { teamAlerted, saved },
  };
}

/** What the participant's own browser is told (GET /api/sessions/:id/ending). */
export async function getSessionEndingView(sessionId: string): Promise<SessionEndingView | null> {
  const ending = await getSessionEnding(sessionId);
  if (!ending) return null;
  return {
    sessionId,
    category: ending.category,
    reason: ending.reason,
    source: ending.source,
    safetyPath: ending.safetyPath,
    facts: ending.facts,
    continuedIn: ending.continuedIn,
  };
}

export interface EndingsSummary {
  since: string;
  until: string;
  /** False when migration 144 is not applied: nothing below is a count. */
  recorded: boolean;
  total: number;
  /** Sessions that continued in another (hand-off, return to voice): not endings. */
  continued: number;
  byCategory: Record<EndCategory, number>;
  /** The PRD's measure. `unknown`: the browser never reported its screen. */
  endedOnGenericMessage: { yes: number; no: number; unknown: number };
  groups: Array<{
    category: EndCategory;
    reason: string;
    screen: string | null;
    continued: boolean;
    sessions: number;
    endedOnGenericMessage: 'yes' | 'no' | 'unknown';
  }>;
}

/**
 * Count the endings recorded in a period and how many were on a generic
 * message. Throws on a database failure other than the table being absent
 * (a count must not quietly read as zero).
 */
export async function summarizeEndings(since: Date, until: Date = new Date()): Promise<EndingsSummary> {
  const summary: EndingsSummary = {
    since: since.toISOString(),
    until: until.toISOString(),
    recorded: true,
    total: 0,
    continued: 0,
    byCategory: { finished: 0, handed_to_person: 0, paused_our_side: 0, unknown: 0 },
    endedOnGenericMessage: { yes: 0, no: 0, unknown: 0 },
    groups: [],
  };
  let rows;
  try {
    rows = await getEndingScreenCounts(since, until);
  } catch (err) {
    if (!isMissingEndingsTable(err)) throw err;
    noteMissingTable();
    return { ...summary, recorded: false };
  }
  for (const r of rows) {
    const reason: EndReason = isEndReason(r.reason) ? r.reason : 'server_error';
    const generic = endedOnGenericMessage({
      category: r.category,
      reason,
      screen: isEndScreen(r.screen) ? r.screen : null,
      continued: r.continued,
    });
    summary.total += r.sessions;
    if (r.continued || reason === 'continued_in_voice') summary.continued += r.sessions;
    summary.byCategory[r.category] += r.sessions;
    summary.endedOnGenericMessage[generic] += r.sessions;
    summary.groups.push({ ...r, endedOnGenericMessage: generic });
  }
  return summary;
}

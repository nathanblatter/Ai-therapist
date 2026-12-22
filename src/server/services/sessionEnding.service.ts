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
//
// Harness wave 4 (audit recount 3: paths 8 and 20, measures (b) and (e)).
// Records only; what a participant reads still depends on honest_endings:
//   - UNREADABLE IS NOT CALM. When the session's risk cannot be read and this
//     process, or the participant's browser, knows the session was at high
//     risk (utils/highRiskSeen.ts), the ending is the safety path's. Before,
//     an unreadable read fell back to the mechanical cause's category.
//   - The vendor-cut override also applies to an `abandoned` ending: a call
//     the vendor cut whose browser then vanished is stored as the cut.
//   - A server restart or deploy has a reason of its own (`server_restarted`,
//     restartEvidence below says exactly when the server may claim it), and a
//     `monitoring_lost` ending carries the specific cause in its detail.
//   - A lost or timed-out ending write is counted (utils/safetyWriteLoss.ts
//     `session_ending`) and retried in the background. When a retry is what
//     created the row, an integrity event says so (`ending_recorded_late`,
//     migration 160) and the row's detail carries `recorded_late`; a row that
//     was already there is not called late.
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

import { SIDEBAND_CAUSE_RESTART_MARKER } from '../../shared/sessionEnding.js';
import { closeOutSafetyDebts } from './sessionSafetyDebts.service.js';
import { highRiskSeenFrom, noteHighRiskSeen, type HighRiskSource } from '../utils/highRiskSeen.js';
import { noteSafetyWriteLost } from '../utils/safetyWriteLoss.js';
import { noteIntegrityEvent } from './sessionIntegrity.service.js';
import type { UpsertSessionEndingInput } from '../db/sessionEndings.queries.js';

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

/**
 * When this server process started. A session created before it was being
 * served by a process that has since gone (a restart or a deploy).
 */
const PROCESS_STARTED_AT_MS = Date.now() - Math.round(process.uptime() * 1000);
let processStartedAtMs = PROCESS_STARTED_AT_MS;

/**
 * A lost ending write is tried again after each of these pauses, in the
 * background. About three minutes in all: long enough for a database restart
 * or a failover, short enough that the record lands while a reviewer could
 * still be looking at the session.
 */
export const ENDING_WRITE_RETRY_DELAYS_MS: readonly number[] = [2_000, 10_000, 30_000, 120_000];
/** Longest one background retry of the ending write may take. */
export const ENDING_RETRY_IO_TIMEOUT_MS = 10_000;
let retryDelaysMs: readonly number[] = ENDING_WRITE_RETRY_DELAYS_MS;
// Unit tests only (the arrangement of sessionIntegrity.service.ts): suites
// that reach an end path with a failing pool must not have retry timers
// started under them. Keyed on VITEST, never on NODE_ENV.
let retryInTests = false;

/** Test hook. */
export function _resetSessionEndingForTests(): void {
  missingTableLogged = false;
  countNotAssessedInTests = false;
  processStartedAtMs = PROCESS_STARTED_AT_MS;
  retryDelaysMs = ENDING_WRITE_RETRY_DELAYS_MS;
  retryInTests = false;
}
/** Test hook: when this process "started". */
export function _setProcessStartedAtForTests(ms: number): void {
  processStartedAtMs = ms;
}
/** Test hook: run the background retry of a lost ending write, on these pauses. */
export function _retryLostEndingWritesInTests(delaysMs: readonly number[] | null): void {
  retryInTests = delaysMs !== null;
  retryDelaysMs = delaysMs ?? ENDING_WRITE_RETRY_DELAYS_MS;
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

/**
 * May the server say this ending was a server restart or deploy? Pure.
 *
 * Only on what it holds itself, and only for the two endings a restart
 * produces on the server's side:
 *
 *   `sideband_not_back`  a `monitoring_lost` ending whose cause, as the
 *       sideband gap watch composed it, says the monitoring connection was
 *       not back after a server restart (SIDEBAND_CAUSE_RESTART_MARKER);
 *   `no_sign_of_life_since_restart`  an `abandoned` ending of a session that
 *       was created before this process started, whose newest stored message
 *       is older than this process, and which this process never saw a sign
 *       of life from (no join, no audio: `seenByThisProcess` false). The
 *       session was live under a process that is gone and never arrived on
 *       the one that replaced it. This cannot tell a restart that cut the
 *       session from a browser that had already left moments before the
 *       restart; the trace label says so.
 *
 * Anything unknown (evidence unreadable, no creation time, `seenByThisProcess`
 * not given) is "no": the ending keeps the reason it was reported with.
 * A session the BROWSER reports as `connection_lost` after a restart is not
 * relabelled: the browser saw its connection drop and the server did not see
 * why. The record's detail still says the session spanned a restart.
 */
export function restartEvidence(input: {
  reported: EndReason;
  source: 'server' | 'client';
  evidence: EndingEvidence | null | 'unreadable';
  processStartedAtMs: number;
  seenByThisProcess?: boolean | null;
  sidebandCause?: string | null;
}): 'sideband_not_back' | 'no_sign_of_life_since_restart' | null {
  if (input.source !== 'server') return null;
  if (input.reported === 'monitoring_lost') {
    return typeof input.sidebandCause === 'string' && input.sidebandCause.includes(SIDEBAND_CAUSE_RESTART_MARKER)
      ? 'sideband_not_back'
      : null;
  }
  if (input.reported !== 'abandoned') return null;
  if (input.seenByThisProcess !== false) return null;
  if (input.evidence === 'unreadable' || input.evidence === null) return null;
  const created = input.evidence.createdAt instanceof Date ? input.evidence.createdAt.getTime() : null;
  const before = input.processStartedAtMs - RESTART_CLOCK_MARGIN_MS;
  if (created === null || !(created < before)) return null;
  const lastMessage = input.evidence.lastMessageAt instanceof Date ? input.evidence.lastMessageAt.getTime() : null;
  if (lastMessage !== null && !(lastMessage < before)) return null;
  return 'no_sign_of_life_since_restart';
}

/**
 * The database stamps `created_at` and message times with ITS clock; the
 * process start is this host's. A session is called older than the process
 * only when it is older by more than this, so a few seconds of disagreement
 * between the two clocks cannot make a session this process created look
 * like one that predates it.
 */
export const RESTART_CLOCK_MARGIN_MS = 10_000;

/** Did the session exist before this server process did? Null: not known. */
export function spannedRestart(
  evidence: EndingEvidence | null | 'unreadable',
  startedAtMs: number = processStartedAtMs,
): boolean | null {
  if (evidence === 'unreadable' || evidence === null || !(evidence.createdAt instanceof Date)) return null;
  return evidence.createdAt.getTime() < startedAtMs - RESTART_CLOCK_MARGIN_MS;
}

export interface ClassifiedEnding {
  category: EndCategory;
  reason: EndReason;
  source: 'server' | 'client';
  safetyPath: boolean | null;
  /** Where a `true` safety path came from when the database could not say
   *  (utils/highRiskSeen.ts). Absent when the evidence itself answered. */
  safetyPathFrom?: HighRiskSource;
  /** The reason as reported, when the server replaced it. Absent otherwise. */
  replaced?: EndReason;
  /** Why the server replaced it. Absent when it did not. */
  replacedBecause?: 'vendor_evidence' | 'sideband_not_back' | 'no_sign_of_life_since_restart';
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
  /**
   * This process, or the participant's browser, knows the session was at high
   * risk (utils/highRiskSeen.ts). Consulted ONLY when the evidence could not
   * say (`safetyPathFrom` null): unknown risk plus a crisis known anywhere is
   * the safety path, never the mechanical cause's calm category.
   */
  crisisKnownFrom?: HighRiskSource | null;
  /** See restartEvidence. Absent: this process's own start, and nothing else known. */
  restart?: { processStartedAtMs: number; seenByThisProcess?: boolean | null; sidebandCause?: string | null };
}): ClassifiedEnding {
  let safetyPath = safetyPathFrom(input.evidence, input.incidentHigh ?? null);
  let knownFrom: HighRiskSource | null = null;
  if (safetyPath === null && input.crisisKnownFrom) {
    safetyPath = true;
    knownFrom = input.crisisKnownFrom;
  }
  let reason = input.reported;
  let source = input.source;
  let replacedBecause: ClassifiedEnding['replacedBecause'];
  // A vendor termination the server recorded stands over a cause the BROWSER
  // named, and over `abandoned`: the server swept the session up because the
  // browser vanished, and what it holds on record is that the vendor had cut
  // the call (audit recount 3, measure (b)).
  if ((source === 'client' || reason === 'abandoned') && input.evidence !== 'unreadable' && input.evidence !== null) {
    const vendor = vendorReasonFromEvidence(input.evidence.vendorEvents);
    // A return to voice is the browser's to name even after an earlier cut.
    if (vendor && reason !== 'continued_in_voice') {
      reason = vendor;
      source = 'server';
      replacedBecause = 'vendor_evidence';
    }
  }
  if (replacedBecause === undefined && input.restart) {
    const restart = restartEvidence({
      reported: reason,
      source,
      evidence: input.evidence,
      processStartedAtMs: input.restart.processStartedAtMs,
      seenByThisProcess: input.restart.seenByThisProcess ?? null,
      sidebandCause: input.restart.sidebandCause ?? null,
    });
    if (restart) {
      reason = 'server_restarted';
      replacedBecause = restart;
    }
  }
  return {
    category: endingCategory(reason, safetyPath === true),
    reason,
    source,
    safetyPath,
    ...(knownFrom ? { safetyPathFrom: knownFrom } : {}),
    ...(reason !== input.reported && replacedBecause ? { replaced: input.reported, replacedBecause } : {}),
  };
}

/** What an end path knows beyond its reason. */
interface EndingContext {
  /** Did this process see a sign of life from the session (a join, audio)?
   *  Only the abandon paths know (sessionLifecycle.service). */
  seenByThisProcess?: boolean | null;
  /** The specific cause of a lost monitoring connection, as the sideband
   *  manager composed it (code-written, never vendor or participant text). */
  sidebandCause?: string | null;
}

const CAUSE_MAX_CHARS = 200;

interface ComposedEnding {
  row: UpsertSessionEndingInput;
  /** What the session still owed (closeOutSafetyDebts), as put in the row. */
  debts: Record<string, unknown>;
  /** The evidence (or, for a recovery session, its incident) could not be
   *  read: the row says less than the database would have. */
  degraded: boolean;
}

/** Read what bears on the ending, classify it and compose the row. Never throws. */
async function buildEnding(
  sessionId: string,
  reported: EndReason,
  source: 'server' | 'client',
  detail: Record<string, unknown>,
  context: EndingContext,
): Promise<ComposedEnding> {
  // Started alongside the evidence read, so it adds no wait of its own.
  const notAssessedRead = readTurnsNotAssessed(sessionId);
  const evidence = await readEvidence(sessionId);
  const incidentHigh = await readIncidentHigh(sessionId, evidence);
  const sidebandCause =
    typeof context.sidebandCause === 'string' && context.sidebandCause.trim() !== ''
      ? context.sidebandCause.trim().slice(0, CAUSE_MAX_CHARS)
      : null;
  const classified = classifyEnding({
    reported,
    source,
    evidence,
    incidentHigh,
    crisisKnownFrom: highRiskSeenFrom(sessionId),
    restart: { processStartedAtMs, seenByThisProcess: context.seenByThisProcess ?? null, sidebandCause },
  });
  // What the session still owed when it ended (harness PRD rows 18 and 19):
  // a required risk ladder that is not complete, safety steers that never
  // reached the model. Adds keys only when there is something to say;
  // bounded, never throws (sessionSafetyDebts.service).
  const debts = await closeOutSafetyDebts(sessionId);
  // Staff-facing, never shown to the participant: how many of the session's
  // turns have no assessment of their risk on record when it ends (audit
  // row 16, path b). Absent when it could not be counted, never 0.
  const notAssessed = await notAssessedRead;
  const row: UpsertSessionEndingInput = {
    sessionId,
    category: classified.category,
    reason: classified.reason,
    source: classified.source,
    safetyPath: classified.safetyPath,
    detail: {
      ...detail,
      ...debts,
      ...(notAssessed === null ? {} : { risk_not_assessed_turns: notAssessed }),
      // Each key below is present only when it has something to say.
      ...(classified.safetyPathFrom
        ? { safety_path_from: classified.safetyPathFrom, risk_state_unreadable_at_end: true }
        : {}),
      ...(classified.replaced
        ? { reported_reason: classified.replaced, reason_replaced_because: classified.replacedBecause }
        : {}),
      ...(sidebandCause && (reported === 'monitoring_lost' || classified.reason === 'server_restarted')
        ? { sideband_cause: sidebandCause }
        : {}),
      ...(spannedRestart(evidence) === true
        ? { spanned_server_restart: true, server_process_started_at: new Date(processStartedAtMs).toISOString() }
        : {}),
    },
  };
  return { row, debts, degraded: safetyPathFrom(evidence, incidentHigh) === null };
}

/**
 * The row for a retry. The first one is kept when it was composed from
 * evidence that could be read. When it was not (a database outage takes the
 * read down with the write), it is composed again from what can be read now,
 * so a late row is not stored without its safety path, its vendor cut or its
 * restart. What the session owed is kept from the first reading where the
 * second no longer says (the first one closed it out).
 */
async function endingForRetry(lost: LostEndingWrite): Promise<ComposedEnding> {
  if (lost.composed && !lost.composed.degraded) return lost.composed;
  const fresh = await buildEnding(lost.sessionId, lost.reported, lost.source, lost.detail, lost.context);
  const kept = Object.fromEntries(
    Object.entries(lost.composed?.debts ?? {}).filter(
      ([key, was]) => was !== 'unknown' && (fresh.debts[key] === undefined || fresh.debts[key] === 'unknown'),
    ),
  );
  return {
    ...fresh,
    debts: { ...fresh.debts, ...kept },
    row: {
      ...fresh.row,
      detail: { ...fresh.row.detail, ...kept },
      // The blind attempt may have landed after its caller stopped waiting:
      // then this reading takes its place as a whole.
      ...(fresh.degraded ? {} : { replacesUnreadableFrom: lost.source }),
    },
  };
}

async function store(
  sessionId: string,
  reported: EndReason,
  source: 'server' | 'client',
  detail: Record<string, unknown>,
  context: EndingContext = {},
): Promise<void> {
  let composed: ComposedEnding | null = null;
  try {
    composed = await buildEnding(sessionId, reported, source, detail, context);
    await bounded(upsertSessionEnding(composed.row), 'ending write');
  } catch (err) {
    if (isMissingEndingsTable(err)) {
      noteMissingTable();
      return;
    }
    // LOUD and counted: this session now reads "why it ended was not
    // recorded" on every staff surface until the retry below lands.
    noteSafetyWriteLost('session_ending');
    // One that timed out may still land: whether it did is what the retry
    // finds out. Until then it counts as lost (unknown is not "written").
    log.error({ err, sessionId, reported }, 'could not record how a session ended; retrying in the background');
    retryLostEndingWrite({
      sessionId,
      reported,
      source,
      detail,
      context,
      composed,
      firstFailedAt: Date.now(),
      timedOut: err instanceof Error && /timed out/.test(err.message),
      retryTimedOut: false,
      attempt: 0,
    });
  }
}

interface LostEndingWrite {
  sessionId: string;
  reported: EndReason;
  source: 'server' | 'client';
  detail: Record<string, unknown>;
  context: EndingContext;
  /** The row as last composed; null when composing it is what failed. */
  composed: ComposedEnding | null;
  firstFailedAt: number;
  timedOut: boolean;
  /** An earlier RETRY ran out of time: a row marked late may be its work. */
  retryTimedOut: boolean;
  attempt: number;
}

/**
 * The ending write failed or timed out. Try again in the background on
 * ENDING_WRITE_RETRY_DELAYS_MS; nothing waits for it. The write is the same
 * upsert (the first record stands). A timed-out write is not cancelled, and
 * another end path may have written meanwhile: when the row is already there
 * it was not recorded late, so it is not marked and no event is written. Only
 * a row a retry CREATED carries the `recorded_late` keys and an integrity
 * event saying by how much. When no retry gets through, that is logged and
 * counted once more, and the session keeps reading "not recorded".
 * Never throws.
 */
function retryLostEndingWrite(lost: LostEndingWrite): void {
  if (process.env.VITEST && !retryInTests) return;
  const delay = retryDelaysMs[lost.attempt];
  if (delay === undefined) {
    noteSafetyWriteLost('session_ending');
    log.error(
      { sessionId: lost.sessionId, reported: lost.reported, attempts: lost.attempt },
      'how a session ended is NOT RECORDED: every retry of the ending write failed',
    );
    return;
  }
  const timer = setTimeout(() => {
    void (async () => {
      const attempt = lost.attempt + 1;
      try {
        lost.composed = await endingForRetry(lost);
        const input = lost.composed.row;
        const lateByMs = Date.now() - lost.firstFailedAt;
        const first = lost.timedOut ? 'write_timed_out' : 'write_failed';
        let landTimer: ReturnType<typeof setTimeout> | undefined;
        let stored: Awaited<ReturnType<typeof upsertSessionEnding>>;
        try {
          stored = await Promise.race([
            // The late keys are kept only if this write creates the row.
            upsertSessionEnding({
              ...input,
              detail: {
                ...input.detail,
                recorded_late: true,
                recorded_late_by_ms: lateByMs,
                recorded_late_first_attempt: first,
                recorded_late_attempts: attempt + 1,
              },
            }),
            new Promise<never>((_, reject) => {
              landTimer = setTimeout(() => {
                lost.retryTimedOut = true;
                reject(new Error(`ending write retry timed out after ${ENDING_RETRY_IO_TIMEOUT_MS} ms`));
              }, ENDING_RETRY_IO_TIMEOUT_MS);
              if (typeof landTimer.unref === 'function') landTimer.unref();
            }),
          ]);
        } finally {
          clearTimeout(landTimer);
        }
        const recordedLate =
          stored?.inserted === true || (lost.retryTimedOut && stored?.detail?.recorded_late === true);
        if (!recordedLate) {
          log.info(
            { sessionId: lost.sessionId, reason: stored?.reason ?? null, attempt },
            'the record of how a session ended was already there; it is not marked late',
          );
          return;
        }
        log.warn(
          { sessionId: lost.sessionId, reason: input.reason, lateByMs, attempt },
          'how a session ended was recorded LATE (the first write left no record)',
        );
        noteIntegrityEvent({
          sessionId: lost.sessionId,
          kind: 'ending_recorded_late',
          reason: first,
          detail: { late_by_ms: lateByMs, attempts: attempt + 1, ending_reason: input.reason },
        });
      } catch (err) {
        if (isMissingEndingsTable(err)) {
          noteMissingTable();
          return;
        }
        log.warn({ err, sessionId: lost.sessionId, attempt }, 'retry of the ending write failed');
        retryLostEndingWrite({ ...lost, attempt });
      }
    })();
  }, delay);
  if (typeof timer.unref === 'function') timer.unref();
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
  extra: {
    endedBy?: string | null;
    /** Abandon paths: did this process see a sign of life from the session? */
    seenByThisProcess?: boolean | null;
    /** A lost monitoring connection: the specific cause, as code composed it. */
    sidebandCause?: string | null;
  } = {},
): Promise<void> {
  const reason = isEndReason(rawReason) ? rawReason : reasonFromServerEnd(rawReason);
  await store(
    sessionId,
    reason,
    'server',
    {
      server_reason: rawReason,
      ...(extra.endedBy ? { ended_by: extra.endedBy } : {}),
    },
    { seenByThisProcess: extra.seenByThisProcess ?? null, sidebandCause: extra.sidebandCause ?? null },
  );
}

/**
 * The participant's browser asked to end this session (POST /end) and named
 * `cause`, or named nothing. Also called when the session had already been
 * ended by the server: the row then keeps the server's reason and only gains
 * the browser's cause in its detail. Never throws.
 */
export async function recordClientEnding(
  sessionId: string,
  cause: unknown,
  /** The request body's `crisisActive`: the browser received the server's
   *  high-risk signal in this session. Only `true` means anything; it is
   *  remembered (utils/highRiskSeen.ts) and read ONLY when the database
   *  cannot say whether the session was at high risk. */
  crisisActive?: unknown,
): Promise<void> {
  if (crisisActive === true) noteHighRiskSeen(sessionId, 'browser');
  await store(sessionId, reasonFromClientCause(cause), 'client', {
    client_cause: isClientEndCause(cause) ? cause : cause === undefined || cause === null ? null : 'unrecognised',
    ...(crisisActive === true ? { client_crisis_active: true } : {}),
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
  /** Present when `safetyPath` is true only because the database could not
   *  say and this process, or the browser, knew of a high-risk crisis. */
  safetyPathFrom?: HighRiskSource;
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
  let safetyPath = row?.safety_path === true || flaggedNow === true ? true : (row?.safety_path ?? flaggedNow);
  // Unreadable is not calm (audit recount 3, path 8): neither the row nor the
  // evidence could say, and this process (or the browser, when it ended the
  // session) knows of a high-risk crisis. Then the ending is the safety
  // path's. Never the other way: a readable "not high" is left alone.
  const storedFrom = row?.detail?.safety_path_from;
  let safetyPathFromSource: HighRiskSource | null =
    row?.safety_path === true && (storedFrom === 'server_memory' || storedFrom === 'browser') ? storedFrom : null;
  if (safetyPath === null) {
    const known = highRiskSeenFrom(sessionId);
    if (known) {
      safetyPath = true;
      safetyPathFromSource = known;
    }
  }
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
    ...(safetyPathFromSource ? { safetyPathFrom: safetyPathFromSource } : {}),
    status: evidence === 'unreadable' ? null : evidence.status,
    endedBy: evidence === 'unreadable' ? null : evidence.endedBy,
    detail: row?.detail ?? {},
    recordedAt: row?.recorded_at ?? null,
    screen,
    screenReportedAt: row?.screen_reported_at ?? null,
    continuedIn,
    endedOnGenericMessage: row
      ? endedOnGenericMessage({
          category,
          reason,
          screen,
          continued: continuedIn !== null,
          swept: row.detail?.reported_reason === 'abandoned',
        })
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
    swept: boolean;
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
      swept: r.swept,
    });
    summary.total += r.sessions;
    if (r.continued || reason === 'continued_in_voice') summary.continued += r.sessions;
    summary.byCategory[r.category] += r.sessions;
    summary.endedOnGenericMessage[generic] += r.sessions;
    summary.groups.push({ ...r, endedOnGenericMessage: generic });
  }
  return summary;
}

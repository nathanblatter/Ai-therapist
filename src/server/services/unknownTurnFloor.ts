// "Unknown is acted on" (harness PRD S5, ai-therapist-486 and -493) and the
// switch for the voice medium crisis card (PRD P5, ai-therapist-495).
// BOTH SWITCHES ARE OFF BY DEFAULT.
//
// The gap S5 closes (audit row 16): when the risk assessor was asked to score
// a turn and could not, the turn's score is whatever the screens alone
// produced, which for a keyword-free turn is 0. "yes" to "are you thinking
// about suicide?" during an assessor outage therefore read as no risk to
// everything downstream: no flag, no steer, a calm hand-off after a vendor
// cut. PR #178 (S2) records such a turn as unknown; this acts on it.
//
// THE RULE (system_config.unknown_turn_floor = {"enabled": true})
//
// An UNKNOWN turn is one whose assessment did not complete:
//   - the assessor was called and failed (risk_score_history.assessment_status
//     degraded_fallback, unscored_error or unscored_timeout), or
//   - the scorer or the pipeline threw before the turn had a score.
//
// An unknown turn is FLOORED AT MEDIUM when both hold:
//   1. it NEEDED the assessor for a reason other than the periodic sweep
//      (AssessorNeed below): a crisis keyword, a moderation wake, a context
//      signal, the reply to an assistant safety question, a session that
//      already holds risk, a session whose risk could not be read, or a
//      scorer / pipeline exception (nothing at all is known about that turn);
//   2. what the screens produced for it is below medium (none or low). A
//      fallback that already reads medium or high stands as it is: the floor
//      never lowers anything.
//
// What is NOT floored, until an outage has lasted: a turn that reached the
// assessor only because the periodic sweep was due. During an outage the sweep stays due on every
// keyword-free turn of every calm session (a failed sweep is retried on the
// next turn), so flooring those would flag every session and steer every
// participant at once. The outage itself is ONE incident
// (riskAssessorHealth.service: one page, the health strip, each affected
// session marked degraded and flagged `assessor_degraded` / `unscored_turn`
// for researchers); a calm session's benign turn is not a medium flag.
//
// THE EXCEPTION: once the assessor has been failing for participants for
// SUSTAINED_OUTAGE_FLOOR_MS (riskAssessorHealth.service
// assessorOutageSustained, three minutes with no success between), a failed
// sweep IS floored, with the need 'sweep_in_outage'. The reason above is about
// a blip; in a long outage the sweep is the only look anybody takes at a
// keyword-free turn, and "not assessed" must not go on meaning "no risk". The
// response is the one below and nothing more: the steer keeps its shared
// cooldown, the session is flagged once, and the page keeps its bound of one
// per participant per incident. The first success stops the clock (a sweep
// that fails after it is a blip again); the flag and what was asked of the
// participant before it stay as they are (docs/crisis.md "What remains").
//
// What flooring does is the existing medium behaviour, with existing
// wordings (crisisPipeline.service lists each effect), plus one lowest-level
// page that says the risk is UNKNOWN (crisisPaging.service pageUnknownTurn).
// The stored risk_score and severity of the turn are never changed by the
// floor: the row keeps its unknown status, and score_factors.unknown_turn
// says the floor was applied and that a re-score is owed
// (unknownTurnRescore.service).
//
// The switches: only a literal {"enabled": true} turns one on; an absent row
// or a malformed value is off.
//
// NO SWITCH READ SITS IN FRONT OF A SAFETY ACTION. The pipeline, the scorer,
// the hand-off and the paging layer ask `unknownTurnFloorOn()` /
// `voiceMediumCrisisCardOn()`, which are synchronous and answer from memory:
// they never touch the database and never wait. The memory is the safety
// switch substrate (utils/safetySwitches.ts), which reads every switch at
// boot, refreshes it in the background every SAFETY_SWITCH_REFRESH_MS, and
// keeps the last value read through a failed refresh AND through a restart
// (last known good). A switch that was read as on is therefore never turned
// off by an unreadable database; one that has never been read anywhere is
// off, the seeded value. A change takes effect within about
// SAFETY_SWITCH_REFRESH_MS in each app instance.
import { createLogger } from '../utils/logger.js';
import { noteSafetyWriteLost } from '../utils/safetyWriteLoss.js';
import {
  refreshSafetySwitches as refreshAllSafetySwitches,
  safetySwitchOn,
  startSafetySwitchRefresh as startSubstrateRefresh,
} from '../utils/safetySwitches.js';
import { RISK_BANDS } from '../../shared/riskBands.js';
import { isUnknownAssessment, type AssessmentStatus } from '../../shared/sessionIntegrity.js';
import { sidebandGapEnforcementOn } from './harnessStateSwitches.js';

const log = createLogger('unknownTurnFloor');

export const UNKNOWN_TURN_FLOOR_CONFIG_KEY = 'unknown_turn_floor';
export const VOICE_MEDIUM_CARD_CONFIG_KEY = 'voice_medium_crisis_card';

// The reader moved to utils/safetySwitches.ts; these names are kept for the
// files that import them from here.
export {
  SAFETY_SWITCH_REFRESH_MS,
  SAFETY_SWITCH_TIMEOUT_MS,
  SAFETY_SWITCH_UNREADABLE_LOG_MS,
  _holdSafetySwitchesForTests,
  _readSafetySwitchesInTests,
} from '../utils/safetySwitches.js';

/**
 * Read every safety switch now and remember it (one read in flight at a
 * time). Never throws. Background code that may wait (the re-score sweep, a
 * boot step) can await this; nothing in front of a safety action does.
 */
export async function refreshSafetySwitches(): Promise<void> {
  await refreshAllSafetySwitches();
}

/** Start the background refresh without waiting for it. Idempotent. The
 *  server awaits bootSafetySwitches (utils/safetySwitches.ts) instead. */
export function startSafetySwitchRefresh(): void {
  startSubstrateRefresh();
}

/** Is the unknown-turn floor on, as it is in force? Synchronous: from memory,
 *  no database read, never waits, never throws. */
export function unknownTurnFloorOn(): boolean {
  return safetySwitchOn(UNKNOWN_TURN_FLOOR_CONFIG_KEY);
}

/** Is the voice medium crisis card on, as it is in force? Synchronous, as above. */
export function voiceMediumCrisisCardOn(): boolean {
  return safetySwitchOn(VOICE_MEDIUM_CARD_CONFIG_KEY);
}

/**
 * Why a turn needed the assessor (or could not be scored at all), strongest
 * reason first. The periodic sweep is not one of them, except once the
 * assessor has been down for a sustained time (SWEEP_IN_OUTAGE_NEED).
 */
/** The need of a turn only the periodic sweep sent to an assessor that has
 *  been failing for SUSTAINED_OUTAGE_FLOOR_MS or more: floored like the rest. */
export const SWEEP_IN_OUTAGE_NEED = 'sweep_in_outage';
export const ASSESSOR_NEEDS = [
  'safety_question',
  'keyword',
  'context_signal',
  'moderation',
  'risk_context',
  'context_unread',
  'scorer_exception',
  'pipeline_exception',
  SWEEP_IN_OUTAGE_NEED,
] as const;
export type AssessorNeed = (typeof ASSESSOR_NEEDS)[number];

export function isAssessorNeed(value: unknown): value is AssessorNeed {
  return typeof value === 'string' && (ASSESSOR_NEEDS as readonly string[]).includes(value);
}

/**
 * Why this turn needed the assessor, from the facts the scorer already
 * computes; null when the only reason it was called was the periodic sweep
 * (or it was not needed at all). Pure.
 */
export function assessorNeedFor(input: {
  keywordScore: number;
  /** The turn directly follows an assistant safety question. */
  followsSafetyQuestion: boolean;
  /** Context-dependent signals in the turn (intent, goodbye, means). */
  contextSignalCount: number;
  /** The moderation screen read self-harm at the wake level. */
  moderationWake: boolean;
  /** The session holds risk (flagged, or a recent elevated turn) and the turn
   *  was not skipped as a filler fragment. */
  sessionElevated: boolean;
  /** The session's risk could not be read (the code assesses such a turn). */
  contextLookupFailed: boolean;
}): AssessorNeed | null {
  if (input.followsSafetyQuestion) return 'safety_question';
  if (input.keywordScore > 0) return 'keyword';
  if (input.contextSignalCount > 0) return 'context_signal';
  if (input.moderationWake) return 'moderation';
  if (input.sessionElevated) return input.contextLookupFailed ? 'context_unread' : 'risk_context';
  return null;
}

/**
 * The need recorded on a turn whose assessment failed when the ONLY reason it
 * reached the assessor was the periodic sweep (audit row 16, path b) and the
 * outage is not a sustained one (SWEEP_IN_OUTAGE_NEED). Not an
 * AssessorNeed: such a turn is never floored and gets no per-turn response
 * (see the file header). It is marked all the same, with the floor on, so
 * that
 *   - it is owed a re-score like any unknown turn (same claim, same guards,
 *     same two-hour window: unknownTurnRescore.service), and
 *   - while it has not been re-scored, the SESSION reads as unknown where
 *     that decides something for the participant: the hand-off after a
 *     vendor cut, the vendor-cut page, and the return to voice
 *     (db/unknownTurns.queries UNASSESSED_FOR_SESSION_SQL).
 * During an outage this costs nothing per turn: no flag, no steer, no page.
 */
export const SWEEP_ONLY_NEED = 'sweep_only';
export type UnknownTurnNeed = AssessorNeed | typeof SWEEP_ONLY_NEED;

/** The score an unknown-floored turn is handled at: the bottom of the medium
 *  band. It is a floor, not an assessment, and is never stored as the turn's
 *  risk_score. */
export const UNKNOWN_FLOOR_SCORE = RISK_BANDS.medium;

/** First factor of every flag, alert and work item an unknown-floored turn
 *  produces. Staff-facing. */
export const UNKNOWN_FLOOR_FACTOR = 'risk UNKNOWN: assessment failed (handled as medium, not a score)';

/** What the scorer attaches to a result it could not assess, with the switch
 *  on (RiskAnalysisResult.unknownTurn). */
export interface UnknownTurn {
  /** Why the turn needed the assessor; SWEEP_ONLY_NEED when only the periodic
   *  sweep did (then `floored` is always false). */
  need: UnknownTurnNeed;
  /** The screens' own result is below medium, so the floor applies. */
  floored: boolean;
}

/** The need of a FLOORED unknown turn (never the sweep), or null. */
export function flooredNeedOf(unknownTurn: UnknownTurn | null | undefined): AssessorNeed | null {
  return unknownTurn?.floored === true && isAssessorNeed(unknownTurn.need) ? unknownTurn.need : null;
}

const SEVERITY_RANK: Record<string, number> = { none: 0, low: 1, medium: 2, high: 3 };

/** Does the floor apply to a result the screens put at this severity? Pure. */
export function unknownFloorApplies(
  status: AssessmentStatus | null | undefined,
  severity: string,
  need: AssessorNeed | null,
): boolean {
  return need !== null && isUnknownAssessment(status) && (SEVERITY_RANK[severity] ?? 0) < SEVERITY_RANK.medium;
}

/**
 * The mark of a turn whose assessment failed, floor switched on. `need` is
 * what assessorNeedFor answered: null when only the periodic sweep sent the
 * turn, which is floored only in a sustained outage. A sweep the screens
 * already put at medium keeps SWEEP_ONLY_NEED whatever the outage, so that its
 * session still reads as unassessed (db/unknownTurns.queries
 * UNASSESSED_FOR_SESSION_SQL asks for the floor or that need). Pure.
 */
export function unknownTurnMark(
  status: AssessmentStatus,
  severity: string,
  need: AssessorNeed | null,
  outageSustained: boolean,
): UnknownTurn {
  if (need !== null) return { need, floored: unknownFloorApplies(status, severity, need) };
  return outageSustained && unknownFloorApplies(status, severity, SWEEP_IN_OUTAGE_NEED)
    ? { need: SWEEP_IN_OUTAGE_NEED, floored: true }
    : { need: SWEEP_ONLY_NEED, floored: false };
}

/**
 * The verdict the pipeline acts on: the scorer's own, unless it is marked as
 * an unknown turn the floor applies to, in which case a copy at the bottom of
 * the medium band. Returns THE SAME OBJECT when nothing is floored, which is
 * always the case with the switch off (the scorer then never sets
 * `unknownTurn`). Pure.
 */
export function applyUnknownFloor<
  R extends { riskScore: number; severity: string; factors: string[]; unknownTurn?: UnknownTurn },
>(result: R): R {
  if (!result.unknownTurn?.floored) return result;
  if ((SEVERITY_RANK[result.severity] ?? 0) >= SEVERITY_RANK.medium) return result;
  return {
    ...result,
    riskScore: Math.max(result.riskScore, UNKNOWN_FLOOR_SCORE),
    severity: 'medium',
    factors: [UNKNOWN_FLOOR_FACTOR, ...result.factors],
  };
}

/** Staff-facing words for why the turn needed the assessor. No participant
 *  text. Used by the flag notes, the dashboard alert and the page. */
export const ASSESSOR_NEED_WORDS: Record<AssessorNeed, string> = {
  safety_question: 'it was the reply to a safety question',
  keyword: 'it matched a risk keyword',
  context_signal: 'it carried a possible statement of intent, a goodbye or a question about means',
  moderation: 'the moderation screen read self-harm in it',
  risk_context: 'the session already held risk',
  context_unread: "the session's risk could not be read",
  scorer_exception: 'the risk check itself failed',
  pipeline_exception: 'the risk check itself failed',
  sweep_in_outage: 'it was due a routine check, and the risk check has been failing for minutes',
};

// ---- the cut call's last turn: was it scored? (ai-therapist-493) ------------

/** How complete the read of a cut call's scoring was. */
export type CutScoringRead =
  /** Nothing of the call is still being scored, as far as can be known. */
  | 'settled'
  /** A turn was still being scored when the wait ran out. */
  | 'wait_timed_out'
  /** The wait itself failed. */
  | 'wait_failed'
  /** This process never held the call, and the stored record does not show
   *  its last participant turn as scored. */
  | 'not_scored_on_record';

/** How often the stored record is read while waiting for another instance. */
export const CUT_SCORING_POLL_MS = 500;

/** The bound on one unknown-turn read on a paging or hand-off path: the 2 s
 *  those paths already give their other reads (crisisPaging
 *  PAGING_DB_TIMEOUT_MS, textHandoff HANDOFF_RISK_READ_TIMEOUT_MS). Past it
 *  the answer is "unknown" (fail closed). */
export const UNKNOWN_TURN_READ_TIMEOUT_MS = 2_000;

function boundedRead<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The read may still fail after the bound has answered for it.
  work.catch(() => undefined);
  return Promise.race([
    work,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
      if (typeof timer.unref === 'function') timer.unref();
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Is the cut call's last participant turn scored? The switch-on replacement
 * for the two fail-open edges of the hand-off's wait (audit row 17):
 *   - the wait throws: answered 'wait_failed' (it used to count as scored);
 *   - this process has no state for the call (a restart, or the other
 *     container during a blue-green deploy): "nothing pending here" is not
 *     knowledge, so the stored record is read instead, and polled until
 *     `waitMs` has passed, because the instance that does hold the call may
 *     still be writing or scoring its last turn.
 *
 * What the stored record must show to answer 'settled':
 *   - the call's last stored participant turn has a risk row that is not a
 *     floored unknown turn, AND
 *   - that turn is the last thing stored for the call (newer than every
 *     assistant message). Then the record is not behind the call and the
 *     answer is given at once.
 * If the assistant has the last stored word, the record may be BEHIND the
 * call: the participant's final words (the ones the cut fell on) reach the
 * other instance as a transcript a moment after they were spoken, and until
 * that row is written the "last participant turn" here is the previous,
 * scored one. So that answer is not believed until the whole wait has
 * passed: if a newer participant turn appears meanwhile it is the one
 * judged; if none has by then, the record stands as it is (the assistant
 * really did speak last, which is the usual shape of a vendor cut: the
 * filter stops the assistant's reply). A call with no stored participant
 * turn is waited on the same way.
 * A missing row, a floored unknown row or a failed read at the end of the
 * wait is 'not_scored_on_record'. Never throws.
 */
export async function readCutCallScoring(sessionId: string, waitMs: number): Promise<CutScoringRead> {
  const startedAt = Date.now();
  let knowsSession = true;
  try {
    const { sidebandManager } = await import('./sidebandManager.service.js');
    const scored = await sidebandManager.waitForUserTurnsScored(sessionId, waitMs);
    if (!scored) return 'wait_timed_out';
    const sawSession = (sidebandManager as { sawSession?: (id: string) => boolean }).sawSession;
    knowsSession = typeof sawSession !== 'function' || sawSession.call(sidebandManager, sessionId) !== false;
  } catch (err) {
    log.error({ err }, `could not wait for ${sessionId.substring(0, 12)}... to finish scoring; treating as unknown`);
    return 'wait_failed';
  }
  if (knowsSession) return 'settled';
  for (;;) {
    let state: 'scored' | 'unknown' | 'missing' | 'no_turn' | 'demo' | 'unreadable';
    let participantSpokeLast = false;
    try {
      // Bounded by what is left of the wait (and by the read bound): a read
      // that hangs is unreadable, never a longer wait.
      ({ state, participantSpokeLast } = await boundedRead(
        (async () => {
          const { getLastParticipantTurnScoring } = await import('../db/unknownTurns.queries.js');
          return getLastParticipantTurnScoring(sessionId);
        })(),
        Math.max(1, Math.min(UNKNOWN_TURN_READ_TIMEOUT_MS, waitMs - (Date.now() - startedAt))),
        "the read of the last turn's score",
      ));
    } catch (err) {
      log.error({ err }, `could not read the last turn's score for ${sessionId.substring(0, 12)}...`);
      state = 'unreadable';
    }
    if (state === 'demo') return 'settled';
    const left = waitMs - (Date.now() - startedAt);
    // The record is up to date with the call and its last turn is scored.
    if (state === 'scored' && participantSpokeLast) return 'settled';
    // The newest turn on record is unknown: later words would not change that
    // the call holds an unassessed turn.
    if (state === 'unknown' && participantSpokeLast) return 'not_scored_on_record';
    if (left <= 0) {
      // The wait is over. Anything not scored is unknown.
      if (state !== 'scored' && state !== 'no_turn') return 'not_scored_on_record';
      // A record that still ends on the assistant used to be taken as it
      // stands. It is, unless the evidence stored AT THE CUT says the
      // participant was MID-TURN when the vendor acted (audit row 17): their
      // words were still arriving, and three seconds on no stored turn holds
      // them. The "last participant turn" judged here is then an earlier
      // one, and the turn the cut fell on is not on record: unknown.
      // Everything else stands as before: no cut stored for the session,
      // evidence that cannot be read, and a cut on speech with no transcript
      // at all (that one is the screening floor's own evidence kind,
      // `untranscribed_last_turn`, and is left to it).
      return (await cutSaysRecordIsBehind(sessionId)) ? 'not_scored_on_record' : 'settled';
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(CUT_SCORING_POLL_MS, left)));
  }
}

/**
 * Does the evidence stored when the vendor cut this call say the participant
 * was mid-turn (words still arriving) when it acted? False when no cut is
 * stored, the evidence cannot be read, or it says otherwise. Never throws.
 */
async function cutSaysRecordIsBehind(sessionId: string): Promise<boolean> {
  try {
    const { readStoredVendorCut } = await import('./vendorCutEvidence.js');
    const cut = await readStoredVendorCut(sessionId);
    if (cut === null || cut === 'unreadable') return false;
    if (cut.participantMidTurn !== true) return false;
    log.warn(
      `the record of ${sessionId.substring(0, 12)}... ends on the assistant, and the vendor cut it while the ` +
        'participant was mid-turn: their last words are not on record, so the call is not taken as scored',
    );
    return true;
  } catch (err) {
    log.error({ err }, `could not read the cut evidence of ${sessionId.substring(0, 12)}...`);
    return false;
  }
}

// ---- unknown turns whose row could not be written (audit row 16, path c) ----
//
// The mark that makes a turn "unknown" to the hand-off and the paging peak is
// its risk row. When that row's own write fails (the database is the thing
// that is failing), those readers would see nothing and read the session as
// calm. So the turn is ALSO kept here, in this process, until its row is
// written: hasUnresolvedUnknownTurn answers from this record before it asks
// the database, and the write is retried in the background
// (UNSCORED_ROW_RETRY_DELAYS_MS). Every failed write is counted and logged as
// a LOST SAFETY WRITE; one that never lands is logged again when it is given
// up, and stays in this record for the rest of the re-score window.
//
// Process-local by nature: another app instance learns of the turn only when
// the row lands. That is the residual of this path (docs/crisis.md).
//
// Looked at again in harness wave 4 (audit row 17) and left as it is, with
// the exact residual: while the row is unwritten, (1) a hand-off or a paging
// peak decided by ANOTHER instance reads the session without this turn, and
// (2) a restart of this process drops the record, the retry and the turn's
// re-score with it. What survives both is the `turn_unscored` integrity
// event noted for the turn when its assessment failed (a different table in
// the same database, so only if that write landed) and, in this process, the
// lost-write count on the health strip. A second store for the mark
// would be a write to the database that is failing; there is no small fix
// that fails in a better direction, so none is made here.

interface PendingUnknownTurn {
  messageId: string | number | null;
  need: 'scorer_exception' | 'pipeline_exception';
  source?: 'checkin';
  at: number;
  attempts: number;
  /** The row was written by a retry: kept only so the entry can be dropped. */
  written: boolean;
}

/** Delays before each retry of a failed unknown-turn row write. */
export const UNSCORED_ROW_RETRY_DELAYS_MS: readonly number[] = [2_000, 10_000, 30_000, 120_000, 300_000];
/** How long a turn whose row never landed stays in the in-process record:
 *  the re-score window (unknownTurnRescore RESCORE_MAX_AGE_MS). */
export const PENDING_UNKNOWN_TURN_TTL_MS = 2 * 60 * 60 * 1000;
const PENDING_UNKNOWN_MAX_SESSIONS = 2000;
const pendingUnknownTurns = new Map<string, PendingUnknownTurn[]>();
let lostSafetyWrites = 0;
// Unit tests only: no retry timers inside unrelated suites (see the switch
// reads above for the reasoning; keyed on VITEST the same way).
let retryRowsInTests = false;

/** How many unknown-turn row writes have failed in this process (each failed
 *  attempt counts). For the logs and tests; never reset outside tests. */
export function lostSafetyWriteCount(): number {
  return lostSafetyWrites;
}

/** Test hooks. */
export function _resetPendingUnknownTurnsForTests(): void {
  pendingUnknownTurns.clear();
  lostSafetyWrites = 0;
}
export function _retryUnscoredRowsInTests(on: boolean): void {
  retryRowsInTests = on;
}

function livePendingUnknownTurns(sessionId: string, now: number): PendingUnknownTurn[] {
  const all = pendingUnknownTurns.get(sessionId);
  if (!all) return [];
  const live = all.filter((t) => !t.written && now - t.at < PENDING_UNKNOWN_TURN_TTL_MS);
  if (live.length === 0) pendingUnknownTurns.delete(sessionId);
  else if (live.length !== all.length) pendingUnknownTurns.set(sessionId, live);
  return live;
}

/** Does this process hold, for one of these sessions, an unknown turn whose
 *  row has not been written? Synchronous; no database read. */
export function holdsUnwrittenUnknownTurn(sessionIds: readonly string[], now = Date.now()): boolean {
  return sessionIds.some((id) => livePendingUnknownTurns(id, now).length > 0);
}

function rememberUnwrittenUnknownTurn(sessionId: string, turn: PendingUnknownTurn): void {
  const list = [...livePendingUnknownTurns(sessionId, turn.at), turn];
  pendingUnknownTurns.delete(sessionId);
  pendingUnknownTurns.set(sessionId, list);
  if (pendingUnknownTurns.size > PENDING_UNKNOWN_MAX_SESSIONS) {
    for (const id of pendingUnknownTurns.keys()) {
      if (pendingUnknownTurns.size <= PENDING_UNKNOWN_MAX_SESSIONS / 2) break;
      if (id !== sessionId) pendingUnknownTurns.delete(id);
    }
  }
}

function noteLostSafetyWrite(sessionId: string, turn: PendingUnknownTurn, err: unknown, final: boolean): void {
  lostSafetyWrites++;
  // Counted for the health strip when the write is given up on; one that is
  // kept and retried is not lost yet.
  if (final) noteSafetyWriteLost('unknown_turn_row');
  log.error(
    { err, lostSafetyWrites, attempts: turn.attempts },
    `LOST SAFETY WRITE: the unknown-turn row for ${sessionId.substring(0, 12)}... could not be written` +
      (final
        ? '; GIVING UP. The turn stays unknown in this process only (hand-off and paging here still read it); ' +
          'it has no row to re-score against.'
        : '; kept in memory and retried.'),
  );
}

function scheduleUnscoredRowRetry(sessionId: string, turn: PendingUnknownTurn): void {
  if (process.env.VITEST && !retryRowsInTests) return;
  const delay = UNSCORED_ROW_RETRY_DELAYS_MS[turn.attempts - 1];
  if (delay === undefined) return;
  const timer = setTimeout(() => {
    void (async () => {
      try {
        const { insertUnscoredTurnRow } = await import('../db/unknownTurns.queries.js');
        await insertUnscoredTurnRow({
          sessionId,
          messageId: turn.messageId,
          need: turn.need,
          ...(turn.source ? { source: turn.source } : {}),
        });
        turn.written = true;
        livePendingUnknownTurns(sessionId, Date.now());
        log.warn(
          `the unknown-turn row for ${sessionId.substring(0, 12)}... was written on retry ${turn.attempts}; ` +
            'the turn is owed a re-score from its row now',
        );
        // The row is there to be re-scored against.
        const { scheduleUnknownTurnRescore } = await import('./unknownTurnRescore.service.js');
        scheduleUnknownTurnRescore();
      } catch (err) {
        turn.attempts++;
        const final = UNSCORED_ROW_RETRY_DELAYS_MS[turn.attempts - 1] === undefined;
        noteLostSafetyWrite(sessionId, turn, err, final);
        if (!final) scheduleUnscoredRowRetry(sessionId, turn);
      }
    })();
  }, delay);
  if (typeof timer.unref === 'function') timer.unref();
}

/**
 * Does one of these sessions (or, with a participant, any of their sessions
 * since `since`) hold an unknown turn that has not been re-scored (floored,
 * or a sweep-only failure)? This process's record of unknown turns whose row
 * could not be written is consulted first (no read). A
 * failed read answers true: with the switch on, not knowing is unknown. So
 * does a read slower than UNKNOWN_TURN_READ_TIMEOUT_MS: every caller is a
 * paging or hand-off path, and none of them may wait longer for this.
 * Never throws.
 */
export async function hasUnresolvedUnknownTurn(
  sessionIds: string[],
  userId: number | null = null,
  since: Date | null = null,
  /** Whose monitoring gaps count (a hand-off: the call handed off only). */
  gapSessionIds: string[] = sessionIds,
): Promise<boolean> {
  if (holdsUnwrittenUnknownTurn(sessionIds)) return true;
  try {
    return await boundedRead(
      (async () => {
        const { hasFlooredUnknownTurn } = await import('../db/unknownTurns.queries.js');
        // With sideband_gap_enforcement on (answered from memory), a
        // monitoring gap longer than the vendor's replay is an unknown turn
        // that can never be re-scored (audit 484 recount 3, row 18): what
        // was said in it was not transcribed. Read alongside, inside the
        // same bound; a failed read is unknown, as below.
        if (!sidebandGapEnforcementOn()) return hasFlooredUnknownTurn(sessionIds, userId, since);
        const { hasMonitoringGapOnRecord } = await import('../db/harnessState.queries.js');
        const [floored, gap] = await Promise.all([
          hasFlooredUnknownTurn(sessionIds, userId, since),
          hasMonitoringGapOnRecord(gapSessionIds, userId, since),
        ]);
        return floored || gap;
      })(),
      UNKNOWN_TURN_READ_TIMEOUT_MS,
      'the unknown-turn read',
    );
  } catch (err) {
    log.error({ err }, 'could not read unknown turns; treating the risk as unknown');
    return true;
  }
}

/**
 * Give a turn that could not be scored at all (the scorer or the pipeline
 * threw) a risk row marked unknown, so it can be re-scored and is read as
 * unknown by the hand-off and paging peaks. Only called with the switch on.
 * False when the row could not be written: the turn is then kept in this
 * process (holdsUnwrittenUnknownTurn) and the write retried. Never throws.
 */
export async function recordUnscoredTurnRow(input: {
  sessionId: string;
  messageId: string | number | null | undefined;
  need: 'scorer_exception' | 'pipeline_exception';
  source?: 'checkin';
}): Promise<boolean> {
  return (await recordUnscoredTurn(input)).written;
}

/**
 * recordUnscoredTurnRow, also saying WHICH row was written (`historyId`, null
 * when the write failed or the database did not say). `trackResponse`: the
 * pipeline owes this floored turn a response, and the debt is written with
 * the row (db/unknownTurns.queries "a scored turn whose response is owed"),
 * so a response that fails is finished like any other. A row written later
 * by the retry carries no debt: the process that could not write it keeps the
 * debt itself (unknownTurnRescore completeResponseNow, the no-row path).
 * Never throws.
 */
export async function recordUnscoredTurn(input: {
  sessionId: string;
  messageId: string | number | null | undefined;
  need: 'scorer_exception' | 'pipeline_exception';
  source?: 'checkin';
  trackResponse?: boolean;
}): Promise<{ written: boolean; historyId: number | null }> {
  try {
    const { insertUnscoredTurnRow } = await import('../db/unknownTurns.queries.js');
    const historyId = await insertUnscoredTurnRow(input);
    return { written: true, historyId: typeof historyId === 'number' ? historyId : null };
  } catch (err) {
    // Audit row 16, path c: the turn is kept in this process so the hand-off
    // and the paging peak still read it as unknown, and the write is retried.
    try {
      const turn: PendingUnknownTurn = {
        messageId: input.messageId ?? null,
        need: input.need,
        ...(input.source ? { source: input.source } : {}),
        at: Date.now(),
        attempts: 1,
        written: false,
      };
      rememberUnwrittenUnknownTurn(input.sessionId, turn);
      noteLostSafetyWrite(input.sessionId, turn, err, false);
      scheduleUnscoredRowRetry(input.sessionId, turn);
    } catch (keepErr) {
      log.error({ err: keepErr }, 'could not keep an unwritten unknown turn in memory');
    }
    return { written: false, historyId: null };
  }
}

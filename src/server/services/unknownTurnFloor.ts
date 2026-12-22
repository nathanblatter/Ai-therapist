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
// What is NOT floored: a turn that reached the assessor only because the
// periodic sweep was due. During an outage the sweep stays due on every
// keyword-free turn of every calm session (a failed sweep is retried on the
// next turn), so flooring those would flag every session and steer every
// participant at once. The outage itself is ONE incident
// (riskAssessorHealth.service: one page, the health strip, each affected
// session marked degraded and flagged `assessor_degraded` / `unscored_turn`
// for researchers); a calm session's benign turn is not a medium flag.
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
// or a malformed value is off, and so is a switch that has never been read.
//
// NO SWITCH READ SITS IN FRONT OF A SAFETY ACTION. The pipeline, the scorer,
// the hand-off and the paging layer ask `unknownTurnFloorOn()` /
// `voiceMediumCrisisCardOn()`, which are synchronous and answer from memory:
// they never touch the database and never wait. The values are kept current
// by a background refresh (every SAFETY_SWITCH_REFRESH_MS, one read in flight
// at a time, each bounded by SAFETY_SWITCH_TIMEOUT_MS), started at boot
// (index.ts) or, in a process that never ran the boot code, by the first
// question asked (which is itself answered from memory, i.e. off). A refresh
// that fails or times out changes nothing: the last value read stands
// (stale-while-error), so a saturated pool neither delays a turn nor flips a
// switch. Turning a switch on or off therefore takes effect within about
// SAFETY_SWITCH_REFRESH_MS in each app instance.
import { createLogger } from '../utils/logger.js';
import { getSystemConfigByKey } from '../db/config.queries.js';
import { RISK_BANDS } from '../../shared/riskBands.js';
import { isUnknownAssessment, type AssessmentStatus } from '../../shared/sessionIntegrity.js';

const log = createLogger('unknownTurnFloor');

export const UNKNOWN_TURN_FLOOR_CONFIG_KEY = 'unknown_turn_floor';
export const VOICE_MEDIUM_CARD_CONFIG_KEY = 'voice_medium_crisis_card';

/** Longest a switch read may take; slower is off. */
export const SAFETY_SWITCH_TIMEOUT_MS = 1_000;

/** How often the background refresh reads the two switch rows. */
export const SAFETY_SWITCH_REFRESH_MS = 15_000;

// Unit tests only. Most suites that reach a reader of these switches leave
// the database pool unmocked, and a read would then attempt a real connection
// from inside an unrelated test. So inside a Vitest run a switch is off and
// nothing is read or scheduled, unless the test asked for the reader; the
// tests of the switches do, with db/config.queries mocked. Keyed on VITEST
// (which only the test runner sets), NOT on NODE_ENV: the red-team harness
// runs the real app in process with NODE_ENV=test, and there the switches
// must be read.
let readInTests = false;

const SWITCH_KEYS = [UNKNOWN_TURN_FLOOR_CONFIG_KEY, VOICE_MEDIUM_CARD_CONFIG_KEY] as const;
type SwitchKey = (typeof SWITCH_KEYS)[number];

/** The last value read for each switch. Absent: never read, which is off. */
const switchValues = new Map<SwitchKey, boolean>();
let refreshInFlight: Promise<void> | null = null;
let refreshTimer: ReturnType<typeof setInterval> | null = null;
let refreshStarted = false;

/** Test hook: let the switch reads through to the (mocked) config query.
 *  Turning it on or off also forgets every value and stops the refresh. */
export function _readSafetySwitchesInTests(on: boolean): void {
  readInTests = on;
  switchValues.clear();
  unreadableSince.clear();
  unreadableLoggedAt.clear();
  refreshInFlight = null;
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = null;
  refreshStarted = false;
}

/** Test hook: keep the values read so far and read nothing more on its own
 *  (no timer, no first read when a question is asked). A test that then
 *  finds a configuration read knows the code under test made it. */
export function _holdSafetySwitchesForTests(): void {
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = null;
  refreshStarted = true;
}

function readsDisabled(): boolean {
  return Boolean(process.env.VITEST) && !readInTests;
}

/** One bounded read of one switch row. Throws when it cannot be read. */
async function readSwitch(key: SwitchKey): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const row = await Promise.race([
      getSystemConfigByKey(key),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`switch read timed out after ${SAFETY_SWITCH_TIMEOUT_MS} ms`)),
          SAFETY_SWITCH_TIMEOUT_MS,
        );
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);
    const value = row?.config_value;
    let parsed: unknown = value;
    if (typeof value === 'string') {
      try {
        parsed = JSON.parse(value) as unknown;
      } catch {
        // A row that is there and is not JSON is a malformed switch: off.
        parsed = null;
      }
    }
    return (parsed as { enabled?: unknown } | null | undefined)?.enabled === true;
  } finally {
    clearTimeout(timer);
  }
}

/** While a switch stays unreadable, how often that is logged again. */
export const SAFETY_SWITCH_UNREADABLE_LOG_MS = 10 * 60 * 1000;
const unreadableSince = new Map<string, number>();
const unreadableLoggedAt = new Map<string, number>();

/**
 * Read both switches now and remember them. One read in flight at a time: a
 * second caller gets the same promise. A switch whose read fails keeps the
 * value it had (off if it never had one). Never throws. Background code that
 * may wait (the re-score sweep, a boot step) can await this; nothing in front
 * of a safety action does.
 */
export function refreshSafetySwitches(): Promise<void> {
  if (readsDisabled()) return Promise.resolve();
  if (refreshInFlight) return refreshInFlight;
  const flight = (async () => {
    await Promise.all(
      SWITCH_KEYS.map(async (key) => {
        try {
          const on = await readSwitch(key);
          if (switchValues.get(key) !== on && (on || switchValues.has(key))) {
            log.warn(`safety switch ${key} is now ${on ? 'ON' : 'off'}`);
          }
          if (unreadableSince.has(key)) {
            log.warn(`safety switch ${key} can be read again (it is ${on ? 'ON' : 'off'})`);
            unreadableSince.delete(key);
            unreadableLoggedAt.delete(key);
          }
          switchValues.set(key, on);
        } catch (err) {
          // One line when the switch stops being readable, then at most one
          // every SAFETY_SWITCH_UNREADABLE_LOG_MS while it stays so (the
          // refresh runs every 15 s; an unreadable table must not write two
          // lines each time).
          const now = Date.now();
          const first = !unreadableSince.has(key);
          if (first) unreadableSince.set(key, now);
          if (first || now - (unreadableLoggedAt.get(key) ?? 0) >= SAFETY_SWITCH_UNREADABLE_LOG_MS) {
            unreadableLoggedAt.set(key, now);
            log.warn(
              { err },
              `could not read ${key}${first ? '' : ` (unreadable for ${Math.round((now - (unreadableSince.get(key) ?? now)) / 60_000)} min)`}; ` +
                `keeping it ${switchValues.get(key) === true ? 'ON (last value read)' : 'off'}`,
            );
          }
        }
      }),
    );
  })().finally(() => {
    if (refreshInFlight === flight) refreshInFlight = null;
  });
  refreshInFlight = flight;
  return flight;
}

/**
 * Start the background refresh: one read now, then one every
 * SAFETY_SWITCH_REFRESH_MS. Idempotent; the timer never keeps the process
 * alive. Called at boot, and by the first question a process asks.
 */
export function startSafetySwitchRefresh(): void {
  if (readsDisabled() || refreshStarted) return;
  refreshStarted = true;
  refreshTimer = setInterval(() => void refreshSafetySwitches(), SAFETY_SWITCH_REFRESH_MS);
  if (typeof refreshTimer.unref === 'function') refreshTimer.unref();
  void refreshSafetySwitches();
}

function switchOn(key: SwitchKey): boolean {
  if (readsDisabled()) return false;
  if (!refreshStarted) startSafetySwitchRefresh();
  return switchValues.get(key) === true;
}

/** Is the unknown-turn floor on, as last read? Synchronous: from memory, no
 *  database read, never waits, never throws. */
export function unknownTurnFloorOn(): boolean {
  return switchOn(UNKNOWN_TURN_FLOOR_CONFIG_KEY);
}

/** Is the voice medium crisis card on, as last read? Synchronous, as above. */
export function voiceMediumCrisisCardOn(): boolean {
  return switchOn(VOICE_MEDIUM_CARD_CONFIG_KEY);
}

/**
 * Why a turn needed the assessor (or could not be scored at all), strongest
 * reason first. The periodic sweep is not one of them.
 */
export const ASSESSOR_NEEDS = [
  'safety_question',
  'keyword',
  'context_signal',
  'moderation',
  'risk_context',
  'context_unread',
  'scorer_exception',
  'pipeline_exception',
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
 * reached the assessor was the periodic sweep (audit row 16, path b). Not an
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
      // The wait is over. A record that still ends on the assistant is taken
      // as it stands; anything not scored is unknown.
      return state === 'scored' || state === 'no_turn' ? 'settled' : 'not_scored_on_record';
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(CUT_SCORING_POLL_MS, left)));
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
): Promise<boolean> {
  if (holdsUnwrittenUnknownTurn(sessionIds)) return true;
  try {
    return await boundedRead(
      (async () => {
        const { hasFlooredUnknownTurn } = await import('../db/unknownTurns.queries.js');
        return hasFlooredUnknownTurn(sessionIds, userId, since);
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

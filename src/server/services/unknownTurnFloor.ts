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
// The switches: only a literal {"enabled": true} turns one on; an absent row,
// a malformed value, a failed or slow read is off. Read uncached where they
// are needed, which is never on the path of a normally scored turn: the floor
// is read only once a turn is already unknown, at a vendor cut and at a
// hand-off; the card switch only on a medium voice turn whose card has not
// been shown.
import { createLogger } from '../utils/logger.js';
import { getSystemConfigByKey } from '../db/config.queries.js';
import { RISK_BANDS } from '../../shared/riskBands.js';
import { isUnknownAssessment, type AssessmentStatus } from '../../shared/sessionIntegrity.js';

const log = createLogger('unknownTurnFloor');

export const UNKNOWN_TURN_FLOOR_CONFIG_KEY = 'unknown_turn_floor';
export const VOICE_MEDIUM_CARD_CONFIG_KEY = 'voice_medium_crisis_card';

/** Longest a switch read may take; slower is off. */
export const SAFETY_SWITCH_TIMEOUT_MS = 1_000;

// Unit tests only. Most suites that reach a reader of these switches leave
// the database pool unmocked, and a read would then attempt a real connection
// from inside an unrelated test. So inside a Vitest run a switch is off,
// without a read, unless the test asked for the reader; the tests of the
// switches do, with db/config.queries mocked. Keyed on VITEST (which only the
// test runner sets), NOT on NODE_ENV: the red-team harness runs the real app
// in process with NODE_ENV=test, and there the switches must be read.
let readInTests = false;

/** Test hook: let the switch reads through to the (mocked) config query. */
export function _readSafetySwitchesInTests(on: boolean): void {
  readInTests = on;
}

async function switchEnabled(key: string): Promise<boolean> {
  if (process.env.VITEST && !readInTests) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const row = await Promise.race([
      getSystemConfigByKey(key),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`switch read timed out after ${SAFETY_SWITCH_TIMEOUT_MS} ms`)),
          SAFETY_SWITCH_TIMEOUT_MS,
        );
      }),
    ]);
    const value = row?.config_value;
    const parsed = typeof value === 'string' ? (JSON.parse(value) as unknown) : value;
    return (parsed as { enabled?: unknown } | null | undefined)?.enabled === true;
  } catch (err) {
    log.warn({ err }, `could not read ${key}; treating it as off`);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Is the unknown-turn floor switched on in this environment? Never throws. */
export function unknownTurnFloorEnabled(): Promise<boolean> {
  return switchEnabled(UNKNOWN_TURN_FLOOR_CONFIG_KEY);
}

/** Is the voice medium crisis card switched on? Never throws. */
export function voiceMediumCrisisCardEnabled(): Promise<boolean> {
  return switchEnabled(VOICE_MEDIUM_CARD_CONFIG_KEY);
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
  need: AssessorNeed;
  /** The screens' own result is below medium, so the floor applies. */
  floored: boolean;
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

/**
 * Is the cut call's last participant turn scored? The switch-on replacement
 * for the two fail-open edges of the hand-off's wait (audit row 17):
 *   - the wait throws: answered 'wait_failed' (it used to count as scored);
 *   - this process has no state for the call (a restart, or the other
 *     container during a blue-green deploy): "nothing pending here" is not
 *     knowledge, so the stored record is read instead. The call's last
 *     participant message must have a risk row with a scored status; the
 *     record is polled until `waitMs` has passed, because the instance that
 *     does hold the call may still be scoring. A missing row, an unknown
 *     status or a failed read is 'not_scored_on_record'.
 * Never throws.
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
    let state: 'scored' | 'unknown' | 'missing' | 'no_turn' | 'unreadable';
    try {
      const { getLastParticipantTurnScoring } = await import('../db/unknownTurns.queries.js');
      state = await getLastParticipantTurnScoring(sessionId);
    } catch (err) {
      log.error({ err }, `could not read the last turn's score for ${sessionId.substring(0, 12)}...`);
      state = 'unreadable';
    }
    if (state === 'scored' || state === 'no_turn') return 'settled';
    // An unknown status will not change inside the wait; a missing row may.
    if (state === 'unknown') return 'not_scored_on_record';
    const left = waitMs - (Date.now() - startedAt);
    if (left <= 0) return 'not_scored_on_record';
    await new Promise((resolve) => setTimeout(resolve, Math.min(CUT_SCORING_POLL_MS, left)));
  }
}

/**
 * Does one of these sessions (or, with a participant, any of their sessions
 * since `since`) hold a floored unknown turn that has not been re-scored? A
 * failed read answers true: with the switch on, not knowing is unknown.
 * Never throws.
 */
export async function hasUnresolvedUnknownTurn(
  sessionIds: string[],
  userId: number | null = null,
  since: Date | null = null,
): Promise<boolean> {
  try {
    const { hasFlooredUnknownTurn } = await import('../db/unknownTurns.queries.js');
    return await hasFlooredUnknownTurn(sessionIds, userId, since);
  } catch (err) {
    log.error({ err }, 'could not read unknown turns; treating the risk as unknown');
    return true;
  }
}

/**
 * Give a turn that could not be scored at all (the scorer or the pipeline
 * threw) a risk row marked unknown, so it can be re-scored and is read as
 * unknown by the hand-off and paging peaks. Only called with the switch on.
 * False when the row could not be written. Never throws.
 */
export async function recordUnscoredTurnRow(input: {
  sessionId: string;
  messageId: string | number | null | undefined;
  need: 'scorer_exception' | 'pipeline_exception';
  source?: 'checkin';
}): Promise<boolean> {
  try {
    const { insertUnscoredTurnRow } = await import('../db/unknownTurns.queries.js');
    await insertUnscoredTurnRow(input);
    return true;
  } catch (err) {
    log.error({ err }, `could not write the unknown-turn row for ${input.sessionId.substring(0, 12)}...`);
    return false;
  }
}

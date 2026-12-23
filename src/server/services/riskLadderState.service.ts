// What a session's risk ladder looks like on record, for the places that act
// on it or write it down (harness PRD row 19, ai-therapist-496): the
// end_session guard (toolRegistry refuseCrisisEnd) and the ending record
// (sessionSafetyDebts.service). The rule itself is utils/riskLadder.ts.
import { getLadderRequirementEvidence, getLadderSteps } from '../db/harnessState.queries.js';
import { judgeLadder, type LadderJudgement, type LadderStepLike } from '../utils/riskLadder.js';
import { judgeIdeationAnswer } from '../utils/ladderAnswer.js';
import { withReadDeadline } from '../utils/readDeadline.js';
import { ladderCompletionEnforcedOn } from './harnessStateSwitches.js';
import { clearLadderOwed, noteLadderOwed } from '../utils/ladderRequirementMemory.js';

export interface LadderState {
  /** The crisis pipeline asked for the ladder in this session (its
   *  `risk_check_required` rows; written whether or not the requirement
   *  reached the model). For the record only. */
  requested: boolean;
  /** At least one requirement is recorded as DELIVERED to the model. Only
   *  this makes a ladder owed: a requirement the model never received is a
   *  delivery failure (flagged as such), not a ladder the model skipped. */
  requirementDelivered: boolean;
  judgement: LadderJudgement;
}

/** A ladder whose requirement reached the model and that is not complete:
 *  the fact the guard refuses on and the ending record flags. */
export function ladderOwed(state: LadderState): boolean {
  return state.requirementDelivered && state.judgement.status !== 'complete';
}

/**
 * Judge the stored steps as code acts on them. With ladder_completion_enforced
 * on, a ladder that rests on the model's "no" at ideation is complete only if
 * the server's own assessment of the participant's answer bears it out
 * (utils/ladderAnswer); only such a ladder costs a read. Off: the steps alone,
 * nothing read. THROWS when the answer cannot be read in time: an unreadable
 * answer is an unreadable ladder, never a complete one.
 */
export async function judgeStoredLadder(sessionId: string, steps: readonly LadderStepLike[]): Promise<LadderJudgement> {
  const bySteps = judgeLadder(steps);
  if (bySteps.basis !== 'clear_at_ideation' || !ladderCompletionEnforcedOn()) return bySteps;
  const { getIdeationAnswerRecord } = await import('../db/ladderAnswer.queries.js');
  const record = await withReadDeadline(getIdeationAnswerRecord(sessionId), 'ladder answer');
  return judgeLadder(steps, record === null ? 'unscored' : judgeIdeationAnswer(record));
}

/** Read and judge. THROWS when either read fails: the caller decides what an
 *  unknown ladder means. A successful read is remembered in this process
 *  (utils/ladderRequirementMemory), which is what the guard falls back on
 *  when a later read fails. */
export async function readLadderState(sessionId: string): Promise<LadderState> {
  const [evidence, steps] = await Promise.all([getLadderRequirementEvidence(sessionId), getLadderSteps(sessionId)]);
  const state: LadderState = {
    requested: evidence.required,
    requirementDelivered: evidence.delivered,
    judgement: await judgeStoredLadder(sessionId, steps),
  };
  if (ladderOwed(state)) noteLadderOwed(sessionId);
  else clearLadderOwed(sessionId);
  return state;
}

/** Longest the end_session guard waits for a score that is on its way. Under
 *  the tool's own time limit (toolTimeouts), and no safety action waits on it. */
export const ANSWER_WAIT_MS = 1_500;
const ANSWER_POLL_MS = 250;

/**
 * The participant's "no" is logged and its score is still on the way: read
 * again until it lands, for at most `waitMs`. Returns the last state read (a
 * read that fails changes nothing). Never throws.
 */
export async function awaitIdeationAnswer(
  sessionId: string,
  state: LadderState,
  waitMs: number = ANSWER_WAIT_MS,
  pollMs: number = ANSWER_POLL_MS,
): Promise<LadderState> {
  const deadline = Date.now() + waitMs;
  let latest = state;
  while (latest.judgement.ideationNo === 'pending' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, pollMs));
    try {
      const left = Math.max(pollMs, deadline - Date.now());
      latest = await withReadDeadline(readLadderState(sessionId), 'ladder answer', left);
    } catch {
      // The state already read stands: not complete.
    }
  }
  return latest;
}

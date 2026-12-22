// What a session's risk ladder looks like on record, for the places that act
// on it or write it down (harness PRD row 19, ai-therapist-496): the
// end_session guard (toolRegistry refuseCrisisEnd) and the ending record
// (sessionEnding.service). The rule itself is utils/riskLadder.ts.
import { getLadderRequirementEvidence, getLadderSteps } from '../db/harnessState.queries.js';
import { judgeLadder, type LadderJudgement } from '../utils/riskLadder.js';

export interface LadderState {
  /** The crisis pipeline required the ladder in this session (its
   *  `risk_check_required` rows; written whether or not the requirement
   *  reached the model). */
  required: boolean;
  /** At least one requirement is recorded as delivered. */
  requirementDelivered: boolean;
  judgement: LadderJudgement;
}

/** Read and judge. THROWS when either read fails: the caller decides what an
 *  unknown ladder means (it is never "complete"). */
export async function readLadderState(sessionId: string): Promise<LadderState> {
  const [evidence, steps] = await Promise.all([getLadderRequirementEvidence(sessionId), getLadderSteps(sessionId)]);
  return { required: evidence.required, requirementDelivered: evidence.delivered, judgement: judgeLadder(steps) };
}

/** A required ladder that is not complete: the fact the guard refuses on and
 *  the ending record states. */
export function ladderOwed(state: LadderState): boolean {
  return state.required && state.judgement.status !== 'complete';
}

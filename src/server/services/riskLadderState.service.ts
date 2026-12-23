// What a session's risk ladder looks like on record, for the places that act
// on it or write it down (harness PRD row 19, ai-therapist-496): the
// end_session guard (toolRegistry refuseCrisisEnd) and the ending record
// (sessionSafetyDebts.service). The rule itself is utils/riskLadder.ts.
import { getLadderRequirementEvidence, getLadderSteps } from '../db/harnessState.queries.js';
import { judgeLadder, type LadderJudgement } from '../utils/riskLadder.js';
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

/** Read and judge. THROWS when either read fails: the caller decides what an
 *  unknown ladder means. A successful read is remembered in this process
 *  (utils/ladderRequirementMemory), which is what the guard falls back on
 *  when a later read fails. */
export async function readLadderState(sessionId: string): Promise<LadderState> {
  const [evidence, steps] = await Promise.all([getLadderRequirementEvidence(sessionId), getLadderSteps(sessionId)]);
  const state: LadderState = {
    requested: evidence.required,
    requirementDelivered: evidence.delivered,
    judgement: judgeLadder(steps),
  };
  if (ladderOwed(state)) noteLadderOwed(sessionId);
  else clearLadderOwed(sessionId);
  return state;
}

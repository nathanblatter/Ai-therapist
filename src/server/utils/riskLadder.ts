// Is the structured risk-check ladder complete? Decided by code from the
// stored steps (harness PRD row 19, ai-therapist-496). Pure: no database, no
// model, no wording.
//
// THE STEP LIST IS THE ONE THE CODE ALREADY GIVES THE MODEL. Nothing here adds
// a clinical step:
//   - the ladder requirement (crisisIntervention RISK_CHECK_REQUIRED_GUIDANCE,
//     sent when a turn reaches the configured score at medium OR high) says
//     "Continue one rung at a time on later turns (ideation, plan, means,
//     timeframe, intent)";
//   - db/riskCheck.queries RISK_CHECK_LADDER_ORDER is that list, and the admin
//     panel has always called a ladder "completed" once `intent`, the last
//     rung, is logged;
//   - the high protocol (SAFETY_PROTOCOL_GUIDANCE) makes every rung after the
//     first conditional: "(2) if yes, ask whether they have thought about
//     how"; and the run_risk_check tool says how a "no" is stored: "log it
//     with risk_band none or low ... an assessment was done and came back
//     clear".
//
// THE RULE
//   complete   the five rungs are on record IN ORDER (each rung logged after
//              the rung before it; a rung may be logged again, and
//              protective_factors may appear anywhere: it is a counterweight,
//              not a rung), or
//              the latest ideation answer is logged none or low: the "if yes"
//              did not hold, the ladder came back clear and the later rungs
//              are not owed.
//   incomplete at least one step is on record and neither holds.
//   not_started no step is on record.
// `protective_factors` alone is not a rung: a ladder with only that is
// not_started. The same list is required at medium and at high (the
// requirement steer is the same text at both).
import type { RiskBand, RiskCheckStep } from '../db/riskCheck.queries.js';

/** The rungs, in the order they must be on record. Kept equal to
 *  db/riskCheck.queries RISK_CHECK_LADDER_ORDER by utils/riskLadder.test.ts
 *  (not imported: that module opens the database pool). */
export const LADDER_REQUIRED_STEPS: readonly RiskCheckStep[] = ['ideation', 'plan', 'means', 'timeframe', 'intent'];

/** The bands the run_risk_check tool tells the model to log a "no" with. */
const CLEAR_BANDS: ReadonlySet<RiskBand> = new Set<RiskBand>(['none', 'low']);

export type LadderStatus = 'not_started' | 'incomplete' | 'complete';

export interface LadderJudgement {
  status: LadderStatus;
  /** Why it is complete; null otherwise. */
  basis: 'all_rungs_in_order' | 'clear_at_ideation' | null;
  /** The rungs still owed, in order. Empty when complete. */
  missing: RiskCheckStep[];
  /** The next rung owed; null when complete. */
  next: RiskCheckStep | null;
  /** A rung was logged before the rung it follows (it does not count until
   *  it is logged again in its place). */
  outOfOrder: boolean;
  /** Core rungs on record, however ordered. */
  stepsLogged: number;
}

export interface LadderStepLike {
  step: string;
  risk_band: string;
}

/**
 * Judge a session's ladder from its stored steps, oldest first (the order
 * getRiskCheckSteps returns). Never throws; an unknown step name is ignored.
 */
export function judgeLadder(steps: readonly LadderStepLike[]): LadderJudgement {
  const core = steps.filter((s) => (LADDER_REQUIRED_STEPS as readonly string[]).includes(s.step));
  if (core.length === 0) {
    return {
      status: 'not_started',
      basis: null,
      missing: [...LADDER_REQUIRED_STEPS],
      next: LADDER_REQUIRED_STEPS[0],
      outOfOrder: false,
      stepsLogged: 0,
    };
  }

  // The required rungs as a subsequence of what is on record.
  let reached = 0;
  let outOfOrder = false;
  for (const s of core) {
    const idx = LADDER_REQUIRED_STEPS.indexOf(s.step as RiskCheckStep);
    if (idx === reached) reached += 1;
    else if (idx > reached) outOfOrder = true;
  }
  if (reached === LADDER_REQUIRED_STEPS.length) {
    return {
      status: 'complete',
      basis: 'all_rungs_in_order',
      missing: [],
      next: null,
      outOfOrder,
      stepsLogged: core.length,
    };
  }

  // "(2) if yes": the latest ideation answer decides whether the rest is owed.
  let latestIdeation: LadderStepLike | null = null;
  for (const s of core) if (s.step === 'ideation') latestIdeation = s;
  if (latestIdeation && CLEAR_BANDS.has(latestIdeation.risk_band as RiskBand)) {
    return {
      status: 'complete',
      basis: 'clear_at_ideation',
      missing: [],
      next: null,
      outOfOrder,
      stepsLogged: core.length,
    };
  }

  const missing = LADDER_REQUIRED_STEPS.slice(reached);
  return { status: 'incomplete', basis: null, missing, next: missing[0] ?? null, outOfOrder, stepsLogged: core.length };
}

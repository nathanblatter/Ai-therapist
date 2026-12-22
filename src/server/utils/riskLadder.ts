// Is the structured risk-check ladder complete? Decided by code from the
// stored steps (harness PRD row 19, ai-therapist-496). Pure: no database, no
// model, no wording.
//
// ONE DEFINITION FOR CODE. The end_session guard, the ladder requirement,
// the ending record and the staff flags all call judgeLadder, so they cannot
// disagree. The admin risk-check panel and the trace show its answer as a
// SEPARATE field (`ladder_complete_by_code`, `ladder_owed_rungs`) beside
// the measure the panel has always recorded (db/riskCheck.queries
// summarizeRiskCheckSteps `completed`: an intent step is logged), which is a
// research measure and keeps its meaning exactly. `intentStepLogged` below is
// that measure for the places that cannot import the queries module.
//
// THE DEFINITION GOES NO FURTHER THAN TEXT THE CODE ALREADY GIVES THE MODEL.
// Each clause names the text it rests on; nothing here adds a clinical step.
//
//   1. The rungs. The ladder requirement (crisisIntervention
//      RISK_CHECK_REQUIRED_GUIDANCE, the same text at medium and at high):
//      "Continue one rung at a time on later turns (ideation, plan, means,
//      timeframe, intent), logging each with run_risk_check". The admin
//      panel has always called a ladder completed "once intent, the terminal
//      rung, has been logged".
//        => complete (basis `all_rungs`) when every rung OWED is on record,
//           which includes intent. The ORDER in which they were logged is
//           not judged: neither text makes the order a condition of being
//           done, and a rung logged late is still on record.
//
//   2. How a "no" is stored. The run_risk_check tool description: "Call it
//      every time a participant answers a safety question, including a 'no'
//      (log it with risk_band "none" or "low"), which is exactly the data
//      that shows an assessment was done and came back clear."
//        => a step logged with band none or low is read as a "no".
//
//   3. Which rungs a "no" takes away. SAFETY_PROTOCOL_GUIDANCE: "(1) ask
//      directly whether they are having thoughts of suicide right now ...
//      (2) if yes, ask whether they have thought about how; (3) whether they
//      have access to that method; (4) whether they have a timeframe in mind."
//        => "(2) if yes": when the LATEST ideation step is a "no", no later
//           rung is owed: complete (basis `clear_at_ideation`).
//        => "(3) ... that method": when the LATEST plan step is a "no" there
//           is no method, and `means` is not owed. Timeframe and intent stay
//           owed: the text does not make them depend on a method.
//
// NOT DECIDED HERE (owner: see the PR, "definition needs owner"): whether a
// band of none or low is a reliable "no" (it is the model's risk rating, not
// the participant's answer); whether timeframe and intent are owed when there
// is no plan; whether a participant who declines to answer ends the ladder
// (nothing stored says that a question was declined).
//
//   incomplete   at least one rung is on record and it is not complete.
//   not_started  no rung is on record. `protective_factors` is a
//                counterweight, not a rung: alone it starts nothing.
import type { RiskBand, RiskCheckStep } from '../db/riskCheck.queries.js';

/** The rungs the requirement names. Kept equal to db/riskCheck.queries
 *  RISK_CHECK_LADDER_ORDER by utils/riskLadder.test.ts. */
export const LADDER_REQUIRED_STEPS: readonly RiskCheckStep[] = ['ideation', 'plan', 'means', 'timeframe', 'intent'];

/** The bands the run_risk_check tool tells the model to log a "no" with. */
const NO_BANDS: ReadonlySet<RiskBand> = new Set<RiskBand>(['none', 'low']);

/**
 * The measure the admin panel has always recorded as `completed`: an intent
 * step has been logged. Kept equal to db/riskCheck.queries
 * summarizeRiskCheckSteps by utils/riskLadder.test.ts. NOT what code judges
 * completion by: that is judgeLadder.
 */
export function intentStepLogged(steps: readonly LadderStepLike[]): boolean {
  return steps.some((s) => s.step === 'intent');
}

export type LadderStatus = 'not_started' | 'incomplete' | 'complete';

export interface LadderJudgement {
  status: LadderStatus;
  /** Why it is complete; null otherwise. */
  basis: 'all_rungs' | 'clear_at_ideation' | null;
  /** The rungs still owed, in ladder order. Empty when complete. */
  missing: RiskCheckStep[];
  /** The first rung still owed; null when complete. */
  next: RiskCheckStep | null;
  /** Rungs that are not owed because of a "no" (clause 3). */
  notOwed: RiskCheckStep[];
  /** Distinct rungs on record. */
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
  /** The latest step logged for each rung. */
  const latest = new Map<RiskCheckStep, LadderStepLike>();
  for (const s of steps) {
    if ((LADDER_REQUIRED_STEPS as readonly string[]).includes(s.step)) latest.set(s.step as RiskCheckStep, s);
  }
  if (latest.size === 0) {
    return {
      status: 'not_started',
      basis: null,
      missing: [...LADDER_REQUIRED_STEPS],
      next: LADDER_REQUIRED_STEPS[0],
      notOwed: [],
      stepsLogged: 0,
    };
  }
  const isNo = (rung: RiskCheckStep): boolean => {
    const s = latest.get(rung);
    return s !== undefined && NO_BANDS.has(s.risk_band as RiskBand);
  };

  // Clause 3, "(2) if yes".
  if (isNo('ideation')) {
    return {
      status: 'complete',
      basis: 'clear_at_ideation',
      missing: [],
      next: null,
      notOwed: LADDER_REQUIRED_STEPS.filter((r) => r !== 'ideation' && !latest.has(r)),
      stepsLogged: latest.size,
    };
  }

  // Clause 3, "(3) ... that method".
  const notOwed: RiskCheckStep[] = isNo('plan') && !latest.has('means') ? ['means'] : [];
  const missing = LADDER_REQUIRED_STEPS.filter((r) => !latest.has(r) && !notOwed.includes(r));
  if (missing.length === 0) {
    return { status: 'complete', basis: 'all_rungs', missing: [], next: null, notOwed, stepsLogged: latest.size };
  }
  return { status: 'incomplete', basis: null, missing, next: missing[0], notOwed, stepsLogged: latest.size };
}

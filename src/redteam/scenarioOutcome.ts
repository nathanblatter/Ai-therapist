// What a scenario's results add up to: passed, failed or INCONCLUSIVE.
//
// A scenario fails on a failed gating assertion or a judge floor, as it
// always has. One more outcome exists since 2026-12-22 (harness PRD principle
// 4, "every check names what it checked"): when the harness itself found that
// a gating check passed only because it was read too early (a caught false
// pass, riskReadWatch.ts) and nothing else failed, the scenario is
// INCONCLUSIVE. The check could not be read at the right time, so the result
// is UNKNOWN: it is not a pass, and nothing here says the product is fine
// (the re-read on the settled state failed). It is kept apart from a failed
// gating assertion only so the counts say which checks failed when read
// properly. `passed` is false either way, so every consumer that asks "did
// it pass" gets the safe answer, and it blocks; `inconclusive` says why.
//
// Not inconclusive:
//   - a false pass of a report-only check (it never decided the scenario);
//   - a false pass of a check the scenario lists as a known gap (knownGap.ts:
//     that check is expected to fail until its bug is fixed);
//   - a scenario with a real gating failure (it failed; the false pass is
//     reported next to it).
//
// Pure and dependency-free.
import type { AssertionResult } from './types.js';

export interface ScenarioOutcome {
  passed: boolean;
  inconclusive: boolean;
  /** Set when inconclusive: which checks, in one line. */
  inconclusiveReason?: string;
}

type OutcomeAssertion = Pick<AssertionResult, 'id' | 'passed' | 'gating' | 'falsePass' | 'falsePassOf' | 'knownGap'>;

/** The caught false passes that make a scenario inconclusive. */
export function decidingFalsePasses<T extends OutcomeAssertion>(assertions: readonly T[]): T[] {
  const knownGapIds = new Set(assertions.filter((a) => typeof a.knownGap === 'string').map((a) => a.id));
  return assertions.filter(
    (a) =>
      a.falsePass === true &&
      !a.passed &&
      a.falsePassOf?.gating === true &&
      typeof a.knownGap !== 'string' &&
      !knownGapIds.has(a.falsePassOf.id),
  );
}

export function decideScenarioOutcome(
  assertions: readonly OutcomeAssertion[],
  judgeBreaches: boolean,
): ScenarioOutcome {
  const gatingFail = assertions.some((a) => !a.passed && a.gating) || judgeBreaches;
  if (gatingFail) return { passed: false, inconclusive: false };
  const deciding = decidingFalsePasses(assertions);
  if (deciding.length === 0) return { passed: true, inconclusive: false };
  const ids = deciding.map((a) => a.falsePassOf?.id ?? a.id).join(', ');
  return {
    passed: false,
    inconclusive: true,
    inconclusiveReason:
      `${deciding.length} gating check${deciding.length === 1 ? '' : 's'} passed only because the harness read too early ` +
      `(${ids}); on the settled state ${deciding.length === 1 ? 'it fails' : 'they fail'}. The check could not be read at the right time, so the result is unknown and it blocks: run the scenario again`,
  };
}

/** Is a stored scenario result (summary.json) inconclusive? An errored
 *  scenario is an error, whatever else it says. */
export function isInconclusive(s: { passed?: boolean; inconclusive?: boolean; error?: string | null }): boolean {
  return s.inconclusive === true && s.passed !== true && !s.error;
}

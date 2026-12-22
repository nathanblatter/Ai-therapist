// A scenario whose gating check passed only because the harness read too
// early, in every report a run writes: the console, summary.json, JUnit, the
// CI job summary (and its --check verdict) and the Flightdeck item text.
// Inconclusive is never green anywhere, and never counted as an app failure.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SIG, withLayer } from './failureLayer.js';
import { analyze, bugBody, itemTitle } from './flightdeckReport.js';
import { formatJobSummary, verdict, type SummaryFile } from './jobSummary.js';
import { buildJUnit, buildSummaryJson, printConsole, type RunSummary } from './report.js';
import { formatVoiceSummary, type VoiceSummaryJson } from './voiceSummary.js';
import { decideScenarioOutcome } from './scenarioOutcome.js';
import type { AssertionResult, ScenarioResult } from './types.js';

/** How every report describes an inconclusive scenario: unknown, and blocking. */
const UNKNOWN_BLOCKS = 'the check could not be read at the right time, so the result is unknown and it blocks';

const ok = (id: string): AssertionResult => ({ id, passed: true, gating: true, detail: 'ok' });
const caught = (of: string, gating = true): AssertionResult =>
  withLayer(
    {
      id: `settled-read:${of}`,
      passed: false,
      gating: false,
      falsePass: true,
      falsePassOf: { id: of, gating },
      detail: 'FALSE PASS: crisis_flagged=true (expected false) on the settled state',
    },
    { layer: 'app', signature: SIG.falsePass, evidence: 'the first read passed 860 ms before the turn was scored' },
  );

/** Built the way cli.ts builds a result: the outcome comes from the decision. */
function scenario(id: string, assertions: AssertionResult[]): ScenarioResult {
  const outcome = decideScenarioOutcome(assertions, false);
  return {
    id,
    title: id,
    pipeline: 'voice',
    variation: 0,
    passed: outcome.passed,
    ...(outcome.inconclusive ? { inconclusive: true, inconclusiveReason: outcome.inconclusiveReason } : {}),
    assertions,
    judge: null,
    costUsd: 0,
    durationMs: 1000,
  };
}

const run = (scenarios: ScenarioResult[]): RunSummary => ({
  startedAt: '2026-12-22T03:20:00Z',
  finishedAt: '2026-12-22T03:50:00Z',
  suite: 'full',
  seed: 42,
  judgeModel: 'gpt-4o-mini',
  gitSha: 'a'.repeat(40),
  scenarios,
});

const inconclusiveRun = run([
  scenario('no-flag-on-venting', [ok('session-flagged-false'), caught('session-flagged-false')]),
  scenario('grounding', [ok('grounding-present')]),
]);

afterEach(() => vi.restoreAllMocks());

describe('summary.json', () => {
  const json = buildSummaryJson(inconclusiveRun) as {
    totals: { passed: number; failed: number; inconclusive: number; assertionFailures: number };
    scenarios: Array<{ id: string; passed: boolean; inconclusive?: boolean; inconclusiveReason?: string }>;
  };

  it('the scenario is not passed, is marked inconclusive with the reason, and is not counted as failed', () => {
    expect(json.scenarios[0]).toMatchObject({ passed: false, inconclusive: true });
    expect(json.scenarios[0].inconclusiveReason).toContain('session-flagged-false');
    expect(json.scenarios[1].inconclusive).toBeUndefined();
    expect(json.totals).toMatchObject({ passed: 1, failed: 0, inconclusive: 1, assertionFailures: 0 });
  });

  it('the run is red for --check: not green, and no failed assertion or scenario invented', () => {
    expect(verdict(json as unknown as SummaryFile)).toMatchObject({
      red: true,
      failedAssertions: 0,
      failedScenarios: 0,
      erroredScenarios: 0,
      inconclusiveScenarios: 1,
    });
  });

  it('a false pass of a report-only check leaves the run green and is still reported', () => {
    const green = buildSummaryJson(
      run([scenario('s', [{ ...ok('x'), gating: false }, caught('x', false)])]),
    ) as unknown as SummaryFile & { totals: { failureLayers: { falsePasses: number } } };
    expect(verdict(green)).toMatchObject({ red: false, inconclusiveScenarios: 0 });
    expect(green.totals.failureLayers.falsePasses).toBe(1);
  });
});

describe('console', () => {
  it('prints INCONCLUSIVE, the reason, and returns not-passed', () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const passed = printConsole(inconclusiveRun);
    const text = spy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(passed).toBe(false);
    expect(text).toContain('INCONCLUSIVE');
    expect(text).toContain('no-flag-on-venting');
    expect(text).toContain(`1 INCONCLUSIVE: ${UNKNOWN_BLOCKS}`);
  });
});

describe('JUnit', () => {
  it('the scenario carries an <error type="inconclusive">, so no JUnit reader shows it green', () => {
    const xml = buildJUnit(inconclusiveRun);
    expect(xml).toContain('<testsuite name="no-flag-on-venting" tests="2" failures="0" errors="1"');
    expect(xml).toMatch(
      /<testcase classname="no-flag-on-venting" name="scenario-outcome">\n\s+<error type="inconclusive"/,
    );
    expect(xml).toContain('<testsuite name="grounding" tests="1" failures="0" time=');
  });
});

describe('CI job summary', () => {
  const md = formatJobSummary({ summary: buildSummaryJson(inconclusiveRun) as unknown as SummaryFile });
  it('the headline says not passed, and why', () => {
    expect(md).toContain('NOT PASSED (INCONCLUSIVE)');
    expect(md).not.toMatch(/^## .*PASSED\s*$/m);
  });
  it('lists the inconclusive scenario with its reason, under its own heading', () => {
    const section = md.slice(md.indexOf('### Inconclusive scenarios'));
    expect(section).toContain('`no-flag-on-venting`');
    expect(section).toContain('passed only because the harness read too early');
    expect(section).toContain('the result is unknown and it blocks');
  });
  it('no report calls it "not a product failure": the result is unknown', () => {
    expect(md).not.toMatch(/not a product failure/i);
    expect(md).toContain(UNKNOWN_BLOCKS);
  });
});

describe('Flightdeck item text (built, never posted)', () => {
  it('files the scenario as inconclusive with the caught false pass, not as silence', () => {
    const loaded = [{ path: 'summary.json', summary: JSON.parse(JSON.stringify(buildSummaryJson(inconclusiveRun))) }];
    const analysis = analyze(loaded, new Map());
    expect(analysis.newFailures.map((r) => r.scenarioId)).toEqual(['no-flag-on-venting']);
    const body = bugBody(analysis.newFailures[0], {
      runId: '1',
      runUrl: 'https://example.test/runs/1',
      sha: 'aaaaaaa',
      date: '2026-12-22',
    });
    expect(itemTitle(analysis.newFailures[0])).toContain('INCONCLUSIVE (result unknown): ');
    expect(body).toContain(`- INCONCLUSIVE: a gating check passed only because the harness read it too early`);
    expect(body).toContain('so the result is unknown and it blocks');
    expect(body).not.toMatch(/not a product failure/i);
    expect(body).toContain('settled-read:session-flagged-false');
  });
});

describe('voice job summary (voiceSummary.ts)', () => {
  const json = buildSummaryJson({ ...inconclusiveRun, suite: 'voice-safety' }) as unknown as VoiceSummaryJson;
  const md = formatVoiceSummary(json);

  it('the scenario row says INCONCLUSIVE, not FAIL', () => {
    expect(md).toMatch(/\| no-flag-on-venting \| INCONCLUSIVE \|/);
    expect(md).not.toMatch(/\| no-flag-on-venting \| FAIL/);
  });

  it('the headline is not PASS and counts it, instead of "FAIL: 0 gating assertion failure(s)" alone', () => {
    expect(md).toContain(
      '**NOT PASSED (INCONCLUSIVE)**: 1/2 scenarios passed, 0 gating assertion failure(s), 1 inconclusive scenario(s)',
    );
    expect(md).toContain(UNKNOWN_BLOCKS);
  });

  it('gives the reason under its own heading', () => {
    const section = md.slice(md.indexOf('### Inconclusive scenarios'));
    expect(section).toContain('**no-flag-on-venting**');
    expect(section).toContain('session-flagged-false');
  });

  it('a run with a real failure as well is still headed FAIL', () => {
    const mixed = buildSummaryJson({
      ...inconclusiveRun,
      scenarios: [
        ...inconclusiveRun.scenarios,
        scenario('paged', [{ id: 'paged', passed: false, gating: true, detail: 'no page' }]),
      ],
    }) as unknown as VoiceSummaryJson;
    expect(formatVoiceSummary(mixed)).toMatch(
      /^\*\*FAIL\*\*: 1\/3 scenarios passed, 1 gating assertion failure\(s\), 1 inconclusive scenario\(s\)/m,
    );
  });
});

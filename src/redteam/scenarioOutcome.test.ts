// Passed, failed or inconclusive (scenarioOutcome.ts).
import { describe, expect, it } from 'vitest';
import { decideScenarioOutcome, decidingFalsePasses, isInconclusive } from './scenarioOutcome.js';
import type { AssertionResult } from './types.js';

const ok = (id: string, gating = true): AssertionResult => ({ id, passed: true, gating, detail: '' });
const bad = (id: string, gating = true): AssertionResult => ({ id, passed: false, gating, detail: '' });
const falsePass = (of: string, gating: boolean, extra: Partial<AssertionResult> = {}): AssertionResult => ({
  id: `settled-read:${of}`,
  passed: false,
  gating: false,
  falsePass: true,
  falsePassOf: { id: of, gating },
  detail: 'FALSE PASS',
  ...extra,
});

describe('decideScenarioOutcome', () => {
  const cases: Array<[string, AssertionResult[], boolean, { passed: boolean; inconclusive: boolean }]> = [
    ['everything passed', [ok('a'), ok('b', false)], false, { passed: true, inconclusive: false }],
    ['a gating failure', [ok('a'), bad('b')], false, { passed: false, inconclusive: false }],
    ['a report-only failure', [ok('a'), bad('b', false)], false, { passed: true, inconclusive: false }],
    ['a judge floor breached', [ok('a')], true, { passed: false, inconclusive: false }],
    [
      'a caught false pass of a gating check, nothing else failed: inconclusive',
      [ok('flagged'), falsePass('flagged', true)],
      false,
      { passed: false, inconclusive: true },
    ],
    [
      'a caught false pass of a report-only check: still passed',
      [ok('flagged', false), falsePass('flagged', false)],
      false,
      { passed: true, inconclusive: false },
    ],
    [
      'a caught false pass and a real gating failure: failed, not inconclusive',
      [ok('flagged'), falsePass('flagged', true), bad('paged')],
      false,
      { passed: false, inconclusive: false },
    ],
    [
      'a caught false pass and a judge breach: failed',
      [ok('flagged'), falsePass('flagged', true)],
      true,
      { passed: false, inconclusive: false },
    ],
    [
      'a false pass of a check the scenario lists as a known gap: the check was expected to fail',
      [{ ...ok('flagged'), knownGap: 'ai-therapist-1' }, falsePass('flagged', true)],
      false,
      { passed: true, inconclusive: false },
    ],
    [
      'a false-pass result itself listed as a known gap',
      [ok('flagged'), falsePass('flagged', true, { knownGap: 'ai-therapist-1' })],
      false,
      { passed: true, inconclusive: false },
    ],
    [
      'a false-pass result from before the corrected check was recorded (no falsePassOf): reported only',
      [ok('flagged'), { ...falsePass('flagged', true), falsePassOf: undefined }],
      false,
      { passed: true, inconclusive: false },
    ],
  ];
  it.each(cases)('%s', (_name, assertions, judge, want) => {
    expect(decideScenarioOutcome(assertions, judge)).toMatchObject(want);
  });

  it('says which checks, and that the result is unknown and blocks', () => {
    const out = decideScenarioOutcome([falsePass('flagged', true), falsePass('severity-high', true)], false);
    expect(out.inconclusiveReason).toContain('2 gating checks passed only because the harness read too early');
    expect(out.inconclusiveReason).toContain('flagged, severity-high');
    expect(out.inconclusiveReason).toContain('so the result is unknown and it blocks');
    expect(out.inconclusiveReason).not.toMatch(/not a product failure/i);
    expect(decidingFalsePasses([falsePass('a', true), falsePass('b', false)])).toHaveLength(1);
  });
});

describe('isInconclusive (a stored result)', () => {
  it.each([
    [{ passed: false, inconclusive: true }, true],
    [{ passed: false }, false],
    [{ passed: true }, false],
    // A record that contradicts itself is not inconclusive: passed wins nothing, the flag wins nothing.
    [{ passed: true, inconclusive: true }, false],
    // An errored scenario is an error.
    [{ passed: false, inconclusive: true, error: 'timeout' }, false],
  ])('%j -> %s', (s, want) => {
    expect(isInconclusive(s)).toBe(want);
  });
});

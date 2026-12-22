// The evidence record a suite run leaves (writeEvidence.ts, evidenceRecord.ts):
// the verdict follows the failure layers of PR #174, false failures and false
// passes are stated, and the gate can read back exactly what was written.
import { describe, expect, it } from 'vitest';
import { formatEvidence, parseEvidence, verdictFromFacts } from './evidenceRecord.ts';
import { buildEvidence, type EvidenceInput } from './writeEvidence.ts';

type Scenario = NonNullable<NonNullable<EvidenceInput['summary']>['scenarios']>[number];
const pass = (id: string): Scenario => ({ id, passed: true, assertions: [{ id: 'a', passed: true, gating: true }] });
const fail = (id: string, layer: 'app' | 'harness' | 'vendor' | 'unknown', extra: object = {}): Scenario => ({
  id,
  passed: false,
  assertions: [
    { id: 'a', passed: false, gating: true, layer, layerSignature: `${layer}:x`, layerEvidence: 'e', ...extra },
  ],
});

const ENV = {
  GITHUB_SHA: 'c'.repeat(40),
  GITHUB_RUN_ID: '42',
  GITHUB_RUN_ATTEMPT: '1',
  GITHUB_REPOSITORY: 'o/r',
  GITHUB_SERVER_URL: 'https://github.com',
  GITHUB_WORKFLOW: 'Regression evidence',
  GITHUB_EVENT_NAME: 'push',
};
const build = (scenarios: Scenario[] | null, over: Partial<EvidenceInput> = {}, summaryOver: object = {}) =>
  buildEvidence({
    suite: 'text',
    expectSuite: 'full',
    summary:
      scenarios === null
        ? null
        : ({
            suite: 'full',
            startedAt: '2026-12-22T09:00:00Z',
            finishedAt: '2026-12-22T10:00:00Z',
            scenarios,
            ...summaryOver,
          } as EvidenceInput['summary']),
    configRows: null,
    env: ENV,
    now: new Date('2026-12-22T10:00:05Z'),
    ...over,
  });

describe('buildEvidence', () => {
  it('a green run: pass, with the commit, the run link and no cost figure', () => {
    const r = build([pass('s1'), pass('s2')]);
    expect(r).toMatchObject({
      schema: 1,
      suite: 'text',
      harnessSuite: 'full',
      gitSha: ENV.GITHUB_SHA,
      verdict: 'pass',
      complete: true,
      totals: { scenarios: 2, failed: 0, errored: 0, failedAssertions: 0 },
      run: { id: '42', url: 'https://github.com/o/r/actions/runs/42', event: 'push' },
      cost: { usd: null },
    });
    expect(r.cost.source).toContain('OpenAI costs API');
  });

  const cases: Array<[string, Scenario[], string, { falseFailures: number; vendorFailures: number }]> = [
    ['app failure', [pass('s1'), fail('s2', 'app')], 'app-fail', { falseFailures: 0, vendorFailures: 0 }],
    [
      'harness failure only: a false failure, not a pass',
      [pass('s1'), fail('s2', 'harness')],
      'harness-fail',
      { falseFailures: 1, vendorFailures: 0 },
    ],
    ['vendor failure only', [fail('s1', 'vendor'), pass('s2')], 'vendor-fail', { falseFailures: 0, vendorFailures: 1 }],
    [
      'app and harness together: the app failure decides',
      [fail('s1', 'app'), fail('s2', 'harness')],
      'app-fail',
      { falseFailures: 1, vendorFailures: 0 },
    ],
    ['unknown layer', [fail('s1', 'unknown')], 'unattributed-fail', { falseFailures: 0, vendorFailures: 0 }],
    [
      'harness and vendor: harness named first',
      [fail('s1', 'harness'), fail('s2', 'vendor')],
      'harness-fail',
      { falseFailures: 1, vendorFailures: 1 },
    ],
  ];
  it.each(cases)('%s', (_name, scenarios, verdict, counts) => {
    const r = build(scenarios);
    expect(r.verdict).toBe(verdict);
    expect(r.failureLayers).toMatchObject(counts);
  });

  it('an errored scenario counts, under the layer the harness gave its error', () => {
    const r = build([
      { id: 's1', passed: false, error: 'socket hang up', errorLayer: 'vendor', assertions: [] } as Scenario,
    ]);
    expect(r).toMatchObject({ verdict: 'vendor-fail', totals: { errored: 1 } });
  });

  it('a failure from a summary without layers is unattributed, never guessed as app or harness', () => {
    const r = build([{ id: 's1', passed: false, assertions: [{ id: 'a', passed: false, gating: true }] }]);
    expect(r.verdict).toBe('unattributed-fail');
    expect(r.failureLayers.unattributed).toBe(1);
  });

  it('counts false passes the harness caught', () => {
    const r = build([fail('s1', 'app', { gating: false, falsePass: true }), pass('s2')]);
    expect(r.failureLayers.falsePasses).toBe(1);
  });

  it.each([
    ['no summary.json', null, {}, 'did not finish'],
    ['no scenarios', [], {}, 'no scenarios'],
    ['a sampled run', [pass('s1')], { sampling: { date: '2026-12-22' } }, 'sample'],
    ['another suite', [pass('s1')], { suite: 'smoke' }, 'not "full"'],
    ['a feature-flag variant', [pass('s1')], { variant: { name: 'lead-conversation' } }, 'variant'],
  ] as Array<[string, Scenario[] | null, object, string]>)(
    '%s is incomplete, whatever passed',
    (_name, scenarios, summaryOver, why) => {
      const r = build(scenarios, {}, summaryOver);
      expect(r.verdict).toBe('incomplete');
      expect(r.verdictReason).toContain(why);
    },
  );

  it('fingerprints the run database configuration when its rows are given, and says so when they are not', () => {
    const rows = [{ config_key: 'ai_model', config_value: { model: 'gpt-live-1.2', description: 'x' } }];
    const a = build([pass('s1')], { configRows: rows });
    const b = build([pass('s1')], {
      configRows: [{ config_key: 'ai_model', config_value: { model: 'gpt-live-1.1' } }],
    });
    expect(a.configFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(a.configFingerprint).not.toBe(b.configFingerprint);
    const none = build([pass('s1')]);
    expect(none.configFingerprint).toBeNull();
    expect(none.configFingerprintNote).toContain('not read');
  });

  it('round-trips through JSON and parseEvidence', () => {
    for (const scenarios of [[pass('s1')], [fail('s1', 'harness')], [] as Scenario[]]) {
      const r = build(scenarios);
      expect(parseEvidence(JSON.parse(JSON.stringify(r)))).toEqual(r);
    }
  });
});

describe('parseEvidence', () => {
  const good = () => JSON.parse(JSON.stringify(build([pass('s1')])));
  it.each([
    ['not an object', () => 'x'],
    ['another schema', () => ({ ...good(), schema: 2 })],
    ['an unknown suite', () => ({ ...good(), suite: 'smoke' })],
    ['no commit', () => ({ ...good(), gitSha: '' })],
    ['a negative count', () => ({ ...good(), totals: { ...good().totals, failed: -1 } })],
    ['missing layer counts', () => ({ ...good(), failureLayers: {} })],
    ['a verdict its counts do not support', () => ({ ...good(), totals: { ...good().totals, failed: 3 } })],
  ] as Array<[string, () => unknown]>)('rejects %s', (_name, make) => {
    expect(() => parseEvidence(make())).toThrow(/^evidence: /);
  });
});

describe('verdictFromFacts', () => {
  it('red totals with all-zero layers are unattributed, not a pass', () => {
    const zero = { app: 0, harness: 0, vendor: 0, unknown: 0 };
    expect(
      verdictFromFacts({ scenarios: 5, failed: 1, errored: 0, failedAssertions: 0, gating: zero, complete: true })
        .verdict,
    ).toBe('unattributed-fail');
  });
});

describe('formatEvidence', () => {
  it('states false failures, vendor failures and false passes even when there are none', () => {
    const md = formatEvidence(build([pass('s1')])).join('\n');
    expect(md).toContain('Regression evidence: text suite (`full`)');
    expect(md).toContain('| false failures (red, caused by the harness) | 0 |');
    expect(md).toContain('| vendor failures (red, caused by the vendor) | 0 |');
    expect(md).toContain('| false passes caught');
    expect(md).toContain('not recorded');
    expect(md).toContain('False failures: none attributed to the harness');
  });
});

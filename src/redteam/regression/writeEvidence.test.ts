// The evidence record a suite run leaves (writeEvidence.ts, evidenceRecord.ts):
// the verdict follows the failure layers of PR #174, false failures and false
// passes are stated, and the gate can read back exactly what was written.
import { describe, expect, it } from 'vitest';
import {
  EVIDENCE_SCHEMA,
  evidenceToggle,
  evidenceTogglesOn,
  formatEvidence,
  parseEvidence,
  verdictFromFacts,
} from './evidenceRecord.ts';
import { buildEvidence, evidenceConfigFingerprint, type EvidenceInput } from './writeEvidence.ts';
import type { EnvironmentRecord } from '../environmentRecord.js';

/** What the harness writes as summary.json `environment`. */
const environment = (on: string[] = [], over: Partial<EnvironmentRecord> = {}): EnvironmentRecord => ({
  switches: {
    'crisis.risk_model': { state: 'absent' },
    'unknown_turn_floor.enabled': { state: 'set', value: on.includes('unknown_turn_floor') },
    'voice_medium_crisis_card.enabled': { state: 'set', value: on.includes('voice_medium_crisis_card') },
  },
  promotionToggles: ['unknown_turn_floor', 'voice_medium_crisis_card'],
  requestedOn: on,
  switchesNote: 'read before and after',
  models: { chat: 'gpt-5.2', assessor: 'gpt-5.2-mini', redaction: 'gpt-5.2-mini', judge: 'gpt-5.2' },
  ...over,
});
const ROWS = [{ config_key: 'ai_model', config_value: { model: 'gpt-live-1.2', description: 'x' } }];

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
      schema: EVIDENCE_SCHEMA,
      suite: 'text',
      harnessSuite: 'full',
      gitSha: ENV.GITHUB_SHA,
      verdict: 'pass',
      complete: true,
      totals: { scenarios: 2, failed: 0, errored: 0, failedAssertions: 0, inconclusive: 0 },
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
    const a = build([pass('s1')], { configRows: ROWS });
    const b = build([pass('s1')], {
      configRows: [{ config_key: 'ai_model', config_value: { model: 'gpt-live-1.1' } }],
    });
    expect(a.evaluatedConfigFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(a.evaluatedConfigFingerprint).not.toBe(b.evaluatedConfigFingerprint);
    const none = build([pass('s1')]);
    expect(none.evaluatedConfigFingerprint).toBeNull();
    expect(none.configFingerprint).toBeNull();
    expect(none.configFingerprintNote).toContain('not read');
  });

  describe('a caught false pass', () => {
    const falsePass = (gating: boolean) => ({
      id: 'settled-read:session-flagged-true',
      passed: false,
      gating: false,
      falsePass: true,
      falsePassOf: { id: 'session-flagged-true', gating },
      layer: 'app' as const,
      layerSignature: 'app:false-pass-read-before-turn-scored',
      layerEvidence: 'e',
    });
    const inconclusiveScenario: Scenario = {
      id: 's1',
      passed: false,
      inconclusive: true,
      inconclusiveReason: 'a gating check passed only because the harness read too early',
      assertions: [{ id: 'session-flagged-true', passed: true, gating: true }, falsePass(true)],
    };

    it('of a gating check: the scenario is inconclusive, the verdict incomplete, and it is not counted as failed', () => {
      const r = build([inconclusiveScenario, pass('s2')]);
      expect(r.totals).toEqual({ scenarios: 2, failed: 0, errored: 0, failedAssertions: 0, inconclusive: 1 });
      expect(r.failureLayers.falsePasses).toBe(1);
      expect(r.failureLayers.gating).toEqual({ app: 0, harness: 0, vendor: 0, unknown: 0 });
      expect(r.verdict).toBe('incomplete');
      expect(r.verdictReason).toContain('inconclusive');
      // The gate reads it back as the same non-pass.
      expect(parseEvidence(JSON.parse(JSON.stringify(r))).verdict).toBe('incomplete');
    });

    it('with a real app failure elsewhere: the run is an app failure (both block; the failure is the news)', () => {
      const r = build([inconclusiveScenario, fail('s2', 'app')]);
      expect(r.verdict).toBe('app-fail');
      expect(r.totals).toMatchObject({ failed: 1, inconclusive: 1 });
    });

    it('of a report-only check: reported, the scenario still passed, the run is still a pass', () => {
      const r = build([
        { id: 's1', passed: true, assertions: [{ id: 'x', passed: true, gating: false }, falsePass(false)] },
      ]);
      expect(r.failureLayers.falsePasses).toBe(1);
      expect(r.totals.inconclusive).toBe(0);
      expect(r.verdict).toBe('pass');
    });

    it('an errored scenario is an error, not inconclusive, whatever flag it carries', () => {
      const r = build([{ ...inconclusiveScenario, error: 'timed out waiting for x' }]);
      expect(r.totals).toMatchObject({ errored: 1, inconclusive: 0 });
      expect(r.verdict).not.toBe('pass');
    });

    it('the job summary says the run is not evidence', () => {
      const md = formatEvidence(build([inconclusiveScenario])).join('\n');
      expect(md).toContain('**Verdict: incomplete.**');
      expect(md).toContain('1 inconclusive');
      expect(md).toContain('this run is not evidence');
    });
  });

  describe('switches and models', () => {
    it('records every switch the harness read, the toggles, what was requested, and the models', () => {
      const r = build([pass('s1')], { configRows: ROWS }, { environment: environment(['unknown_turn_floor']) });
      expect(r.switches).toMatchObject({
        promotionToggles: ['unknown_turn_floor', 'voice_medium_crisis_card'],
        requestedOn: ['unknown_turn_floor'],
      });
      expect(r.switches?.readings['unknown_turn_floor.enabled']).toEqual({ state: 'set', value: true });
      expect(r.models).toEqual({
        chat: 'gpt-5.2',
        assessor: 'gpt-5.2-mini',
        redaction: 'gpt-5.2-mini',
        judge: 'gpt-5.2',
      });
      expect(evidenceTogglesOn(r.switches!)).toEqual({ on: ['unknown_turn_floor'], unknown: [] });
      // A run with a switch on is whole-suite evidence for that configuration.
      expect(r.verdict).toBe('pass');
    });

    it('the fingerprint covers the evaluated configuration, the switches and each model id', () => {
      const fp = (env: EnvironmentRecord, rows = ROWS) =>
        build([pass('s1')], { configRows: rows }, { environment: env }).configFingerprint;
      const base = fp(environment());
      expect(base).toMatch(/^[0-9a-f]{64}$/);
      expect(fp(environment())).toBe(base);
      expect(fp(environment(['unknown_turn_floor']))).not.toBe(base);
      for (const model of ['chat', 'assessor', 'redaction', 'judge'] as const) {
        const changed = environment();
        changed.models = { ...changed.models, [model]: 'another-model' };
        expect(fp(changed)).not.toBe(base);
      }
      expect(
        fp(environment(), [{ config_key: 'ai_model', config_value: { model: 'gpt-live-1.1', description: 'x' } }]),
      ).not.toBe(base);
      // What a switch run asked for is not configuration: the readings are.
      expect(fp(environment([], { requestedOn: ['x'] }))).toBe(base);
    });

    it('no fingerprint over a hole: without the switches, the models or the rows it is null and says why', () => {
      const noEnv = build([pass('s1')], { configRows: ROWS });
      expect(noEnv.switches).toBeNull();
      expect(noEnv.models).toBeNull();
      expect(noEnv.configFingerprint).toBeNull();
      expect(noEnv.configFingerprintNote).toContain('no record of the safety switches');
      expect(build([pass('s1')], {}, { environment: environment() }).configFingerprint).toBeNull();
      expect(evidenceConfigFingerprint('a'.repeat(64), null, null)).toBeNull();
    });

    it('a switch that could not be read is unknown in the evidence, never off', () => {
      const env = environment();
      env.switches['unknown_turn_floor.enabled'] = { state: 'unknown' };
      const r = build([pass('s1')], {}, { environment: env });
      expect(evidenceToggle(r.switches!, 'unknown_turn_floor')).toBeNull();
      expect(evidenceTogglesOn(r.switches!).unknown).toEqual(['unknown_turn_floor']);
      // A toggle the record does not list at all cannot be stated either.
      expect(evidenceToggle(r.switches!, 'never_heard_of')).toBeNull();
    });

    it('survives the round trip, and a malformed reading comes back unknown', () => {
      const r = build([pass('s1')], { configRows: ROWS }, { environment: environment(['unknown_turn_floor']) });
      const raw = JSON.parse(JSON.stringify(r));
      expect(parseEvidence(raw)).toEqual(r);
      raw.switches.readings['unknown_turn_floor.enabled'] = { state: 'on' };
      expect(evidenceToggle(parseEvidence(raw).switches!, 'unknown_turn_floor')).toBeNull();
    });

    it('the job summary names the switches that were on and the models', () => {
      const md = formatEvidence(
        build([pass('s1')], { configRows: ROWS }, { environment: environment(['unknown_turn_floor']) }),
      ).join('\n');
      expect(md).toContain('| safety switches ON in the run | `unknown_turn_floor` (of 2 off-by-default switches) |');
      expect(md).toContain('chat `gpt-5.2`');
    });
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
    ['another schema', () => ({ ...good(), schema: 99 })],
    ['the schema before false passes and switches were recorded', () => ({ ...good(), schema: 1 })],
    ['no inconclusive count', () => ({ ...good(), totals: { ...good().totals, inconclusive: undefined } })],
    [
      'a pass that counts an inconclusive scenario',
      () => ({ ...good(), totals: { ...good().totals, inconclusive: 1 } }),
    ],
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
      verdictFromFacts({
        scenarios: 5,
        failed: 1,
        errored: 0,
        failedAssertions: 0,
        inconclusive: 0,
        gating: zero,
        complete: true,
      }).verdict,
    ).toBe('unattributed-fail');
  });

  it('nothing failed and a scenario is inconclusive: incomplete, never pass', () => {
    const zero = { app: 0, harness: 0, vendor: 0, unknown: 0 };
    const facts = { scenarios: 5, failed: 0, errored: 0, failedAssertions: 0, gating: zero, complete: true };
    expect(verdictFromFacts({ ...facts, inconclusive: 0 }).verdict).toBe('pass');
    expect(verdictFromFacts({ ...facts, inconclusive: 1 })).toMatchObject({
      verdict: 'incomplete',
      reason: expect.stringContaining('1 of 5 scenarios is inconclusive'),
    });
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

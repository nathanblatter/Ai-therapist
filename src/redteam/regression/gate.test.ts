// The promotion gate's decision (gate.ts) as a table, and the evidence lookup
// (gateCli.ts) against a fake GitHub and a fake git.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Git } from './classify.ts';
import {
  EVIDENCE_FILE,
  EVIDENCE_SCHEMA,
  evidenceTogglesOn,
  verdictFromFacts,
  type EvidenceRecord,
  type EvidenceSwitches,
  type LayerCounts,
} from './evidenceRecord.ts';
import {
  DECLARE_HINT,
  OVERRIDE_HINT,
  SWITCHES_NOT_VERIFIED,
  SWITCH_RUN_HINT,
  compareSwitches,
  decideGate,
  formatDecision,
  parseDeclaredSwitches,
  targetFromReadings,
  type GateInput,
  type Lookup,
  type TargetSwitches,
} from './gate.ts';
import {
  GateIoError,
  MAX_EVIDENCE_CANDIDATES,
  lookupEvidence,
  resolveTargetSwitches,
  runGate,
  isForAnotherConfiguration,
  type Gh,
} from './gateCli.ts';

const NOW = new Date('2026-12-22T12:00:00Z');
const P = 'p'.repeat(40);
const D = 'd'.repeat(40);

const TOGGLES = ['unknown_turn_floor', 'voice_medium_crisis_card', 'checkin_prompt_screen'];

/** Evidence switches: the three toggles, the named ones on, `unknown` unreadable. */
function switches(on: string[] = [], unknown: string[] = []): EvidenceSwitches {
  const readings: EvidenceSwitches['readings'] = { 'crisis.risk_model': { state: 'absent' } };
  for (const key of TOGGLES) {
    readings[`${key}.enabled`] = unknown.includes(key)
      ? { state: 'unknown' }
      : { state: 'set', value: on.includes(key) };
  }
  return { readings, promotionToggles: [...TOGGLES], requestedOn: on, inForce: null, note: '' };
}

const declared = (on: string[] = [], by = 'nathanblatter'): TargetSwitches => ({
  source: 'declared',
  environment: 'prod',
  on,
  by,
});

function record(
  over: Partial<EvidenceRecord> & { gating?: Partial<LayerCounts>; failed?: number; inconclusive?: number } = {},
): EvidenceRecord {
  const gating = { app: 0, harness: 0, vendor: 0, unknown: 0, ...(over.gating ?? {}) };
  const red = gating.app + gating.harness + gating.vendor + gating.unknown;
  const totals = {
    scenarios: 123,
    failed: over.failed ?? (red ? 1 : 0),
    errored: 0,
    failedAssertions: red,
    inconclusive: over.inconclusive ?? 0,
  };
  const complete = over.complete ?? true;
  const v = verdictFromFacts({ ...totals, gating, complete, incompleteReason: over.incompleteReason });
  return {
    schema: EVIDENCE_SCHEMA,
    suite: 'text',
    harnessSuite: 'full',
    variant: 'default',
    gitSha: P,
    configFingerprint: 'f'.repeat(64),
    configFingerprintNote: '',
    evaluatedConfigFingerprint: 'e'.repeat(64),
    switches: switches(),
    models: { chat: 'gpt-5.2', assessor: 'gpt-5.2-mini', redaction: 'gpt-5.2-mini', judge: 'gpt-5.2' },
    run: {
      id: '1',
      attempt: '1',
      url: 'https://github.com/o/r/actions/runs/1',
      workflow: 'Regression evidence',
      event: 'push',
    },
    startedAt: '2026-12-22T09:00:00Z',
    finishedAt: '2026-12-22T10:00:00Z',
    recordedAt: '2026-12-22T10:00:05Z',
    totals,
    failureLayers: {
      gating,
      falseFailures: gating.harness,
      vendorFailures: gating.vendor,
      falsePasses: 0,
      unattributed: gating.unknown,
      statement: '',
    },
    complete,
    incompleteReason: over.incompleteReason ?? null,
    verdict: v.verdict,
    verdictReason: v.reason,
    cost: { usd: null, source: 'not recorded' },
    ...Object.fromEntries(Object.entries(over).filter(([k]) => !['gating', 'failed', 'inconclusive'].includes(k))),
  } as EvidenceRecord;
}

const found = (r: EvidenceRecord): Lookup => ({ status: 'found', record: r, exactSha: r.gitSha === P });
const MODEL_BUMP = { needsText: true, needsVoice: false, reasons: ['[text] model:chat: the typed-chat model default'] };
const DOCS_ONLY = { needsText: false, needsVoice: false, reasons: [] };

const input = (over: Partial<GateInput>): GateInput => ({
  deployedSha: D,
  promotedSha: P,
  needs: MODEL_BUMP,
  evidence: {},
  override: null,
  // The promoter said: no off-by-default switch is on in prod.
  targetSwitches: declared(),
  now: NOW,
  ...over,
});

describe('decideGate', () => {
  const cases: Array<[string, Partial<GateInput>, { allowed: boolean; outcome?: string }]> = [
    ['model bump with no run: blocked', {}, { allowed: false, outcome: 'missing' }],
    [
      'model bump with an app-green run: allowed',
      { evidence: { text: found(record()) } },
      { allowed: true, outcome: 'ok' },
    ],
    [
      'model bump with a harness-failed run: blocked (a false failure is not a pass)',
      { evidence: { text: found(record({ gating: { harness: 2 } })) } },
      { allowed: false, outcome: 'harness-fail' },
    ],
    [
      'model bump with a vendor-failed run: blocked',
      { evidence: { text: found(record({ gating: { vendor: 1 } })) } },
      { allowed: false, outcome: 'vendor-fail' },
    ],
    [
      'model bump with an app-failed run: blocked',
      { evidence: { text: found(record({ gating: { app: 1, harness: 1 } })) } },
      { allowed: false, outcome: 'app-fail' },
    ],
    [
      'red and not attributed: blocked',
      { evidence: { text: found(record({ gating: { unknown: 1 } })) } },
      { allowed: false, outcome: 'unattributed-fail' },
    ],
    [
      'red with no layer counts at all (an old summary): blocked as unattributed',
      { evidence: { text: found(record({ failed: 2 })) } },
      { allowed: false, outcome: 'unattributed-fail' },
    ],
    [
      'a sampled run: blocked',
      { evidence: { text: found(record({ complete: false, incompleteReason: 'a sample' })) } },
      { allowed: false, outcome: 'incomplete' },
    ],
    [
      'a run with an inconclusive scenario (a caught false pass) and nothing failed: incomplete, blocked',
      { evidence: { text: found(record({ inconclusive: 1 })) } },
      { allowed: false, outcome: 'incomplete' },
    ],
    [
      'a passing run and nobody said which switches prod has on: blocked',
      { evidence: { text: found(record()) }, targetSwitches: null },
      { allowed: false, outcome: 'switches-unverified' },
    ],
    [
      'a passing run whose evidence does not record its switches: blocked',
      { evidence: { text: found(record({ switches: null })) } },
      { allowed: false, outcome: 'switches-unverified' },
    ],
    [
      'a passing run with every switch off, and prod declared to have one on: blocked',
      { evidence: { text: found(record()) }, targetSwitches: declared(['unknown_turn_floor']) },
      { allowed: false, outcome: 'switch-mismatch' },
    ],
    [
      'a passing run with a switch on, and prod declared to have none on: blocked',
      { evidence: { text: found(record({ switches: switches(['unknown_turn_floor']) })) } },
      { allowed: false, outcome: 'switch-mismatch' },
    ],
    [
      'a passing run with the same switch on as prod is declared to have: allowed',
      {
        evidence: { text: found(record({ switches: switches(['unknown_turn_floor']) })) },
        targetSwitches: declared(['unknown_turn_floor']),
      },
      { allowed: true, outcome: 'ok' },
    ],
    [
      'a passing run that could not read one of its own switches: blocked (unknown is not off)',
      { evidence: { text: found(record({ switches: switches([], ['voice_medium_crisis_card']) })) } },
      { allowed: false, outcome: 'switch-mismatch' },
    ],
    [
      'prod declared to have a switch the evidence never heard of: blocked',
      { evidence: { text: found(record()) }, targetSwitches: declared(['brand_new_switch']) },
      { allowed: false, outcome: 'switch-mismatch' },
    ],
    ['docs-only change: allowed without a run', { needs: DOCS_ONLY }, { allowed: true, outcome: 'not-required' }],
    [
      'expired artifact: blocked',
      { evidence: { text: { status: 'unreadable', detail: 'the artifact has expired' } } },
      { allowed: false, outcome: 'unreadable' },
    ],
    [
      'run still in progress: blocked',
      { evidence: { text: { status: 'pending', detail: 'https://x/run/9' } } },
      { allowed: false, outcome: 'pending' },
    ],
    [
      'a passing run older than the limit: stale, blocked',
      { evidence: { text: found(record({ finishedAt: '2026-12-01T10:00:00Z' })) } },
      { allowed: false, outcome: 'stale' },
    ],
    [
      'a passing run with no readable finish time: stale, blocked',
      { evidence: { text: found(record({ finishedAt: 'yesterday', recordedAt: 'x' })) } },
      { allowed: false, outcome: 'stale' },
    ],
    [
      'evidence for the other suite: blocked',
      { evidence: { text: found(record({ suite: 'voice' })) } },
      { allowed: false, outcome: 'unreadable' },
    ],
  ];
  it.each(cases)('%s', (_name, over, want) => {
    const d = decideGate(input(over));
    expect(d.allowed).toBe(want.allowed);
    expect(d.overridden).toBe(false);
    expect(d.suites.find((s) => s.suite === 'text')?.outcome).toBe(want.outcome);
    const md = formatDecision(d);
    // Every blocked decision says how to override; an allowed one does not.
    expect(md.includes(OVERRIDE_HINT)).toBe(!want.allowed);
  });

  it('needs both suites: one green run is not enough', () => {
    const d = decideGate(
      input({ needs: { needsText: true, needsVoice: true, reasons: ['x'] }, evidence: { text: found(record()) } }),
    );
    expect(d.allowed).toBe(false);
    expect(d.suites.map((s) => s.outcome)).toEqual(['ok', 'missing']);
  });

  it('evidence from an equivalent commit counts and is named', () => {
    const other = 'e'.repeat(40);
    const d = decideGate(
      input({ evidence: { text: { status: 'found', record: record({ gitSha: other }), exactSha: false } } }),
    );
    expect(d.allowed).toBe(true);
    expect(d.suites[0].message).toContain('eeeeeee, which differs in nothing this suite covers');
  });

  it('the gate could not finish: blocked, with the override hint', () => {
    const d = decideGate(input({ needs: null, error: 'gh api failed: HTTP 503' }));
    expect(d.allowed).toBe(false);
    expect(d.suites).toEqual([]);
    const md = formatDecision(d);
    expect(md).toContain('BLOCKED (the gate could not finish');
    expect(md).toContain('HTTP 503');
    expect(md).toContain(OVERRIDE_HINT);
  });

  it('needs unknown without an error is still blocked', () => {
    expect(decideGate(input({ needs: null })).allowed).toBe(false);
  });

  describe('override', () => {
    const override = {
      reason: 'vendor outage, voice suite cannot run; rolling back the 1.2 bump',
      actor: 'nathanblatter',
    };

    it('allows a blocked promotion and records who, why and what was waived', () => {
      const d = decideGate(input({ override }));
      expect(d.allowed).toBe(true);
      expect(d.blockedByEvidence).toBe(true);
      expect(d.overridden).toBe(true);
      expect(d.override).toMatchObject({ actor: 'nathanblatter', reason: override.reason });
      expect(d.override?.waived).toEqual([expect.stringContaining('text: no regression run is attached')]);
      const md = formatDecision(d);
      expect(md).toContain('ALLOWED BY OWNER OVERRIDE');
      expect(md).toContain('**nathanblatter** overrode the regression gate');
      expect(md).toContain(override.reason);
      expect(md).toContain('What the override waived');
    });

    it('allows when the gate itself could not finish, and says that is what was waived', () => {
      const d = decideGate(input({ needs: null, error: 'artifact download failed', override }));
      expect(d.allowed).toBe(true);
      expect(d.override?.waived).toEqual(['the gate could not finish: artifact download failed']);
    });

    it('is not recorded as an override when nothing needed overriding', () => {
      const d = decideGate(input({ evidence: { text: found(record()) }, override }));
      expect(d).toMatchObject({ allowed: true, overridden: false, override: null, overrideUnused: true });
      expect(formatDecision(d)).toContain('nothing needed overriding');
    });

    it.each(['', '   ', 'ship it'])('a blank or too-short reason (%j) is not an override', (reason) => {
      const d = decideGate(input({ override: { reason, actor: 'nathanblatter' } }));
      expect(d.allowed).toBe(false);
      expect(d.overridden).toBe(false);
    });

    it('says so when a reason was given but too short', () => {
      const d = decideGate(input({ override: { reason: 'ship it', actor: 'x' } }));
      expect(formatDecision(d)).toContain('shorter than 10 characters');
    });
  });

  it('the summary states false failures, vendor failures and false passes for the evidence it used', () => {
    const r = record();
    r.failureLayers.falsePasses = 2;
    const md = formatDecision(decideGate(input({ evidence: { text: found(r) } })));
    expect(md).toContain('False failures (harness): 0');
    expect(md).toContain('Vendor failures: 0');
    expect(md).toContain('False passes caught: 2');
  });
});

describe('lookupEvidence and runGate (fake GitHub, fake git)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-test-'));
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  interface FakeRun {
    id: number;
    head_sha: string;
    status?: string;
    created_at: string;
    artifacts?: Array<{ name: string; expired: boolean }>;
    evidence?: unknown;
    workflow?: string;
    branch?: string;
  }
  /** files changed between a commit and P, by commit. */
  const fakeGit =
    (diffs: Record<string, string[]>): Git =>
    (args) => {
      if (args[0] === 'rev-parse') {
        const sha = args[args.length - 1].replace('^{commit}', '');
        if (sha !== P && sha !== D && !(sha in diffs)) throw new Error('unknown commit');
        return sha + '\n';
      }
      if (args[0] === 'diff') return (diffs[args[3]] ?? []).join('\n');
      if (args[0] === 'show') throw new Error('no such path');
      throw new Error(`unexpected git ${args.join(' ')}`);
    };
  const fakeGh =
    (runs: FakeRun[], opts: { deployed?: string | null; fail?: RegExp } = {}): Gh =>
    (args) => {
      const joined = args.join(' ');
      if (opts.fail?.test(joined)) throw new GateIoError(`gh ${joined} failed: HTTP 503`);
      if (args[0] === 'api' && args[1].includes('/workflows/deploy-prod.yml/runs')) {
        return JSON.stringify({ workflow_runs: opts.deployed === null ? [] : [{ head_sha: opts.deployed ?? D }] });
      }
      if (args[0] === 'api' && args[1].includes('/workflows/')) {
        const wf = /workflows\/([^/]+)\/runs/.exec(args[1])?.[1];
        return JSON.stringify({
          workflow_runs: runs
            .filter((r) => (r.workflow ?? 'regression.yml') === wf)
            .map((r) => ({
              ...r,
              status: r.status ?? 'completed',
              conclusion: 'success',
              event: 'push',
              html_url: `https://gh/runs/${r.id}`,
            })),
        });
      }
      if (args[0] === 'api' && args[1].includes('/actions/artifacts?name=')) {
        const name = /name=([^&]+)/.exec(args[1])?.[1];
        return JSON.stringify({
          artifacts: runs.flatMap((r) =>
            (r.artifacts ?? [])
              .filter((a) => a.name === name)
              .map((a) => ({
                ...a,
                created_at: r.created_at,
                workflow_run: { id: r.id, head_branch: r.branch ?? 'main', head_sha: r.head_sha },
              })),
          ),
        });
      }
      if (args[0] === 'api' && /\/actions\/runs\/\d+$/.test(args[1])) {
        const run = runs.find((r) => r.id === Number(args[1].split('/').pop()));
        return JSON.stringify({
          path: `.github/workflows/${run?.workflow ?? 'regression.yml'}`,
          html_url: `https://gh/runs/${run?.id}`,
        });
      }
      if (args[0] === 'run' && args[1] === 'download') {
        const run = runs.find((r) => r.id === Number(args[2]));
        const dir = args[args.indexOf('--dir') + 1];
        if (run?.evidence === undefined) throw new GateIoError('gh run download failed: no artifact');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(
          path.join(dir, EVIDENCE_FILE),
          typeof run.evidence === 'string' ? run.evidence : JSON.stringify(run.evidence),
        );
        return '';
      }
      throw new Error(`unexpected gh ${joined}`);
    };
  const TEXT_ART = [{ name: 'regression-evidence-text', expired: false }];
  const deps = (gh: Gh, git: Git) => ({ gh, git, repo: 'o/r', tmpDir: tmp });
  const A = 'a'.repeat(40);
  const B = 'b'.repeat(40);

  it('finds a passing run of the promoted commit', () => {
    const gh = fakeGh([
      { id: 1, head_sha: P, created_at: '2026-12-22T09:00:00Z', artifacts: TEXT_ART, evidence: record() },
    ]);
    expect(lookupEvidence(deps(gh, fakeGit({})), 'text', P)).toMatchObject({ status: 'found', exactSha: true });
  });

  it('accepts a run of another commit only when nothing the suite covers differs', () => {
    const runs: FakeRun[] = [
      // Newest: differs from P in crisis code, so it does not count for text.
      { id: 3, head_sha: B, created_at: '2026-12-22T11:00:00Z', artifacts: TEXT_ART, evidence: record({ gitSha: B }) },
      // Older: differs from P in docs only.
      { id: 2, head_sha: A, created_at: '2026-12-22T10:00:00Z', artifacts: TEXT_ART, evidence: record({ gitSha: A }) },
    ];
    const git = fakeGit({ [A]: ['docs/redteam.md'], [B]: ['src/server/services/crisisPipeline.service.ts'] });
    const got = lookupEvidence(deps(fakeGh(runs), git), 'text', P);
    expect(got).toMatchObject({ status: 'found', exactSha: false });
    expect(got.status === 'found' && got.record.gitSha).toBe(A);
  });

  it('the newest covering run decides, even when an older one passed', () => {
    const runs: FakeRun[] = [
      {
        id: 5,
        head_sha: P,
        created_at: '2026-12-22T11:00:00Z',
        artifacts: TEXT_ART,
        evidence: record({ gating: { app: 1 } }),
      },
      { id: 4, head_sha: P, created_at: '2026-12-22T08:00:00Z', artifacts: TEXT_ART, evidence: record() },
    ];
    const got = lookupEvidence(deps(fakeGh(runs), fakeGit({})), 'text', P);
    expect(got.status === 'found' && got.record.verdict).toBe('app-fail');
  });

  it('an expired artifact is unreadable, not a pass and not a silent skip', () => {
    const gh = fakeGh([
      {
        id: 1,
        head_sha: P,
        created_at: '2026-12-01T09:00:00Z',
        artifacts: [{ name: 'regression-evidence-text', expired: true }],
      },
    ]);
    expect(lookupEvidence(deps(gh, fakeGit({})), 'text', P)).toMatchObject({
      status: 'unreadable',
      detail: expect.stringContaining('expired'),
    });
  });

  it('a malformed evidence file, or one naming another commit, is unreadable', () => {
    for (const evidence of ['{not json', { schema: 99 }, record({ gitSha: A })]) {
      const gh = fakeGh([{ id: 1, head_sha: P, created_at: '2026-12-22T09:00:00Z', artifacts: TEXT_ART, evidence }]);
      expect(lookupEvidence(deps(gh, fakeGit({})), 'text', P).status).toBe('unreadable');
    }
  });

  it('a record whose verdict word does not follow from its counts is unreadable', () => {
    const forged = { ...record({ gating: { app: 3 } }), verdict: 'pass' };
    const gh = fakeGh([
      { id: 1, head_sha: P, created_at: '2026-12-22T09:00:00Z', artifacts: TEXT_ART, evidence: forged },
    ]);
    expect(lookupEvidence(deps(gh, fakeGit({})), 'text', P)).toMatchObject({
      status: 'unreadable',
      detail: expect.stringContaining('does not follow from its own counts'),
    });
  });

  it('a run with no evidence for this suite is passed over; none at all is missing', () => {
    const gh = fakeGh([
      {
        id: 1,
        head_sha: P,
        created_at: '2026-12-22T09:00:00Z',
        artifacts: [{ name: 'regression-evidence-voice', expired: false }],
      },
    ]);
    expect(lookupEvidence(deps(gh, fakeGit({})), 'text', P).status).toBe('missing');
  });

  it('an artifact of the right name from a branch run, or from another workflow, is not evidence', () => {
    const base = { head_sha: P, created_at: '2026-12-22T09:00:00Z', artifacts: TEXT_ART, evidence: record() };
    for (const run of [
      { id: 1, ...base, branch: 'feat/model-bump' },
      { id: 2, ...base, workflow: 'pr-verify.yml' },
      { id: 3, ...base, workflow: 'redteam-voice.yml' }, // the voice workflow cannot vouch for text
    ]) {
      expect(lookupEvidence(deps(fakeGh([run]), fakeGit({})), 'text', P).status).toBe('missing');
    }
  });

  it('plan-only runs on later commits do not hide older evidence', () => {
    // A model bump with a passing run, then many docs pushes whose regression
    // runs ended at `plan` (no artifact).
    const runs: FakeRun[] = [
      { id: 1, head_sha: A, created_at: '2026-12-10T09:00:00Z', artifacts: TEXT_ART, evidence: record({ gitSha: A }) },
      ...Array.from({ length: 40 }, (_, i) => ({
        id: 100 + i,
        head_sha: P,
        created_at: `2026-12-2${i % 2}T10:00:00Z`,
      })),
    ];
    const got = lookupEvidence(deps(fakeGh(runs), fakeGit({ [A]: ['docs/x.md'] })), 'text', P);
    expect(got).toMatchObject({ status: 'found', exactSha: false });
  });

  it('a regression run still in progress is pending', () => {
    const gh = fakeGh([{ id: 1, head_sha: P, status: 'in_progress', created_at: '2026-12-22T09:00:00Z' }]);
    expect(lookupEvidence(deps(gh, fakeGit({})), 'text', P)).toMatchObject({ status: 'pending' });
  });

  it('voice evidence may come from the weekly voice workflow', () => {
    const v = record({ suite: 'voice', harnessSuite: 'voice-safety' });
    const gh = fakeGh([
      {
        id: 7,
        head_sha: P,
        created_at: '2026-12-20T09:00:00Z',
        workflow: 'redteam-voice.yml',
        artifacts: [{ name: 'regression-evidence-voice', expired: false }],
        evidence: v,
      },
    ]);
    expect(lookupEvidence(deps(gh, fakeGit({})), 'voice', P).status).toBe('found');
    // ...and never text evidence.
    expect(lookupEvidence(deps(gh, fakeGit({})), 'text', P).status).toBe('missing');
  });

  describe('a commit with runs for more than one switch configuration', () => {
    const on = record({ switches: switches(['unknown_turn_floor']) });
    const off = record();
    const runs = (first: EvidenceRecord, second: EvidenceRecord): FakeRun[] => [
      { id: 1, head_sha: P, created_at: '2026-12-21T09:00:00Z', artifacts: TEXT_ART, evidence: first },
      { id: 2, head_sha: P, created_at: '2026-12-22T09:00:00Z', artifacts: TEXT_ART, evidence: second },
    ];
    const onOf = (l: Lookup): string[] | null => (l.status === 'found' ? l.record.switches!.requestedOn : null);

    it('the newest run whose switches match the target decides, not the newest run', () => {
      // Newest ran with the floor on; prod has nothing on: the older, switches-off run is the evidence.
      const got = lookupEvidence(deps(fakeGh(runs(off, on)), fakeGit({})), 'text', P, declared());
      expect(onOf(got)).toEqual([]);
      // And the other way round for "prod with the floor on".
      const forOn = lookupEvidence(
        deps(fakeGh(runs(on, off)), fakeGit({})),
        'text',
        P,
        declared(['unknown_turn_floor']),
      );
      expect(onOf(forOn)).toEqual(['unknown_turn_floor']);
    });

    it('a newer RED run of the same configuration still overrides an older green one', () => {
      const red = record({ gating: { app: 1 } });
      const got = lookupEvidence(deps(fakeGh(runs(off, red)), fakeGit({})), 'text', P, declared());
      expect(got.status === 'found' && got.record.verdict).toBe('app-fail');
    });

    it('no run matches: the newest is returned, and the gate reports the mismatch', () => {
      const got = lookupEvidence(
        deps(fakeGh(runs(off, off)), fakeGit({})),
        'text',
        P,
        declared(['voice_medium_crisis_card']),
      );
      expect(got.status).toBe('found');
      const d = decideGate(input({ evidence: { text: got }, targetSwitches: declared(['voice_medium_crisis_card']) }));
      expect(d.suites[0].outcome).toBe('switch-mismatch');
      expect(formatDecision(d)).toContain(SWITCH_RUN_HINT);
    });

    it('nothing declared: the newest decides, as before (and the gate then blocks on the missing statement)', () => {
      const got = lookupEvidence(deps(fakeGh(runs(off, on)), fakeGit({})), 'text', P, null);
      expect(onOf(got)).toEqual(['unknown_turn_floor']);
    });

    // Less strict than main otherwise: main lets the newest covering run decide.
    it('a newer run that died without a summary (no switch state) decides: it is not passed over for an older pass', () => {
      const died = record({
        switches: null,
        models: null,
        complete: false,
        incompleteReason: 'the harness did not finish',
      });
      expect(died.verdict).toBe('incomplete');
      const got = lookupEvidence(deps(fakeGh(runs(off, died)), fakeGit({})), 'text', P, declared());
      expect(got.status === 'found' && got.record.verdict).toBe('incomplete');
      const d = decideGate(input({ evidence: { text: got } }));
      expect(d.allowed).toBe(false);
      expect(d.suites[0].outcome).toBe('incomplete');
    });

    it('a newer run with a toggle it could not read decides: unknown is not "another configuration"', () => {
      const unknown = record({ switches: switches([], ['voice_medium_crisis_card']) });
      const got = lookupEvidence(deps(fakeGh(runs(off, unknown)), fakeGit({})), 'text', P, declared());
      expect(got.status === 'found' && evidenceTogglesOn(got.record.switches!).unknown).toEqual([
        'voice_medium_crisis_card',
      ]);
      expect(decideGate(input({ evidence: { text: got } })).allowed).toBe(false);
    });

    it.each([
      ['no switch state', record({ switches: null }), declared(), false],
      ['a toggle unknown', record({ switches: switches([], ['unknown_turn_floor']) }), declared(), false],
      [
        'a toggle unknown, others differing',
        record({ switches: switches(['checkin_prompt_screen'], ['unknown_turn_floor']) }),
        declared(),
        false,
      ],
      ['fully known and equal', record(), declared(), false],
      ['fully known and different', record({ switches: switches(['unknown_turn_floor']) }), declared(), true],
      ['nothing declared', record({ switches: switches(['unknown_turn_floor']) }), null, false],
      [
        'the target could not read one of its own toggles',
        record({ switches: switches(['unknown_turn_floor']) }),
        { source: 'read', environment: 'prod', on: [], unknown: ['honest_endings'], listed: TOGGLES, detail: 'f' },
        false,
      ],
    ] as Array<[string, EvidenceRecord, TargetSwitches | null, boolean]>)(
      'isForAnotherConfiguration: %s',
      (_n, rec, target, want) => {
        expect(isForAnotherConfiguration(rec, target)).toBe(want);
      },
    );

    it('an unreadable artifact met while looking is the answer, not skipped', () => {
      const list: FakeRun[] = [
        { id: 1, head_sha: P, created_at: '2026-12-20T09:00:00Z', artifacts: TEXT_ART, evidence: off },
        { id: 2, head_sha: P, created_at: '2026-12-21T09:00:00Z', artifacts: TEXT_ART, evidence: '{not json' },
        { id: 3, head_sha: P, created_at: '2026-12-22T09:00:00Z', artifacts: TEXT_ART, evidence: on },
      ];
      expect(lookupEvidence(deps(fakeGh(list), fakeGit({})), 'text', P, declared()).status).toBe('unreadable');
    });

    it('stops opening artifacts after the cap and falls back to the newest', () => {
      const many: FakeRun[] = Array.from({ length: MAX_EVIDENCE_CANDIDATES + 2 }, (_, i) => ({
        id: i + 1,
        head_sha: P,
        // id 1 is the oldest and the only match; it lies beyond the cap.
        created_at: `2026-12-${String(i + 1).padStart(2, '0')}T09:00:00Z`,
        artifacts: TEXT_ART,
        evidence: i === 0 ? off : on,
      }));
      const got = lookupEvidence(deps(fakeGh(many), fakeGit({})), 'text', P, declared());
      expect(onOf(got)).toEqual(['unknown_turn_floor']);
    });
  });

  it('a schema-1 record (before false passes and switches were recorded) is unreadable, with the reason', () => {
    const gh = fakeGh([
      {
        id: 1,
        head_sha: P,
        created_at: '2026-12-22T09:00:00Z',
        artifacts: TEXT_ART,
        evidence: { ...record(), schema: 1 },
      },
    ]);
    const got = lookupEvidence(deps(gh, fakeGit({})), 'text', P);
    expect(got).toMatchObject({ status: 'unreadable', detail: expect.stringContaining('run the suite again') });
  });

  it('a record that says pass while it counts an inconclusive scenario is unreadable', () => {
    const lying = { ...record(), totals: { ...record().totals, inconclusive: 1 } };
    const gh = fakeGh([
      { id: 1, head_sha: P, created_at: '2026-12-22T09:00:00Z', artifacts: TEXT_ART, evidence: lying },
    ]);
    expect(lookupEvidence(deps(gh, fakeGit({})), 'text', P)).toMatchObject({
      status: 'unreadable',
      detail: expect.stringContaining('does not follow from its own counts'),
    });
  });

  const opts = {
    repo: 'o/r',
    promoted: P,
    deployed: null,
    overrideReason: '',
    actor: 'ci',
    evidenceDir: null,
    maxAgeDays: 14,
    now: NOW,
    prodSwitchesOn: 'none',
  };
  const bump = fakeGit({ [D]: ['src/server/utils/chatModel.ts'] });

  it('runGate: model bump, passing run on the commit: allowed', () => {
    const gh = fakeGh([
      { id: 1, head_sha: P, created_at: '2026-12-22T09:00:00Z', artifacts: TEXT_ART, evidence: record() },
    ]);
    const { decision, bug } = runGate(opts, { gh, git: bump, tmpDir: tmp });
    expect(decision).toMatchObject({ allowed: true, deployedSha: D, promotedSha: P });
    expect(bug).toBe(false);
  });

  it('runGate: docs-only promotion never asks GitHub for evidence', () => {
    const gh = fakeGh([], { fail: /regression\.yml|artifacts/ });
    const { decision } = runGate(opts, { gh, git: fakeGit({ [D]: ['docs/redteam.md'] }), tmpDir: tmp });
    expect(decision.allowed).toBe(true);
  });

  it('runGate: the GitHub API is down: blocked (fail closed), not a script bug', () => {
    const { decision, bug } = runGate(opts, { gh: fakeGh([], { fail: /api/ }), git: bump, tmpDir: tmp });
    expect(decision.allowed).toBe(false);
    expect(decision.error).toContain('HTTP 503');
    expect(bug).toBe(false);
    expect(formatDecision(decision)).toContain(OVERRIDE_HINT);
  });

  it('runGate: no successful prod deploy on record: the deployed commit is unknown, blocked', () => {
    const { decision } = runGate(opts, { gh: fakeGh([], { deployed: null }), git: bump, tmpDir: tmp });
    expect(decision.allowed).toBe(false);
    expect(decision.error).toContain('deployed commit is unknown');
  });

  it('runGate: a deployed commit this checkout does not have: blocked', () => {
    const { decision } = runGate(opts, { gh: fakeGh([], { deployed: 'f'.repeat(40) }), git: bump, tmpDir: tmp });
    expect(decision.allowed).toBe(false);
  });

  it('runGate: an unexpected exception blocks too, and is flagged as a bug for the dry run', () => {
    const gh: Gh = () => {
      throw new TypeError('boom');
    };
    const { decision, bug } = runGate(opts, { gh, git: bump, tmpDir: tmp });
    expect(decision.allowed).toBe(false);
    expect(bug).toBe(true);
  });

  it('runGate: an override wins over an outage and is recorded', () => {
    const { decision } = runGate(
      { ...opts, overrideReason: 'GitHub API outage; change reviewed by hand', actor: 'nathanblatter' },
      { gh: fakeGh([], { fail: /api/ }), git: bump, tmpDir: tmp },
    );
    expect(decision).toMatchObject({ allowed: true, overridden: true });
    expect(decision.override?.actor).toBe('nathanblatter');
  });
});

describe('switch state at a promotion', () => {
  it('parseDeclaredSwitches: none, a list, nothing, and nonsense', () => {
    expect(parseDeclaredSwitches('none')).toEqual([]);
    expect(parseDeclaredSwitches(' None ')).toEqual([]);
    expect(parseDeclaredSwitches('unknown_turn_floor, voice_medium_crisis_card.enabled unknown_turn_floor')).toEqual([
      'unknown_turn_floor',
      'voice_medium_crisis_card',
    ]);
    // Empty is not "none": it is no statement.
    expect(parseDeclaredSwitches('')).toBeNull();
    expect(parseDeclaredSwitches('   ')).toBeNull();
    expect(parseDeclaredSwitches(undefined)).toBeNull();
    expect(parseDeclaredSwitches('all of them; DROP')).toMatchObject({ problem: expect.stringContaining('DROP') });
    expect(parseDeclaredSwitches('none, unknown_turn_floor')).toMatchObject({ problem: expect.any(String) });
  });

  it('resolveTargetSwitches: a statement is "declared" and names who made it', () => {
    expect(resolveTargetSwitches({ prodSwitchesOn: 'unknown_turn_floor', actor: 'nathanblatter' })).toEqual({
      source: 'declared',
      environment: 'prod',
      on: ['unknown_turn_floor'],
      by: 'nathanblatter',
    });
  });

  it('resolveTargetSwitches: no statement, or an unreadable one, is unverified and says why', () => {
    expect(resolveTargetSwitches({ prodSwitchesOn: '', actor: 'x' })).toMatchObject({
      source: 'unverified',
      reason: expect.stringContaining('no statement was given'),
    });
    expect(resolveTargetSwitches({ prodSwitchesOn: 'Yes!', actor: 'x' })).toMatchObject({
      source: 'unverified',
      reason: expect.stringContaining('could not be read'),
    });
  });

  it('resolveTargetSwitches: a readings file wins over a statement; a broken file is unverified, never a default', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-switches-'));
    try {
      const good = path.join(dir, 'prod.json');
      fs.writeFileSync(
        good,
        JSON.stringify({
          environment: 'prod',
          readAt: '2026-12-22T11:00:00Z',
          switches: {
            'unknown_turn_floor.enabled': { state: 'set', value: true },
            'voice_medium_crisis_card.enabled': { state: 'absent' },
            'checkin_prompt_screen.enabled': { state: 'unknown' },
            'crisis.risk_model': { state: 'set', value: 'x' },
          },
        }),
      );
      expect(resolveTargetSwitches({ prodSwitchesOn: 'none', targetSwitchesFile: good, actor: 'x' })).toMatchObject({
        source: 'read',
        on: ['unknown_turn_floor'],
        unknown: ['checkin_prompt_screen'],
        listed: ['checkin_prompt_screen', 'unknown_turn_floor', 'voice_medium_crisis_card'],
      });
      const bad = path.join(dir, 'bad.json');
      fs.writeFileSync(bad, '{"switches": []}');
      expect(resolveTargetSwitches({ prodSwitchesOn: 'none', targetSwitchesFile: bad, actor: 'x' }).source).toBe(
        'unverified',
      );
      expect(
        resolveTargetSwitches({ prodSwitchesOn: 'none', targetSwitchesFile: path.join(dir, 'nope.json'), actor: 'x' })
          .source,
      ).toBe('unverified');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('compareSwitches against readings: a toggle the environment did not report, or could not read, is unverified', () => {
    const all = (v: boolean) =>
      Object.fromEntries(TOGGLES.map((k) => [`${k}.enabled`, { state: 'set' as const, value: v }]));
    expect(compareSwitches(record(), targetFromReadings('prod', all(false), 'file'))).toMatchObject({ ok: true });
    const partial = targetFromReadings(
      'prod',
      { 'unknown_turn_floor.enabled': { state: 'set', value: false } },
      'file',
    );
    expect(compareSwitches(record(), partial)).toMatchObject({ ok: false, outcome: 'switches-unverified' });
    const unknown = targetFromReadings(
      'prod',
      { ...all(false), 'unknown_turn_floor.enabled': { state: 'unknown' } },
      'f',
    );
    expect(compareSwitches(record(), unknown)).toMatchObject({ ok: false, outcome: 'switches-unverified' });
    const differs = targetFromReadings(
      'prod',
      { ...all(false), 'unknown_turn_floor.enabled': { state: 'set', value: true } },
      'f',
    );
    expect(compareSwitches(record(), differs)).toMatchObject({ ok: false, outcome: 'switch-mismatch' });
  });

  it('the video prototype is compared like any toggle: a prod that has it on never matches evidence', () => {
    // No run can turn it on (harnessSwitches.ts refuses it), so no evidence
    // can ever match a prod with it on: that is the intended outcome.
    const r = record({ switches: { ...switches(), promotionToggles: [...TOGGLES, 'video_input_prototype'] } });
    r.switches!.readings['video_input_prototype.enabled'] = { state: 'set', value: false };
    expect(compareSwitches(r, declared())).toMatchObject({ ok: true });
    expect(compareSwitches(r, declared(['video_input_prototype']))).toMatchObject({
      ok: false,
      outcome: 'switch-mismatch',
    });
    const d = decideGate(input({ evidence: { text: found(r) }, targetSwitches: declared(['video_input_prototype']) }));
    expect(d.allowed).toBe(false);
  });

  it('only a literal true is on: "true", 1 and an absent row are off, as the server reads them', () => {
    const r = record();
    r.switches!.readings['unknown_turn_floor.enabled'] = { state: 'set', value: 'true' };
    r.switches!.readings['voice_medium_crisis_card.enabled'] = { state: 'set', value: 1 };
    r.switches!.readings['checkin_prompt_screen.enabled'] = { state: 'absent' };
    expect(compareSwitches(r, declared())).toMatchObject({ ok: true });
    expect(isForAnotherConfiguration(r, declared())).toBe(false);
  });

  it('the summary always says the switch state on prod was not verified, declared or not', () => {
    const ok = formatDecision(decideGate(input({ evidence: { text: found(record()) } })));
    expect(ok).toContain(SWITCHES_NOT_VERIFIED);
    expect(ok).toContain('**nathanblatter** declared in the dispatch input: ON in prod = none');
    expect(ok).not.toContain(DECLARE_HINT);

    const undeclared = formatDecision(decideGate(input({ evidence: { text: found(record()) }, targetSwitches: null })));
    expect(undeclared).toContain(`${SWITCHES_NOT_VERIFIED}** and not declared`);
    expect(undeclared).toContain(DECLARE_HINT);

    // Missing evidence and no statement: the promoter is told about both at once.
    expect(formatDecision(decideGate(input({ targetSwitches: null })))).toContain(DECLARE_HINT);
    // A docs-only promotion compares nothing and says nothing about switches.
    expect(formatDecision(decideGate(input({ needs: DOCS_ONLY, targetSwitches: null })))).not.toContain(
      SWITCHES_NOT_VERIFIED,
    );
  });

  it('the summary names the switches the evidence ran with and its inconclusive count', () => {
    const md = formatDecision(
      decideGate(
        input({
          evidence: { text: found(record({ switches: switches(['unknown_turn_floor']) })) },
          targetSwitches: declared(['unknown_turn_floor']),
        }),
      ),
    );
    expect(md).toContain('Safety switches ON in the run: unknown_turn_floor.');
    expect(md).toContain('0 inconclusive');
  });

  it('an override waives a switch block like any other, and records what it waived', () => {
    const d = decideGate(
      input({
        evidence: { text: found(record()) },
        targetSwitches: null,
        override: { reason: 'checked System Config on prod by hand: all off', actor: 'nathanblatter' },
      }),
    );
    expect(d).toMatchObject({ allowed: true, overridden: true });
    expect(d.override?.waived[0]).toContain(SWITCHES_NOT_VERIFIED);
  });
});

describe('deploy-prod.yml: what a blocked promoter is told', () => {
  const wf = fs.readFileSync(path.resolve(__dirname, '../../../.github/workflows/deploy-prod.yml'), 'utf8');
  const line = wf.split('\n').find((l) => l.includes('::error title=Regression gate::')) ?? '';

  it('the error annotation names the switch statement command first and the override second', () => {
    const command = line.indexOf('gh workflow run deploy-prod.yml --ref prod -f prod_switches_on=');
    const override = line.indexOf('regression_override');
    expect(command).toBeGreaterThan(-1);
    expect(override).toBeGreaterThan(command);
  });

  it('the gate step receives the statement, and a push carries none', () => {
    expect(wf).toContain('PROD_SWITCHES_ON: ${{ inputs.prod_switches_on }}');
    expect(wf).toMatch(/prod_switches_on:\n\s+description:/);
  });
});

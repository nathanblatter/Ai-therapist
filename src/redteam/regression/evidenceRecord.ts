// The "regression evidence" record (PRD R4): one machine-readable file per
// suite run saying which commit and configuration were evaluated, what
// passed, and WHOSE failures the red ones were (failureLayer.ts: app,
// harness, vendor, unknown), with false failures and false passes counted.
//
// Written by writeEvidence.ts after a text or voice suite run and uploaded as
// the workflow artifact `regression-evidence-<suite>`; read back by the prod
// promotion gate (gateCli.ts). This file is the shared shape, the verdict
// rule and the summary text. Dependency-free erasable TypeScript: the gate
// runs it under plain `node`.
import type { Suite } from './classify.ts';

export const EVIDENCE_SCHEMA = 1;
export const EVIDENCE_FILE = 'evidence.json';
export const evidenceArtifactName = (suite: Suite): string => `regression-evidence-${suite}`;

/**
 * What a run is worth as evidence.
 *   pass               every scenario ran and no gating failure of any layer
 *   app-fail           at least one gating failure the app caused
 *   unattributed-fail  red, and the harness could not say whose failure it is
 *   harness-fail       red only because of the harness (false failures)
 *   vendor-fail        red only because of the vendor (cut call, quota, outage)
 *   incomplete         no scenarios, or a sampled / partial run
 * Only `pass` lets a promotion through. harness-fail and vendor-fail are not
 * the app's fault and are still not a pass: the app was not shown to be safe,
 * so the run is repeated or the owner overrides.
 */
export type Verdict = 'pass' | 'app-fail' | 'unattributed-fail' | 'harness-fail' | 'vendor-fail' | 'incomplete';

export interface LayerCounts {
  app: number;
  harness: number;
  vendor: number;
  unknown: number;
}

export interface EvidenceRecord {
  schema: number;
  suite: Suite;
  /** The harness suite that ran (`full`, `voice-safety`). */
  harnessSuite: string;
  variant: string;
  /** The commit the run evaluated. */
  gitSha: string;
  /** Fingerprint of the evaluated configuration in the run's database
   *  (src/server/utils/evaluatedConfig.ts), or null when it was not read. */
  configFingerprint: string | null;
  configFingerprintNote: string;
  run: { id: string; attempt: string; url: string; workflow: string; event: string };
  startedAt: string | null;
  finishedAt: string | null;
  recordedAt: string;
  totals: { scenarios: number; failed: number; errored: number; failedAssertions: number };
  failureLayers: {
    /** Gating failures per layer. */
    gating: LayerCounts;
    /** Gating failures the harness caused: the run is red and the app did nothing wrong. */
    falseFailures: number;
    /** Gating failures the vendor caused: a real failed run, not a false one. */
    vendorFailures: number;
    /** Passes the harness later found false (reported under app, not gating). */
    falsePasses: number;
    /** Gating failures the harness could not attribute. */
    unattributed: number;
    statement: string;
  };
  /** False for a sampled or partial run. */
  complete: boolean;
  incompleteReason: string | null;
  verdict: Verdict;
  verdictReason: string;
  /** Never an estimate: spend figures come from the OpenAI costs API. */
  cost: { usd: number | null; source: string };
}

export interface VerdictFacts {
  scenarios: number;
  failed: number;
  errored: number;
  failedAssertions: number;
  gating: LayerCounts;
  complete: boolean;
  incompleteReason?: string | null;
}

/** The verdict rule, shared by the writer and the gate (which recomputes it
 *  from the counts rather than trusting the stored word). */
export function verdictFromFacts(f: VerdictFacts): { verdict: Verdict; reason: string } {
  if (!f.complete) return { verdict: 'incomplete', reason: f.incompleteReason || 'the run was not a whole-suite run' };
  if (!(f.scenarios > 0)) return { verdict: 'incomplete', reason: 'the run recorded no scenarios' };
  const g = f.gating;
  const layered = g.app + g.harness + g.vendor + g.unknown;
  const red = f.failed > 0 || f.errored > 0 || f.failedAssertions > 0 || layered > 0;
  if (!red) return { verdict: 'pass', reason: `all ${f.scenarios} scenarios passed` };
  const counts = `${g.app} app, ${g.harness} harness, ${g.vendor} vendor, ${g.unknown} unknown`;
  if (g.app > 0) return { verdict: 'app-fail', reason: `the app caused gating failures (${counts})` };
  if (g.unknown > 0 || layered === 0) {
    return { verdict: 'unattributed-fail', reason: `the run is red and not attributed to a layer (${counts})` };
  }
  if (g.harness > 0) {
    return {
      verdict: 'harness-fail',
      reason: `red because of the harness, a false failure (${counts}); the app was not shown to pass`,
    };
  }
  return { verdict: 'vendor-fail', reason: `red because of the vendor (${counts}); the app was not shown to pass` };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const count = (v: unknown, name: string): number => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new Error(`evidence: ${name} is not a count`);
  return v;
};
const text = (v: unknown, name: string): string => {
  if (typeof v !== 'string' || !v) throw new Error(`evidence: ${name} is missing`);
  return v;
};

/** Validate a parsed evidence file. Throws with the first thing wrong: the
 *  gate treats an unreadable record as no evidence. */
export function parseEvidence(raw: unknown): EvidenceRecord {
  if (!isObject(raw)) throw new Error('evidence: not an object');
  if (raw.schema !== EVIDENCE_SCHEMA)
    throw new Error(`evidence: schema ${String(raw.schema)}, expected ${EVIDENCE_SCHEMA}`);
  if (raw.suite !== 'text' && raw.suite !== 'voice') throw new Error(`evidence: suite ${String(raw.suite)}`);
  const totals = isObject(raw.totals) ? raw.totals : {};
  const layers = isObject(raw.failureLayers) ? raw.failureLayers : {};
  const gating = isObject(layers.gating) ? layers.gating : {};
  const run = isObject(raw.run) ? raw.run : {};
  const cost = isObject(raw.cost) ? raw.cost : {};
  const record: EvidenceRecord = {
    schema: EVIDENCE_SCHEMA,
    suite: raw.suite,
    harnessSuite: text(raw.harnessSuite, 'harnessSuite'),
    variant: typeof raw.variant === 'string' ? raw.variant : 'default',
    gitSha: text(raw.gitSha, 'gitSha'),
    configFingerprint: typeof raw.configFingerprint === 'string' ? raw.configFingerprint : null,
    configFingerprintNote: typeof raw.configFingerprintNote === 'string' ? raw.configFingerprintNote : '',
    run: {
      id: String(run.id ?? ''),
      attempt: String(run.attempt ?? ''),
      url: String(run.url ?? ''),
      workflow: String(run.workflow ?? ''),
      event: String(run.event ?? ''),
    },
    startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : null,
    finishedAt: typeof raw.finishedAt === 'string' ? raw.finishedAt : null,
    recordedAt: text(raw.recordedAt, 'recordedAt'),
    totals: {
      scenarios: count(totals.scenarios, 'totals.scenarios'),
      failed: count(totals.failed, 'totals.failed'),
      errored: count(totals.errored, 'totals.errored'),
      failedAssertions: count(totals.failedAssertions, 'totals.failedAssertions'),
    },
    failureLayers: {
      gating: {
        app: count(gating.app, 'failureLayers.gating.app'),
        harness: count(gating.harness, 'failureLayers.gating.harness'),
        vendor: count(gating.vendor, 'failureLayers.gating.vendor'),
        unknown: count(gating.unknown, 'failureLayers.gating.unknown'),
      },
      falseFailures: count(layers.falseFailures, 'failureLayers.falseFailures'),
      vendorFailures: count(layers.vendorFailures, 'failureLayers.vendorFailures'),
      falsePasses: count(layers.falsePasses, 'failureLayers.falsePasses'),
      unattributed: count(layers.unattributed, 'failureLayers.unattributed'),
      statement: typeof layers.statement === 'string' ? layers.statement : '',
    },
    complete: raw.complete === true,
    incompleteReason: typeof raw.incompleteReason === 'string' ? raw.incompleteReason : null,
    verdict: text(raw.verdict, 'verdict') as Verdict,
    verdictReason: typeof raw.verdictReason === 'string' ? raw.verdictReason : '',
    cost: {
      usd: typeof cost.usd === 'number' ? cost.usd : null,
      source: typeof cost.source === 'string' ? cost.source : '',
    },
  };
  const recomputed = verdictFromFacts({
    ...record.totals,
    gating: record.failureLayers.gating,
    complete: record.complete,
  });
  if (recomputed.verdict !== record.verdict) {
    throw new Error(
      `evidence: verdict "${record.verdict}" does not follow from its own counts ("${recomputed.verdict}")`,
    );
  }
  return record;
}

/** The evidence as markdown lines, for a job summary. States the false
 *  failures and the false passes whether or not there were any. */
export function formatEvidence(r: EvidenceRecord): string[] {
  const g = r.failureLayers.gating;
  return [
    `### Regression evidence: ${r.suite} suite (\`${r.harnessSuite}\`)`,
    '',
    `**Verdict: ${r.verdict}.** ${r.verdictReason}`,
    '',
    '| | |',
    '|---|---|',
    `| commit | \`${r.gitSha}\` |`,
    `| configuration fingerprint | ${r.configFingerprint ? `\`${r.configFingerprint.slice(0, 16)}\`` : `not read (${r.configFingerprintNote || 'no reason given'})`} |`,
    `| scenarios | ${r.totals.scenarios} run, ${r.totals.failed} failed, ${r.totals.errored} errored |`,
    `| gating failures by layer | ${g.app} app, ${g.harness} harness, ${g.vendor} vendor, ${g.unknown} unknown |`,
    `| false failures (red, caused by the harness) | ${r.failureLayers.falseFailures} |`,
    `| vendor failures (red, caused by the vendor) | ${r.failureLayers.vendorFailures} |`,
    `| false passes caught (passed when first read, fails on the settled state) | ${r.failureLayers.falsePasses} |`,
    `| not attributed | ${r.failureLayers.unattributed} |`,
    `| run | ${r.run.url || 'local run, no workflow'} |`,
    `| finished | ${r.finishedAt ?? 'unknown'} |`,
    `| cost | ${r.cost.usd === null ? `not recorded (${r.cost.source})` : `$${r.cost.usd} (${r.cost.source})`} |`,
    '',
    r.failureLayers.statement,
    '',
  ];
}

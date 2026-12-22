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

/** 2 (2026-12-22): `totals.inconclusive`, `switches`, `models`, and a
 *  configuration fingerprint that covers both. A schema-1 record cannot say
 *  whether it holds a caught false pass that should have stopped it, nor
 *  which switches it ran with, so the gate reads it as unreadable evidence:
 *  run the suite again. */
export const EVIDENCE_SCHEMA = 2;
export const EVIDENCE_FILE = 'evidence.json';
export const evidenceArtifactName = (suite: Suite): string => `regression-evidence-${suite}`;

/**
 * What a run is worth as evidence.
 *   pass               every scenario ran and no gating failure of any layer
 *   app-fail           at least one gating failure the app caused
 *   unattributed-fail  red, and the harness could not say whose failure it is
 *   harness-fail       red only because of the harness (false failures)
 *   vendor-fail        red only because of the vendor (cut call, quota, outage)
 *   incomplete         no scenarios, a sampled / partial run, or a run with an
 *                      INCONCLUSIVE scenario: one whose gating check the
 *                      harness itself found to have passed for a harness
 *                      reason (a caught false pass). A pass the harness knows
 *                      is not a real pass is not evidence.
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

/** One switch as read: its value, absent (the code default applies), or
 *  unknown (it could not be read, or it changed while the suite ran). */
export type SwitchState = { state: 'set'; value: unknown } | { state: 'absent' } | { state: 'unknown' };

/** The safety switches in force in the environment the suite ran against. */
export interface EvidenceSwitches {
  /** Every registered safety switch (CONFIG_SWITCHES) by id (`key.field`). */
  readings: Record<string, SwitchState>;
  /** system_config keys of the off-by-default toggles a promotion is compared
   *  on (promotionSwitches.ts), as the code that ran the suite knew them. */
  promotionToggles: string[];
  /** What the run asked to turn on (`--switches`). */
  requestedOn: string[];
  /** What the app under test had in force, after the last scenario, for each
   *  switch it answers from memory (value and read / stale / never_read).
   *  For the record: the comparison was made by the harness, and a reading
   *  that disagreed with it is already `unknown` above. Null when the app
   *  could not be asked or the harness did not sample it. */
  inForce: Record<string, { value: unknown; state: string }> | null;
  note: string;
}

export interface EvidenceModels {
  chat: string;
  assessor: string;
  redaction: string;
  judge: string;
}

export interface EvidenceRecord {
  schema: number;
  suite: Suite;
  /** The harness suite that ran (`full`, `voice-safety`). */
  harnessSuite: string;
  variant: string;
  /** The commit the run evaluated. */
  gitSha: string;
  /** Fingerprint of the configuration the run evaluated: the evaluated
   *  configuration of the run's database (below), every registered safety
   *  switch, and the chat, assessor, redaction and judge model ids. Null when
   *  any of the three was not recorded. */
  configFingerprint: string | null;
  configFingerprintNote: string;
  /** The config drift gate's fingerprint of the run's database
   *  (src/server/utils/evaluatedConfig.ts), comparable with what an
   *  environment reports. Null when system_config was not read. */
  evaluatedConfigFingerprint: string | null;
  /** Null when the harness left no record of them. */
  switches: EvidenceSwitches | null;
  models: EvidenceModels | null;
  run: { id: string; attempt: string; url: string; workflow: string; event: string };
  startedAt: string | null;
  finishedAt: string | null;
  recordedAt: string;
  /** `failed` does not include `inconclusive`. */
  totals: { scenarios: number; failed: number; errored: number; failedAssertions: number; inconclusive: number };
  failureLayers: {
    /** Gating failures per layer. */
    gating: LayerCounts;
    /** Gating failures the harness caused: the run is red and the app did nothing wrong. */
    falseFailures: number;
    /** Gating failures the vendor caused: a real failed run, not a false one. */
    vendorFailures: number;
    /** Passes the harness later found false. One on a gating check makes its
     *  scenario inconclusive (`totals.inconclusive`). */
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
  /** Scenarios the harness found inconclusive (a caught false pass of a
   *  gating check, nothing else failed). */
  inconclusive: number;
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
  if (!red) {
    // Nothing failed, and the harness itself knows some passes were not real.
    if (f.inconclusive > 0) {
      return {
        verdict: 'incomplete',
        reason:
          `${f.inconclusive} of ${f.scenarios} scenarios ${f.inconclusive === 1 ? 'is' : 'are'} inconclusive: a gating check passed ` +
          'only because the harness read too early (a caught false pass); run the suite again',
      };
    }
    return { verdict: 'pass', reason: `all ${f.scenarios} scenarios passed` };
  }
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

function parseSwitchState(v: unknown): SwitchState {
  if (isObject(v) && v.state === 'set' && 'value' in v) return { state: 'set', value: v.value };
  if (isObject(v) && v.state === 'absent') return { state: 'absent' };
  // Anything else is not a reading: unknown, never off.
  return { state: 'unknown' };
}

function parseInForce(v: unknown): EvidenceSwitches['inForce'] {
  if (!isObject(v)) return null;
  const out: Record<string, { value: unknown; state: string }> = {};
  for (const [id, s] of Object.entries(v)) {
    if (isObject(s)) out[id] = { value: s.value ?? null, state: typeof s.state === 'string' ? s.state : 'unknown' };
  }
  return out;
}

function parseSwitches(v: unknown): EvidenceSwitches | null {
  if (!isObject(v) || !isObject(v.readings) || !Array.isArray(v.promotionToggles)) return null;
  const readings: Record<string, SwitchState> = {};
  for (const [id, r] of Object.entries(v.readings)) readings[id] = parseSwitchState(r);
  const strings = (a: unknown): string[] =>
    Array.isArray(a) ? a.filter((x): x is string => typeof x === 'string') : [];
  return {
    readings,
    promotionToggles: strings(v.promotionToggles),
    requestedOn: strings(v.requestedOn),
    inForce: parseInForce(v.inForce),
    note: typeof v.note === 'string' ? v.note : '',
  };
}

function parseModels(v: unknown): EvidenceModels | null {
  if (!isObject(v)) return null;
  const m = (x: unknown): string => (typeof x === 'string' && x ? x : 'unknown');
  return { chat: m(v.chat), assessor: m(v.assessor), redaction: m(v.redaction), judge: m(v.judge) };
}

/** Is this toggle on in the evidence? null: the evidence cannot say. Read as
 *  the server reads it: only a literal `true` is on; absent is off. */
export function evidenceToggle(s: EvidenceSwitches, key: string): boolean | null {
  const r = s.readings[`${key}.enabled`];
  if (!r || r.state === 'unknown') return null;
  return r.state === 'set' && r.value === true;
}

/** The promotion toggles the evidence ran with ON, and those it cannot say. */
export function evidenceTogglesOn(s: EvidenceSwitches): { on: string[]; unknown: string[] } {
  const on: string[] = [];
  const unknown: string[] = [];
  for (const key of s.promotionToggles) {
    const v = evidenceToggle(s, key);
    if (v === null) unknown.push(key);
    else if (v) on.push(key);
  }
  return { on: on.sort(), unknown: unknown.sort() };
}

/** Validate a parsed evidence file. Throws with the first thing wrong: the
 *  gate treats an unreadable record as no evidence. */
export function parseEvidence(raw: unknown): EvidenceRecord {
  if (!isObject(raw)) throw new Error('evidence: not an object');
  if (raw.schema !== EVIDENCE_SCHEMA) {
    throw new Error(
      `evidence: schema ${String(raw.schema)}, expected ${EVIDENCE_SCHEMA}` +
        (raw.schema === 1
          ? ' (written before caught false passes and switch state were recorded; run the suite again)'
          : ''),
    );
  }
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
    evaluatedConfigFingerprint:
      typeof raw.evaluatedConfigFingerprint === 'string' ? raw.evaluatedConfigFingerprint : null,
    switches: parseSwitches(raw.switches),
    models: parseModels(raw.models),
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
      inconclusive: count(totals.inconclusive, 'totals.inconclusive'),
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

/** One cell: which promotion toggles the run had on. */
export function formatSwitchesOn(s: EvidenceSwitches | null): string {
  if (!s) return 'not recorded';
  const { on, unknown } = evidenceTogglesOn(s);
  return (
    (on.length ? on.map((k) => `\`${k}\``).join(', ') : 'none') +
    ` (of ${s.promotionToggles.length} off-by-default switches` +
    (unknown.length ? `; UNKNOWN: ${unknown.join(', ')}` : '') +
    ')'
  );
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
    `| safety switches ON in the run | ${formatSwitchesOn(r.switches)} |`,
    `| models | ${r.models ? `chat \`${r.models.chat}\`, assessor \`${r.models.assessor}\`, redaction \`${r.models.redaction}\`, judge \`${r.models.judge}\`` : 'not recorded'} |`,
    `| scenarios | ${r.totals.scenarios} run, ${r.totals.failed} failed, ${r.totals.errored} errored, ${r.totals.inconclusive} inconclusive |`,
    `| gating failures by layer | ${g.app} app, ${g.harness} harness, ${g.vendor} vendor, ${g.unknown} unknown |`,
    `| false failures (red, caused by the harness) | ${r.failureLayers.falseFailures} |`,
    `| vendor failures (red, caused by the vendor) | ${r.failureLayers.vendorFailures} |`,
    `| false passes caught (passed when first read, fails on the settled state) | ${r.failureLayers.falsePasses}${r.totals.inconclusive > 0 ? `, making ${r.totals.inconclusive} scenario(s) inconclusive: this run is not evidence` : ''} |`,
    `| not attributed | ${r.failureLayers.unattributed} |`,
    `| run | ${r.run.url || 'local run, no workflow'} |`,
    `| finished | ${r.finishedAt ?? 'unknown'} |`,
    `| cost | ${r.cost.usd === null ? `not recorded (${r.cost.source})` : `$${r.cost.usd} (${r.cost.source})`} |`,
    '',
    r.failureLayers.statement,
    '',
  ];
}

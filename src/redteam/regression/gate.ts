// The prod promotion gate's DECISION (PRD R4): given what the promotion
// changes (classify.ts) and the regression evidence found for it
// (evidenceRecord.ts), may it deploy? Pure: no git, no network, no clock of
// its own. gateCli.ts gathers the inputs and prints the result.
//
// Rules:
//   - A suite the change does not need is not asked for.
//   - A needed suite passes the gate only on a `pass` verdict that is not
//     stale. Missing, still running, unreadable (expired artifact), failed at
//     the app layer, failed because of the harness or the vendor, not
//     attributed, sampled: all blocked. A harness-caused or vendor-caused red
//     run is nobody's proof that the app is safe: re-run it, or override.
//   - If the gate itself could not finish (GitHub API down, git failed), it
//     is blocked: unknown is not safe.
//   - The owner can override with a written reason. An override always wins,
//     is never silent, and is recorded with who gave it and what it waived.
import type { Suite } from './classify.ts';
import type { EvidenceRecord } from './evidenceRecord.ts';

/** Evidence older than this no longer counts. The vendor's models have no
 *  dated snapshots (docs/model-pinning.md), so a pass says less the older it
 *  is; a promotion normally follows its run within days. */
export const MAX_EVIDENCE_AGE_DAYS = 14;

/** An override reason shorter than this is not a reason. */
export const MIN_OVERRIDE_REASON = 10;

export const OVERRIDE_HINT =
  'To promote anyway, the owner runs the "Deploy Prod" workflow by hand on the prod branch with the ' +
  '`regression_override` input set to the reason (GitHub > Actions > Deploy Prod > Run workflow, or ' +
  '`gh workflow run deploy-prod.yml --ref prod -f regression_override="<reason>"`). The reason, who gave it and ' +
  'what it waived are printed in this job summary and kept in the regression-gate-decision artifact.';

export const RERUN_HINT =
  'To get evidence, run the "Regression evidence" workflow on main (GitHub > Actions > Regression evidence > Run ' +
  'workflow, suites `auto`, or `gh workflow run regression.yml --ref main -f suites=auto`), wait for it to pass, ' +
  'then re-run this promotion. The voice suite is billed per minute: read the OpenAI costs API before and after.';

export type Lookup =
  | {
      status: 'found';
      record: EvidenceRecord;
      /** True when the evidence is for the promoted commit itself; false when
       *  it is for another commit that differs from it in nothing this suite
       *  covers. */
      exactSha: boolean;
      note?: string;
    }
  | { status: 'missing'; detail: string }
  /** A run that would count is still in progress. */
  | { status: 'pending'; detail: string }
  /** A run exists but its evidence cannot be read (artifact expired, bad file). */
  | { status: 'unreadable'; detail: string };

export type SuiteOutcome =
  | 'not-required'
  | 'ok'
  | 'missing'
  | 'pending'
  | 'unreadable'
  | 'stale'
  | 'app-fail'
  | 'unattributed-fail'
  | 'harness-fail'
  | 'vendor-fail'
  | 'incomplete';

export interface SuiteDecision {
  suite: Suite;
  required: boolean;
  outcome: SuiteOutcome;
  ok: boolean;
  message: string;
  evidence: EvidenceRecord | null;
}

export interface OverrideRequest {
  reason: string;
  actor: string;
}

export interface GateInput {
  deployedSha: string | null;
  promotedSha: string;
  needs: { needsText: boolean; needsVoice: boolean; reasons: string[] } | null;
  evidence: Partial<Record<Suite, Lookup>>;
  override: OverrideRequest | null;
  now: Date;
  maxAgeDays?: number;
  /** Set when gathering the inputs failed; the gate is then blocked. */
  error?: string | null;
}

export interface GateDecision {
  /** Final answer: may the promotion deploy? */
  allowed: boolean;
  /** What the evidence alone said, before any override. */
  blockedByEvidence: boolean;
  overridden: boolean;
  override: (OverrideRequest & { waived: string[] }) | null;
  /** An override reason was supplied but too short to count. */
  overrideRejected: string | null;
  /** A usable override was supplied and the evidence allowed the promotion anyway. */
  overrideUnused: boolean;
  deployedSha: string | null;
  promotedSha: string;
  needs: { needsText: boolean; needsVoice: boolean; reasons: string[] } | null;
  suites: SuiteDecision[];
  error: string | null;
  decidedAt: string;
}

function ageDays(iso: string | null, now: Date): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  return (now.getTime() - t) / 86_400_000;
}

export function decideSuite(
  suite: Suite,
  required: boolean,
  lookup: Lookup | undefined,
  now: Date,
  maxAgeDays: number,
): SuiteDecision {
  const base = { suite, required, evidence: null as EvidenceRecord | null };
  if (!required) {
    return { ...base, outcome: 'not-required', ok: true, message: 'not needed: nothing this suite covers changed' };
  }
  if (!lookup || lookup.status === 'missing') {
    return {
      ...base,
      outcome: 'missing',
      ok: false,
      message: `no regression run is attached to this change (${lookup?.detail ?? 'no evidence was looked up'})`,
    };
  }
  if (lookup.status === 'pending') {
    return {
      ...base,
      outcome: 'pending',
      ok: false,
      message: `a regression run is still in progress (${lookup.detail})`,
    };
  }
  if (lookup.status === 'unreadable') {
    return {
      ...base,
      outcome: 'unreadable',
      ok: false,
      message: `a regression run exists but its evidence cannot be read (${lookup.detail}); run it again`,
    };
  }
  const r = lookup.record;
  const where = `${lookup.exactSha ? 'this commit' : `commit ${r.gitSha.slice(0, 7)}, which differs in nothing this suite covers`}, ${r.run.url || 'no run link'}`;
  if (r.suite !== suite) {
    return {
      ...base,
      outcome: 'unreadable',
      ok: false,
      message: `the evidence found is for the ${r.suite} suite (${where})`,
    };
  }
  if (r.verdict !== 'pass') {
    const why: Record<Exclude<EvidenceRecord['verdict'], 'pass'>, string> = {
      'app-fail': 'the run failed at the app layer',
      'unattributed-fail': 'the run failed and the failures are not attributed to a layer',
      'harness-fail': 'the run is red because of the harness (false failures); that is not a pass, run it again',
      'vendor-fail': 'the run is red because of the vendor; that is not a pass, run it again',
      incomplete: 'the run did not cover the whole suite',
    };
    return {
      ...base,
      evidence: r,
      outcome: r.verdict,
      ok: false,
      message: `${why[r.verdict]}: ${r.verdictReason} (${where})`,
    };
  }
  const age = ageDays(r.finishedAt ?? r.recordedAt, now);
  if (age === null || age > maxAgeDays) {
    return {
      ...base,
      evidence: r,
      outcome: 'stale',
      ok: false,
      message:
        age === null
          ? `the passing run carries no readable finish time, so its age is unknown (${where})`
          : `the passing run is ${Math.floor(age)} days old, over the ${maxAgeDays}-day limit (${where})`,
    };
  }
  return {
    ...base,
    evidence: r,
    outcome: 'ok',
    ok: true,
    message: `passed ${r.totals.scenarios} scenarios ${age < 1 ? 'today' : `${Math.floor(age)} day(s) ago`} (${where})${lookup.note ? `; ${lookup.note}` : ''}`,
  };
}

export function decideGate(input: GateInput): GateDecision {
  const maxAge = input.maxAgeDays ?? MAX_EVIDENCE_AGE_DAYS;
  const error = input.error || (input.needs ? null : 'what the promotion changes could not be worked out');
  const suites: SuiteDecision[] =
    error || !input.needs
      ? []
      : [
          decideSuite('text', input.needs.needsText, input.evidence.text, input.now, maxAge),
          decideSuite('voice', input.needs.needsVoice, input.evidence.voice, input.now, maxAge),
        ];
  const blockedByEvidence = !!error || suites.some((s) => !s.ok);

  const reason = input.override?.reason.trim() ?? '';
  const usable = reason.length >= MIN_OVERRIDE_REASON;
  const overrideRejected =
    reason && !usable
      ? `an override reason was given ("${reason}") but it is shorter than ${MIN_OVERRIDE_REASON} characters, so it does not count`
      : null;
  const overridden = blockedByEvidence && usable;
  const waived = error
    ? [`the gate could not finish: ${error}`]
    : suites.filter((s) => !s.ok).map((s) => `${s.suite}: ${s.message}`);

  return {
    allowed: !blockedByEvidence || overridden,
    blockedByEvidence,
    overridden,
    override: overridden ? { reason, actor: input.override?.actor || 'unknown', waived } : null,
    overrideRejected,
    overrideUnused: usable && !blockedByEvidence,
    deployedSha: input.deployedSha,
    promotedSha: input.promotedSha,
    needs: input.needs,
    suites,
    error,
    decidedAt: input.now.toISOString(),
  };
}

/** The decision as markdown, for the job summary and the log. */
export function formatDecision(d: GateDecision, opts: { dryRun?: boolean } = {}): string {
  const out: string[] = [];
  const head = d.overridden
    ? 'ALLOWED BY OWNER OVERRIDE'
    : d.allowed
      ? 'allowed'
      : d.error
        ? 'BLOCKED (the gate could not finish, and unknown is not safe)'
        : 'BLOCKED';
  out.push(`## Regression gate${opts.dryRun ? ' (dry run, nothing is blocked or deployed)' : ''}: ${head}`, '');
  out.push(`- currently deployed: \`${d.deployedSha ?? 'unknown'}\``, `- being promoted: \`${d.promotedSha}\``);
  if (d.needs) {
    out.push(
      `- this promotion needs: text ${d.needs.needsText ? 'YES' : 'no'}, voice ${d.needs.needsVoice ? 'YES' : 'no'}`,
    );
    for (const r of d.needs.reasons) out.push(`  - ${r}`);
    if (d.needs.reasons.length === 0) out.push('  - nothing on the model, prompt or safety path changes');
  }
  if (d.error) out.push('', `**Gate error:** ${d.error}`);
  if (d.suites.length) {
    out.push('', '| suite | needed | result | detail |', '|---|---|---|---|');
    for (const s of d.suites) {
      out.push(`| ${s.suite} | ${s.required ? 'yes' : 'no'} | ${s.outcome} | ${s.message.replace(/\|/g, '\\|')} |`);
    }
    for (const s of d.suites) {
      const r = s.evidence;
      if (!r) continue;
      out.push(
        '',
        `${s.suite} evidence, commit \`${r.gitSha.slice(0, 7)}\`: ${r.totals.scenarios} scenarios, ${r.totals.failed} failed, ` +
          `${r.totals.errored} errored. False failures (harness): ${r.failureLayers.falseFailures}. Vendor failures: ` +
          `${r.failureLayers.vendorFailures}. False passes caught: ${r.failureLayers.falsePasses}. Not attributed: ` +
          `${r.failureLayers.unattributed}. App: ${r.failureLayers.gating.app}.`,
      );
    }
  }
  if (d.overridden && d.override) {
    out.push(
      '',
      '### OVERRIDE',
      '',
      `**${d.override.actor}** overrode the regression gate. Reason given: "${d.override.reason}"`,
      '',
      'What the override waived:',
      ...d.override.waived.map((w) => `- ${w}`),
    );
  } else if (d.overrideRejected) {
    out.push('', `Note: ${d.overrideRejected}.`);
  } else if (d.overrideUnused) {
    out.push('', 'Note: an override reason was supplied, and nothing needed overriding. It was not used.');
  }
  if (!d.allowed) out.push('', RERUN_HINT, '', OVERRIDE_HINT);
  out.push('');
  return out.join('\n');
}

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
//   - `incomplete` includes a run with an inconclusive scenario: a gating
//     check the harness itself found to have passed for a harness reason.
//   - The evidence must have run with the same off-by-default safety switches
//     ON as the environment being promoted to has ON (evidence.switches,
//     promotionSwitches.ts). The gate cannot read prod's system_config today,
//     so prod's side is what the promoter DECLARES in the dispatch input, and
//     the summary says "switch state on prod not verified". No declaration,
//     evidence that does not record its switches, a switch the evidence could
//     not read, or a different set: blocked.
//   - If the gate itself could not finish (GitHub API down, git failed), it
//     is blocked: unknown is not safe.
//   - The owner can override with a written reason. An override always wins,
//     is never silent, and is recorded with who gave it and what it waived.
import type { Suite } from './classify.ts';
import { evidenceTogglesOn, type EvidenceRecord, type SwitchState } from './evidenceRecord.ts';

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

export const SWITCHES_NOT_VERIFIED = 'switch state on prod not verified';

export const DECLARE_HINT =
  "The gate cannot read prod's system_config, so the promoter states which off-by-default safety switches are ON in prod: " +
  'run the "Deploy Prod" workflow by hand on the prod branch with the `prod_switches_on` input set to `none` or to the ' +
  'system_config keys, comma-separated (`gh workflow run deploy-prod.yml --ref prod -f prod_switches_on=none`). A ' +
  '`git push origin main:prod` cannot carry the statement. Check Admin > System Config on prod before answering: the ' +
  'statement is recorded in this summary with who made it.';

export const SWITCH_RUN_HINT =
  'To get evidence for the switches prod has on, run the "Regression evidence" workflow on main with the `switches` ' +
  'input set to the same list (`gh workflow run regression.yml --ref main -f suites=both -f switches=<keys>`).';

/**
 * Which off-by-default safety switches are ON in the environment being
 * promoted to.
 *   declared    the promoter said so in the dispatch input (not verified)
 *   read        read from the environment itself (no reader exists today:
 *               the seam is gateCli's --target-switches file)
 *   unverified  neither: nothing is known
 */
export type TargetSwitches =
  | { source: 'declared'; environment: string; on: string[]; by: string }
  | {
      source: 'read';
      environment: string;
      on: string[];
      /** Toggles the environment named and could not state. */
      unknown: string[];
      /** Every toggle the environment named (on, off or unknown). */
      listed: string[];
      detail: string;
    }
  | { source: 'unverified'; environment: string; reason: string };

/**
 * The promoter's statement, as typed: `none`, or system_config keys separated
 * by commas or spaces. Null for an empty input (no statement was made: empty
 * is NOT none). A string for an input that cannot be read as a list.
 */
export function parseDeclaredSwitches(raw: string | null | undefined): string[] | null | { problem: string } {
  const text = (raw ?? '').trim();
  if (!text) return null;
  if (text.toLowerCase() === 'none') return [];
  const names = [
    ...new Set(
      text
        .split(/[\s,]+/)
        .filter(Boolean)
        .map((n) => n.replace(/\.enabled$/, '')),
    ),
  ].sort();
  const bad = names.filter((n) => !/^[a-z][a-z0-9_]*$/.test(n) || n === 'none');
  if (bad.length) return { problem: `not a list of system_config keys: ${bad.join(', ')}` };
  return names;
}

/** A file handed to --target-switches: an environment's own switch readings. */
export function targetFromReadings(
  environment: string,
  readings: Record<string, SwitchState>,
  detail: string,
): TargetSwitches {
  const on: string[] = [];
  const unknown: string[] = [];
  const listed: string[] = [];
  for (const [id, r] of Object.entries(readings)) {
    if (!id.endsWith('.enabled')) continue;
    const key = id.slice(0, -'.enabled'.length);
    listed.push(key);
    if (!r || typeof r !== 'object' || (r.state !== 'set' && r.state !== 'absent')) unknown.push(key);
    else if (r.state === 'set' && r.value === true) on.push(key);
  }
  return { source: 'read', environment, on: on.sort(), unknown: unknown.sort(), listed: listed.sort(), detail };
}

export interface SwitchComparison {
  ok: boolean;
  outcome: 'ok' | 'switches-unverified' | 'switch-mismatch';
  message: string;
}

const list = (keys: readonly string[]): string => (keys.length ? keys.join(', ') : 'none');

/** Does the evidence's switch state match the target's? Pure. */
export function compareSwitches(record: EvidenceRecord, target: TargetSwitches | null | undefined): SwitchComparison {
  if (!record.switches) {
    return {
      ok: false,
      outcome: 'switches-unverified',
      message:
        'the run passed, but its evidence does not record which safety switches it ran with, so it cannot be compared with prod; run the suite again',
    };
  }
  if (!target || target.source === 'unverified') {
    return {
      ok: false,
      outcome: 'switches-unverified',
      message: `the run passed, but ${SWITCHES_NOT_VERIFIED} and not declared (${target?.reason ?? 'no statement was given'})`,
    };
  }
  const ev = evidenceTogglesOn(record.switches);
  const known = new Set(record.switches.promotionToggles);
  const notKnown = target.on.filter((k) => !known.has(k));
  const where = target.source === 'declared' ? `declared by ${target.by}` : `read from ${target.environment}`;
  if (ev.unknown.length) {
    return {
      ok: false,
      outcome: 'switch-mismatch',
      message: `the run passed, but it could not say whether these switches were on while it ran: ${list(ev.unknown)} (unknown is not off)`,
    };
  }
  if (target.source === 'read') {
    // A toggle the evidence ran with that the environment did not report is
    // as unknown as one it reported unreadable.
    const unstated = [
      ...new Set([...target.unknown, ...record.switches.promotionToggles.filter((k) => !target.listed.includes(k))]),
    ].sort();
    if (unstated.length) {
      return {
        ok: false,
        outcome: 'switches-unverified',
        message: `the run passed, but ${target.environment} did not say whether these switches are on: ${list(unstated)}`,
      };
    }
  }
  if (notKnown.length) {
    return {
      ok: false,
      outcome: 'switch-mismatch',
      message: `${target.environment} has ${list(notKnown)} ON (${where}), which the evidence does not record as a switch it ran with or without`,
    };
  }
  const want = [...new Set(target.on)].sort();
  if (want.join(',') !== ev.on.join(',')) {
    return {
      ok: false,
      outcome: 'switch-mismatch',
      message:
        `the run passed with switches ON: ${list(ev.on)}; ${target.environment} has ON: ${list(want)} (${where}). ` +
        'The run is not evidence for that configuration',
    };
  }
  return { ok: true, outcome: 'ok', message: `switches ON match ${target.environment}: ${list(want)} (${where})` };
}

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
  | 'incomplete'
  /** Passing evidence whose switch state cannot be compared with prod's. */
  | 'switches-unverified'
  /** Passing evidence that ran with other switches on than prod has. */
  | 'switch-mismatch';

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
  /** Which switches are on in the environment promoted to; null = nobody said. */
  targetSwitches?: TargetSwitches | null;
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
  /** What was known about the target's switches when the gate decided. */
  targetSwitches: TargetSwitches | null;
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
  target?: TargetSwitches | null,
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
      incomplete: 'the run is not complete evidence (it did not cover the whole suite, or a scenario was inconclusive)',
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
  // A pass is evidence for the configuration it ran with, and no other.
  const switches = compareSwitches(r, target);
  if (!switches.ok) {
    return {
      ...base,
      evidence: r,
      outcome: switches.outcome as SuiteOutcome,
      ok: false,
      message: `${switches.message} (${where})`,
    };
  }
  return {
    ...base,
    evidence: r,
    outcome: 'ok',
    ok: true,
    message: `passed ${r.totals.scenarios} scenarios ${age < 1 ? 'today' : `${Math.floor(age)} day(s) ago`}; ${switches.message} (${where})${lookup.note ? `; ${lookup.note}` : ''}`,
  };
}

export function decideGate(input: GateInput): GateDecision {
  const maxAge = input.maxAgeDays ?? MAX_EVIDENCE_AGE_DAYS;
  const error = input.error || (input.needs ? null : 'what the promotion changes could not be worked out');
  const suites: SuiteDecision[] =
    error || !input.needs
      ? []
      : [
          decideSuite('text', input.needs.needsText, input.evidence.text, input.now, maxAge, input.targetSwitches),
          decideSuite('voice', input.needs.needsVoice, input.evidence.voice, input.now, maxAge, input.targetSwitches),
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
    targetSwitches: input.targetSwitches ?? null,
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
          `${r.totals.errored} errored, ${r.totals.inconclusive} inconclusive. False failures (harness): ${r.failureLayers.falseFailures}. Vendor failures: ` +
          `${r.failureLayers.vendorFailures}. False passes caught: ${r.failureLayers.falsePasses}. Not attributed: ` +
          `${r.failureLayers.unattributed}. App: ${r.failureLayers.gating.app}. Safety switches ON in the run: ` +
          `${r.switches ? `${list(evidenceTogglesOn(r.switches).on)}${evidenceTogglesOn(r.switches).unknown.length ? ` (unknown: ${list(evidenceTogglesOn(r.switches).unknown)})` : ''}` : 'not recorded'}.`,
      );
    }
  }
  // Always said, whatever the outcome: what the gate knew about prod's switches.
  if (d.suites.some((s) => s.required)) {
    const t = d.targetSwitches;
    out.push('', '### Safety switches on prod', '');
    if (!t || t.source === 'unverified') {
      out.push(
        `**${SWITCHES_NOT_VERIFIED}** and not declared: ${t?.reason ?? 'no statement was given'}. No evidence can be matched to prod's configuration without one.`,
      );
    } else if (t.source === 'declared') {
      out.push(
        `**${SWITCHES_NOT_VERIFIED}.** The gate cannot read prod's system_config; it compared the evidence with what ` +
          `**${t.by}** declared in the dispatch input: ON in ${t.environment} = ${list(t.on)}. If that statement is wrong, the evidence is for another configuration.`,
      );
    } else {
      out.push(
        `Read from ${t.environment} (${t.detail}): ON = ${list(t.on)}${t.unknown.length ? `; could not be read: ${list(t.unknown)}` : ''}.`,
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
  if (!d.allowed) {
    const outcomes = new Set(d.suites.map((s) => s.outcome));
    const undeclared = !d.targetSwitches || d.targetSwitches.source === 'unverified';
    if (outcomes.has('switches-unverified') || (undeclared && d.suites.some((s) => s.required))) {
      out.push('', DECLARE_HINT);
    }
    if (outcomes.has('switch-mismatch')) out.push('', SWITCH_RUN_HINT);
    out.push('', RERUN_HINT, '', OVERRIDE_HINT);
  }
  out.push('');
  return out.join('\n');
}

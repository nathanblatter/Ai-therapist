// The prod promotion gate, as run by .github/workflows/deploy-prod.yml (job
// `regression-gate`) before anything deploys, and by hand:
//
//   node src/redteam/regression/gateCli.ts [--promoted <sha>] [--deployed <sha>]
//        [--repo owner/name] [--override-reason "<why>"] [--actor <login>]
//        [--dry-run] [--out decision.json] [--plan-output]
//        [--evidence-dir <dir>] [--max-age-days <n>]
//        [--prod-switches-on "<none|key,key>"] [--target-switches <file>]
//
// What it does:
//   1. Finds the commit prod runs now: the head of the newest SUCCESSFUL
//      "Deploy Prod" run (GitHub API), unless --deployed names it.
//   2. Classifies everything between that commit and the promoted one
//      (classify.ts): does the promotion need text evidence, voice evidence?
//   3. For each suite it needs, looks for a regression evidence artifact
//      (`regression-evidence-<suite>`) from a run on main, either of the
//      promoted commit or of a commit that differs from it in nothing that
//      suite covers (the classifier, asked about those two commits, says the
//      suite is not needed). The newest such evidence decides.
//   4. Decides (gate.ts), prints the decision to the log and the job summary,
//      writes it to --out, and exits 0 (allowed) or 1 (blocked).
//
// Fail closed: any failure to gather the inputs (API down, git error, an
// artifact that will not download) is a blocked decision that says how to
// override. An override reason (--override-reason, or REGRESSION_OVERRIDE)
// allows the promotion whatever was found and is printed with what it waived.
//
// Switches. Evidence counts only for the off-by-default safety switches it
// ran with (evidence.switches). The gate cannot read prod's system_config
// (docs/redteam.md "Switch state at a promotion" says what it would take), so
// --prod-switches-on (or PROD_SWITCHES_ON) carries the promoter's statement:
// `none`, or the keys that are ON in prod. Without it a promotion that needs
// evidence is blocked, and with it the summary still says the state was not
// verified. --target-switches <file> is the seam for a real read: a JSON file
// { environment, readAt, switches: { "<key>.enabled": {state, value} } }
// produced from the environment itself; it wins over a declaration.
//
// --dry-run never blocks: it prints what the gate would say and exits 0
// (2 only when the script itself is broken). --plan-output writes
// text=/voice= to $GITHUB_OUTPUT: the suites a regression run should produce
// now (needed, and not already covered by passing evidence).
// --evidence-dir reads <dir>/text.json and <dir>/voice.json instead of
// GitHub, for trying the gate offline.
//
// Reads only: the GitHub token needs `actions: read` and `contents: read`.
// Dependency-free, runs under plain `node` (no `npm ci` in the gate job).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  GitError,
  classifyRange,
  isMain,
  makeGit,
  needsSuite,
  resolveCommit,
  type ChangeNeeds,
  type Git,
  type Suite,
} from './classify.ts';
import {
  EVIDENCE_FILE,
  evidenceArtifactName,
  evidenceTogglesOn,
  parseEvidence,
  type EvidenceRecord,
} from './evidenceRecord.ts';
import {
  MAX_EVIDENCE_AGE_DAYS,
  decideGate,
  formatDecision,
  parseDeclaredSwitches,
  targetFromReadings,
  type GateDecision,
  type Lookup,
  type TargetSwitches,
} from './gate.ts';

/** How many evidence artifacts are opened, passing over runs known to be for
 *  another switch configuration, before the newest is taken as the answer. */
export const MAX_EVIDENCE_CANDIDATES = 8;

/**
 * Is this evidence KNOWN to be for another switch configuration than the
 * target's, so that an older run may answer instead?
 *
 * Only when every one of its toggles was read and the set that was on differs
 * from the target's. Everything else DECIDES, as the newest covering run did
 * before switches existed: a record with no switch state (what a run that
 * died without summary.json leaves), a record with any toggle unknown, and a
 * target that is undeclared or could not read one of its own toggles. Those
 * may be the failed run of exactly the configuration asked about, and an
 * older green run must not be reached past them.
 */
export function isForAnotherConfiguration(record: EvidenceRecord, target: TargetSwitches | null): boolean {
  if (!target || target.source === 'unverified') return false;
  if (target.source === 'read' && target.unknown.length > 0) return false;
  if (!record.switches) return false;
  const ev = evidenceTogglesOn(record.switches);
  if (ev.unknown.length > 0) return false;
  return ev.on.join(',') !== [...new Set(target.on)].sort().join(',');
}

/** Workflows whose runs on main may carry evidence for a suite. */
export const EVIDENCE_WORKFLOWS: Record<Suite, string[]> = {
  text: ['regression.yml'],
  voice: ['regression.yml', 'redteam-voice.yml'],
};
const DEPLOY_WORKFLOW = 'deploy-prod.yml';

/** An input could not be gathered. The gate is blocked, never skipped. */
export class GateIoError extends Error {}

export type Gh = (args: string[]) => string;

export function makeGh(): Gh {
  return (args) => {
    try {
      return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20 });
    } catch (err) {
      const e = err as { stderr?: string; message?: string };
      throw new GateIoError(
        `gh ${args.slice(0, 3).join(' ')} failed: ${(e.stderr || e.message || '').toString().trim()}`,
      );
    }
  };
}

interface RunInfo {
  id: number;
  head_sha: string;
  status: string;
  conclusion: string | null;
  event: string;
  html_url: string;
  created_at: string;
  workflow: string;
}

function apiJson(gh: Gh, pathAndQuery: string): unknown {
  const raw = gh(['api', pathAndQuery]);
  try {
    return JSON.parse(raw);
  } catch {
    throw new GateIoError(`GitHub API ${pathAndQuery} did not return JSON`);
  }
}

/** The commit prod runs: the head of the newest successful Deploy Prod run. */
export function findDeployedSha(gh: Gh, repo: string): string {
  const data = apiJson(gh, `repos/${repo}/actions/workflows/${DEPLOY_WORKFLOW}/runs?status=success&per_page=1`) as {
    workflow_runs?: Array<{ head_sha?: string }>;
  };
  const sha = data.workflow_runs?.[0]?.head_sha;
  if (!sha)
    throw new GateIoError(`no successful "${DEPLOY_WORKFLOW}" run was found, so the deployed commit is unknown`);
  return sha;
}

function listRuns(gh: Gh, repo: string, workflow: string): RunInfo[] {
  let data: { workflow_runs?: Array<Omit<RunInfo, 'workflow'>> };
  try {
    data = apiJson(gh, `repos/${repo}/actions/workflows/${workflow}/runs?branch=main&per_page=50`) as typeof data;
  } catch (err) {
    // A workflow GitHub has never seen has no runs, so no evidence: that is a
    // "missing" answer, not an outage.
    if (/HTTP 404|Not Found/i.test((err as Error).message)) return [];
    throw err;
  }
  return (data.workflow_runs ?? []).map((r) => ({ ...r, workflow }));
}

interface ArtifactInfo {
  name: string;
  expired: boolean;
  created_at: string;
  workflow_run?: { id?: number; head_branch?: string; head_sha?: string } | null;
}

/**
 * Find the evidence that decides one suite: the newest evidence artifact from
 * a run on main, of the promoted commit or of one equivalent to it for this
 * suite, produced by a workflow allowed to carry that suite's evidence.
 *
 * One API call lists the candidates (artifacts by name, newest first, each
 * with its run's branch and commit); the run and the artifact itself are
 * only fetched for the ones that may decide.
 *
 * Which one decides: the newest that is not KNOWN to be for another switch
 * configuration (isForAnotherConfiguration: a commit can carry a run with the
 * switches off and a run with switch X on, and each is evidence for its own
 * configuration only). A run whose switches are missing or unknown is never
 * passed over: it decides, and blocks. When each of the newest
 * MAX_EVIDENCE_CANDIDATES is for another configuration, the newest of all
 * decides, and the gate reports the mismatch. An unreadable or expired
 * artifact met on the way is the answer: it may be the red run of the
 * configuration asked about.
 */
export function lookupEvidence(
  deps: { gh: Gh; git: Git; repo: string; tmpDir: string },
  suite: Suite,
  promotedSha: string,
  target: TargetSwitches | null = null,
): Lookup {
  const { gh, git, repo } = deps;
  const name = evidenceArtifactName(suite);

  const equivalent = new Map<string, boolean>();
  const covers = (sha: string): boolean => {
    if (sha === promotedSha) return true;
    let known = equivalent.get(sha);
    if (known === undefined) {
      try {
        resolveCommit(git, sha);
        known = !needsSuite(classifyRange(git, sha, promotedSha), suite);
      } catch {
        known = false; // a commit this checkout does not have cannot be compared
      }
      equivalent.set(sha, known);
    }
    return known;
  };

  // A regression run of a covering commit that has not finished: its evidence
  // may still come. Noted on a found record, decisive when nothing is found.
  const pending =
    listRuns(gh, repo, 'regression.yml').find((r) => r.status !== 'completed' && covers(r.head_sha))?.html_url ?? null;

  const listed = apiJson(gh, `repos/${repo}/actions/artifacts?name=${name}&per_page=100`) as {
    artifacts?: ArtifactInfo[];
  };
  const candidates = (listed.artifacts ?? [])
    .filter(
      (a) => a.name === name && a.workflow_run?.head_branch === 'main' && a.workflow_run.id && a.workflow_run.head_sha,
    )
    .sort((a, b) => b.created_at.localeCompare(a.created_at));

  let newest: Lookup | null = null;
  let opened = 0;
  for (const art of candidates) {
    if (opened >= MAX_EVIDENCE_CANDIDATES) break;
    const runId = art.workflow_run?.id as number;
    const sha = art.workflow_run?.head_sha as string;
    if (!covers(sha)) continue;
    const run = apiJson(gh, `repos/${repo}/actions/runs/${runId}`) as { path?: string; html_url?: string };
    const workflow = (run.path ?? '').split('/').pop() ?? '';
    const url = run.html_url ?? `run ${runId}`;
    // An artifact of this name from any other workflow is not evidence.
    if (!EVIDENCE_WORKFLOWS[suite].includes(workflow)) continue;
    if (art.expired) return { status: 'unreadable', detail: `the ${name} artifact of ${url} has expired` };
    const dir = path.join(deps.tmpDir, `${suite}-${runId}`);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      gh(['run', 'download', String(runId), '--repo', repo, '--name', name, '--dir', dir]);
      const record = parseEvidence(JSON.parse(fs.readFileSync(path.join(dir, EVIDENCE_FILE), 'utf8')));
      if (record.suite !== suite) throw new Error(`it is for the ${record.suite} suite`);
      if (record.gitSha !== sha) {
        throw new Error(`it names commit ${record.gitSha.slice(0, 7)} but the run is of ${sha.slice(0, 7)}`);
      }
      if (!record.run.url) record.run.url = url;
      opened++;
      const found: Lookup = {
        status: 'found',
        record,
        exactSha: sha === promotedSha,
        ...(pending ? { note: `a newer run is still in progress (${pending})` } : {}),
      };
      if (!isForAnotherConfiguration(record, target)) return found;
      newest ??= found;
    } catch (err) {
      return { status: 'unreadable', detail: `the evidence of ${url} could not be read: ${(err as Error).message}` };
    }
  }
  if (newest) return newest;
  if (pending) return { status: 'pending', detail: pending };
  return {
    status: 'missing',
    detail: `no run of ${EVIDENCE_WORKFLOWS[suite].join(' or ')} on main carries ${name} for this commit or an equivalent one`,
  };
}

/** --evidence-dir: <dir>/<suite>.json, for trying the gate without GitHub. */
function lookupFromDir(dir: string, suite: Suite, promotedSha: string): Lookup {
  const file = path.join(dir, `${suite}.json`);
  if (!fs.existsSync(file)) return { status: 'missing', detail: `${file} does not exist` };
  try {
    const record = parseEvidence(JSON.parse(fs.readFileSync(file, 'utf8')));
    return { status: 'found', record, exactSha: record.gitSha === promotedSha };
  } catch (err) {
    return { status: 'unreadable', detail: `${file}: ${(err as Error).message}` };
  }
}

export interface GateOptions {
  repo: string;
  promoted: string;
  deployed: string | null;
  overrideReason: string;
  actor: string;
  evidenceDir: string | null;
  maxAgeDays: number;
  now: Date;
  /** The promoter's statement of which switches are ON in prod, as typed. */
  prodSwitchesOn?: string;
  /** A file of the environment's own switch readings (wins over the statement). */
  targetSwitchesFile?: string | null;
}

/** What is known about prod's switches, from the options. Never throws. */
export function resolveTargetSwitches(
  opts: Pick<GateOptions, 'prodSwitchesOn' | 'targetSwitchesFile' | 'actor'>,
): TargetSwitches {
  const environment = 'prod';
  const cannotRead =
    'the gate cannot read prod\'s system_config (no read path exists for the safety switches: docs/redteam.md, "Switch state at a promotion")';
  if (opts.targetSwitchesFile) {
    try {
      const raw = JSON.parse(fs.readFileSync(opts.targetSwitchesFile, 'utf8')) as {
        environment?: unknown;
        readAt?: unknown;
        switches?: unknown;
      };
      if (!raw || typeof raw.switches !== 'object' || raw.switches === null || Array.isArray(raw.switches)) {
        throw new Error('no `switches` object');
      }
      return targetFromReadings(
        typeof raw.environment === 'string' && raw.environment ? raw.environment : environment,
        raw.switches as Parameters<typeof targetFromReadings>[1],
        `${opts.targetSwitchesFile}, read ${typeof raw.readAt === 'string' ? raw.readAt : 'at an unstated time'}`,
      );
    } catch (err) {
      return {
        source: 'unverified',
        environment,
        reason: `the switch readings file ${opts.targetSwitchesFile} could not be used: ${(err as Error).message}`,
      };
    }
  }
  const declared = parseDeclaredSwitches(opts.prodSwitchesOn);
  if (declared === null)
    return { source: 'unverified', environment, reason: `${cannotRead}, and no statement was given` };
  if (!Array.isArray(declared)) {
    return { source: 'unverified', environment, reason: `the statement given could not be read (${declared.problem})` };
  }
  return { source: 'declared', environment, on: declared, by: opts.actor || 'unknown' };
}

/** Gather the inputs and decide. Never throws for an input it could not
 *  gather: that comes back as a blocked decision carrying the error. */
export function runGate(
  opts: GateOptions,
  deps: { gh: Gh; git: Git; tmpDir: string },
): { decision: GateDecision; bug: boolean } {
  const override = opts.overrideReason.trim() ? { reason: opts.overrideReason, actor: opts.actor } : null;
  let promotedSha = opts.promoted;
  let deployedSha: string | null = opts.deployed;
  let needs: ChangeNeeds | null = null;
  const evidence: Partial<Record<Suite, Lookup>> = {};
  let error: string | null = null;
  let bug = false;
  const targetSwitches = resolveTargetSwitches(opts);
  try {
    promotedSha = resolveCommit(deps.git, opts.promoted);
    deployedSha = resolveCommit(deps.git, opts.deployed ?? findDeployedSha(deps.gh, opts.repo));
    needs = classifyRange(deps.git, deployedSha, promotedSha);
    for (const suite of ['text', 'voice'] as const) {
      if (!needsSuite(needs, suite)) continue;
      evidence[suite] = opts.evidenceDir
        ? lookupFromDir(opts.evidenceDir, suite, promotedSha)
        : lookupEvidence({ ...deps, repo: opts.repo }, suite, promotedSha, targetSwitches);
    }
  } catch (err) {
    // GateIoError, GitError, and anything unexpected: all block. `bug` tells
    // a dry run apart from an outage, so a broken script fails its PR check.
    error = (err as Error).message || String(err);
    bug = !(err instanceof GateIoError || err instanceof GitError);
  }
  const decision = decideGate({
    deployedSha,
    promotedSha,
    needs: error ? null : needs,
    evidence,
    override,
    targetSwitches,
    now: opts.now,
    maxAgeDays: opts.maxAgeDays,
    error,
  });
  return { decision, bug };
}

function main(argv: string[]): number {
  const opts: GateOptions = {
    repo: process.env.GITHUB_REPOSITORY ?? '',
    promoted: process.env.GITHUB_SHA || 'HEAD',
    deployed: null,
    overrideReason: process.env.REGRESSION_OVERRIDE ?? '',
    actor: process.env.GITHUB_ACTOR ?? os.userInfo().username,
    evidenceDir: null,
    maxAgeDays: MAX_EVIDENCE_AGE_DAYS,
    now: new Date(),
    prodSwitchesOn: process.env.PROD_SWITCHES_ON ?? '',
    targetSwitchesFile: null,
  };
  let dryRun = false;
  let out: string | null = null;
  let planOutput = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--repo') opts.repo = argv[++i] ?? '';
    else if (a === '--promoted') opts.promoted = argv[++i] ?? '';
    else if (a === '--deployed') opts.deployed = argv[++i] ?? null;
    else if (a === '--override-reason') opts.overrideReason = argv[++i] ?? '';
    else if (a === '--prod-switches-on') opts.prodSwitchesOn = argv[++i] ?? '';
    else if (a === '--target-switches') opts.targetSwitchesFile = argv[++i] ?? null;
    else if (a === '--actor') opts.actor = argv[++i] ?? '';
    else if (a === '--evidence-dir') opts.evidenceDir = argv[++i] ?? null;
    else if (a === '--max-age-days') opts.maxAgeDays = Number(argv[++i]);
    else if (a === '--dry-run') dryRun = true;
    else if (a === '--out') out = argv[++i] ?? null;
    else if (a === '--plan-output') planOutput = true;
    else {
      console.error(`[regression-gate] unknown argument ${a}`);
      return 2;
    }
  }
  if (!Number.isFinite(opts.maxAgeDays) || opts.maxAgeDays <= 0) opts.maxAgeDays = MAX_EVIDENCE_AGE_DAYS;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'regression-gate-'));
  let decision: GateDecision;
  let bug: boolean;
  try {
    ({ decision, bug } = runGate(opts, { gh: makeGh(), git: makeGit(), tmpDir }));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const md = formatDecision(decision, { dryRun });
  console.log(md);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n');
  if (out) {
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    fs.writeFileSync(out, JSON.stringify({ ...decision, dryRun }, null, 2) + '\n');
  }
  if (planOutput && process.env.GITHUB_OUTPUT) {
    // What a regression run should produce now. A gate that could not finish
    // plans the text suite only: it is the unbilled-per-minute one, and the
    // voice suite is never started on a guess. A suite whose only problem is
    // that prod's switches were not stated has its evidence already: another
    // run would not change that, so none is planned.
    const want = (suite: Suite): boolean =>
      decision.error
        ? suite === 'text'
        : decision.suites.some(
            (s) =>
              s.suite === suite &&
              s.required &&
              !s.ok &&
              s.outcome !== 'pending' &&
              s.outcome !== 'switches-unverified',
          );
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `text=${want('text')}\nvoice=${want('voice')}\n`);
  }
  if (decision.overridden) {
    console.log(
      `::warning title=Regression gate overridden::${decision.override?.actor}: ${decision.override?.reason}`,
    );
  }
  if (dryRun) return bug ? 2 : 0;
  if (!decision.allowed) {
    console.log(
      '::error title=Regression gate::promotion blocked; see the job summary for what is missing and how to override',
    );
  }
  return decision.allowed ? 0 : 1;
}

if (isMain(import.meta.url)) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (err) {
    // The script itself is broken. Exit 2: blocked (the workflow step treats
    // any non-zero exit as blocked unless an override reason was given).
    console.error(`[regression-gate] internal error: ${(err as Error).stack || String(err)}`);
    process.exit(2);
  }
}

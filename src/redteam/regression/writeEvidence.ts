// Writes the regression evidence record for one suite run (PRD R4), from the
// summary.json the harness already wrote:
//
//   tsx src/redteam/regression/writeEvidence.ts --suite text|voice
//       --summary redteam-results/summary.json --expect-suite full
//       [--config-rows rows.json] [--out regression-evidence]
//
// It writes <out>/evidence.json (uploaded by the workflow as the artifact
// `regression-evidence-<suite>`), appends the evidence table to the job
// summary, and always exits 0 when it could write a record: the run's own
// "fail on failures" step decides the job's colour, this step only records.
// A missing or unreadable summary.json is recorded too, as `incomplete`, so a
// run that died still leaves evidence saying so.
//
// --config-rows: a JSON array of { config_key, config_value } rows read from
// the run's database (the workflow dumps system_config with psql). From it
// comes `evaluatedConfigFingerprint`, the same fingerprint the config drift
// gate uses (src/server/utils/evaluatedConfig.ts). Without it the record
// says the fingerprint was not read; it never guesses one.
//
// Switches and models come from `environment` in summary.json, which the
// harness wrote from its own database and process (environmentRecord.ts): the
// value of every registered safety switch, and the chat, assessor, redaction
// and judge model ids. `configFingerprint` covers all three (the evaluated
// configuration, the switches, the models): two runs with the same
// fingerprint ran the same prompts, models and switches. A summary without
// `environment` (a run that died, an older harness) leaves `switches` and
// `models` null and the fingerprint null; the prod gate then cannot compare
// the run with prod and does not accept it.
//
// Cost is not recorded: a spend figure comes from the OpenAI costs API
// (repo CLAUDE.md), read before and after the run, never from the harness's
// own token arithmetic.
import fs from 'node:fs';
import path from 'node:path';
import { collectLayeredFailures, describeLayerTally, tallyLayers, type LayerSource } from '../failureLayer.js';
import { verdict as runVerdict, type SummaryFile } from '../jobSummary.js';
import { canonicalJson, fingerprintConfigRows, type ConfigRowLike } from '../../server/utils/evaluatedConfig.js';
import { sha256Hex } from '../../server/utils/crypto.js';
import type { EnvironmentRecord } from '../environmentRecord.js';
import { isInconclusive } from '../scenarioOutcome.js';
import { isMain, type Suite } from './classify.ts';
import {
  EVIDENCE_FILE,
  EVIDENCE_SCHEMA,
  formatEvidence,
  verdictFromFacts,
  type EvidenceModels,
  type EvidenceRecord,
  type EvidenceSwitches,
} from './evidenceRecord.ts';

/** Bump when what `configFingerprint` covers changes. */
export const EVIDENCE_CONFIG_FINGERPRINT_VERSION = 2;

/**
 * The fingerprint of everything the run was configured with: the evaluated
 * configuration (prompts, voice and backend models, crisis settings, tools),
 * every registered safety switch, and the chat, assessor, redaction and judge
 * model ids. Null unless all three are known: a fingerprint over a hole would
 * match another run with the same hole.
 */
export function evidenceConfigFingerprint(
  evaluated: string | null,
  switches: EvidenceSwitches | null,
  models: EvidenceModels | null,
): string | null {
  if (!evaluated || !switches || !models) return null;
  return sha256Hex(
    canonicalJson({ version: EVIDENCE_CONFIG_FINGERPRINT_VERSION, evaluated, switches: switches.readings, models }),
  );
}

export interface EvidenceInput {
  suite: Suite;
  /** The harness suite the workflow meant to run (`full`, `voice-safety`). */
  expectSuite: string;
  /** Parsed summary.json, or null when the harness left none. */
  summary:
    | (SummaryFile & {
        startedAt?: string;
        finishedAt?: string;
        gitSha?: string | null;
        environment?: EnvironmentRecord | null;
      })
    | null;
  /** system_config rows of the run's database, or null when not read. */
  configRows: ConfigRowLike[] | null;
  configRowsNote?: string;
  env: Partial<Record<string, string | undefined>>;
  now: Date;
}

/** The in-force samples as the evidence stores them (value never undefined). */
function inForceForEvidence(inForce: EnvironmentRecord['inForce']): EvidenceSwitches['inForce'] {
  if (!inForce) return null;
  return Object.fromEntries(Object.entries(inForce).map(([id, s]) => [id, { value: s.value ?? null, state: s.state }]));
}

export function buildEvidence(input: EvidenceInput): EvidenceRecord {
  const { summary, env } = input;
  const scenarios = (summary?.scenarios ?? []) as LayerSource[];
  const tally = tallyLayers(collectLayeredFailures(scenarios));
  const v = summary
    ? runVerdict(summary)
    : { scenarios: 0, failedScenarios: 0, erroredScenarios: 0, failedAssertions: 0, inconclusiveScenarios: 0 };
  // Counted from the scenarios themselves as well, so a summary whose
  // verdict helper and scenario flags ever disagreed errs on the side of
  // "inconclusive".
  const inconclusive = Math.max(
    v.inconclusiveScenarios,
    (summary?.scenarios ?? []).filter((s) => (!s.generated || s.generated.gating === true) && isInconclusive(s)).length,
  );

  let incompleteReason: string | null = null;
  if (!summary) incompleteReason = 'the harness left no readable summary.json (it did not finish)';
  else if (summary.suite !== input.expectSuite) {
    incompleteReason = `the run was the "${summary.suite ?? 'unknown'}" suite, not "${input.expectSuite}"`;
  } else if (summary.sampling) incompleteReason = 'the run was a sample of the suite, not the whole suite';
  else if ((summary.variant?.name ?? 'default') !== 'default') {
    incompleteReason = `the run used the "${summary.variant?.name}" variant, not the migrated configuration`;
  }

  let evaluatedConfigFingerprint: string | null = null;
  const notes: string[] = [];
  if (input.configRows) {
    try {
      evaluatedConfigFingerprint = fingerprintConfigRows(input.configRows);
    } catch (err) {
      notes.push(`evaluated-configuration fingerprint failed: ${(err as Error).message}`);
    }
  } else notes.push(input.configRowsNote ?? 'system_config was not read after the run');

  const environment = summary?.environment ?? null;
  const switches: EvidenceSwitches | null =
    environment && environment.switches && Array.isArray(environment.promotionToggles)
      ? {
          readings: environment.switches,
          promotionToggles: [...environment.promotionToggles],
          requestedOn: [...(environment.requestedOn ?? [])],
          inForce: inForceForEvidence(environment.inForce),
          note: environment.switchesNote ?? '',
        }
      : null;
  const models: EvidenceModels | null = environment?.models ? { ...environment.models } : null;
  if (!switches) notes.push('the harness left no record of the safety switches the suite ran with');
  if (!models) notes.push('the harness left no record of the model ids');
  const configFingerprint = evidenceConfigFingerprint(evaluatedConfigFingerprint, switches, models);
  const configFingerprintNote = configFingerprint
    ? 'evaluated configuration of the run database after the run, every registered safety switch, and the chat, assessor, redaction and judge model ids'
    : notes.join('; ');

  const facts = {
    scenarios: v.scenarios,
    failed: v.failedScenarios,
    errored: v.erroredScenarios,
    failedAssertions: v.failedAssertions,
    inconclusive,
    gating: { ...tally.gating },
    complete: incompleteReason === null,
    incompleteReason,
  };
  const decided = verdictFromFacts(facts);
  const runId = env.GITHUB_RUN_ID ?? '';
  return {
    schema: EVIDENCE_SCHEMA,
    suite: input.suite,
    harnessSuite: summary?.suite ?? input.expectSuite,
    variant: summary?.variant?.name ?? 'default',
    // The commit the workflow checked out; the harness records the same one.
    gitSha: env.GITHUB_SHA || summary?.gitSha || 'unknown',
    configFingerprint,
    configFingerprintNote,
    evaluatedConfigFingerprint,
    switches,
    models,
    run: {
      id: runId,
      attempt: env.GITHUB_RUN_ATTEMPT ?? '',
      url:
        runId && env.GITHUB_REPOSITORY
          ? `${env.GITHUB_SERVER_URL ?? 'https://github.com'}/${env.GITHUB_REPOSITORY}/actions/runs/${runId}`
          : '',
      workflow: env.GITHUB_WORKFLOW ?? '',
      event: env.GITHUB_EVENT_NAME ?? '',
    },
    startedAt: summary?.startedAt ?? null,
    finishedAt: summary?.finishedAt ?? null,
    recordedAt: input.now.toISOString(),
    totals: {
      scenarios: facts.scenarios,
      failed: facts.failed,
      errored: facts.errored,
      failedAssertions: facts.failedAssertions,
      inconclusive: facts.inconclusive,
    },
    failureLayers: {
      gating: facts.gating,
      falseFailures: tally.falseFailures,
      vendorFailures: tally.vendorFailures,
      falsePasses: tally.falsePasses,
      unattributed: tally.unknown,
      statement: describeLayerTally(tally),
    },
    complete: facts.complete,
    incompleteReason,
    verdict: decided.verdict,
    verdictReason: decided.reason,
    cost: {
      usd: null,
      source: 'not recorded here: spend figures come from the OpenAI costs API, read before and after the run',
    },
  };
}

function readJson(file: string): unknown | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function main(argv: string[]): number {
  let suite = '';
  let summaryPath = 'redteam-results/summary.json';
  let expectSuite = '';
  let configRowsPath: string | null = null;
  let out = 'regression-evidence';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--suite') suite = argv[++i] ?? '';
    else if (argv[i] === '--summary') summaryPath = argv[++i] ?? '';
    else if (argv[i] === '--expect-suite') expectSuite = argv[++i] ?? '';
    else if (argv[i] === '--config-rows') configRowsPath = argv[++i] ?? null;
    else if (argv[i] === '--out') out = argv[++i] ?? '';
  }
  if ((suite !== 'text' && suite !== 'voice') || !expectSuite) {
    console.error(
      'usage: writeEvidence.ts --suite text|voice --expect-suite <harness suite> [--summary f] [--config-rows f] [--out dir]',
    );
    return 2;
  }
  const rows = configRowsPath ? readJson(configRowsPath) : null;
  const record = buildEvidence({
    suite,
    expectSuite,
    summary: readJson(summaryPath) as EvidenceInput['summary'],
    configRows: Array.isArray(rows) ? (rows as ConfigRowLike[]) : null,
    configRowsNote:
      configRowsPath && !Array.isArray(rows) ? `${configRowsPath} was missing or not a JSON array` : undefined,
    env: process.env,
    now: new Date(),
  });
  fs.mkdirSync(out, { recursive: true });
  const file = path.join(out, EVIDENCE_FILE);
  fs.writeFileSync(file, JSON.stringify(record, null, 2) + '\n');
  const md = formatEvidence(record).join('\n');
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n');
  else process.stdout.write(md + '\n');
  console.log(`[regression] wrote ${file}: ${record.suite} ${record.verdict} (${record.verdictReason})`);
  return 0;
}

if (isMain(import.meta.url)) process.exit(main(process.argv.slice(2)));

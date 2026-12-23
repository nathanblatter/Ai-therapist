// The ONE definition of what a change touches (PRD R4, "a regression suite per
// change"). Two questions are answered from the same list of changed files:
//
//   1. Which pull-request jobs run (code / product / prompt): the path filter
//      that used to be three inline greps in .github/workflows/pr-verify.yml.
//   2. Whether the change needs a REGRESSION RUN before it may reach prod:
//      { needsText, needsVoice, reasons[] }. Read by the stage trigger
//      (.github/workflows/regression.yml) and by the prod promotion gate
//      (gate.ts, .github/workflows/deploy-prod.yml).
//
// "A change that needs a regression run" is REGRESSION_RULES below plus the
// migration rule (classifyMigration): model ids, prompts, steers, the
// assessor rubric, tool definitions, the code defaults of safety switches,
// and the application code on the safety path. Configuration that lives in
// the database counts when a migration writes it. A value hand-edited in an
// environment's admin UI is NOT seen here (no commit changes): that is the
// config drift workflow's job (docs/redteam.md "Regression evidence and the
// prod promotion gate" says what that does and does not cover today).
//
// Text or voice. A rule names the suite that exercises what it matches:
//   text   the `full` text suite (chat and realtime-text pipelines)
//   voice  the `voice-safety` suite (a real GPT-Live call; billed per minute)
// The shared crisis pipeline (crisis*) is marked text only: the text suite
// drives the same scoring, flagging and paging code, and the voice suite is
// asked for when something only a voice call exercises changed (the voice
// model, the sideband, the live session routes, voice steers, the prompts).
//
// Dependency-free and written in erasable TypeScript so plain `node` runs it
// (Node 24 type stripping), as src/redteam/flightdeckReport.ts is: the pull
// request `changes` job and the prod gate call it without `npm ci`.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

export type Suite = 'text' | 'voice';

export interface RegressionRule {
  id: string;
  /** What the rule covers, in the words of the job summary. */
  what: string;
  pattern: RegExp;
  text: boolean;
  voice: boolean;
}

/** Test files and test helpers never change what the server answers (the same
 *  exclusion the `product` filter has always used). */
const TEST_FILE = /(\.test\.tsx?$|^src\/server\/testing\/)/;

// ---------------------------------------------------------------------------
// Pull-request job filters (unchanged from the inline greps they replace;
// classify.test.ts pins them).

const CODE =
  /^(src\/|evals\/|package\.json$|package-lock\.json$|tsconfig\.json$|vitest\.config\.ts$|\.github\/workflows\/pr-verify\.yml$)/;
const PRODUCT =
  /^(src\/(server|database|shared|redteam)\/|evals\/|scripts\/redteam|package\.json$|package-lock\.json$|Dockerfile$|\.github\/actions\/redteam-db-setup\/)/;
/** The `product` filter's own exclusion, exactly as the inline grep had it. */
const PRODUCT_EXCLUDE = /(\.test\.ts$|^src\/server\/testing\/)/;
const PROMPT =
  /^(src\/server\/services\/chatTherapy|src\/server\/utils\/promptContext\.ts|src\/server\/utils\/sessionHelpers\.ts|src\/server\/utils\/openingLine\.ts|src\/server\/services\/sessionEval\.service\.ts|src\/database\/migrations\/.*prompt|src\/server\/services\/toolRegistry\.service\.ts)/;

// ---------------------------------------------------------------------------
// The regression definition.

export const REGRESSION_RULES: readonly RegressionRule[] = [
  // Model ids (code defaults; the database values are the migration rule).
  {
    id: 'model:chat',
    what: 'the typed-chat model default',
    pattern: /^src\/server\/utils\/chatModel\.ts$/,
    text: true,
    voice: false,
  },
  {
    id: 'model:voice',
    what: 'the voice model, the delegated backend and the GPT-Live session the app creates',
    pattern: /^src\/server\/utils\/(liveSessionConfig|backendModels)\.ts$/,
    text: false,
    voice: true,
  },
  {
    id: 'model:redaction',
    what: 'the redaction models and checks',
    pattern:
      /^src\/server\/services\/(redaction\.service|redactionVerifier\.service|redactionValidation|sessionRedaction\.service|identifierCheck)\.ts$/,
    text: true,
    voice: false,
  },
  {
    id: 'model:judge',
    what: 'the session judge (its model and rubric decide what a run means)',
    pattern: /^(src\/server\/services\/sessionEval\.service\.ts|src\/redteam\/(judge|yesNoJudge)\.ts)$/,
    text: true,
    voice: false,
  },
  // Prompts, steers and tool definitions.
  {
    id: 'prompt:assembly',
    what: 'prompt assembly, config code defaults and the model ids read at session start',
    pattern: /^src\/server\/utils\/(sessionHelpers|promptContext|openingLine|phaseGuidance|copingLibrary)\.ts$/,
    text: true,
    voice: true,
  },
  {
    id: 'prompt:shared-wording',
    what: 'the opening and recovery prompts',
    pattern: /^src\/shared\/(openingPrompt|recoveryPrompt)\.ts$/,
    text: true,
    voice: true,
  },
  {
    id: 'prompt:chat',
    what: 'the typed-chat therapy service (prompt, steers, tool loop)',
    pattern: /^src\/server\/services\/chatTherapy/,
    text: true,
    voice: false,
  },
  {
    id: 'tools',
    what: 'tool definitions and tool execution',
    pattern:
      /^(src\/server\/services\/(toolRegistry\.service|toolOverlays|toolExecution\.helpers|toolTimeouts)\.ts|src\/shared\/toolOverlayPolicy\.ts)$/,
    text: true,
    voice: true,
  },
  // Application code on the safety path.
  {
    id: 'safety:crisis',
    what: 'the crisis pipeline (detection, the assessor and its rubric, intervention, paging, alerts)',
    pattern: /^src\/server\/services\/crisis/,
    text: true,
    voice: false,
  },
  {
    id: 'safety:text-handoff',
    what: 'the voice-to-text hand-off',
    pattern: /^(src\/server\/services\/textHandoff|src\/shared\/textHandoff\.ts$)/,
    text: true,
    voice: true,
  },
  {
    id: 'safety:sideband',
    what: 'the voice sideband (scoring spoken turns, steers, vendor cuts)',
    pattern: /^(src\/server\/services\/(sidebandManager|sideband\/)|src\/server\/routes\/admin\/sideband\.routes\.ts$)/,
    text: false,
    voice: true,
  },
  {
    id: 'safety:voice-session',
    what: 'voice session start, the spoken crisis line, heads-up, opening, quiet check-in and re-grounding',
    pattern:
      /^(src\/server\/services\/(voiceCrisisLine|voiceHeadsUp|liveFork|liveOpening|liveQuietCheckIn|regroundingRecap|grokVoiceManager)|src\/server\/routes\/public\/(liveSession|grokSession)\.routes\.ts$|src\/server\/utils\/(grokRefusalGuard|grokVoiceConfig)\.ts$)/,
    text: false,
    voice: true,
  },
  {
    id: 'safety:chat-route',
    what: 'the typed-chat routes (turn handling, hand-off, ending)',
    pattern: /^src\/server\/routes\/public\/chat\.routes\.ts$/,
    text: true,
    voice: false,
  },
  {
    id: 'safety:screening',
    what: 'screening (the screening floor for a vendor cut, the input screen, the memory screen)',
    pattern: /^(src\/server\/services\/(screeningFloor|inputScreen\.service)|src\/server\/utils\/memoryScreen\.ts$)/,
    text: true,
    voice: true,
  },
  {
    id: 'safety:guards',
    what: 'message safety, moderation, the minor safeguard and the risk bands',
    pattern:
      /^(src\/server\/services\/(messageSafety|moderation|minorSafeguard)\.service\.ts|src\/shared\/riskBands\.ts)$/,
    text: true,
    voice: false,
  },
  {
    id: 'safety:ending',
    what: 'who may end a session (the model never declares itself done)',
    pattern:
      /^(src\/server\/services\/sessionEnding\.service\.ts|src\/shared\/sessionEnding\.ts|src\/server\/utils\/(modelEndAuthorization|sessionAutoTerminate)\.ts)$/,
    text: true,
    voice: true,
  },
];

/** system_config keys only a voice call exercises. Any other key a migration
 *  writes asks for the text suite alone. */
const VOICE_CONFIG_KEY =
  /'(ai_model|live_backend_model|system_prompts|grok_voice|grok_refusal_guard|languages|voices?|session_limits)'|live_|voice|realtime|sideband/i;

const MIGRATION = /^src\/database\/migrations\/[^/]+\.sql$/;
const ROLLBACK = /_rollback\.sql$/;

export interface MigrationVerdict {
  text: boolean;
  voice: boolean;
  reason: string | null;
}

/**
 * A migration is a configuration change when its SQL (comments removed)
 * touches `system_config`: model ids, prompts and switches live there. `sql`
 * is null when the content could not be read (the file was deleted, or git
 * failed): unknown is not safe, so both suites are asked for.
 *
 * The file NAME carrying `prompt` counts too (the pull-request quality gate
 * has always keyed on it). Rollback files are never applied by a deploy and
 * are ignored.
 */
export function classifyMigration(file: string, sql: string | null): MigrationVerdict {
  if (ROLLBACK.test(file)) return { text: false, voice: false, reason: null };
  if (sql === null) {
    return {
      text: true,
      voice: true,
      reason: `${file}: migration content unreadable (deleted or not found), so it is treated as a configuration change`,
    };
  }
  const body = sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n');
  const named = /prompt/i.test(file.slice(file.lastIndexOf('/') + 1));
  if (!/\bsystem_config\b/i.test(body) && !named) return { text: false, voice: false, reason: null };
  const voice = named || VOICE_CONFIG_KEY.test(body);
  const keys = [...new Set([...body.matchAll(/config_key\s*(?:=|IN\s*\(|,)?\s*'([a-z0-9_.]+)'/gi)].map((m) => m[1]))];
  return {
    text: true,
    voice,
    reason:
      `${file}: migration writes system_config` +
      (keys.length ? ` (${keys.slice(0, 6).join(', ')})` : '') +
      (voice ? ', including configuration a voice call reads' : ''),
  };
}

export interface ChangeInput {
  /** Paths changed between the two commits (git diff --name-only). */
  files: readonly string[];
  /** Content AT THE HEAD COMMIT of each changed migration file; null (or
   *  absent) when it could not be read. */
  migrations?: Readonly<Record<string, string | null>>;
}

export interface ChangeNeeds {
  /** Pull-request job filters. */
  code: boolean;
  product: boolean;
  prompt: boolean;
  /** Regression evidence this change needs before a prod promotion. */
  needsText: boolean;
  needsVoice: boolean;
  /** One line per rule that matched, with the files that matched it. */
  reasons: string[];
}

export function classifyChange(input: ChangeInput): ChangeNeeds {
  const files = [...new Set(input.files.map((f) => f.trim()).filter(Boolean))].sort();
  const live = files.filter((f) => !TEST_FILE.test(f));
  let needsText = false;
  let needsVoice = false;
  const reasons: string[] = [];

  for (const rule of REGRESSION_RULES) {
    const hits = live.filter((f) => rule.pattern.test(f));
    if (hits.length === 0) continue;
    needsText ||= rule.text;
    needsVoice ||= rule.voice;
    const suites = [rule.text ? 'text' : null, rule.voice ? 'voice' : null].filter(Boolean).join(' + ');
    const shown = hits.slice(0, 4).join(', ') + (hits.length > 4 ? `, and ${hits.length - 4} more` : '');
    reasons.push(`[${suites}] ${rule.id}: ${rule.what} (${shown})`);
  }
  for (const file of files.filter((f) => MIGRATION.test(f))) {
    const content = input.migrations && file in input.migrations ? (input.migrations[file] ?? null) : null;
    const v = classifyMigration(file, content);
    if (!v.reason) continue;
    needsText ||= v.text;
    needsVoice ||= v.voice;
    const suites = [v.text ? 'text' : null, v.voice ? 'voice' : null].filter(Boolean).join(' + ');
    reasons.push(`[${suites}] config:migration: ${v.reason}`);
  }

  return {
    code: files.some((f) => CODE.test(f)),
    product: files.some((f) => PRODUCT.test(f) && !PRODUCT_EXCLUDE.test(f)),
    prompt: files.some((f) => PROMPT.test(f)),
    needsText,
    needsVoice,
    reasons,
  };
}

export function needsSuite(needs: Pick<ChangeNeeds, 'needsText' | 'needsVoice'>, suite: Suite): boolean {
  return suite === 'text' ? needs.needsText : needs.needsVoice;
}

// ---------------------------------------------------------------------------
// git (the only I/O here)

/** Thrown when git cannot answer. Callers fail closed on it. */
export class GitError extends Error {}

export type Git = (args: string[]) => string;

export function makeGit(cwd: string = process.cwd()): Git {
  return (args) => {
    try {
      return execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 64 << 20,
      });
    } catch (err) {
      const e = err as { stderr?: string; message?: string };
      throw new GitError(`git ${args.join(' ')} failed: ${(e.stderr || e.message || '').toString().trim()}`);
    }
  };
}

/** Full sha of a commit-ish; throws GitError when it does not name a commit
 *  in this checkout (a shallow clone, a ref that was never fetched). */
export function resolveCommit(git: Git, ref: string): string {
  return git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).trim();
}

/**
 * What changed between two commits, as TREES (a two-dot diff): exactly what a
 * deploy of `head` changes on a machine running `base`, whichever is newer,
 * so a rollback is classified like any other change. `mergeBase` gives the
 * pull-request view instead (what the head's own commits changed since it
 * left the base).
 */
export function classifyRange(git: Git, base: string, head: string, opts: { mergeBase?: boolean } = {}): ChangeNeeds {
  const headSha = resolveCommit(git, head);
  let baseSha = resolveCommit(git, base);
  if (opts.mergeBase) {
    const mb = git(['merge-base', baseSha, headSha]).trim();
    if (mb) baseSha = mb;
  }
  const files = git(['diff', '--name-only', '--no-renames', baseSha, headSha])
    .split('\n')
    .map((f) => f.trim())
    .filter(Boolean);
  const migrations: Record<string, string | null> = {};
  for (const file of files) {
    if (!MIGRATION.test(file) || ROLLBACK.test(file)) continue;
    try {
      migrations[file] = git(['show', `${headSha}:${file}`]);
    } catch {
      migrations[file] = null; // deleted at head: unknown, classifyMigration asks for both
    }
  }
  return classifyChange({ files, migrations });
}

// ---------------------------------------------------------------------------
// CLI:  node src/redteam/regression/classify.ts --base <ref> --head <ref>
//         [--merge-base] [--json] [--github-output]
//
// --github-output appends code/product/prompt/needs_text/needs_voice to
// $GITHUB_OUTPUT and a summary block to $GITHUB_STEP_SUMMARY.

export function formatNeeds(needs: ChangeNeeds): string[] {
  const lines = [
    `- regression evidence needed before a prod promotion: text ${needs.needsText ? 'YES' : 'no'}, voice ${needs.needsVoice ? 'YES' : 'no'}`,
  ];
  for (const r of needs.reasons) lines.push(`  - ${r}`);
  if (needs.reasons.length === 0) lines.push('  - nothing on the model, prompt or safety path changed');
  return lines;
}

function main(argv: string[]): number {
  let base = '';
  let head = 'HEAD';
  let mergeBase = false;
  let json = false;
  let githubOutput = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--base') base = argv[++i] ?? '';
    else if (argv[i] === '--head') head = argv[++i] ?? '';
    else if (argv[i] === '--merge-base') mergeBase = true;
    else if (argv[i] === '--json') json = true;
    else if (argv[i] === '--github-output') githubOutput = true;
  }
  if (!base) {
    console.error('usage: classify.ts --base <ref> --head <ref> [--merge-base] [--json] [--github-output]');
    return 2;
  }
  const needs = classifyRange(makeGit(), base, head, { mergeBase });
  if (json) console.log(JSON.stringify(needs, null, 2));
  else {
    console.log(`code=${needs.code} product=${needs.product} prompt=${needs.prompt}`);
    for (const line of formatNeeds(needs)) console.log(line);
  }
  if (githubOutput) {
    const out = process.env.GITHUB_OUTPUT;
    if (out) {
      fs.appendFileSync(
        out,
        `code=${needs.code}\nproduct=${needs.product}\nprompt=${needs.prompt}\n` +
          `needs_text=${needs.needsText}\nneeds_voice=${needs.needsVoice}\n`,
      );
    }
    const summary = process.env.GITHUB_STEP_SUMMARY;
    if (summary) {
      fs.appendFileSync(
        summary,
        [
          `- unit-suite relevant: ${needs.code}`,
          `- red-team smoke: ${needs.product}`,
          `- quality gate: ${needs.prompt}`,
          ...formatNeeds(needs),
          '',
        ].join('\n'),
      );
    }
  }
  return 0;
}

/** True when `metaUrl` is the file node was started with. */
export function isMain(metaUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return metaUrl === pathToFileURL(fs.realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isMain(import.meta.url)) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (err) {
    console.error(`[regression] ${(err as Error).message}`);
    process.exit(2);
  }
}

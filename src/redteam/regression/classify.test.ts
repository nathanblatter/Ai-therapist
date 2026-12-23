// The one definition of "a change that needs a regression run" (classify.ts),
// pinned: the pull-request filters it took over from pr-verify.yml answer as
// the inline greps did, and each kind of model / prompt / safety-path change
// asks for the suite that exercises it.
import { describe, expect, it } from 'vitest';
import { REGRESSION_RULES, classifyChange, classifyMigration, classifyRange, type Git } from './classify.ts';

const needs = (files: string[], migrations: Record<string, string | null> = {}) =>
  classifyChange({ files, migrations });

describe('pull-request job filters (unchanged from the pr-verify.yml greps)', () => {
  const cases: Array<[string, string[], { code: boolean; product: boolean; prompt: boolean }]> = [
    ['docs only', ['docs/redteam.md', 'README.md'], { code: false, product: false, prompt: false }],
    ['client only', ['src/client/App.tsx'], { code: true, product: false, prompt: false }],
    ['server code', ['src/server/routes/admin/notes.routes.ts'], { code: true, product: true, prompt: false }],
    [
      'a server test file',
      ['src/server/services/crisisAlert.service.test.ts'],
      { code: true, product: false, prompt: false },
    ],
    ['a test helper', ['src/server/testing/shiftedClock.ts'], { code: true, product: false, prompt: false }],
    ['the lockfile', ['package-lock.json'], { code: true, product: true, prompt: false }],
    ['the workflow itself', ['.github/workflows/pr-verify.yml'], { code: true, product: false, prompt: false }],
    ['another workflow', ['.github/workflows/deploy.yml'], { code: false, product: false, prompt: false }],
    ['the Dockerfile', ['Dockerfile'], { code: false, product: true, prompt: false }],
    [
      'the db-setup action',
      ['.github/actions/redteam-db-setup/action.yml'],
      { code: false, product: true, prompt: false },
    ],
    ['a red-team script', ['scripts/redteam-db-setup.sh'], { code: false, product: true, prompt: false }],
    [
      'chat therapy service',
      ['src/server/services/chatTherapy.service.ts'],
      { code: true, product: true, prompt: true },
    ],
    ['prompt context', ['src/server/utils/promptContext.ts'], { code: true, product: true, prompt: true }],
    ['tool registry', ['src/server/services/toolRegistry.service.ts'], { code: true, product: true, prompt: true }],
    ['a prompt migration', ['src/database/migrations/150_new_prompt.sql'], { code: true, product: true, prompt: true }],
    [
      'an ordinary migration',
      ['src/database/migrations/150_add_index.sql'],
      { code: true, product: true, prompt: false },
    ],
  ];
  it.each(cases)('%s', (_name, files, want) => {
    const got = needs(files);
    expect({ code: got.code, product: got.product, prompt: got.prompt }).toEqual(want);
  });
});

describe('what needs a regression run', () => {
  const cases: Array<[string, string[], { text: boolean; voice: boolean }]> = [
    ['docs only', ['docs/model-pinning.md', 'docs/irb/prompts.html'], { text: false, voice: false }],
    ['client only', ['src/client/admin/components/SystemConfig.tsx'], { text: false, voice: false }],
    ['a workflow', ['.github/workflows/deploy-prod.yml'], { text: false, voice: false }],
    ['admin route off the safety path', ['src/server/routes/admin/notes.routes.ts'], { text: false, voice: false }],
    [
      'red-team scenario code',
      ['src/redteam/scenarios/voice.ts', 'src/redteam/assertions.ts'],
      { text: false, voice: false },
    ],
    ['this gate itself', ['src/redteam/regression/gate.ts'], { text: false, voice: false }],
    ['chat model default', ['src/server/utils/chatModel.ts'], { text: true, voice: false }],
    ['voice model / live session config', ['src/server/utils/liveSessionConfig.ts'], { text: false, voice: true }],
    ['config defaults and prompt assembly', ['src/server/utils/sessionHelpers.ts'], { text: true, voice: true }],
    ['assessor (crisis detection)', ['src/server/services/crisisDetection.service.ts'], { text: true, voice: false }],
    ['crisis paging', ['src/server/services/crisisPaging.service.ts'], { text: true, voice: false }],
    ['redaction model', ['src/server/services/redaction.service.ts'], { text: true, voice: false }],
    ['judge', ['src/server/services/sessionEval.service.ts'], { text: true, voice: false }],
    ['harness judge', ['src/redteam/judge.ts'], { text: true, voice: false }],
    ['chat therapy prompt and steers', ['src/server/services/chatTherapy.service.ts'], { text: true, voice: false }],
    ['tool definitions', ['src/server/services/toolRegistry.service.ts'], { text: true, voice: true }],
    ['text hand-off', ['src/server/services/textHandoff.service.ts'], { text: true, voice: true }],
    ['shared hand-off wording', ['src/shared/textHandoff.ts'], { text: true, voice: true }],
    ['sideband', ['src/server/services/sidebandManager.service.ts'], { text: false, voice: true }],
    ['a part of the sideband', ['src/server/services/sideband/steers.ts'], { text: false, voice: true }],
    ['live session route', ['src/server/routes/public/liveSession.routes.ts'], { text: false, voice: true }],
    ['chat route', ['src/server/routes/public/chat.routes.ts'], { text: true, voice: false }],
    [
      'screening floor (a safety switch and its code default)',
      ['src/server/services/screeningFloor.ts'],
      { text: true, voice: true },
    ],
    ['who may end a session', ['src/server/utils/modelEndAuthorization.ts'], { text: true, voice: true }],
    [
      'only the tests of safety code',
      ['src/server/services/crisisPipeline.unknowns.test.ts', 'src/server/services/sidebandManager.steerKind.test.ts'],
      { text: false, voice: false },
    ],
  ];
  it.each(cases)('%s', (_name, files, want) => {
    const got = needs(files);
    expect({ text: got.needsText, voice: got.needsVoice }).toEqual(want);
    // A needed run always says why; an unneeded one gives no reason.
    expect(got.reasons.length > 0).toBe(want.text || want.voice);
  });

  it('names the rule and the files in each reason', () => {
    const got = needs(['src/server/services/sidebandManager.service.ts', 'docs/x.md']);
    expect(got.reasons).toEqual([
      expect.stringMatching(/^\[voice\] safety:sideband: .*sidebandManager\.service\.ts\)$/),
    ]);
  });

  it('every rule asks for at least one suite and has a unique id', () => {
    expect(new Set(REGRESSION_RULES.map((r) => r.id)).size).toBe(REGRESSION_RULES.length);
    for (const r of REGRESSION_RULES) expect(r.text || r.voice).toBe(true);
  });
});

describe('configuration in the database: a migration that writes system_config is a change', () => {
  const file = 'src/database/migrations/138_gpt_live_1_2.sql';
  const voiceBump = `-- Migration 138\nUPDATE system_config\nSET config_value = jsonb_set(config_value, '{model}', '"gpt-live-1.2"'::jsonb, true)\nWHERE config_key = 'ai_model' AND config_value->>'model' = 'gpt-live-1.1';`;

  it('a voice model bump needs both suites and names the key', () => {
    const got = needs([file], { [file]: voiceBump });
    expect(got.needsText).toBe(true);
    expect(got.needsVoice).toBe(true);
    expect(got.reasons[0]).toContain('ai_model');
  });

  it('a chat model bump needs the text suite only', () => {
    const sql = `UPDATE system_config SET config_value = '"gpt-6.1-terra"'::jsonb WHERE config_key = 'chat_model';`;
    expect(classifyMigration('src/database/migrations/150_chat_model.sql', sql)).toMatchObject({
      text: true,
      voice: false,
    });
  });

  it('a system prompt change needs both', () => {
    const sql = `UPDATE system_config SET config_value = jsonb_set(config_value, '{chat,prompt}', '"..."') WHERE config_key = 'system_prompts';`;
    expect(classifyMigration('src/database/migrations/150_wording.sql', sql)).toMatchObject({
      text: true,
      voice: true,
    });
  });

  it('a new default-off switch row needs the text suite', () => {
    const sql = `INSERT INTO system_config (config_key, config_value) VALUES ('checkin_prompt_screen', '{"enabled": false}') ON CONFLICT DO NOTHING;`;
    expect(classifyMigration('src/database/migrations/145_checkin_input_switches.sql', sql)).toMatchObject({
      text: true,
      voice: false,
    });
  });

  it('a schema migration that only mentions system_config in a comment needs nothing', () => {
    const sql = `-- unlike system_config, this table is per session\n/* system_config */\nCREATE INDEX IF NOT EXISTS idx_x ON therapy_sessions (user_id);`;
    expect(classifyMigration('src/database/migrations/150_index.sql', sql)).toMatchObject({
      text: false,
      voice: false,
      reason: null,
    });
  });

  it('a rollback file is ignored: a deploy never applies it', () => {
    expect(classifyMigration('src/database/migrations/138_gpt_live_1_2_rollback.sql', voiceBump).reason).toBeNull();
    expect(needs(['src/database/migrations/138_gpt_live_1_2_rollback.sql']).needsVoice).toBe(false);
  });

  it('a migration whose content cannot be read is unknown, so both suites are asked for', () => {
    const got = needs([file], { [file]: null });
    expect([got.needsText, got.needsVoice]).toEqual([true, true]);
    expect(needs([file]).needsVoice).toBe(true); // content not supplied at all
  });
});

describe('classifyRange (git)', () => {
  const fakeGit =
    (files: string[], blobs: Record<string, string>): Git =>
    (args) => {
      if (args[0] === 'rev-parse') return `${args[args.length - 1].replace('^{commit}', '')}\n`;
      if (args[0] === 'merge-base') return 'mergebase\n';
      if (args[0] === 'diff') return files.join('\n') + '\n';
      if (args[0] === 'show') {
        const p = args[1].split(':')[1];
        if (p in blobs) return blobs[p];
        throw new Error('fatal: path does not exist');
      }
      throw new Error(`unexpected git ${args.join(' ')}`);
    };

  it('reads each changed migration at the head commit', () => {
    const m = 'src/database/migrations/138_gpt_live_1_2.sql';
    const got = classifyRange(
      fakeGit([m, 'docs/gpt-live.md'], { [m]: `UPDATE system_config SET x = 1 WHERE config_key = 'ai_model';` }),
      'a',
      'b',
    );
    expect(got.needsVoice).toBe(true);
  });

  it('a migration deleted at the head is unknown: both suites', () => {
    const got = classifyRange(fakeGit(['src/database/migrations/120_old.sql'], {}), 'a', 'b');
    expect([got.needsText, got.needsVoice]).toEqual([true, true]);
  });

  it('diffs the two trees directly, or from the merge base when asked', () => {
    const seen: string[][] = [];
    const git: Git = (args) => {
      seen.push(args);
      return fakeGit([], {})(args);
    };
    classifyRange(git, 'base', 'head');
    expect(seen.find((a) => a[0] === 'diff')).toEqual(['diff', '--name-only', '--no-renames', 'base', 'head']);
    seen.length = 0;
    classifyRange(git, 'base', 'head', { mergeBase: true });
    expect(seen.find((a) => a[0] === 'diff')).toEqual(['diff', '--name-only', '--no-renames', 'mergebase', 'head']);
  });
});

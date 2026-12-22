// The per-session version record writer (PRD R1): what it captures, that a
// capture is stable, and above all what happens when it cannot be written.
// Dependencies are injected; nothing here touches a database or a vendor.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  _resetSessionConfigRecordStateForTests,
  buildSessionConfigRecord,
  recordSessionConfig,
  sessionConfigRecordHealth,
  sessionConfigRecordStats,
  type CodeFacts,
  type RecordDeps,
  type SessionConfigRecordInput,
} from './sessionConfigRecord.service.js';
import { SAFETY_PROMPT_IDS, SESSION_CONFIG_RECORD_VERSION, promptHash } from '../utils/sessionConfigRecord.js';

const facts = (): CodeFacts => ({
  defaultAssessorModel: 'gpt-4o-mini',
  redactionModel: 'gpt-5',
  prompts: SAFETY_PROMPT_IDS.map((id) => ({ id, label: null, text: `text of ${id}` })),
});

const pgError = (code: string) => Object.assign(new Error(`pg ${code}`), { code });

function makeDeps(over: Partial<RecordDeps> = {}): RecordDeps {
  return {
    getConfig: async () => ({
      readable: true,
      config: {
        ai_model: { model: 'gpt-live-1.1' },
        features: { voice_enabled: true },
        crisis: { risk_check_min_score: 40 },
      },
    }),
    resolveConfiguredPrompt: async (sessionType) => ({
      text: `base prompt for ${sessionType}`,
      source: 'system_config',
      lastModified: '2026-11-30T10:00:00Z',
      modality: 'cbt',
    }),
    loadCodeFacts: async () => facts(),
    env: () => ({ LIVE_FILTERED_REPLY_HANDOFF: 'on' }),
    appCommit: () => 'abc1234',
    insertPromptVersions: vi.fn(async () => undefined),
    insertSessionConfigRecord: vi.fn(async () => true),
    insertFailedSessionConfigRecord: vi.fn(async () => true),
    ...over,
  };
}

const voice: SessionConfigRecordInput = {
  sessionId: 'live_1',
  channel: 'voice',
  voiceModel: 'gpt-live-1.1',
  voiceBackendModel: 'gpt-5.6-terra',
  sessionPrompt: 'base prompt for realtime + proactive arm',
};

beforeEach(() => {
  _resetSessionConfigRecordStateForTests();
});

describe('buildSessionConfigRecord', () => {
  it('captures models, prompt versions, the commit and every switch', async () => {
    const { snapshot, configHash, prompts } = await buildSessionConfigRecord(voice, makeDeps());
    expect(snapshot.version).toBe(SESSION_CONFIG_RECORD_VERSION);
    expect(snapshot.session).toEqual({ channel: 'voice', voice_vendor: 'openai', variant: 'standard' });
    expect(snapshot.models).toEqual({
      chat: null,
      voice: 'gpt-live-1.1',
      voice_backend: 'gpt-5.6-terra',
      assessor: 'gpt-4o-mini',
      redaction: 'gpt-5',
    });
    expect(snapshot.prompts.base).toEqual({
      hash: promptHash('base prompt for realtime'),
      label: 'system_config.system_prompts.realtime (saved 2026-11-30T10:00:00Z), modality cbt',
    });
    expect(snapshot.prompts.session.hash).toBe(promptHash('base prompt for realtime + proactive arm'));
    expect(Object.keys(snapshot.prompts.safety).sort()).toEqual([...SAFETY_PROMPT_IDS].sort());
    expect(snapshot.prompts.safety.risk_assessor).toBe(promptHash('text of risk_assessor'));
    expect(snapshot.switches['env.LIVE_FILTERED_REPLY_HANDOFF']).toEqual({ state: 'set', value: 'on' });
    expect(snapshot.switches['features.voice_enabled']).toEqual({ state: 'set', value: true });
    expect(snapshot.app_commit).toBe('abc1234');
    expect(snapshot.evaluated_config_fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(configHash).toMatch(/^[0-9a-f]{64}$/);
    // The wording behind every hash is handed over for prompt_versions.
    const stored = new Map(prompts.map((p) => [p.hash, p]));
    expect(stored.get(snapshot.prompts.base.hash)?.kind).toBe('base.realtime');
    expect(stored.get(snapshot.prompts.session.hash!)?.kind).toBe('session');
    expect(stored.get(snapshot.prompts.safety.risk_assessor)?.text).toBe('text of risk_assessor');
  });

  it('the same configuration gives the same hash for two sessions; a model change gives another', async () => {
    const a = await buildSessionConfigRecord(voice, makeDeps());
    const b = await buildSessionConfigRecord({ ...voice, sessionId: 'live_2' }, makeDeps());
    expect(b.configHash).toBe(a.configHash);
    const c = await buildSessionConfigRecord({ ...voice, voiceModel: 'gpt-live-1.2' }, makeDeps());
    expect(c.configHash).not.toBe(a.configHash);
  });

  it('a switch flipped between two sessions gives another hash', async () => {
    const a = await buildSessionConfigRecord(voice, makeDeps());
    const b = await buildSessionConfigRecord(voice, makeDeps({ env: () => ({}) }));
    expect(b.configHash).not.toBe(a.configHash);
  });

  it('per-session assignments (arm prompt, recovery start, commit) do not move the group key', async () => {
    const a = await buildSessionConfigRecord(voice, makeDeps());
    const b = await buildSessionConfigRecord(
      { ...voice, sessionPrompt: 'base prompt for realtime + reactive arm', variant: 'voice_resumed' },
      makeDeps({ appCommit: () => 'def5678' }),
    );
    expect(b.configHash).toBe(a.configHash);
    expect(b.snapshot.prompts.session.hash).not.toBe(a.snapshot.prompts.session.hash);
  });

  it('a typed chat records the chat model and no voice model', async () => {
    const { snapshot } = await buildSessionConfigRecord(
      { sessionId: 'c1', channel: 'chat', chatModel: 'gpt-5.2', sessionPrompt: 'p' },
      makeDeps(),
    );
    expect(snapshot.models.chat).toBe('gpt-5.2');
    expect(snapshot.models.voice).toBeNull();
    expect(snapshot.models.voice_backend).toBeNull();
    expect(snapshot.session.voice_vendor).toBeNull();
    expect(snapshot.prompts.base.label).toContain('system_prompts.chat');
  });

  it('the assessor override in system_config wins over the code default', async () => {
    const { snapshot } = await buildSessionConfigRecord(
      voice,
      makeDeps({ getConfig: async () => ({ readable: true, config: { crisis: { risk_model: 'gpt-5-mini' } } }) }),
    );
    expect(snapshot.models.assessor).toBe('gpt-5-mini');
  });

  it('an unreadable database is recorded as unknown everywhere it matters, never as a default', async () => {
    const resolveConfiguredPrompt = vi.fn();
    const { snapshot } = await buildSessionConfigRecord(
      voice,
      makeDeps({ getConfig: async () => ({ readable: false, config: {} }), resolveConfiguredPrompt }),
    );
    expect(snapshot.models.assessor).toBe('unknown');
    expect(snapshot.prompts.base.hash).toBe('unknown');
    expect(resolveConfiguredPrompt).not.toHaveBeenCalled();
    expect(snapshot.evaluated_config_fingerprint).toBe('unknown');
    expect(snapshot.switches['features.voice_enabled']).toEqual({ state: 'unknown' });
    expect(snapshot.switches['crisis_alert.enabled']).toEqual({ state: 'unknown' });
    // What the route itself resolved is still what it resolved.
    expect(snapshot.models.voice).toBe('gpt-live-1.1');
  });

  it('a prompt or model the code could not load is unknown, and still part of the hash', async () => {
    const broken: CodeFacts = { defaultAssessorModel: null, redactionModel: null, prompts: [] };
    const { snapshot, configHash } = await buildSessionConfigRecord(
      voice,
      makeDeps({ loadCodeFacts: async () => broken }),
    );
    expect(snapshot.models.assessor).toBe('unknown');
    expect(snapshot.models.redaction).toBe('unknown');
    for (const id of SAFETY_PROMPT_IDS) expect(snapshot.prompts.safety[id]).toBe('unknown');
    expect(configHash).not.toBe((await buildSessionConfigRecord(voice, makeDeps())).configHash);
  });

  it('a voice session whose model is not known records unknown, not a default', async () => {
    const { snapshot } = await buildSessionConfigRecord(
      { sessionId: 'lazy_1', channel: 'voice', variant: 'lazy', voiceModel: null },
      makeDeps(),
    );
    expect(snapshot.models.voice).toBe('unknown');
    expect(snapshot.session.voice_vendor).toBe('unknown');
    expect(snapshot.prompts.session.hash).toBeNull();
  });
});

describe('recordSessionConfig', () => {
  it('stores the prompt wording, then the record', async () => {
    const deps = makeDeps();
    await expect(recordSessionConfig({ ...voice, voiceModelReported: 'gpt-live-1.1' }, deps)).resolves.toBe('recorded');
    expect(deps.insertPromptVersions).toHaveBeenCalledTimes(1);
    const [sessionId, hash, snapshot, reported] = vi.mocked(deps.insertSessionConfigRecord).mock.calls[0];
    expect(sessionId).toBe('live_1');
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(snapshot.models.voice).toBe('gpt-live-1.1');
    expect(reported).toBe('gpt-live-1.1');
    expect(deps.insertFailedSessionConfigRecord).not.toHaveBeenCalled();
    expect(sessionConfigRecordStats()).toMatchObject({ recorded: 1, failed: 0, migrationMissing: 0 });
  });

  it('never overwrites: a session that already has a record keeps it', async () => {
    const deps = makeDeps({ insertSessionConfigRecord: vi.fn(async () => false) });
    await expect(recordSessionConfig(voice, deps)).resolves.toBe('already_recorded');
    expect(sessionConfigRecordStats().recorded).toBe(0);
  });

  it('write failure: does not reject, and marks the session as failed instead of leaving nothing', async () => {
    const deps = makeDeps({
      insertSessionConfigRecord: vi.fn(async () => {
        throw new Error('connection terminated');
      }),
    });
    await expect(recordSessionConfig(voice, deps)).resolves.toBe('failed');
    expect(deps.insertFailedSessionConfigRecord).toHaveBeenCalledWith(
      'live_1',
      SESSION_CONFIG_RECORD_VERSION,
      'connection terminated',
    );
    expect(sessionConfigRecordStats()).toMatchObject({ failed: 1, lastFailure: 'connection terminated' });
  });

  it('capture failure (a dependency throws): same path, the session is marked failed', async () => {
    const deps = makeDeps({
      getConfig: async () => {
        throw new Error('boom');
      },
    });
    await expect(recordSessionConfig(voice, deps)).resolves.toBe('failed');
    expect(deps.insertSessionConfigRecord).not.toHaveBeenCalled();
    expect(deps.insertFailedSessionConfigRecord).toHaveBeenCalledWith('live_1', SESSION_CONFIG_RECORD_VERSION, 'boom');
  });

  it('does not reject even when the failure marker cannot be written either', async () => {
    const deps = makeDeps({
      insertSessionConfigRecord: vi.fn(async () => {
        throw new Error('down');
      }),
      insertFailedSessionConfigRecord: vi.fn(async () => {
        throw new Error('still down');
      }),
    });
    await expect(recordSessionConfig(voice, deps)).resolves.toBe('failed');
  });

  it('prompt wording that cannot be stored does not cost the record', async () => {
    const deps = makeDeps({
      insertPromptVersions: vi.fn(async () => {
        throw new Error('value too long');
      }),
    });
    await expect(recordSessionConfig(voice, deps)).resolves.toBe('recorded');
    expect(deps.insertSessionConfigRecord).toHaveBeenCalledTimes(1);
  });

  it.each(['42P01', '42703'])(
    'migration 140 not applied (%s): no rejection, no failed-row attempt, counted as not recorded',
    async (code) => {
      const deps = makeDeps({
        insertPromptVersions: vi.fn(async () => {
          throw pgError(code);
        }),
      });
      await expect(recordSessionConfig(voice, deps)).resolves.toBe('migration_missing');
      await expect(recordSessionConfig({ ...voice, sessionId: 'live_2' }, deps)).resolves.toBe('migration_missing');
      expect(deps.insertSessionConfigRecord).not.toHaveBeenCalled();
      expect(deps.insertFailedSessionConfigRecord).not.toHaveBeenCalled();
      expect(sessionConfigRecordStats()).toMatchObject({ migrationMissing: 2, recorded: 0 });
    },
  );

  it('migration missing on the record table alone is the same outcome', async () => {
    const deps = makeDeps({
      insertSessionConfigRecord: vi.fn(async () => {
        throw pgError('42P01');
      }),
    });
    await expect(recordSessionConfig(voice, deps)).resolves.toBe('migration_missing');
    expect(deps.insertFailedSessionConfigRecord).not.toHaveBeenCalled();
  });
});

describe('sessionConfigRecordHealth (health strip, fifth component)', () => {
  const failing = () =>
    makeDeps({
      insertSessionConfigRecord: vi.fn(async () => {
        throw new Error('connection terminated: password for user x');
      }),
    });

  it('is unknown before the first capture of the process', () => {
    expect(sessionConfigRecordHealth()).toEqual({ status: 'unknown', since: null, detail: 'no_capture_since_start' });
  });

  it('is ok once a capture is written, since the first of the run', async () => {
    await recordSessionConfig(voice, makeDeps());
    const first = sessionConfigRecordHealth();
    expect(first).toMatchObject({ status: 'ok', detail: null });
    await recordSessionConfig({ ...voice, sessionId: 'live_2' }, makeDeps());
    expect(sessionConfigRecordHealth()).toEqual(first);
  });

  it('a session that already has its record counts as the writer working', async () => {
    await recordSessionConfig(voice, makeDeps({ insertSessionConfigRecord: vi.fn(async () => false) }));
    expect(sessionConfigRecordHealth().status).toBe('ok');
  });

  it('is degraded while captures fail, since the first failure, with a class and never the error text', async () => {
    await recordSessionConfig(voice, makeDeps());
    await recordSessionConfig({ ...voice, sessionId: 'live_2' }, failing());
    const first = sessionConfigRecordHealth();
    expect(first).toMatchObject({ status: 'degraded', detail: 'capture_failed' });
    expect(Number.isNaN(Date.parse(first.since!))).toBe(false);
    await recordSessionConfig({ ...voice, sessionId: 'live_3' }, failing());
    expect(sessionConfigRecordHealth()).toEqual(first);
    expect(JSON.stringify(first)).not.toContain('password');
  });

  it('a missing migration is degraded, and says which', async () => {
    const deps = makeDeps({
      insertPromptVersions: vi.fn(async () => {
        throw pgError('42P01');
      }),
    });
    await recordSessionConfig(voice, deps);
    expect(sessionConfigRecordHealth()).toMatchObject({ status: 'degraded', detail: 'migration_missing' });
  });

  it('recovers on the next capture that is written', async () => {
    await recordSessionConfig(voice, failing());
    expect(sessionConfigRecordHealth().status).toBe('degraded');
    await recordSessionConfig({ ...voice, sessionId: 'live_2' }, makeDeps());
    expect(sessionConfigRecordHealth()).toMatchObject({ status: 'ok', detail: null });
  });
});

describe('the running code (real loaders)', () => {
  it('loads every safety prompt in the registry, and a stable hash for each', async () => {
    // The real loader of the code's prompt constants; everything else faked.
    const real = await vi.importActual<typeof import('./sessionConfigRecord.service.js')>(
      './sessionConfigRecord.service.js',
    );
    const capture = async () => {
      real._resetSessionConfigRecordStateForTests();
      return real.buildSessionConfigRecord(voice, makeDeps({ loadCodeFacts: real._loadCodeFactsForTests }));
    };
    const first = await capture();
    for (const id of SAFETY_PROMPT_IDS) expect(first.snapshot.prompts.safety[id], id).toMatch(/^[0-9a-f]{64}$/);
    expect(first.snapshot.models.assessor).toBe('gpt-4o-mini');
    expect(first.snapshot.models.redaction).not.toBe('unknown');
    const second = await capture();
    expect(second.configHash).toBe(first.configHash);
  });
});

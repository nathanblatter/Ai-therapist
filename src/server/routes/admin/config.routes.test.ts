// Route coverage for the admin system_config write path (ai-therapist-275):
// allowlisted keys are upserted so a missing row becomes present, keys outside
// the allowlist keep the UPDATE-or-404 behaviour, and crisis_alert in
// particular is never created by this route.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import session from 'express-session';
import request from 'supertest';

const {
  getAllSystemConfigMock,
  getSystemConfigByKeyMock,
  updateSystemConfigMock,
  upsertSystemConfigMock,
  upsertFeaturesMock,
  setGuardedFlagMock,
  invalidateConfigCacheMock,
  logDataAccessMock,
  getLastConfigChangesMock,
  broadcastSystemAlertMock,
} = vi.hoisted(() => ({
  logDataAccessMock: vi.fn(),
  getLastConfigChangesMock: vi.fn(),
  broadcastSystemAlertMock: vi.fn(),
  upsertFeaturesMock: vi.fn(),
  setGuardedFlagMock: vi.fn(),
  getAllSystemConfigMock: vi.fn(),
  getSystemConfigByKeyMock: vi.fn(),
  updateSystemConfigMock: vi.fn(),
  upsertSystemConfigMock: vi.fn(),
  invalidateConfigCacheMock: vi.fn(),
}));

vi.mock('../../db/index.js', () => ({
  getAllSystemConfig: getAllSystemConfigMock,
  getSystemConfigByKey: getSystemConfigByKeyMock,
  updateSystemConfig: updateSystemConfigMock,
  upsertSystemConfig: upsertSystemConfigMock,
  upsertFeaturesKeepingGuardedFlags: upsertFeaturesMock,
  setGuardedFeatureFlagAudited: setGuardedFlagMock,
  ASSISTANT_AGENTS_API_FLAG: 'assistant_agents_api_enabled',
  logDataAccess: logDataAccessMock,
  getLastConfigChanges: getLastConfigChangesMock,
}));

vi.mock('../../utils/researcherRooms.js', () => ({ broadcastSystemAlert: broadcastSystemAlertMock }));

vi.mock('../../utils/sessionHelpers.js', () => ({
  getSystemPrompt: vi.fn(),
  invalidateConfigCache: invalidateConfigCacheMock,
  DEFAULT_MODALITY_PRESETS: {},
}));

import adminConfigRoutes, { UPSERTABLE_CONFIG_KEYS, auditValues } from './config.routes.js';

function appAs(role: string | null, username = 'researcher1') {
  const app = express();
  app.use(express.json());
  app.use(session({ secret: 'test', resave: false, saveUninitialized: true }));
  app.use((req, _res, next) => {
    if (role !== null) {
      req.session.userId = 7;
      req.session.userRole = role;
      req.session.username = username;
    }
    next();
  });
  app.use(adminConfigRoutes());
  return app;
}

function row(key: string, value: unknown, updatedBy: string | null = 'researcher1') {
  return {
    config_key: key,
    config_value: value,
    description: 'desc',
    updated_at: '2026-10-22T00:00:00.000Z',
    updated_by: updatedBy,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  // Default: the row does not exist (fresh database).
  updateSystemConfigMock.mockResolvedValue(null);
  upsertSystemConfigMock.mockImplementation(async (key: string, value: unknown, updatedBy: string) =>
    row(key, value, updatedBy),
  );
  // The real query keeps guarded flags as stored; here the stored row has the
  // assistant backend flag OFF (absent), so it is dropped from what comes back.
  upsertFeaturesMock.mockImplementation(async (value: Record<string, unknown>, updatedBy: string) => {
    const { assistant_agents_api_enabled: _ignored, ...rest } = value;
    return row('features', rest, updatedBy);
  });
  setGuardedFlagMock.mockImplementation(async (_flag: string, enabled: boolean, actor: { username: string }) => ({
    row: row('features', { chat_enabled: true, assistant_agents_api_enabled: enabled }, actor.username),
    previous: !enabled,
    changed: true,
  }));
});

describe('PUT /admin/api/config/:key (upsert path)', () => {
  it('rejects non-researcher callers before touching the store', async () => {
    const res = await request(appAs('therapist'))
      .put('/admin/api/config/grok_voice')
      .send({ value: { speed: 1.2 } });
    expect(res.status).toBe(403);
    expect(upsertSystemConfigMock).not.toHaveBeenCalled();
    expect(updateSystemConfigMock).not.toHaveBeenCalled();
  });

  it('creates a missing allowlisted row instead of reporting 404', async () => {
    const tuning = {
      vad: { threshold: 0.6, silence_duration_ms: 400, prefix_padding_ms: 333 },
      reasoning_effort: 'none',
      speed: 1.1,
    };
    const res = await request(appAs('researcher')).put('/admin/api/config/grok_voice').send({ value: tuning });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, key: 'grok_voice', value: tuning, updated_by: 'researcher1' });
    expect(upsertSystemConfigMock).toHaveBeenCalledWith(
      'grok_voice',
      tuning,
      'researcher1',
      UPSERTABLE_CONFIG_KEYS.grok_voice,
    );
    expect(updateSystemConfigMock).not.toHaveBeenCalled();
    expect(invalidateConfigCacheMock).toHaveBeenCalledTimes(1);
  });

  it('lets the email_notifications kill switch be set on a database without the row', async () => {
    const res = await request(appAs('researcher'))
      .put('/admin/api/config/email_notifications')
      .send({ value: { enabled: false } });
    expect(res.status).toBe(200);
    expect(upsertSystemConfigMock).toHaveBeenCalledWith(
      'email_notifications',
      { enabled: false },
      'researcher1',
      expect.any(String),
    );
  });

  it('404s for a key outside the allowlist when the row is missing (no row is created)', async () => {
    const res = await request(appAs('researcher'))
      .put('/admin/api/config/totally_new_key')
      .send({ value: { anything: true } });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Configuration key not found' });
    expect(upsertSystemConfigMock).not.toHaveBeenCalled();
    expect(updateSystemConfigMock).toHaveBeenCalledWith('totally_new_key', { anything: true }, 'researcher1');
    expect(invalidateConfigCacheMock).not.toHaveBeenCalled();
  });

  it('does not treat Object.prototype names as allowlisted keys', async () => {
    const res = await request(appAs('researcher'))
      .put('/admin/api/config/constructor')
      .send({ value: { anything: true } });
    expect(res.status).toBe(404);
    expect(upsertSystemConfigMock).not.toHaveBeenCalled();
  });

  it('still updates a non-allowlisted key whose row already exists', async () => {
    updateSystemConfigMock.mockResolvedValue(row('content_retention', { enabled: true }));
    const res = await request(appAs('researcher'))
      .put('/admin/api/config/content_retention')
      .send({ value: { enabled: true } });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, key: 'content_retention' });
    expect(upsertSystemConfigMock).not.toHaveBeenCalled();
  });

  it('rejects an empty value before any write', async () => {
    const res = await request(appAs('researcher')).put('/admin/api/config/grok_voice').send({});
    expect(res.status).toBe(400);
    expect(upsertSystemConfigMock).not.toHaveBeenCalled();
    expect(updateSystemConfigMock).not.toHaveBeenCalled();
  });

  it('keeps voices validation ahead of the upsert', async () => {
    const res = await request(appAs('researcher'))
      .put('/admin/api/config/voices')
      .send({ value: { voices: [{ value: 'eve', label: 'Eve', enabled: false }], default_voice: 'eve' } });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'At least one voice must be enabled' });
    expect(upsertSystemConfigMock).not.toHaveBeenCalled();
  });

  it('keeps languages validation ahead of the upsert', async () => {
    const res = await request(appAs('researcher'))
      .put('/admin/api/config/languages')
      .send({ value: { languages: [{ value: 'en', label: 'English', enabled: true }], default_language: 'fr' } });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'default_language must be one of the enabled languages' });
    expect(upsertSystemConfigMock).not.toHaveBeenCalled();
  });

  it('returns 500 and no cache invalidation when the store throws', async () => {
    upsertFeaturesMock.mockRejectedValueOnce(new Error('db down'));
    const res = await request(appAs('researcher'))
      .put('/admin/api/config/features')
      .send({ value: { chat_enabled: true } });
    expect(res.status).toBe(500);
    expect(invalidateConfigCacheMock).not.toHaveBeenCalled();
  });
});

// Every change through this route leaves a row in the data-access audit and
// is announced to researchers who are signed in (harness PRD R3 review, A2).
// Before this the only trace was updated_by, overwritten by the next save.
describe('PUT /admin/api/config/:key (audit and announcement)', () => {
  const fakeIo = { to: vi.fn() };
  beforeEach(() => {
    (global as unknown as { io?: unknown }).io = fakeIo;
  });
  afterEach(() => {
    delete (global as unknown as { io?: unknown }).io;
  });

  it('records who changed which key, from what, to what', async () => {
    getSystemConfigByKeyMock.mockResolvedValue(row('researcher_redaction_gate', { enabled: false }, 'someone'));
    updateSystemConfigMock.mockResolvedValue(row('researcher_redaction_gate', { enabled: true }));
    const res = await request(appAs('researcher', 'dr_a'))
      .put('/admin/api/config/researcher_redaction_gate')
      .send({ value: { enabled: true } });
    expect(res.status).toBe(200);
    expect(logDataAccessMock).toHaveBeenCalledTimes(1);
    expect(logDataAccessMock).toHaveBeenCalledWith({
      accessedBy: 7,
      role: 'researcher',
      action: 'config_flag_change',
      detail: {
        key: 'researcher_redaction_gate',
        old: { enabled: false },
        new: { enabled: true },
        changed: true,
        actor_username: 'dr_a',
        scope: 'all organisations',
      },
    });
  });

  it('records a save that created the row (old value null)', async () => {
    getSystemConfigByKeyMock.mockResolvedValue(null);
    await request(appAs('researcher'))
      .put('/admin/api/config/grok_voice')
      .send({ value: { speed: 1.2 } });
    expect(logDataAccessMock.mock.calls[0][0].detail).toMatchObject({ old: null, new: { speed: 1.2 }, changed: true });
  });

  // The System Config page saves all ten sections on every click.
  it('a save that altered nothing still saves, and is neither recorded nor announced', async () => {
    getSystemConfigByKeyMock.mockResolvedValue(row('grok_voice', { speed: 1.2, vad: { a: 1, b: 2 } }));
    const res = await request(appAs('researcher'))
      .put('/admin/api/config/grok_voice')
      .send({ value: { vad: { b: 2, a: 1 }, speed: 1.2 } });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, key: 'grok_voice', updated_by: 'researcher1' });
    expect(upsertSystemConfigMock).toHaveBeenCalledTimes(1);
    expect(invalidateConfigCacheMock).toHaveBeenCalledTimes(1);
    expect(logDataAccessMock).not.toHaveBeenCalled();
    expect(broadcastSystemAlertMock).not.toHaveBeenCalled();
  });

  it('records the stored value, not the submitted one, for a whole-features save', async () => {
    getSystemConfigByKeyMock.mockResolvedValue(row('features', { chat_enabled: true }));
    await request(appAs('researcher'))
      .put('/admin/api/config/features')
      .send({ value: { chat_enabled: false, assistant_agents_api_enabled: true } });
    expect(logDataAccessMock.mock.calls[0][0].detail.new).toEqual({ chat_enabled: false });
  });

  it('still saves, and says the old value was not read, when the read before the write fails', async () => {
    getSystemConfigByKeyMock.mockRejectedValue(new Error('db down'));
    const res = await request(appAs('researcher'))
      .put('/admin/api/config/grok_voice')
      .send({ value: { speed: 1.2 } });
    expect(res.status).toBe(200);
    expect(logDataAccessMock.mock.calls[0][0].detail).toMatchObject({ old: { not_read: true }, changed: null });
  });

  it('announces the key and who changed it to signed-in researchers, never the value', async () => {
    getSystemConfigByKeyMock.mockResolvedValue(null);
    await request(appAs('researcher', 'dr_a'))
      .put('/admin/api/config/grok_voice')
      .send({ value: { speed: 1.2 } });
    expect(broadcastSystemAlertMock).toHaveBeenCalledTimes(1);
    expect(broadcastSystemAlertMock).toHaveBeenCalledWith(fakeIo, 'system:config-changed', {
      key: 'grok_voice',
      changedBy: 'dr_a',
      changedAt: '2026-10-22T00:00:00.000Z',
    });
  });

  it('a failed announcement does not fail the save', async () => {
    getSystemConfigByKeyMock.mockResolvedValue(null);
    broadcastSystemAlertMock.mockImplementationOnce(() => {
      throw new Error('socket layer down');
    });
    const res = await request(appAs('researcher'))
      .put('/admin/api/config/grok_voice')
      .send({ value: { speed: 1.2 } });
    expect(res.status).toBe(200);
    expect(logDataAccessMock).toHaveBeenCalledTimes(1);
  });

  it('writes nothing when nothing was saved', async () => {
    getSystemConfigByKeyMock.mockResolvedValue(null);
    const refused = await request(appAs('therapist'))
      .put('/admin/api/config/grok_voice')
      .send({ value: { speed: 1.2 } });
    expect(refused.status).toBe(403);
    const missing = await request(appAs('researcher'))
      .put('/admin/api/config/not_a_real_key')
      .send({ value: { a: 1 } });
    expect(missing.status).toBe(404);
    upsertSystemConfigMock.mockRejectedValueOnce(new Error('db down'));
    const failed = await request(appAs('researcher'))
      .put('/admin/api/config/grok_voice')
      .send({ value: { speed: 1.2 } });
    expect(failed.status).toBe(500);
    expect(logDataAccessMock).not.toHaveBeenCalled();
    expect(broadcastSystemAlertMock).not.toHaveBeenCalled();
  });

  it('GET: each key carries who last changed it, from the audit; without the audit the page still loads', async () => {
    getAllSystemConfigMock.mockResolvedValue([
      row('features', { chat_enabled: true }, 'dr_c'),
      row('voices', {}, 'dr_c'),
    ]);
    getLastConfigChangesMock.mockResolvedValue({ features: { by: 'dr_b', at: '2026-12-20T10:00:00.000Z' } });
    const res = await request(appAs('researcher')).get('/admin/api/config');
    expect(res.status).toBe(200);
    expect(res.body.features).toMatchObject({
      updated_by: 'dr_c',
      last_change: { by: 'dr_b', at: '2026-12-20T10:00:00.000Z' },
    });
    expect(res.body.voices).not.toHaveProperty('last_change');

    getLastConfigChangesMock.mockRejectedValue(new Error('relation "data_access_log" does not exist'));
    const without = await request(appAs('researcher')).get('/admin/api/config');
    expect(without.status).toBe(200);
    expect(without.body.features).toMatchObject({ updated_by: 'dr_c' });
    expect(without.body.features).not.toHaveProperty('last_change');
  });

  it('a very large value is recorded as its size and fingerprint', () => {
    expect(auditValues('grok_voice', true, { enabled: false }, { enabled: true })).toEqual({
      old: { enabled: false },
      new: { enabled: true },
    });
    expect(auditValues('grok_voice', true, undefined, { enabled: true }).old).toBeNull();
    const big = { prompt: 'x'.repeat(200_000) };
    const { old, new: next } = auditValues('grok_voice', true, { prompt: 'short' }, big);
    expect(old).toEqual({ prompt: 'short' });
    expect(next).toMatchObject({ truncated: true, fp: expect.stringMatching(/^[0-9a-f]{12}$/) });
  });

  // The audit is read by every researcher of every organisation.
  it('crisis_alert: the on-call numbers are never copied into the audit row or the announcement', async () => {
    const before = {
      enabled: true,
      phone: '+1 (801) 555-0142',
      backup_phones: ['801-555-0177', '8015550188'],
      on_call: [{ name: 'Dr A', number: '+18015550142', email: 'dr.a@example.edu' }],
      quiet_hours: { start: 22, end: 7 },
      mode: 'sms',
    };
    const after = {
      ...before,
      enabled: false,
      phone: '+1 (801) 555-0199',
      on_call: [{ name: 'Dr A', number: '+18015550142', email: 'dr.b@example.edu' }],
    };
    getSystemConfigByKeyMock.mockResolvedValue(row('crisis_alert', before));
    updateSystemConfigMock.mockResolvedValueOnce(row('crisis_alert', after));
    const res = await request(appAs('researcher')).put('/admin/api/config/crisis_alert').send({ value: after });
    expect(res.status).toBe(200);

    const detail = logDataAccessMock.mock.calls[0][0].detail;
    const stored = JSON.stringify(detail);
    for (const secret of ['555-01', '80155501', '801) 555', 'example.edu', 'dr.a', 'dr.b']) {
      expect(stored).not.toContain(secret);
    }
    const fp = expect.stringMatching(/^[0-9a-f]{12}$/);
    // Plain settings are kept whole; the numbers say only whether they changed.
    expect(detail).toMatchObject({ key: 'crisis_alert', changed: true });
    expect(detail.old).toMatchObject({ enabled: true, mode: 'sms', quiet_hours: { start: 22, end: 7 } });
    expect(detail.new).toMatchObject({ enabled: false, mode: 'sms', quiet_hours: { start: 22, end: 7 } });
    expect(detail.old.phone).toEqual({ masked: 'changed', fp });
    expect(detail.new.phone).toEqual({ masked: 'changed', fp });
    expect(detail.old.phone.fp).not.toBe(detail.new.phone.fp);
    expect(detail.new.backup_phones).toEqual([
      { masked: 'unchanged', fp },
      { masked: 'unchanged', fp },
    ]);
    expect(detail.new.backup_phones[0].fp).toBe(detail.old.backup_phones[0].fp);
    expect(detail.new.on_call[0]).toEqual({
      name: 'Dr A',
      number: { masked: 'unchanged', fp },
      email: { masked: 'changed', fp },
    });

    expect(JSON.stringify(broadcastSystemAlertMock.mock.calls)).not.toMatch(/555|example\.edu/);
    expect(broadcastSystemAlertMock.mock.calls[0][2]).toEqual({
      key: 'crisis_alert',
      changedBy: 'researcher1',
      changedAt: expect.any(String),
    });
  });

  it('crisis_alert: a number is masked even when the old value could not be read', async () => {
    getSystemConfigByKeyMock.mockRejectedValue(new Error('db down'));
    updateSystemConfigMock.mockResolvedValueOnce(row('crisis_alert', { enabled: true, phone: '+18015550142' }));
    await request(appAs('researcher'))
      .put('/admin/api/config/crisis_alert')
      .send({ value: { enabled: true, phone: '+18015550142' } });
    const detail = logDataAccessMock.mock.calls[0][0].detail;
    expect(JSON.stringify(detail)).not.toContain('8015550142');
    expect(detail.old).toEqual({ not_read: true });
    expect(detail.new).toEqual({ enabled: true, phone: { masked: 'changed', fp: expect.any(String) } });
  });
});

describe('features.assistant_agents_api_enabled (guarded flag)', () => {
  it('a save of the whole features object never goes through the plain upsert', async () => {
    // A tab loaded while the flag was on saves an unrelated change later.
    const stale = { chat_enabled: false, assistant_agents_api_enabled: true };
    const res = await request(appAs('researcher')).put('/admin/api/config/features').send({ value: stale });
    expect(res.status).toBe(200);
    expect(upsertSystemConfigMock).not.toHaveBeenCalled();
    expect(updateSystemConfigMock).not.toHaveBeenCalled();
    expect(upsertFeaturesMock).toHaveBeenCalledWith(stale, 'researcher1', UPSERTABLE_CONFIG_KEYS.features);
    expect(setGuardedFlagMock).not.toHaveBeenCalled();
    // The response is the stored row, so the screen shows the flag as it is.
    expect(res.body.value).toEqual({ chat_enabled: false });
  });

  it('rejects a features value that is not an object', async () => {
    for (const value of [['assistant_agents_api_enabled'], 'on', 7]) {
      const res = await request(appAs('researcher')).put('/admin/api/config/features').send({ value });
      expect(res.status).toBe(400);
    }
    expect(upsertFeaturesMock).not.toHaveBeenCalled();
  });

  it('switches only through its own endpoint, passing who asked to the audited write', async () => {
    const res = await request(appAs('researcher', 'dr_lee'))
      .put('/admin/api/config/features/assistant-agents-api')
      .send({ enabled: true });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      success: true,
      enabled: true,
      previous: false,
      changed: true,
      updated_by: 'dr_lee',
    });
    expect(setGuardedFlagMock).toHaveBeenCalledWith(
      'assistant_agents_api_enabled',
      true,
      { userId: 7, username: 'dr_lee', role: 'researcher' },
      UPSERTABLE_CONFIG_KEYS.features,
    );
    expect(invalidateConfigCacheMock).toHaveBeenCalledTimes(1);
    expect(upsertFeaturesMock).not.toHaveBeenCalled();
    expect(upsertSystemConfigMock).not.toHaveBeenCalled();

    await request(appAs('researcher')).put('/admin/api/config/features/assistant-agents-api').send({ enabled: false });
    expect(setGuardedFlagMock.mock.calls[1].slice(0, 2)).toEqual(['assistant_agents_api_enabled', false]);
  });

  it('needs an explicit boolean: anything else changes nothing', async () => {
    for (const body of [{}, { enabled: 'true' }, { enabled: 1 }, { enabled: null }, { value: { enabled: true } }]) {
      const res = await request(appAs('researcher')).put('/admin/api/config/features/assistant-agents-api').send(body);
      expect(res.status).toBe(400);
    }
    expect(setGuardedFlagMock).not.toHaveBeenCalled();
    expect(invalidateConfigCacheMock).not.toHaveBeenCalled();
  });

  it('is researcher-only', async () => {
    for (const role of ['therapist', 'caseworker', 'participant']) {
      const res = await request(appAs(role)).put('/admin/api/config/features/assistant-agents-api').send({
        enabled: true,
      });
      expect(res.status).toBe(403);
    }
    expect(setGuardedFlagMock).not.toHaveBeenCalled();
  });

  it('reports failure, and invalidates nothing, when the audited write fails', async () => {
    setGuardedFlagMock.mockRejectedValueOnce(new Error('audit insert failed'));
    const res = await request(appAs('researcher'))
      .put('/admin/api/config/features/assistant-agents-api')
      .send({ enabled: true });
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/nothing was changed/);
    expect(invalidateConfigCacheMock).not.toHaveBeenCalled();
  });
});

describe('PUT /admin/api/config/crisis_alert (behaviour unchanged)', () => {
  it('is not in the upsert allowlist', () => {
    expect(Object.keys(UPSERTABLE_CONFIG_KEYS)).not.toContain('crisis_alert');
  });

  it('404s when the row is missing and never creates it', async () => {
    const res = await request(appAs('researcher'))
      .put('/admin/api/config/crisis_alert')
      .send({ value: { enabled: true, phone: '+15555550100' } });
    expect(res.status).toBe(404);
    expect(upsertSystemConfigMock).not.toHaveBeenCalled();
    expect(updateSystemConfigMock).toHaveBeenCalledWith(
      'crisis_alert',
      { enabled: true, phone: '+15555550100' },
      'researcher1',
    );
  });

  it('updates the existing row through the plain UPDATE path', async () => {
    const value = { enabled: false, phone: null };
    updateSystemConfigMock.mockResolvedValue(row('crisis_alert', value));
    const res = await request(appAs('researcher')).put('/admin/api/config/crisis_alert').send({ value });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, key: 'crisis_alert', value });
    expect(upsertSystemConfigMock).not.toHaveBeenCalled();
    expect(invalidateConfigCacheMock).toHaveBeenCalledTimes(1);
  });
});

describe('PUT /admin/api/config/adverse_event_draft_retry', () => {
  const put = (value: unknown) =>
    request(appAs('researcher')).put('/admin/api/config/adverse_event_draft_retry').send({ value });

  it.each([
    { enabled: true, since: '2026-08-01' },
    { enabled: true, since: '2026-08-01T00:00:00' },
    { enabled: true, since: '2026' },
    { enabled: true, since: null },
    { enabled: false, since: 'last week' },
    { enabled: 'true' },
    { since: '2026-08-01T00:00:00Z' },
    [],
  ])('refuses %j and saves nothing', async (value) => {
    const res = await put(value);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/full ISO 8601 time with an offset/);
    expect(upsertSystemConfigMock).not.toHaveBeenCalled();
  });

  it.each([
    { enabled: false },
    { enabled: true },
    { enabled: true, since: '2026-08-01T00:00:00Z' },
    { enabled: true, since: '2026-08-01T00:00:00-06:00' },
  ])('saves %j', async (value) => {
    expect((await put(value)).status).toBe(200);
    expect(upsertSystemConfigMock).toHaveBeenCalledTimes(1);
  });
});

describe('UPSERTABLE_CONFIG_KEYS', () => {
  it('covers every key the admin UI saves through this route', () => {
    for (const key of [
      'crisis_contact',
      'session_limits',
      'features',
      'ai_model',
      'transcription_model',
      'grok_voice',
      'client_logging',
      'voices',
      'languages',
      'system_prompts',
      'deployment_mode',
    ]) {
      expect(UPSERTABLE_CONFIG_KEYS, key).toHaveProperty(key);
    }
  });

  it('never includes runtime-written or dedicated-route keys', () => {
    for (const key of ['content_retention', 'data_retention', 'study_protocol', 'work_queue.last_sweep_date']) {
      expect(UPSERTABLE_CONFIG_KEYS).not.toHaveProperty(key);
    }
  });
});

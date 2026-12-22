// Admin read side of the per-session version record (PRD R1): the record
// endpoint, the prompt-wording endpoint, and the group key on the session
// list. A session without a record is reported as not recorded, with no
// values, in every case.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const mocks = vi.hoisted(() => ({
  listSessions: vi.fn(),
  countSessions: vi.fn(),
  getSessionConfigRecord: vi.fn(),
  getSessionConfigKeys: vi.fn(),
  getPromptVersion: vi.fn(),
  roles: [] as string[][],
}));

vi.mock('../../db/index.js', () => ({
  listSessions: mocks.listSessions,
  countSessions: mocks.countSessions,
  logDataAccess: vi.fn(),
  getSessionWithUser: vi.fn(),
  getAdminSessionMessages: vi.fn(),
  getActiveSessions: vi.fn(),
  getRedactionStatusBreakdown: vi.fn(),
  getSession: vi.fn(),
  updateSessionStatus: vi.fn(),
  deleteSession: vi.fn(),
  updateMessage: vi.fn(),
  deleteMessage: vi.fn(),
  projectSafeMetadata: vi.fn(),
  getSessionAccessInfo: vi.fn(),
  // Integrity flags (R2) ride on the same rows; here the view is "not on this database".
  getSessionIntegrityFlags: vi.fn(async () => null),
  getSessionIntegrityEvents: vi.fn(async () => null),
  IntegrityFilterUnavailableError: class extends Error {},
}));
vi.mock('../../db/sessionConfigRecords.queries.js', () => ({
  getSessionConfigRecord: mocks.getSessionConfigRecord,
  getSessionConfigKeys: mocks.getSessionConfigKeys,
  getPromptVersion: mocks.getPromptVersion,
}));
vi.mock('../../db/recording.queries.js', () => ({ getSessionRecording: vi.fn() }));
vi.mock('../../db/acousticFeatures.queries.js', () => ({ getParticipantRecordingForSession: vi.fn() }));
vi.mock('../../config/objectStorage.js', () => ({ headObject: vi.fn(), getObjectStream: vi.fn() }));
vi.mock('../../middleware/auth.js', () => ({
  requireRole:
    (...roles: string[]) =>
    (_req: unknown, _res: unknown, next: () => void) => {
      mocks.roles.push(roles);
      next();
    },
  requireFullContent: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('../../middleware/caseload.js', () => ({
  requireSessionClientAccess: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  requireMessageClientAccess: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  careTeamScopeId: () => null,
}));
vi.mock('../../middleware/org.js', () => ({ orgIdFor: async () => 1 }));
vi.mock('../../utils/adminBroadcast.js', () => ({ broadcastAdminEventForSession: vi.fn() }));
vi.mock('../../services/sessionName.service.js', () => ({ generateSessionNameAsync: vi.fn() }));

import adminSessionsRoutes from './sessions.routes.js';
import { registrySwitchIds } from '../../utils/sessionConfigRecord.js';

function makeApp() {
  const app = express();
  app.use((req, _res, next) => {
    req.session = { userId: 7, userRole: 'researcher' } as unknown as typeof req.session;
    next();
  });
  app.use(adminSessionsRoutes());
  return app;
}

const HASH = 'a'.repeat(64);

beforeEach(() => {
  for (const m of [
    mocks.listSessions,
    mocks.countSessions,
    mocks.getSessionConfigRecord,
    mocks.getSessionConfigKeys,
    mocks.getPromptVersion,
  ]) {
    m.mockReset();
  }
});

describe('GET /admin/api/sessions/:sessionId/config-record', () => {
  it('returns the record, with the switch registry for display', async () => {
    const row = { session_id: 's1', status: 'recorded', config_hash: HASH, voice_model: 'gpt-live-1.2' };
    mocks.getSessionConfigRecord.mockResolvedValue({ state: 'recorded', row });
    const res = await request(makeApp()).get('/admin/api/sessions/s1/config-record').expect(200);
    expect(res.body.state).toBe('recorded');
    expect(res.body.record).toEqual(row);
    expect(res.body.registry.switches).toEqual(registrySwitchIds());
  });

  it('no row: not recorded, and no values at all', async () => {
    mocks.getSessionConfigRecord.mockResolvedValue({ state: 'not_recorded', reason: 'no_record' });
    const res = await request(makeApp()).get('/admin/api/sessions/s1/config-record').expect(200);
    expect(res.body).toMatchObject({ state: 'not_recorded', reason: 'no_record' });
    expect(res.body.record).toBeUndefined();
  });

  it('migration 140 not applied: not recorded, not a 500', async () => {
    mocks.getSessionConfigRecord.mockResolvedValue({ state: 'not_recorded', reason: 'migration_missing' });
    const res = await request(makeApp()).get('/admin/api/sessions/s1/config-record').expect(200);
    expect(res.body).toMatchObject({ state: 'not_recorded', reason: 'migration_missing' });
    expect(res.body.record).toBeUndefined();
  });

  it('a failed capture: says so with the error, and still no values', async () => {
    mocks.getSessionConfigRecord.mockResolvedValue({
      state: 'failed',
      row: { session_id: 's1', status: 'failed', error: 'connection terminated', recorded_at: '2026-12-22T00:00:00Z' },
    });
    const res = await request(makeApp()).get('/admin/api/sessions/s1/config-record').expect(200);
    expect(res.body).toMatchObject({ state: 'failed', reason: 'write_failed', error: 'connection terminated' });
    expect(res.body.record).toBeUndefined();
  });

  it('a database error is a 500, never "not recorded"', async () => {
    mocks.getSessionConfigRecord.mockRejectedValue(new Error('timeout'));
    await request(makeApp()).get('/admin/api/sessions/s1/config-record').expect(500);
  });
});

describe('GET /admin/api/prompt-versions/:hash', () => {
  it('returns the stored wording', async () => {
    mocks.getPromptVersion.mockResolvedValue({
      prompt_hash: HASH,
      kind: 'risk_assessor',
      label: null,
      content: 'You are a clinical risk-assessment assistant',
      char_count: 44,
      first_seen_at: '2026-12-22T00:00:00Z',
      first_seen_commit: 'abc1234',
    });
    const res = await request(makeApp()).get(`/admin/api/prompt-versions/${HASH}`).expect(200);
    expect(res.body).toMatchObject({ hash: HASH, kind: 'risk_assessor', charCount: 44 });
    expect(res.body.content).toContain('risk-assessment');
  });

  it('rejects anything that is not a sha256, without a query', async () => {
    await request(makeApp()).get('/admin/api/prompt-versions/not-a-hash').expect(400);
    expect(mocks.getPromptVersion).not.toHaveBeenCalled();
  });

  it('404 for a hash never stored (or a missing table)', async () => {
    mocks.getPromptVersion.mockResolvedValue(null);
    await request(makeApp()).get(`/admin/api/prompt-versions/${HASH}`).expect(404);
  });

  it('is staff-only: therapists and researchers', () => {
    makeApp();
    expect(mocks.roles).toContainEqual(['therapist', 'researcher']);
  });
});

describe('GET /admin/api/sessions (version-record group key)', () => {
  beforeEach(() => {
    mocks.listSessions.mockResolvedValue([{ session_id: 'a' }, { session_id: 'b' }]);
    mocks.countSessions.mockResolvedValue(2);
  });

  it('each row carries config_hash and config_record_status', async () => {
    mocks.getSessionConfigKeys.mockResolvedValue(
      new Map([
        ['a', { config_hash: HASH, config_record_status: 'recorded', app_commit: 'abc1234' }],
        ['b', { config_hash: null, config_record_status: 'not_recorded', app_commit: null }],
      ]),
    );
    const res = await request(makeApp()).get('/admin/api/sessions').expect(200);
    expect(mocks.getSessionConfigKeys).toHaveBeenCalledWith(['a', 'b']);
    expect(res.body.sessions).toEqual([
      { session_id: 'a', config_hash: HASH, config_record_status: 'recorded', app_commit: 'abc1234', integrity: null },
      { session_id: 'b', config_hash: null, config_record_status: 'not_recorded', app_commit: null, integrity: null },
    ]);
  });

  it('?configHash= is passed to both the page and the count; absent means no filter', async () => {
    mocks.getSessionConfigKeys.mockResolvedValue(new Map());
    await request(makeApp()).get(`/admin/api/sessions?configHash=${HASH.toUpperCase()}`).expect(200);
    expect(mocks.listSessions.mock.calls[0][0]).toMatchObject({ configHash: HASH });
    expect(mocks.countSessions.mock.calls[0][0]).toMatchObject({ configHash: HASH });
    await request(makeApp()).get('/admin/api/sessions').expect(200);
    expect(mocks.listSessions.mock.calls[1][0]).toMatchObject({ configHash: null });
  });

  it('a failing key lookup still serves the list, without claiming "not recorded"', async () => {
    mocks.getSessionConfigKeys.mockRejectedValue(new Error('timeout'));
    const res = await request(makeApp()).get('/admin/api/sessions').expect(200);
    expect(res.body.sessions).toEqual([
      { session_id: 'a', integrity: null },
      { session_id: 'b', integrity: null },
    ]);
  });
});

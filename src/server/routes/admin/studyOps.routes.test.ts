import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

vi.mock('../../config/db.js', () => ({
  pool: { query: vi.fn().mockResolvedValue({ rows: [] }), connect: vi.fn(), on: vi.fn() },
}));

const mocks = vi.hoisted(() => ({
  getStudyOpsSummary: vi.fn().mockResolvedValue({
    enrollment: {},
    arm_balance: {},
    sessions_per_participant: {},
    conditions: [],
    deviations: {},
  }),
  listDeviations: vi.fn().mockResolvedValue([]),
  createDeviation: vi.fn().mockResolvedValue({ deviation_id: 1 }),
  updateDeviation: vi.fn().mockResolvedValue({ deviation_id: 1 }),
  deleteDeviation: vi.fn().mockResolvedValue(true),
  scanForDeviations: vi.fn().mockResolvedValue({ inserted: 0 }),
  deviationSessionInOrg: vi.fn().mockResolvedValue(true),
  isStudyOrganization: vi.fn().mockResolvedValue(true),
  DeviationScopeUnavailableError: class DeviationScopeUnavailableError extends Error {},
  getStudyProtocol: vi.fn().mockResolvedValue({
    enrollment_target: 40,
    expected_sessions_per_participant: 4,
    study_start: null,
    study_end: null,
    arm_imbalance_threshold: 0.15,
    protocol_id: '2025-519-BYU',
    principal_investigator: 'PI Name',
    study_title: null,
  }),
}));
vi.mock('../../db/index.js', () => mocks);
const configMocks = vi.hoisted(() => ({
  updateSystemConfig: vi.fn().mockResolvedValue({ config_value: {} }),
}));
vi.mock('../../db/config.queries.js', () => configMocks);

// The caller's organisation, as middleware/org.ts resolves it (its own
// contract is pinned in org.test.ts).
const orgMocks = vi.hoisted(() => ({ orgIdFor: vi.fn() }));
vi.mock('../../middleware/org.js', () => ({
  orgIdFor: orgMocks.orgIdFor,
  isAccountGone: (err: unknown) => (err as { code?: string } | null)?.code === 'account_not_found',
}));

import studyOpsRoutes from './studyOps.routes.js';

function appAs(role: string | null) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.session = role
      ? ({ userId: 1, userRole: role, username: 'tester' } as unknown as typeof req.session)
      : ({} as unknown as typeof req.session);
    next();
  });
  app.use(studyOpsRoutes());
  return app;
}

beforeEach(() => {
  Object.values(mocks).forEach((m) => {
    if ('mockClear' in m) m.mockClear();
  });
  orgMocks.orgIdFor.mockReset();
  orgMocks.orgIdFor.mockResolvedValue(7);
});

describe('study-ops role guards', () => {
  it('summary is readable by therapist and researcher, not participant', async () => {
    expect((await request(appAs('researcher')).get('/admin/api/study-ops/summary')).status).toBe(200);
    expect((await request(appAs('therapist')).get('/admin/api/study-ops/summary')).status).toBe(200);
    expect((await request(appAs('participant')).get('/admin/api/study-ops/summary')).status).toBe(403);
  });

  it('deviations list is researcher-only (therapist 403)', async () => {
    expect((await request(appAs('researcher')).get('/admin/api/study-ops/deviations')).status).toBe(200);
    expect((await request(appAs('therapist')).get('/admin/api/study-ops/deviations')).status).toBe(403);
  });

  it('scan + protocol writes are researcher-only', async () => {
    expect((await request(appAs('therapist')).post('/admin/api/study-ops/scan')).status).toBe(403);
    expect((await request(appAs('researcher')).post('/admin/api/study-ops/scan')).status).toBe(200);
  });
});

describe('deviation validation', () => {
  it('rejects an auto-only category on manual create', async () => {
    const res = await request(appAs('researcher'))
      .post('/admin/api/study-ops/deviations')
      .send({ category: 'arm_imbalance', description: 'x' });
    expect(res.status).toBe(400);
    expect(mocks.createDeviation).not.toHaveBeenCalled();
  });

  it('accepts a valid manual deviation', async () => {
    const res = await request(appAs('researcher'))
      .post('/admin/api/study-ops/deviations')
      .send({ category: 'procedure', severity: 'minor', description: 'consent form typo' });
    expect(res.status).toBe(201);
    expect(mocks.createDeviation).toHaveBeenCalled();
  });

  it('requires a description', async () => {
    const res = await request(appAs('researcher'))
      .post('/admin/api/study-ops/deviations')
      .send({ category: 'procedure', description: '   ' });
    expect(res.status).toBe(400);
  });

  it('404s when deleting a non-manual / missing row', async () => {
    mocks.deleteDeviation.mockResolvedValueOnce(false);
    const res = await request(appAs('researcher')).delete('/admin/api/study-ops/deviations/9');
    expect(res.status).toBe(404);
  });

  it('validates protocol numeric bounds', async () => {
    const res = await request(appAs('researcher'))
      .put('/admin/api/study-ops/protocol')
      .send({ enrollment_target: 40, expected_sessions_per_participant: 4, arm_imbalance_threshold: 2 });
    expect(res.status).toBe(400);
  });

  it('keeps stored study identifiers when the PUT omits them, and clears on empty string', async () => {
    const base = { enrollment_target: 40, expected_sessions_per_participant: 4, arm_imbalance_threshold: 0.1 };
    let res = await request(appAs('researcher')).put('/admin/api/study-ops/protocol').send(base);
    expect(res.status).toBe(200);
    expect(configMocks.updateSystemConfig).toHaveBeenLastCalledWith(
      'study_protocol',
      expect.objectContaining({
        protocol_id: '2025-519-BYU',
        principal_investigator: 'PI Name',
        study_title: null,
      }),
      'tester',
    );

    res = await request(appAs('researcher'))
      .put('/admin/api/study-ops/protocol')
      .send({ ...base, principal_investigator: '', study_title: '  AI Therapist Phase 1 ' });
    expect(res.status).toBe(200);
    expect(configMocks.updateSystemConfig).toHaveBeenLastCalledWith(
      'study_protocol',
      expect.objectContaining({
        protocol_id: '2025-519-BYU',
        principal_investigator: null,
        study_title: 'AI Therapist Phase 1',
      }),
      'tester',
    );
  });

  it('rejects a non-string study identifier', async () => {
    const res = await request(appAs('researcher')).put('/admin/api/study-ops/protocol').send({
      enrollment_target: 40,
      expected_sessions_per_participant: 4,
      arm_imbalance_threshold: 0.1,
      protocol_id: 42,
    });
    expect(res.status).toBe(400);
  });
});

// Harness audit row 12 (iii): deviations had no organisation at all, so any
// researcher of any organisation read, edited and deleted every row.
describe('deviations are scoped to the caller organisation', () => {
  const researcher = () => request(appAs('researcher'));

  it('list, create, update and delete all pass the caller organisation', async () => {
    await researcher().get('/admin/api/study-ops/deviations?status=all');
    expect(mocks.listDeviations).toHaveBeenCalledWith(7, 'all', expect.any(Number));

    await researcher().post('/admin/api/study-ops/deviations').send({ category: 'procedure', description: 'x' });
    expect(mocks.createDeviation).toHaveBeenCalledWith(expect.objectContaining({ organization_id: 7 }));

    await researcher().patch('/admin/api/study-ops/deviations/3').send({ status: 'acknowledged' });
    expect(mocks.updateDeviation).toHaveBeenCalledWith(
      7,
      3,
      expect.objectContaining({ status: 'acknowledged' }),
      'tester',
    );

    await researcher().delete('/admin/api/study-ops/deviations/3');
    expect(mocks.deleteDeviation).toHaveBeenCalledWith(7, 3);
  });

  it("another organisation's row does not exist for the caller (404, never 403)", async () => {
    mocks.updateDeviation.mockResolvedValueOnce(null);
    expect((await researcher().patch('/admin/api/study-ops/deviations/3').send({ status: 'resolved' })).status).toBe(
      404,
    );
    mocks.deleteDeviation.mockResolvedValueOnce(false);
    expect((await researcher().delete('/admin/api/study-ops/deviations/3')).status).toBe(404);
  });

  it("a deviation cannot name another organisation's session: same answer as a session that does not exist", async () => {
    mocks.deviationSessionInOrg.mockResolvedValueOnce(false);
    const res = await researcher()
      .post('/admin/api/study-ops/deviations')
      .send({ category: 'procedure', description: 'x', session_id: 'their-session' });
    expect(res.status).toBe(404);
    expect(mocks.deviationSessionInOrg).toHaveBeenCalledWith(7, 'their-session');
    expect(mocks.createDeviation).not.toHaveBeenCalled();
  });

  it('the automatic scan is the study organisation only', async () => {
    mocks.isStudyOrganization.mockResolvedValueOnce(false);
    expect((await researcher().post('/admin/api/study-ops/scan')).status).toBe(403);
    expect(mocks.scanForDeviations).not.toHaveBeenCalled();
  });

  it('a write by another organisation before migration 157 is refused, not filed unscoped', async () => {
    mocks.createDeviation.mockRejectedValueOnce(new mocks.DeviationScopeUnavailableError('no column'));
    const res = await researcher()
      .post('/admin/api/study-ops/deviations')
      .send({ category: 'procedure', description: 'x' });
    expect(res.status).toBe(403);
  });

  it.each([
    ['get', '/admin/api/study-ops/deviations'],
    ['post', '/admin/api/study-ops/deviations'],
    ['patch', '/admin/api/study-ops/deviations/3'],
    ['delete', '/admin/api/study-ops/deviations/3'],
    ['post', '/admin/api/study-ops/scan'],
  ] as const)(
    '%s %s: an account whose row is gone is denied (403), nothing is read or written',
    async (method, url) => {
      orgMocks.orgIdFor.mockRejectedValue(Object.assign(new Error('Access denied'), { code: 'account_not_found' }));
      const res = await researcher()[method](url).send({ category: 'procedure', description: 'x', status: 'open' });
      expect(res.status).toBe(403);
      for (const fn of [mocks.listDeviations, mocks.createDeviation, mocks.updateDeviation, mocks.deleteDeviation]) {
        expect(fn).not.toHaveBeenCalled();
      }
      expect(mocks.scanForDeviations).not.toHaveBeenCalled();
    },
  );

  it('a failed organisation lookup refuses the request (500): never served unscoped', async () => {
    orgMocks.orgIdFor.mockRejectedValue(new Error('db down'));
    expect((await researcher().get('/admin/api/study-ops/deviations')).status).toBe(500);
    expect(mocks.listDeviations).not.toHaveBeenCalled();
  });
});

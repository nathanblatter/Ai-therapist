import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

// Mock the DB pool (db/index.js pulls in every query module at import time).
const { poolQuery } = vi.hoisted(() => ({ poolQuery: vi.fn() }));
vi.mock('../../config/db.js', () => ({
  pool: { query: poolQuery, connect: vi.fn(), on: vi.fn() },
}));

// Mock the export service so the route never builds a real dataset.
const { buildDatasetMock, streamMock } = vi.hoisted(() => ({
  buildDatasetMock: vi.fn().mockResolvedValue({ asOf: '2026-08-31T23:59:59Z', main: [], transcripts: null }),
  streamMock: vi.fn(),
}));
vi.mock('../../services/datasetExport.service.js', () => ({
  buildDataset: buildDatasetMock,
  streamDatasetZip: (_r: unknown, res: { end: () => void }) => {
    streamMock();
    res.end();
    return Promise.resolve();
  },
}));

import exportRoutes from './export.routes.js';

// The caller's organisation as login stamps it on the session; `null` leaves
// it for orgIdFor to look up (a session from before organisations).
function appAs(role: string | null, sessionOrgId: number | null = 7) {
  const app = express();
  app.use((req, _res, next) => {
    req.session = role
      ? ({
          userId: 1,
          userRole: role,
          username: 'tester',
          ...(sessionOrgId === null ? {} : { orgId: sessionOrgId }),
        } as unknown as typeof req.session)
      : ({} as unknown as typeof req.session);
    next();
  });
  app.use(exportRoutes());
  return app;
}

beforeEach(() => {
  buildDatasetMock.mockClear();
  streamMock.mockClear();
  poolQuery.mockReset().mockResolvedValue({ rows: [] });
});

describe('GET /admin/api/export/dataset role guard', () => {
  it('allows a researcher (200, streams a zip)', async () => {
    const res = await request(appAs('researcher')).get('/admin/api/export/dataset');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('zip');
    expect(buildDatasetMock).toHaveBeenCalled();
  });

  it('forbids a therapist (403) — de-identified dataset is researcher-only', async () => {
    const res = await request(appAs('therapist')).get('/admin/api/export/dataset');
    expect(res.status).toBe(403);
    expect(buildDatasetMock).not.toHaveBeenCalled();
  });

  it('rejects an unauthenticated request (401)', async () => {
    const res = await request(appAs(null)).get('/admin/api/export/dataset');
    expect(res.status).toBe(401);
  });

  it('validates asOf', async () => {
    const res = await request(appAs('researcher')).get('/admin/api/export/dataset?asOf=not-a-date');
    expect(res.status).toBe(400);
  });

  it('passes includeTranscripts through to the builder', async () => {
    await request(appAs('researcher')).get('/admin/api/export/dataset?includeTranscripts=true');
    expect(buildDatasetMock).toHaveBeenCalledWith(expect.any(String), { includeTranscripts: true, orgId: 7 });
  });
});

// Harness hardening, row 12(b): the dataset is the caller's organisation's
// rows only. The route's part is to pass the organisation to the builder
// (every query applies it in SQL, see db/datasetExport.orgScope.test.ts) and
// never to fall back to the unscoped build.
describe('GET /admin/api/export/dataset organisation scope', () => {
  it("builds with the researcher's own organisation", async () => {
    await request(appAs('researcher', 12)).get('/admin/api/export/dataset');
    expect(buildDatasetMock.mock.calls.map((c) => c[1])).toEqual([{ includeTranscripts: false, orgId: 12 }]);
  });

  it('resolves the organisation of a session that carries none', async () => {
    poolQuery.mockImplementation(async (sql: unknown) =>
      String(sql).includes('SELECT organization_id FROM users') ? { rows: [{ organization_id: 31 }] } : { rows: [] },
    );
    const res = await request(appAs('researcher', null)).get('/admin/api/export/dataset');
    expect(res.status).toBe(200);
    expect(buildDatasetMock.mock.calls.map((c) => c[1])).toEqual([{ includeTranscripts: false, orgId: 31 }]);
  });

  it('an organisation lookup that fails is a 500, never an unscoped export', async () => {
    poolQuery.mockRejectedValue(new Error('db down'));
    const res = await request(appAs('researcher', null)).get('/admin/api/export/dataset');
    expect(res.status).toBe(500);
    expect(buildDatasetMock).not.toHaveBeenCalled();
    expect(streamMock).not.toHaveBeenCalled();
  });

  it('an organisation that cannot be resolved at all is a 500, never an unscoped export', async () => {
    // No organization_id on the user row and no irb-study organisation.
    const res = await request(appAs('researcher', null)).get('/admin/api/export/dataset');
    expect(res.status).toBe(500);
    expect(buildDatasetMock).not.toHaveBeenCalled();
  });

  it('records the organisation in the data-access audit row', async () => {
    await request(appAs('researcher', 12)).get('/admin/api/export/dataset?asOf=2026-08-31T23:59:59Z');
    const audit = poolQuery.mock.calls.find(([sql]) => String(sql).includes('data_access_log'));
    expect(audit, 'the audit insert').toBeDefined();
    const detail = JSON.parse(String((audit![1] as unknown[])[5]));
    expect(detail).toEqual({ asOf: '2026-08-31T23:59:59Z', includeTranscripts: false, orgId: 12 });
  });
});

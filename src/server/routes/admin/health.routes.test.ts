// Admin health strip API (PRD S3): every staff role may read it, nobody else,
// and the body is the four-component snapshot and nothing more.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const { healthMock } = vi.hoisted(() => ({ healthMock: vi.fn() }));
vi.mock('../../services/harnessHealth.service.js', () => ({ getHarnessHealth: healthMock }));

import adminHealthRoutes from './health.routes.js';

const SNAPSHOT = {
  status: 'degraded',
  checkedAt: '2026-12-22T18:00:00.000Z',
  components: [
    { component: 'risk_assessor', status: 'ok', since: '2026-12-22T17:00:00.000Z', detail: null, source: 'process' },
    {
      component: 'redaction',
      status: 'degraded',
      since: '2026-12-14T03:00:00.000Z',
      detail: 'other:model_not_found',
      source: 'process',
    },
    {
      component: 'paging',
      status: 'degraded',
      since: '2026-12-22T16:00:00.000Z',
      detail: 'disabled',
      source: 'config',
    },
    {
      component: 'vendor',
      status: 'unknown',
      since: '2026-12-22T16:00:00.000Z',
      detail: 'no_session_since_start',
      source: 'process',
    },
  ],
};

function appAs(role: string | null) {
  const app = express();
  app.use((req, _res, next) => {
    req.session = role
      ? ({ userId: 1, userRole: role, username: 'tester' } as unknown as typeof req.session)
      : ({} as unknown as typeof req.session);
    next();
  });
  app.use(adminHealthRoutes());
  return app;
}

beforeEach(() => {
  healthMock.mockReset().mockResolvedValue(SNAPSHOT);
});

describe('GET /admin/api/health', () => {
  it('serves every staff role and nobody else', async () => {
    for (const role of ['therapist', 'researcher', 'caseworker']) {
      expect((await request(appAs(role)).get('/admin/api/health')).status).toBe(200);
    }
    for (const role of ['participant', 'demo']) {
      expect((await request(appAs(role)).get('/admin/api/health')).status).toBe(403);
    }
    expect((await request(appAs(null)).get('/admin/api/health')).status).toBe(401);
    expect(healthMock).toHaveBeenCalledTimes(3);
  });

  it('returns the snapshot as read, uncached, with unknown kept as unknown', async () => {
    const res = await request(appAs('caseworker')).get('/admin/api/health');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual(SNAPSHOT);
    expect(res.body.components.find((c: { component: string }) => c.component === 'vendor').status).toBe('unknown');
  });

  it('a failed read is an error, never an empty "all ok"', async () => {
    healthMock.mockRejectedValue(new Error('boom'));
    const res = await request(appAs('researcher')).get('/admin/api/health');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Failed to read harness health' });
  });
});

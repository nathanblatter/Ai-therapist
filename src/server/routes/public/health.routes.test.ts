// Deep health check (ai-therapist-159): /health stays shallow; /health/deep
// proves the DB path and returns 503 when it fails, so the container
// healthcheck and uptime monitor stop reporting a DB-less prod as healthy.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const { pingMock, snapshotMock } = vi.hoisted(() => ({ pingMock: vi.fn(), snapshotMock: vi.fn() }));
vi.mock('../../db/health.queries.js', () => ({ pingDatabase: pingMock, getDatabasePoolStats: () => null }));
vi.mock('../../services/redactionHealth.service.js', () => ({ redactionHealthSnapshot: snapshotMock }));

const REDACTION_OK = {
  status: 'ok',
  consecutiveFailures: 0,
  failedSessions: 0,
  failingSince: null,
  lastError: null,
  lastSuccessAt: null,
};
const REDACTION_FAILING = {
  status: 'degraded',
  consecutiveFailures: 49,
  failedSessions: 12,
  failingSince: '2026-12-14T03:00:00.000Z',
  lastError: { kind: 'other', status: 404, code: 'model_not_found' },
  lastSuccessAt: null,
};

import healthRoutes from './health.routes.js';

function app() {
  const a = express();
  a.use(healthRoutes());
  return a;
}

beforeEach(() => {
  pingMock.mockReset();
  snapshotMock.mockReset().mockReturnValue(REDACTION_OK);
});

describe('health routes', () => {
  it('/health is shallow and never touches the DB', async () => {
    const res = await request(app()).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(pingMock).not.toHaveBeenCalled();
  });

  it('/health/deep returns 200 with db:true when the ping succeeds', async () => {
    pingMock.mockResolvedValue(true);
    const res = await request(app()).get('/health/deep');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok', db: true });
  });

  it('/health/deep reports failing session redaction as degraded but keeps HTTP 200 (ai-therapist-485)', async () => {
    // A 503 would roll back the deploy that fixes it and page the on-call via
    // the uptime check; redaction runs after the session, so it is a reading.
    pingMock.mockResolvedValue(true);
    snapshotMock.mockReturnValue(REDACTION_FAILING);
    const res = await request(app()).get('/health/deep');
    expect(res.status).toBe(200);
    expect(res.body.redaction).not.toHaveProperty('failedSessions');
    expect(res.body).toMatchObject({
      status: 'degraded',
      db: true,
      redaction: {
        status: 'degraded',
        since: '2026-12-14T03:00:00.000Z',
        error: { kind: 'other', status: 404, code: 'model_not_found' },
      },
    });
  });

  it('/health/deep says only redaction:ok while redaction is healthy', async () => {
    pingMock.mockResolvedValue(true);
    const res = await request(app()).get('/health/deep');
    expect(res.body.redaction).toEqual({ status: 'ok' });
  });

  it('/health/deep returns 503 with db:false when the ping fails', async () => {
    pingMock.mockResolvedValue(false);
    const res = await request(app()).get('/health/deep');
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ status: 'degraded', db: false });
  });
});

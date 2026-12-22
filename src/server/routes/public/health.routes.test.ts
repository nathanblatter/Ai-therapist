// Deep health check (ai-therapist-159): /health stays shallow; /health/deep
// proves the DB path and returns 503 when it fails, so the container
// healthcheck and uptime monitor stop reporting a DB-less prod as healthy.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const { pingMock, snapshotMock, harnessMock } = vi.hoisted(() => ({
  pingMock: vi.fn(),
  snapshotMock: vi.fn(),
  harnessMock: vi.fn(),
}));
vi.mock('../../services/harnessHealth.service.js', () => ({ getHarnessHealth: harnessMock }));
vi.mock('../../db/health.queries.js', () => ({ pingDatabase: pingMock, getDatabasePoolStats: () => null }));
vi.mock('../../services/redactionHealth.service.js', () => ({ redactionHealthSnapshot: snapshotMock }));

const REDACTION_OK = {
  status: 'ok',
  consecutiveFailures: 0,
  failedSessions: 0,
  failingSince: null,
  lastError: null,
  lastSuccessAt: null,
  okSince: null,
};
const HARNESS_OK = {
  status: 'ok',
  checkedAt: '2026-12-22T18:00:00.000Z',
  components: ['risk_assessor', 'redaction', 'paging', 'vendor'].map((component) => ({
    component,
    status: 'ok',
    since: '2026-12-22T17:00:00.000Z',
    detail: null,
    source: 'process',
  })),
};
/** What the public route may show of a snapshot: component, status, since. */
const publicView = (h: { status: string; checkedAt: string; components: Array<Record<string, unknown>> }) => ({
  status: h.status,
  checkedAt: h.checkedAt,
  components: h.components.map((c) => ({ component: c.component, status: c.status, since: c.since })),
});
const REDACTION_FAILING = {
  status: 'degraded',
  consecutiveFailures: 49,
  failedSessions: 12,
  failingSince: '2026-12-14T03:00:00.000Z',
  lastError: { kind: 'other', status: 404, code: 'model_not_found' },
  lastSuccessAt: null,
  okSince: null,
};

import healthRoutes, { HEALTH_BLOCK_TIMEOUT_MS } from './health.routes.js';

function app() {
  const a = express();
  a.use(healthRoutes());
  return a;
}

beforeEach(() => {
  pingMock.mockReset();
  snapshotMock.mockReset().mockReturnValue(REDACTION_OK);
  harnessMock.mockReset().mockResolvedValue(HARNESS_OK);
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

  // PRD S3: the health strip's block rides on the deep check as a reading.
  it('/health/deep carries the four-component health block', async () => {
    pingMock.mockResolvedValue(true);
    const res = await request(app()).get('/health/deep');
    expect(res.status).toBe(200);
    expect(res.body.health).toEqual(publicView(HARNESS_OK));
  });

  it('/health/deep stays 200 with status ok when paging, vendor or the assessor is degraded or unknown', async () => {
    // Same reason as redaction: a 503 rolls back the deploy and pages through
    // the uptime check. The block is a reading; `status` keeps its meaning.
    pingMock.mockResolvedValue(true);
    const degraded = {
      ...HARNESS_OK,
      status: 'degraded',
      components: [
        { component: 'risk_assessor', status: 'degraded', since: 'a', detail: 'quota', source: 'process' },
        { component: 'redaction', status: 'ok', since: null, detail: 'no_backlog', source: 'database' },
        { component: 'paging', status: 'degraded', since: 'b', detail: 'no_channel_configured', source: 'config' },
        { component: 'vendor', status: 'unknown', since: 'c', detail: 'no_session_since_start', source: 'process' },
      ],
    };
    harnessMock.mockResolvedValue(degraded);
    const res = await request(app()).get('/health/deep');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.health).toEqual(publicView(degraded));
  });

  it('/health/deep is public: no detail, no source and no error class from the health block', async () => {
    // "paging: no_channel_configured" on an unauthenticated route would tell
    // anyone the on-call cannot be reached. Admins read it at /admin/api/health.
    pingMock.mockResolvedValue(true);
    harnessMock.mockResolvedValue({
      status: 'degraded',
      checkedAt: '2026-12-22T18:00:00.000Z',
      somethingAddedLater: 'must not leak',
      components: [
        {
          component: 'risk_assessor',
          status: 'degraded',
          since: 'a',
          detail: 'quota:insufficient_quota',
          source: 'process',
        },
        { component: 'redaction', status: 'degraded', since: 'b', detail: 'other:model_not_found', source: 'process' },
        {
          component: 'paging',
          status: 'degraded',
          since: 'c',
          detail: 'not_delivered: imessage:http_502',
          source: 'database',
          addedLater: 'must not leak',
        },
        { component: 'vendor', status: 'degraded', since: 'd', detail: 'mint:http_401', source: 'process' },
      ],
    });
    const res = await request(app()).get('/health/deep');
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.health).sort()).toEqual(['checkedAt', 'components', 'status']);
    expect(res.body.health.components).toHaveLength(4);
    for (const c of res.body.health.components) {
      expect(Object.keys(c).sort()).toEqual(['component', 'since', 'status']);
      expect(c).not.toHaveProperty('detail');
      expect(c).not.toHaveProperty('source');
    }
    expect(JSON.stringify(res.body.health)).not.toMatch(
      /quota|model_not_found|not_delivered|imessage|http_|mint|database|process|leak/,
    );
  });

  it('/health/deep answers 200 with an unknown block when the health reading throws or hangs', async () => {
    pingMock.mockResolvedValue(true);
    harnessMock.mockRejectedValue(new Error('boom'));
    const thrown = await request(app()).get('/health/deep');
    expect(thrown.status).toBe(200);
    expect(thrown.body.health).toMatchObject({ status: 'unknown', components: [] });

    harnessMock.mockReturnValue(new Promise(() => undefined));
    const started = Date.now();
    const hung = await request(app()).get('/health/deep');
    expect(hung.status).toBe(200);
    expect(hung.body.health).toMatchObject({ status: 'unknown', components: [] });
    expect(Date.now() - started).toBeLessThan(HEALTH_BLOCK_TIMEOUT_MS + 1500);
  });

  it('/health/deep still returns 503 on a failed ping whatever the health block says', async () => {
    pingMock.mockResolvedValue(false);
    const res = await request(app()).get('/health/deep');
    expect(res.status).toBe(503);
    expect(res.body.health).toEqual(publicView(HARNESS_OK));
  });
});

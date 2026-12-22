// Data Retention page (harness PRD R3): the count of ended sessions holding
// content not verified for research use, by reason. Staff-facing, so it is
// reported whether or not the gate is on; a count that could not be made is
// null, never 0.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const db = vi.hoisted(() => ({
  getContentWipeLog: vi.fn(),
  getDataDeletionLog: vi.fn(),
  getRedactionBacklog: vi.fn(),
  getUnverifiedSessionBreakdown: vi.fn(),
  getSystemConfigByKey: vi.fn(),
}));
vi.mock('../../db/index.js', () => db);
vi.mock('../../services/contentWipe.service.js', () => ({
  updateRetentionSettings: vi.fn(),
  executeContentWipe: vi.fn(),
  getWipeStats: vi.fn(async () => ({ total_sessions: 3 })),
  getSchedulerStatus: vi.fn(() => ({ running: true })),
}));
vi.mock('../../services/dataRetention.service.js', () => ({
  getDataRetentionSettings: vi.fn(),
  updateDataRetentionSettings: vi.fn(),
  enforceRetention: vi.fn(),
  getSchedulerStatus: vi.fn(),
}));
vi.mock('../../services/redactionHealth.service.js', () => ({ redactionHealthSnapshot: () => ({ failing: false }) }));

import contentRetentionRoutes from './contentRetention.routes.js';

function appAs(role: string) {
  const app = express();
  app.use((req, _res, next) => {
    (req as unknown as { session: Record<string, unknown> }).session = { userId: 1, userRole: role, username: 'r' };
    next();
  });
  app.use(contentRetentionRoutes());
  return app;
}

const BREAKDOWN = {
  minAgeMinutes: 30,
  sessions: 4,
  sessionsByReason: { redaction_failed: 3, leak_check_pending: 1 },
  messagesByReason: { redaction_failed: 40, leak_check_pending: 2 },
  sessionsStillCrisisFlagged: 1,
  oldestEndedAt: '2026-12-14T03:00:00.000Z',
};
const URL = '/admin/api/content-retention';

beforeEach(() => {
  vi.clearAllMocks();
  db.getRedactionBacklog.mockResolvedValue({ sessions: 3 });
  db.getUnverifiedSessionBreakdown.mockResolvedValue(BREAKDOWN);
  db.getSystemConfigByKey.mockResolvedValue(null);
});

describe('GET /admin/api/content-retention: redaction_verification', () => {
  it('reports the breakdown with the gate off (no switch needed to see the count)', async () => {
    const res = await request(appAs('researcher')).get(URL);
    expect(res.status).toBe(200);
    expect(res.body.redaction_verification).toEqual({ gate_enabled: false, unverified: BREAKDOWN });
    // The rest of the page is as it was.
    expect(res.body).toMatchObject({
      total_sessions: 3,
      scheduler: { running: true },
      redaction_health: { job: { failing: false }, backlog: { sessions: 3 } },
    });
  });

  it('says when the gate is on', async () => {
    db.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: true } });
    const res = await request(appAs('researcher')).get(URL);
    expect(res.body.redaction_verification.gate_enabled).toBe(true);
  });

  it('a count that could not be made is null, not 0, and the page still loads', async () => {
    db.getUnverifiedSessionBreakdown.mockRejectedValue(new Error('statement timeout'));
    const res = await request(appAs('researcher')).get(URL);
    expect(res.status).toBe(200);
    expect(res.body.redaction_verification).toEqual({ gate_enabled: false, unverified: null });
    expect(res.body.redaction_health.backlog).toEqual({ sessions: 3 });
  });

  it('researcher only', async () => {
    expect((await request(appAs('therapist')).get(URL)).status).toBe(403);
    expect(db.getUnverifiedSessionBreakdown).not.toHaveBeenCalled();
  });
});

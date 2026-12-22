// The integrity flags on the admin session API (harness PRD R2): the list's
// filter and per-row flags, and the per-session integrity read. "Not
// recorded" (a database without migration 141) is always said, never shown as
// clean and never as an unfiltered list.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const db = vi.hoisted(() => {
  class IntegrityFilterUnavailableError extends Error {
    readonly code = 'integrity_not_recorded' as const;
    constructor() {
      super('Integrity flags are not recorded on this database yet (migration 141 is not applied).');
    }
  }
  return {
    listSessions: vi.fn(),
    countSessions: vi.fn(),
    getSessionIntegrityFlags: vi.fn(),
    getSessionIntegrityEvents: vi.fn(),
    IntegrityFilterUnavailableError,
  };
});

vi.mock('../../db/index.js', () => ({
  ...db,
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
}));
vi.mock('../../db/recording.queries.js', () => ({ getSessionRecording: vi.fn() }));
vi.mock('../../db/acousticFeatures.queries.js', () => ({ getParticipantRecordingForSession: vi.fn() }));
vi.mock('../../config/objectStorage.js', () => ({ headObject: vi.fn(), getObjectStream: vi.fn() }));
vi.mock('../../middleware/auth.js', () => ({
  requireRole: () => (_req: unknown, _res: unknown, next: () => void) => next(),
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

function makeApp() {
  const app = express();
  app.use((req, _res, next) => {
    req.session = { userId: 7, userRole: 'researcher' } as unknown as typeof req.session;
    next();
  });
  app.use(adminSessionsRoutes());
  return app;
}

const FLAGGED = {
  vendor_cut: true,
  unscored_turn: true,
  assessor_degraded: false,
  redaction_failed: false,
  handoff_incomplete: false,
  risk_check_undelivered: false,
  sideband_gap: false,
  pipeline_error: false,
  any_flag: true,
  n_unscored_turns: 1,
  n_degraded_turns: 0,
  n_redaction_failed_messages: 0,
};
const CLEAN = { ...FLAGGED, vendor_cut: false, unscored_turn: false, any_flag: false, n_unscored_turns: 0 };

beforeEach(() => {
  vi.clearAllMocks();
  db.listSessions.mockResolvedValue([{ session_id: 's1' }, { session_id: 's2' }, { session_id: 's3' }]);
  db.countSessions.mockResolvedValue(3);
  db.getSessionIntegrityFlags.mockResolvedValue(
    new Map([
      ['s1', FLAGGED],
      ['s2', CLEAN],
    ]),
  );
  db.getSessionIntegrityEvents.mockResolvedValue([]);
});

describe('GET /admin/api/sessions', () => {
  it('each row carries its flags; a session the view did not answer for is null (not recorded), not clean', async () => {
    const res = await request(makeApp()).get('/admin/api/sessions');
    expect(res.status).toBe(200);
    expect(res.body.integrityRecorded).toBe(true);
    expect(res.body.sessions.map((s: { integrity: unknown }) => s.integrity)).toEqual([FLAGGED, CLEAN, null]);
    expect(db.getSessionIntegrityFlags).toHaveBeenCalledWith(['s1', 's2', 's3']);
    expect(db.listSessions.mock.calls[0][0].integrity).toBeNull();
  });

  it.each(['clean', 'any', 'vendor_cut', 'unscored_turn', 'redaction_failed', 'assessor_degraded'])(
    '?integrity=%s is passed to both the list and the count',
    async (value) => {
      await request(makeApp()).get(`/admin/api/sessions?integrity=${value}`);
      expect(db.listSessions.mock.calls[0][0].integrity).toBe(value);
      expect(db.countSessions.mock.calls[0][0].integrity).toBe(value);
    },
  );

  it('a value outside the closed list is no filter', async () => {
    await request(makeApp()).get('/admin/api/sessions?integrity=any_flag%20OR%201=1');
    expect(db.listSessions.mock.calls[0][0].integrity).toBeNull();
  });

  it('no view on this database: the list still works, every row says not recorded', async () => {
    db.getSessionIntegrityFlags.mockResolvedValue(null);
    const res = await request(makeApp()).get('/admin/api/sessions');
    expect(res.status).toBe(200);
    expect(res.body.integrityRecorded).toBe(false);
    expect(res.body.sessions.map((s: { integrity: unknown }) => s.integrity)).toEqual([null, null, null]);
  });

  it('a failed flag read does not cost the list, and is not shown as clean', async () => {
    db.getSessionIntegrityFlags.mockRejectedValue(new Error('timeout'));
    const res = await request(makeApp()).get('/admin/api/sessions');
    expect(res.status).toBe(200);
    expect(res.body.integrityRecorded).toBe(false);
    expect(res.body.sessions).toHaveLength(3);
  });

  it('a filter on a database without the view is refused in words, never answered unfiltered', async () => {
    db.listSessions.mockRejectedValue(new db.IntegrityFilterUnavailableError());
    const res = await request(makeApp()).get('/admin/api/sessions?integrity=clean');
    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: 'Integrity flags are not recorded on this database yet (migration 141 is not applied).',
      code: 'integrity_not_recorded',
    });
  });
});

describe('GET /admin/api/sessions/:sessionId/integrity', () => {
  it('returns the flags and the events, from a fixed vocabulary only (no detail payload)', async () => {
    db.getSessionIntegrityFlags.mockResolvedValue(new Map([['s1', FLAGGED]]));
    db.getSessionIntegrityEvents.mockResolvedValue([
      {
        event_id: '5',
        session_id: 's1',
        message_id: '42',
        kind: 'turn_unscored',
        reason: 'pipeline_exception',
        detail: { channel: 'chat' },
        occurred_at: '2026-12-22T08:00:00.000Z',
      },
    ]);
    const res = await request(makeApp()).get('/admin/api/sessions/s1/integrity');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      sessionId: 's1',
      recorded: true,
      flags: FLAGGED,
      events: [
        {
          event_id: '5',
          message_id: '42',
          kind: 'turn_unscored',
          reason: 'pipeline_exception',
          occurred_at: '2026-12-22T08:00:00.000Z',
        },
      ],
    });
  });

  it('no migration 141: recorded false, no flags, no events', async () => {
    db.getSessionIntegrityFlags.mockResolvedValue(null);
    db.getSessionIntegrityEvents.mockResolvedValue(null);
    const res = await request(makeApp()).get('/admin/api/sessions/s1/integrity');
    expect(res.body).toEqual({ sessionId: 's1', recorded: false, flags: null, events: [] });
  });

  it('a read error is a 500, not an empty (clean-looking) answer', async () => {
    db.getSessionIntegrityEvents.mockRejectedValue(new Error('timeout'));
    const res = await request(makeApp()).get('/admin/api/sessions/s1/integrity');
    expect(res.status).toBe(500);
  });
});

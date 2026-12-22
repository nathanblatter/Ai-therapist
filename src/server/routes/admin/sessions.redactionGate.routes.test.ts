// GET /admin/api/sessions/:sessionId under the researcher redaction gate
// (harness PRD R3): which content column a caller gets, by role, session
// state, crisis flag and safety-monitoring duty. With the switch off the
// route reads, answers and audits exactly as it did before the gate existed.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const db = vi.hoisted(() => ({
  getSessionWithUser: vi.fn(),
  getAdminSessionMessages: vi.fn(),
  logDataAccess: vi.fn(),
  getSessionFeedback: vi.fn(),
  getSessionCostSummary: vi.fn(),
  getSystemConfigByKey: vi.fn(),
  getMonitoringDuty: vi.fn(),
  getSessionGateStates: vi.fn(),
}));

vi.mock('../../db/index.js', () => ({
  ...db,
  getActiveSessions: vi.fn(),
  listSessions: vi.fn(),
  countSessions: vi.fn(),
  getRedactionStatusBreakdown: vi.fn(),
  getSessionIntegrityFlags: vi.fn(),
  getSessionIntegrityEvents: vi.fn(),
  IntegrityFilterUnavailableError: class extends Error {},
  getSession: vi.fn(),
  updateSessionStatus: vi.fn(),
  deleteSession: vi.fn(),
  updateMessage: vi.fn(),
  deleteMessage: vi.fn(),
  projectSafeMetadata: vi.fn(),
  getSessionAccessInfo: vi.fn(),
  recordMonitoringDuty: vi.fn(),
  MONITORING_DUTY_START: 'monitoring_duty_start',
  MONITORING_DUTY_END: 'monitoring_duty_end',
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

function appAs(role: string) {
  const app = express();
  app.use((req, _res, next) => {
    req.session = { userId: 7, userRole: role, username: 'u' } as unknown as typeof req.session;
    next();
  });
  app.use(adminSessionsRoutes());
  return app;
}

const GATE_ON = { config_value: { enabled: true } };
const ON_DUTY = { onDuty: true, since: 'a', expiresAt: 'b' };
const OFF_DUTY = { onDuty: false, since: null, expiresAt: null };
const FEEDBACK = { helpfulness_rating: 4, comments: 'I am Sarah', created_at: 't' };

const LEGACY_ROWS = [
  { message_id: 1, role: 'user', message: 'text one', content_wiped: false, extras: null },
  { message_id: 2, role: 'assistant', message: 'text two', content_wiped: false, extras: null },
];
const GATED_ROWS = [
  { message_id: 1, role: 'user', message: 'text one', redaction_hold: null, content_wiped: false, extras: null },
  {
    message_id: 2,
    role: 'assistant',
    message: null,
    redaction_hold: 'leak_check_pending',
    content_wiped: false,
    extras: null,
  },
  { message_id: 3, role: 'user', message: null, redaction_hold: 'leak_flagged', content_wiped: false, extras: null },
];

// The row as getSessionWithUser returns it (ts.* and the username), with every
// free-text field the table has filled in.
const SESSION_FREE_TEXT = {
  session_name: 'Grief after losing Dana',
  session_goal: 'Talk about my brother Dana and the funeral in Provo',
  sideband_error: 'vendor said: unexpected text "my brother Dana"',
  checkin: {
    mood: 3,
    topic: 'My brother Dana died last week',
    goal: 'Get through the funeral in Provo',
    submitted_at: '2026-12-20T10:00:00.000Z',
    prompt_screen: { shadow: true, dropped: [{ field: 'goal', reason: 'instruction' }] },
  },
};
function session(status: string, crisisFlagged = false) {
  return {
    session_id: 's1',
    user_id: 42,
    status,
    crisis_flagged: crisisFlagged,
    username: 'p',
    session_type: 'voice',
    created_at: '2026-12-20T10:00:05.000Z',
    ...SESSION_FREE_TEXT,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  db.getSystemConfigByKey.mockResolvedValue(null);
  db.getMonitoringDuty.mockResolvedValue(OFF_DUTY);
  db.getSessionGateStates.mockResolvedValue(new Map());
  db.getSessionFeedback.mockResolvedValue(FEEDBACK);
  db.getSessionCostSummary.mockResolvedValue(null);
  db.logDataAccess.mockResolvedValue(undefined);
  db.getAdminSessionMessages.mockImplementation(async (_id: string, _col: string, opts?: { verifiedOnly?: boolean }) =>
    opts?.verifiedOnly ? GATED_ROWS : LEGACY_ROWS,
  );
});

const get = (role: string) => request(appAs(role)).get('/admin/api/sessions/s1');

describe('switch off: the route is what it was', () => {
  it.each([
    ['researcher', 'active', false, 'content'],
    ['researcher', 'ended', false, 'content_redacted'],
    ['researcher', 'ended', true, 'content_redacted'],
    ['therapist', 'active', false, 'content'],
    ['therapist', 'ended', false, 'content'],
  ])('%s, %s session (crisis flag %s) -> %s', async (role, status, flagged, column) => {
    db.getSessionWithUser.mockResolvedValue(session(status, flagged));
    const res = await get(role);
    expect(res.status).toBe(200);
    // The query is called with exactly the two arguments it always had.
    expect(db.getAdminSessionMessages.mock.calls).toEqual([['s1', column]]);
    // The body has exactly the four keys it always had, unchanged.
    expect(res.body).toEqual({
      session: session(status, flagged),
      messages: LEGACY_ROWS,
      feedback: FEEDBACK,
      cost: null,
    });
    expect(db.logDataAccess).toHaveBeenCalledWith({
      accessedBy: 7,
      role,
      action: 'transcript_view',
      sessionId: 's1',
      userId: 42,
      detail: { contentColumn: column },
    });
    // Neither duty nor anything else about the gate is read.
    expect(db.getMonitoringDuty).not.toHaveBeenCalled();
  });

  it('a switch that cannot be read is off', async () => {
    db.getSystemConfigByKey.mockRejectedValue(new Error('db down'));
    db.getSessionWithUser.mockResolvedValue(session('active'));
    const res = await get('researcher');
    expect(db.getAdminSessionMessages.mock.calls).toEqual([['s1', 'content']]);
    expect(res.body).not.toHaveProperty('redaction_gate');
  });
});

describe('switch on', () => {
  beforeEach(() => db.getSystemConfigByKey.mockResolvedValue(GATE_ON));

  it('a therapist is not subject to it: raw content, the old body', async () => {
    db.getSessionWithUser.mockResolvedValue(session('ended'));
    const res = await get('therapist');
    expect(db.getAdminSessionMessages.mock.calls).toEqual([['s1', 'content']]);
    expect(res.body).toEqual({ session: session('ended'), messages: LEGACY_ROWS, feedback: FEEDBACK, cost: null });
  });

  it('researcher, ended session: verified redacted text only; held rows say why; the comment is withheld', async () => {
    db.getSessionWithUser.mockResolvedValue(session('ended'));
    const res = await get('researcher');
    expect(db.getAdminSessionMessages.mock.calls).toEqual([['s1', 'content_redacted', { verifiedOnly: true }]]);
    expect(res.body.messages).toEqual(GATED_ROWS);
    expect(res.body.redaction_gate).toEqual({ basis: 'gated', live_requires_duty: false, withheld_messages: 2 });
    expect(res.body.feedback).toEqual({
      helpfulness_rating: 4,
      created_at: 't',
      comments: null,
      redaction_withheld: { fields: ['comments'], reason: 'raw_derived_not_redacted' },
    });
    expect(db.logDataAccess).toHaveBeenCalledWith(
      expect.objectContaining({ detail: { contentColumn: 'content_redacted', gate: 'gated', withheldMessages: 2 } }),
    );
  });

  // A3: the session row carries free text of its own, with no redacted copy.
  it.each(['ended', 'active'])(
    'researcher, gated view of an %s session: the session row has its codes and times, none of its free text',
    async (status) => {
      db.getSessionWithUser.mockResolvedValue(session(status));
      const res = await get('researcher');
      expect(res.body.redaction_gate.basis).toBe('gated');
      expect(res.body.session).toEqual({
        session_id: 's1',
        user_id: 42,
        status,
        crisis_flagged: false,
        username: 'p',
        session_type: 'voice',
        created_at: '2026-12-20T10:00:05.000Z',
        checkin: {
          mood: 3,
          submitted_at: '2026-12-20T10:00:00.000Z',
          prompt_screen: { shadow: true, dropped: [{ field: 'goal', reason: 'instruction' }] },
        },
        redaction_withheld: {
          fields: ['checkin.goal', 'checkin.topic', 'session_goal', 'session_name', 'sideband_error'],
          reason: 'raw_derived_not_redacted',
        },
      });
      const body = JSON.stringify(res.body);
      for (const secret of ['Dana', 'Provo', 'funeral']) expect(body).not.toContain(secret);
    },
  );

  it('the session row is whole on every ground that is not gated', async () => {
    db.getMonitoringDuty.mockResolvedValue(ON_DUTY);
    db.getSessionWithUser.mockResolvedValue(session('active'));
    expect((await get('researcher')).body.session).toEqual(session('active'));
    db.getMonitoringDuty.mockResolvedValue(OFF_DUTY);
    db.getSessionWithUser.mockResolvedValue(session('ended', true));
    expect((await get('researcher')).body.session).toEqual(session('ended', true));
    db.getSessionWithUser.mockResolvedValue(session('ended'));
    expect((await get('therapist')).body.session).toEqual(session('ended'));
  });

  // S1 / S3 on this route.
  it('an active session at recent high risk is raw for a researcher without the flag or duty', async () => {
    db.getSessionWithUser.mockResolvedValue(session('active'));
    db.getSessionGateStates.mockResolvedValue(
      new Map([['s1', { status: 'active', crisisFlagged: false, recentHighRisk: true }]]),
    );
    const res = await get('researcher');
    expect(db.getAdminSessionMessages.mock.calls).toEqual([['s1', 'content']]);
    expect(res.body.session).toEqual(session('active'));
    expect(res.body.redaction_gate).toEqual({
      basis: 'recent_high_risk',
      live_requires_duty: false,
      withheld_messages: 0,
    });
  });

  it('an active session whose crisis state cannot be read is served, and the audit says on what basis', async () => {
    db.getSessionWithUser.mockResolvedValue(session('active'));
    db.getSessionGateStates.mockRejectedValue(new Error('db down'));
    const res = await get('researcher');
    expect(db.getAdminSessionMessages.mock.calls).toEqual([['s1', 'content']]);
    expect(res.body.redaction_gate.basis).toBe('state_unknown');
    expect(db.logDataAccess).toHaveBeenCalledWith(
      expect.objectContaining({ detail: { contentColumn: 'content', gate: 'state_unknown', withheldMessages: 0 } }),
    );
  });

  it('researcher, ACTIVE session, not on duty: never the raw column', async () => {
    db.getSessionWithUser.mockResolvedValue(session('active'));
    const res = await get('researcher');
    expect(db.getAdminSessionMessages.mock.calls).toEqual([['s1', 'content_redacted', { verifiedOnly: true }]]);
    expect(res.body.redaction_gate).toMatchObject({ basis: 'gated', live_requires_duty: true });
    expect(db.getMonitoringDuty).toHaveBeenCalledWith(7);
  });

  it('researcher, ACTIVE session, on declared duty: raw live content, and the audit says on what basis', async () => {
    db.getMonitoringDuty.mockResolvedValue(ON_DUTY);
    db.getSessionWithUser.mockResolvedValue(session('active'));
    const res = await get('researcher');
    expect(db.getAdminSessionMessages.mock.calls).toEqual([['s1', 'content']]);
    expect(res.body.messages).toEqual(LEGACY_ROWS);
    expect(res.body.feedback).toEqual(FEEDBACK);
    expect(res.body.redaction_gate).toEqual({ basis: 'on_duty', live_requires_duty: false, withheld_messages: 0 });
    expect(db.logDataAccess).toHaveBeenCalledWith(
      expect.objectContaining({ detail: { contentColumn: 'content', gate: 'on_duty', withheldMessages: 0 } }),
    );
  });

  it('duty does not open an ENDED session', async () => {
    db.getMonitoringDuty.mockResolvedValue(ON_DUTY);
    db.getSessionWithUser.mockResolvedValue(session('ended'));
    await get('researcher');
    expect(db.getAdminSessionMessages.mock.calls).toEqual([['s1', 'content_redacted', { verifiedOnly: true }]]);
  });

  it('responder exception: an ACTIVE crisis-flagged session is raw for a researcher who is not on duty', async () => {
    db.getSessionWithUser.mockResolvedValue(session('active', true));
    const res = await get('researcher');
    expect(db.getAdminSessionMessages.mock.calls).toEqual([['s1', 'content']]);
    expect(res.body.redaction_gate.basis).toBe('crisis_response');
  });

  it('responder exception: an ENDED session still flagged keeps the view it had before the gate', async () => {
    db.getSessionWithUser.mockResolvedValue(session('ended', true));
    const res = await get('researcher');
    expect(db.getAdminSessionMessages.mock.calls).toEqual([['s1', 'content_redacted']]);
    expect(res.body.messages).toEqual(LEGACY_ROWS);
    expect(res.body.feedback).toEqual(FEEDBACK);
    expect(res.body.redaction_gate).toEqual({
      basis: 'crisis_response',
      live_requires_duty: false,
      withheld_messages: 0,
    });
  });

  it('a duty read that fails denies live raw content, but not a flagged session', async () => {
    db.getMonitoringDuty.mockRejectedValue(new Error('db down'));
    db.getSessionWithUser.mockResolvedValue(session('active'));
    await get('researcher');
    expect(db.getAdminSessionMessages.mock.calls).toEqual([['s1', 'content_redacted', { verifiedOnly: true }]]);

    db.getAdminSessionMessages.mockClear();
    db.getSessionWithUser.mockResolvedValue(session('active', true));
    await get('researcher');
    expect(db.getAdminSessionMessages.mock.calls).toEqual([['s1', 'content']]);
  });

  it('once the flag is removed, the ended session is gated again', async () => {
    db.getSessionWithUser.mockResolvedValue(session('ended', false));
    const res = await get('researcher');
    expect(res.body.redaction_gate.basis).toBe('gated');
  });
});

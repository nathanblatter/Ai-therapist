// GET /api/sessions/:sessionId returns the raw transcript and unprojected
// metadata, for the session's own participant only (harness PRD R3 review,
// A1). Staff who can reach the session on the admin side (same-organization
// researcher, caseload therapist) are refused here: their read is
// GET /admin/api/sessions/:sessionId, which applies tiering, redaction and
// the data-access audit. This applies with or without any switch.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const dbMocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getUserSessions: vi.fn(),
  getSessionMessages: vi.fn(),
  getSessionConfig: vi.fn(),
  getSessionAccessInfo: vi.fn(),
  // What the staff access rule (mayAccessSession) reads: it would say yes.
  getOrganizationIdForUser: vi.fn(async () => 1),
  getIrbStudyOrgId: vi.fn(async () => 1),
  isAssigned: vi.fn(async () => true),
}));
vi.mock('../../db/index.js', () => dbMocks);
vi.mock('../../services/recorder.service.js', () => ({}));
vi.mock('../../services/sessionLifecycle.service.js', () => ({ noteSessionActivity: vi.fn() }));
vi.mock('../../utils/sessionHelpers.js', () => ({ getSystemConfig: vi.fn() }));
vi.mock('../../middleware/auth.js', () => ({
  requireAuth: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('../../db/studyStatus.queries.js', () => ({ getStudyStatus: vi.fn() }));
vi.mock('../../services/sessionName.service.js', () => ({ generateSessionNameAsync: vi.fn() }));
vi.mock('../../utils/adminBroadcast.js', () => ({ broadcastAdminEventForSession: vi.fn() }));
vi.mock('../../services/sidebandManager.service.js', () => ({ sidebandManager: {} }));
vi.mock('../../services/liveOpening.service.js', () => ({ deliverLiveOpeningViaSideband: vi.fn() }));
// The staff rule is mocked to ALLOW, so a refusal below is this route's own.
const access = vi.hoisted(() => ({ canAdminAccessSessionLive: vi.fn(async () => true) }));
vi.mock('../../middleware/caseload.js', () => access);
vi.mock('../../middleware/org.js', () => ({ orgIdFor: vi.fn(async () => 1) }));

import sessionsRoutes from './sessions.routes.js';

const SESSION_ID = 'sess_owned_by_42';
const MESSAGES = [
  { message_id: 1, role: 'user', content: 'my name is Sarah', content_redacted: null, metadata: { reason: 'x' } },
];

function appAs(session: Record<string, unknown>) {
  const app = express();
  app.use((req, _res, next) => {
    req.session = session as unknown as typeof req.session;
    next();
  });
  app.use(sessionsRoutes());
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  dbMocks.getSession.mockResolvedValue({ session_id: SESSION_ID, user_id: 42, status: 'active' });
  dbMocks.getSessionMessages.mockResolvedValue(MESSAGES);
  dbMocks.getSessionConfig.mockResolvedValue({ voice: 'x' });
});

const get = (session: Record<string, unknown>) => request(appAs(session)).get(`/api/sessions/${SESSION_ID}`);

describe('GET /api/sessions/:sessionId is for the owner only', () => {
  it('the logged-in owner reads their own session, as before', async () => {
    const res = await get({ userId: 42, userRole: 'participant' });
    expect(res.status).toBe(200);
    expect(res.body.messages).toEqual(MESSAGES);
    expect(dbMocks.getSessionMessages).toHaveBeenCalledWith(SESSION_ID, false);
  });

  it('the browser that created an anonymous session reads it, as before', async () => {
    dbMocks.getSession.mockResolvedValue({ session_id: SESSION_ID, user_id: null, status: 'ended' });
    const res = await get({ ownedSessions: [SESSION_ID] });
    expect(res.status).toBe(200);
  });

  it.each([
    ['a researcher in the owner organization', { userId: 7, userRole: 'researcher', orgId: 1 }],
    ['a therapist with the owner on their caseload', { userId: 8, userRole: 'therapist' }],
    ['a caseworker', { userId: 9, userRole: 'caseworker' }],
    ['another participant', { userId: 43, userRole: 'participant' }],
    ['an anonymous browser', {}],
  ])('%s is refused, and no message is read', async (_label, session) => {
    const res = await get(session);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'Access denied' });
    expect(dbMocks.getSessionMessages).not.toHaveBeenCalled();
    expect(dbMocks.getSessionConfig).not.toHaveBeenCalled();
  });

  it('staff who own the session themselves (their own test session) still read it', async () => {
    const res = await get({ userId: 42, userRole: 'researcher' });
    expect(res.status).toBe(200);
  });

  it('an unknown session is a 404', async () => {
    dbMocks.getSession.mockResolvedValue(null);
    expect((await get({ userId: 42 })).status).toBe(404);
  });
});

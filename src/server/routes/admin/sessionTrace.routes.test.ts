// GET /admin/api/sessions/:sessionId/trace (harness PRD S1): who may read a
// trace, which copy of the conversation they are served, and the window of a
// long story. The middleware is the real one (middleware/auth.ts,
// middleware/caseload.ts): only the database is mocked.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const db = vi.hoisted(() => ({
  getSessionAccessInfo: vi.fn(),
  isAssigned: vi.fn(),
  getOrganizationIdForUser: vi.fn(),
  getIrbStudyOrgId: vi.fn(),
  getMessageOwner: vi.fn(),
  getCareNoteById: vi.fn(),
  getEscalationById: vi.fn(),
}));
const trace = vi.hoisted(() => ({
  getTraceChain: vi.fn(),
  getTraceRiskRows: vi.fn(),
  getTraceCrisisEvents: vi.fn(),
  getTraceInterventionActions: vi.fn(),
  getTraceRiskCheckSteps: vi.fn(),
  getTraceIntegrityEvents: vi.fn(),
  getTraceCrisisCards: vi.fn(),
  getTraceLiveUsage: vi.fn(),
}));
const other = vi.hoisted(() => ({
  getAdminSessionMessages: vi.fn(),
  getSessionIntegrityFlags: vi.fn(),
  getSessionConfigRecord: vi.fn(),
  getSessionEnding: vi.fn(),
  logDataAccess: vi.fn(),
  orgIdFor: vi.fn(),
}));

vi.mock('../../db/index.js', () => db);
vi.mock('../../db/sessionTrace.queries.js', () => trace);
vi.mock('../../db/adminSessions.queries.js', () => ({ getAdminSessionMessages: other.getAdminSessionMessages }));
vi.mock('../../db/sessionIntegrity.queries.js', () => ({ getSessionIntegrityFlags: other.getSessionIntegrityFlags }));
vi.mock('../../db/sessionConfigRecords.queries.js', () => ({ getSessionConfigRecord: other.getSessionConfigRecord }));
vi.mock('../../db/accessLog.queries.js', () => ({ logDataAccess: other.logDataAccess }));
vi.mock('../../services/sessionEnding.service.js', () => ({ getSessionEnding: other.getSessionEnding }));
vi.mock('../../middleware/org.js', () => ({ orgIdFor: other.orgIdFor }));

import sessionTraceRoutes from './sessionTrace.routes.js';

const OWNER = 42;
const OWNER_ORG = 3;
const T0 = Date.parse('2026-12-22T08:00:00.000Z');
const at = (s: number): Date => new Date(T0 + s * 1000);

function makeApp(viewer: { userId?: number; userRole?: string } | null) {
  const app = express();
  app.use((req, _res, next) => {
    req.session = (viewer ?? {}) as unknown as typeof req.session;
    next();
  });
  app.use(sessionTraceRoutes());
  return app;
}

const sessionRow = (id: string, over: Record<string, unknown> = {}) => ({
  session_id: id,
  user_id: OWNER,
  session_type: 'realtime',
  status: 'ended',
  created_at: at(0),
  ended_at: at(600),
  ended_by: 'user',
  is_demo: false,
  crisis_flagged: false,
  crisis_severity: null,
  crisis_risk_score: null,
  prompt_screen: null,
  ...over,
});

const message = (sessionId: string, n: number, role = 'user') => ({
  message_id: n,
  session_id: sessionId,
  role,
  message_type: 'voice',
  message: `message ${n}`,
  extras: { channel: 'live' },
  created_at: at(n),
});

beforeEach(() => {
  vi.clearAllMocks();
  db.getSessionAccessInfo.mockResolvedValue({
    status: 'ended',
    user_id: OWNER,
    session_type: 'realtime',
    owner_organization_id: OWNER_ORG,
  });
  db.isAssigned.mockResolvedValue(true);
  db.getIrbStudyOrgId.mockResolvedValue(1);
  other.orgIdFor.mockResolvedValue(OWNER_ORG);
  trace.getTraceChain.mockResolvedValue([{ session: sessionRow('s1'), linkBasis: 'first', linkedFrom: null }]);
  trace.getTraceRiskRows.mockResolvedValue([]);
  trace.getTraceCrisisEvents.mockResolvedValue([]);
  trace.getTraceInterventionActions.mockResolvedValue([]);
  trace.getTraceRiskCheckSteps.mockResolvedValue([]);
  trace.getTraceIntegrityEvents.mockResolvedValue([]);
  trace.getTraceCrisisCards.mockResolvedValue([]);
  trace.getTraceLiveUsage.mockResolvedValue(new Map());
  other.getAdminSessionMessages.mockResolvedValue([message('s1', 10), message('s1', 14, 'assistant')]);
  other.getSessionIntegrityFlags.mockResolvedValue(new Map());
  other.getSessionConfigRecord.mockResolvedValue({ state: 'not_recorded', reason: 'no_record' });
  other.getSessionEnding.mockResolvedValue(null);
});

describe('GET /admin/api/sessions/:sessionId/trace: who may read it', () => {
  it('signed out: 401, and nothing is read', async () => {
    const res = await request(makeApp(null)).get('/admin/api/sessions/s1/trace');
    expect(res.status).toBe(401);
    expect(trace.getTraceChain).not.toHaveBeenCalled();
  });

  it.each(['caseworker', 'demo', 'participant'])(
    '%s: 403 (the full-content tier only), and nothing is read',
    async (role) => {
      const res = await request(makeApp({ userId: 9, userRole: role })).get('/admin/api/sessions/s1/trace');
      expect(res.status).toBe(403);
      expect(db.getSessionAccessInfo).not.toHaveBeenCalled();
      expect(trace.getTraceChain).not.toHaveBeenCalled();
    },
  );

  it('a researcher of another organisation gets 404, the same as a session that does not exist', async () => {
    other.orgIdFor.mockResolvedValue(OWNER_ORG + 1);
    const res = await request(makeApp({ userId: 7, userRole: 'researcher' })).get('/admin/api/sessions/s1/trace');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Not found' });
    expect(trace.getTraceChain).not.toHaveBeenCalled();
    expect(other.getAdminSessionMessages).not.toHaveBeenCalled();
    expect(other.logDataAccess).not.toHaveBeenCalled();
  });

  it('a researcher with no organisation is denied (fail closed)', async () => {
    other.orgIdFor.mockResolvedValue(null);
    const res = await request(makeApp({ userId: 7, userRole: 'researcher' })).get('/admin/api/sessions/s1/trace');
    expect(res.status).toBe(404);
    expect(trace.getTraceChain).not.toHaveBeenCalled();
  });

  it('a therapist whose caseload does not hold the participant gets 404', async () => {
    db.isAssigned.mockResolvedValue(false);
    const res = await request(makeApp({ userId: 8, userRole: 'therapist' })).get('/admin/api/sessions/s1/trace');
    expect(res.status).toBe(404);
    expect(db.isAssigned).toHaveBeenCalledWith(8, OWNER);
    expect(trace.getTraceChain).not.toHaveBeenCalled();
  });

  it('a therapist never reads an anonymous session; a researcher does only from the study organisation', async () => {
    db.getSessionAccessInfo.mockResolvedValue({
      status: 'ended',
      user_id: null,
      session_type: 'chat',
      owner_organization_id: null,
    });
    expect(
      (await request(makeApp({ userId: 8, userRole: 'therapist' })).get('/admin/api/sessions/s1/trace')).status,
    ).toBe(404);
    expect(
      (await request(makeApp({ userId: 7, userRole: 'researcher' })).get('/admin/api/sessions/s1/trace')).status,
    ).toBe(404);
    expect(trace.getTraceChain).not.toHaveBeenCalled();
  });

  it('a session that does not exist is 404', async () => {
    db.getSessionAccessInfo.mockResolvedValue(null);
    const res = await request(makeApp({ userId: 7, userRole: 'researcher' })).get('/admin/api/sessions/nope/trace');
    expect(res.status).toBe(404);
  });

  it('a lookup that fails is a 500, never a pass', async () => {
    db.getSessionAccessInfo.mockRejectedValue(new Error('db down'));
    const res = await request(makeApp({ userId: 7, userRole: 'researcher' })).get('/admin/api/sessions/s1/trace');
    expect(res.status).toBe(500);
    expect(trace.getTraceChain).not.toHaveBeenCalled();
  });
});

describe('GET /admin/api/sessions/:sessionId/trace: what is served', () => {
  it('a researcher reads an ended session from the redacted column, and the read is logged as a transcript view', async () => {
    const res = await request(makeApp({ userId: 7, userRole: 'researcher' })).get('/admin/api/sessions/s1/trace');
    expect(res.status).toBe(200);
    expect(other.getAdminSessionMessages).toHaveBeenCalledWith('s1', 'content_redacted');
    expect(res.body.header.sessions[0]).toMatchObject({ sessionId: 's1', contentView: 'redacted' });
    expect(other.logDataAccess).toHaveBeenCalledTimes(1);
    expect(other.logDataAccess).toHaveBeenCalledWith({
      accessedBy: 7,
      role: 'researcher',
      action: 'transcript_view',
      sessionId: 's1',
      userId: OWNER,
      detail: { contentColumn: 'content_redacted', via: 'session_trace', requestedSessionId: 's1' },
    });
  });

  it('a researcher reads a session that is still active raw (live monitoring), as the transcript route does', async () => {
    trace.getTraceChain.mockResolvedValue([
      { session: sessionRow('s1', { status: 'active', ended_at: null }), linkBasis: 'first', linkedFrom: null },
    ]);
    const res = await request(makeApp({ userId: 7, userRole: 'researcher' })).get('/admin/api/sessions/s1/trace');
    expect(other.getAdminSessionMessages).toHaveBeenCalledWith('s1', 'content');
    expect(res.body.header.sessions[0].contentView).toBe('raw');
  });

  it('a therapist reads raw content', async () => {
    const res = await request(makeApp({ userId: 8, userRole: 'therapist' })).get('/admin/api/sessions/s1/trace');
    expect(res.status).toBe(200);
    expect(other.getAdminSessionMessages).toHaveBeenCalledWith('s1', 'content');
  });

  it('the content decision is made per session of the story: an ended call redacted, its live continuation raw', async () => {
    trace.getTraceChain.mockResolvedValue([
      { session: sessionRow('s1'), linkBasis: 'first', linkedFrom: null },
      {
        session: sessionRow('s2', { status: 'active', ended_at: null, created_at: at(650), session_type: 'chat' }),
        linkBasis: 'link_row',
        linkedFrom: 's1',
      },
    ]);
    other.getAdminSessionMessages.mockImplementation(async (id: string) => [message(id, id === 's1' ? 10 : 700)]);
    const res = await request(makeApp({ userId: 7, userRole: 'researcher' })).get('/admin/api/sessions/s2/trace');
    expect(res.status).toBe(200);
    expect(other.getAdminSessionMessages).toHaveBeenCalledWith('s1', 'content_redacted');
    expect(other.getAdminSessionMessages).toHaveBeenCalledWith('s2', 'content');
    expect(res.body.header.sessions.map((s: { contentView: string }) => s.contentView)).toEqual(['redacted', 'raw']);
    expect(res.body.header.requestedSessionId).toBe('s2');
    // One read per table for the whole story, never one per session or event.
    expect(trace.getTraceRiskRows).toHaveBeenCalledTimes(1);
    expect(trace.getTraceRiskRows).toHaveBeenCalledWith(['s1', 's2']);
    expect(trace.getTraceInterventionActions).toHaveBeenCalledTimes(1);
    expect(other.getSessionIntegrityFlags).toHaveBeenCalledTimes(1);
    expect(other.getSessionIntegrityFlags).toHaveBeenCalledWith(['s1', 's2']);
    expect(other.logDataAccess).toHaveBeenCalledTimes(2);
  });

  it('a session that vanished between the access check and the read is 404', async () => {
    trace.getTraceChain.mockResolvedValue(null);
    const res = await request(makeApp({ userId: 7, userRole: 'researcher' })).get('/admin/api/sessions/s1/trace');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Session not found' });
  });

  it('a table that cannot be read is a line in the trace, not a failed request', async () => {
    trace.getTraceInterventionActions.mockRejectedValue(new Error('timeout'));
    trace.getTraceIntegrityEvents.mockResolvedValue(null);
    other.getSessionIntegrityFlags.mockResolvedValue(null);
    const res = await request(makeApp({ userId: 7, userRole: 'researcher' })).get('/admin/api/sessions/s1/trace');
    expect(res.status).toBe(200);
    const unreadable = (res.body.events as { kind: string; source: { table: string }; certainty: string }[]).filter(
      (e) => e.kind === 'record_unreadable',
    );
    expect(unreadable.map((e) => e.source.table).sort()).toEqual(['intervention_actions', 'session_integrity_events']);
    expect(res.body.header.integrity.recorded).toBe(false);
    expect(res.body.why.established).toBe(false);
  });

  it('a failure to resolve the story is a 500 with no detail', async () => {
    trace.getTraceChain.mockRejectedValue(new Error('relation "x" does not exist'));
    const res = await request(makeApp({ userId: 7, userRole: 'researcher' })).get('/admin/api/sessions/s1/trace');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Failed to assemble the session trace' });
  });
});

describe('GET /admin/api/sessions/:sessionId/trace: the window of a long story', () => {
  const long = Array.from({ length: 40 }, (_, i) => message('s1', i + 1, i % 2 === 0 ? 'user' : 'assistant'));

  it('returns the whole of an ordinary story in one request', async () => {
    const res = await request(makeApp({ userId: 8, userRole: 'therapist' })).get('/admin/api/sessions/s1/trace');
    expect(res.body.window).toMatchObject({ offset: 0, partial: false });
    expect(res.body.window.total).toBe(res.body.events.length);
    expect(res.body.ordering).toMatch(/causal rank/);
  });

  it('limit and offset window the events; the header, the chain and the lane counts cover everything', async () => {
    other.getAdminSessionMessages.mockResolvedValue(long);
    const app = makeApp({ userId: 8, userRole: 'therapist' });
    const all = await request(app).get('/admin/api/sessions/s1/trace');
    const page = await request(app).get('/admin/api/sessions/s1/trace?limit=10&offset=20');
    expect(page.body.window).toEqual({ total: all.body.window.total, offset: 20, limit: 10, partial: true });
    expect(page.body.events).toEqual(all.body.events.slice(20, 30));
    expect(page.body.events[0].seq).toBe(20);
    expect(page.body.laneCounts).toEqual(all.body.laneCounts);
    expect(page.body.header).toEqual(all.body.header);
    expect(page.body.why).toEqual(all.body.why);
  });

  it('around=<event id> returns the page that holds the event', async () => {
    other.getAdminSessionMessages.mockResolvedValue(long);
    const app = makeApp({ userId: 8, userRole: 'therapist' });
    const res = await request(app).get('/admin/api/sessions/s1/trace?limit=10&around=messages:33');
    const ids = (res.body.events as { id: string }[]).map((e) => e.id);
    expect(ids).toContain('messages:33');
    expect(res.body.window.offset % 10).toBe(0);
    // An id that is not in the story falls back to the start.
    const missing = await request(app).get('/admin/api/sessions/s1/trace?limit=10&around=messages:99999');
    expect(missing.body.window.offset).toBe(0);
  });

  it('a limit above the maximum is capped, and a malformed one is ignored', async () => {
    const app = makeApp({ userId: 8, userRole: 'therapist' });
    expect((await request(app).get('/admin/api/sessions/s1/trace?limit=999999')).body.window.limit).toBe(3000);
    expect((await request(app).get('/admin/api/sessions/s1/trace?limit=abc&offset=-4')).body.window).toMatchObject({
      limit: 1500,
      offset: 0,
    });
    expect((await request(app).get('/admin/api/sessions/s1/trace?offset=5000')).body.events.length).toBeGreaterThan(0);
  });
});

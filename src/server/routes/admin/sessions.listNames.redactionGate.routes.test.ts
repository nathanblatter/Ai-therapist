// Session LISTS under the researcher redaction gate (harness audit row 14
// (vii)). `session_name` is a model's 3 to 5 word title written from the
// conversation. The gate withheld it on the session page and went on showing
// it in every list, and let a list search match it. Switch off: the lists
// read, answer and search exactly as before.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const db = vi.hoisted(() => ({
  getActiveSessions: vi.fn(),
  listSessions: vi.fn(),
  countSessions: vi.fn(),
  getSessionIntegrityFlags: vi.fn(),
  getSystemConfigByKey: vi.fn(),
  getMonitoringDuty: vi.fn(),
  getSessionGateStates: vi.fn(),
  logDataAccess: vi.fn(),
}));

vi.mock('../../db/index.js', () => ({
  ...db,
  getSessionWithUser: vi.fn(),
  getAdminSessionMessages: vi.fn(),
  getSessionFeedback: vi.fn(),
  getSessionCostSummary: vi.fn(),
  getRedactionStatusBreakdown: vi.fn(),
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
const outage = vi.hoisted(() => ({ allowStateUnknownView: vi.fn(() => true) }));
vi.mock('../../services/gateStateOutage.js', () => ({
  FEED_VIEWER: 'feed',
  allowStateUnknownView: outage.allowStateUnknownView,
  noteGateStateReadFailed: vi.fn(),
  noteGateStateReadOk: vi.fn(),
}));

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
const WITHHELD = { fields: ['session_name'], reason: 'raw_derived_not_redacted' };

const ROWS = [
  { session_id: 'live', session_name: 'Grief after losing Dana', status: 'active', username: 'p1', message_count: 4 },
  { session_id: 'flagged', session_name: 'Plans to end it', status: 'active', username: 'p2', crisis_flagged: true },
  { session_id: 'ended', session_name: 'Fight with Maria', status: 'ended', username: 'p3', message_count: 9 },
  { session_id: 'untitled', session_name: null, status: 'ended', username: 'p4', message_count: 1 },
];
const STATES = new Map([
  ['live', { status: 'active', crisisFlagged: false, recentHighRisk: false }],
  ['flagged', { status: 'active', crisisFlagged: true, recentHighRisk: false }],
  ['ended', { status: 'ended', crisisFlagged: false, recentHighRisk: false }],
  ['untitled', { status: 'ended', crisisFlagged: false, recentHighRisk: false }],
]);
const namesOf = (rows: Array<{ session_id: string; session_name: string | null }>) =>
  Object.fromEntries(rows.map((r) => [r.session_id, r.session_name]));

beforeEach(() => {
  vi.clearAllMocks();
  db.getSystemConfigByKey.mockResolvedValue(null);
  db.getMonitoringDuty.mockResolvedValue(OFF_DUTY);
  db.getSessionGateStates.mockResolvedValue(STATES);
  db.getActiveSessions.mockResolvedValue(ROWS.map((r) => ({ ...r })));
  db.listSessions.mockResolvedValue(ROWS.map((r) => ({ ...r })));
  db.countSessions.mockResolvedValue(ROWS.length);
  db.getSessionIntegrityFlags.mockResolvedValue(null);
});

const LISTS = [
  ['/admin/api/sessions/active', 'sessions'],
  ['/admin/api/sessions?search=Dana', 'sessions'],
] as const;

describe.each(LISTS)('%s', (url, key) => {
  it('switch off: the rows as the query returned them, for a researcher; nothing about the gate is read', async () => {
    const res = await request(appAs('researcher')).get(url);
    expect(res.status).toBe(200);
    expect(res.body[key].map(({ integrity: _i, ...row }: Record<string, unknown>) => row)).toEqual(ROWS);
    expect(db.getMonitoringDuty).not.toHaveBeenCalled();
    expect(db.getSessionGateStates).not.toHaveBeenCalled();
  });

  it.each(['therapist', 'caseworker'])('switch on, %s: unchanged (the gate is about researchers)', async (role) => {
    db.getSystemConfigByKey.mockResolvedValue(GATE_ON);
    const res = await request(appAs(role)).get(url);
    expect(namesOf(res.body[key])).toEqual(namesOf(ROWS));
    expect(db.getSessionGateStates).not.toHaveBeenCalled();
  });

  it('switch on, researcher not on duty: a title only where the session is open for crisis response', async () => {
    db.getSystemConfigByKey.mockResolvedValue(GATE_ON);
    const res = await request(appAs('researcher')).get(url);
    expect(res.status).toBe(200);
    const rows = res.body[key] as Array<Record<string, unknown>>;
    expect(namesOf(rows as never)).toEqual({ live: null, flagged: 'Plans to end it', ended: null, untitled: null });
    // Withheld, and it says so; every other field of the row is as it was.
    const live = rows.find((r) => r.session_id === 'live')!;
    expect(live).toMatchObject({ status: 'active', username: 'p1', message_count: 4, redaction_withheld: WITHHELD });
    expect(rows.find((r) => r.session_id === 'flagged')).not.toHaveProperty('redaction_withheld');
    // A row with no title has nothing withheld and carries no marker.
    expect(rows.find((r) => r.session_id === 'untitled')).not.toHaveProperty('redaction_withheld');
    expect(JSON.stringify(res.body)).not.toContain('Dana');
    expect(JSON.stringify(res.body)).not.toContain('Maria');
  });

  it('switch on, researcher ON duty: live sessions keep their titles; an ended, unflagged one does not', async () => {
    db.getSystemConfigByKey.mockResolvedValue(GATE_ON);
    db.getMonitoringDuty.mockResolvedValue(ON_DUTY);
    const res = await request(appAs('researcher')).get(url);
    expect(namesOf(res.body[key])).toEqual({
      live: 'Grief after losing Dana',
      flagged: 'Plans to end it',
      ended: null,
      untitled: null,
    });
  });

  it('switch on, session state unreadable: titles withheld, and the state_unknown allowance is neither used nor started', async () => {
    db.getSystemConfigByKey.mockResolvedValue(GATE_ON);
    db.getSessionGateStates.mockRejectedValue(new Error('db down'));
    const res = await request(appAs('researcher')).get(url);
    expect(res.status).toBe(200);
    expect(namesOf(res.body[key])).toEqual({ live: null, flagged: null, ended: null, untitled: null });
    expect(outage.allowStateUnknownView).not.toHaveBeenCalled();
  });
});

describe('the search of GET /admin/api/sessions', () => {
  const filtersOf = (fn: typeof db.listSessions) =>
    fn.mock.calls[0][0] as { search: string; matchSessionName?: boolean };

  it('switch off: matches titles as it always did (the filter object is what it was)', async () => {
    await request(appAs('researcher')).get('/admin/api/sessions?search=Dana');
    expect(filtersOf(db.listSessions)).not.toHaveProperty('matchSessionName');
    expect(filtersOf(db.countSessions)).not.toHaveProperty('matchSessionName');
  });

  it('switch on, researcher: a search no longer matches titles (in the page and in the count), on duty or not', async () => {
    db.getSystemConfigByKey.mockResolvedValue(GATE_ON);
    await request(appAs('researcher')).get('/admin/api/sessions?search=Dana');
    expect(filtersOf(db.listSessions)).toMatchObject({ search: 'Dana', matchSessionName: false });
    expect(filtersOf(db.countSessions)).toMatchObject({ search: 'Dana', matchSessionName: false });
  });

  it('switch on, therapist: unchanged', async () => {
    db.getSystemConfigByKey.mockResolvedValue(GATE_ON);
    await request(appAs('therapist')).get('/admin/api/sessions?search=Dana');
    expect(filtersOf(db.listSessions)).not.toHaveProperty('matchSessionName');
  });
});

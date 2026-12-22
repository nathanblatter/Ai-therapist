// The session trace under the researcher redaction gate (harness PRD R3).
// The trace reads the transcript and the crisis records through
// services/sessionTraceServing.ts, not through the routes the gate was first
// applied in, so the gate is applied there too. Switch off: the trace is what
// it was (sessionTrace.routes.test.ts, unchanged, and the first block here).
// Switch on: a gated researcher gets no raw and no unverified text from it,
// each session of a story is decided on its own, and a session open for
// crisis response is served as before.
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
  // The gate's own reads.
  getSystemConfigByKey: vi.fn(),
  getMonitoringDuty: vi.fn(),
  getSessionGateStates: vi.fn(),
  recordMonitoringDuty: vi.fn(),
  MONITORING_DUTY_START: 'monitoring_duty_start',
  MONITORING_DUTY_END: 'monitoring_duty_end',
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
const ORG = 3;
const T0 = Date.parse('2026-12-22T08:00:00.000Z');
const at = (s: number): Date => new Date(T0 + s * 1000);

// Names that appear only in raw or unverified text. None may reach a gated
// researcher, wherever in the trace they would have been drawn.
const RAW = 'Marisol';
const UNVERIFIED = 'Tobias';
const FACTOR = 'Ximena';
const NOTE = 'Bartholomew';
const ANSWER = 'Guinevere';
const REASONING = 'Leopold';
const SECRETS = [RAW, UNVERIFIED, FACTOR, NOTE, ANSWER, REASONING];

function makeApp(userRole: string) {
  const app = express();
  app.use((req, _res, next) => {
    req.session = { userId: 7, userRole } as unknown as typeof req.session;
    next();
  });
  app.use(sessionTraceRoutes());
  return app;
}
const get = (role: string, id = 's1') => request(makeApp(role)).get(`/admin/api/sessions/${id}/trace`);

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
const link = (id: string, over: Record<string, unknown> = {}, from: string | null = null) => ({
  session: sessionRow(id, over),
  linkBasis: from ? 'link_row' : 'first',
  linkedFrom: from,
});

const base = (sessionId: string, n: number, role: string) => ({
  message_id: n,
  session_id: sessionId,
  role,
  message_type: 'voice',
  extras: { channel: 'live' },
  created_at: at(n),
});
// What each read of the messages table returns, by the column and option the
// serving code asked for.
const rawRows = (sid: string) => [
  { ...base(sid, 10, 'user'), message: `my sister ${RAW} said so`, content_wiped: false },
  { ...base(sid, 14, 'assistant'), message: `tell me about ${RAW}`, content_wiped: false },
];
const storedRedactedRows = (sid: string) => [
  { ...base(sid, 10, 'user'), message: 'my sister [NAME] said so', content_wiped: false },
  // Never leak-checked: the redaction model left a name in.
  { ...base(sid, 14, 'assistant'), message: `tell me about ${UNVERIFIED}`, content_wiped: false },
];
const verifiedRows = (sid: string) => [
  { ...base(sid, 10, 'user'), message: 'my sister [NAME] said so', redaction_hold: null, content_wiped: false },
  { ...base(sid, 14, 'assistant'), message: null, redaction_hold: 'leak_check_pending', content_wiped: false },
];

const riskRow = (sid: string, id: number) => ({
  history_id: id,
  session_id: sid,
  message_id: 10,
  risk_score: 85,
  severity: 'high',
  assessment_status: 'scored',
  score_factors: { method: 'llm_assessed', llm_reasoning: `she mentions ${REASONING}`, keywords: [FACTOR] },
  calculated_at: at(11),
});
const crisisEvent = (sid: string, id: number) => ({
  event_id: id,
  session_id: sid,
  event_type: 'flagged',
  severity: 'high',
  risk_score: 85,
  triggered_by: 'system',
  trigger_method: 'auto',
  risk_factors: [`told her sister ${FACTOR}`],
  notes: `${NOTE} is the emergency contact`,
  intervention_details: { steer: `ask about ${NOTE}` },
  created_at: at(12),
});
const action = (sid: string, id: number) => ({
  action_id: id,
  session_id: sid,
  action_type: 'high_risk_alert',
  performed_by: 'system',
  performed_at: at(13),
  action_details: { quoted: `${NOTE} again` },
  notes: `about ${NOTE}`,
});
const ladderStep = (sid: string, id: number) => ({
  check_step_id: id,
  session_id: sid,
  step: 'ideation',
  answer: `yes, ${ANSWER} knows`,
  risk_band: 'moderate',
  sequence: 1,
  created_at: at(15),
});

const GATE_ON = { config_value: { enabled: true } };
const OFF_DUTY = { onDuty: false, since: null, expiresAt: null };
const ON_DUTY = { onDuty: true, since: 'a', expiresAt: 'b' };
const MARK = 'raw_derived_not_redacted';

function story(...links: Array<ReturnType<typeof link>>) {
  const ids = links.map((l) => l.session.session_id);
  trace.getTraceChain.mockResolvedValue(links);
  trace.getTraceRiskRows.mockResolvedValue(ids.map((id, i) => riskRow(id, i + 1)));
  trace.getTraceCrisisEvents.mockResolvedValue(ids.map((id, i) => crisisEvent(id, i + 1)));
  trace.getTraceInterventionActions.mockResolvedValue(ids.map((id, i) => action(id, i + 1)));
  trace.getTraceRiskCheckSteps.mockResolvedValue(ids.map((id, i) => ladderStep(id, i + 1)));
}

beforeEach(() => {
  vi.clearAllMocks();
  db.getSessionAccessInfo.mockResolvedValue({
    status: 'ended',
    user_id: OWNER,
    session_type: 'realtime',
    owner_organization_id: ORG,
  });
  db.isAssigned.mockResolvedValue(true);
  db.getIrbStudyOrgId.mockResolvedValue(1);
  db.getSystemConfigByKey.mockResolvedValue(null);
  db.getMonitoringDuty.mockResolvedValue(OFF_DUTY);
  db.getSessionGateStates.mockResolvedValue(new Map());
  other.orgIdFor.mockResolvedValue(ORG);
  trace.getTraceIntegrityEvents.mockResolvedValue([]);
  trace.getTraceCrisisCards.mockResolvedValue([]);
  trace.getTraceLiveUsage.mockResolvedValue(new Map());
  other.getSessionIntegrityFlags.mockResolvedValue(new Map());
  other.getSessionConfigRecord.mockResolvedValue({ state: 'not_recorded', reason: 'no_record' });
  other.getSessionEnding.mockResolvedValue(null);
  other.getAdminSessionMessages.mockImplementation(
    async (sid: string, column: string, opts?: { verifiedOnly?: boolean }) =>
      column === 'content' ? rawRows(sid) : opts?.verifiedOnly ? verifiedRows(sid) : storedRedactedRows(sid),
  );
  story(link('s1'));
});

const text = (res: { body: unknown }) => JSON.stringify(res.body);
const calls = () => other.getAdminSessionMessages.mock.calls;
const audit = () => other.logDataAccess.mock.calls.map((c) => c[0].detail);

describe('switch off: the trace is what it was', () => {
  it('a researcher reads an ended session from the stored redacted column, with the crisis records whole', async () => {
    const res = await get('researcher');
    expect(res.status).toBe(200);
    // Exactly the two arguments the read always had.
    expect(calls()).toEqual([['s1', 'content_redacted']]);
    for (const present of [UNVERIFIED, FACTOR, NOTE, ANSWER]) expect(text(res)).toContain(present);
    expect(text(res)).not.toContain('redaction_withheld');
    expect(audit()).toEqual([{ contentColumn: 'content_redacted', via: 'session_trace', requestedSessionId: 's1' }]);
    // Nothing about duty or the session's crisis state is read.
    expect(db.getMonitoringDuty).not.toHaveBeenCalled();
    expect(db.getSessionGateStates).not.toHaveBeenCalled();
  });

  it('a switch that cannot be read is off', async () => {
    db.getSystemConfigByKey.mockRejectedValue(new Error('db down'));
    await get('researcher');
    expect(calls()).toEqual([['s1', 'content_redacted']]);
  });
});

describe('switch on: a gated researcher gets no raw and no unverified text from the trace', () => {
  beforeEach(() => {
    db.getSystemConfigByKey.mockResolvedValue(GATE_ON);
  });

  it('ended, unflagged session: verified text only; held rows say why; every raw-derived field is withheld', async () => {
    const res = await get('researcher');
    expect(res.status).toBe(200);
    expect(calls()).toEqual([['s1', 'content_redacted', { verifiedOnly: true }]]);
    const body = text(res);
    for (const secret of SECRETS) expect(body).not.toContain(secret);
    // The verified row's text is there; the held row says why it is not.
    expect(body).toContain('my sister [NAME] said so');
    expect(body).toContain('leak_check_pending');
    // The records are still in the trace, as their structured part and a marker.
    expect(body).toContain(MARK);
    expect(res.body.header.sessions[0]).toMatchObject({ sessionId: 's1', contentView: 'redacted' });
    expect(audit()).toEqual([
      { contentColumn: 'content_redacted', via: 'session_trace', requestedSessionId: 's1', gate: 'gated' },
    ]);
  });

  it('ACTIVE session, researcher not on duty: never the raw column', async () => {
    story(link('s1', { status: 'active', ended_at: null }));
    const res = await get('researcher');
    expect(calls()).toEqual([['s1', 'content_redacted', { verifiedOnly: true }]]);
    for (const secret of SECRETS) expect(text(res)).not.toContain(secret);
    expect(db.getMonitoringDuty).toHaveBeenCalledWith(7);
  });

  it('duty does not open an ended session', async () => {
    db.getMonitoringDuty.mockResolvedValue(ON_DUTY);
    const res = await get('researcher');
    expect(calls()).toEqual([['s1', 'content_redacted', { verifiedOnly: true }]]);
    for (const secret of SECRETS) expect(text(res)).not.toContain(secret);
  });

  it('each session of a story is decided on its own: the ended one gated, its flagged continuation as before', async () => {
    story(link('s1'), link('s2', { crisis_flagged: true, created_at: at(650), ended_at: at(900) }, 's1'));
    const res = await get('researcher', 's2');
    expect(calls()).toContainEqual(['s1', 'content_redacted', { verifiedOnly: true }]);
    expect(calls()).toContainEqual(['s2', 'content_redacted']);
    const events = (res.body.events as Array<Record<string, unknown>>).map((e) => JSON.stringify(e));
    // Every event that still carries a raw-derived name belongs to s2.
    for (const e of events.filter((e) => [FACTOR, NOTE, ANSWER, REASONING].some((s) => e.includes(s)))) {
      expect(e).toContain('"s2"');
      expect(e).not.toContain('"s1"');
    }
    expect(events.some((e) => e.includes(NOTE))).toBe(true);
    expect(audit().map((d) => d.gate)).toEqual(['gated', 'crisis_response']);
  });
});

describe('switch on: a session open for response is served as before', () => {
  beforeEach(() => {
    db.getSystemConfigByKey.mockResolvedValue(GATE_ON);
  });

  it('crisis-flagged and ended: the stored redacted column and the whole records, with no duty', async () => {
    story(link('s1', { crisis_flagged: true }));
    const res = await get('researcher');
    expect(calls()).toEqual([['s1', 'content_redacted']]);
    for (const present of [UNVERIFIED, FACTOR, NOTE, ANSWER]) expect(text(res)).toContain(present);
    expect(text(res)).not.toContain('redaction_withheld');
    expect(audit()).toEqual([
      { contentColumn: 'content_redacted', via: 'session_trace', requestedSessionId: 's1', gate: 'crisis_response' },
    ]);
  });

  it('crisis-flagged and active: raw, as live monitoring was', async () => {
    story(link('s1', { status: 'active', ended_at: null, crisis_flagged: true }));
    const res = await get('researcher');
    expect(calls()).toEqual([['s1', 'content']]);
    expect(text(res)).toContain(RAW);
    expect(res.body.header.sessions[0].contentView).toBe('raw');
  });

  it('active, on declared duty: raw', async () => {
    db.getMonitoringDuty.mockResolvedValue(ON_DUTY);
    story(link('s1', { status: 'active', ended_at: null }));
    const res = await get('researcher');
    expect(calls()).toEqual([['s1', 'content']]);
    expect(text(res)).toContain(FACTOR);
    expect(audit()[0].gate).toBe('on_duty');
  });

  it('active with a high risk reading in the last minutes: raw, before the flag lands', async () => {
    story(link('s1', { status: 'active', ended_at: null }));
    db.getSessionGateStates.mockResolvedValue(
      new Map([['s1', { status: 'active', crisisFlagged: false, recentHighRisk: true }]]),
    );
    const res = await get('researcher');
    expect(calls()).toEqual([['s1', 'content']]);
    expect(audit()[0].gate).toBe('recent_high_risk');
    expect(text(res)).toContain(NOTE);
  });

  it('a therapist is never subject to it', async () => {
    const res = await get('therapist');
    expect(calls()).toEqual([['s1', 'content']]);
    expect(text(res)).toContain(RAW);
    expect(text(res)).toContain(NOTE);
    expect(audit()).toEqual([{ contentColumn: 'content', via: 'session_trace', requestedSessionId: 's1' }]);
    expect(db.getMonitoringDuty).not.toHaveBeenCalled();
  });
});

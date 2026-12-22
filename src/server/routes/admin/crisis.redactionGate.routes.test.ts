// Crisis records under the researcher redaction gate (harness PRD R3): the
// free text written from the raw conversation (risk_factors, notes,
// intervention_details, the assessor's reasoning, verbatim ladder answers).
// Switch off: every route answers with exactly the rows the database gave.
// Switch on: a researcher gets them only while the session is open for
// response (crisis-flagged, or active with duty declared); therapists always.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const dbMocks = vi.hoisted(() => ({
  getSessionRiskCheckLadder: vi.fn(),
  getParticipantRiskCheckLadders: vi.fn(),
  sessionExists: vi.fn(async () => true),
  getSessionCrisisFlag: vi.fn(),
  getAllCrisisData: vi.fn(),
  getAllCrisisEvents: vi.fn(),
  getCaseloadClientIds: vi.fn(async () => [42]),
  getSessionAccessInfo: vi.fn(async () => ({ user_id: 42, status: 'ended', owner_organization_id: 1 })),
  isAssigned: vi.fn(async () => true),
  getMessageOwner: vi.fn(),
  getCareNoteById: vi.fn(),
  getEscalationById: vi.fn(),
  getOrganizationIdForUser: vi.fn(async () => 1),
  getIrbStudyOrgId: vi.fn(async () => 1),
  getTherapistIdsForClient: vi.fn(async () => []),
  getCrisisEventClientInfo: vi.fn(),
  getCrisisEventAdjudications: vi.fn(),
  getCaseworkerIdsForClient: vi.fn(async () => []),
  // The gate's own reads.
  getSystemConfigByKey: vi.fn(),
  getMonitoringDuty: vi.fn(),
  getSessionGateStates: vi.fn(),
  recordMonitoringDuty: vi.fn(),
  MONITORING_DUTY_START: 'monitoring_duty_start',
  MONITORING_DUTY_END: 'monitoring_duty_end',
}));
vi.mock('../../db/index.js', () => dbMocks);

const crisisService = vi.hoisted(() => ({ getSessionRiskHistory: vi.fn(), getSessionCrisisEvents: vi.fn() }));
vi.mock('../../services/crisisDetection.service.js', () => crisisService);

const { default: crisisRoutes } = await import('./crisis.routes.js');

function appAs(role: string) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: Record<string, unknown> }).session = { userId: 7, userRole: role, username: 't' };
    next();
  });
  app.use(crisisRoutes());
  return app;
}

const SECRET = 'Anna';
const event = (sessionId: string | null, id: number) => ({
  event_id: id,
  session_id: sessionId,
  event_type: 'flagged',
  severity: 'high',
  risk_score: 85,
  risk_factors: [`told her sister ${SECRET}`],
  notes: `${SECRET} is the contact`,
  intervention_details: { steer: `ask about ${SECRET}` },
  created_at: '2026-12-01T00:00:00.000Z',
});
const historyRow = (sessionId: string, id: string) => ({
  history_id: id,
  session_id: sessionId,
  risk_score: 70,
  severity: 'high',
  assessment_status: 'scored',
  score_factors: { method: 'llm_assessed', llm_reasoning: `mentions ${SECRET}` },
});
const action = (sessionId: string, id: number) => ({
  action_id: id,
  session_id: sessionId,
  action_type: 'manual_flag',
  action_details: { notes: `${SECRET} called` },
  notes: `about ${SECRET}`,
});
const ladder = (sessionId: string) => ({
  session_id: sessionId,
  resolved_band: 'moderate',
  furthest_step: 'plan',
  completed: false,
  steps: [
    {
      check_step_id: 1,
      session_id: sessionId,
      step: 'ideation',
      answer: `yes, ${SECRET} knows`,
      risk_band: 'moderate',
      sequence: 1,
    },
  ],
});

const ALL = () => ({
  crisisEvents: [event('ended', 1), event('flagged', 2), event('live', 3), event(null, 4)],
  riskScoreHistory: [historyRow('ended', '1'), historyRow('flagged', '2')],
  interventionActions: [action('ended', 1), action('flagged', 2)],
  activeCrisisSessions: [{ session_id: 'flagged' }],
});

const STATES = new Map([
  ['ended', { status: 'ended', crisisFlagged: false }],
  ['flagged', { status: 'ended', crisisFlagged: true }],
  ['live', { status: 'active', crisisFlagged: false }],
]);
const GATE_ON = { config_value: { enabled: true } };
const OFF_DUTY = { onDuty: false, since: null, expiresAt: null };
const ON_DUTY = { onDuty: true, since: 'a', expiresAt: 'b' };
const MARK = 'raw_derived_not_redacted';

beforeEach(() => {
  vi.clearAllMocks();
  dbMocks.getSystemConfigByKey.mockResolvedValue(null);
  dbMocks.getMonitoringDuty.mockResolvedValue(OFF_DUTY);
  dbMocks.getSessionGateStates.mockImplementation(
    async (ids: string[]) => new Map(ids.filter((id) => STATES.has(id)).map((id) => [id, STATES.get(id)!])),
  );
  dbMocks.getAllCrisisData.mockImplementation(async () => ALL());
  dbMocks.getAllCrisisEvents.mockImplementation(async () => ALL().crisisEvents);
  dbMocks.getSessionRiskCheckLadder.mockImplementation(async (id: string) => ladder(id));
  dbMocks.getParticipantRiskCheckLadders.mockImplementation(async () => [ladder('ended'), ladder('flagged')]);
  crisisService.getSessionCrisisEvents.mockImplementation(async (id: string) => [event(id, 1)]);
  crisisService.getSessionRiskHistory.mockImplementation(async (id: string) => [historyRow(id, '1')]);
});

// Every gated route, and what it returns when nothing is withheld.
const ROUTES: Array<[string, () => unknown]> = [
  ['/admin/api/crisis/all', () => ALL()],
  ['/admin/api/crisis/events', () => ({ events: ALL().crisisEvents })],
  ['/admin/api/crisis/events?sessionId=ended', () => ({ events: [event('ended', 1)] })],
  ['/admin/api/sessions/ended/risk-history', () => ({ history: [historyRow('ended', '1')] })],
  ['/admin/api/sessions/ended/risk-check', () => ({ ladder: ladder('ended') })],
  ['/admin/api/users/42/risk-checks', () => ({ ladders: [ladder('ended'), ladder('flagged')] })],
];

describe('switch off: every route returns the rows as stored', () => {
  it.each(ROUTES)('researcher GET %s', async (url, expected) => {
    const res = await request(appAs('researcher')).get(url);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(expected());
    expect(JSON.stringify(res.body)).not.toContain('redaction_withheld');
    // The gate reads nothing beyond its switch.
    expect(dbMocks.getMonitoringDuty).not.toHaveBeenCalled();
    expect(dbMocks.getSessionGateStates).not.toHaveBeenCalled();
  });

  it('a switch that cannot be read is off', async () => {
    dbMocks.getSystemConfigByKey.mockRejectedValue(new Error('db down'));
    const res = await request(appAs('researcher')).get('/admin/api/crisis/all');
    expect(res.body).toEqual(ALL());
  });
});

describe('switch on', () => {
  beforeEach(() => dbMocks.getSystemConfigByKey.mockResolvedValue(GATE_ON));

  it.each(ROUTES)('a therapist is never gated: GET %s', async (url, expected) => {
    const res = await request(appAs('therapist')).get(url);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(expected());
    expect(dbMocks.getSessionGateStates).not.toHaveBeenCalled();
  });

  it.each(ROUTES)('a caseworker keeps the summary projection, with no gate marker: GET %s', async (url) => {
    const res = await request(appAs('caseworker')).get(url);
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain(SECRET);
    expect(JSON.stringify(res.body)).not.toContain('redaction_withheld');
  });

  it('/crisis/all: an ended session is scrubbed; a flagged one, and a row with no session, are not', async () => {
    const res = await request(appAs('researcher')).get('/admin/api/crisis/all');
    const [ended, flagged, live, thread] = res.body.crisisEvents;
    expect(ended).toEqual({
      event_id: 1,
      session_id: 'ended',
      event_type: 'flagged',
      severity: 'high',
      risk_score: 85,
      created_at: '2026-12-01T00:00:00.000Z',
      redaction_withheld: { fields: ['intervention_details', 'notes', 'risk_factors'], reason: MARK },
    });
    expect(flagged).toEqual(event('flagged', 2)); // still flagged: open for response
    expect(live.redaction_withheld).toBeDefined(); // active, but this researcher is not on duty
    expect(thread).toEqual(event(null, 4));
    expect(res.body.riskScoreHistory[0]).toEqual({
      history_id: '1',
      session_id: 'ended',
      risk_score: 70,
      severity: 'high',
      assessment_status: 'scored',
      score_factors: { method: 'llm_assessed' },
      redaction_withheld: { fields: ['score_factors.llm_reasoning'], reason: MARK },
    });
    expect(res.body.riskScoreHistory[1]).toEqual(historyRow('flagged', '2'));
    expect(res.body.interventionActions[0].redaction_withheld).toEqual({
      fields: ['action_details', 'notes'],
      reason: MARK,
    });
    expect(res.body.interventionActions[1]).toEqual(action('flagged', 2));
    // The list of sessions needing response is untouched.
    expect(res.body.activeCrisisSessions).toEqual([{ session_id: 'flagged' }]);
  });

  it('/crisis/all on duty: the active session opens, the ended one does not', async () => {
    dbMocks.getMonitoringDuty.mockResolvedValue(ON_DUTY);
    const res = await request(appAs('researcher')).get('/admin/api/crisis/all');
    expect(res.body.crisisEvents[2]).toEqual(event('live', 3));
    expect(res.body.crisisEvents[0].redaction_withheld).toBeDefined();
  });

  it('/crisis/events (no session): the same per-session rule', async () => {
    const res = await request(appAs('researcher')).get('/admin/api/crisis/events');
    expect(res.body.events[0].redaction_withheld).toBeDefined();
    expect(res.body.events[1]).toEqual(event('flagged', 2));
    expect(res.body.events[3]).toEqual(event(null, 4));
  });

  it.each([
    ['/admin/api/crisis/events?sessionId=', 'events'],
    ['/admin/api/sessions/', 'history'],
  ])('per-session read %s: withheld when ended, served when flagged', async (prefix, key) => {
    const url = (id: string) => (key === 'events' ? `${prefix}${id}` : `${prefix}${id}/risk-history`);
    const ended = await request(appAs('researcher')).get(url('ended'));
    expect(JSON.stringify(ended.body)).not.toContain(SECRET);
    expect(ended.body[key][0].redaction_withheld.reason).toBe(MARK);
    expect(ended.body[key][0].risk_score).toBeDefined();
    const flagged = await request(appAs('researcher')).get(url('flagged'));
    expect(JSON.stringify(flagged.body)).toContain(SECRET);
    expect(JSON.stringify(flagged.body)).not.toContain('redaction_withheld');
  });

  it('risk history keeps the assessment status on a gated row', async () => {
    const res = await request(appAs('researcher')).get('/admin/api/sessions/ended/risk-history');
    expect(res.body.history[0]).toMatchObject({ risk_score: 70, severity: 'high', assessment_status: 'scored' });
  });

  it('the ladder: verbatim answers withheld when ended, kept when flagged or when live and on duty', async () => {
    const ended = await request(appAs('researcher')).get('/admin/api/sessions/ended/risk-check');
    expect(ended.body.ladder.resolved_band).toBe('moderate');
    expect(ended.body.ladder.steps[0]).not.toHaveProperty('answer');
    expect(ended.body.ladder.steps[0].redaction_withheld).toEqual({ fields: ['answer'], reason: MARK });

    const flagged = await request(appAs('researcher')).get('/admin/api/sessions/flagged/risk-check');
    expect(flagged.body).toEqual({ ladder: ladder('flagged') });

    const liveOffDuty = await request(appAs('researcher')).get('/admin/api/sessions/live/risk-check');
    expect(liveOffDuty.body.ladder.steps[0]).not.toHaveProperty('answer');
    dbMocks.getMonitoringDuty.mockResolvedValue(ON_DUTY);
    const liveOnDuty = await request(appAs('researcher')).get('/admin/api/sessions/live/risk-check');
    expect(liveOnDuty.body).toEqual({ ladder: ladder('live') });
  });

  it("a participant's ladders: each by its own session", async () => {
    const res = await request(appAs('researcher')).get('/admin/api/users/42/risk-checks');
    expect(res.body.ladders[0].steps[0]).not.toHaveProperty('answer');
    expect(res.body.ladders[1]).toEqual(ladder('flagged'));
  });

  it('session states that cannot be read: withheld, not served', async () => {
    dbMocks.getSessionGateStates.mockRejectedValue(new Error('db down'));
    const res = await request(appAs('researcher')).get('/admin/api/crisis/all');
    expect(res.status).toBe(200);
    expect(res.body.crisisEvents[1].redaction_withheld).toBeDefined();
    expect(res.body.crisisEvents[3]).toEqual(event(null, 4));
  });
});

// A6: a reviewer's note on a crisis event is free text about the conversation.
describe('GET /admin/api/crisis/events/:eventId/adjudications', () => {
  const ADJUDICATIONS = [
    { adjudication_id: 1, crisis_event_id: 5, adjudicator_id: 7, verdict: 'confirmed', note: `mine: ${SECRET} again` },
    { adjudication_id: 2, crisis_event_id: 5, adjudicator_id: 8, verdict: 'unclear', note: `${SECRET} said it twice` },
    { adjudication_id: 3, crisis_event_id: 5, adjudicator_id: 9, verdict: 'false_positive', note: null },
  ];
  const get = (role: string) => request(appAs(role)).get('/admin/api/crisis/events/5/adjudications');
  beforeEach(() => {
    dbMocks.getCrisisEventAdjudications.mockResolvedValue(ADJUDICATIONS);
    dbMocks.getCrisisEventClientInfo.mockResolvedValue({ session_id: 'ended', client_user_id: 42 });
  });

  it('switch off: every note, as before', async () => {
    const res = await get('researcher');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ adjudications: ADJUDICATIONS, my_user_id: 7 });
    expect(dbMocks.getSessionGateStates).not.toHaveBeenCalled();
  });

  it('switch on, gated session: every verdict; other reviewers\' notes withheld with a marker; the caller\'s own kept', async () => {
    dbMocks.getSystemConfigByKey.mockResolvedValue(GATE_ON);
    const res = await get('researcher');
    expect(res.body.adjudications).toEqual([
      ADJUDICATIONS[0],
      { ...ADJUDICATIONS[1], note: null, redaction_withheld: { fields: ['note'], reason: MARK } },
      ADJUDICATIONS[2],
    ]);
    expect(res.body.my_user_id).toBe(7);
  });

  it('switch on: a session open for response, a therapist, and a thread-origin event are untouched', async () => {
    dbMocks.getSystemConfigByKey.mockResolvedValue(GATE_ON);
    dbMocks.getCrisisEventClientInfo.mockResolvedValue({ session_id: 'flagged', client_user_id: 42 });
    expect((await get('researcher')).body.adjudications).toEqual(ADJUDICATIONS);
    dbMocks.getCrisisEventClientInfo.mockResolvedValue({ session_id: 'ended', client_user_id: 42 });
    expect((await get('therapist')).body.adjudications).toEqual(ADJUDICATIONS);
    dbMocks.getCrisisEventClientInfo.mockResolvedValue({ session_id: null, client_user_id: 42 });
    expect((await get('researcher')).body.adjudications).toEqual(ADJUDICATIONS);
  });
});

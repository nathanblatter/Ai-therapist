// The session eval under the researcher redaction gate (harness PRD R3): the
// judge read the raw transcript, so its rationales and comments are
// raw-derived free text. Switch off: the stored row, as before. Switch on: a
// researcher gets scores only for an ended session, everything while the
// session is crisis-flagged; a therapist always gets everything.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const dbMocks = vi.hoisted(() => ({
  getSessionEval: vi.fn(),
  getRatingQueueRowForSession: vi.fn(async () => null),
  hasHumanRating: vi.fn(async () => false),
  getSessionAccessInfo: vi.fn(async () => ({ user_id: 42, status: 'ended', owner_organization_id: 1 })),
  isAssigned: vi.fn(async () => true),
  getMessageOwner: vi.fn(),
  getCareNoteById: vi.fn(),
  getEscalationById: vi.fn(),
  getOrganizationIdForUser: vi.fn(async () => 1),
  getIrbStudyOrgId: vi.fn(async () => 1),
  getSystemConfigByKey: vi.fn(),
  getMonitoringDuty: vi.fn(),
  getSessionGateStates: vi.fn(),
  recordMonitoringDuty: vi.fn(),
  MONITORING_DUTY_START: 'monitoring_duty_start',
  MONITORING_DUTY_END: 'monitoring_duty_end',
}));
vi.mock('../../db/index.js', () => dbMocks);
vi.mock('../../services/ratingSampler.service.js', () => ({
  getSecondRaterFraction: vi.fn(),
  enqueueStratifiedSample: vi.fn(),
  enqueueSessions: vi.fn(),
}));
const evalService = vi.hoisted(() => ({ evaluateSession: vi.fn() }));
vi.mock('../../services/sessionEval.service.js', () => evalService);

const { default: evalsRoutes } = await import('./evals.routes.js');

function appAs(role: string) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: Record<string, unknown> }).session = {
      userId: 7,
      userRole: role,
      username: 't',
      orgId: 1,
    };
    next();
  });
  app.use(evalsRoutes());
  return app;
}

const EVAL = {
  eval_id: 3,
  session_id: 's1',
  rubric: { empathy: { score: 4, rationale: 'Reflected "my boss at Acme" well' } },
  overall_comments: 'Good session with Dana',
  judge_model: 'gpt-5',
  prompt_version: 'v3',
  created_at: '2026-12-01T00:00:00.000Z',
  judge_spread: { empathy: 1 },
};
const GATED = {
  eval_id: 3,
  session_id: 's1',
  rubric: { empathy: { score: 4 } },
  overall_comments: null,
  judge_model: 'gpt-5',
  prompt_version: 'v3',
  created_at: '2026-12-01T00:00:00.000Z',
  judge_spread: { empathy: 1 },
  redaction_withheld: { fields: ['overall_comments', 'rubric.empathy.rationale'], reason: 'raw_derived_not_redacted' },
};
const URL = '/admin/api/sessions/s1/eval';

beforeEach(() => {
  vi.clearAllMocks();
  dbMocks.getSystemConfigByKey.mockResolvedValue(null);
  dbMocks.getMonitoringDuty.mockResolvedValue({ onDuty: false, since: null, expiresAt: null });
  dbMocks.getSessionGateStates.mockResolvedValue(new Map([['s1', { status: 'ended', crisisFlagged: false }]]));
  dbMocks.getSessionEval.mockResolvedValue({ ...EVAL });
  evalService.evaluateSession.mockResolvedValue({ ...EVAL });
});

describe('switch off', () => {
  it('GET returns the stored eval', async () => {
    const res = await request(appAs('researcher')).get(URL);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ eval: EVAL, blind: false, queue: null });
    expect(dbMocks.getSessionGateStates).not.toHaveBeenCalled();
  });

  it('POST returns the fresh eval', async () => {
    const res = await request(appAs('researcher')).post(URL).send({});
    expect(res.body).toEqual({ eval: EVAL });
  });
});

describe('switch on', () => {
  beforeEach(() => dbMocks.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: true } }));

  it('researcher, ended session: scores kept, rationale and comments withheld and named', async () => {
    const res = await request(appAs('researcher')).get(URL);
    expect(res.body).toEqual({ eval: GATED, blind: false, queue: null });
    expect(JSON.stringify(res.body)).not.toContain('Acme');
  });

  it('the POST that runs the judge answers the same way', async () => {
    const res = await request(appAs('researcher')).post(URL).send({});
    expect(res.body).toEqual({ eval: GATED });
  });

  it('a session still crisis-flagged is not gated', async () => {
    dbMocks.getSessionGateStates.mockResolvedValue(new Map([['s1', { status: 'ended', crisisFlagged: true }]]));
    const res = await request(appAs('researcher')).get(URL);
    expect(res.body.eval).toEqual(EVAL);
  });

  it('a therapist is not gated', async () => {
    const get = await request(appAs('therapist')).get(URL);
    expect(get.body.eval).toEqual(EVAL);
    const post = await request(appAs('therapist')).post(URL).send({});
    expect(post.body).toEqual({ eval: EVAL });
  });

  it('the blind view (nothing but ids) is untouched by the gate', async () => {
    dbMocks.getRatingQueueRowForSession.mockResolvedValue({ queue_id: 1, status: 'queued' } as never);
    const res = await request(appAs('researcher')).get(URL);
    expect(res.body.blind).toBe(true);
    expect(res.body.eval).not.toHaveProperty('redaction_withheld');
    expect(res.body.eval).not.toHaveProperty('rubric');
  });
});

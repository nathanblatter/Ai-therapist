// The risk timeline's data (harness PRD S2): every row says whether its score
// is an assessment, including rows from before migration 141 and for the
// summary tier (a caseworker must not read an unscored 0 as "no risk").
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const dbMocks = vi.hoisted(() => ({
  getSessionAccessInfo: vi.fn(async () => ({ user_id: 42, status: 'ended', owner_organization_id: 1 })),
  isAssigned: vi.fn(async () => true),
  getCaseloadClientIds: vi.fn(async () => [42]),
  getMessageOwner: vi.fn(),
  getCareNoteById: vi.fn(),
  getEscalationById: vi.fn(),
  getOrganizationIdForUser: vi.fn(async () => 1),
  getIrbStudyOrgId: vi.fn(async () => 1),
  getTherapistIdsForClient: vi.fn(async () => []),
  getCaseworkerIdsForClient: vi.fn(async () => []),
  sessionExists: vi.fn(async () => true),
}));
vi.mock('../../db/index.js', () => dbMocks);

const { getSessionRiskHistory } = vi.hoisted(() => ({ getSessionRiskHistory: vi.fn() }));
vi.mock('../../services/crisisDetection.service.js', () => ({ getSessionRiskHistory }));

const { default: crisisRoutes } = await import('./crisis.routes.js');

function appAs(role: string) {
  const app = express();
  app.use((req, _res, next) => {
    (req as unknown as { session: Record<string, unknown> }).session = { userId: 1, userRole: role, username: 't' };
    next();
  });
  app.use(crisisRoutes());
  return app;
}

const ROWS = [
  {
    history_id: '1',
    risk_score: 20,
    severity: null,
    assessment_status: 'scored',
    score_factors: { method: 'llm_assessed' },
  },
  {
    history_id: '2',
    risk_score: 0,
    severity: null,
    assessment_status: 'unscored_timeout',
    score_factors: { assessment_degraded: true, llm_error: 'timeout', llm_reasoning: 'quotes the participant' },
  },
  // Before migration 141: no column on the row at all.
  { history_id: '3', risk_score: 0, severity: null, score_factors: { assessment_degraded: true, llm_error: 'quota' } },
  { history_id: '4', risk_score: 75, severity: 'high', score_factors: { assessment_degraded: true } },
  { history_id: '5', risk_score: 0, severity: null, score_factors: { method: 'keyword_only' } },
];

beforeEach(() => {
  getSessionRiskHistory.mockReset().mockResolvedValue(ROWS.map((r) => ({ ...r })));
});

describe('GET /admin/api/sessions/:sessionId/risk-history', () => {
  it('every row carries its status: stored, read from the older marker, or null (not recorded)', async () => {
    const res = await request(appAs('researcher')).get('/admin/api/sessions/s1/risk-history');
    expect(res.status).toBe(200);
    expect(res.body.history.map((r: { assessment_status: unknown }) => r.assessment_status)).toEqual([
      'scored',
      'unscored_timeout',
      'unscored_error',
      'degraded_fallback',
      null,
    ]);
    // Scores and severities are passed through untouched.
    expect(res.body.history.map((r: { risk_score: number }) => r.risk_score)).toEqual([20, 0, 0, 75, 0]);
  });

  it('the summary tier keeps the status and still loses score_factors', async () => {
    const res = await request(appAs('caseworker')).get('/admin/api/sessions/s1/risk-history');
    expect(res.status).toBe(200);
    expect(res.body.history[1].assessment_status).toBe('unscored_timeout');
    expect(res.body.history[2].assessment_status).toBe('unscored_error');
    for (const row of res.body.history) expect(row).not.toHaveProperty('score_factors');
  });
});

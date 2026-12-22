// /admin/api/qualtrics/data and the by-id survey-data deletion are scoped to
// the caller's organization (ai-therapist-498). Two organizations: the route
// must hand the survey service the CALLER's organization, never read all of
// them, and fail closed when the organization cannot be resolved.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const syncMocks = vi.hoisted(() => ({
  getQualtricsSyncConfig: vi.fn(),
  getSyncRunStatus: vi.fn(),
  runSync: vi.fn(),
}));
vi.mock('../../services/qualtricsSync.service.js', () => syncMocks);

const surveyMocks = vi.hoisted(() => ({ getSurveyDataOverview: vi.fn() }));
vi.mock('../../services/surveyData.service.js', () => surveyMocks);

const deletionMocks = vi.hoisted(() => ({ deleteParticipantSurveyData: vi.fn() }));
vi.mock('../../services/qualtricsDeletion.service.js', () => deletionMocks);

const db = vi.hoisted(() => ({
  getQualtricsLinkageStats: vi.fn(),
  getUnlinkedFinishedResponses: vi.fn(),
  getOrganizationIdForUser: vi.fn(),
  getIrbStudyOrgId: vi.fn(),
  isAssigned: vi.fn(),
}));
vi.mock('../../db/index.js', () => db);

import qualtricsSyncRoutes from './qualtricsSync.routes.js';

const IRB_ORG = 1;
const PRACTICE_ORG = 5;
/** Participants by organization. */
const ORG_OF: Record<number, number> = { 42: IRB_ORG, 77: PRACTICE_ORG };
/** What the (mocked) org-scoped survey service returns per organization. */
const OVERVIEW: Record<number, { participants: Array<{ userId: number; username: string }> }> = {
  [IRB_ORG]: { participants: [{ userId: 42, username: 'irb_pt' }] },
  [PRACTICE_ORG]: { participants: [{ userId: 77, username: 'practice_pt' }] },
};

function appAs(role: string | null, session: Record<string, unknown> = {}) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: Record<string, unknown> }).session = role
      ? { userId: 3, userRole: role, username: 'staff', ...session }
      : {};
    next();
  });
  app.use(qualtricsSyncRoutes());
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  syncMocks.getQualtricsSyncConfig.mockReturnValue({ surveys: {} });
  surveyMocks.getSurveyDataOverview.mockImplementation(
    async (orgId: number) => OVERVIEW[orgId] ?? { participants: [] },
  );
  db.getIrbStudyOrgId.mockResolvedValue(IRB_ORG);
  db.getOrganizationIdForUser.mockImplementation(async (userId: number) => ORG_OF[userId] ?? null);
  deletionMocks.deleteParticipantSurveyData.mockResolvedValue({ remoteFailed: 0 });
});

describe('GET /admin/api/qualtrics/data', () => {
  it("returns the caller organization's survey data only: irb-study researcher", async () => {
    const res = await request(appAs('researcher', { orgId: IRB_ORG })).get('/admin/api/qualtrics/data');
    expect(res.status).toBe(200);
    expect(surveyMocks.getSurveyDataOverview.mock.calls).toEqual([[IRB_ORG]]);
    expect(JSON.stringify(res.body)).toContain('irb_pt');
    expect(JSON.stringify(res.body)).not.toContain('practice_pt');
  });

  it("returns the caller organization's survey data only: practice researcher", async () => {
    const res = await request(appAs('researcher', { orgId: PRACTICE_ORG })).get('/admin/api/qualtrics/data');
    expect(res.status).toBe(200);
    expect(surveyMocks.getSurveyDataOverview.mock.calls).toEqual([[PRACTICE_ORG]]);
    expect(JSON.stringify(res.body)).toContain('practice_pt');
    expect(JSON.stringify(res.body)).not.toContain('irb_pt');
  });

  it('resolves the organization from the account when the session has none (pre-069 login)', async () => {
    db.getOrganizationIdForUser.mockResolvedValue(PRACTICE_ORG);
    const res = await request(appAs('researcher')).get('/admin/api/qualtrics/data');
    expect(res.status).toBe(200);
    expect(surveyMocks.getSurveyDataOverview.mock.calls).toEqual([[PRACTICE_ORG]]);
  });

  it('a failed organization lookup is a 500, and the survey data is never read', async () => {
    db.getOrganizationIdForUser.mockRejectedValue(new Error('db down'));
    const res = await request(appAs('researcher')).get('/admin/api/qualtrics/data');
    expect(res.status).toBe(500);
    expect(surveyMocks.getSurveyDataOverview).not.toHaveBeenCalled();
  });

  it.each(['therapist', 'caseworker', 'participant', 'demo'])('%s is refused', async (role) => {
    const res = await request(appAs(role, { orgId: IRB_ORG })).get('/admin/api/qualtrics/data');
    expect(res.status).toBe(403);
    expect(surveyMocks.getSurveyDataOverview).not.toHaveBeenCalled();
  });

  it('anonymous is refused', async () => {
    expect((await request(appAs(null)).get('/admin/api/qualtrics/data')).status).toBe(401);
  });

  it('503 when the integration is not configured, before any read', async () => {
    syncMocks.getQualtricsSyncConfig.mockReturnValue(null);
    const res = await request(appAs('researcher', { orgId: IRB_ORG })).get('/admin/api/qualtrics/data');
    expect(res.status).toBe(503);
    expect(surveyMocks.getSurveyDataOverview).not.toHaveBeenCalled();
  });
});

describe('POST /admin/api/qualtrics/participants/:userId/delete-survey-data', () => {
  const url = (userId: number | string) => `/admin/api/qualtrics/participants/${userId}/delete-survey-data`;

  it("deletes a participant of the caller's own organization", async () => {
    const res = await request(appAs('researcher', { orgId: IRB_ORG })).post(url(42));
    expect(res.status).toBe(200);
    expect(deletionMocks.deleteParticipantSurveyData).toHaveBeenCalledWith(42, 'staff');
  });

  it("404s another organization's participant and deletes nothing", async () => {
    const res = await request(appAs('researcher', { orgId: IRB_ORG })).post(url(77));
    expect(res.status).toBe(404);
    expect(deletionMocks.deleteParticipantSurveyData).not.toHaveBeenCalled();

    const reverse = await request(appAs('researcher', { orgId: PRACTICE_ORG })).post(url(42));
    expect(reverse.status).toBe(404);
    expect(deletionMocks.deleteParticipantSurveyData).not.toHaveBeenCalled();
  });

  it('404s an unknown participant; a failed lookup deletes nothing', async () => {
    expect((await request(appAs('researcher', { orgId: IRB_ORG })).post(url(999))).status).toBe(404);
    db.getOrganizationIdForUser.mockRejectedValue(new Error('db down'));
    expect((await request(appAs('researcher', { orgId: IRB_ORG })).post(url(42))).status).toBe(500);
    expect(deletionMocks.deleteParticipantSurveyData).not.toHaveBeenCalled();
  });
});

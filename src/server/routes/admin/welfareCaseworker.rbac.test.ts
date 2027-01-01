/**
 * Caseworker-led welfare RBAC vs clinical two-tier therapy RBAC matrix.
 *
 * Verifies that in a `caseworker_led` welfare organization:
 *   - Caseworkers CAN view full session insights (Case Support Note draft),
 *     mark drafts reviewed, save next-session notes, and seed a `case` note
 *     via `POST /admin/api/sessions/:id/notes/from-insights`.
 *   - Caseworkers CAN read full transcripts on `GET /admin/api/sessions/:id`
 *     when `caseworker_transcript_access === 'full'`, and get `403` when `'summary'`.
 * And in a `clinical_two_tier` therapy organization:
 *   - Caseworkers receive scrubbed summary-only insights (no `soap_note`),
 *     and get `403` on review, next-session notes, `from-insights`, and
 *     `GET /admin/api/sessions/:id`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const mockIsCaseworkerLedOrg = vi.fn();
const mockCaseworkerHasFullTranscriptAccess = vi.fn();
const mockGetSessionInsights = vi.fn();
const mockMarkSoapReviewed = vi.fn();
const mockSetSessionNotesForNextSession = vi.fn();
const mockCreateCareNote = vi.fn();
const mockGetSessionWithUser = vi.fn();
const mockGetAdminSessionMessages = vi.fn();

vi.mock('../../utils/orgConfig.js', () => ({
  isCaseworkerLedOrg: (...args: unknown[]) => mockIsCaseworkerLedOrg(...args),
  caseworkerHasFullTranscriptAccess: (...args: unknown[]) => mockCaseworkerHasFullTranscriptAccess(...args),
}));

vi.mock('../../middleware/caseload.js', () => ({
  requireSessionClientAccess: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  requireClientAccess: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  requireNoteAccess: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  requireMessageClientAccess: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  careTeamScopeId: vi.fn(() => 10),
}));

vi.mock('../../middleware/org.js', () => ({
  orgIdFor: vi.fn(async () => 2),
  resolveClientOrgId: vi.fn(async () => 2),
}));

vi.mock('../../db/index.js', async (orig) => {
  const actual = await orig<typeof import('../../db/index.js')>();
  return {
    ...actual,
    getSessionInsights: (...args: unknown[]) => mockGetSessionInsights(...args),
    getSessionSafetyPlan: vi.fn(async () => null),
    getSessionScaleResponses: vi.fn(async () => []),
    getLiveProgressNoteForSession: vi.fn(async () => null),
    markSoapReviewed: (...args: unknown[]) => mockMarkSoapReviewed(...args),
    setSessionNotesForNextSession: (...args: unknown[]) => mockSetSessionNotesForNextSession(...args),
    getSessionAccessInfo: vi.fn(async () => ({ user_id: 77, status: 'ended' })),
    getUserById: vi.fn(async () => ({ userid: 77, username: 'client1', organization_id: 2, is_sandbox: false })),
    createCareNote: (...args: unknown[]) => mockCreateCareNote(...args),
    getSessionWithUser: (...args: unknown[]) => mockGetSessionWithUser(...args),
    getAdminSessionMessages: (...args: unknown[]) => mockGetAdminSessionMessages(...args),
    logDataAccess: vi.fn(async () => undefined),
    getSessionFeedback: vi.fn(async () => null),
    getSessionCostSummary: vi.fn(async () => null),
  };
});

vi.mock('../../services/workQueue.service.js', () => ({
  enqueueWorkItem: vi.fn(async () => undefined),
}));

vi.mock('../../services/researcherRedactionGate.service.js', () => ({
  researcherViewOfSession: vi.fn(async () => ({ legacy: true, basis: 'not_researcher' })),
  gatedSessionPredicate: vi.fn(),
  loadGateContext: vi.fn(),
}));

import insightsRoutes from './insights.routes.js';
import notesRoutes from './notes.routes.js';
import adminSessionsRoutes from './sessions.routes.js';

function makeApp(role: 'caseworker' | 'therapist') {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.session = {
      userId: 10,
      username: role === 'caseworker' ? 'cw_one' : 'dr_one',
      userRole: role,
      orgId: 2,
    } as typeof req.session;
    next();
  });
  app.use(insightsRoutes());
  app.use(notesRoutes());
  app.use(adminSessionsRoutes());
  return app;
}

const SAMPLE_INSIGHTS = {
  summary: { headline: 'Organized SNAP renewal packet', topics: ['SNAP', 'Housing'] },
  soap_note: {
    subjective: 'Client needs rental assistance and SNAP renewal.',
    objective: 'Reviewed local resource checklist.',
    assessment: 'Primary barrier is landlord W-9 delay.',
    plan: 'Caseworker to confirm referral status.',
  },
  soap_status: 'draft',
  model: 'gpt-4o-mini',
  notes_for_next_session: 'Follow up on W-9.',
};

describe('Caseworker-led welfare RBAC vs clinical two-tier RBAC', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSessionInsights.mockResolvedValue(SAMPLE_INSIGHTS);
    mockMarkSoapReviewed.mockResolvedValue(true);
    mockSetSessionNotesForNextSession.mockResolvedValue(true);
    mockCreateCareNote.mockResolvedValue({
      note_id: 55,
      note_type: 'case',
      case_note_kind: 'contact',
      status: 'draft',
      author_name: 'cw_one',
    });
    mockGetSessionWithUser.mockResolvedValue({
      session_id: 'sess-1',
      user_id: 77,
      status: 'ended',
      crisis_flagged: false,
    });
    mockGetAdminSessionMessages.mockResolvedValue([
      { message_id: 'm1', role: 'user', message: 'Need help with SNAP renewal' },
    ]);
  });

  describe('caseworker_led welfare org', () => {
    beforeEach(() => {
      mockIsCaseworkerLedOrg.mockResolvedValue(true);
      mockCaseworkerHasFullTranscriptAccess.mockResolvedValue(true);
    });

    it('returns full Case Support Note draft to caseworker on GET insights', async () => {
      const res = await request(makeApp('caseworker')).get('/admin/api/sessions/sess-1/insights');
      expect(res.status).toBe(200);
      expect(res.body.soap_note).toEqual(SAMPLE_INSIGHTS.soap_note);
      expect(res.body.notes_for_next_session).toBe('Follow up on W-9.');
    });

    it('allows caseworker to review draft and save next-session notes', async () => {
      const app = makeApp('caseworker');
      const reviewRes = await request(app).post('/admin/api/sessions/sess-1/insights/review');
      expect(reviewRes.status).toBe(200);
      expect(mockMarkSoapReviewed).toHaveBeenCalledWith('sess-1', 'cw_one');

      const notesRes = await request(app)
        .post('/admin/api/sessions/sess-1/insights/notes')
        .send({ notes: 'Ask about HEAP utility bill' });
      expect(notesRes.status).toBe(200);
      expect(mockSetSessionNotesForNextSession).toHaveBeenCalledWith('sess-1', 'Ask about HEAP utility bill', 'cw_one');
    });

    it('allows caseworker to seed a case note draft from AI insights', async () => {
      const res = await request(makeApp('caseworker')).post('/admin/api/sessions/sess-1/notes/from-insights');
      expect(res.status).toBe(201);
      expect(mockCreateCareNote).toHaveBeenCalledWith(
        expect.objectContaining({
          authorRole: 'caseworker',
          noteType: 'case',
          caseNoteKind: 'contact',
          sessionId: 'sess-1',
        }),
      );
      const passedContent = mockCreateCareNote.mock.calls[0]?.[0]?.content as { narrative?: string };
      expect(passedContent.narrative).toContain('Needs & Situation:');
      expect(passedContent.narrative).toContain('Action Steps & Follow-Up:');
    });

    it('allows caseworker to read full unredacted transcript when caseworker_transcript_access=full', async () => {
      const res = await request(makeApp('caseworker')).get('/admin/api/sessions/sess-1');
      expect(res.status).toBe(200);
      expect(mockGetAdminSessionMessages).toHaveBeenCalledWith('sess-1', 'content');
      expect(res.body.messages).toHaveLength(1);
    });

    it('returns 403 on transcript read when caseworker_transcript_access=summary', async () => {
      mockCaseworkerHasFullTranscriptAccess.mockResolvedValue(false);
      const res = await request(makeApp('caseworker')).get('/admin/api/sessions/sess-1');
      expect(res.status).toBe(403);
    });
  });

  describe('clinical_two_tier therapy org (unchanged strict two-tier boundary)', () => {
    beforeEach(() => {
      mockIsCaseworkerLedOrg.mockResolvedValue(false);
      mockCaseworkerHasFullTranscriptAccess.mockResolvedValue(false);
    });

    it('scrubs soap_note and notes_for_next_session from caseworker GET insights', async () => {
      const res = await request(makeApp('caseworker')).get('/admin/api/sessions/sess-1/insights');
      expect(res.status).toBe(200);
      expect(res.body.summary).toEqual(SAMPLE_INSIGHTS.summary);
      expect(res.body.soap_note).toBeUndefined();
      expect(res.body.notes_for_next_session).toBeUndefined();
    });

    it('returns 403 for caseworker on insights write routes, from-insights seeding, and session transcript', async () => {
      const app = makeApp('caseworker');
      expect((await request(app).post('/admin/api/sessions/sess-1/insights/review')).status).toBe(403);
      expect(
        (await request(app).post('/admin/api/sessions/sess-1/insights/notes').send({ notes: 'test' })).status,
      ).toBe(403);
      expect((await request(app).post('/admin/api/sessions/sess-1/notes/from-insights')).status).toBe(403);
      expect((await request(app).get('/admin/api/sessions/sess-1')).status).toBe(403);
    });
  });
});

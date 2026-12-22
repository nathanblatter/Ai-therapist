// Staff truth about the crisis card (harness PRD wave 3, audit rows 1 and 2):
// who may read whether a session's card was shown.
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

const { getSessionCardDelivery } = vi.hoisted(() => ({ getSessionCardDelivery: vi.fn() }));
vi.mock('../../services/crisisCardDelivery.service.js', () => ({ getSessionCardDelivery }));

const { default: crisisRoutes } = await import('./crisis.routes.js');

function appAs(role: string | null) {
  const app = express();
  app.use((req, _res, next) => {
    (req as unknown as { session: Record<string, unknown> }).session = role
      ? { userId: 1, userRole: role, username: 't' }
      : {};
    next();
  });
  app.use(crisisRoutes());
  return app;
}

const ANSWER = {
  recorded: true,
  cards: [
    {
      emit_id: '7',
      reason: 'high_risk',
      severity: 'high',
      risk_score: 90,
      delivery: 'room_emit',
      emitted_at: '2026-12-22T18:00:00.000Z',
      display_recorded: true,
      emit_key: '0b0f2a52-6f0e-4d2a-9d55-3f1f5a8f1c11',
      shown_at: null,
      not_shown_at: '2026-12-22T18:00:20.000Z',
      not_shown_reason: 'participant_unreachable',
      not_shown_alert_at: '2026-12-22T18:00:21.000Z',
      closed_unseen_at: null,
    },
  ],
};
const URL_ = '/admin/api/sessions/s1/crisis-cards';

beforeEach(() => {
  getSessionCardDelivery.mockReset().mockResolvedValue(ANSWER);
  dbMocks.isAssigned.mockResolvedValue(true);
});

describe('GET /admin/api/sessions/:sessionId/crisis-cards', () => {
  it.each(['researcher', 'therapist', 'caseworker'])('answers a %s who can open the session', async (role) => {
    const res = await request(appAs(role)).get(URL_).expect(200);
    expect(res.body).toEqual(ANSWER);
    expect(getSessionCardDelivery).toHaveBeenCalledExactlyOnceWith('s1');
  });

  it('refuses a participant and a signed-out request', async () => {
    expect((await request(appAs('participant')).get(URL_)).status).toBeGreaterThanOrEqual(401);
    expect((await request(appAs(null)).get(URL_)).status).toBeGreaterThanOrEqual(401);
    expect(getSessionCardDelivery).not.toHaveBeenCalled();
  });

  it('refuses a therapist the participant is not assigned to', async () => {
    dbMocks.isAssigned.mockResolvedValue(false);
    dbMocks.getCaseloadClientIds.mockResolvedValueOnce([]);
    const res = await request(appAs('therapist')).get(URL_);
    expect(res.status).toBeGreaterThanOrEqual(403);
    expect(getSessionCardDelivery).not.toHaveBeenCalled();
  });

  it('a failed read is a 500, never an empty list that reads as "no card was sent"', async () => {
    getSessionCardDelivery.mockRejectedValue(new Error('pool exhausted'));
    const res = await request(appAs('researcher')).get(URL_).expect(500);
    expect(res.body.cards).toBeUndefined();
  });
});

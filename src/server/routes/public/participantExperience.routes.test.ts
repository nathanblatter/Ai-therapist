// The participant-experience endpoints (harness PRD P1-P3).
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const m = vi.hoisted(() => ({
  getSessionAccessInfo: vi.fn(),
  getParticipantExperienceFlags: vi.fn(),
  openingContractEnabled: vi.fn(),
  acknowledgeOpeningContract: vi.fn(),
  getOpeningContractStatus: vi.fn(),
  getSessionEndingView: vi.fn(),
  recordEndScreen: vi.fn(),
  orgIdFor: vi.fn(),
}));
vi.mock('../../middleware/org.js', () => ({ orgIdFor: m.orgIdFor }));
vi.mock('../../db/index.js', () => ({ getSessionAccessInfo: m.getSessionAccessInfo }));
vi.mock('../../services/participantExperience.service.js', () => ({
  getParticipantExperienceFlags: m.getParticipantExperienceFlags,
  openingContractEnabled: m.openingContractEnabled,
}));
vi.mock('../../services/openingContract.service.js', () => ({
  acknowledgeOpeningContract: m.acknowledgeOpeningContract,
  getOpeningContractStatus: m.getOpeningContractStatus,
}));
vi.mock('../../services/sessionEnding.service.js', () => ({
  getSessionEndingView: m.getSessionEndingView,
  recordEndScreen: m.recordEndScreen,
}));

import participantExperienceRoutes from './participantExperience.routes.js';
import { OPENING_CONTRACT_VERSION } from '../../../shared/participantWording.js';

const SESSION_ID = 'sess-1';
const ALL_OFF = { openingContract: false, perceptionIndicator: false, honestEndings: false };
const OFF_STATUS = { enabled: false, version: OPENING_CONTRACT_VERSION, acknowledged: false, acknowledgedAt: null };

function makeApp(session: Record<string, unknown> | null = { ownedSessions: [SESSION_ID] }) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (session) req.session = session as unknown as typeof req.session;
    next();
  });
  app.use(participantExperienceRoutes());
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  m.getParticipantExperienceFlags.mockResolvedValue({ ...ALL_OFF });
  m.openingContractEnabled.mockResolvedValue(false);
  m.getSessionAccessInfo.mockResolvedValue({ status: 'ended', user_id: null, session_type: 'realtime' });
  m.recordEndScreen.mockResolvedValue(true);
});

describe('GET /api/config/participant-experience', () => {
  it('answers the three switches', async () => {
    m.getParticipantExperienceFlags.mockResolvedValue({ ...ALL_OFF, honestEndings: true });
    const res = await request(makeApp(null)).get('/api/config/participant-experience').expect(200);
    expect(res.body).toEqual({ ...ALL_OFF, honestEndings: true });
  });

  it('a failure answers all off with a 200, never an error the browser must interpret', async () => {
    m.getParticipantExperienceFlags.mockRejectedValue(new Error('boom'));
    const res = await request(makeApp(null)).get('/api/config/participant-experience').expect(200);
    expect(res.body).toEqual(ALL_OFF);
  });
});

describe('GET /api/opening-contract/status', () => {
  it('switch off: not enabled, and nothing is looked up', async () => {
    const res = await request(makeApp()).get('/api/opening-contract/status').expect(200);
    expect(res.body).toEqual(OFF_STATUS);
    expect(m.getOpeningContractStatus).not.toHaveBeenCalled();
  });

  it('switch on: whether this participant has acknowledged the current wording', async () => {
    m.openingContractEnabled.mockResolvedValue(true);
    m.getOpeningContractStatus.mockResolvedValue({
      version: OPENING_CONTRACT_VERSION,
      acknowledged: true,
      acknowledgedAt: 't',
    });
    const res = await request(makeApp()).get('/api/opening-contract/status').expect(200);
    expect(res.body).toEqual({
      enabled: true,
      version: OPENING_CONTRACT_VERSION,
      acknowledged: true,
      acknowledgedAt: 't',
    });
  });

  it('a failure answers not enabled', async () => {
    m.openingContractEnabled.mockRejectedValue(new Error('boom'));
    const res = await request(makeApp()).get('/api/opening-contract/status').expect(200);
    expect(res.body).toEqual(OFF_STATUS);
  });
});

describe('POST /api/opening-contract/acknowledge', () => {
  it('switch off: refused, so the record only holds acknowledgements of a screen that was shown', async () => {
    const res = await request(makeApp())
      .post('/api/opening-contract/acknowledge')
      .send({ version: OPENING_CONTRACT_VERSION });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'opening_contract_off' });
    expect(m.acknowledgeOpeningContract).not.toHaveBeenCalled();
  });

  it('switch on: records it against this browser session', async () => {
    m.openingContractEnabled.mockResolvedValue(true);
    m.acknowledgeOpeningContract.mockResolvedValue({
      ok: true,
      version: OPENING_CONTRACT_VERSION,
      acknowledgedAt: 't',
      recorded: true,
    });
    const session = { ownedSessions: [], userId: 9 };
    const res = await request(makeApp(session))
      .post('/api/opening-contract/acknowledge')
      .send({ version: OPENING_CONTRACT_VERSION })
      .expect(200);
    expect(res.body).toEqual({ success: true, version: OPENING_CONTRACT_VERSION, acknowledgedAt: 't', recorded: true });
    expect(m.acknowledgeOpeningContract).toHaveBeenCalledWith(session, OPENING_CONTRACT_VERSION);
  });

  it('a page showing an older wording is told the current version', async () => {
    m.openingContractEnabled.mockResolvedValue(true);
    m.acknowledgeOpeningContract.mockResolvedValue({
      ok: false,
      reason: 'stale_version',
      currentVersion: OPENING_CONTRACT_VERSION,
    });
    const res = await request(makeApp()).post('/api/opening-contract/acknowledge').send({ version: 'old' });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'stale_contract_version', currentVersion: OPENING_CONTRACT_VERSION });
  });
});

describe('GET /api/sessions/:sessionId/ending', () => {
  const view = {
    sessionId: SESSION_ID,
    category: 'paused_our_side',
    reason: 'connection_lost',
    source: 'client',
    safetyPath: false,
    facts: { teamAlerted: 'no', saved: 'yes' },
    continuedIn: null,
  };

  it('answers the server\u2019s classification to the session\u2019s owner', async () => {
    m.getSessionEndingView.mockResolvedValue(view);
    const res = await request(makeApp()).get(`/api/sessions/${SESSION_ID}/ending`).expect(200);
    expect(res.body).toEqual(view);
  });

  it('not to anyone else', async () => {
    await request(makeApp({ ownedSessions: ['another'] }))
      .get(`/api/sessions/${SESSION_ID}/ending`)
      .expect(403);
    expect(m.getSessionEndingView).not.toHaveBeenCalled();
  });

  it('404 for a session that does not exist', async () => {
    m.getSessionAccessInfo.mockResolvedValue(null);
    await request(makeApp()).get(`/api/sessions/${SESSION_ID}/ending`).expect(404);
  });

  it('a failure is a 500 (the browser then falls back to what it saw)', async () => {
    m.getSessionEndingView.mockRejectedValue(new Error('boom'));
    await request(makeApp()).get(`/api/sessions/${SESSION_ID}/ending`).expect(500);
  });
});

describe('POST /api/sessions/:sessionId/ending/screen', () => {
  it('records what the owner\u2019s browser showed', async () => {
    const res = await request(makeApp())
      .post(`/api/sessions/${SESSION_ID}/ending/screen`)
      .send({ screen: 'legacy' })
      .expect(200);
    expect(res.body).toEqual({ recorded: true });
    expect(m.recordEndScreen).toHaveBeenCalledWith(SESSION_ID, 'legacy');
  });

  it('not from anyone else', async () => {
    await request(makeApp({ ownedSessions: [] }))
      .post(`/api/sessions/${SESSION_ID}/ending/screen`)
      .send({ screen: 'legacy' })
      .expect(403);
    expect(m.recordEndScreen).not.toHaveBeenCalled();
  });

  it('an unknown screen or no body is answered "not recorded", not an error', async () => {
    m.recordEndScreen.mockResolvedValue(false);
    const res = await request(makeApp()).post(`/api/sessions/${SESSION_ID}/ending/screen`).expect(200);
    expect(res.body).toEqual({ recorded: false });
    expect(m.recordEndScreen).toHaveBeenCalledWith(SESSION_ID, undefined);
  });
});

describe('staff on the session-ending endpoints: the organization rule, not "any staff"', () => {
  const researcher = { userId: 9, userRole: 'researcher', ownedSessions: [] };

  beforeEach(() => {
    m.getSessionAccessInfo.mockResolvedValue({
      status: 'ended',
      user_id: 42,
      session_type: 'realtime',
      owner_organization_id: 5,
    });
    m.getSessionEndingView.mockResolvedValue({ sessionId: SESSION_ID });
  });

  it('a researcher of the participant\u2019s organization may read it', async () => {
    m.orgIdFor.mockResolvedValue(5);
    await request(makeApp(researcher)).get(`/api/sessions/${SESSION_ID}/ending`).expect(200);
  });

  it('a researcher of another organization may not read it or write to it', async () => {
    m.orgIdFor.mockResolvedValue(1);
    await request(makeApp(researcher)).get(`/api/sessions/${SESSION_ID}/ending`).expect(403);
    await request(makeApp(researcher))
      .post(`/api/sessions/${SESSION_ID}/ending/screen`)
      .send({ screen: 'legacy' })
      .expect(403);
    expect(m.getSessionEndingView).not.toHaveBeenCalled();
    expect(m.recordEndScreen).not.toHaveBeenCalled();
  });

  it('the end-screen write is owner only: refused even to a researcher of the participant\u2019s organization', async () => {
    m.orgIdFor.mockResolvedValue(5);
    await request(makeApp(researcher))
      .post(`/api/sessions/${SESSION_ID}/ending/screen`)
      .send({ screen: 'legacy' })
      .expect(403);
    expect(m.recordEndScreen).not.toHaveBeenCalled();
  });

  it('the end-screen write is accepted from the logged-in participant the session belongs to', async () => {
    await request(makeApp({ userId: 42, userRole: 'participant', ownedSessions: [] }))
      .post(`/api/sessions/${SESSION_ID}/ending/screen`)
      .send({ screen: 'legacy' })
      .expect(200);
    expect(m.recordEndScreen).toHaveBeenCalledWith(SESSION_ID, 'legacy');
  });

  it('an organization lookup that fails denies', async () => {
    m.orgIdFor.mockRejectedValue(new Error('pool exhausted'));
    await request(makeApp(researcher)).get(`/api/sessions/${SESSION_ID}/ending`).expect(403);
    expect(m.getSessionEndingView).not.toHaveBeenCalled();
  });
});

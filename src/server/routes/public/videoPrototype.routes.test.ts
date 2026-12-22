// The video prototype's two server surfaces (stage only, not part of the
// study): the hint on GET /api/config/participant-experience, and the grant
// route. With any lock closed the first answers exactly what it always did
// and the second does not exist.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const m = vi.hoisted(() => ({
  getParticipantExperienceFlags: vi.fn(),
  participantSwitchEnabled: vi.fn(),
  insertClientEvent: vi.fn(),
  getAiModel: vi.fn(),
  switches: {} as Record<string, boolean>,
}));
vi.mock('../../db/index.js', () => ({ getAiModel: m.getAiModel, getSessionAccessInfo: vi.fn() }));
vi.mock('../../db/clientEvents.queries.js', () => ({ insertClientEvent: m.insertClientEvent }));
vi.mock('../../middleware/org.js', () => ({ orgIdFor: vi.fn() }));
vi.mock('../../services/participantExperience.service.js', () => ({
  getParticipantExperienceFlags: m.getParticipantExperienceFlags,
  openingContractEnabled: vi.fn(async () => false),
  participantSwitchEnabled: m.participantSwitchEnabled,
}));
vi.mock('../../services/openingContract.service.js', () => ({
  acknowledgeOpeningContract: vi.fn(),
  getOpeningContractStatus: vi.fn(),
}));
vi.mock('../../services/sessionEnding.service.js', () => ({ getSessionEndingView: vi.fn(), recordEndScreen: vi.fn() }));
vi.mock('../../services/crisisResources.js', () => ({ hasEmittedRiskResources: () => false }));
vi.mock('../../services/sidebandManager.service.js', () => ({
  sidebandManager: { appendThinking: vi.fn(async () => undefined), isConnected: () => true },
}));

import participantExperienceRoutes from './participantExperience.routes.js';
import videoPrototypeRoutes from './videoPrototype.routes.js';
import { _resetVideoPrototypeForTests, registerVideoCall } from '../../services/videoPrototype.service.js';
import { VIDEO_INPUT_PROTOTYPE_CONFIG_KEY } from '../../../shared/videoPrototype.js';

const FLAGS = { openingContract: false, perceptionIndicator: true, honestEndings: false };
const SID = 'live_abc';
const SANDBOX = { userId: 7, userRole: 'participant', isSandbox: true, ownedSessions: [SID] };
const PARTICIPANT = { userId: 9, userRole: 'participant', isSandbox: false, ownedSessions: [SID] };

function makeApp(session: Record<string, unknown> | null) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (session) req.session = session as unknown as typeof req.session;
    next();
  });
  app.use(participantExperienceRoutes());
  app.use(videoPrototypeRoutes());
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  _resetVideoPrototypeForTests();
  m.switches = { [VIDEO_INPUT_PROTOTYPE_CONFIG_KEY]: true, perception_indicator: true };
  m.getParticipantExperienceFlags.mockResolvedValue({ ...FLAGS });
  m.participantSwitchEnabled.mockImplementation(async (key: string) => m.switches[key] === true);
  m.insertClientEvent.mockResolvedValue(undefined);
  m.getAiModel.mockResolvedValue('gpt-live-1.2');
  vi.stubEnv('DEMO_SITE', 'true');
});
afterEach(() => vi.unstubAllEnvs());

describe('GET /api/config/participant-experience and the video hint', () => {
  const get = (session: Record<string, unknown> | null) =>
    request(makeApp(session)).get('/api/config/participant-experience').expect(200);

  it('every lock open: the three switches and one more key', async () => {
    const res = await get(SANDBOX);
    expect(res.body).toEqual({ ...FLAGS, videoInputPrototype: true });
  });

  it.each([
    ['lock 1 closed: not stage', () => vi.stubEnv('DEMO_SITE', ''), SANDBOX],
    ['lock 2 closed: the switch is off', () => (m.switches[VIDEO_INPUT_PROTOTYPE_CONFIG_KEY] = false), SANDBOX],
    ['lock 3 closed: a study participant', () => undefined, PARTICIPANT],
    ['lock 3 closed: an anonymous browser', () => undefined, null],
    ['the perception indicator is off', () => (m.switches.perception_indicator = false), SANDBOX],
    ['a voice model without video', () => m.getAiModel.mockResolvedValue('gpt-live-1.1'), SANDBOX],
  ])('%s: the body is exactly the three switches, byte for byte', async (_name, close, session) => {
    close();
    const res = await get(session);
    expect(res.text).toBe(JSON.stringify(FLAGS));
  });

  it('not stage: the prototype is not even looked at', async () => {
    vi.stubEnv('DEMO_SITE', '');
    await get(SANDBOX);
    expect(m.participantSwitchEnabled).not.toHaveBeenCalled();
    expect(m.getAiModel).not.toHaveBeenCalled();
  });

  it('a failure while deciding leaves the three switches as they are', async () => {
    m.participantSwitchEnabled.mockRejectedValue(new Error('db down'));
    const res = await get(SANDBOX);
    expect(res.text).toBe(JSON.stringify(FLAGS));
  });
});

describe('POST /api/sessions/:id/video-grant', () => {
  const post = (session: Record<string, unknown> | null, body: unknown, id = SID) =>
    request(makeApp(session))
      .post(`/api/sessions/${id}/video-grant`)
      .send(body as object);

  it('outside stage the route does not exist, and nothing is recorded', async () => {
    vi.stubEnv('DEMO_SITE', '');
    registerVideoCall(SID);
    const res = await post(SANDBOX, { event: 'offered' });
    expect(res.status).toBe(404);
    expect(m.insertClientEvent).not.toHaveBeenCalled();
  });

  it('only the browser session that created the call', async () => {
    registerVideoCall(SID);
    expect((await post({ ...SANDBOX, ownedSessions: [] }, { event: 'offered' })).status).toBe(403);
    expect((await post(null, { event: 'offered' })).status).toBe(403);
    expect(m.insertClientEvent).not.toHaveBeenCalled();
  });

  it('only the five events', async () => {
    registerVideoCall(SID);
    expect((await post(SANDBOX, { event: 'frame', data: 'AAAA' })).status).toBe(400);
    expect((await post(SANDBOX, {})).status).toBe(400);
  });

  it('a call video was not negotiated for: not allowed', async () => {
    const res = await post(SANDBOX, { event: 'offered' });
    expect(res.body).toEqual({ allowed: false, recorded: false });
  });

  it('a study participant is refused at the offer even on a registered call', async () => {
    registerVideoCall(SID);
    const res = await post(PARTICIPANT, { event: 'offered' });
    expect(res.body).toEqual({ allowed: false, recorded: false });
    expect(m.insertClientEvent).not.toHaveBeenCalled();
  });

  it('a whole grant: each step allowed and recorded as a client_events row with no picture in it', async () => {
    registerVideoCall(SID);
    for (const body of [
      { event: 'offered' },
      { event: 'accepted' },
      { event: 'started', image: 'data:image/jpeg;base64,AAAA' },
      { event: 'stopped', reason: 'participant_stopped', description: 'sitting on a sofa' },
    ]) {
      expect((await post(SANDBOX, body)).body).toEqual({ allowed: true, recorded: true });
    }
    const rows = m.insertClientEvent.mock.calls.map((c) => c[0]);
    expect(rows).toEqual([
      { sessionId: SID, userId: 7, kind: 'video_grant_offered', detail: null, userAgent: null },
      { sessionId: SID, userId: 7, kind: 'video_grant_accepted', detail: null, userAgent: null },
      { sessionId: SID, userId: 7, kind: 'video_grant_started', detail: null, userAgent: null },
      {
        sessionId: SID,
        userId: 7,
        kind: 'video_grant_stopped',
        detail: { reason: 'participant_stopped' },
        userAgent: null,
      },
    ]);
    expect(JSON.stringify(rows)).not.toMatch(/AAAA|sofa/);
  });
});

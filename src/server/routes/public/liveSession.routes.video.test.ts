// POST /api/live/session and the video prototype (stage only, not part of the
// study). Two things are pinned here, against the REAL lock code
// (services/videoPrototype.service.ts) and the REAL session builder:
//
//   1. An audio-only offer (every offer the app makes outside the prototype)
//      produces the same request to OpenAI, byte for byte, and the same answer
//      to the browser, whatever the three locks say; and nothing about the
//      prototype is even read for it.
//   2. An offer that carries video reaches OpenAI only when every lock holds.
//      With any lock closed it is refused before OpenAI is called.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const dbMocks = vi.hoisted(() => ({
  getActiveSessionForUser: vi.fn(),
  upsertSessionConfig: vi.fn(),
  getAiModel: vi.fn(),
  getUserPreferences: vi.fn(),
  updateUserPreferences: vi.fn(),
  createActiveRealtimeSession: vi.fn(),
  recordConsent: vi.fn(),
  setSessionCheckin: vi.fn(),
  updateSessionStatus: vi.fn(),
  setLiveSessionId: vi.fn(),
  markSidebandUnmonitored: vi.fn(),
}));
const mocks = vi.hoisted(() => ({
  upstreamFetch: vi.fn(),
  switchRead: vi.fn(),
  switches: {} as Record<string, boolean>,
}));

vi.mock('../../db/index.js', () => dbMocks);
vi.mock('../../db/clientEvents.queries.js', () => ({ insertClientEvent: vi.fn() }));
vi.mock('../../config/secrets.js', () => ({ getOpenAIKey: async () => 'test-key' }));
vi.mock('../../utils/sessionHelpers.js', () => ({
  checkSessionLimits: async () => ({ allowed: true, limits: null }),
  getSystemPrompt: async () => 'prompt',
  getActiveModality: async () => null,
  getSystemConfig: async () => ({}),
  resolveProactiveOffering: async () => false,
  resolvePsychoeducationCue: async () => null,
  resolveLeadConversation: async () => false,
  getLanguageName: async () => 'English',
}));
vi.mock('../../utils/sessionOwnership.js', () => ({ recordSessionOwnership: vi.fn() }));
vi.mock('../../utils/promptContext.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/promptContext.js')>();
  return {
    ...actual,
    sanitizeCheckin: () => null,
    buildParticipantContextBlock: async () => '',
    buildToolGuidanceBlock: () => '',
    buildLeadConversationBlock: () => '',
  };
});
vi.mock('../../services/inputScreen.service.js', () => ({
  checkinBlockFramingEnabled: async () => false,
  checkinPromptScreenEnabled: async () => false,
  reportInputScreened: vi.fn(),
}));
// The switch reads behind lock 2 and the perception-indicator precondition.
vi.mock('../../services/participantExperience.service.js', () => ({
  participantSwitchEnabled: mocks.switchRead,
}));
const pass = (_req: unknown, _res: unknown, next: () => void) => next();
vi.mock('../../middleware/consent.js', () => ({ requireConsent: pass }));
vi.mock('../../middleware/quietHours.js', () => ({ requireOutsideQuietHours: pass }));
vi.mock('../../middleware/studyStatus.js', () => ({ requireActiveStudyStatus: pass }));
vi.mock('../../utils/adminBroadcast.js', () => ({ broadcastAdminEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../utils/sessionAutoTerminate.js', () => ({ scheduleAutoTermination: vi.fn() }));
vi.mock('../../services/sidebandManager.service.js', () => ({
  sidebandManager: { connectAndWait: vi.fn().mockResolvedValue(undefined), tryInject: vi.fn(), disconnect: vi.fn() },
}));
vi.mock('../../services/toolRegistry.service.js', () => ({
  toolRegistry: { getEnabledToolDefinitions: async () => [] },
}));
vi.mock('../../services/crisisAlert.service.js', () => ({ reportOpenAIQuotaExhausted: vi.fn() }));
vi.mock('../../services/crisisPipeline.service.js', () => ({ runCheckinCrisisScreen: vi.fn() }));

const { default: liveSessionRoutes } = await import('./liveSession.routes.js');
const { _resetVideoPrototypeForTests, videoGrantPhase } = await import('../../services/videoPrototype.service.js');
const { VIDEO_INPUT_PROTOTYPE_CONFIG_KEY, VIDEO_NOT_PERMITTED_ERROR } = await import(
  '../../../shared/videoPrototype.js'
);

const AUDIO_OFFER = [
  'v=0',
  'o=- 1 2 IN IP4 127.0.0.1',
  's=-',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'a=sendrecv',
  '',
].join('\r\n');
const VIDEO_OFFER =
  AUDIO_OFFER + ['m=video 9 UDP/TLS/RTP/SAVPF 102', 'a=rtpmap:102 H264/90000', 'a=sendonly', ''].join('\r\n');
const AUDIO_ANSWER = AUDIO_OFFER;
const VIDEO_ANSWER =
  AUDIO_OFFER + ['m=video 9 UDP/TLS/RTP/SAVPF 102', 'a=rtpmap:102 H264/90000', 'a=recvonly', ''].join('\r\n');

const SANDBOX = { userId: 7, userRole: 'participant', isSandbox: true, username: 'tester' };
const DEMO = { userId: 8, userRole: 'demo', username: 'demo_x' };
const PARTICIPANT = { userId: 9, userRole: 'participant', isSandbox: false, username: 'p9' };

interface Locks {
  stage: boolean;
  switchOn: boolean;
  account: Record<string, unknown>;
}
const ALL_OPEN: Locks = { stage: true, switchOn: true, account: SANDBOX };

function makeApp(session: Record<string, unknown>) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: Record<string, unknown> }).session = { consentVersion: 'v1', ...session };
    next();
  });
  app.use(liveSessionRoutes());
  return app;
}

let answer = AUDIO_ANSWER;

async function mint(locks: Locks, sdp: string, extra: Record<string, unknown> = {}) {
  _resetVideoPrototypeForTests();
  mocks.upstreamFetch
    .mockReset()
    .mockImplementation(
      async () =>
        new Response(JSON.stringify({ session: { id: 'live_video_1' }, transport: { sdp: answer } }), { status: 200 }),
    );
  mocks.switchRead.mockClear();
  mocks.switches = { [VIDEO_INPUT_PROTOTYPE_CONFIG_KEY]: locks.switchOn, perception_indicator: true };
  if (locks.stage) vi.stubEnv('DEMO_SITE', 'true');
  else vi.stubEnv('DEMO_SITE', '');
  const res = await request(makeApp(locks.account))
    .post('/api/live/session')
    .send({ sdp, ...extra });
  const call = mocks.upstreamFetch.mock.calls[0] as [string, RequestInit] | undefined;
  return {
    res,
    /** The exact request body sent to OpenAI, or null when OpenAI was not called. */
    sent: call ? String(call[1].body) : null,
    headers: call ? (call[1].headers as Record<string, string>) : null,
    switchReads: mocks.switchRead.mock.calls.length,
  };
}

beforeEach(() => {
  for (const m of Object.values(dbMocks)) m.mockReset().mockResolvedValue(undefined);
  dbMocks.getAiModel.mockResolvedValue('gpt-live-1.2');
  mocks.switchRead.mockReset().mockImplementation(async (key: string) => mocks.switches[key] === true);
  answer = AUDIO_ANSWER;
  vi.stubGlobal('fetch', mocks.upstreamFetch);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const LOCK_STATES: Array<{ name: string; locks: Locks }> = [
  {
    name: 'every lock closed (prod, a study participant)',
    locks: { stage: false, switchOn: false, account: PARTICIPANT },
  },
  { name: 'lock 1 closed: not stage', locks: { ...ALL_OPEN, stage: false } },
  { name: 'lock 2 closed: the switch is off', locks: { ...ALL_OPEN, switchOn: false } },
  { name: 'lock 3 closed: a study participant', locks: { ...ALL_OPEN, account: PARTICIPANT } },
  { name: 'every lock open', locks: ALL_OPEN },
];

describe('an audio-only offer: the mint is identical whatever the locks say', () => {
  it.each([
    ['a sandbox account', SANDBOX],
    ['a demo account', DEMO],
    ['a study participant', PARTICIPANT],
  ])('%s: the request to OpenAI is byte-identical across stage on/off and switch on/off', async (_n, account) => {
    const bodies: string[] = [];
    const headerSets: string[] = [];
    const answers: string[] = [];
    for (const stage of [false, true]) {
      for (const switchOn of [false, true]) {
        const r = await mint({ stage, switchOn, account }, AUDIO_OFFER);
        expect(r.res.status).toBe(201);
        expect(r.sent).not.toBeNull();
        bodies.push(r.sent!);
        headerSets.push(JSON.stringify(r.headers));
        answers.push(JSON.stringify(r.res.body));
        // Nothing about the prototype is read for an offer without video.
        expect(r.switchReads).toBe(0);
        expect(videoGrantPhase('live_video_1')).toBeNull();
      }
    }
    expect(new Set(bodies).size).toBe(1);
    expect(new Set(headerSets).size).toBe(1);
    expect(new Set(answers).size).toBe(1);
    // The offer travels verbatim and the browser is told nothing about video.
    expect(JSON.parse(bodies[0]).transport).toEqual({ type: 'webrtc', sdp: AUDIO_OFFER });
    expect(JSON.parse(answers[0])).not.toHaveProperty('video_input');
  });

  it('the session sent for an audio-only offer is what it was: store follows the account, as before', async () => {
    const sandbox = JSON.parse((await mint(ALL_OPEN, AUDIO_OFFER)).sent!);
    const participant = JSON.parse((await mint({ ...ALL_OPEN, account: PARTICIPANT }, AUDIO_OFFER)).sent!);
    expect(sandbox.session.store).toBe(true);
    expect(participant.session.store).toBe(false);
    expect(Object.keys(sandbox)).toEqual(['session', 'transport']);
    expect(JSON.stringify(sandbox.session)).not.toMatch(/video|camera/i);
  });
});

describe('an offer that carries video', () => {
  it.each(LOCK_STATES.filter((s) => s.locks !== ALL_OPEN))(
    '$name: refused before OpenAI is called',
    async ({ locks }) => {
      const r = await mint(locks, VIDEO_OFFER);
      expect(r.res.status).toBe(409);
      expect(r.res.body).toEqual({ error: VIDEO_NOT_PERMITTED_ERROR });
      expect(r.sent).toBeNull();
      expect(dbMocks.createActiveRealtimeSession).not.toHaveBeenCalled();
    },
  );

  it('not stage: refused without reading the switch at all', async () => {
    const r = await mint({ ...ALL_OPEN, stage: false }, VIDEO_OFFER);
    expect(r.res.status).toBe(409);
    expect(r.switchReads).toBe(0);
  });

  it('a voice model not documented to take video: refused', async () => {
    dbMocks.getAiModel.mockResolvedValue('gpt-live-1.1');
    const r = await mint(ALL_OPEN, VIDEO_OFFER);
    expect(r.res.status).toBe(409);
    expect(r.sent).toBeNull();
  });

  it('a crisis recovery start never carries video, even with every lock open', async () => {
    const r = await mint(ALL_OPEN, VIDEO_OFFER, { recovery: true });
    expect(r.res.status).toBe(409);
    expect(r.sent).toBeNull();
  });

  it('every lock open: the offer goes to OpenAI as it is, the session is the audio one, and the vendor stores nothing', async () => {
    answer = VIDEO_ANSWER;
    const withVideo = await mint(ALL_OPEN, VIDEO_OFFER);
    expect(withVideo.res.status).toBe(201);
    const sent = JSON.parse(withVideo.sent!);
    expect(sent.transport).toEqual({ type: 'webrtc', sdp: VIDEO_OFFER });

    answer = AUDIO_ANSWER;
    const audio = JSON.parse((await mint(ALL_OPEN, AUDIO_OFFER)).sent!);
    // The only difference in the session: `store` is forced off. No video
    // field exists in the session config; the request for video is the SDP.
    expect(audio.session.store).toBe(true);
    expect(sent.session.store).toBe(false);
    expect({ ...sent.session, store: true }).toEqual(audio.session);
  });

  it('the browser is told video was negotiated only when the vendor answer accepts it', async () => {
    answer = VIDEO_ANSWER;
    const accepted = await mint(ALL_OPEN, VIDEO_OFFER);
    expect(accepted.res.body.video_input).toBe(true);
    expect(videoGrantPhase('live_video_1')).toBe('none'); // registered: a grant can be offered

    answer = AUDIO_ANSWER; // the vendor answered without a video section
    const ignored = await mint(ALL_OPEN, VIDEO_OFFER);
    expect(ignored.res.status).toBe(201);
    expect(ignored.res.body).not.toHaveProperty('video_input');
    expect(videoGrantPhase('live_video_1')).toBeNull(); // audio only: no grant possible
  });

  it('a mint the vendor rejects with video in the offer creates nothing (the page starts again without it)', async () => {
    _resetVideoPrototypeForTests();
    mocks.switches = { [VIDEO_INPUT_PROTOTYPE_CONFIG_KEY]: true, perception_indicator: true };
    vi.stubEnv('DEMO_SITE', 'true');
    mocks.upstreamFetch
      .mockReset()
      .mockResolvedValue(new Response(JSON.stringify({ error: { code: 'invalid_request_error' } }), { status: 400 }));
    const res = await request(makeApp(SANDBOX)).post('/api/live/session').send({ sdp: VIDEO_OFFER });
    expect(res.status).toBe(500);
    expect(dbMocks.createActiveRealtimeSession).not.toHaveBeenCalled();
    expect(videoGrantPhase('live_video_1')).toBeNull();
  });
});

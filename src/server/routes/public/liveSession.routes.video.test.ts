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
  recordSessionOwnership: vi.fn(),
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
vi.mock('../../utils/sessionOwnership.js', () => ({ recordSessionOwnership: mocks.recordSessionOwnership }));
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
const { VIDEO_INPUT_PROTOTYPE_CONFIG_KEY, VIDEO_NOT_PERMITTED_ERROR, VIDEO_START_NO_VENDOR_SESSION_KEY } = await import(
  '../../../shared/videoPrototype.js'
);
const { readFileSync } = await import('node:fs');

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
  mocks.recordSessionOwnership.mockReset();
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

  // A FIXED reference, not only "the same across lock states": the whole
  // request to OpenAI for an audio-only offer, as it is with the prototype's
  // code in the route, stored in __snapshots__. A change to the route that
  // altered every lock state alike would pass the test above and fail here.
  // The two instruction texts are replaced by a marker before the comparison:
  // their wording belongs to other work and changes for its own reasons (the
  // test above already holds them byte-identical across lock states). Every
  // other field, the transport and the offer are compared as sent, so a change
  // to the session's shape is a deliberate snapshot update.
  it.each([
    ['a study participant on prod (every lock closed)', { stage: false, switchOn: false, account: PARTICIPANT }],
    ['a sandbox account on stage with the switch on (every lock open)', ALL_OPEN],
  ])('%s: the request to OpenAI matches the stored snapshot', async (_n, locks) => {
    const r = await mint(locks, AUDIO_OFFER);
    expect(r.res.status).toBe(201);
    const body = JSON.parse(r.sent!);
    expect(typeof body.session.instructions).toBe('string');
    expect(typeof body.session.delegation.responses.instructions).toBe('string');
    body.session.instructions = '<voice instructions>';
    body.session.delegation.responses.instructions = '<backend instructions>';
    expect({
      url: mocks.upstreamFetch.mock.calls[0][0],
      headers: { ...r.headers, 'OpenAI-Safety-Identifier': '<per participant>' },
      body,
    }).toMatchSnapshot();
    expect(r.res.body).not.toHaveProperty('video_input');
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

  // The offer test is tolerant (shared/videoPrototype.test.ts): a video line
  // in any disguise is treated as video, so with a lock closed it is refused
  // and never forwarded as if it were an audio offer.
  it.each([
    ['upper-case M', 'M=video 9 UDP/TLS/RTP/SAVPF 102'],
    ['upper-case media', 'm=VIDEO 9 UDP/TLS/RTP/SAVPF 102'],
    ['leading whitespace', '  m=video 9 UDP/TLS/RTP/SAVPF 102'],
    ['a byte order mark before the line', '\uFEFFm=video 9 UDP/TLS/RTP/SAVPF 102'],
    ['a zero-width character inside it', 'm=\u200Bvideo 9 UDP/TLS/RTP/SAVPF 102'],
    ['spaces around the equals sign', 'm = video 9 UDP/TLS/RTP/SAVPF 102'],
  ])('a disguised video line (%s) with a lock closed: refused before OpenAI is called', async (_name, line) => {
    const offer = AUDIO_OFFER + [line, 'a=rtpmap:102 H264/90000', 'a=sendonly', ''].join('\r\n');
    for (const { locks } of LOCK_STATES.filter((s) => s.locks !== ALL_OPEN)) {
      const r = await mint(locks, offer);
      expect(r.res.status).toBe(409);
      expect(r.res.body).toEqual({ error: VIDEO_NOT_PERMITTED_ERROR });
      expect(r.sent).toBeNull();
    }
    // The same for the whole offer behind a byte order mark.
    const bom = await mint({ ...ALL_OPEN, stage: false }, '\uFEFF' + VIDEO_OFFER);
    expect(bom.res.status).toBe(409);
    expect(bom.sent).toBeNull();
  });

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

  describe('a failed start says whether a vendor session can exist (the page retries only when it cannot)', () => {
    const failing = async (sdp: string, upstream: () => Promise<Response>) => {
      _resetVideoPrototypeForTests();
      mocks.switches = { [VIDEO_INPUT_PROTOTYPE_CONFIG_KEY]: true, perception_indicator: true };
      vi.stubEnv('DEMO_SITE', 'true');
      mocks.upstreamFetch.mockReset().mockImplementation(upstream);
      return request(makeApp(SANDBOX)).post('/api/live/session').send({ sdp });
    };
    const vendor400 = async () =>
      new Response(JSON.stringify({ error: { code: 'invalid_request_error' } }), { status: 400 });

    it('the vendor refuses the video offer outright (4xx): nothing is created, and the failure is marked "no vendor session"', async () => {
      const res = await failing(VIDEO_OFFER, vendor400);
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: 'Failed to create Live session', [VIDEO_START_NO_VENDOR_SESSION_KEY]: true });
      expect(dbMocks.createActiveRealtimeSession).not.toHaveBeenCalled();
      expect(videoGrantPhase('live_video_1')).toBeNull();
    });

    it('the same vendor refusal of an audio-only offer is the failure it always was: no mark', async () => {
      const res = await failing(AUDIO_OFFER, vendor400);
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: 'Failed to create Live session' });
    });

    it('the vendor ACCEPTED the video call and our side failed afterwards: no mark, so the page does not start a second call', async () => {
      // The first thing the route does with the new call throws.
      mocks.recordSessionOwnership.mockImplementation(() => {
        throw new Error('session store down');
      });
      const res = await failing(
        VIDEO_OFFER,
        async () =>
          new Response(JSON.stringify({ session: { id: 'live_video_1' }, transport: { sdp: VIDEO_ANSWER } }), {
            status: 200,
          }),
      );
      expect(mocks.upstreamFetch).toHaveBeenCalled();
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: 'Failed to create Live session' });
    });

    it.each([
      ['a vendor 5xx', async () => new Response('upstream error', { status: 500 })],
      ['a vendor answer with no session id', async () => new Response(JSON.stringify({}), { status: 200 })],
      [
        'a request to the vendor that did not complete',
        async () => {
          throw new TypeError('fetch failed');
        },
      ],
    ])('%s with video in the offer: no mark (a vendor session cannot be ruled out)', async (_name, upstream) => {
      const res = await failing(VIDEO_OFFER, upstream as () => Promise<Response>);
      expect(res.status).toBeGreaterThanOrEqual(500);
      expect(res.body).not.toHaveProperty(VIDEO_START_NO_VENDOR_SESSION_KEY);
    });
  });
});

describe('lock 1 by construction: the prod compose file pins DEMO_SITE off', () => {
  const compose = (name: string) => readFileSync(new URL(`../../../../${name}`, import.meta.url), 'utf8');
  const appEnvironment = (text: string) =>
    /\n {2}app:\n[\s\S]*?\n {4}environment:\n([\s\S]*?)\n {4}\w/.exec(text)?.[1] ?? '';

  it("docker-compose.prod.yml sets DEMO_SITE: 'false' in the app's environment block, which wins over the .env file", () => {
    const text = compose('docker-compose.prod.yml');
    expect(text).toMatch(/\n {4}env_file: \.env\n/);
    expect(appEnvironment(text)).toMatch(/^ {6}DEMO_SITE: 'false'$/m);
    expect(text.match(/DEMO_SITE:/g)).toHaveLength(1);
  });

  it("stage (docker-compose.yml) pins it 'true'", () => {
    expect(compose('docker-compose.yml')).toMatch(/^ {6}DEMO_SITE: 'true'$/m);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VIDEO_NOT_PERMITTED_ERROR, VIDEO_START_NO_VENDOR_SESSION_KEY } from '../../../shared/videoPrototype';
import { createCallOffer, requestLiveSession, type LiveStartRequest } from './liveStart';

const fetchMock = vi.fn();
const reply = (status: number, body: unknown) =>
  fetchMock.mockResolvedValueOnce(new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));

const REQUEST: LiveStartRequest = {
  sdp: 'offer',
  voice: 'cedar',
  language: 'en',
  checkin: null,
  recovery: false,
  resumeFromChat: null,
};
const ask = (videoOffered = false, request: Partial<LiveStartRequest> = {}) =>
  requestLiveSession({ ...REQUEST, ...request }, { videoOffered });

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('requestLiveSession', () => {
  it('sends the recovery flag and the chat it resumes only when they apply', async () => {
    const plain = { sdp: 'offer', voice: 'cedar', language: 'en', checkin: null };
    for (const [request, body] of [
      [{}, plain],
      [{ recovery: true }, { ...plain, recovery: true }],
      [{ resumeFromChat: 'c1' }, { ...plain, resume_from: 'c1' }],
    ] as const) {
      reply(200, { session_id: 's', sdp: 'answer' });
      await ask(false, request);
      expect(JSON.parse(fetchMock.mock.lastCall![1].body)).toEqual(body);
    }
  });

  it('returns the created session, with everything the server did not say switched off', async () => {
    reply(200, { session_id: 's', sdp: 'answer' });
    expect(await ask()).toEqual({
      kind: 'created',
      sessionId: 's',
      sdp: 'answer',
      channelLocked: false,
      leadConversation: false,
      videoInput: false,
      voice: undefined,
      language: undefined,
      sessionLimits: null,
    });
    reply(200, {
      session_id: 's',
      sdp: 'answer',
      data_channel_locked: true,
      lead_conversation: true,
      video_input: true,
      session_limits: { max_duration_minutes: 20 },
    });
    expect(await ask()).toMatchObject({
      channelLocked: true,
      leadConversation: true,
      videoInput: true,
      sessionLimits: { max_duration_minutes: 20 },
    });
    reply(200, { session_id: 's', sdp: 'answer', data_channel_locked: 'yes', video_input: 1 });
    expect(await ask()).toMatchObject({ channelLocked: false, videoInput: false });
  });

  describe('video in the offer', () => {
    const NO_SESSION: Array<[number, Record<string, unknown>]> = [
      [409, { error: VIDEO_NOT_PERMITTED_ERROR }],
      [502, { [VIDEO_START_NO_VENDOR_SESSION_KEY]: true }],
      // Also a refusal in its own right: the retry is decided first.
      [503, { error: 'provider_unavailable', [VIDEO_START_NO_VENDOR_SESSION_KEY]: true }],
    ];

    it.each(NO_SESSION)('%i %j: start again without it', async (status, body) => {
      reply(status, body);
      expect(await ask(true)).toEqual({ kind: 'retry_without_video' });
    });

    it.each(NO_SESSION)('%i %j is never retried when the offer had no video', async (status, body) => {
      reply(status, body);
      expect((await ask(false)).kind).toMatch(/^(refused|failed)$/);
    });

    it.each([
      [500, {}, 'failed'],
      [500, 'not json', 'failed'],
      [504, { [VIDEO_START_NO_VENDOR_SESSION_KEY]: 'true' }, 'failed'],
      [429, {}, 'refused'],
      [403, { error: 'quiet_hours' }, 'refused'],
    ])('%i %j could have left a vendor session, or is a gate: not retried', async (status, body, kind) => {
      reply(status, body);
      expect((await ask(true)).kind).toBe(kind);
    });
  });

  it('a refusal carries what the server said', async () => {
    reply(403, { error: 'quiet_hours', quietHours: { startHour: 22, endHour: 6 } });
    expect(await ask()).toEqual({
      kind: 'refused',
      refusal: 'quiet_hours',
      body: { error: 'quiet_hours', quietHours: { startHour: 22, endHour: 6 } },
    });
    // The crisis line is in the server's own words (App.tsx shows body.message).
    const body = { error: 'database_unavailable', message: 'call 988' };
    reply(503, body);
    expect(await ask()).toEqual({ kind: 'refused', refusal: 'provider_unavailable', body });
  });

  it('an unrecognised failure is a session-request failure', async () => {
    reply(503, { error: 'monitoring_unavailable' });
    const answer = await ask();
    expect(answer).toMatchObject({
      kind: 'failed',
      error: { name: 'SdpFetchError', message: 'Live session request failed with status 503' },
    });
  });

  it('a session that is already open is not a new one', async () => {
    reply(200, { session: { exists: true, id: 'x' }, message: 'open', session_id: 's', sdp: 'answer' });
    expect(await ask()).toEqual({ kind: 'already_active', message: 'open' });
  });

  it.each([[{ session_id: 's' }], [{ sdp: 'answer' }], [{}]])('a success of %j throws', async (body) => {
    reply(200, body);
    await expect(ask()).rejects.toMatchObject({ name: 'SdpFetchError' });
  });
});

describe('createCallOffer', () => {
  /** A connection whose candidates arrive when the test says. */
  class FakeConnection extends EventTarget {
    iceGatheringState = 'new';
    localDescription: { sdp: string } | null = null;
    createOffer = async () => ({ type: 'offer', sdp: 'early' });
    setLocalDescription = async (offer: { sdp: string }) => {
      this.localDescription = offer;
      this.iceGatheringState = 'gathering';
    };
    gathered(sdp: string) {
      this.localDescription = { sdp };
      this.iceGatheringState = 'complete';
      this.dispatchEvent(new Event('icegatheringstatechange'));
    }
  }
  const offerOf = (pc: FakeConnection) => createCallOffer(pc as unknown as RTCPeerConnection);

  it('waits for every candidate', async () => {
    vi.useFakeTimers();
    const pc = new FakeConnection();
    let sdp: string | null = null;
    void offerOf(pc).then((s) => (sdp = s));
    await vi.advanceTimersByTimeAsync(9_000);
    expect(sdp).toBeNull();
    pc.gathered('with candidates');
    await vi.advanceTimersByTimeAsync(0);
    expect(sdp).toBe('with candidates');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('sends what it has when gathering never completes', async () => {
    vi.useFakeTimers();
    const pc = new FakeConnection();
    const offer = offerOf(pc);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await offer).toBe('early');
  });

  it('has nothing to send without a description', async () => {
    const pc = new FakeConnection();
    pc.setLocalDescription = async () => {
      pc.iceGatheringState = 'complete';
    };
    await expect(offerOf(pc)).rejects.toMatchObject({ name: 'SdpFetchError', message: 'Missing local SDP offer' });
  });
});

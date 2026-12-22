// The call start and the video prototype (stage only, not part of the study),
// end to end on the page's side: the server's answer to
// GET /api/config/participant-experience -> the hint the page keeps -> the one
// step of the start that can add a video line to the offer (negotiateVideo,
// which App.tsx's startRealtimeSession calls with the connection it just
// built). With the hint false, malformed or absent the start adds no
// transceiver and asks the browser for no camera: the offer is the audio-only
// one it always was. App.tsx itself cannot be mounted in this suite (no DOM);
// participantExperience.wiring.test.ts pins that it calls negotiateVideo with
// exactly these inputs and adds no transceiver anywhere else.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { fetchParticipantExperience } from './participantExperience';
import { negotiateVideo } from './videoGrant';

const getUserMedia = vi.fn();
const getDisplayMedia = vi.fn();

function fakeConnection() {
  const added: unknown[][] = [];
  return {
    added,
    addTransceiver: vi.fn((...args: unknown[]) => {
      added.push(args);
      return { currentDirection: null, sender: { replaceTrack: async () => {} } };
    }),
  };
}

/** What the page does between loading and building its call offer. */
async function startPath(
  serverAnswer: () => Promise<Response>,
  start: { perceptionIndicator?: boolean; recovery?: boolean; resumeFromChat?: boolean; withoutVideo?: boolean } = {},
) {
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia, getDisplayMedia } });
  const { flags, videoPrototype } = await fetchParticipantExperience(serverAnswer);
  const pc = fakeConnection();
  const transceiver = negotiateVideo(pc, {
    serverSaidOpen: videoPrototype,
    perceptionIndicator: start.perceptionIndicator ?? flags.perceptionIndicator,
    recovery: start.recovery ?? false,
    resumeFromChat: start.resumeFromChat ?? false,
    withoutVideo: start.withoutVideo ?? false,
  });
  return { pc, transceiver, videoPrototype };
}

const json =
  (body: unknown, status = 200) =>
  async () =>
    new Response(JSON.stringify(body), { status });
const ALL_ON = { openingContract: true, perceptionIndicator: true, honestEndings: true };

afterEach(() => {
  vi.unstubAllGlobals();
  getUserMedia.mockReset();
  getDisplayMedia.mockReset();
});

describe('the call start with the hint false, malformed or absent', () => {
  const answers: Array<[string, () => Promise<Response>]> = [
    ['absent (every deployment outside the prototype)', json(ALL_ON)],
    ['false', json({ ...ALL_ON, videoInputPrototype: false })],
    ['the string "true"', json({ ...ALL_ON, videoInputPrototype: 'true' })],
    ['the number 1', json({ ...ALL_ON, videoInputPrototype: 1 })],
    ['null', json({ ...ALL_ON, videoInputPrototype: null })],
    ['an object', json({ ...ALL_ON, videoInputPrototype: { enabled: true } })],
    ['an array', json({ ...ALL_ON, videoInputPrototype: [true] })],
    ['under another spelling', json({ ...ALL_ON, video_input_prototype: true, VideoInputPrototype: true })],
    ['nested', json({ ...ALL_ON, config: { videoInputPrototype: true } })],
    ['a body that is an array', json([{ videoInputPrototype: true }])],
    ['a body that is a string', json('videoInputPrototype')],
    ['a body that is null', json(null)],
    ['true on an error status', json({ ...ALL_ON, videoInputPrototype: true }, 500)],
    ['true on a 404', json({ ...ALL_ON, videoInputPrototype: true }, 404)],
    ['a body that is not JSON', async () => new Response('<html>videoInputPrototype: true</html>', { status: 200 })],
    [
      'a request that fails',
      async () => {
        throw new TypeError('fetch failed');
      },
    ],
  ];

  it.each(answers)('%s: no video transceiver, no camera request', async (_name, answer) => {
    const { pc, transceiver, videoPrototype } = await startPath(answer);
    expect(videoPrototype).toBe(false);
    expect(transceiver).toBeNull();
    expect(pc.addTransceiver).not.toHaveBeenCalled();
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(getDisplayMedia).not.toHaveBeenCalled();
  });
});

describe('the call start with the hint true', () => {
  const open = json({ ...ALL_ON, videoInputPrototype: true });

  it('adds one send-only video line with no track, and still asks the browser for no camera', async () => {
    const { pc, transceiver } = await startPath(open);
    expect(pc.added).toEqual([['video', { direction: 'sendonly' }]]);
    expect(transceiver).not.toBeNull();
    // The camera is opened only by a grant, after the participant says yes.
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it.each([
    ['the perception indicator is off', { perceptionIndicator: false }],
    ['a crisis recovery start', { recovery: true }],
    ['a return from a hand-off chat', { resumeFromChat: true }],
    ['the retry after a refused start with video', { withoutVideo: true }],
  ])('%s: no video transceiver even so', async (_name, start) => {
    const { pc, transceiver } = await startPath(open, start);
    expect(transceiver).toBeNull();
    expect(pc.addTransceiver).not.toHaveBeenCalled();
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it('the server said open but its own flags say the indicator is off: no video', async () => {
    const { pc } = await startPath(json({ videoInputPrototype: true, perceptionIndicator: false }));
    expect(pc.addTransceiver).not.toHaveBeenCalled();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLiveCall, LIVE_CLOSE_TIMEOUT_MS, LIVE_START_TIMEOUT_MS } from './liveCall';

class FakeTrack {
  enabled = true;
  readyState = 'live';
  stop() {
    this.readyState = 'ended';
  }
}

class FakeChannel extends EventTarget {
  readyState = 'connecting';
  sent: unknown[] = [];
  constructor(readonly label: string) {
    super();
  }
  send(data: string) {
    if (this.readyState !== 'open') throw new Error('not open');
    this.sent.push(JSON.parse(data));
  }
  close() {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.dispatchEvent(new Event('close'));
  }
}

class FakeConnection extends EventTarget {
  static all: FakeConnection[] = [];
  connectionState = 'new';
  onconnectionstatechange: (() => void) | null = null;
  ontrack: ((e: unknown) => void) | null = null;
  senders: Array<{ track: FakeTrack | null }> = [{ track: null }]; // a video line with nothing on it
  channel: FakeChannel | null = null;
  constructor() {
    super();
    FakeConnection.all.push(this);
  }
  addTrack(track: FakeTrack) {
    if (this.connectionState === 'closed') throw new Error('closed');
    this.senders.push({ track });
  }
  getSenders() {
    return this.senders;
  }
  createDataChannel(label: string) {
    return (this.channel = new FakeChannel(label));
  }
  async setRemoteDescription() {}
  close() {
    this.connectionState = 'closed';
  }
}

let mic: FakeTrack;
let getUserMedia: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  FakeConnection.all = [];
  mic = new FakeTrack();
  getUserMedia = vi.fn(async () => ({ getTracks: () => [mic] }));
  vi.stubGlobal('RTCPeerConnection', FakeConnection);
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A call with its events channel open. */
function open() {
  const call = createLiveCall();
  const pc = FakeConnection.all.at(-1)!;
  const on = { message: vi.fn(), error: vi.fn(), closed: vi.fn() };
  call.openChannel(on);
  const channel = pc.channel!;
  channel.readyState = 'open';
  return { call, pc, channel, on };
}

/** Whether a promise has settled, without waiting for it. */
async function settled(promise: Promise<unknown>): Promise<boolean> {
  let done = false;
  void promise.then(() => (done = true));
  await vi.advanceTimersByTimeAsync(0);
  return done;
}

describe('the microphone', () => {
  it('is asked for with noise suppression and no video, and goes on the call', async () => {
    const { call, pc } = open();
    await call.openMicrophone();
    expect(getUserMedia).toHaveBeenCalledExactlyOnceWith({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    expect(pc.senders.at(-1)!.track).toBe(mic);
  });

  it('can be silenced with the call left up', async () => {
    const { call, pc } = open();
    await call.openMicrophone();
    call.silenceMicrophone();
    expect(mic).toMatchObject({ enabled: false, readyState: 'live' });
    expect(pc.connectionState).toBe('new');
  });

  it('is switched off when the call ended while the browser was asking', async () => {
    const { call } = open();
    const asking = call.openMicrophone();
    call.release();
    await expect(asking).rejects.toThrow('closed');
    expect(mic.readyState).toBe('ended');
  });

  it('passes on a refusal', async () => {
    getUserMedia.mockRejectedValue(new DOMException('no', 'NotAllowedError'));
    await expect(createLiveCall().openMicrophone()).rejects.toMatchObject({ name: 'NotAllowedError' });
  });
});

describe('the events channel', () => {
  it('delivers messages and errors, and sends events', () => {
    const { call, channel, on } = open();
    expect(channel.label).toBe('oai-events');
    channel.dispatchEvent(new MessageEvent('message', { data: '{"type":"x"}' }));
    expect(on.message).toHaveBeenCalledExactlyOnceWith('{"type":"x"}');
    channel.dispatchEvent(new Event('error'));
    expect(on.error).toHaveBeenCalledTimes(1);
    call.send({ type: 'y' });
    expect(channel.sent).toEqual([{ type: 'y' }]);
  });

  it('says whether the session had finished when it closed', () => {
    const early = open();
    early.channel.close();
    expect(early.on.closed).toHaveBeenCalledExactlyOnceWith(false);
    const after = open();
    after.call.finished();
    after.channel.close();
    expect(after.on.closed).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('has a state before it exists', () => {
    expect(createLiveCall().channelState()).toBe('null');
    expect(open().call.channelState()).toBe('open');
  });
});

describe('waiting for the start', () => {
  it('expires once, after the timeout', () => {
    const { call } = open();
    const expired = vi.fn();
    call.expectStart(expired);
    vi.advanceTimersByTime(LIVE_START_TIMEOUT_MS - 1);
    expect(expired).not.toHaveBeenCalled();
    vi.advanceTimersByTime(LIVE_START_TIMEOUT_MS * 2);
    expect(expired).toHaveBeenCalledTimes(1);
  });

  it.each(['stopExpectingStart', 'release'] as const)('%s ends it', (how) => {
    const { call } = open();
    const expired = vi.fn();
    call.expectStart(expired);
    call[how]();
    vi.advanceTimersByTime(LIVE_START_TIMEOUT_MS * 2);
    expect(expired).not.toHaveBeenCalled();
  });
});

describe('finishing', () => {
  it('asks, then waits with everything still open until the session has finished', async () => {
    const { call, pc, channel } = open();
    await call.openMicrophone();
    const unconfirmed = vi.fn();
    const finishing = call.finish(unconfirmed)!;
    expect(channel.sent).toEqual([{ type: 'session.close', event_id: expect.stringMatching(/^close_\d+$/) }]);
    await vi.advanceTimersByTimeAsync(LIVE_CLOSE_TIMEOUT_MS - 1);
    expect(await settled(finishing)).toBe(false);
    expect([pc.connectionState, channel.readyState, mic.readyState]).toEqual(['new', 'open', 'live']);

    expect(call.finished()).toBe(true); // it was asked for
    expect(await settled(finishing)).toBe(true);
    await vi.advanceTimersByTimeAsync(LIVE_CLOSE_TIMEOUT_MS);
    expect(unconfirmed).not.toHaveBeenCalled();
  });

  it('gives up after the timeout and says so', async () => {
    const { call } = open();
    const unconfirmed = vi.fn();
    const finishing = call.finish(unconfirmed)!;
    await vi.advanceTimersByTimeAsync(LIVE_CLOSE_TIMEOUT_MS);
    expect(unconfirmed).toHaveBeenCalledTimes(1);
    expect(await settled(finishing)).toBe(true);
    expect(call.finished()).toBe(false); // nobody is waiting any more
  });

  it('has nothing to wait for once the vendor has ended the session, or without an open channel', () => {
    const cut = open();
    expect(cut.call.finished()).toBe(false); // nobody asked
    expect(cut.call.finish(vi.fn())).toBeNull();
    expect(cut.channel.sent).toEqual([]);
    const dropped = open();
    dropped.channel.close();
    expect(dropped.call.finish(vi.fn())).toBeNull();
    expect(createLiveCall().finish(vi.fn())).toBeNull();
  });

  it('does not wait when the request cannot be sent', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { call, channel } = open();
    channel.send = () => {
      throw new Error('gone');
    };
    expect(await settled(call.finish(vi.fn())!)).toBe(true);
  });
});

describe('release', () => {
  it('lets go of the microphone, the channel and the connection, twice without harm', async () => {
    const { call, pc, channel } = open();
    await call.openMicrophone();
    call.release();
    call.release();
    expect([pc.connectionState, channel.readyState, mic.readyState]).toEqual(['closed', 'closed', 'ended']);
  });

  it('stops watching the connection', () => {
    const { call, pc } = open();
    const lost = vi.fn();
    call.watch({ intercept: () => false, lost });
    pc.connectionState = 'failed';
    pc.onconnectionstatechange!();
    expect(lost).toHaveBeenCalledExactlyOnceWith({ kind: 'failed' });
    call.release();
    expect(pc.onconnectionstatechange).toBeNull();
  });

  it('touches only its own call', async () => {
    const first = open();
    const second = open();
    await second.call.openMicrophone();
    first.call.release();
    expect([second.pc.connectionState, second.channel.readyState, mic.readyState]).toEqual(['new', 'open', 'live']);
  });
});

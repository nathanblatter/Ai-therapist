// The camera grant's lifecycle against fake tracks (video prototype: stage
// only, not part of the study). What must hold on every path: no camera is
// opened before the participant said yes in the app AND the server allowed
// it; every way out stops the real track (track.stop(), the device light) and
// takes it off the call; and the indicator reads the real track.
import { describe, it, expect, vi } from 'vitest';
import {
  RELEASES,
  createVideoGrantController,
  reportVideoGrantEvent,
  shouldNegotiateVideo,
  type GrantTrack,
  type VideoGrantSnapshot,
} from './videoGrant';
import { createPerceptionTracker, deriveCamera, type PerceptionSnapshot } from './perception';
import { VIDEO_GRANT_HIDDEN_MS, VIDEO_GRANT_REASONS, type VideoGrantReason } from '../../../shared/videoPrototype';

/** A stand-in for a camera MediaStreamTrack with the same observable surface. */
class FakeTrack implements GrantTrack {
  kind = 'video';
  enabled = true;
  muted = false;
  readyState = 'live';
  stops = 0;
  listeners = new Map<string, Set<() => void>>();
  stop() {
    this.stops += 1;
    this.readyState = 'ended'; // stop() does not fire 'ended', as in a browser
  }
  addEventListener(type: string, listener: () => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(listener);
  }
  removeEventListener(type: string, listener: () => void) {
    this.listeners.get(type)?.delete(listener);
  }
  /** The device went away: the browser ends the track and fires 'ended'. */
  endByDevice() {
    this.readyState = 'ended';
    for (const l of [...(this.listeners.get('ended') ?? [])]) l();
  }
}

class FakeSender {
  track: GrantTrack | null = null;
  calls: Array<GrantTrack | null> = [];
  fail = false;
  async replaceTrack(track: GrantTrack | null) {
    this.calls.push(track);
    if (this.fail && track) throw new Error('InvalidModificationError');
    this.track = track;
  }
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const SID = 'live_abc';
const tick = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

function harness(options: { server?: (event: string) => boolean; direction?: string | null } = {}) {
  const sender = new FakeSender();
  const transceiver = { currentDirection: options.direction === undefined ? 'sendonly' : options.direction, sender };
  const reports: Array<[string, string, string | null]> = [];
  const tracks: FakeTrack[] = [];
  const snapshots: VideoGrantSnapshot[] = [];
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  let camera: () => Promise<GrantTrack> = async () => {
    const t = new FakeTrack();
    tracks.push(t);
    return t;
  };
  const openCamera = vi.fn(() => camera());
  const controller = createVideoGrantController({
    openCamera,
    report: async (sessionId, event, reason) => {
      reports.push([sessionId, event, reason]);
      return options.server ? options.server(event) : true;
    },
    onChange: (s) => snapshots.push(s),
    setTimer: (fn, ms) => {
      const t = { fn, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimer: (h) => {
      (h as { cleared: boolean }).cleared = true;
    },
  });
  return {
    controller,
    sender,
    transceiver,
    reports,
    tracks,
    snapshots,
    timers,
    openCamera,
    setCamera: (fn: () => Promise<GrantTrack>) => (camera = fn),
    events: () => reports.map((r) => (r[2] ? `${r[1]}:${r[2]}` : r[1])),
    /** Attach, offer, say yes, and wait for the camera to be on. */
    async on() {
      controller.attach(SID, transceiver);
      await controller.offer();
      await controller.accept();
      await tick();
      expect(controller.snapshot().state).toBe('on');
      return tracks[tracks.length - 1];
    },
  };
}

describe('nothing happens without the server and the participant both saying yes', () => {
  it('a controller that was never attached does nothing at all', async () => {
    const h = harness();
    await h.controller.offer();
    await h.controller.accept();
    h.controller.release('exercise_end');
    h.controller.setHidden(true);
    h.controller.connectionChanged('failed');
    expect(h.openCamera).not.toHaveBeenCalled();
    expect(h.reports).toEqual([]);
    expect(h.controller.snapshot()).toEqual({ attached: false, state: 'idle', track: null, notice: null });
  });

  it('the server is asked before the participant is: a refusal shows nothing and opens nothing', async () => {
    const h = harness({ server: () => false });
    h.controller.attach(SID, h.transceiver);
    await h.controller.offer();
    expect(h.controller.snapshot().state).toBe('idle');
    await h.controller.accept(); // nothing is on screen to accept
    expect(h.openCamera).not.toHaveBeenCalled();
    expect(h.events()).toEqual(['offered']);
  });

  it('video not negotiated by the vendor (the transceiver is not send-only): no offer, no request', async () => {
    for (const direction of [null, 'inactive', 'recvonly', 'sendrecv', 'stopped']) {
      const h = harness({ direction });
      h.controller.attach(SID, h.transceiver);
      await h.controller.offer();
      expect(h.controller.snapshot().state, String(direction)).toBe('idle');
      expect(h.reports).toEqual([]);
    }
  });

  it('the question comes first: while it is on screen the camera has not been asked for', async () => {
    const h = harness();
    h.controller.attach(SID, h.transceiver);
    await h.controller.offer();
    expect(h.controller.snapshot().state).toBe('asking');
    expect(h.openCamera).not.toHaveBeenCalled();
    expect(h.sender.calls).toEqual([]);
  });

  it('no: recorded as declined, and the camera is never asked for', async () => {
    const h = harness();
    h.controller.attach(SID, h.transceiver);
    await h.controller.offer();
    h.controller.decline();
    await tick();
    expect(h.controller.snapshot()).toMatchObject({ state: 'idle', track: null, notice: null });
    expect(h.openCamera).not.toHaveBeenCalled();
    expect(h.sender.calls).toEqual([]);
    expect(h.events()).toEqual(['offered', 'declined:participant_declined']);
  });

  it('yes, but the server refuses the accept: the camera is never asked for', async () => {
    const h = harness({ server: (event) => event !== 'accepted' });
    h.controller.attach(SID, h.transceiver);
    await h.controller.offer();
    await h.controller.accept();
    await tick();
    expect(h.openCamera).not.toHaveBeenCalled();
    expect(h.controller.snapshot().state).toBe('idle');
    // And no second offer on this call.
    await h.controller.offer();
    expect(h.controller.snapshot().state).toBe('idle');
  });
});

describe('yes', () => {
  it('asks the server, opens the camera, puts the track on the call, and reports started, in that order', async () => {
    const h = harness();
    const track = await h.on();
    expect(h.openCamera).toHaveBeenCalledTimes(1);
    expect(h.sender.track).toBe(track);
    expect(h.events()).toEqual(['offered', 'accepted', 'started']);
    expect(h.controller.snapshot()).toMatchObject({ attached: true, state: 'on', track, notice: null });
    expect(deriveCamera(h.controller.snapshot().track)).toBe('on');
  });

  it('the server refuses the start: the camera is stopped and taken off the call', async () => {
    const h = harness({ server: (event) => event !== 'started' });
    h.controller.attach(SID, h.transceiver);
    await h.controller.offer();
    await h.controller.accept();
    await tick();
    expect(h.tracks[0].stops).toBe(1);
    expect(h.sender.track).toBeNull();
    expect(h.controller.snapshot()).toMatchObject({ state: 'idle', notice: 'failed' });
    expect(h.events().at(-1)).toBe('stopped:server_refused');
  });

  it.each([
    ['NotAllowedError', 'permission_denied'],
    ['SecurityError', 'permission_denied'],
    ['NotFoundError', 'error'],
    ['NotReadableError', 'error'],
  ])('the browser prompt ends in %s: no track, recorded as %s, the exercise goes on', async (name, reason) => {
    const h = harness();
    h.setCamera(async () => {
      throw Object.assign(new Error(name), { name });
    });
    h.controller.attach(SID, h.transceiver);
    await h.controller.offer();
    await h.controller.accept();
    await tick();
    expect(h.controller.snapshot()).toMatchObject({ state: 'idle', track: null, notice: 'failed' });
    expect(h.sender.track).toBeNull();
    expect(h.events()).toEqual(['offered', 'accepted', `stopped:${reason}`]);
  });

  it('the track cannot be put on the call: it is stopped at once', async () => {
    const h = harness();
    h.sender.fail = true;
    h.controller.attach(SID, h.transceiver);
    await h.controller.offer();
    await h.controller.accept();
    await tick();
    expect(h.tracks[0].stops).toBe(1);
    expect(h.tracks[0].readyState).toBe('ended');
    expect(h.controller.snapshot().state).toBe('idle');
    expect(h.events().at(-1)).toBe('stopped:error');
  });

  it('something that is not a live video track is refused and stopped', async () => {
    const h = harness();
    const audio = new FakeTrack();
    audio.kind = 'audio';
    h.setCamera(async () => audio);
    h.controller.attach(SID, h.transceiver);
    await h.controller.offer();
    await h.controller.accept();
    await tick();
    expect(audio.stops).toBe(1);
    expect(h.sender.calls.filter(Boolean)).toEqual([]);
    expect(h.controller.snapshot().state).toBe('idle');
  });
});

describe('every way out stops the track and takes it off the call', () => {
  it('the list of releases is the whole reason vocabulary', () => {
    expect([...RELEASES].sort()).toEqual([...VIDEO_GRANT_REASONS].sort());
  });

  it.each(RELEASES.filter((r) => r !== 'track_ended'))('%s while the camera is on', async (reason) => {
    const h = harness();
    const track = await h.on();
    h.controller.release(reason);
    // Synchronously: the device is released before anything is awaited.
    expect(track.stops).toBe(1);
    expect(track.readyState).toBe('ended');
    expect(h.controller.snapshot().state).toBe('idle');
    await tick();
    expect(h.sender.track).toBeNull();
    expect(h.sender.calls.at(-1)).toBeNull();
    expect(h.events().at(-1)).toBe(`stopped:${reason}`);
    // The indicator reads the real, ended track: "Camera off".
    expect(h.controller.snapshot().track).toBe(track);
    expect(deriveCamera(h.controller.snapshot().track)).toBe('off');
    expect(h.controller.snapshot().notice).toBe('off');
  });

  it('the track ends by itself (unplugged, revoked): released and recorded', async () => {
    const h = harness();
    const track = await h.on();
    track.endByDevice();
    await tick();
    expect(h.controller.snapshot().state).toBe('idle');
    expect(h.sender.track).toBeNull();
    expect(h.events().at(-1)).toBe('stopped:track_ended');
  });

  it('"Turn camera off", then the exercise ending: one stop on the record, not two', async () => {
    const h = harness();
    const track = await h.on();
    h.controller.release('participant_stopped');
    h.controller.release('exercise_end');
    h.controller.release('call_end');
    await tick();
    expect(track.stops).toBe(1);
    expect(h.events().filter((e) => e.startsWith('stopped'))).toEqual(['stopped:participant_stopped']);
  });

  it.each(['exercise_end', 'safety', 'vendor_cut', 'handoff', 'call_end', 'tab_hidden', 'reconnect'] as const)(
    '%s while the question is on screen: the question goes, recorded as declined, no camera',
    async (reason) => {
      const h = harness();
      h.controller.attach(SID, h.transceiver);
      await h.controller.offer();
      h.controller.release(reason);
      await tick();
      expect(h.controller.snapshot().state).toBe('idle');
      expect(h.openCamera).not.toHaveBeenCalled();
      expect(h.events()).toEqual(['offered', `declined:${reason}`]);
    },
  );

  it('released while the browser prompt is open: the camera is handed straight back when it arrives', async () => {
    const h = harness();
    const pending = deferred<GrantTrack>();
    h.setCamera(() => pending.promise);
    h.controller.attach(SID, h.transceiver);
    await h.controller.offer();
    const accepting = h.controller.accept();
    await tick();
    expect(h.controller.snapshot().state).toBe('requesting');
    h.controller.release('safety');
    const late = new FakeTrack();
    pending.resolve(late);
    await accepting;
    await tick();
    expect(late.stops).toBe(1);
    expect(h.sender.calls.filter(Boolean)).toEqual([]); // never put on the call
    expect(h.controller.snapshot().state).toBe('idle');
    expect(h.events()).toEqual(['offered', 'accepted', 'stopped:safety']);
  });

  it('released while the server is being asked whether to offer: nothing appears', async () => {
    const answers: Array<Deferred<boolean>> = [];
    const sender = new FakeSender();
    const snapshots: VideoGrantSnapshot[] = [];
    const sent: string[] = [];
    const controller = createVideoGrantController({
      openCamera: async () => new FakeTrack(),
      report: (_id, event) => {
        sent.push(event);
        if (event !== 'offered') return Promise.resolve(true);
        const d = deferred<boolean>();
        answers.push(d);
        return d.promise;
      },
      onChange: (s) => snapshots.push(s),
    });
    controller.attach(SID, { currentDirection: 'sendonly', sender });
    const offering = controller.offer();
    await tick(); // the request is on its way
    controller.release('safety');
    answers[0].resolve(true);
    await offering;
    await tick();
    expect(controller.snapshot().state).toBe('idle');
    expect(snapshots.some((s) => s.state === 'asking')).toBe(false);
    // The server is told the offer it allowed was not taken up.
    expect(sent).toEqual(['offered', 'declined']);
  });

  it('after a safety stop, a hand-off or a vendor cut, no grant is offered again on that call', async () => {
    for (const reason of ['safety', 'vendor_cut', 'handoff'] as const) {
      const h = harness();
      await h.on();
      h.controller.release(reason);
      await h.controller.offer();
      expect(h.controller.snapshot().state, reason).toBe('idle');
      expect(h.events().filter((e) => e === 'offered')).toHaveLength(1);
    }
  });

  it('a safety signal with no grant open still closes the call to grants', async () => {
    const h = harness();
    h.controller.attach(SID, h.transceiver);
    h.controller.release('safety');
    await h.controller.offer();
    expect(h.reports).toEqual([]);
  });

  it('after an ordinary end (the exercise finished) a later exercise may ask again, with a fresh track', async () => {
    const h = harness();
    const first = await h.on();
    h.controller.release('exercise_end');
    await h.controller.offer();
    await h.controller.accept();
    await tick();
    expect(h.controller.snapshot().state).toBe('on');
    expect(h.tracks).toHaveLength(2);
    expect(h.controller.snapshot().track).not.toBe(first);
    expect(first.readyState).toBe('ended');
  });

  it('call end: released and the call forgotten; a new call starts clean', async () => {
    const h = harness();
    const track = await h.on();
    h.controller.detach();
    expect(track.stops).toBe(1);
    expect(h.controller.snapshot()).toEqual({ attached: false, state: 'idle', track: track, notice: null });
    await h.controller.offer();
    expect(h.events().filter((e) => e === 'offered')).toHaveLength(1);
    h.controller.attach('live_next', h.transceiver);
    expect(h.controller.snapshot()).toEqual({ attached: true, state: 'idle', track: null, notice: null });
  });
});

describe('a hidden tab', () => {
  it('hidden for longer than the limit: released', async () => {
    const h = harness();
    const track = await h.on();
    h.controller.setHidden(true);
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0].ms).toBe(VIDEO_GRANT_HIDDEN_MS);
    expect(track.stops).toBe(0);
    h.timers[0].fn();
    expect(track.stops).toBe(1);
    await tick();
    expect(h.events().at(-1)).toBe('stopped:tab_hidden');
  });

  it('back within the limit: the camera stays on and the timer is cancelled', async () => {
    const h = harness();
    const track = await h.on();
    h.controller.setHidden(true);
    h.controller.setHidden(false);
    expect(h.timers[0].cleared).toBe(true);
    expect(track.stops).toBe(0);
    expect(h.controller.snapshot().state).toBe('on');
  });

  it('a few seconds, not more', () => {
    expect(VIDEO_GRANT_HIDDEN_MS).toBeGreaterThanOrEqual(1_000);
    expect(VIDEO_GRANT_HIDDEN_MS).toBeLessThanOrEqual(5_000);
  });

  it('no grant, no timer', () => {
    const h = harness();
    h.controller.attach(SID, h.transceiver);
    h.controller.setHidden(true);
    expect(h.timers).toHaveLength(0);
  });
});

describe('reconnect', () => {
  it.each(['disconnected', 'failed', 'closed', 'connecting'])('the connection goes to %s: released', async (state) => {
    const h = harness();
    const track = await h.on();
    h.controller.connectionChanged(state);
    expect(track.stops).toBe(1);
    await tick();
    expect(h.events().at(-1)).toBe('stopped:reconnect');
  });

  it('connected changes nothing', async () => {
    const h = harness();
    const track = await h.on();
    h.controller.connectionChanged('connected');
    expect(track.stops).toBe(0);
  });
});

describe('the perception indicator follows the real camera track', () => {
  it('off before a grant, on during it, off after it, from the track itself', async () => {
    const h = harness();
    const seen: Array<PerceptionSnapshot | null> = [];
    const tracker = createPerceptionTracker((s) => seen.push(s));
    const mic = new FakeTrack();
    mic.kind = 'audio';
    const read = () => {
      const g = h.controller.snapshot();
      tracker.update({
        mode: 'voice',
        micTrack: mic,
        connection: 'connected',
        ...(g.attached ? { cameraTrack: g.track } : {}),
      });
      return tracker.snapshot();
    };

    // Not attached (every call outside the prototype): no camera state at all.
    expect(read()).toEqual({ mic: 'listening', camera: null });

    h.controller.attach(SID, h.transceiver);
    expect(read()?.camera).toBe('off');
    await h.controller.offer();
    expect(read()?.camera).toBe('off'); // the question is not the camera
    await h.controller.accept();
    await tick();
    expect(read()?.camera).toBe('on');

    // The device mutes the camera: not "on".
    h.tracks[0].muted = true;
    expect(read()?.camera).toBe('off');
    h.tracks[0].muted = false;
    expect(read()?.camera).toBe('on');

    h.controller.release('exercise_end');
    expect(read()?.camera).toBe('off');
    tracker.dispose();
  });

  it('a track that is still live after a release would be shown as on: the indicator does not take our word', () => {
    const stubborn = new FakeTrack();
    stubborn.stop = () => {
      stubborn.stops += 1; // a stop that did not take
    };
    expect(deriveCamera(stubborn)).toBe('on');
  });
});

describe('what is sent to the server', () => {
  it('an event name, a reason, nothing else; and only a clean yes is yes', async () => {
    const calls: Array<[string, RequestInit]> = [];
    const respond = (status: number, body: unknown) => async (url: string, init?: RequestInit) => {
      calls.push([url, init!]);
      return new Response(JSON.stringify(body), { status });
    };
    expect(await reportVideoGrantEvent(SID, 'stopped', 'safety', respond(200, { allowed: true }))).toBe(true);
    expect(calls[0][0]).toBe(`/api/sessions/${SID}/video-grant`);
    expect(calls[0][1].method).toBe('POST');
    expect(calls[0][1].keepalive).toBe(true);
    expect(JSON.parse(String(calls[0][1].body))).toEqual({ event: 'stopped', reason: 'safety' });
    expect(await reportVideoGrantEvent(SID, 'offered', null, respond(200, { allowed: true }))).toBe(true);
    expect(JSON.parse(String(calls[1][1].body))).toEqual({ event: 'offered' });

    expect(await reportVideoGrantEvent(SID, 'offered', null, respond(200, { allowed: 'true' }))).toBe(false);
    expect(await reportVideoGrantEvent(SID, 'offered', null, respond(200, {}))).toBe(false);
    expect(await reportVideoGrantEvent(SID, 'offered', null, respond(404, { error: 'Not found' }))).toBe(false);
    expect(await reportVideoGrantEvent(SID, 'offered', null, respond(500, { allowed: true }))).toBe(false);
    expect(
      await reportVideoGrantEvent(SID, 'offered', null, async () => {
        throw new TypeError('fetch failed');
      }),
    ).toBe(false);
  });

  it('reports leave in order, one at a time', async () => {
    const order: string[] = [];
    const gates: Array<Deferred<boolean>> = [];
    const controller = createVideoGrantController({
      openCamera: async () => new FakeTrack(),
      report: (_id, event) => {
        order.push(`start:${event}`);
        const d = deferred<boolean>();
        gates.push(d);
        return d.promise.then((v) => {
          order.push(`end:${event}`);
          return v;
        });
      },
      onChange: () => {},
    });
    controller.attach(SID, { currentDirection: 'sendonly', sender: new FakeSender() });
    const offering = controller.offer();
    await tick();
    gates[0].resolve(true);
    await offering;
    controller.decline();
    void controller.offer();
    await tick();
    expect(order).toEqual(['start:offered', 'end:offered', 'start:declined']);
    gates[1].resolve(true);
    await tick();
    expect(order.slice(3)).toEqual(['end:declined', 'start:offered']);
  });
});

describe('does this call start ask for video?', () => {
  const yes = {
    serverSaidOpen: true,
    perceptionIndicator: true,
    recovery: false,
    resumeFromChat: false,
    withoutVideo: false,
  };
  it('only when the server said so, the indicator is on, and it is an ordinary first attempt', () => {
    expect(shouldNegotiateVideo(yes)).toBe(true);
    expect(shouldNegotiateVideo({ ...yes, serverSaidOpen: false })).toBe(false);
    expect(shouldNegotiateVideo({ ...yes, perceptionIndicator: false })).toBe(false);
    expect(shouldNegotiateVideo({ ...yes, recovery: true })).toBe(false);
    expect(shouldNegotiateVideo({ ...yes, resumeFromChat: true })).toBe(false);
    expect(shouldNegotiateVideo({ ...yes, withoutVideo: true })).toBe(false);
  });

  it('every combination without the server saying yes is no', () => {
    for (let bits = 0; bits < 16; bits += 1) {
      expect(
        shouldNegotiateVideo({
          serverSaidOpen: false,
          perceptionIndicator: (bits & 1) > 0,
          recovery: (bits & 2) > 0,
          resumeFromChat: (bits & 4) > 0,
          withoutVideo: (bits & 8) > 0,
        }),
      ).toBe(false);
    }
  });
});

// Type check only: every reason is a release reason.
const _all: readonly VideoGrantReason[] = RELEASES;
void _all;

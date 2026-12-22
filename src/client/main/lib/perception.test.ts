// The perception indicator's state (harness PRD P2) against fake media
// tracks: it must follow the REAL track and connection through mute, unmute,
// device removal, reconnect, the hand-off from voice to typed chat and the
// tab coming back, and must never read "cannot tell" as "off".
import { describe, it, expect, vi } from 'vitest';
import {
  cameraLabelKey,
  connectionFromPeerState,
  createPerceptionTracker,
  deriveCamera,
  deriveMic,
  micLabelKey,
  type PerceptionConnection,
  type PerceptionSnapshot,
  type PerceptionTrack,
} from './perception';

/** A stand-in for a MediaStreamTrack with the same observable surface. */
class FakeTrack implements PerceptionTrack {
  kind: string;
  enabled = true;
  muted = false;
  readyState = 'live';
  listeners = new Map<string, Set<() => void>>();
  constructor(kind = 'audio') {
    this.kind = kind;
  }
  addEventListener(type: string, listener: () => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(listener);
  }
  removeEventListener(type: string, listener: () => void) {
    this.listeners.get(type)?.delete(listener);
  }
  emit(type: string) {
    for (const l of [...(this.listeners.get(type) ?? [])]) l();
  }
  listenerCount() {
    let n = 0;
    for (const set of this.listeners.values()) n += set.size;
    return n;
  }
  /** The device or OS stops delivering audio (fires `mute`). */
  deviceMute() {
    this.muted = true;
    this.emit('mute');
  }
  deviceUnmute() {
    this.muted = false;
    this.emit('unmute');
  }
  /** The device is unplugged or the permission revoked (fires `ended`). */
  remove() {
    this.readyState = 'ended';
    this.emit('ended');
  }
  /** track.stop(): ends WITHOUT an `ended` event, as the platform does. */
  stop() {
    this.readyState = 'ended';
  }
}

function harness() {
  const seen: Array<PerceptionSnapshot | null> = [];
  const tracker = createPerceptionTracker((s) => seen.push(s));
  let connection: PerceptionConnection = 'connected';
  let mode: 'voice' | 'text' | null = 'voice';
  let track: FakeTrack | null = null;
  const push = () => tracker.update({ mode, micTrack: track, connection });
  return {
    seen,
    tracker,
    mic: () => tracker.snapshot()?.mic ?? null,
    set(next: { connection?: PerceptionConnection; mode?: 'voice' | 'text' | null; track?: FakeTrack | null }) {
      if (next.connection !== undefined) connection = next.connection;
      if (next.mode !== undefined) mode = next.mode;
      if (next.track !== undefined) track = next.track;
      push();
    },
  };
}

describe('deriveMic', () => {
  const base = {
    mode: 'voice' as const,
    otherOpenTracks: 0,
    connection: 'connected' as const,
    permission: 'granted' as const,
  };

  it('listening only when the track is live, enabled, unmuted AND the call is connected', () => {
    expect(deriveMic({ ...base, track: new FakeTrack() })).toBe('listening');
  });

  it('a disabled track is muted by you, connected or not', () => {
    const track = new FakeTrack();
    track.enabled = false;
    for (const connection of ['connected', 'connecting', 'reconnecting', 'closed', 'unknown'] as const) {
      expect(deriveMic({ ...base, track, connection })).toBe('muted_by_you');
    }
  });

  it('a track the device muted is muted by the device', () => {
    const track = new FakeTrack();
    track.muted = true;
    expect(deriveMic({ ...base, track })).toBe('muted_by_device');
  });

  it('an ended track on a voice call is disconnected', () => {
    const track = new FakeTrack();
    track.readyState = 'ended';
    expect(deriveMic({ ...base, track })).toBe('disconnected');
  });

  it('a live open mic on a call that is not connected is "reconnecting", not off and not listening', () => {
    const track = new FakeTrack();
    expect(deriveMic({ ...base, track, connection: 'connecting' })).toBe('reconnecting');
    expect(deriveMic({ ...base, track, connection: 'reconnecting' })).toBe('reconnecting');
  });

  it.each([
    ['no track yet', { track: null }],
    ['a closed connection with a live mic', { track: new FakeTrack(), connection: 'closed' as const }],
    ['a connection nobody can read', { track: new FakeTrack(), connection: 'unknown' as const }],
    ['a live track under a denied permission', { track: new FakeTrack(), permission: 'denied' as const }],
    ['a readyState that is neither live nor ended', { track: Object.assign(new FakeTrack(), { readyState: 'odd' }) }],
    ['a track whose enabled is not a boolean', { track: Object.assign(new FakeTrack(), { enabled: undefined }) }],
    ['a track whose muted is not a boolean', { track: Object.assign(new FakeTrack(), { muted: undefined }) }],
  ])('%s is unknown, never off', (_label, over) => {
    expect(deriveMic({ ...base, ...over } as Parameters<typeof deriveMic>[0])).toBe('unknown');
  });

  it('typed chat: not in use only while no microphone capture is open', () => {
    expect(deriveMic({ ...base, mode: 'text', track: null })).toBe('not_in_use');
    // A capture still open (never released, or a call being started from the chat).
    expect(deriveMic({ ...base, mode: 'text', track: null, otherOpenTracks: 1 })).toBe('unknown');
    expect(deriveMic({ ...base, mode: 'text', track: new FakeTrack(), connection: 'connecting' })).toBe('reconnecting');
    // An ended one is not open.
    const ended = new FakeTrack();
    ended.stop();
    expect(deriveMic({ ...base, mode: 'text', track: ended })).toBe('not_in_use');
  });
});

describe('the tracker follows the real track', () => {
  it('reports nothing while no session is on screen', () => {
    const h = harness();
    h.set({ mode: null });
    expect(h.seen).toEqual([null]);
  });

  it('mute and unmute with the mic button (track.enabled, which has no event) are caught by the next read', () => {
    const h = harness();
    const track = new FakeTrack();
    h.set({ track });
    expect(h.mic()).toBe('listening');

    track.enabled = false; // exactly what the mic button does
    expect(h.mic()).toBe('listening'); // nothing has read it yet
    h.tracker.refresh(); // the poll
    expect(h.mic()).toBe('muted_by_you');

    track.enabled = true;
    h.tracker.refresh();
    expect(h.mic()).toBe('listening');
    expect(h.seen.map((s) => s?.mic)).toEqual(['listening', 'muted_by_you', 'listening']);
  });

  it('a UI that says "muted" while the track is still enabled is not believed', () => {
    // There is no input for intent at all: the only way to read as muted is
    // for the track itself to be disabled or muted.
    const h = harness();
    const track = new FakeTrack();
    h.set({ track });
    h.tracker.refresh();
    expect(h.mic()).toBe('listening');
  });

  it('the device muting and unmuting the mic is followed from the track events, with no poll', () => {
    const h = harness();
    const track = new FakeTrack();
    h.set({ track });
    track.deviceMute();
    expect(h.mic()).toBe('muted_by_device');
    track.deviceUnmute();
    expect(h.mic()).toBe('listening');
  });

  it('device removal: the `ended` event flips it to disconnected at once', () => {
    const h = harness();
    const track = new FakeTrack();
    h.set({ track });
    track.remove();
    expect(h.mic()).toBe('disconnected');
    expect(track.listenerCount()).toBe(0);
  });

  it('a track stopped without an event is caught by the next read', () => {
    const h = harness();
    const track = new FakeTrack();
    h.set({ track });
    track.stop();
    h.tracker.refresh();
    expect(h.mic()).toBe('disconnected');
  });

  it('reconnect: connected -> reconnecting -> connected, read from the connection each time', () => {
    const h = harness();
    const track = new FakeTrack();
    h.set({ track, connection: 'connecting' });
    expect(h.mic()).toBe('reconnecting');
    h.set({ connection: 'connected' });
    expect(h.mic()).toBe('listening');
    h.set({ connection: 'reconnecting' });
    expect(h.mic()).toBe('reconnecting');
    h.set({ connection: 'connected' });
    expect(h.mic()).toBe('listening');
  });

  it('reconnect onto a NEW microphone track (a recovery call) follows the new track', () => {
    const h = harness();
    const first = new FakeTrack();
    h.set({ track: first });
    first.stop();
    const second = new FakeTrack();
    second.enabled = false;
    h.set({ track: second, connection: 'connected' });
    expect(h.mic()).toBe('muted_by_you');
    second.enabled = true;
    h.tracker.refresh();
    expect(h.mic()).toBe('listening');
    // The old track's events no longer matter and are not listened to.
    expect(first.listenerCount()).toBe(0);
  });

  it('hand-off from voice to typed chat: "not in use" only once the call\u2019s microphone has really ended', () => {
    const h = harness();
    const track = new FakeTrack();
    h.set({ track });
    expect(h.mic()).toBe('listening');

    // The app moves to typed chat and drops its reference to the stream, but
    // the capture is still open.
    h.set({ mode: 'text', track: null, connection: 'closed' });
    expect(h.mic()).toBe('unknown');

    // The teardown stops the track (no event); the next read sees it.
    track.stop();
    h.tracker.refresh();
    expect(h.mic()).toBe('not_in_use');
  });

  it('hand-off back from typed chat to a voice call: reconnecting while the call comes up, then listening', () => {
    const h = harness();
    h.set({ mode: 'text', track: null, connection: 'unknown' });
    expect(h.mic()).toBe('not_in_use');
    const track = new FakeTrack();
    h.set({ mode: 'text', track, connection: 'connecting' });
    expect(h.mic()).toBe('reconnecting');
    h.set({ mode: 'voice', connection: 'connected' });
    expect(h.mic()).toBe('listening');
  });

  it('tab regained: a refresh reads what changed while the tab was in the background', () => {
    const h = harness();
    const track = new FakeTrack();
    h.set({ track });
    // In the background: the OS took the mic away and the event was missed.
    track.muted = true;
    expect(h.mic()).toBe('listening');
    h.tracker.refresh(); // visibilitychange / focus
    expect(h.mic()).toBe('muted_by_device');
  });

  it('reports only changes, so a polite live region is not re-announced every poll', () => {
    const onChange = vi.fn();
    const tracker = createPerceptionTracker(onChange);
    const track = new FakeTrack();
    tracker.update({ mode: 'voice', micTrack: track, connection: 'connected' });
    for (let i = 0; i < 20; i++) tracker.refresh();
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('session over: back to nothing, and dispose drops every listener', () => {
    const h = harness();
    const track = new FakeTrack();
    h.set({ track });
    h.set({ mode: null });
    expect(h.tracker.snapshot()).toBeNull();
    h.tracker.dispose();
    expect(track.listenerCount()).toBe(0);
    const before = h.seen.length;
    track.deviceMute();
    h.tracker.refresh();
    expect(h.seen.length).toBe(before);
  });
});

describe('camera', () => {
  it('is null (nothing rendered) unless a camera track is passed, which nothing in the app does', () => {
    expect(deriveCamera(undefined)).toBeNull();
    const h = harness();
    h.set({ track: new FakeTrack() });
    expect(h.tracker.snapshot()?.camera).toBeNull();
  });

  it('a future video prototype: on, off and unknown from the track itself', () => {
    const cam = new FakeTrack('video');
    expect(deriveCamera(cam)).toBe('on');
    cam.enabled = false;
    expect(deriveCamera(cam)).toBe('off');
    cam.enabled = true;
    cam.muted = true;
    expect(deriveCamera(cam)).toBe('off');
    cam.readyState = 'ended';
    expect(deriveCamera(cam)).toBe('off');
    expect(deriveCamera(null)).toBe('off');
    expect(deriveCamera(Object.assign(new FakeTrack('video'), { readyState: 'odd' }))).toBe('unknown');
    expect(deriveCamera(Object.assign(new FakeTrack('video'), { enabled: undefined }))).toBe('unknown');
  });

  it('the tracker follows a camera track it is given', () => {
    const seen: Array<PerceptionSnapshot | null> = [];
    const tracker = createPerceptionTracker((s) => seen.push(s));
    const cam = new FakeTrack('video');
    tracker.update({ mode: 'voice', micTrack: new FakeTrack(), connection: 'connected', cameraTrack: cam });
    expect(tracker.snapshot()?.camera).toBe('on');
    cam.remove();
    expect(tracker.snapshot()?.camera).toBe('off');
  });
});

describe('labels and connection mapping', () => {
  it('every mic state has a label, and unknown has the "not confirmed" one', () => {
    expect(micLabelKey('listening')).toBe('mic_listening');
    expect(micLabelKey('muted_by_you')).toBe('mic_muted_by_you');
    expect(micLabelKey('muted_by_device')).toBe('mic_muted_by_device');
    expect(micLabelKey('disconnected')).toBe('mic_disconnected');
    expect(micLabelKey('not_in_use')).toBe('mic_not_in_use');
    expect(micLabelKey('reconnecting')).toBe('mic_reconnecting');
    expect(micLabelKey('unknown')).toBe('mic_unknown');
    expect(micLabelKey('nonsense' as never)).toBe('mic_unknown');
    expect(cameraLabelKey('on')).toBe('camera_on');
    expect(cameraLabelKey('off')).toBe('camera_off');
    expect(cameraLabelKey('unknown')).toBe('camera_unknown');
  });

  it('RTCPeerConnection states', () => {
    expect(connectionFromPeerState('connected')).toBe('connected');
    expect(connectionFromPeerState('new')).toBe('connecting');
    expect(connectionFromPeerState('connecting')).toBe('connecting');
    expect(connectionFromPeerState('disconnected')).toBe('reconnecting');
    expect(connectionFromPeerState('failed')).toBe('closed');
    expect(connectionFromPeerState('closed')).toBe('closed');
    expect(connectionFromPeerState(undefined)).toBe('unknown');
    expect(connectionFromPeerState(null)).toBe('unknown');
  });
});

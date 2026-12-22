// What the assistant can perceive right now (harness PRD P2).
//
// The indicator this feeds must always match the REAL media state, so nothing
// here reads what the UI intended (the mic button's own `isMicOn`, a "muted"
// flag, a "we started a call" flag). It reads the objects that decide whether
// audio leaves the device:
//
//   - the microphone MediaStreamTrack: `readyState` (live or ended), `enabled`
//     (the mic button and the wrap-up lock both flip this very property, and
//     a disabled track sends silence), `muted` (the device or the operating
//     system is not delivering audio);
//   - the call's connection (the RTCPeerConnection's `connectionState`, or the
//     Grok socket's link state): a live, enabled track is only "the assistant
//     can hear you" while the call it feeds is connected.
//
// `enabled` has no change event, so the tracker is re-read on a short timer
// as well as on the track's `mute` / `unmute` / `ended` events, a device
// change, a permission change and the tab coming back. Every read starts from
// the objects again, so after a reconnect, a hand-off to typed chat or a
// device being unplugged the indicator says what is true then.
//
// Unknown is never "off" (principle 2): when the state cannot be determined
// (no track yet, a connection that is not up, a property that is not what the
// platform promises) the answer is `unknown` or `reconnecting`, which the
// indicator words as "not confirmed, treat it as on".
//
// Camera: this file opens no media (no getUserMedia here at all). The one
// camera code path in the app is the stage-only video prototype
// (lib/videoGrant.ts, shared/videoPrototype.ts), which passes its camera
// track to the tracker's `cameraTrack` input so the same indicator says
// "Camera on" / "Camera off" from the real track. While no caller passes a
// camera track (every call outside the prototype) the camera state is `null`
// and nothing is rendered for it.
import type { PerceptionLabelKey } from '../../../shared/participantWording';

/** The parts of a MediaStreamTrack this reads. A real track satisfies it. */
export interface PerceptionTrack {
  readonly kind: string;
  enabled: boolean;
  readonly muted: boolean;
  readonly readyState: string;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

/** The call's connection, as the transport itself reports it. */
export type PerceptionConnection = 'connected' | 'connecting' | 'reconnecting' | 'closed' | 'unknown';

export type MicPerception =
  /** Live, enabled, not muted by the device, and the call is connected. */
  | 'listening'
  /** The track is disabled (the mic button, or the wrap-up lock). */
  | 'muted_by_you'
  /** The device or operating system is not delivering audio. */
  | 'muted_by_device'
  /** The track has ended while a voice call is on (unplugged, revoked). */
  | 'disconnected'
  /** Typed chat, and no microphone capture is open. */
  | 'not_in_use'
  /** The mic is open but the call is not connected right now. */
  | 'reconnecting'
  /** Could not be determined. Never shown as off. */
  | 'unknown';

export type CameraPerception = 'on' | 'off' | 'unknown';

export interface PerceptionSnapshot {
  mic: MicPerception;
  /** Null while no camera is in play (every call outside the stage-only video
   *  prototype): nothing is rendered. */
  camera: CameraPerception | null;
}

export type MicPermission = 'granted' | 'denied' | 'prompt' | 'unknown';

/** RTCPeerConnection.connectionState -> the call's connection. */
export function connectionFromPeerState(state: string | null | undefined): PerceptionConnection {
  switch (state) {
    case 'connected':
      return 'connected';
    case 'new':
    case 'connecting':
      return 'connecting';
    case 'disconnected':
      return 'reconnecting';
    case 'failed':
    case 'closed':
      return 'closed';
    default:
      return 'unknown';
  }
}

function isLive(track: PerceptionTrack): boolean {
  return track.readyState === 'live';
}

/**
 * The microphone state. Pure.
 *
 * @param track the microphone track the current call is using; null when
 *   there is none.
 * @param otherOpenTracks microphone tracks seen earlier that have not ended
 *   (a capture left open after a call).
 */
export function deriveMic(input: {
  mode: 'voice' | 'text';
  track: PerceptionTrack | null;
  otherOpenTracks: number;
  connection: PerceptionConnection;
  permission: MicPermission;
}): MicPerception {
  const { mode, track, connection } = input;
  if (mode === 'text') {
    // Typed chat does not use the microphone. Only say so while no capture
    // is open: a track still live (a call being started from the chat, or one
    // that was never released) means we cannot promise the mic is unused.
    const open = input.otherOpenTracks + (track && isLive(track) ? 1 : 0);
    if (open === 0) return 'not_in_use';
    return connection === 'connecting' || connection === 'reconnecting' ? 'reconnecting' : 'unknown';
  }

  if (!track) return 'unknown';
  if (track.readyState === 'ended') return 'disconnected';
  if (track.readyState !== 'live') return 'unknown';
  if (typeof track.enabled !== 'boolean' || typeof track.muted !== 'boolean') return 'unknown';
  // Definite "cannot hear you" states come before the connection: a muted
  // mic is muted whether or not the call is connected.
  if (!track.enabled) return 'muted_by_you';
  if (track.muted) return 'muted_by_device';
  // A live, unmuted track under a denied permission contradicts itself.
  if (input.permission === 'denied') return 'unknown';
  if (connection === 'connected') return 'listening';
  if (connection === 'connecting' || connection === 'reconnecting') return 'reconnecting';
  return 'unknown';
}

/** The camera state for a camera track. Pure. Reached only by the stage-only video prototype. */
export function deriveCamera(track: PerceptionTrack | null | undefined): CameraPerception | null {
  if (track === undefined) return null;
  if (track === null) return 'off';
  if (track.readyState === 'ended') return 'off';
  if (track.readyState !== 'live') return 'unknown';
  if (typeof track.enabled !== 'boolean' || typeof track.muted !== 'boolean') return 'unknown';
  return track.enabled && !track.muted ? 'on' : 'off';
}

export function micLabelKey(mic: MicPerception): PerceptionLabelKey {
  switch (mic) {
    case 'listening':
      return 'mic_listening';
    case 'muted_by_you':
      return 'mic_muted_by_you';
    case 'muted_by_device':
      return 'mic_muted_by_device';
    case 'disconnected':
      return 'mic_disconnected';
    case 'not_in_use':
      return 'mic_not_in_use';
    case 'reconnecting':
      return 'mic_reconnecting';
    default:
      return 'mic_unknown';
  }
}

export function cameraLabelKey(camera: CameraPerception): PerceptionLabelKey {
  return camera === 'on' ? 'camera_on' : camera === 'off' ? 'camera_off' : 'camera_unknown';
}

export interface PerceptionInputs {
  /** 'voice' or 'text' while a session is on screen; null when none is. */
  mode: 'voice' | 'text' | null;
  /** The microphone track of the current call (the session's local stream). */
  micTrack: PerceptionTrack | null;
  connection: PerceptionConnection;
  permission?: MicPermission;
  /** Undefined everywhere but the stage-only video prototype, which passes its
   *  track (or null: the call can carry video and no camera is open). */
  cameraTrack?: PerceptionTrack | null;
}

export interface PerceptionTracker {
  /** Give the tracker the current objects. Subscribes to the tracks' events. */
  update(inputs: PerceptionInputs): void;
  /** Read the real state again (timer tick, tab regained, device change). */
  refresh(): void;
  /** The state as last read; null when no session is on screen. */
  snapshot(): PerceptionSnapshot | null;
  /** Unsubscribe from everything. */
  dispose(): void;
}

const TRACK_EVENTS = ['mute', 'unmute', 'ended'] as const;

/**
 * Follows the microphone track(s) and the connection and reports the state
 * each time it CHANGES (so a polite live region announces changes only).
 */
export function createPerceptionTracker(onChange: (snapshot: PerceptionSnapshot | null) => void): PerceptionTracker {
  let inputs: PerceptionInputs = { mode: null, micTrack: null, connection: 'unknown' };
  // Every microphone track seen that has not ended. After a voice call hands
  // off to typed chat the call's track is no longer "the" track, but until it
  // has really ended the microphone is still open.
  const known = new Set<PerceptionTrack>();
  let cameraSubscribed: PerceptionTrack | null = null;
  let last: PerceptionSnapshot | null = null;
  let reported = false;
  let disposed = false;

  const onTrackEvent = () => refresh();

  const subscribe = (track: PerceptionTrack) => {
    for (const type of TRACK_EVENTS) track.addEventListener(type, onTrackEvent);
  };
  const unsubscribe = (track: PerceptionTrack) => {
    for (const type of TRACK_EVENTS) track.removeEventListener(type, onTrackEvent);
  };

  function read(): PerceptionSnapshot | null {
    for (const track of known) {
      if (!isLive(track)) {
        unsubscribe(track);
        known.delete(track);
      }
    }
    if (inputs.mode === null) return null;
    const current = inputs.micTrack;
    let others = 0;
    for (const track of known) if (track !== current) others += 1;
    return {
      mic: deriveMic({
        mode: inputs.mode,
        track: current,
        otherOpenTracks: others,
        connection: inputs.connection,
        permission: inputs.permission ?? 'unknown',
      }),
      camera: deriveCamera(inputs.cameraTrack),
    };
  }

  function refresh(): void {
    if (disposed) return;
    const next = read();
    const same =
      reported &&
      (next === null ? last === null : last !== null && next.mic === last.mic && next.camera === last.camera);
    if (same) return;
    last = next;
    reported = true;
    onChange(next);
  }

  return {
    update(next) {
      if (disposed) return;
      inputs = next;
      const mic = next.micTrack;
      if (mic && isLive(mic) && !known.has(mic)) {
        known.add(mic);
        subscribe(mic);
      }
      const camera = next.cameraTrack ?? null;
      if (camera !== cameraSubscribed) {
        if (cameraSubscribed) unsubscribe(cameraSubscribed);
        if (camera) subscribe(camera);
        cameraSubscribed = camera;
      }
      refresh();
    },
    refresh,
    snapshot: () => last,
    dispose() {
      disposed = true;
      for (const track of known) unsubscribe(track);
      known.clear();
      if (cameraSubscribed) unsubscribe(cameraSubscribed);
      cameraSubscribed = null;
    },
  };
}

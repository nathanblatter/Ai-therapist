// Video input prototype: STAGE ONLY, NOT PART OF THE STUDY
// (shared/videoPrototype.ts; the server decides, services/videoPrototype.service.ts).
//
// The browser's half of a camera grant: one controller per page, attached to
// a voice call only when the server said video was negotiated for it. A grant
// belongs to one grounding exercise:
//
//   exercise starts -> the server is asked whether a grant may be offered
//                   -> the participant is asked IN THE APP (default no)
//                   -> yes: the server is asked again, then the browser's own
//                      permission prompt, then the camera track is put on the
//                      call's video sender
//   exercise ends, or anything else in RELEASES below -> release()
//
// release() is the one way out and it is synchronous where it matters: the
// camera track is stopped (track.stop(), so the device light goes off) before
// anything is awaited, then the track is taken off the sender. It is safe to
// call at any time, in any state, any number of times.
//
// What this file never does: it never touches the microphone stream, the
// recording tee or the audio uploader (lib/audioTee.ts, lib/audioUploader.ts);
// it creates no MediaRecorder, canvas or <video> element; it sends nothing
// about the picture anywhere. The only things it sends are the grant's event
// names and a reason from a fixed list (POST /api/sessions/:id/video-grant).
// The camera track lives in this controller and on the RTCRtpSender, nowhere
// else. videoGrant.recorder.test.ts reads the source to keep it that way.
import { VIDEO_GRANT_HIDDEN_MS, type VideoGrantEvent, type VideoGrantReason } from '../../../shared/videoPrototype';
import type { PerceptionTrack } from './perception';

/** The parts of a camera MediaStreamTrack this uses. A real track satisfies it. */
export interface GrantTrack extends PerceptionTrack {
  stop(): void;
}

/** The parts of the call's video RTCRtpTransceiver this uses. */
export interface GrantTransceiver {
  readonly currentDirection: string | null;
  readonly sender: { replaceTrack(track: GrantTrack | null): Promise<void> };
}

export type VideoGrantState =
  /** No grant. The camera is off. */
  | 'idle'
  /** The in-app question is on screen. The camera is off. */
  | 'asking'
  /** The participant said yes; the browser is asking, or the camera is opening. */
  | 'requesting'
  /** The camera track is on the call. */
  | 'on';

export interface VideoGrantSnapshot {
  /** Video was negotiated for the current call, so a grant can exist on it. */
  attached: boolean;
  state: VideoGrantState;
  /**
   * The camera track the indicator reads: the live one, or the last one
   * released (ended), or null when none was ever opened on this call.
   */
  track: GrantTrack | null;
  /** A one-line notice after a grant ended or failed; null when none. */
  notice: 'off' | 'failed' | null;
}

export interface VideoGrantDeps {
  /** Opens the camera (the browser's permission prompt happens here). */
  openCamera: () => Promise<GrantTrack>;
  /**
   * Tells the server about one step. Resolves to whether the server allows
   * the step; anything but a clean yes (an error, a refusal, a timeout) is no.
   */
  report: (sessionId: string, event: VideoGrantEvent, reason: VideoGrantReason | null) => Promise<boolean>;
  onChange: (snapshot: VideoGrantSnapshot) => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/** Stops after which no further grant is offered on the same call. */
const CLOSES_CALL: readonly VideoGrantReason[] = ['safety', 'vendor_cut', 'handoff', 'call_end', 'server_refused'];
const FAILURES: readonly VideoGrantReason[] = ['permission_denied', 'error', 'server_refused'];

/**
 * Every way a grant is released. The wiring in App.tsx calls release() with
 * one of these; videoGrant.test.ts walks all of them.
 */
export const RELEASES: readonly VideoGrantReason[] = [
  'exercise_end',
  'participant_stopped',
  'participant_declined',
  'permission_denied',
  'error',
  'track_ended',
  'safety',
  'vendor_cut',
  'handoff',
  'call_end',
  'tab_hidden',
  'reconnect',
  'server_refused',
];

export interface VideoGrantController {
  /** A voice call is up and video was negotiated for it. */
  attach(sessionId: string, transceiver: GrantTransceiver): void;
  /** A grounding exercise started: ask the server, then the participant. */
  offer(): Promise<void>;
  /** The participant said no in the app. */
  decline(): void;
  /** The participant said yes in the app. */
  accept(): Promise<void>;
  /** End any grant, or any step towards one, now. Always safe. */
  release(reason: VideoGrantReason): void;
  /** The call is over: release, and forget the call. */
  detach(reason?: VideoGrantReason): void;
  /** The tab was hidden or came back. */
  setHidden(hidden: boolean): void;
  /** The call's connection state changed (RTCPeerConnection.connectionState). */
  connectionChanged(state: string): void;
  dismissNotice(): void;
  snapshot(): VideoGrantSnapshot;
}

export function createVideoGrantController(deps: VideoGrantDeps): VideoGrantController {
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));

  let call: { sessionId: string; transceiver: GrantTransceiver } | null = null;
  let state: VideoGrantState = 'idle';
  let live: GrantTrack | null = null;
  let lastTrack: GrantTrack | null = null;
  let notice: VideoGrantSnapshot['notice'] = null;
  /** No further grant on this call (a safety stop, a hand-off, the server said no). */
  let closedForCall = false;
  /** Bumped by every release and every new step: an awaited step that finds it changed stops. */
  let generation = 0;
  let hiddenTimer: unknown = null;
  /** Reports go out one at a time, in order, so the server sees a grant's steps in sequence. */
  let reports: Promise<unknown> = Promise.resolve();

  const snapshot = (): VideoGrantSnapshot => ({
    attached: call !== null,
    state,
    track: live ?? lastTrack,
    notice,
  });
  const changed = () => deps.onChange(snapshot());

  function send(event: VideoGrantEvent, reason: VideoGrantReason | null = null): Promise<boolean> {
    const sessionId = call?.sessionId;
    if (!sessionId) return Promise.resolve(false);
    const next = reports
      .then(() => deps.report(sessionId, event, reason))
      .then(
        (allowed) => allowed === true,
        () => false,
      );
    reports = next;
    return next;
  }

  const onTrackEnded = () => release('track_ended');

  function stopTrack(track: GrantTrack): void {
    try {
      track.removeEventListener('ended', onTrackEnded);
    } catch {
      /* nothing to remove */
    }
    try {
      track.stop();
    } catch {
      /* already stopped */
    }
  }

  function clearSender(): void {
    const sender = call?.transceiver.sender;
    if (!sender) return;
    try {
      void sender.replaceTrack(null).catch(() => {});
    } catch {
      /* the connection is gone: nothing is being sent */
    }
  }

  function cancelHiddenTimer(): void {
    if (hiddenTimer !== null) {
      clearTimer(hiddenTimer);
      hiddenTimer = null;
    }
  }

  function release(reason: VideoGrantReason): void {
    generation += 1;
    cancelHiddenTimer();
    const was = state;
    // First, and before anything asynchronous: the device.
    if (live) {
      stopTrack(live);
      lastTrack = live;
      live = null;
    }
    if (was === 'on' || was === 'requesting') clearSender();
    if (CLOSES_CALL.includes(reason)) closedForCall = true;
    if (was === 'idle') return;
    state = 'idle';
    if (was === 'asking') void send('declined', reason);
    else if (was === 'requesting' || was === 'on') void send('stopped', reason);
    if (was === 'on') notice = 'off';
    else if (was === 'requesting' && FAILURES.includes(reason)) notice = 'failed';
    else notice = null;
    changed();
  }

  return {
    attach(sessionId, transceiver) {
      if (call) release('call_end');
      call = { sessionId, transceiver };
      state = 'idle';
      live = null;
      lastTrack = null;
      notice = null;
      closedForCall = false;
      changed();
    },

    async offer() {
      if (!call || state !== 'idle' || closedForCall) return;
      // The vendor's own test for "video was negotiated" (docs/gpt-live.md).
      if (call.transceiver.currentDirection !== 'sendonly') return;
      const mine = ++generation;
      const allowed = await send('offered');
      if (mine !== generation || !call) {
        // Released while the server was being asked: nothing is on screen.
        if (allowed) void send('declined', 'error');
        return;
      }
      if (!allowed) return;
      state = 'asking';
      notice = null;
      changed();
    },

    decline() {
      if (state !== 'asking') return;
      release('participant_declined');
    },

    async accept() {
      if (!call || state !== 'asking') return;
      const mine = ++generation;
      const { transceiver } = call;
      state = 'requesting';
      changed();

      if (!(await send('accepted'))) {
        if (mine === generation) release('server_refused');
        return;
      }
      if (mine !== generation) return;

      let track: GrantTrack;
      try {
        track = await deps.openCamera();
      } catch (err) {
        const name = (err as { name?: string } | null)?.name;
        if (mine === generation) {
          release(name === 'NotAllowedError' || name === 'SecurityError' ? 'permission_denied' : 'error');
        }
        return;
      }
      // Released while the browser was asking: hand the camera straight back.
      if (mine !== generation) {
        stopTrack(track);
        return;
      }
      if (track.kind !== 'video' || track.readyState !== 'live') {
        stopTrack(track);
        release('error');
        return;
      }
      // Held from here on, so a release during the next awaits stops it.
      live = track;
      track.addEventListener('ended', onTrackEnded);

      try {
        await transceiver.sender.replaceTrack(track);
      } catch {
        if (mine === generation) release('error');
        return;
      }
      if (mine !== generation) return;

      if (!(await send('started'))) {
        if (mine === generation) release('server_refused');
        return;
      }
      if (mine !== generation) return;
      state = 'on';
      notice = null;
      changed();
    },

    release,

    detach(reason = 'call_end') {
      release(reason);
      call = null;
      notice = null;
      closedForCall = false;
      changed();
    },

    setHidden(hidden) {
      if (!hidden) {
        cancelHiddenTimer();
        return;
      }
      if (state === 'idle' || hiddenTimer !== null) return;
      hiddenTimer = setTimer(() => {
        hiddenTimer = null;
        if (state !== 'idle') release('tab_hidden');
      }, VIDEO_GRANT_HIDDEN_MS);
    },

    connectionChanged(connectionState) {
      if (connectionState === 'connected' || state === 'idle') return;
      release('reconnect');
    },

    dismissNotice() {
      if (notice === null) return;
      notice = null;
      changed();
    },

    snapshot,
  };
}

/**
 * The report the app uses: POST the step to the server and read `allowed`.
 * `keepalive` so a stop sent while the page is going away still leaves.
 */
export async function reportVideoGrantEvent(
  sessionId: string,
  event: VideoGrantEvent,
  reason: VideoGrantReason | null,
  fetchImpl: (input: string, init?: RequestInit) => Promise<Response> = fetch,
): Promise<boolean> {
  try {
    const res = await fetchImpl(`/api/sessions/${encodeURIComponent(sessionId)}/video-grant`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      keepalive: true,
      body: JSON.stringify(reason ? { event, reason } : { event }),
    });
    if (!res.ok) return false;
    const body = (await res.json().catch(() => null)) as { allowed?: unknown } | null;
    return body?.allowed === true;
  } catch {
    return false;
  }
}

/**
 * Opens the camera and returns its one video track. This is the only place in
 * the participant app that asks the browser for video. No audio is requested
 * (the call already has the microphone), and the stream object is not kept:
 * the track goes to the controller and from there to the call's video sender.
 */
export async function openCameraTrack(): Promise<GrantTrack> {
  const stream = await navigator.mediaDevices.getUserMedia({
    video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 15 } },
    audio: false,
  });
  const [track] = stream.getVideoTracks();
  for (const other of stream.getTracks()) if (other !== track) other.stop();
  if (!track) throw new Error('The browser returned no camera track');
  return track as unknown as GrantTrack;
}

/**
 * Does this call start ask for video (add the send-only video line to the
 * offer)? Only when the server said the prototype is open for this page, the
 * perception indicator is on, and this is an ordinary start: never a crisis
 * recovery, never a return from a hand-off chat, never the retry after a
 * start that failed with video in the offer. With any lock closed
 * `serverSaidOpen` is false and the offer is the audio-only one it always was.
 */
export function shouldNegotiateVideo(input: {
  serverSaidOpen: boolean;
  perceptionIndicator: boolean;
  recovery: boolean;
  resumeFromChat: boolean;
  withoutVideo: boolean;
}): boolean {
  return (
    input.serverSaidOpen === true &&
    input.perceptionIndicator === true &&
    !input.recovery &&
    !input.resumeFromChat &&
    !input.withoutVideo
  );
}

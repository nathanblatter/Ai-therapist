// Video input prototype: STAGE ONLY, NOT PART OF THE STUDY
// (shared/videoPrototype.ts; the server decides, services/videoPrototype.service.ts).
//
// The browser's half of a camera grant: one controller per page, attached to
// a voice call only when the server said video was negotiated for it. A grant
// belongs to one grounding exercise:
//
//   exercise starts -> the server is asked whether a grant may be offered
//                   -> the participant is asked IN THE APP (default no)
//                   -> yes: the server is asked again and starts the lease,
//                      then the browser's own permission prompt opens the
//                      camera (held here, sent nowhere yet)
//                   -> the server is asked a third time ("started"); only
//                      after its yes does the state become "on", the
//                      indicator get its chance to show it, and THEN the
//                      track go on the call's video sender. Frames are never
//                      sent while the indicator says the camera is off.
//   exercise ends, or anything else in RELEASES below -> release()
//
// The lease (shared/videoPrototype.ts): from the yes onwards the grant lives
// only while the server keeps renewing it over the page's socket. No renewal
// for VIDEO_GRANT_LEASE_MS, or the socket dropping, releases the camera here
// without waiting to be told. No socket, no grant: an offer is not even made
// while the socket is down.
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
import {
  VIDEO_GRANT_HIDDEN_MS,
  VIDEO_GRANT_LEASE_MS,
  type VideoGrantEvent,
  type VideoGrantReason,
} from '../../../shared/videoPrototype';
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
  /** Is the page's socket to the server connected right now? The lease travels on it. */
  linkUp: () => boolean;
  /**
   * Resolves once the screen has had the chance to show the state just
   * published (the app waits for a paint). The camera track goes on the call
   * only after this. Defaults to resolving at once.
   */
  indicatorShown?: () => Promise<void>;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/** Stops after which no further grant is offered on the same call. */
const CLOSES_CALL: readonly VideoGrantReason[] = [
  'safety',
  'vendor_cut',
  'handoff',
  'call_end',
  'server_refused',
  'monitor_lost',
];
const FAILURES: readonly VideoGrantReason[] = [
  'permission_denied',
  'error',
  'server_refused',
  'lease_lost',
  'monitor_lost',
];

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
  'lease_lost',
  'monitor_lost',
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
  /** The server renewed the lease for this call (VIDEO_GRANT_LEASE_EVENT). */
  leaseRenewed(sessionId: unknown): void;
  /** The page's socket to the server dropped: the lease cannot be renewed. */
  linkLost(): void;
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
  /** Fires when the lease runs out; re-armed by every renewal. Null while no grant is past the yes. */
  let leaseTimer: unknown = null;
  /** A renewal has arrived since the participant's yes. */
  let leaseHeld = false;
  let leaseWaiters: Array<(held: boolean) => void> = [];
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

  function cancelLease(): void {
    if (leaseTimer !== null) {
      clearTimer(leaseTimer);
      leaseTimer = null;
    }
    leaseHeld = false;
    const waiting = leaseWaiters;
    leaseWaiters = [];
    for (const resolve of waiting) resolve(false);
  }

  function armLease(): void {
    if (leaseTimer !== null) clearTimer(leaseTimer);
    leaseTimer = setTimer(() => {
      leaseTimer = null;
      release('lease_lost');
    }, VIDEO_GRANT_LEASE_MS);
  }

  /** Resolves true at the next renewal, false when the grant is released first (the lease timer does that). */
  function waitForLease(): Promise<boolean> {
    if (leaseHeld) return Promise.resolve(true);
    return new Promise((resolve) => leaseWaiters.push(resolve));
  }

  function release(reason: VideoGrantReason): void {
    generation += 1;
    cancelHiddenTimer();
    cancelLease();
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
      // The lease travels on the socket: without it there is no grant to offer.
      if (!deps.linkUp()) return;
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
      // The lease travels on the socket: with it down the yes opens nothing,
      // and the question goes (recorded as declined, with the reason).
      if (!deps.linkUp()) {
        release('lease_lost');
        return;
      }
      const mine = ++generation;
      const { transceiver } = call;
      leaseHeld = false;
      state = 'requesting';
      changed();

      if (!(await send('accepted'))) {
        if (mine === generation) release('server_refused');
        return;
      }
      if (mine !== generation) return;
      // The server started the lease with its yes. From here the grant lives
      // only while renewals keep arriving.
      armLease();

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
      // Held from here on, so a release during the next awaits stops it. The
      // device is open, so the indicator (which reads this track) says so
      // from now; nothing is being sent yet.
      live = track;
      track.addEventListener('ended', onTrackEnded);
      changed();

      // No frame leaves before: a renewal has arrived, the server has said
      // yes to "started", and the indicator has had its chance to show it.
      if (!(await waitForLease()) || mine !== generation) return;

      if (!(await send('started'))) {
        if (mine === generation) release('server_refused');
        return;
      }
      if (mine !== generation) return;
      state = 'on';
      notice = null;
      changed();

      try {
        await (deps.indicatorShown?.() ?? Promise.resolve());
      } catch {
        if (mine === generation) release('error');
        return;
      }
      if (mine !== generation) return;

      try {
        await transceiver.sender.replaceTrack(track);
      } catch {
        if (mine === generation) release('error');
      }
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

    leaseRenewed(sessionId) {
      if (!call || sessionId !== call.sessionId) return;
      if (state !== 'requesting' && state !== 'on') return;
      // The server sends the first renewal with its yes to "accepted", and it
      // can arrive on the socket before that yes arrives over HTTP: it counts
      // once the yes is in (armLease below is only reached then).
      leaseHeld = true;
      if (leaseTimer === null) return;
      armLease();
      const waiting = leaseWaiters;
      leaseWaiters = [];
      for (const resolve of waiting) resolve(true);
    },

    linkLost() {
      if (state !== 'idle') release('lease_lost');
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
export function shouldNegotiateVideo(input: NegotiateVideoInput): boolean {
  return (
    input.serverSaidOpen === true &&
    input.perceptionIndicator === true &&
    !input.recovery &&
    !input.resumeFromChat &&
    !input.withoutVideo
  );
}

export interface NegotiateVideoInput {
  serverSaidOpen: boolean;
  perceptionIndicator: boolean;
  recovery: boolean;
  resumeFromChat: boolean;
  withoutVideo: boolean;
}

/**
 * The call start's one video step: add the send-only video line to the offer
 * when, and only when, shouldNegotiateVideo says so. Returns the transceiver,
 * or null when the offer stays the audio-only one. This is the only place in
 * the participant app that adds a video transceiver; it opens no camera.
 */
export function negotiateVideo<T>(
  pc: { addTransceiver(kind: 'video', init: { direction: 'sendonly' }): T },
  input: NegotiateVideoInput,
): T | null {
  if (!shouldNegotiateVideo(input)) return null;
  return pc.addTransceiver('video', { direction: 'sendonly' });
}

/** What is on screen, as far as a camera grant is concerned. */
export interface VideoGrantScreen {
  /** The tool overlay that is up (ToolUI kind), or null. */
  toolKind: string | null;
  /** The content-filter recovery screen is up. */
  moderationRecovery: boolean;
  /** The session is ending, or the post-session screen is up. */
  postSession: boolean;
  /** A study-status block or the signed-out screen is up. */
  statusBlock: boolean;
  /** The conversation is a typed chat, or a hand-off to one is on screen. */
  chat: boolean;
}

/**
 * Does something on screen take precedence over the camera grant? A crisis
 * or resource card, a safety plan, a recovery, ending or hand-off screen, or
 * any other tool overlay: the grant is released for the returned reason, and
 * the camera question, bar and notice are not drawn at all while it is up,
 * so nothing of the prototype can sit above crisis numbers. Null: nothing does.
 */
export function videoGrantYieldsTo(screen: VideoGrantScreen): VideoGrantReason | null {
  if (screen.moderationRecovery) return 'vendor_cut';
  if (screen.toolKind === 'resource' || screen.toolKind === 'safety_plan') return 'safety';
  if (screen.chat) return 'handoff';
  if (screen.postSession || screen.statusBlock) return 'call_end';
  if (screen.toolKind !== null) return 'exercise_end';
  return null;
}

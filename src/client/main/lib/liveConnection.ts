// Two things a GPT-Live call's WebRTC connection needs from the browser, moved
// out of App.tsx: noticing that it was lost, and getting the assistant's voice
// to actually play.

/** How long a dropped connection may take to come back by itself. */
export const DISCONNECT_GRACE_MS = 7_000;

export type ConnectionLoss =
  /** The connection failed outright. */
  | { kind: 'failed' }
  /** It dropped and was still down when the grace period ran out. */
  | { kind: 'not_recovered'; state: RTCPeerConnectionState };

export interface ConnectionWatch {
  /** Stop watching, grace period included. Nothing is reported after this. */
  stop: () => void;
}

/**
 * Report a lost connection (ai-therapist-117): `failed` at once;
 * `disconnected` can heal itself, so only when it has not within
 * DISCONNECT_GRACE_MS.
 *
 * `intercept` is asked first on each drop, and takes it over by returning true
 * (a return to voice that has not come up yet: the hand-off chat is still the
 * participant's session, so its failure must not end it).
 */
export function watchConnection(
  pc: RTCPeerConnection,
  on: { intercept: () => boolean; lost: (loss: ConnectionLoss) => void },
): ConnectionWatch {
  let grace: ReturnType<typeof setTimeout> | null = null;
  const clearGrace = () => {
    if (grace) clearTimeout(grace);
    grace = null;
  };
  pc.onconnectionstatechange = () => {
    const state = pc.connectionState;
    if ((state === 'failed' || state === 'disconnected') && on.intercept()) return;
    if (state === 'connected') {
      clearGrace();
    } else if (state === 'failed') {
      clearGrace();
      on.lost({ kind: 'failed' });
    } else if (state === 'disconnected') {
      grace ??= setTimeout(() => {
        grace = null;
        const now = pc.connectionState;
        if (now === 'disconnected' || now === 'failed') on.lost({ kind: 'not_recovered', state: now });
      }, DISCONNECT_GRACE_MS);
    }
  };
  return {
    stop: () => {
      clearGrace();
      pc.onconnectionstatechange = null;
    },
  };
}

/**
 * The events that actually unlock sound. On a touch screen that is the END of
 * a touch (pointerup, touchend, click), not pointerdown, which grants no
 * activation there: a single pointerdown-only retry would be refused again on
 * exactly the phone this is for.
 */
const UNLOCKING_GESTURES = ['pointerup', 'touchend', 'click', 'keydown'] as const;

/**
 * Start playback explicitly instead of relying on `autoplay` alone
 * (ai-therapist-348). A recovery session starts with no click, on a new audio
 * element, and on 2026-11-18 a participant on an iPhone said "I cannot hear
 * you" for the first 25 seconds of one while the transcript shows the
 * assistant speaking. A browser that refuses to start sound without a gesture
 * refuses silently with `autoplay`; play() rejects, so a refusal is reported
 * and retried on the participant's next touch.
 *
 * The retries stop once one play() succeeds, the call has ended, or
 * `isCurrent` says this element is no longer the session's.
 */
export function playAssistantAudio(
  audio: HTMLAudioElement,
  track: MediaStreamTrack,
  { isCurrent, onRefused }: { isCurrent: () => boolean; onRefused: (name: string) => void },
): void {
  void audio.play().catch((err: unknown) => {
    const name = err instanceof Error ? err.name : String(err);
    // AbortError is a play() overtaken by a newer source, not a refusal.
    if (name === 'AbortError') return;
    onRefused(name);
    const stopRetrying = () => UNLOCKING_GESTURES.forEach((g) => window.removeEventListener(g, retry, true));
    function retry() {
      if (!isCurrent() || track.readyState === 'ended') {
        stopRetrying();
        return;
      }
      void audio.play().then(stopRetrying, () => {});
    }
    UNLOCKING_GESTURES.forEach((g) => window.addEventListener(g, retry, true));
  });
}

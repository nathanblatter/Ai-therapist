// One GPT-Live call: its peer connection, events channel, microphone and
// timers, moved out of App.tsx. Whatever a call opens is opened here and let go
// of by its own release(), so a call that failed, was refused or ended cannot
// leave a microphone or a connection behind, or touch the call after it.
//
// The HTTP exchange that starts a call is lib/liveStart.ts, what its events mean
// is lib/liveEvents.ts, and what any of it does to the page is App.tsx.
import { watchConnection, type ConnectionLoss, type ConnectionWatch } from './liveConnection';

/** How long to wait for `session.started` after the SDP answer is applied. */
export const LIVE_START_TIMEOUT_MS = 20_000;
/** How long to wait for `session.closed` after asking the session to finish. */
export const LIVE_CLOSE_TIMEOUT_MS = 15_000;

export interface LiveCall {
  readonly pc: RTCPeerConnection;
  /** Report a lost connection (see watchConnection), until stopWatching() or release(). */
  watch: (on: { intercept: () => boolean; lost: (loss: ConnectionLoss) => void }) => void;
  stopWatching: () => void;
  /** Ask for the microphone and put it on the call. Rejects as getUserMedia does. */
  openMicrophone: () => Promise<MediaStream>;
  /** Stop sending the participant's voice; the call stays up. */
  silenceMicrophone: () => void;
  /**
   * Open the events channel. It and its listeners must exist BEFORE the offer is
   * made: the channel is negotiated in the SDP, and `session.started` can arrive
   * the moment the answer is applied.
   *
   * `closed` is told whether the vendor had finished the session first. A
   * transport close is not finalization: without `session.closed`, the final
   * usage for this session is unconfirmed.
   */
  openChannel: (on: {
    message: (data: string) => void;
    error: (e: Event) => void;
    closed: (finished: boolean) => void;
  }) => void;
  channelState: () => RTCDataChannelState | 'null';
  send: (event: Record<string, unknown>) => void;
  /** The assistant's audio. Register before applyAnswer so no track can land unheard. */
  onAssistantAudio: (on: (track: MediaStreamTrack, stream: MediaStream) => void) => void;
  applyAnswer: (sdp: string) => Promise<void>;
  /**
   * `expired` runs if started() or release() has not within
   * LIVE_START_TIMEOUT_MS. An answer can apply and `session.started` never land,
   * which would leave the participant on "Connecting..." with a session that is
   * already billing.
   */
  expectStart: (expired: () => void) => void;
  stopExpectingStart: () => void;
  /**
   * Ask the session to finish. Resolves at `session.closed` (finished()), or
   * after LIVE_CLOSE_TIMEOUT_MS having called `unconfirmed`. Null when there is
   * nothing to wait for: the channel is not open, or the session has finished.
   *
   * Nothing is closed here. The connection, the channel and the microphone must
   * stay alive until then: `session.closed` is the only thing that confirms
   * finalization and carries the final usage, and closing the transport straight
   * after asking is documented to prevent it from ever being delivered.
   */
  finish: (unconfirmed: () => void) => Promise<void> | null;
  /** `session.closed` arrived. True when finish() had asked for it. */
  finished: () => boolean;
  /** Hang up and let go of everything the call opened. Safe to call twice. */
  release: () => void;
}

export function createLiveCall(): LiveCall {
  const pc = new RTCPeerConnection();
  let watching: ConnectionWatch | null = null;
  let channel: RTCDataChannel | null = null;
  let startTimer: ReturnType<typeof setTimeout> | null = null;
  let closeWaiter: (() => void) | null = null;
  let hasFinished = false;

  const stopExpectingStart = () => {
    if (startTimer) clearTimeout(startTimer);
    startTimer = null;
  };

  return {
    pc,
    watch: (on) => {
      watching = watchConnection(pc, on);
    },
    stopWatching: () => watching?.stop(),

    openMicrophone: async () => {
      // The browser's built-in mic DSP suppresses steady background noise (fans,
      // hum, room tone) before audio ever reaches the model.
      const mic = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      try {
        pc.addTrack(mic.getTracks()[0], mic);
      } catch (err) {
        // The call ended while the browser was asking: nothing else holds this
        // stream, so nothing else would ever switch it off.
        mic.getTracks().forEach((track) => track.stop());
        throw err;
      }
      return mic;
    },
    silenceMicrophone: () => {
      pc.getSenders().forEach((sender) => {
        if (sender.track) sender.track.enabled = false;
      });
    },

    openChannel: (on) => {
      channel = pc.createDataChannel('oai-events');
      channel.addEventListener('error', on.error);
      channel.addEventListener('close', () => on.closed(hasFinished));
      channel.addEventListener('message', (e) => on.message(e.data as string));
    },
    channelState: () => channel?.readyState ?? 'null',
    send: (event) => channel?.send(JSON.stringify(event)),

    onAssistantAudio: (on) => {
      pc.ontrack = (e) => on(e.track, e.streams[0]);
    },
    applyAnswer: (sdp) => pc.setRemoteDescription({ type: 'answer', sdp }),

    expectStart: (expired) => {
      stopExpectingStart();
      startTimer = setTimeout(() => {
        startTimer = null;
        expired();
      }, LIVE_START_TIMEOUT_MS);
    },
    stopExpectingStart,

    finish: (unconfirmed) => {
      const open = channel;
      if (open?.readyState !== 'open' || hasFinished) return null;
      return new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          closeWaiter = null;
          resolve();
        };
        const timer = setTimeout(() => {
          unconfirmed();
          done();
        }, LIVE_CLOSE_TIMEOUT_MS);
        closeWaiter = done;
        try {
          open.send(JSON.stringify({ type: 'session.close', event_id: `close_${Date.now()}` }));
        } catch (error) {
          console.error('[Live] Failed to send session.close:', error);
          done();
        }
      });
    },
    finished: () => {
      hasFinished = true;
      const waiter = closeWaiter;
      waiter?.();
      return waiter !== null;
    },

    release: () => {
      stopExpectingStart();
      watching?.stop();
      channel?.close();
      pc.getSenders().forEach((sender) => sender.track?.stop());
      pc.close();
    },
  };
}

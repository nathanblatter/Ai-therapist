// Starting a GPT-Live call: the browser's offer, the one request to our server
// that creates the session, and what its answer means. Moved out of App.tsx.
//
// The offer goes to our own server, which holds the project key, runs the
// study's gates (consent, quiet hours, study status, rate limits) and only
// then creates the OpenAI session. App.tsx owns the page and the call itself.
import { videoStartMayRetryAudioOnly } from '../../../shared/videoPrototype';
import {
  classifySessionStartRefusal,
  type SessionStartErrorBody,
  type SessionStartRefusal,
} from './sessionStartResult';

/** Named so startSession() reports it as sdp_fetch_failed rather than a generic webrtc_failed. */
function requestError(message: string): Error {
  const err = new Error(message);
  err.name = 'SdpFetchError';
  return err;
}

/** How long the offer waits for ICE candidates. */
const ICE_GATHERING_TIMEOUT_MS = 10_000;

/**
 * Resolve once the peer connection has gathered all of its ICE candidates.
 *
 * GPT-Live takes the offer through a single HTTP request, so there is no
 * trickle-ICE path for candidates discovered after we send it — an offer posted
 * early just connects with fewer candidates. The timeout is a deliberate
 * compromise: a network that never reaches 'complete' (a stalled STUN server is
 * the usual cause) should still get a session rather than hang on Start.
 */
function waitForIceGathering(pc: RTCPeerConnection, timeoutMs: number): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', onStateChange);
      resolve();
    };
    const onStateChange = () => {
      if (pc.iceGatheringState === 'complete') finish();
    };
    const timer = setTimeout(() => {
      console.warn('[Live] ICE gathering did not complete in time; sending the offer as gathered.');
      finish();
    }, timeoutMs);
    pc.addEventListener('icegatheringstatechange', onStateChange);
  });
}

/**
 * Make the offer and return its SDP with every candidate in it. Call it once
 * the tracks, the data channel and all their listeners exist: they are
 * negotiated here.
 */
export async function createCallOffer(pc: RTCPeerConnection): Promise<string> {
  await pc.setLocalDescription(await pc.createOffer());
  await waitForIceGathering(pc, ICE_GATHERING_TIMEOUT_MS);
  const sdp = pc.localDescription?.sdp;
  if (!sdp) throw requestError('Missing local SDP offer');
  return sdp;
}

export interface LiveStartRequest {
  sdp: string;
  /** The current picker values. Sent explicitly (the request wins over saved
   *  preferences on the server) so they also apply to anonymous participants. */
  voice: string;
  language: string;
  checkin: unknown;
  /** Content-filter recovery (incident 2026-09-11). The server owns what this
   *  means: the crisis-support prompt, client delegation mode so there are no
   *  backend pauses, and no prior conversation history. Only the flag is sent,
   *  so there is no history for the browser to smuggle back in. */
  recovery: boolean;
  /** Return to voice from this text hand-off chat (ai-therapist-356). The
   *  server decides whether that chat's risk check has cleared. */
  resumeFromChat: string | null;
}

export type LiveStartAnswer =
  | {
      kind: 'created';
      sessionId: string;
      sdp: string;
      /** The API refuses instruction appends from this browser: every steer is server-side. */
      channelLocked: boolean;
      leadConversation: boolean;
      /** Video prototype: the server says video was negotiated for this call. */
      videoInput: boolean;
      voice?: string;
      language?: string;
      sessionLimits: { max_duration_minutes?: number } | null;
    }
  /** Video prototype: no vendor session was created for this offer; start again without the video line. */
  | { kind: 'retry_without_video' }
  /** Terminal for this attempt: no session exists, so nothing will ever arrive
   *  on the data channel (ai-therapist-227). */
  | { kind: 'refused'; refusal: SessionStartRefusal; body: SessionStartErrorBody | null }
  /** The request failed. A value rather than a throw, so the caller can stop asking for video first. */
  | { kind: 'failed'; error: Error }
  | { kind: 'already_active'; message?: string };

/** Ask our server for the session. Throws only when the network failed or a success made no sense. */
export async function requestLiveSession(
  request: LiveStartRequest,
  { videoOffered }: { videoOffered: boolean },
): Promise<LiveStartAnswer> {
  const { sdp, voice, language, checkin, recovery, resumeFromChat } = request;
  const response = await fetch('/api/live/session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sdp,
      voice,
      language,
      checkin,
      ...(recovery ? { recovery: true } : {}),
      ...(resumeFromChat ? { resume_from: resumeFromChat } : {}),
    }),
  });

  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as SessionStartErrorBody | null;
    // First, and only on the server's word that no vendor session exists:
    // retrying a start the vendor may have accepted could leave two calls. Any
    // other failure of a start with video is the ordinary failure it is.
    if (videoOffered && videoStartMayRetryAudioOnly(response.status, body)) return { kind: 'retry_without_video' };
    const refusal = classifySessionStartRefusal(response.status, body);
    if (refusal) return { kind: 'refused', refusal, body };
    return { kind: 'failed', error: requestError(`Live session request failed with status ${response.status}`) };
  }

  const data = await response.json();
  if (data.session?.exists) {
    console.warn('Active session already exists:', data.session.id);
    return { kind: 'already_active', message: data.message };
  }
  if (!data.session_id || !data.sdp) throw requestError('Live session response is missing session_id or sdp');
  return {
    kind: 'created',
    sessionId: data.session_id,
    sdp: data.sdp,
    channelLocked: data.data_channel_locked === true,
    leadConversation: data.lead_conversation === true,
    videoInput: data.video_input === true,
    voice: data.voice,
    language: data.language,
    sessionLimits: data.session_limits ?? null,
  };
}

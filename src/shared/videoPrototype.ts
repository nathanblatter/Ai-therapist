// Video input prototype: STAGE ONLY, NOT PART OF THE STUDY (harness PRD,
// "Video", staged path step 1).
//
// The PRD keeps two uses of video apart:
//   - video as MODEL INPUT: the assistant sees the participant during the
//     call and nothing is stored. This prototype explores it, on stage, with
//     test accounts.
//   - video as RESEARCH DATA: recordings stored or analysed. Ruled out. No
//     code here, or anywhere in the app, records, uploads, stores or
//     describes a picture.
//
// Three locks, every one decided on the SERVER
// (services/videoPrototype.service.ts). All three must hold or no camera code
// path can run:
//   1. the deployment is stage (DEMO_SITE=true; prod's compose file pins it
//      'false');
//   2. the system_config switch `video_input_prototype` is a literal
//      {"enabled": true} (migration 150 seeds it off; absent, malformed and
//      unreadable are off);
//   3. the account is signed in and is a demo, sandbox or researcher account,
//      never a study participant.
// The browser is told the outcome and never decides alone: it adds the video
// line to its call offer only after the server said the prototype is open,
// the server checks the three locks again when it creates the call, and again
// each time a camera grant is offered.
//
// This file is the vocabulary both sides share.

export const VIDEO_INPUT_PROTOTYPE_CONFIG_KEY = 'video_input_prototype';

/**
 * Voice models whose documentation says they accept video input
 * (docs/gpt-live.md, "gpt-live-1.2"). An exact list on purpose: a later model
 * id is not assumed to behave the same way.
 */
export const VIDEO_CAPABLE_MODELS: readonly string[] = ['gpt-live-1.2'];

/** The key GET /api/config/participant-experience carries ONLY when every lock holds. */
export const VIDEO_PROTOTYPE_HINT_KEY = 'videoInputPrototype';

/**
 * Did the server say the prototype is open for this browser session? Anything
 * but a literal `true` under the key is no: an error body, an older server,
 * a missing key.
 */
export function readVideoPrototypeHint(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false;
  return (body as Record<string, unknown>)[VIDEO_PROTOTYPE_HINT_KEY] === true;
}

/**
 * Characters that can hide a media line from a line-anchored test: a byte
 * order mark, zero-width characters and control characters other than tab,
 * CR and LF. Removed before the offer is examined (never from what is sent).
 */
// eslint-disable-next-line no-control-regex
const SDP_INVISIBLE = /[\uFEFF\u200B-\u200D\u2060\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/**
 * Could this SDP be asking for video? Tolerant on purpose, because a "no"
 * here lets an offer through with the locks unread: any `m=video`, in any
 * letter case, with any spacing around the `=`, anywhere in the text (not
 * only at the start of a line), counts, as does an offer hidden behind a
 * byte order mark or control characters. An offer this is unsure about is
 * treated as carrying video: with a lock closed it is refused, never
 * forwarded. A real audio-only offer contains no such text.
 */
export function sdpOffersVideo(sdp: unknown): boolean {
  if (typeof sdp !== 'string') return false;
  return /m\s*=\s*video/i.test(sdp.replace(SDP_INVISIBLE, ''));
}

/**
 * Does the SDP answer accept video the browser sends? True only when the
 * answer has a video section that is not rejected (port 0) and is not
 * marked inactive or send-only. Anything else is "no video".
 */
export function sdpAnswerAcceptsVideo(sdp: unknown): boolean {
  if (typeof sdp !== 'string') return false;
  const sections = sdp.split(/^(?=m=)/m).filter((s) => s.startsWith('m=video'));
  if (sections.length !== 1) return false;
  const section = sections[0];
  const port = /^m=video\s+(\d+)\s/.exec(section)?.[1];
  if (port === undefined || port === '0') return false;
  if (/^a=(inactive|sendonly)\s*$/m.test(section)) return false;
  return /^a=recvonly\s*$/m.test(section);
}

// ---- the grant record --------------------------------------------------------

/**
 * What is recorded about a camera grant, as rows in `client_events` (kind
 * `video_grant_<event>`): that one was offered, accepted or declined, started
 * and stopped, with the server's timestamp. Never a picture, never a
 * description of one.
 */
export const VIDEO_GRANT_EVENTS = ['offered', 'accepted', 'declined', 'started', 'stopped'] as const;
export type VideoGrantEvent = (typeof VIDEO_GRANT_EVENTS)[number];

export function isVideoGrantEvent(value: unknown): value is VideoGrantEvent {
  return typeof value === 'string' && (VIDEO_GRANT_EVENTS as readonly string[]).includes(value);
}

export const videoGrantEventKind = (event: VideoGrantEvent): string => `video_grant_${event}`;
export const VIDEO_GRANT_EVENT_KINDS: readonly string[] = VIDEO_GRANT_EVENTS.map(videoGrantEventKind);

/** Why a grant ended, or why the camera never came on. A fixed vocabulary. */
export const VIDEO_GRANT_REASONS = [
  /** The grounding exercise finished or was closed. */
  'exercise_end',
  /** The participant pressed "Turn camera off". */
  'participant_stopped',
  /** The participant said no in the app. */
  'participant_declined',
  /** The browser's own permission prompt was refused or dismissed. */
  'permission_denied',
  /** The camera could not be opened or attached, or anything else threw. */
  'error',
  /** The camera track ended by itself (unplugged, revoked, taken by the system). */
  'track_ended',
  /** A crisis flag, a clinical steer or the crisis card. */
  'safety',
  /** The voice vendor cut or closed the call. */
  'vendor_cut',
  /** The conversation moved to typed chat. */
  'handoff',
  /** The call ended. */
  'call_end',
  /** The tab was hidden for longer than VIDEO_GRANT_HIDDEN_MS. */
  'tab_hidden',
  /** The call's connection dropped or is reconnecting. */
  'reconnect',
  /** The server said the grant may not continue (a lock closed mid-call). */
  'server_refused',
  /** The server's lease was not renewed in time, or the page's socket to the server dropped. */
  'lease_lost',
  /** The server lost its own connection to the call, so nothing is watching it. */
  'monitor_lost',
] as const;
export type VideoGrantReason = (typeof VIDEO_GRANT_REASONS)[number];

export function isVideoGrantReason(value: unknown): value is VideoGrantReason {
  return typeof value === 'string' && (VIDEO_GRANT_REASONS as readonly string[]).includes(value);
}

/**
 * Stops after which the model is told the camera is off (VIDEO_MODEL_NOTE_OFF).
 * Every other stop happens while the crisis pipeline is steering the call or
 * the call is closing, and nothing of ours is appended then.
 */
export const VIDEO_GRANT_QUIET_NOTE_REASONS: readonly VideoGrantReason[] = [
  'exercise_end',
  'participant_stopped',
  'permission_denied',
  'error',
  'track_ended',
  'tab_hidden',
];

/** A hidden tab releases the camera after this long. */
export const VIDEO_GRANT_HIDDEN_MS = 3_000;

/** Socket event: the server tells the browser to release the camera now. */
export const VIDEO_GRANT_END_EVENT = 'session:video-grant-end';

/**
 * The lease. A grant is alive in the browser only while the server keeps
 * renewing it over the page's socket: the server sends VIDEO_GRANT_LEASE_EVENT
 * every VIDEO_GRANT_LEASE_RENEW_MS while the grant may continue, and the
 * browser releases the camera by itself when VIDEO_GRANT_LEASE_MS passes
 * without one, or the socket disconnects. So a "stop" the server could not
 * deliver (the socket was down) still stops the camera: silence is a stop.
 */
export const VIDEO_GRANT_LEASE_EVENT = 'session:video-grant-lease';
export const VIDEO_GRANT_LEASE_MS = 10_000;
export const VIDEO_GRANT_LEASE_RENEW_MS = 3_000;

/** The mint refuses an offer that carries video while a lock is closed. */
export const VIDEO_NOT_PERMITTED_ERROR = 'video_input_not_permitted';

/**
 * Set to `true` on a failed start's body when the offer carried video and the
 * vendor refused it outright (a 4xx that is not capacity or billing): no
 * vendor session exists, so starting again without video creates no second one.
 */
export const VIDEO_START_NO_VENDOR_SESSION_KEY = 'video_start_no_vendor_session';

/**
 * May a start that failed with video in its offer be tried once more as the
 * ordinary audio call? Only when the server said, in so many words, that no
 * vendor session was created: its own refusal of the video offer (409), or
 * the marker above. Any other failure (a 500 after the vendor accepted the
 * call, a timeout, a gate) is surfaced as the start error it is; retrying it
 * could leave two vendor sessions.
 */
export function videoStartMayRetryAudioOnly(status: unknown, body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const b = body as Record<string, unknown>;
  if (status === 409 && b.error === VIDEO_NOT_PERMITTED_ERROR) return true;
  return b[VIDEO_START_NO_VENDOR_SESSION_KEY] === true;
}

// ---- what the model is told (prototype only) -----------------------------------
//
// The vendor's video input gives the voice model the frames; these two lines
// are the only words this prototype adds, sent as quiet context
// (`session.thinking.append`) when a grant starts and when it stops. They do
// not ask the model to look for, describe or assess anything.

export const VIDEO_MODEL_NOTE_ON =
  '[The participant has chosen to share their camera for this grounding exercise only. ' +
  'Do not comment on their appearance or surroundings unless they ask you to. ' +
  'Do not store or repeat details of what you see. Do not announce this note.]';

export const VIDEO_MODEL_NOTE_OFF =
  "[The participant's camera is now off. You have no live view. " +
  'Do not refer to what you saw earlier. Do not announce this note.]';

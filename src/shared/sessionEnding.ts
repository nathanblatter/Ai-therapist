// How a session ended: the vocabulary (harness PRD, P3 "Honest endings").
//
// A session ends in one of three ways a participant can be shown:
//
//   finished          the participant ended it, or a planned rule did (the
//                     time limit, the goodbye the server approved, the study
//                     team closing it);
//   handed_to_person  it ended on the safety path: the session was flagged at
//                     high risk, or the study team wound it down in a crisis;
//   paused_our_side   something technical stopped it (the voice vendor cut
//                     the call, the connection dropped, part of our system
//                     failed).
//
// and the record keeps a fourth value, `unknown`, for an ending nobody could
// classify (the browser vanished and the server swept the session up, or the
// session ended before this record existed). Unknown is never rounded to
// "finished": a count of endings must be able to say how many it could not
// read.
//
// The CATEGORY is what the participant is shown; the REASON is the specific
// cause staff see. Both are stored per session by the server
// (services/sessionEnding.service.ts), whether or not the new end screens are
// switched on.
//
// Shared by the server (which classifies and stores), the browser (which
// names the cause only it can see, and falls back to this same classification
// when the server cannot be asked) and the tests of both.

export const END_CATEGORIES = ['finished', 'handed_to_person', 'paused_our_side', 'unknown'] as const;
export type EndCategory = (typeof END_CATEGORIES)[number];

export const END_REASONS = [
  // ---- finished ----
  /** The participant pressed End. */
  'participant_ended',
  /** The participant closed or left the page mid-session (the unload beacon). */
  'page_closed',
  /** The planned session length ran out (server timer; client timer on typed chat). */
  'duration_limit',
  /** The assistant's end_session, approved by the server, after its goodbye. */
  'model_ended',
  /** A member of the study team ended it from the dashboard. */
  'admin_ended',
  /** The age-eligibility safeguard (the participant said they are a minor). */
  'eligibility_end',
  /** The study team changed or removed the account during the session. */
  'account_changed',
  /** A hand-off chat ended because the conversation went back to a voice
   *  call: a continuation, never shown as an ending. */
  'continued_in_voice',
  // ---- the safety path ----
  /** The study team wound the session down during a crisis. */
  'crisis_wind_down',
  // ---- a technical problem ----
  /** The voice vendor's content filter ended the call. */
  'vendor_cut_content',
  /** The voice vendor's own session ceiling ended the call. */
  'vendor_cut_expired',
  /** The voice vendor closed the call for another reason, or without one. */
  'vendor_closed',
  /** The media or socket connection between the browser and the call dropped. */
  'connection_lost',
  /** The server lost its monitoring connection to the call and ended it. */
  'monitoring_lost',
  /** The voice service could not carry on (upstream loss, resume failed). */
  'voice_service_failed',
  /** The session was created but never came up. */
  'start_failed',
  /** Any other server-side failure that ended the session. */
  'server_error',
  /** A server restart or deploy: the server process that held the session
   *  went away and the session did not come back on the one that replaced it
   *  (see restartEvidence in services/sessionEnding.service.ts for exactly
   *  what the server must hold to say so). */
  'server_restarted',
  // ---- unknown ----
  /** The server swept the session up after a disconnect or long inactivity;
   *  it cannot tell a closed laptop from a dead network. */
  'abandoned',
  /** The browser asked to end the session and did not say why (an older page). */
  'unspecified',
  /** Ended, and nothing was recorded about why (before migration 144, or the
   *  write failed). */
  'not_recorded',
] as const;
export type EndReason = (typeof END_REASONS)[number];

export function isEndReason(value: unknown): value is EndReason {
  return typeof value === 'string' && (END_REASONS as readonly string[]).includes(value);
}

/**
 * The causes a browser may name when it asks the server to end a session.
 * Only what the browser is the one to know: who pressed what, and what its own
 * connection did. A cause outside this list is stored as `unspecified`.
 */
export const CLIENT_END_CAUSES = [
  'participant_ended',
  'page_closed',
  'duration_limit',
  'model_ended',
  'eligibility_end',
  'account_changed',
  'continued_in_voice',
  'vendor_cut_content',
  'vendor_cut_expired',
  'vendor_closed',
  'connection_lost',
  'start_failed',
  // The server said it ended the session; the server's own record says why.
  'server_ended',
] as const;
export type ClientEndCause = (typeof CLIENT_END_CAUSES)[number];

export function isClientEndCause(value: unknown): value is ClientEndCause {
  return typeof value === 'string' && (CLIENT_END_CAUSES as readonly string[]).includes(value);
}

/** The reason a browser-named cause is stored as. */
export function reasonFromClientCause(cause: unknown): EndReason {
  if (!isClientEndCause(cause) || cause === 'server_ended') return 'unspecified';
  return cause;
}

const BASE_CATEGORY: Record<EndReason, EndCategory> = {
  participant_ended: 'finished',
  page_closed: 'finished',
  duration_limit: 'finished',
  model_ended: 'finished',
  admin_ended: 'finished',
  eligibility_end: 'finished',
  account_changed: 'finished',
  continued_in_voice: 'finished',
  crisis_wind_down: 'handed_to_person',
  vendor_cut_content: 'paused_our_side',
  vendor_cut_expired: 'paused_our_side',
  vendor_closed: 'paused_our_side',
  connection_lost: 'paused_our_side',
  monitoring_lost: 'paused_our_side',
  voice_service_failed: 'paused_our_side',
  start_failed: 'paused_our_side',
  server_error: 'paused_our_side',
  server_restarted: 'paused_our_side',
  abandoned: 'unknown',
  unspecified: 'unknown',
  not_recorded: 'unknown',
};

/** Reasons the safety path never re-labels: no session to speak of, a
 *  continuation, or nothing known. */
const SAFETY_PATH_EXEMPT: ReadonlySet<EndReason> = new Set(['continued_in_voice', 'start_failed', 'not_recorded']);

/**
 * The category of an ending.
 *
 * @param safetyPath the session was flagged at HIGH risk when it ended (the
 *   level at which the on-call is paged and the crisis card is shown). Then
 *   the ending is the safety path's, whatever the mechanical cause: what the
 *   participant needs to read is what was done about their safety, and what
 *   staff need to see is that this session ended in a crisis.
 */
export function endingCategory(reason: EndReason, safetyPath: boolean): EndCategory {
  if (safetyPath && !SAFETY_PATH_EXEMPT.has(reason)) return 'handed_to_person';
  return BASE_CATEGORY[reason];
}

/**
 * What the sideband gap watch puts in the cause of an unmonitored ending that
 * had waited for a restarted server to re-attach
 * (services/sidebandGapWatch.service.ts enforceWaitingGaps: "... (not back
 * after a server restart)"). The ending service reads it to name the ending
 * `server_restarted`; a source-scan test holds the two files to this phrase.
 */
export const SIDEBAND_CAUSE_RESTART_MARKER = 'after a server restart';

/** The reason a server-side end is stored as, from the `reason` string the
 *  server's own end paths already pass around. Unrecognised: `server_error`,
 *  with the raw string kept in the record's detail. */
export function reasonFromServerEnd(raw: string | null | undefined): EndReason {
  switch (raw) {
    case 'duration_limit':
      return 'duration_limit';
    case 'model_end_session':
      return 'model_ended';
    case 'eligibility_minor_end':
      return 'eligibility_end';
    case 'account_changed':
      return 'account_changed';
    case 'crisis_wind_down':
      return 'crisis_wind_down';
    case 'sideband_lost':
      return 'monitoring_lost';
    case 'abandoned':
      return 'abandoned';
    case 'admin_ended':
      return 'admin_ended';
    // Grok voice (grokVoiceManager.failClosed): the vendor's side of the call
    // could not be reached, or dropped and could not be restored.
    case 'upstream_unavailable':
    case 'upstream_lost':
      return 'voice_service_failed';
    // Grok voice: the browser's socket went away and did not come back, or
    // never arrived (the participant's device or network, or ours).
    case 'client_disconnected':
      return 'connection_lost';
    case 'client_never_connected':
      return 'start_failed';
    default:
      return 'server_error';
  }
}

// ---------------------------------------------------------------------------
// Facts the end screen may state
// ---------------------------------------------------------------------------

/**
 * What the server can confirm about a session that has ended. The end screens
 * state a fact only when it is `yes`; `unknown` (the read failed or timed out)
 * is never shown as `no`, and never as `yes`.
 */
export interface EndingFacts {
  /** Was an on-call page about this participant's incident DELIVERED (or
   *  folded into one that was)? A page that was attempted and not delivered
   *  is `no`: nobody has been told. */
  teamAlerted: 'yes' | 'no' | 'unknown';
  /** Is any of the conversation stored for this session? */
  saved: 'yes' | 'nothing' | 'unknown';
}

export const ENDING_FACTS_UNKNOWN: EndingFacts = Object.freeze({ teamAlerted: 'unknown', saved: 'unknown' });

/** The body of GET /api/sessions/:id/ending. */
export interface SessionEndingView {
  sessionId: string;
  category: EndCategory;
  reason: EndReason;
  /** `server`: the server saw the cause itself. `client`: the browser named
   *  it. `derived`: nothing was recorded and this was worked out afterwards. */
  source: 'server' | 'client' | 'derived';
  /** Was the session flagged at high risk (what puts an ending on the safety
   *  path)? Null: the server could not read it. */
  safetyPath: boolean | null;
  facts: EndingFacts;
  /** The session this one continued in (a text hand-off or a return to
   *  voice), when there is one: then this was not an ending at all. */
  continuedIn: string | null;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

/** Parse the server's answer defensively: a malformed body is `null`, and the
 *  browser then falls back to what it saw itself. */
export function readSessionEndingView(body: unknown): SessionEndingView | null {
  if (typeof body !== 'object' || body === null) return null;
  const b = body as Record<string, unknown>;
  if (typeof b.sessionId !== 'string' || !isEndReason(b.reason)) return null;
  if (typeof b.category !== 'string' || !(END_CATEGORIES as readonly string[]).includes(b.category)) return null;
  const facts = (typeof b.facts === 'object' && b.facts !== null ? b.facts : {}) as Record<string, unknown>;
  return {
    sessionId: b.sessionId,
    category: b.category as EndCategory,
    reason: b.reason,
    source: oneOf(b.source, ['server', 'client', 'derived'] as const, 'derived'),
    safetyPath: typeof b.safetyPath === 'boolean' ? b.safetyPath : null,
    facts: {
      teamAlerted: oneOf(facts.teamAlerted, ['yes', 'no', 'unknown'] as const, 'unknown'),
      saved: oneOf(facts.saved, ['yes', 'nothing', 'unknown'] as const, 'unknown'),
    },
    continuedIn: typeof b.continuedIn === 'string' ? b.continuedIn : null,
  };
}

// ---------------------------------------------------------------------------
// What the participant was shown
// ---------------------------------------------------------------------------

/**
 * What the browser put on screen when the session ended, as it reports it.
 *
 * - `honest_*`: one of the three end screens (the `honest_endings` switch on).
 * - `legacy`: the path from before the switch: a toast where there was one,
 *   and the "Session complete" screen.
 * - `continuation`: nothing ended on screen; the conversation carried on in
 *   typed chat or in a new voice call.
 * - `recovery`: the content-filter recovery screen stayed up (the hand-off
 *   could not be opened); it has its own wording and the crisis lines.
 * - `signed_out`: the account-changed screen covered everything.
 * - `start_failed`: the session never came up; the start-failure notice.
 */
export const END_SCREENS = [
  'honest_finished',
  'honest_safety',
  'honest_paused',
  'legacy',
  'continuation',
  'recovery',
  'signed_out',
  'start_failed',
] as const;
export type EndScreen = (typeof END_SCREENS)[number];

export function isEndScreen(value: unknown): value is EndScreen {
  return typeof value === 'string' && (END_SCREENS as readonly string[]).includes(value);
}

export function honestScreenFor(category: EndCategory): EndScreen {
  if (category === 'handed_to_person') return 'honest_safety';
  if (category === 'paused_our_side') return 'honest_paused';
  return 'honest_finished';
}

/** Reasons the legacy path already words specifically (the participant's own
 *  End, the time-limit notices, the goodbye, the age-eligibility notice). */
const LEGACY_SPECIFIC: ReadonlySet<EndReason> = new Set([
  'participant_ended',
  'duration_limit',
  'model_ended',
  'eligibility_end',
]);
/** Reasons with nobody at the screen to read a message. */
const NOBODY_PRESENT: ReadonlySet<EndReason> = new Set(['page_closed', 'abandoned']);
/** What the server may rename a swept (`abandoned`) session to. The reason
 *  alone does not say nobody was there: a vendor cut with the participant
 *  still at the screen has the same one. Only together with `swept`. */
const SWEPT_RENAMED_TO: ReadonlySet<EndReason> = new Set([
  'server_restarted',
  'vendor_cut_content',
  'vendor_cut_expired',
]);

/**
 * Did this session end on a generic message (the PRD's measure: "no session
 * ends on a generic 'call ended unexpectedly' message")?
 *
 * `yes`: the browser showed the legacy path for an ending that path has no
 * specific words for (a lost connection, a vendor close, a server failure, an
 * ending on the safety path): the "connection was lost" toast and "Session
 * complete". `no`: an honest end screen, a continuation, a screen with its own
 * wording, or nobody there to read one. `unknown`: the browser never said what
 * it showed.
 */
export function endedOnGenericMessage(input: {
  category: EndCategory;
  reason: EndReason;
  screen: EndScreen | null;
  continued: boolean;
  /** The abandon sweep ended it (detail.reported_reason is `abandoned`),
   *  whatever the server then named as the cause. */
  swept?: boolean;
}): 'yes' | 'no' | 'unknown' {
  if (input.continued || input.reason === 'continued_in_voice') return 'no';
  if (input.screen === null) {
    const nobody = NOBODY_PRESENT.has(input.reason) || (input.swept === true && SWEPT_RENAMED_TO.has(input.reason));
    return nobody ? 'no' : 'unknown';
  }
  if (input.screen !== 'legacy') return 'no';
  if (input.category === 'handed_to_person') return 'yes';
  return LEGACY_SPECIFIC.has(input.reason) ? 'no' : 'yes';
}

// Timing of a cut by the vendor's safety filter.
import { STEER_RESUME_CHECK_MS } from './steers.js';

/**
 * A reply the vendor's filter stopped, on a session it then leaves open
 * (ai-therapist-413).
 *
 * The typed-chat hand-off (ai-therapist-356) starts at `session.closed` with
 * reason `content`. The vendor documents a second outcome ("Others cut off
 * assistant audio for the remainder of its current speech and emit an `error`
 * event without ending the session"), and a close can also arrive late: in
 * one of four explicit-intent runs on 2026-11-26 the reply stopped after "I'm
 * really sorry" and the close followed about 2.3 to 4.9 s later instead of
 * the usual 0.5 s, during which the vendor refused every steer ("The session
 * is closing and cannot accept new client events"). GPT-Live does not speak
 * unprompted, so until a close arrives the participant has a connected call
 * and nothing said on it.
 *
 * With LIVE_FILTERED_REPLY_HANDOFF=on the sideband waits
 * FILTERED_REPLY_CLOSE_GRACE_MS after the `content_filter` error. If by then
 * the session has not closed and the assistant has not spoken again, and the
 * session is at high risk or its risk cannot be read, it is handled exactly as
 * a content cut: `session:moderation-terminated` to the browser (which tears
 * the call down and starts the typed-chat hand-off, wording chosen by
 * textHandoff.service as for any cut), the paging decision and the record. A
 * session that is readable and not at high risk is left alone: the filter also
 * stops ordinary phrases, and a calm call must not be ended for one.
 *
 * Off by default (an env var, not a system_config flag, for the reason given
 * at liveOpeningDelivery): ending a voice call from our side is a change to
 * what a participant experiences, and it has not been run against the live
 * service.
 */
export function liveFilteredReplyHandoff(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.LIVE_FILTERED_REPLY_HANDOFF?.trim().toLowerCase() === 'on';
}
/**
 * How long the vendor gets to close the session itself, and the model to speak
 * again, after a filtered reply. The same wait as the first steer-silence
 * check: long enough for the usual close (0.5 to 0.7 s after the error), and a
 * vendor close that arrives after it finds the hand-off already made.
 */
export const FILTERED_REPLY_CLOSE_GRACE_MS = STEER_RESUME_CHECK_MS[0];

/** A `session.closed` reason=content this soon after a `content_filter` error
 *  is the same cut, and keeps the turn state read at the error. */
export const VENDOR_CUT_STATE_REUSE_MS = 10_000;

/** A `session.closed` reason=content this soon after a `content_filter` error is the same cut: its turns are recorded once. */
export const VENDOR_CUT_RECORD_REUSE_MS = 10_000;

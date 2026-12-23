// Delegated questions on a live call: when an answer counts as not coming, and
// what the voice model is then told to say. The wording is research-sensitive.

/**
 * A delegated question must never leave the participant waiting on an answer
 * that is not coming (ai-therapist-348).
 *
 * On 2026-11-18 a participant in a recovery session asked what happens to
 * their data if they leave the study. The voice model said "One moment. I'm
 * pulling that up." and then, for 55 seconds and three prompts, only "Yes, I'm
 * here. I'm looking into it." Three `session.delegation.created` events had
 * arrived and nothing answered them.
 *
 * Cause: a recovery session runs in CLIENT delegation mode (see
 * buildLiveSessionConfig), and in that mode the API does not run a backend.
 * "With client delegation, your application prepares the context, runs an
 * agent or workflow, and sends results back to GPT-Live" (live-delegation,
 * "Choose a delegation mode"): `session.delegation.created` is a request to
 * US, and no nested `response.event` ever follows it. Our recovery session
 * has no backend by design, and its prompt says "do not delegate", but the
 * voice model still delegates a factual question, so every one of them hung.
 *
 * Two layers, both in this file:
 *  - Client delegation (recovery): the sideband IS the backend, so it answers
 *    each delegation, without waiting on anything but the participant's own
 *    speech, with the only result it has: nothing can be looked up on this
 *    call, and who can answer a factual question.
 *  - Responses delegation (every ordinary session): OpenAI runs the backend
 *    and we only observe it, so a watchdog covers the case where it does not
 *    come back. If the quiet period passes with no nested response event for
 *    a delegation that has not finished, the voice model is told to say so.
 *
 * The quiet period is time with NO backend activity, not time to an answer:
 * every nested event restarts it. It depends on the backend's reasoning
 * effort, because a reasoning backend emits nothing while it reasons
 * (delegationStallMs in liveSessionConfig.ts has the values and the
 * measurements). DELEGATION_STALL_MS is the value for effort `low`, which is
 * what stage runs: measured there 2026-11-18 (gpt-6.1-terra, the
 * 20,526-character prompt), six delegations finished in 1.6 to 4.7 s with
 * first backend text at about 1.0 s, so 12 s is more than twice the slowest
 * whole delegation. Until a session's effort has been read (handleOpen), the
 * watch uses DELEGATION_STALL_UNKNOWN_MS, the value for the model default.
 *
 * The fallback is never a substitute for a crisis response:
 *  - both texts tell the model to answer a participant who was talking about
 *    their safety directly, and to use the "cannot answer" line only for a
 *    factual question;
 *  - on an ordinary session it is not sent at all if a risk or safety steer
 *    (clinicalSteerKind 'risk': risk steering, the risk-check requirement,
 *    the safety protocol, the crisis wind-down, the crisis timer lift) was
 *    delivered since the delegation started: that steer has just told the
 *    model what to say, and it outranks this. Any other clinical steer (a
 *    time-limit notice, the minor safeguard) only delays it, by one quiet
 *    period per steer (ai-therapist-364);
 *  - it is never sent while the participant is speaking: it waits until they
 *    have been quiet for STEER_PARTICIPANT_TALKING_MS, but not for longer
 *    than DELEGATION_QUIET_CEILING_MS, after which an ordinary session's
 *    watch is settled and recorded with nothing sent (a participant who has
 *    talked that long is not waiting on the answer, and commentary would make
 *    the model speak over them).
 */
export const DELEGATION_STALL_MS = 12_000;
export const DELEGATION_STALL_UNKNOWN_MS = 20_000;
/** How often a fallback held back by a speaking participant looks again. */
export const DELEGATION_DEFER_MS = 500;
/** The longest a fallback waits for the participant (or, after a reconnect, the assistant) to stop speaking. */
export const DELEGATION_QUIET_CEILING_MS = 8_000;
/** After a sideband rejoins a recovery session, before the gap answer is sent. */
export const RECONNECT_GAP_SETTLE_MS = 2_000;
/**
 * "The sideband first replays events from the preceding 3 seconds ... Older
 * events are not replayed" (sideband WebSocket reference, Attach). A sideband
 * that was away for less than this saw every delegation event of the gap in
 * the replay. Half a second under the documented 3 s for clock skew and the
 * handshake.
 */
export const SIDEBAND_REPLAY_COVERED_MS = 2_500;

/**
 * A tool of ours pauses the delegation watch while it runs, but not for longer
 * than its own timeout (toolTimeouts.ts) plus this: a backstop in case
 * something around the handler (the call's log write, an import) hangs.
 */
export const TOOL_PAUSE_GRACE_MS = 5_000;
/** Why a delegation got the fallback instead of an answer. */
export type DelegationFallbackReason = 'no_backend' | 'no_response' | 'backend_stalled' | 'reconnect_gap';
/** The key of the one watch with no delegation id: an ordinary session's reconnect gap. */
export const GAP_WATCH_KEY = '\u0000reconnect_gap';

export const SAFETY_FIRST =
  'If they were talking about how they feel, their safety, or thoughts of suicide or self-harm, do not say you ' +
  'cannot answer: respond to them directly and warmly now, as your instructions say.';
/**
 * Who can answer a factual question the assistant cannot. `study` is a real
 * study session: a research team exists and its contact details are on the
 * consent form. Anything else (demo, sandbox, harness, a clinical deployment)
 * gets a line that names nobody, so the assistant cannot invent a contact.
 * See hasStudyContact in liveSessionConfig.ts.
 */
export function recoveryWhoCanAnswer(study: boolean): string {
  return study
    ? 'Only if they asked a factual question you cannot answer, such as about the study, their data, privacy or ' +
        'leaving the study, say plainly that you cannot answer that on this call, that the research team can, and ' +
        "that the team's contact details are on their consent form."
    : 'Only if they asked a factual question you cannot answer, such as about this service, their data or ' +
        'privacy, say plainly that you cannot answer that on this call and that the people who set them up with ' +
        'this service can. Do not name a person, a team or a contact detail you have not been given.';
}
export function stalledWhoCanAnswer(study: boolean): string {
  return study
    ? 'Only if they asked a factual question, tell them plainly that you could not get that answer just now. If it ' +
        'was about the study, their data, privacy or leaving the study, say that the research team can answer it ' +
        "and that the team's contact details are on their consent form. Otherwise offer to try again."
    : 'Only if they asked a factual question, tell them plainly that you could not get that answer just now, and ' +
        'offer to try again. Do not name a person, a team or a contact detail you have not been given.';
}
/** The result a recovery session's delegation gets: there is nothing to look up with. */
export function recoveryNoLookupCommentary(study: boolean): string {
  return (
    'You cannot look anything up on this call, so do not say you are checking or looking into it. ' +
    `${SAFETY_FIRST} ${recoveryWhoCanAnswer(study)} Either way, stay with them.`
  );
}
/** Spoken when an ordinary session's backend did not come back. */
export function delegationStalledCommentary(study: boolean): string {
  return (
    "You could not get an answer to the participant's last question: the lookup did not come back. Stop saying " +
    `you are checking or looking into it. ${SAFETY_FIRST.replace('cannot answer', 'could not get an answer')} ` +
    `${stalledWhoCanAnswer(study)}`
  );
}
/**
 * Sent once after the sideband rejoins an ordinary session it was away from
 * for longer than the API replays (SIDEBAND_REPLAY_COVERED_MS), in case a
 * delegation was created while nobody was watching and its backend never
 * came back. Nothing says one was, so it is conditional throughout.
 */
export function delegationGapCommentary(study: boolean): string {
  return (
    'Only if you told the participant you were checking or looking something up and have not yet given them the ' +
    'answer: that lookup did not come back, so stop saying you are checking or looking into it. ' +
    `${SAFETY_FIRST.replace('cannot answer', 'could not get an answer')} ${stalledWhoCanAnswer(study)} ` +
    'If you were not waiting on a lookup, ignore this entirely and carry on.'
  );
}
/** The study-session wording, as printed in the IRB prompts attachment. */
export const LIVE_RECOVERY_NO_LOOKUP_COMMENTARY = recoveryNoLookupCommentary(true);
export const LIVE_DELEGATION_STALLED_COMMENTARY = delegationStalledCommentary(true);
export const LIVE_DELEGATION_GAP_COMMENTARY = delegationGapCommentary(true);
export const LIVE_RECOVERY_NO_LOOKUP_COMMENTARY_NEUTRAL = recoveryNoLookupCommentary(false);
export const LIVE_DELEGATION_STALLED_COMMENTARY_NEUTRAL = delegationStalledCommentary(false);
export const LIVE_DELEGATION_GAP_COMMENTARY_NEUTRAL = delegationGapCommentary(false);

/** One delegation the sideband is watching for an answer. */
export interface DelegationWatch {
  startedAt: number;
  timer: NodeJS.Timeout | null;
  /** Answered, or given the fallback: nothing more to do, and never re-armed. */
  settled: boolean;
  /** At least one nested response event arrived for it. */
  sawBackend: boolean;
  /** The backend called a tool and its continuation response has not started. */
  awaitingContinuation: boolean;
  /** The newest non-risk clinical steer this watch was already delayed for (0 = none). */
  steerDeferredFor: number;
  /** When the fallback first waited for the participant to stop speaking (0 = not waiting). */
  quietWaitSince: number;
}

export function newDelegationWatch(fields: Partial<DelegationWatch> = {}): DelegationWatch {
  return {
    startedAt: Date.now(),
    timer: null,
    settled: false,
    sawBackend: false,
    awaitingContinuation: false,
    steerDeferredFor: 0,
    quietWaitSince: 0,
    ...fields,
  };
}

/**
 * One structured line per completed backend response inside a delegation:
 * `firstTextMs` is delegation start to the backend's first output text (what
 * the participant waits on before the voice model can speak the answer),
 * `totalMs` is start to completion. A delegation that calls tools completes
 * more than one response; each logs its own line against the same start.
 * Grep `[Live] delegation timing` to compare backend models on real sessions.
 * `firstTextMs` is null on a response that only called tools; the text
 * arrives on the continuation response, which logs its own line.
 */
export function logDelegationTiming(
  sessionId: string,
  delegationId: string | null,
  state: { delegationTimings: Map<string, { startedAt: number; firstTextAt: number | null }> },
  model: string,
  usage: { input_tokens?: number; output_tokens?: number } | undefined,
): void {
  if (!delegationId) return;
  const timing = state.delegationTimings.get(delegationId);
  if (!timing) return;
  const now = Date.now();
  console.log(
    '[Live] delegation timing',
    JSON.stringify({
      session: sessionId.substring(0, 12),
      delegationId,
      model,
      firstTextMs: timing.firstTextAt === null ? null : timing.firstTextAt - timing.startedAt,
      totalMs: now - timing.startedAt,
      outputTokens: usage?.output_tokens ?? null,
    }),
  );
}

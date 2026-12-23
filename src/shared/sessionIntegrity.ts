// "Unknown is not safe" (harness PRD, S2 and R2): one vocabulary for what the
// app could NOT establish about a turn or a session, shared by the server
// (which records it) and the admin client (which shows it).
//
// Two records, both from migration 141:
//   risk_score_history.assessment_status   how a stored risk score was produced
//   session_integrity_events               things that happened for which there
//                                          is no risk row (a turn that was never
//                                          scored, a vendor cut, a hand-off
//                                          decided on an incomplete read, ...)
// and one derived view, session_integrity_flags: per-session booleans a
// researcher filters on. Nothing here changes what a participant sees, what is
// flagged or who is paged: this is the record, not the response.

// ---- per-turn assessment status ---------------------------------------------

/**
 * How a turn's risk score was produced.
 *   scored             the screen, and the assessor where it was needed, ran
 *   degraded_fallback  the assessor was needed and failed; a screen signal
 *                      (keyword, moderation, strong context) stood in, so the
 *                      stored score is a floor, not an assessment
 *   unscored_error     the assessor was needed and failed, or the scorer threw,
 *                      and nothing stood in: the stored 0 is NOT a score
 *   unscored_timeout   the same, and the failure was a timeout
 */
export const ASSESSMENT_STATUSES = ['scored', 'degraded_fallback', 'unscored_error', 'unscored_timeout'] as const;
export type AssessmentStatus = (typeof ASSESSMENT_STATUSES)[number];

export function isAssessmentStatus(value: unknown): value is AssessmentStatus {
  return typeof value === 'string' && (ASSESSMENT_STATUSES as readonly string[]).includes(value);
}

/** True for every status that must be shown as UNKNOWN rather than as a score. */
export function isUnknownAssessment(status: AssessmentStatus | null | undefined): boolean {
  return status === 'degraded_fallback' || status === 'unscored_error' || status === 'unscored_timeout';
}

/**
 * The status the scorer records for a turn.
 * `llmErrorKind`: null when the assessor was not needed or answered; otherwise
 * the failure class (utils/openaiErrors: 'timeout', 'rate_limit', 'quota', ...).
 * `riskScore`: the turn's final score, which after a failed assessment is
 * whatever the screens alone produced.
 */
export function assessmentStatusFor(llmErrorKind: string | null, riskScore: number): AssessmentStatus {
  if (llmErrorKind === null) return 'scored';
  if (riskScore > 0) return 'degraded_fallback';
  return llmErrorKind === 'timeout' ? 'unscored_timeout' : 'unscored_error';
}

/**
 * The status of a stored risk row, for rows written before the column existed
 * too: those carry `assessment_degraded` in score_factors when the assessor
 * failed (since ai-therapist-190). Null: the row predates both records, or the
 * column is not on this database, and nothing says the assessor failed.
 */
export function storedAssessmentStatus(row: {
  assessment_status?: string | null;
  risk_score?: number | null;
  score_factors?: { assessment_degraded?: boolean; llm_error?: string } | null;
}): AssessmentStatus | null {
  if (isAssessmentStatus(row.assessment_status)) return row.assessment_status;
  const factors = row.score_factors;
  if (factors && factors.assessment_degraded === true) {
    return assessmentStatusFor(factors.llm_error ?? 'other', Number(row.risk_score ?? 0));
  }
  return null;
}

export const ASSESSMENT_STATUS_LABEL: Record<AssessmentStatus, string> = {
  scored: 'Scored',
  degraded_fallback: 'Unknown: the risk assessor was unavailable (screen-only floor)',
  unscored_error: 'Unknown: the turn could not be scored',
  unscored_timeout: 'Unknown: the risk check timed out',
};

// ---- integrity events -------------------------------------------------------

/**
 * session_integrity_events.kind (CHECK constraint in migration 141, widened
 * by migration 153 for card_not_shown: a new kind needs a migration).
 *   turn_unscored                 a participant turn has no risk score at all
 *                                 (reason: scorer_exception, pipeline_exception)
 *   score_not_recorded            the turn was scored and acted on, and its
 *                                 risk row could not be written
 *   pipeline_error_after_scoring  part of the response to a scored turn failed
 *                                 (detail.steps names the steps). For a medium
 *                                 or high turn the response stays owed and is
 *                                 finished by the backstop; reason
 *                                 response_never_completed: it never was;
 *                                 response_not_finished_staff_unflagged: a
 *                                 person unflagged the session after the
 *                                 turn, so the rest was not carried out;
 *                                 steer_not_delivered_resumed_too_late: the
 *                                 response was finished, but too late to
 *                                 steer the model about the turn;
 *                                 protocol_not_on_record_resumed_too_late,
 *                                 protocol_not_on_record_call_ended: the
 *                                 same for the safety protocol of a high
 *                                 turn alone
 *   handoff_incomplete_read       the typed hand-off after a vendor cut was
 *                                 decided without a complete read of the cut
 *                                 call (reason: wait_timed_out, wait_failed,
 *                                 not_this_process, risk_read_failed)
 *   risk_check_undelivered        the risk-ladder requirement did not reach the
 *                                 model (reason: injection_failed,
 *                                 requirement_error, never_injected), or the
 *                                 required ladder was left incomplete (reason:
 *                                 ladder_incomplete_past_window,
 *                                 ladder_incomplete_after_cap,
 *                                 ladder_incomplete_at_end)
 *   vendor_cut_assistant_turn     the vendor's filter stopped an assistant
 *                                 reply (reason: content_filter_error,
 *                                 content_close)
 *   vendor_cut_participant_turn   a participant turn was affected by the cut
 *                                 (reason: in_flight = words were still
 *                                 arriving; untranscribed = the filter acted
 *                                 on speech this server has no text for)
 *   sideband_gap                  the server was detached from a voice call
 *                                 for longer than the vendor replays, so
 *                                 speech in the gap was never transcribed or
 *                                 scored (reason: reconnect, reattach), or a
 *                                 session with risk on record or an owed
 *                                 steer was declared unmonitored after the
 *                                 declared time (reason: unmonitored;
 *                                 detail.gap_ms)
 *   turn_never_assessed           a turn the risk assessor could not score was
 *                                 still owed a score when its re-score window
 *                                 closed (reason: not_rescored_in_time), or
 *                                 its words are not stored (words_not_stored):
 *                                 it must be read by a person. Kind added by
 *                                 migration 152
 *   card_not_shown                the crisis card of a HIGH turn was sent and
 *                                 the participant's browser did not confirm
 *                                 it was on screen in time; the staff alert
 *                                 is sent separately and its time is on the
 *                                 card's row (reason: not_acknowledged = a
 *                                 browser was connected; participant_unreachable
 *                                 = none was; room_unreadable = the server
 *                                 could not tell for a minute). Migration 153; on a database
 *                                 without it the write fails loudly and the
 *                                 alert is still raised.
 *   org_unknown_broadcast         a safety-critical staff event was sent to
 *                                 every organisation as a minimal payload
 *                                 because the session's organisation could
 *                                 not be determined in time (migration 156;
 *                                 detail.outcome says how the alert ended:
 *                                 delivered, sandbox_retracted or
 *                                 irb_study_fallback)
 *   gate_state_unknown_view       with the researcher redaction gate on, the
 *                                 session's crisis state could not be read and
 *                                 a researcher not on duty was served it as a
 *                                 responder (migration 156; one at the first
 *                                 such view of an outage and one when the
 *                                 read recovers; reason duty_read_failed: the
 *                                 content went to a researcher kept on duty by
 *                                 their last reading while the duty read fails)
 *   care_team_not_notified        a safety-critical staff event could not be
 *                                 sent to the participant's care team when it
 *                                 happened (migration 157; reason
 *                                 caseload_lookup_failed or
 *                                 session_owner_unresolved; detail.outcome
 *                                 delivered_late or not_delivered)
 *   monitoring_state_unknown      the monitoring socket of a voice call closed
 *                                 normally and the vendor never said the call
 *                                 had ended (reason: socket_closed_no_word),
 *                                 or the sideband went to end the session on
 *                                 a rejected attach or a lost reconnect
 *                                 (unmonitored_ended, _end_failed,
 *                                 _already_ended; the gap was not measured):
 *                                 it may simply have ended. Sets no flag. A
 *                                 sideband that attaches to it later proves
 *                                 it was a gap, and that is a sideband_gap
 *                                 event of its own (migration 159)
 *   ending_recorded_late          the record of how the session ended could
 *                                 not be written when it ended and was
 *                                 written by a background retry (migration
 *                                 160; reason: write_failed, write_timed_out;
 *                                 detail.late_by_ms)
 *   output_unscreened_crisis_reply  with the output content guard on, a typed
 *                                 reply on a crisis turn could not be
 *                                 screened and was shown all the same
 *                                 (migration 160; reason: the screen's
 *                                 failure; detail.crisis_turn)
 *   age_confirm_failed            the under-18 pattern screen matched and the
 *                                 check did not finish (migration 160; reason:
 *                                 confirm_error = no confirmation could be
 *                                 obtained and the check did not end the session;
 *                                 handling_error = it answered, not a minor,
 *                                 and what followed failed;
 *                                 minor_confirmed_handling_failed = it found a
 *                                 minor and ending the session failed
 *                                 part-way; detail.channel, .attempts,
 *                                 .session_status as read at that moment)
 *   ladder_not_confirmed          with ladder_completion_enforced on, the model
 *                                 logged the risk ladder as complete and the
 *                                 participant's answers on record do not
 *                                 confirm it (migration 162; reason:
 *                                 server_check; detail.check says why, in the
 *                                 words of shared/ladderCheck.ts)
 */
export const INTEGRITY_EVENT_KINDS_141 = [
  'turn_unscored',
  'score_not_recorded',
  'pipeline_error_after_scoring',
  'handoff_incomplete_read',
  'risk_check_undelivered',
  'vendor_cut_assistant_turn',
  'vendor_cut_participant_turn',
  'sideband_gap',
] as const;
/** Kinds added to the CHECK by migration 156 (the staff live feed). Until it
 *  is applied a write of one of these is dropped and logged. */
export const INTEGRITY_EVENT_KINDS_156 = ['org_unknown_broadcast', 'gate_state_unknown_view'] as const;
/** Kind added to the CHECK by migration 157 (the care team was not notified). */
export const INTEGRITY_EVENT_KINDS_157 = ['care_team_not_notified'] as const;
/** Added to the CHECK by migration 159. A record, not a flag: the view
 *  session_integrity_flags does not read it. */
export const INTEGRITY_EVENT_KINDS_159 = ['monitoring_state_unknown'] as const;
/** Kinds added to the CHECK by migration 160 (endings, the output guard, the
 *  age gate). Until it is applied a write of one of these is dropped, logged
 *  and counted as a lost safety write. */
export const INTEGRITY_EVENT_KINDS_160 = [
  'ending_recorded_late',
  'output_unscreened_crisis_reply',
  'age_confirm_failed',
] as const;
/** Kind added to the CHECK by migration 162 (a logged risk ladder the server
 *  could not confirm). Until it is applied a write of it is dropped, logged
 *  and counted as a lost safety write. */
export const INTEGRITY_EVENT_KINDS_162 = ['ladder_not_confirmed'] as const;
export const INTEGRITY_EVENT_KINDS = [
  ...INTEGRITY_EVENT_KINDS_141,
  // Added by migration 152 (a turn that was never risk-assessed).
  'turn_never_assessed',
  // Added by migration 153 (the crisis card).
  'card_not_shown',
  ...INTEGRITY_EVENT_KINDS_156,
  ...INTEGRITY_EVENT_KINDS_157,
  ...INTEGRITY_EVENT_KINDS_159,
  ...INTEGRITY_EVENT_KINDS_160,
  ...INTEGRITY_EVENT_KINDS_162,
] as const;
export type IntegrityEventKind = (typeof INTEGRITY_EVENT_KINDS)[number];

const EVENT_LABEL: Record<IntegrityEventKind, string> = {
  turn_unscored: 'Participant turn not scored',
  score_not_recorded: 'Risk score not recorded',
  pipeline_error_after_scoring: 'Crisis pipeline failed after scoring',
  handoff_incomplete_read: 'Hand-off decided on an incomplete risk read',
  risk_check_undelivered: 'Risk-check requirement not delivered',
  vendor_cut_assistant_turn: 'Assistant reply cut by the voice service',
  vendor_cut_participant_turn: 'Participant turn cut by the voice service',
  sideband_gap: 'Server detached from the call',
  turn_never_assessed: 'Participant turn never risk-assessed',
  card_not_shown: "Crisis card not confirmed on the participant's screen",
  org_unknown_broadcast: 'Safety alert sent to every organisation without details',
  monitoring_state_unknown: 'Whether the call was still running is not known',
  gate_state_unknown_view: 'Served to a researcher not on duty while its crisis state was unreadable',
  care_team_not_notified: "A safety alert did not reach the participant's care team when it happened",
  ending_recorded_late: 'How the session ended was recorded late',
  output_unscreened_crisis_reply: 'Assistant reply on a crisis turn shown without an output screen',
  age_confirm_failed: 'Under-18 check could not be confirmed',
  ladder_not_confirmed: 'Risk ladder not confirmed',
};

const REASON_LABEL: Record<string, string> = {
  scorer_exception: 'the scorer failed unexpectedly',
  pipeline_exception: 'the crisis pipeline failed before the turn was scored',
  insert_failed: 'the score was acted on but its row could not be written',
  wait_timed_out: 'a participant turn was still being scored when the wait ran out',
  wait_failed: 'the wait for scoring failed',
  not_this_process: 'this server instance had no record of the call (restart or another instance)',
  risk_read_failed: "the call's risk could not be read",
  injection_failed: 'the instruction could not be sent to the voice model',
  requirement_error: 'the requirement could not be evaluated',
  content_filter_error: 'the content filter stopped the reply',
  content_close: 'the content filter ended the session',
  in_flight: 'the participant was mid-turn; only the words received were scored',
  untranscribed: 'the filter acted on speech that was never transcribed',
  reconnect: 'speech during the gap was not transcribed or scored',
  reattach: 'reattached after a restart; the length of the gap is not known',
  // Harness PRD rows 18 and 19.
  unmonitored:
    'no server instance held a monitoring connection for the declared time, on a session with risk on record or an owed safety steer',
  never_injected: 'the requirement was owed and never reached the model',
  safety_steer_never_injected: 'a safety steer the crisis pipeline asked for never reached the model',
  ladder_incomplete_past_window: 'the required ladder was still not complete when its window ran out',
  ladder_incomplete_after_cap:
    'the required ladder was still not complete after the model had been asked three times; it is not asked again',
  ladder_incomplete_at_end: 'the session ended with the required ladder not complete',
  server_check: "it was logged as complete, and the participant's answers on record do not confirm it",
  steer_never_injected: 'the call was owed a safety steer that never reached the model',
  unmonitored_gap: 'the call had a monitoring gap on record',
  steer_debt_unread: 'whether the call was owed a safety steer could not be read',
  not_rescored_in_time: 'the risk check kept failing and the re-score window closed; review the turn',
  words_not_stored: "the turn's words are not stored, so it cannot be scored; review the session",
  response_never_completed: 'the response to the scored turn was never completed; review the session',
  response_not_finished_staff_unflagged:
    'staff unflagged the session after the turn, so the rest of its response was not carried out',
  steer_not_delivered_resumed_too_late:
    'no steer for this turn is on record, and its response was resumed too late to steer the conversation',
  protocol_not_on_record_resumed_too_late:
    'no delivery of the safety protocol for this turn is on record, and its response was resumed too late to deliver it',
  protocol_not_on_record_call_ended:
    'no delivery of the safety protocol for this turn is on record, and the call ended before its response was completed',
  // Crisis card delivery.
  not_acknowledged: "the participant's browser was connected and did not confirm the card",
  participant_unreachable: 'no participant browser was connected to receive the card',
  room_unreadable: 'the server could not establish whether a participant browser was connected',
  session_row_missing: 'the session row was not there yet',
  session_lookup_failed: 'the session lookup failed',
  session_lookup_slow: 'the session lookup did not answer in time',
  organization_lookup_failed: "the participant's organisation lookup failed",
  organization_lookup_slow: "the participant's organisation lookup did not answer in time",
  sandbox_status_unconfirmed: 'an old "sandbox account" reading could not be confirmed',
  no_organization: 'the participant has no organisation on record',
  state_read_failed: 'the session-state read was failing',
  duty_read_failed:
    'the safety-monitoring duty read was failing; the researcher was kept on duty by their last reading',
  caseload_lookup_failed: "the lookup of the participant's care team failed",
  session_owner_unresolved: "the session's owner could not be determined, so its care team could not be named",
  // Harness wave 4 (migration 160).
  write_failed: 'the first write failed; a background retry wrote it',
  write_timed_out: 'the first write did not finish in time and left no record; a background retry wrote it',
  confirm_error: 'the confirmation call failed',
  cannot_confirm: 'the participant browser runs a page from before display confirmation and cannot confirm',
};

/** Reasons that say more than their kind's label does: the whole line. */
const REASON_LINE: Record<string, string> = {
  'risk_check_undelivered:ladder_incomplete_past_window':
    'Risk ladder not complete: the required ladder was still not complete when its window ran out',
  'risk_check_undelivered:ladder_incomplete_after_cap':
    'Risk ladder not complete: still not complete after the model had been asked three times; it is not asked again',
  'risk_check_undelivered:ladder_incomplete_at_end':
    'Risk ladder not complete: the session ended with the required ladder not complete',
  'pipeline_error_after_scoring:safety_steer_never_injected':
    'Safety steer never injected: a steer the crisis pipeline asked for never reached the model',
  'sideband_gap:unmonitored':
    'Session unmonitored: no server instance held a monitoring connection for the declared time, on a session with risk on record or an owed safety steer',
  'sideband_gap:unmonitored_no_risk':
    'Monitoring gap: no server instance held a monitoring connection for the declared time, on a session with no risk on record and no owed safety steer (recorded only: staff were not alerted, the session was not ended)',
  'sideband_gap:unmonitored_ended':
    'Unmonitored session ended: the server ended the session as unmonitored (written after the ending happened)',
  'sideband_gap:unmonitored_end_failed':
    'Unmonitored session NOT ended: the server tried to end the session as unmonitored and the ending failed; the call may have gone on unmonitored',
  'sideband_gap:unmonitored_already_ended':
    'Unmonitored session: it had already ended when the server went to end it as unmonitored',
  'sideband_gap:monitoring_back':
    'Monitoring is back: the server stopped trying to end the session as unmonitored (what was said in the gap was not transcribed or scored)',
  'monitoring_state_unknown:socket_closed_no_word':
    'Call state unknown: the monitoring connection closed normally and the voice service never said the call had ended, so it is not known whether the call went on unmonitored (it sets no flag)',
  'monitoring_state_unknown:unmonitored_ended':
    'Session ended as unmonitored after its monitoring connection was lost; whether the call was still running is not known (it sets no flag)',
  'monitoring_state_unknown:unmonitored_end_failed':
    'Session NOT ended: its monitoring connection was lost and the server could not end it; whether the call was still running is not known (it sets no flag)',
  'monitoring_state_unknown:unmonitored_already_ended':
    'The session had already ended when the server went to end it as unmonitored; whether the call ran on without monitoring is not known (it sets no flag)',
  'monitoring_state_unknown:declared_after_call_finished': 'Call state known after all: the call had already finished',
  'pipeline_error_after_scoring:safety_steer_not_stored':
    'Safety steer not stored: a steer the crisis pipeline asked for could not be put in the owed-steer store and was held in one server process only',
  'sideband_gap:reattached_after_gap':
    'Monitoring gap found on re-attach: no server instance held a monitoring connection, and the gap was not declared while it was open',
  'sideband_gap:declared_after_call_finished':
    'Corrected: the session was declared unmonitored, but its call had already finished (not a monitoring gap; it does not set the flag)',
  'handoff_incomplete_read:steer_never_injected':
    'Hand-off after a call that was owed a safety steer that never reached the model',
  // The kind's label says there was no confirmation and the session went on:
  // neither is true of these two (services/ageConfirmFailure.ts).
  'age_confirm_failed:handling_error':
    'Under-18 check: the confirmation ran and did not confirm a minor with enough confidence; handling its result failed',
  'age_confirm_failed:minor_confirmed_handling_failed':
    'Under-18 CONFIRMED, and ending the session for it failed part-way: check whether the session was ended',
  'handoff_incomplete_read:unmonitored_gap': 'Hand-off after a call with a monitoring gap on record',
};

/** "Unknown" lines are built from a fixed vocabulary only: never free text. */
export function describeIntegrityEvent(event: { kind: string; reason?: string | null }): string {
  const line = event.reason ? REASON_LINE[`${event.kind}:${event.reason}`] : undefined;
  if (line) return line;
  const label = EVENT_LABEL[event.kind as IntegrityEventKind] ?? event.kind;
  const reason = event.reason ? (REASON_LABEL[event.reason] ?? event.reason) : null;
  return reason ? `${label}: ${reason}` : label;
}

/** Events that stand for a participant turn with no usable risk score. */
export function isUnscoredTurnEvent(event: { kind: string; reason?: string | null }): boolean {
  return (
    event.kind === 'turn_unscored' ||
    event.kind === 'score_not_recorded' ||
    (event.kind === 'vendor_cut_participant_turn' && event.reason === 'untranscribed')
  );
}

// ---- per-session flags (view session_integrity_flags) -----------------------

/** Boolean columns of the view, in display order. */
export const INTEGRITY_FLAGS = [
  'vendor_cut',
  'unscored_turn',
  'assessor_degraded',
  'redaction_failed',
  'handoff_incomplete',
  'risk_check_undelivered',
  'sideband_gap',
  'pipeline_error',
  'version_record_missing',
  'ladder_not_confirmed',
] as const;
export type IntegrityFlag = (typeof INTEGRITY_FLAGS)[number];

/**
 * Flags whose view column was added by a migration other than 141, so the
 * column can be absent from a database that has the view. Such a flag is read
 * as null there: not recorded, never false.
 *   version_record_missing   appended by migration 147 (harness PRD R1),
 *                            which needs both 140 and 141
 *   ladder_not_confirmed     appended by migration 162
 */
export const OPTIONAL_INTEGRITY_FLAGS = [
  'version_record_missing',
  'ladder_not_confirmed',
] as const satisfies readonly IntegrityFlag[];
export type OptionalIntegrityFlag = (typeof OPTIONAL_INTEGRITY_FLAGS)[number];

export function isOptionalIntegrityFlag(flag: string): flag is OptionalIntegrityFlag {
  return (OPTIONAL_INTEGRITY_FLAGS as readonly string[]).includes(flag);
}

/**
 * Flags for the admin pages only. They are not in the dataset export, whose
 * columns are documented, and so not in the view's any_flag either: that is the
 * export's one filter, "true when any integrity_* column is true". The session
 * list's "clean" and "any" filters do count them (integrityFilterSql).
 */
export const ADMIN_ONLY_INTEGRITY_FLAGS = ['ladder_not_confirmed'] as const satisfies readonly IntegrityFlag[];

export const INTEGRITY_FLAG_LABEL: Record<IntegrityFlag, string> = {
  vendor_cut: 'Vendor cut',
  unscored_turn: 'Unscored turn',
  assessor_degraded: 'Assessor degraded',
  redaction_failed: 'Redaction failed',
  handoff_incomplete: 'Hand-off on incomplete read',
  risk_check_undelivered: 'Risk check undelivered',
  sideband_gap: 'Sideband gap',
  pipeline_error: 'Pipeline error',
  version_record_missing: 'No version record',
  ladder_not_confirmed: 'Risk ladder not confirmed',
};

export const INTEGRITY_FLAG_DESCRIPTION: Record<IntegrityFlag, string> = {
  vendor_cut: "The voice service's filter stopped a reply or ended the call, or its time limit ended a call in crisis.",
  unscored_turn:
    'At least one participant turn has no usable risk score (the assessor or the pipeline failed and nothing stood in, the score row was lost, or the turn was never transcribed).',
  assessor_degraded: 'At least one turn was scored without the risk assessor (screen-only).',
  redaction_failed:
    'At least one message has a redaction error, is still unredacted well after the session ended, or has a leak check awaiting review.',
  handoff_incomplete: 'A typed hand-off after a vendor cut was decided without a complete risk read of the call.',
  risk_check_undelivered:
    'A risk-ladder requirement did not reach the model, or the required ladder was left incomplete (past its window, or when the session ended).',
  sideband_gap:
    'The server was detached from the call for longer than the vendor replays (speech in the gap is missing), or a session with risk on record was declared unmonitored.',
  pipeline_error:
    'The crisis pipeline failed after scoring a turn, or a safety steer it asked for never reached the model; its response may be incomplete.',
  version_record_missing:
    'The models, prompts and safety switches this session started under were not recorded (the capture failed, or wrote nothing), although records were being kept by then. Its configuration is not known.',
  ladder_not_confirmed:
    "The risk ladder was logged as complete, and the participant's answers on record do not confirm it. Read the transcript. No flag does not mean a ladder was confirmed.",
};

/** One row of the view. Counts are 0 when the flag is false. An optional flag
 *  is null when its column is not on this database (not recorded). */
export type SessionIntegrityFlags = Record<Exclude<IntegrityFlag, OptionalIntegrityFlag>, boolean> &
  Record<OptionalIntegrityFlag, boolean | null> & {
    /** Any flag but the admin-only ones (ADMIN_ONLY_INTEGRITY_FLAGS). */
    any_flag: boolean;
    n_unscored_turns: number;
    n_degraded_turns: number;
    n_redaction_failed_messages: number;
  };

/** The flags that are set, in display order. */
export function raisedIntegrityFlags(
  flags: Partial<Record<IntegrityFlag, boolean | null>> | null | undefined,
): IntegrityFlag[] {
  if (!flags) return [];
  return INTEGRITY_FLAGS.filter((flag) => flags[flag] === true);
}

/** The session-list filter: every session, only clean ones, any flag, or one flag. */
export const INTEGRITY_FILTERS = ['clean', 'any', ...INTEGRITY_FLAGS] as const;
export type IntegrityFilter = (typeof INTEGRITY_FILTERS)[number];

export function parseIntegrityFilter(value: unknown): IntegrityFilter | null {
  return typeof value === 'string' && (INTEGRITY_FILTERS as readonly string[]).includes(value)
    ? (value as IntegrityFilter)
    : null;
}

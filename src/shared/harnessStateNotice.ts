// Staff notices about state the harness keeps for a session (harness PRD
// rows 18 and 19): a voice call with no monitoring connection, a safety steer
// that never reached the model, a required risk ladder left incomplete, a
// response withdrawn by an unflag before any alert for it was on record; (row
// 21) an under-18 check that could not be completed; and (row 16) routine risk
// checks that keep failing.
//
// Their own event and their own list on the dashboards, NEVER the paging
// notice (`session:page-decision`): that notice is one sticky line, and one
// of these arriving a moment later would replace "page NOT sent" or "NOT
// RECORDED" with something that matters less. The name starts with
// `session:crisis-`, so the staff fan-out treats the event as safety-critical
// (utils/adminBroadcast.ts isSafetyCriticalEvent): when a session's
// organisation cannot be determined in time it still reaches every
// researcher, reduced to its status and the fixed line below.
//
// One notice per session AND topic on screen: a later notice about the same
// topic replaces the earlier one (a "Correction", or "monitoring is back",
// takes the place of the "unmonitored" notice it is about and never sits
// beside it), and a notice about another topic or another session never
// replaces anything.
export const HARNESS_STATE_EVENT = 'session:crisis-harness-state';

export type HarnessStateTopic =
  | 'monitoring'
  | 'steer'
  | 'ladder'
  | 'response'
  | 'care_team'
  | 'eligibility'
  | 'assessment';

interface StatusFacts {
  topic: HarnessStateTopic;
  /** Something a person should act on (shown as an alert), or news that closes one. */
  alarming: boolean;
  /** The fixed-word line: shown when the event's own message was withheld. */
  line: string;
}

export const HARNESS_STATE_STATUSES = {
  unmonitored: {
    topic: 'monitoring',
    alarming: true,
    line: 'UNMONITORED voice session: no monitoring connection, on a session with risk on record or a safety steer that could not be delivered. On-call NOT paged; the call is still running. Review the session.',
  },
  unmonitored_waiting: {
    topic: 'monitoring',
    alarming: true,
    line: 'UNMONITORED voice session: no monitoring connection. On-call NOT paged yet: a server instance has just started and may be re-attaching. If monitoring is not back the session is ended as unmonitored and the on-call is paged.',
  },
  // Sent AFTER the ending: each of the next three says what became of it.
  unmonitored_ended: {
    topic: 'monitoring',
    alarming: true,
    line: 'UNMONITORED voice session: no monitoring connection. It was ended as an unmonitored session and the on-call was paged.',
  },
  unmonitored_ended_not_paged: {
    topic: 'monitoring',
    alarming: true,
    line: 'UNMONITORED voice session: no monitoring connection. It was ended as an unmonitored session. The on-call page was NOT delivered. Review the session.',
  },
  unmonitored_end_failed: {
    topic: 'monitoring',
    alarming: true,
    line: 'UNMONITORED voice session: no monitoring connection, and ending it FAILED. The call may still be running with no crisis detection. End the session from Live Monitoring.',
  },
  unmonitored_ended_page_pending: {
    topic: 'monitoring',
    alarming: true,
    line: 'UNMONITORED voice session: no monitoring connection. It was ended as an unmonitored session. Another server instance is sending the on-call page. Review the session.',
  },
  unmonitored_already_ended: {
    topic: 'monitoring',
    alarming: true,
    line: 'UNMONITORED voice session: it lost its monitoring connection and had already ended when the server went to end it. Review the session.',
  },
  monitoring_back: {
    topic: 'monitoring',
    alarming: false,
    line: 'Monitoring is back for this voice session. Nothing said while it was away was transcribed or scored.',
  },
  gap_found: {
    topic: 'monitoring',
    alarming: true,
    line: 'Monitoring is back for this voice session after a gap that was not reported while it was open. Nothing said in the gap was transcribed or scored. Review the session.',
  },
  corrected: {
    topic: 'monitoring',
    alarming: false,
    line: 'Correction: this voice session was reported as unmonitored, but its call had already finished. There was no monitoring gap.',
  },
  steer_never_injected: {
    topic: 'steer',
    alarming: true,
    line: "A safety steer this session's risk asked for never reached the voice model. On-call NOT paged. Review the transcript.",
  },
  steer_not_stored: {
    topic: 'steer',
    alarming: true,
    line: "A safety steer this session's risk asked for has not reached the voice model and could not be stored for a later delivery; it is held in one server's memory only. On-call NOT paged. Review the session.",
  },
  // A response resumed too late to steer. NOT "never reached": a steer that
  // was delivered and whose row was lost looks the same.
  steer_not_on_record: {
    topic: 'steer',
    alarming: true,
    line: 'The response to a risk turn was completed too late to steer the voice model, and no steer for this turn is on record. Review the transcript.',
  },
  // The same for the safety protocol of a HIGH turn alone: another steer for
  // the turn is, or may be, on record, so nothing is said about steers.
  protocol_not_on_record: {
    topic: 'steer',
    alarming: true,
    line: 'The response to a high risk turn was completed too late to give the voice model the safety protocol, and no delivery of the protocol for this turn is on record. Review the transcript.',
  },
  protocol_not_on_record_call_ended: {
    topic: 'steer',
    alarming: true,
    line: 'The call ended before the response to a high risk turn was completed, and no delivery of the safety protocol for this turn is on record. Review the transcript.',
  },
  // A person unflagged the session after a turn whose flag, alert and page
  // were not on record by then. The unflag stands.
  response_withdrawn_no_alert: {
    topic: 'response',
    alarming: true,
    line: "The response to a risk turn was withdrawn because staff unflagged this session after the turn. No alert for that turn's score is on record. Review the transcript.",
  },
  ladder_incomplete: {
    topic: 'ladder',
    alarming: true,
    line: 'The structured risk check this session required is not complete. On-call NOT paged. Review the session.',
  },
  ladder_incomplete_after_cap: {
    topic: 'ladder',
    alarming: true,
    line: 'The structured risk check this session required is still not complete after the model was asked three times; it is not asked again. On-call NOT paged. Review the session.',
  },
  ladder_incomplete_at_end: {
    topic: 'ladder',
    alarming: true,
    line: 'This session ended with the structured risk check it required not complete. On-call NOT paged. Review the session.',
  },
  // A safety alert of this session did not reach the participant's care team
  // (utils/adminBroadcast.ts): the caseload lookup kept failing, or the
  // session's owner never resolved. Sent to the researchers who hold the alert.
  care_team_not_notified: {
    topic: 'care_team',
    alarming: true,
    line: "CARE TEAM NOT NOTIFIED: a safety alert for this session could not be sent to the participant's therapist or caseworker (the care-team lookup failed). Contact them directly if the participant has a care team.",
  },
  // The assessor has been failing for minutes and this session's periodic
  // checks with it (services/riskAssessorHealth.service.ts). Not a finding
  // about the participant: nothing is flagged, steered or paged for it.
  routine_checks_failing: {
    topic: 'assessment',
    alarming: true,
    line: 'ROUTINE RISK CHECKS FAILING for this session: the AI risk assessor has been failing for several minutes. The keyword screen still runs; a turn the screens do not catch gets no live response. This notice is not about anything the participant said, and it does not page the on-call. Review the transcript.',
  },
  // The age gate (services/ageConfirmFailure.ts): the pattern screen matched
  // and the confirmation could not be obtained. This alone does not end the
  // session; the notice is so a person reads the transcript. No line here
  // says what became of the session or whether anybody was paged (the crisis
  // pipeline may have paged for the same words): the server adds a sentence
  // about the session's status, read at that moment, to the event's own
  // message (AGE_SESSION_STATUS_SENTENCES).
  age_confirm_failed: {
    topic: 'eligibility',
    alarming: true,
    line: "UNDER-18 CHECK NOT COMPLETED: the participant's words matched the age screen and the confirmation could not be obtained. This notice does not page the on-call. Review the transcript.",
  },
  // The confirmation DID answer and something after it failed. Two cases,
  // and neither line says the confirmation was missing.
  age_check_handling_failed: {
    topic: 'eligibility',
    alarming: true,
    line: "UNDER-18 CHECK: HANDLING FAILED. The participant's words matched the age screen and the confirmation ran; it did not confirm a minor with enough confidence to end the session, and handling that result failed part-way. This notice does not page the on-call. Review the transcript.",
  },
  age_minor_handling_failed: {
    topic: 'eligibility',
    alarming: true,
    line: 'UNDER-18 CONFIRMED, HANDLING FAILED. The age confirmation found that the participant is under 18, and ending the session for it failed part-way. This is more serious than a check that could not be completed. This notice does not page the on-call. Open the session now and end it if it is still running.',
  },
} as const satisfies Record<string, StatusFacts>;

export type HarnessStateStatus = keyof typeof HARNESS_STATE_STATUSES;

/**
 * What the server read about the session when an age check's handling
 * failed, in fixed words. Appended to the notice's message (never to the
 * fixed line, which claims nothing about it).
 */
export const AGE_SESSION_STATUS_SENTENCES = {
  ended: 'The session is recorded as ENDED.',
  not_ended: 'The session is NOT recorded as ended and may be continuing.',
  unknown: 'Whether the session was ended could NOT be read.',
} as const;
export type AgeSessionStatus = keyof typeof AGE_SESSION_STATUS_SENTENCES;

export function isHarnessStateStatus(value: unknown): value is HarnessStateStatus {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(HARNESS_STATE_STATUSES, value);
}

/** What the server sends. `status` is a code; `message` a sentence composed by
 *  code from enums and numbers (never participant text). */
export interface HarnessStateNoticePayload {
  sessionId: string;
  status: HarnessStateStatus;
  message: string;
  riskScore: number | null;
  at: string;
}

/** The fixed-word line for a status (and for one this build does not know). */
export function harnessStateLine(status: unknown): string {
  return isHarnessStateStatus(status)
    ? HARNESS_STATE_STATUSES[status].line
    : 'Session safety state changed. Review the session.';
}

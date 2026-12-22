// Researcher redaction gate (harness PRD R3, ai-therapist-491): the vocabulary
// the server and the admin client share.
//
// The rule the gate enforces, when system_config.researcher_redaction_gate is
// a literal {"enabled": true}: nothing derived from raw content reaches a
// researcher view unless redaction succeeded AND was checked. A row whose
// state is not known to be clean is withheld, and says so with one of the
// reasons below. Unknown is not clean.
//
// The server side lives in services/researcherRedactionGate.service.ts (who
// gets which view), db/redactionVerifiedSql.ts (when a message row counts as
// verified) and utils/researcherGateScrub.ts (which raw-derived fields are
// withheld). docs/data-access-boundary.md section 8 describes the whole rule.

/** system_config key of the switch. Off unless the row is {"enabled": true}. */
export const RESEARCHER_REDACTION_GATE_CONFIG_KEY = 'researcher_redaction_gate';

/** Why a message row's text is withheld from a researcher. */
export const REDACTION_HOLD_REASONS = [
  /** Redaction was attempted and failed or was rejected: no redacted text. */
  'redaction_failed',
  /** Redaction has not produced text yet (the job has not run or not finished). */
  'redaction_pending',
  /** Redacted, but the leak check has not run on this text (never checked, or
   *  the text was edited after its last check or review). */
  'leak_check_pending',
  /** The leak check was attempted and did not produce an answer. */
  'leak_check_errored',
  /** The leak check says an identifier may remain; nobody has reviewed it. */
  'leak_flagged',
  /** Text that was written into the redacted column without going through
   *  redaction or a check (old notable-moment bookmarks, staff messages). */
  'legacy_unverified',
  /** A notable-moment bookmark: the model's sentence about the conversation,
   *  stored in the raw column only. These rows are outside the redaction
   *  scope, so no redacted copy is ever made and there is nothing to serve. */
  'not_redacted',
] as const;

export type RedactionHoldReason = (typeof REDACTION_HOLD_REASONS)[number];

export function isRedactionHoldReason(value: unknown): value is RedactionHoldReason {
  return typeof value === 'string' && (REDACTION_HOLD_REASONS as readonly string[]).includes(value);
}

/** One line a member of staff reads in place of the withheld text. */
export const REDACTION_HOLD_LABELS: Record<RedactionHoldReason, string> = {
  redaction_failed: 'Pending verification: redaction failed for this message',
  redaction_pending: 'Pending verification: this message has not been redacted yet',
  leak_check_pending: 'Pending verification: the leak check has not run on this text',
  leak_check_errored: 'Pending verification: the leak check could not run',
  leak_flagged: 'Pending verification: the leak check flagged this message for review',
  legacy_unverified: 'Pending verification: this text was stored without redaction and has not been checked',
  not_redacted: 'Withheld: this note was written from the unredacted conversation and has no redacted copy',
};

/** Short names for the Data Retention breakdown. */
export const REDACTION_HOLD_SHORT_LABELS: Record<RedactionHoldReason, string> = {
  redaction_failed: 'Redaction failed',
  redaction_pending: 'Redaction pending',
  leak_check_pending: 'Leak check pending',
  leak_check_errored: 'Leak check errored',
  leak_flagged: 'Leak flagged, not reviewed',
  legacy_unverified: 'Legacy unverified text',
  not_redacted: 'Notable moment, never redacted',
};

/**
 * Why a raw-derived field (a crisis note, the assessor's reasoning, a judge's
 * rationale, a participant's verbatim answer) is withheld. These fields are
 * written by a model or a person reading the raw conversation and have no
 * redacted copy, so under the gate a researcher does not receive them outside
 * the live-response cases.
 */
export const RAW_DERIVED_WITHHELD_REASON = 'raw_derived_not_redacted';

export const RAW_DERIVED_WITHHELD_LABEL =
  'Withheld until redacted: this text was written from the unredacted conversation and has no redacted copy';

/** The marker a scrubbed row carries beside its kept (structured) fields. */
export interface RedactionWithheldMarker {
  /** Names of the fields that exist on the record and were not sent. */
  fields: string[];
  reason: typeof RAW_DERIVED_WITHHELD_REASON;
}

/**
 * On what basis a researcher was given the view they got of one session.
 *   gate_off         the switch is off: the view is what it always was
 *   not_researcher   therapists and other roles are not subject to the gate
 *   crisis_response  the session carries a crisis flag nobody has removed
 *   recent_high_risk the session is active and a high-severity risk score or
 *                    crisis event was recorded for it in the last
 *                    RECENT_HIGH_RISK_MINUTES (the alert can reach staff
 *                    before the flag row lands)
 *   on_duty          the session is active and the researcher has declared
 *                    safety-monitoring duty
 *   state_unknown    the session is active and whether it is flagged or at
 *                    high risk could not be read: served, so an outage never
 *                    blinds a response to a live session
 *   gated            none of the above: verified redacted content only
 */
export type ResearcherViewBasis =
  | 'gate_off'
  | 'not_researcher'
  | 'crisis_response'
  | 'recent_high_risk'
  | 'on_duty'
  | 'state_unknown'
  | 'gated';

/**
 * How long a high-severity risk score or crisis event keeps an ACTIVE session
 * open to researchers without the flag. The flag write is retried in the
 * background when it fails and the alert is sent regardless, so a researcher
 * can follow a page to a session whose flag has not landed. Thirty minutes
 * covers that retry and the time a paged responder takes to open the session;
 * after it, either the flag is there (and governs, with no time limit) or
 * staff have looked and the ordinary rule applies again. A staff unflag ends
 * it at once: only records newer than the unflag count.
 */
export const RECENT_HIGH_RISK_MINUTES = 30;

/** What the transcript route tells the client about the view it is showing. */
export interface ResearcherGateInfo {
  basis: ResearcherViewBasis;
  /** True when the session is active and the caller is not on duty: live raw
   *  content is available after declaring safety-monitoring duty. */
  live_requires_duty: boolean;
  /** How many of the returned messages have their text withheld. */
  withheld_messages: number;
}

/** A researcher's self-declared safety-monitoring duty. */
export interface MonitoringDutyState {
  /** Does the gate apply at all (the switch)? When false, duty changes nothing. */
  gate_enabled: boolean;
  on_duty: boolean;
  /** ISO time the current declaration began, or null. */
  since: string | null;
  /** ISO time the current declaration lapses unless renewed, or null. */
  expires_at: string | null;
}

/** A duty declaration lapses after this many hours unless declared again. */
export const MONITORING_DUTY_HOURS = 8;

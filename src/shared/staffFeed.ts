// The staff live feed (the socket events sent through
// src/server/utils/adminBroadcast.ts): the vocabulary the server and the admin
// client share for an event that arrived with part of its payload removed.
//
// An event is never dropped to hide content: it is sent with the
// content-bearing fields removed and this marker in their place, so counters,
// timing and "something happened" keep working and the screen can say why the
// text is not there. docs/data-access-boundary.md section 8 has the rule.

/**
 * Why fields are missing from a live event.
 *   monitoring_duty_required     the researcher redaction gate is on and the
 *                                transcript route would not serve this
 *                                researcher raw content of this session now
 *                                (not on safety-monitoring duty, session not
 *                                open for crisis response)
 *   organization_unknown         a safety-critical event whose organisation
 *                                could not be determined in time: every
 *                                organisation is told what happened (the
 *                                outcome, the severity, the instruction to
 *                                act), with identity and content removed. The
 *                                alert is UNCONFIRMED: the full event follows
 *                                to the owning organisation when the lookup
 *                                resolves (to the study team if it never
 *                                does), or the alert is withdrawn if the
 *                                session turns out to be a sandbox account's
 *   viewer_organization_unknown  the RECEIVER's own organisation has not been
 *                                resolved (the lookup failed when their socket
 *                                connected): they get safety-critical events
 *                                in the same reduced form until it does
 *   event_not_classified         the gate is on and the event name is not in
 *                                the classification table: only fields known
 *                                to be safe are sent
 */
import { CARD_SHOWN_AFTER_ALERT_MESSAGE } from './crisisCardDelivery.js';
import { HARNESS_STATE_EVENT, harnessStateLine } from './harnessStateNotice.js';

export const STAFF_FEED_WITHHELD_REASONS = [
  'monitoring_duty_required',
  'organization_unknown',
  'viewer_organization_unknown',
  'event_not_classified',
] as const;
export type StaffFeedWithheldReason = (typeof STAFF_FEED_WITHHELD_REASONS)[number];

/** The `redaction_withheld` marker on a live event. */
export interface StaffFeedWithheldMarker {
  /** Names of the payload fields that were present and were not sent. */
  fields: string[];
  reason: StaffFeedWithheldReason;
  /** organization_unknown only: names this alert, so the full event that
   *  follows it, or its withdrawal, can be matched to it. */
  alertId?: string;
  /** organization_unknown only: when the event happened (ISO). */
  at?: string;
}

/** One line a member of staff reads in place of the withheld content. */
export const STAFF_FEED_WITHHELD_LABELS: Record<StaffFeedWithheldReason, string> = {
  monitoring_duty_required: 'Withheld: live content is shown to researchers on safety-monitoring duty',
  organization_unknown:
    "UNCONFIRMED: this session's organisation could not be determined. Names and details are withheld; the full alert follows, or this one is withdrawn if the session is a sandbox account's.",
  viewer_organization_unknown:
    'Names and details withheld: your own organisation could not be confirmed. Reload the page; if this continues, tell the study team.',
  event_not_classified: 'Withheld: this event has no content classification',
};

/** Read the marker off an event payload, or null when it carries none. */
export function staffFeedWithheld(payload: unknown): StaffFeedWithheldMarker | null {
  if (!payload || typeof payload !== 'object') return null;
  const marker = (payload as { redaction_withheld?: unknown }).redaction_withheld;
  if (!marker || typeof marker !== 'object') return null;
  const { fields, reason, alertId, at } = marker as {
    fields?: unknown;
    reason?: unknown;
    alertId?: unknown;
    at?: unknown;
  };
  if (!Array.isArray(fields) || typeof reason !== 'string') return null;
  if (!(STAFF_FEED_WITHHELD_REASONS as readonly string[]).includes(reason)) return null;
  return {
    fields: fields.filter((f): f is string => typeof f === 'string'),
    reason: reason as StaffFeedWithheldReason,
    ...(typeof alertId === 'string' ? { alertId } : {}),
    ...(typeof at === 'string' ? { at } : {}),
  };
}

// ---- a full event that arrives late, and an alert that is withdrawn -----------

/**
 * `feed_delivery` on an event that was NOT sent when it happened: the full
 * copy that follows an `organization_unknown` alert once the organisation
 * resolved. A receiver must not let it overwrite anything newer it already
 * holds for the session (client/admin/lib/staffFeedOrder.ts).
 */
export interface StaffFeedDelivery {
  late: true;
  /** The alert this is the full copy of (the marker's alertId). */
  alertId: string;
  /** When the event happened (ISO), and how long ago that was when this copy
   *  was sent, by the server's clock: the receiver subtracts `ageMs` from its
   *  own clock, so the two clocks are never compared. */
  at: string;
  ageMs: number;
  /** Set when the organisation never resolved and the study team was sent
   *  the full event instead of the owning organisation. */
  fallback?: 'irb_study';
}

/** Read `feed_delivery` off an event payload, or null when it carries none. */
export function staffFeedDelivery(payload: unknown): StaffFeedDelivery | null {
  if (!payload || typeof payload !== 'object') return null;
  const d = (payload as { feed_delivery?: unknown }).feed_delivery;
  if (!d || typeof d !== 'object') return null;
  const { late, alertId, at, ageMs, fallback } = d as Record<string, unknown>;
  if (late !== true || typeof alertId !== 'string' || typeof at !== 'string') return null;
  if (typeof ageMs !== 'number' || !Number.isFinite(ageMs)) return null;
  return { late: true, alertId, at, ageMs: Math.max(0, ageMs), ...(fallback === 'irb_study' ? { fallback } : {}) };
}

/**
 * Sent to every researcher who received an `organization_unknown` alert that
 * turned out to be about a sandbox account's session (which is never streamed
 * to researchers): the receiver removes the alert `alertId` names.
 */
export const STAFF_ALERT_RETRACTED_EVENT = 'staff:alert-retracted';
export interface StaffAlertRetraction {
  alertId: string;
  /** The event name of the alert that is withdrawn. */
  event: string;
  sessionId?: string;
  reason: 'sandbox_account';
  at: string;
}
export const STAFF_ALERT_RETRACTED_LINE =
  'An unconfirmed alert was withdrawn: the session belongs to a sandbox account, not a participant.';

/** A high crisis card nobody confirmed, when the full notice (which says how
 *  long ago it was sent) cannot be shown: the fact and what to do. */
export const CARD_NOT_SHOWN_LINE =
  'CRISIS CARD NOT CONFIRMED ON SCREEN: the participant may not have seen the crisis numbers (988, text line, 911). ' +
  'Consider reaching the participant another way.';
/** The same for a browser that cannot confirm (reason `cannot_confirm`):
 *  nothing says the card was missed, only that nothing can say it was seen. */
export const CARD_CANNOT_BE_CONFIRMED_LINE =
  'CRISIS CARD CANNOT BE CONFIRMED ON SCREEN: whether the participant saw the crisis numbers (988, text line, 911) is not known. ' +
  'Consider reaching the participant another way.';

// ---- the operational line of a safety-critical event --------------------------
//
// What happened and what to do about it, built ONLY from the event's
// structured fields (an outcome, a severity, a number), with fixed words. No
// name, no free text: this is the line a researcher reads when the event's own
// `message` could not be sent to them. The server puts it in `message` of the
// reduced payload (utils/staffEventClasses.ts minimalPayload) and the admin
// client builds the same line from the same fields when the marker is there.

const CODE_RE = /^[A-Za-z0-9_.:+-]{1,64}$/;

/** A short code or a finite number as text; null for anything else. */
function code(value: unknown): string | null {
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null;
  return typeof value === 'string' && CODE_RE.test(value) ? value : null;
}

/** 'session:page-decision': what was decided, per outcome. */
export const PAGE_OUTCOME_LINES: Readonly<Record<string, string>> = {
  paged: 'On-call page SENT',
  not_delivered: 'On-call page NOT DELIVERED: on-call has NOT been told. Contact the on-call now.',
  folded: 'No new page sent: folded into an earlier page for the same participant',
  sandbox: 'No page sent: sandbox session',
  no_page: 'On-call NOT paged (recorded only). Review the session.',
  unrecorded:
    'NOT RECORDED: a crisis record for this session could not be saved (database unavailable). It is missing from the study record and the IRB counts: enter it by hand.',
};

function pageDecisionLine(p: Record<string, unknown>): string {
  const outcome = code(p.outcome);
  const line =
    (outcome && PAGE_OUTCOME_LINES[outcome]) ||
    `Paging decision: ${outcome ?? 'outcome not stated'}. Review the session.`;
  const detail = [
    code(p.kind),
    code(p.level) ? `level ${code(p.level)}` : null,
    code(p.riskScore) ? `score ${code(p.riskScore)}` : null,
  ].filter(Boolean);
  return detail.length > 0 ? `${line} (${detail.join(', ')})` : line;
}

function riskLine(p: Record<string, unknown>, what: string): string {
  const severity = code(p.severity);
  const score = code(p.riskScore);
  const subject = code(p.subject);
  return (
    `${severity ? `${severity.toUpperCase()} risk` : 'Risk'} ${what}` +
    (score ? ` (score: ${score})` : '') +
    (subject ? ` (about: ${subject})` : '')
  );
}

/** 'session:crisis-output-guard': what the guard did, per outcome. */
export const OUTPUT_GUARD_OUTCOME_LINES: Readonly<Record<string, string>> = {
  withheld:
    'Output content guard: an assistant reply was NOT shown to the participant; a fixed message was shown instead. Review the session.',
  responded:
    'Output content guard: what the assistant SAID on a voice call was flagged after it was heard. Review the session.',
  not_stored:
    'Output content guard: text the assistant wrote for the participant to keep was NOT stored or shown. Review the session.',
  unscreened:
    'Output content guard: assistant output could NOT be screened (the moderation check failed) and was not withheld. Review the session.',
};

/** 'session:crisis-output-guard' marked `unscreenedCrisisReply`: a reply on a
 *  crisis turn whose screen failed and which was shown all the same. */
export const OUTPUT_GUARD_UNSCREENED_CRISIS_REPLY_LINE =
  'UNSCREENED CRISIS REPLY. Output content guard: an assistant reply on a crisis turn could NOT be screened (the moderation check failed) and WAS shown to the participant. Review the session.';

function outputGuardLine(p: Record<string, unknown>): string {
  if (p.unscreenedCrisisReply === true) return OUTPUT_GUARD_UNSCREENED_CRISIS_REPLY_LINE;
  const outcome = code(p.outcome);
  const line =
    (outcome && OUTPUT_GUARD_OUTCOME_LINES[outcome]) ||
    `Output content guard acted on assistant output (${outcome ?? 'outcome not stated'}). Review the session.`;
  const count = code(p.count);
  return p.repeated === true ? `REPEATED${count ? ` (${count} replies withheld in this session)` : ''}. ${line}` : line;
}

/** The fixed-word line for a safety-critical event (see above). */
export function staffFeedOperationalLine(event: string, payload: unknown): string {
  const p = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
  switch (event) {
    case 'session:page-decision':
      return pageDecisionLine(p);
    case 'session:crisis-detected':
    case 'session:crisis-event-created':
      return riskLine(p, 'detected');
    case 'message:crisis-detected':
      return riskLine(p, 'detected in a message to the care team');
    case 'session:crisis-flagged':
      return `Session manually flagged as ${code(p.severity) ?? 'unstated'} risk by a member of staff`;
    case 'session:crisis-unflagged':
      return 'Crisis flag removed by a member of staff';
    case 'session:crisis-wind-down':
      return p.injected === false
        ? 'Crisis wind-down requested by a member of staff: NOT delivered to the assistant'
        : 'Crisis wind-down requested by a member of staff';
    case 'session:crisis-emergency':
      return 'CRITICAL: High-risk crisis detected - Immediate attention required';
    case 'session:crisis-timer-extended': {
      const from = code(p.previousLimitMinutes);
      const to = code(p.ceilingMinutes);
      return 'Session time limit lifted for a crisis' + (from && to ? ` (${from} -> ${to} minutes)` : '');
    }
    case 'session:crisis-card-status': {
      if (p.status === 'shown_after_alert') return CARD_SHOWN_AFTER_ALERT_MESSAGE;
      if (p.status === 'not_shown') {
        const why = code(p.reason);
        const line = why === 'cannot_confirm' ? CARD_CANNOT_BE_CONFIRMED_LINE : CARD_NOT_SHOWN_LINE;
        return line + (why ? ` (${why})` : '');
      }
      return `Crisis card status: ${code(p.status) ?? 'not stated'}. Review the session.`;
    }
    case HARNESS_STATE_EVENT:
      return harnessStateLine(p.status);
    case 'session:crisis-output-guard':
      return outputGuardLine(p);
    case 'session:escalation-requested':
      return `AI requested human attention (${code(p.urgency) ?? 'urgency not stated'})`;
    case 'session:risk-check-required':
      return (
        (p.delivered === false ? 'Risk check required: NOT delivered to the assistant' : 'Risk check required') +
        (code(p.riskScore) ? ` (score: ${code(p.riskScore)})` : '')
      );
    case 'session:risk-assessment-degraded':
      return 'Risk assessment degraded: assessor unavailable, keyword screen only';
    case 'session:moderation-terminated':
      return `Session ended by moderation (${code(p.cause) ?? 'cause not stated'})`;
    case 'session:text-handoff':
      return (
        `Voice session continues as a text chat (${code(p.kind) ?? 'kind not stated'}; ` +
        `call risk ${code(p.severity) ?? 'unknown'}; participant risk ${code(p.participantSeverity) ?? 'unknown'})`
      );
    case 'session:eligibility-violation':
      return 'Session ended: eligibility violation (stated age under the minimum). An adverse-event draft was created.';
    case 'session:safety-tool-anomaly':
      return `Safety tool anomaly (${code(p.kind) ?? 'kind not stated'} on ${code(p.tool) ?? 'a safety tool'})`;
    case 'sideband:unmonitored':
      return 'UNMONITORED: this voice session lost its monitoring connection and was ended automatically. No crisis detection was running on it after the disconnect. Review the transcript.';
    case 'sideband:attach-failed':
      return (
        'Monitoring could NOT attach to this voice session' +
        (code(p.attempts) ? ` after ${code(p.attempts)} attempts` : '') +
        ': no crisis detection is running on it'
      );
    case 'sideband:transcript-unverified':
      return `A voice turn could not be verified (${code(p.reason) ?? 'reason not stated'})`;
    case 'sideband:error':
      return 'Monitoring connection error' + (code(p.statusCode) ? ` (status ${code(p.statusCode)})` : '');
    case 'sideband:disconnected':
      return 'Monitoring connection closed' + (code(p.code) ? ` (code ${code(p.code)})` : '');
    default:
      return 'Safety event on this session';
  }
}

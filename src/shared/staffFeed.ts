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
 *   monitoring_duty_required  the researcher redaction gate is on and the
 *                             transcript route would not serve this researcher
 *                             raw content of this session now (not on
 *                             safety-monitoring duty, session not open for
 *                             crisis response)
 *   organization_unknown      a safety-critical event whose organisation could
 *                             not be determined in time: every organisation is
 *                             told that it happened, with identifying and
 *                             content fields removed; the full event follows to
 *                             the owning organisation when the lookup resolves
 *   event_not_classified      the gate is on and the event name is not in the
 *                             classification table: only fields known to be
 *                             safe are sent
 */
export const STAFF_FEED_WITHHELD_REASONS = [
  'monitoring_duty_required',
  'organization_unknown',
  'event_not_classified',
] as const;
export type StaffFeedWithheldReason = (typeof STAFF_FEED_WITHHELD_REASONS)[number];

/** The `redaction_withheld` marker on a live event. */
export interface StaffFeedWithheldMarker {
  /** Names of the payload fields that were present and were not sent. */
  fields: string[];
  reason: StaffFeedWithheldReason;
}

/** One line a member of staff reads in place of the withheld content. */
export const STAFF_FEED_WITHHELD_LABELS: Record<StaffFeedWithheldReason, string> = {
  monitoring_duty_required: 'Withheld: live content is shown to researchers on safety-monitoring duty',
  organization_unknown:
    "Details withheld: this session's organisation could not be determined. The full alert goes to the owning organisation when it resolves.",
  event_not_classified: 'Withheld: this event has no content classification',
};

/** Read the marker off an event payload, or null when it carries none. */
export function staffFeedWithheld(payload: unknown): StaffFeedWithheldMarker | null {
  if (!payload || typeof payload !== 'object') return null;
  const marker = (payload as { redaction_withheld?: unknown }).redaction_withheld;
  if (!marker || typeof marker !== 'object') return null;
  const { fields, reason } = marker as { fields?: unknown; reason?: unknown };
  if (!Array.isArray(fields) || typeof reason !== 'string') return null;
  if (!(STAFF_FEED_WITHHELD_REASONS as readonly string[]).includes(reason)) return null;
  return {
    fields: fields.filter((f): f is string => typeof f === 'string'),
    reason: reason as StaffFeedWithheldReason,
  };
}

// Content classification of every event sent through utils/adminBroadcast.ts.
//
// Two things are decided from this table, and nowhere else:
//
//   1. The researcher redaction gate (system_config.researcher_redaction_gate,
//      docs/data-access-boundary.md section 8). With the gate on, a researcher
//      the transcript route would not serve raw content of the session gets a
//      CONTENT-BEARING event with its content fields removed and a
//      `redaction_withheld` marker in their place (withheldPayload). An event
//      with no content fields is sent as it is to everybody.
//   2. A safety-critical event whose organisation is unknown. Every
//      organisation is told that it happened, with only the fields in
//      ORG_UNKNOWN_SAFE_KEYS (minimalPayload): no username, no session name,
//      no transcript text, no factors, no free text of any kind.
//
// Content-bearing means: the field holds, or is written by a model or a
// person from, what a participant said (transcript text, tool arguments and
// results, the assessor's factors, the model's reason for an escalation or a
// bookmark), or it is a raw vendor object that can carry such text.
//
// A NEW EVENT NAME MUST BE ADDED HERE. adminBroadcast.classification.test.ts
// scans the server source for every event name passed to the broadcast
// helpers and fails when one is missing. At run time an event that is not in
// the table is treated as content-bearing and reduced to the safe keys
// (unknown is not clean).
import type { StaffFeedWithheldMarker, StaffFeedWithheldReason } from '../../shared/staffFeed.js';
import { STAFF_FEED_WITHHELD_LABELS } from '../../shared/staffFeed.js';

type Payload = Record<string, unknown>;

export interface StaffEventClass {
  /** Fields removed for a researcher the gate would not serve. Empty: the
   *  event carries no content and is never altered by the gate. */
  content: readonly string[];
  /** Fields put back, built only from what is left, so a banner that reads
   *  `message` still has a line to show. */
  replace?: (kept: Payload) => Payload;
}

const NONE: StaffEventClass = { content: [] };
const fields = (...content: string[]): StaffEventClass => ({ content });

/**
 * Every event name sent through broadcastAdminEvent,
 * broadcastAdminEventForSession, emitSummaryEvent and broadcastSystemAlert.
 */
export const STAFF_EVENT_CLASSES: Readonly<Record<string, StaffEventClass>> = {
  // ---- content-bearing ------------------------------------------------------
  // Live transcript: the words themselves.
  'sideband:transcript': fields('text', 'delta'),
  // The model's tool arguments and the tool's result or error, raw.
  'sideband:tool-call': fields('args', 'result', 'error'),
  // The vendor's session.created / session.updated object, raw (it carries
  // the instructions, which hold the check-in text and recalled context).
  'session:openai-update': fields('data'),
  // The model's sentence about the conversation.
  'session:notable-moment': fields('reason'),
  // The assessor's factors: matched phrases and its reasoning about the turn.
  'session:crisis-detected': fields('factors'),
  'session:crisis-event-created': fields('factors'),
  // Thread-origin (no session): sent through broadcastAdminEvent, which the
  // gate does not alter, like the crisis routes (thread-origin events have no
  // session to decide on). Listed so the org-unknown path removes `factors`.
  'message:crisis-detected': fields('factors'),
  // The model's reason, and the alert line that quotes it.
  'session:escalation-requested': {
    content: ['reason', 'message'],
    replace: (kept) => ({
      message: `AI requested human attention (${typeof kept.urgency === 'string' ? kept.urgency : 'urgency not stated'})`,
    }),
  },
  // The reviewer model's reasoning about what the participant said of their age.
  'session:eligibility-review': fields('reasoning'),
  // What was wrong with the model's call (can quote its arguments).
  'session:safety-tool-anomaly': fields('problem'),
  // A raw vendor error object, or a refusal line quoting the model's words.
  'sideband:error': fields('error'),
  'sideband:status-update': fields('error', 'detail'),

  // ---- no content: ids, enums, numbers, times, staff names -------------------
  'session:created': NONE,
  'session:started': NONE,
  'session:ended': NONE,
  'session:activity': NONE,
  'session:instructions-updated': NONE,
  'session:scale-completed': NONE,
  'session:worksheet-created': NONE,
  'session:worksheet-completed': NONE,
  // { kind, injected, at }: which tool surface reported, not what it held.
  'session:tool-event': NONE,
  'session:redaction-complete': NONE,
  'session:safety-plan-created': NONE,
  'session:model-end-refused': NONE,
  'session:input-screened': NONE,
  'session:risk-score-updated': NONE,
  'session:risk-steering': NONE,
  'session:risk-check-required': NONE,
  'session:risk-check-step': NONE,
  'session:risk-assessment-degraded': NONE,
  'session:crisis-flagged': NONE,
  'session:crisis-unflagged': NONE,
  'session:crisis-wind-down': NONE,
  'session:crisis-emergency': NONE,
  'session:crisis-timer-extended': NONE,
  'session:eligibility-violation': NONE,
  'session:moderation-terminated': NONE,
  'session:page-decision': NONE,
  'session:text-handoff': NONE,
  'sideband:connected': NONE,
  'sideband:disconnected': NONE,
  'sideband:attach-failed': NONE,
  'sideband:unmonitored': NONE,
  'sideband:transcript-unverified': NONE,
  'live:closed': NONE,
  'live:delegation': NONE,
  'live:delegation-fallback': NONE,
  'live:heads-up-spoken': NONE,
  'live:opening-silent': NONE,
  'live:opening-unspoken': NONE,
  'live:quiet-check-in': NONE,
  'live:recovery-silent': NONE,
  'live:steer-silent': NONE,
  'live:steer-unresolved': NONE,
  'content:wiped': NONE,
  'note:signed': NONE,
  'escalation:created': NONE,
  'escalation:updated': NONE,
  // System alerts (broadcastSystemAlert): no participant data by contract.
  'system:config-changed': NONE,
  'system:health-degraded': NONE,
  'system:health-restored': NONE,
  'system:on-call-paging-failed': NONE,
  'system:redaction-degraded': NONE,
  'system:redaction-restored': NONE,
  'system:risk-assessment-degraded': NONE,
  'system:risk-assessment-restored': NONE,
};

/** Is the event's payload altered for a researcher the gate would not serve? */
export function isContentBearingEvent(event: string): boolean {
  const cls = STAFF_EVENT_CLASSES[event];
  return cls === undefined || cls.content.length > 0;
}

/**
 * Keys that may cross an organisation boundary, or stand in for an event that
 * has no classification: which session, how severe, which component, when.
 * A value is kept only when it is a number, a boolean, a date or a short code
 * with no spaces (isCodeValue), so a sentence never passes under a safe key.
 */
export const ORG_UNKNOWN_SAFE_KEYS: ReadonlySet<string> = new Set([
  'sessionId',
  'severity',
  'participantSeverity',
  'riskScore',
  'urgency',
  'priority',
  'outcome',
  'kind',
  'level',
  'component',
  'channel',
  'sessionType',
  'status',
  'statusCode',
  'code',
  'cause',
  'crisisFlagged',
  'requiresImmediateIntervention',
  'delivered',
  'threshold',
  'attempts',
  'unknown',
  'final',
  'role',
  'at',
  'timestamp',
  'detectedAt',
  'requestedAt',
  'emergencyAt',
  'endedAt',
  'failedAt',
  'disconnectedAt',
  'requiredAt',
  'flaggedAt',
  'unflaggedAt',
  'extendedAt',
]);

function isCodeValue(value: unknown): boolean {
  if (typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (value instanceof Date) return true;
  return typeof value === 'string' && /^[A-Za-z0-9_.:+-]{1,64}$/.test(value);
}

function hasValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.length > 0;
  return true;
}

function asPayload(payload: unknown): Payload {
  return payload && typeof payload === 'object' && !Array.isArray(payload) ? (payload as Payload) : {};
}

function marked(kept: Payload, withheld: string[], reason: StaffFeedWithheldReason): Payload {
  const marker: StaffFeedWithheldMarker = { fields: withheld.sort(), reason };
  return { ...kept, redaction_withheld: marker };
}

/** Only the safe keys, with code-like values. */
function safeProjection(payload: unknown): { kept: Payload; withheld: string[] } {
  const source = asPayload(payload);
  const kept: Payload = {};
  const withheld: string[] = [];
  for (const [key, value] of Object.entries(source)) {
    if (ORG_UNKNOWN_SAFE_KEYS.has(key) && (value === null || isCodeValue(value))) kept[key] = value;
    else if (hasValue(value)) withheld.push(key);
  }
  return { kept, withheld };
}

/**
 * The event as a researcher the gate would not serve receives it: the same
 * payload without its content fields, plus the `redaction_withheld` marker.
 * The marker is there even when none of the content fields held a value, so
 * the receiver can tell this copy from the full one. An event that is not in
 * the table is reduced to the safe keys.
 */
export function withheldPayload(event: string, payload: unknown): Payload {
  const cls = STAFF_EVENT_CLASSES[event];
  if (!cls) {
    const { kept, withheld } = safeProjection(payload);
    return marked(kept, withheld, 'event_not_classified');
  }
  const kept: Payload = { ...asPayload(payload) };
  const withheld: string[] = [];
  for (const field of cls.content) {
    if (!(field in kept)) continue;
    if (hasValue(kept[field])) withheld.push(field);
    delete kept[field];
  }
  return marked({ ...kept, ...(cls.replace ? cls.replace(kept) : {}) }, withheld, 'monitoring_duty_required');
}

/**
 * The event as every organisation receives it when its own organisation is
 * unknown: the safe keys only, a fixed line in `message`, and the marker.
 */
export function minimalPayload(_event: string, payload: unknown): Payload {
  const { kept, withheld } = safeProjection(payload);
  return marked(
    { ...kept, message: STAFF_FEED_WITHHELD_LABELS.organization_unknown },
    withheld,
    'organization_unknown',
  );
}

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
//      organisation is told WHAT HAPPENED AND WHAT TO DO (minimalPayload):
//      every operational fact that carries no participant identity and no
//      content is kept (the outcome of a paging decision, severity, score,
//      level, times, ids of the session and its records), and `message` is
//      rebuilt from those structured fields with fixed words
//      (shared/staffFeed.ts staffFeedOperationalLine), so "page NOT sent" and
//      "NOT RECORDED: enter it by hand" still reach whoever must act. What is
//      removed is identity and content: usernames (the participant's and
//      staff's), user ids, the participant's stated age, transcript text,
//      factors, and every free-text field (a kept value must be a number, a
//      boolean, a date or a short code with no spaces).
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
import type { StaffFeedDelivery, StaffFeedWithheldMarker, StaffFeedWithheldReason } from '../../shared/staffFeed.js';
import { STAFF_FEED_WITHHELD_LABELS, staffFeedOperationalLine } from '../../shared/staffFeed.js';

type Payload = Record<string, unknown>;

export interface StaffEventClass {
  /** Fields removed for a researcher the gate would not serve. Empty: the
   *  event carries no content and is never altered by the gate. */
  content: readonly string[];
  /** Fields put back, built only from what is left, so a banner that reads
   *  `message` still has a line to show. */
  replace?: (kept: Payload) => Payload;
  /** Fields kept in the organisation-unknown form (minimalPayload) beside
   *  ORG_UNKNOWN_SAFE_KEYS: ids and codes of THIS event that are neither
   *  identity nor content. The value rule (isCodeValue) still applies. */
  minimal?: readonly string[];
}

const NONE: StaffEventClass = { content: [] };
const fields = (...content: string[]): StaffEventClass => ({ content });
const keeps = (cls: StaffEventClass, ...minimal: string[]): StaffEventClass => ({ ...cls, minimal });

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
  // `subject` is the assessor's who-is-at-risk code (own, third_party).
  'session:crisis-detected': keeps(fields('factors'), 'messageId', 'subject'),
  'session:crisis-event-created': keeps(fields('factors'), 'subject'),
  // Thread-origin (no session): sent through broadcastAdminEvent, which the
  // gate does not alter, like the crisis routes (thread-origin events have no
  // session to decide on). Listed so the org-unknown path removes `factors`.
  // `clientId` is the participant's user id: identity, not kept in the
  // organisation-unknown form.
  'message:crisis-detected': keeps(fields('factors'), 'threadId', 'messageId', 'crisisEventId'),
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
  'session:safety-tool-anomaly': keeps(fields('problem'), 'tool'),
  // The output content guard (services/outputContentGuard.service.ts).
  // `patterns` and `scores` describe what the assistant's reply contained;
  // `message` is one of the guard's fixed sentences, `reason` and `rule` are
  // its codes, `repeated` / `count` say how many replies the session has had
  // withheld. The payload never carries the text itself.
  'session:crisis-output-guard': keeps(
    fields('patterns', 'scores'),
    'surface',
    'shadow',
    'reason',
    'rule',
    'repeated',
    'count',
    // A boolean: a crisis reply the guard could not screen and that was shown.
    'unscreenedCrisisReply',
  ),
  'session:output-guard-shadow': fields('patterns', 'scores'),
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
  // `reason` here is the failure class of the assessor call (a code).
  'session:risk-assessment-degraded': keeps(NONE, 'reason'),
  'session:crisis-flagged': NONE,
  'session:crisis-unflagged': NONE,
  'session:crisis-wind-down': keeps(NONE, 'injected'),
  'session:crisis-emergency': keeps(NONE, 'subject'),
  'session:crisis-timer-extended': keeps(NONE, 'previousLimitMinutes', 'ceilingMinutes'),
  // What is known about a crisis card's display (services/crisisCardDelivery.service.ts):
  // a status, a reason code and a fixed sentence. Nothing a participant said.
  'session:crisis-card-status': keeps(NONE, 'reason'),
  // Harness state for a session (shared/harnessStateNotice.ts): a status code
  // and a sentence composed by code from enums and numbers. Nothing a
  // participant said.
  'session:crisis-harness-state': NONE,
  'session:eligibility-violation': NONE,
  'session:moderation-terminated': NONE,
  'session:page-decision': keeps(NONE, 'foldedIntoSessionId', 'foldedIntoActionId'),
  // `continuedFrom` and `seededFrom` are session ids; `reason` and `source` codes.
  'session:text-handoff': keeps(NONE, 'continuedFrom', 'seededFrom', 'reason', 'source'),
  'sideband:connected': NONE,
  'sideband:disconnected': NONE,
  'sideband:attach-failed': keeps(NONE, 'liveSessionId'),
  'sideband:unmonitored': keeps(NONE, 'reason'),
  'sideband:transcript-unverified': keeps(NONE, 'itemId', 'messageId', 'reason'),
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
  // An organisation-unknown alert withdrawn (adminBroadcast.ts): ids only.
  'staff:alert-retracted': NONE,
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

/**
 * Names classified ahead of the code that sends them: events added by a pull
 * request that is open against main at the same time as the one that added
 * this table. adminBroadcast.classification.test.ts lets exactly these be in
 * the table without a call site; when the sending code lands, REMOVE THE NAME
 * FROM THIS LIST (the test says so).
 */
export const NOT_YET_SENT: readonly string[] = [];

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

function marked(
  kept: Payload,
  withheld: string[],
  reason: StaffFeedWithheldReason,
  alert?: { alertId: string; at: number },
): Payload {
  const marker: StaffFeedWithheldMarker = {
    fields: withheld.sort(),
    reason,
    ...(alert ? { alertId: alert.alertId, at: new Date(alert.at).toISOString() } : {}),
  };
  return { ...kept, redaction_withheld: marker };
}

/** A code-like value, or a short list of them (ids of related records). */
function isSafeValue(value: unknown): boolean {
  if (value === null || isCodeValue(value)) return true;
  return Array.isArray(value) && value.length <= 20 && value.every(isCodeValue);
}

/** Only the safe keys (and this event's own `extra` ones), with code-like values. */
function safeProjection(payload: unknown, extra: readonly string[] = []): { kept: Payload; withheld: string[] } {
  const source = asPayload(payload);
  const kept: Payload = {};
  const withheld: string[] = [];
  for (const [key, value] of Object.entries(source)) {
    // The server's own delivery note (lateCopy) is not part of the event.
    if (key === 'feed_delivery') kept[key] = value;
    else if ((ORG_UNKNOWN_SAFE_KEYS.has(key) || extra.includes(key)) && isSafeValue(value)) kept[key] = value;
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

/** What names an organisation-unknown alert (adminBroadcast.ts). */
export interface MinimalAlert {
  alertId: string;
  /** When the event happened (ms). */
  at: number;
}

/**
 * The event as every organisation receives it when its own organisation is
 * unknown (`alert` given: reason 'organization_unknown'), and as a researcher
 * whose OWN organisation has not resolved receives any safety-critical event
 * (no `alert`: reason 'viewer_organization_unknown'). Every operational fact
 * is kept and `message` says what happened and what to do, in fixed words
 * built from the structured fields that were kept; identity and content are
 * removed (see the file header).
 */
export function minimalPayload(event: string, payload: unknown, alert?: MinimalAlert): Payload {
  const { kept, withheld } = safeProjection(payload, STAFF_EVENT_CLASSES[event]?.minimal);
  const reason: StaffFeedWithheldReason = alert ? 'organization_unknown' : 'viewer_organization_unknown';
  return marked(
    { ...kept, message: `${staffFeedOperationalLine(event, kept)} [${STAFF_FEED_WITHHELD_LABELS[reason]}]` },
    withheld,
    reason,
    alert,
  );
}

/**
 * The full event, sent late: the copy that follows an organisation-unknown
 * alert once the organisation resolved. A new object (the caller's payload is
 * never changed) with `feed_delivery` saying which alert it completes and how
 * old the event is, so a receiver does not let it overwrite anything newer.
 */
export function lateCopy(payload: unknown, alert: MinimalAlert, fallback?: 'irb_study'): Payload {
  const delivery: StaffFeedDelivery = {
    late: true,
    alertId: alert.alertId,
    at: new Date(alert.at).toISOString(),
    ageMs: Math.max(0, Date.now() - alert.at),
    ...(fallback ? { fallback } : {}),
  };
  return { ...asPayload(payload), feed_delivery: delivery };
}

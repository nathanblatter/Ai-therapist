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
// CLASSIFICATION IS BY FIELD, NOT BY EVENT NAME (harness audit row 14). What a
// researcher the gate would not serve receives of ANY event is an allowlist:
//   - the event's `content` fields are removed (they are the declared content);
//   - a field passes when it is one of the common operational keys
//     (ORG_UNKNOWN_SAFE_KEYS) or one of the event's `codes`, AND its value is
//     code-like (a number, a boolean, a date, a short code with no spaces, or
//     a short list of those): a sentence never passes under such a key;
//   - a field passes as it is when the event lists it in `allow` or `minimal`:
//     an id, a count, a staff or participant account name (identity is not
//     what this gate withholds: the receiver is a researcher of the session's
//     own organisation), or a sentence composed by server code from fixed
//     words and codes;
//   - EVERY OTHER FIELD IS CONTENT: removed, and named in the marker. A text
//     field added to an event later is withheld until somebody classifies it
//     here, where before it passed because the event's NAME was listed as
//     carrying no content (the vendor's close string on `sideband:disconnected`
//     was the standing example).
// An event none of whose fields is removed is sent as it always was, to
// everybody, without consulting the gate.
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
  /** Fields that may reach a researcher the gate would not serve, as they
   *  are (see the file header). `minimal` fields pass the same way. */
  allow?: readonly string[];
  /** Fields that may reach such a researcher only while their value is
   *  code-like: a vendor-supplied code nothing validates. */
  codes?: readonly string[];
}

const NONE: StaffEventClass = { content: [] };
const fields = (...content: string[]): StaffEventClass => ({ content });
const keeps = (cls: StaffEventClass, ...minimal: string[]): StaffEventClass => ({ ...cls, minimal });
const allows = (cls: StaffEventClass, ...allow: string[]): StaffEventClass => ({ ...cls, allow });
const codes = (cls: StaffEventClass, ...codeFields: string[]): StaffEventClass => ({ ...cls, codes: codeFields });

/**
 * Every event name sent through broadcastAdminEvent,
 * broadcastAdminEventForSession, emitSummaryEvent and broadcastSystemAlert.
 */
export const STAFF_EVENT_CLASSES: Readonly<Record<string, StaffEventClass>> = {
  // ---- content-bearing ------------------------------------------------------
  // Live transcript: the words themselves.
  'sideband:transcript': allows(fields('text', 'delta'), 'itemId'),
  // The model's tool arguments and the tool's result or error, raw.
  'sideband:tool-call': allows(fields('args', 'result', 'error'), 'callId', 'toolName', 'argsWithheld', 'timedOut'),
  // The vendor's session.created / session.updated object, raw (it carries
  // the instructions, which hold the check-in text and recalled context).
  'session:openai-update': allows(fields('data'), 'eventType'),
  // The model's sentence about the conversation.
  'session:notable-moment': allows(fields('reason'), 'category', 'flaggedAt'),
  // The assessor's factors: matched phrases and its reasoning about the turn.
  // `subject` is the assessor's who-is-at-risk code (own, third_party).
  // `message` is composed from fixed words and the score; `escalation` a code.
  'session:crisis-detected': allows(keeps(fields('factors'), 'messageId', 'subject'), 'escalation', 'message'),
  'session:crisis-event-created': keeps(fields('factors'), 'subject'),
  // Thread-origin (no session). With the gate on it is gated on duty alone
  // (adminBroadcast.ts userEventPlan): there is no session state to read.
  // `clientId` is the participant's user id: identity, kept for a researcher
  // of the participant's own organisation, not in the organisation-unknown
  // form.
  'message:crisis-detected': allows(keeps(fields('factors'), 'threadId', 'messageId', 'crisisEventId'), 'clientId'),
  // The model's reason, and the alert line that quotes it.
  'session:escalation-requested': {
    content: ['reason', 'message'],
    replace: (kept) => ({
      message: `AI requested human attention (${typeof kept.urgency === 'string' ? kept.urgency : 'urgency not stated'})`,
    }),
  },
  // The reviewer model's reasoning about what the participant said of their age.
  'session:eligibility-review': allows(fields('reasoning'), 'statedAge'),
  // What was wrong with the model's call (can quote its arguments).
  'session:safety-tool-anomaly': keeps(fields('problem'), 'tool'),
  // The output content guard (services/outputContentGuard.service.ts).
  // `patterns` and `scores` describe what the assistant's reply contained;
  // `message` is one of the guard's fixed sentences, `reason` and `rule` are
  // its codes, `repeated` / `count` say how many replies the session has had
  // withheld. The payload never carries the text itself.
  'session:crisis-output-guard': allows(
    keeps(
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
    'message',
  ),
  'session:output-guard-shadow': allows(
    fields('patterns', 'scores'),
    'surface',
    'shadow',
    'reason',
    'rule',
    'repeated',
    'count',
    'message',
  ),
  // A raw vendor error object, or a refusal line quoting the model's words.
  'sideband:error': fields('error'),
  'sideband:status-update': allows(fields('error', 'detail'), 'action', 'streak'),

  // ---- no declared content: ids, enums, numbers, times, account names --------
  // Each lists the fields it is known to send. A field that is not listed (and
  // is not a common operational key with a code-like value) is withheld.
  'session:created': allows(NONE, 'userId', 'username', 'created_at'),
  'session:started': allows(NONE, 'userId', 'username', 'startedAt'),
  // `reason` is an ending code; `endedBy` a code or a staff account name.
  'session:ended': codes(allows(NONE, 'endedBy'), 'reason'),
  'session:activity': allows(NONE, 'lastActivity', 'deltaMessages', 'totalMessages', 'mic'),
  'session:instructions-updated': allows(NONE, 'updatedBy'),
  'session:scale-completed': allows(NONE, 'scale', 'score', 'maxScore', 'completedAt'),
  'session:worksheet-created': allows(NONE, 'instanceId', 'templateId', 'createdAt'),
  'session:worksheet-completed': allows(NONE, 'instanceId', 'completedAt'),
  // { kind, injected, at }: which tool surface reported, not what it held.
  'session:tool-event': allows(NONE, 'injected'),
  'session:redaction-complete': allows(NONE, 'count', 'redactedAt'),
  'session:safety-plan-created': allows(NONE, 'createdAt'),
  'session:model-end-refused': allows(NONE, 'refusedAt'),
  // `items` is a list of { field, reason } codes; `message` a fixed sentence.
  'session:input-screened': allows(NONE, 'source', 'shadow', 'items', 'message'),
  'session:risk-score-updated': NONE,
  'session:risk-steering': allows(NONE, 'steeredAt'),
  'session:risk-check-required': NONE,
  // The rung and the band, both checked against a set; never the answer.
  'session:risk-check-step': allows(NONE, 'step', 'riskBand', 'loggedAt'),
  // `reason` here is the failure class of the assessor call (a code).
  'session:risk-assessment-degraded': allows(keeps(NONE, 'reason'), 'message'),
  // `message` is fixed words and the staff account name; the notes are not sent.
  'session:crisis-flagged': allows(NONE, 'flaggedBy', 'message'),
  'session:crisis-unflagged': allows(NONE, 'unflaggedBy', 'message'),
  'session:crisis-wind-down': allows(keeps(NONE, 'injected'), 'initiatedBy'),
  'session:crisis-emergency': allows(keeps(NONE, 'subject'), 'message'),
  'session:crisis-timer-extended': keeps(NONE, 'previousLimitMinutes', 'ceilingMinutes'),
  // What is known about a crisis card's display (services/crisisCardDelivery.service.ts):
  // a status, a reason code and a fixed sentence. Nothing a participant said.
  'session:crisis-card-status': allows(keeps(NONE, 'reason'), 'message'),
  // Harness state for a session (shared/harnessStateNotice.ts): a status code
  // and a sentence composed by code from enums and numbers. Nothing a
  // participant said. `event`, `reason` and `roles` are the codes of the
  // care-team notice (adminBroadcast.ts).
  'session:crisis-harness-state': allows(keeps(NONE, 'event', 'reason', 'roles'), 'message'),
  // The participant's stated age: identity, not conversation text.
  'session:eligibility-violation': allows(NONE, 'statedAge'),
  'session:moderation-terminated': NONE,
  // `message` is composed from fixed words, codes and numbers.
  'session:page-decision': allows(keeps(NONE, 'foldedIntoSessionId', 'foldedIntoActionId'), 'message'),
  // `continuedFrom` and `seededFrom` are session ids; `reason` and `source` codes.
  'session:text-handoff': keeps(NONE, 'continuedFrom', 'seededFrom', 'reason', 'source'),
  'sideband:connected': allows(NONE, 'callId', 'connectedAt', 'delegationMode', 'model'),
  // `reason` is the VENDOR'S close string (unvalidated text): not listed, so
  // it is withheld from a researcher the gate would not serve.
  'sideband:disconnected': NONE,
  // `error` quotes the last connection error's text: not listed, withheld.
  'sideband:attach-failed': keeps(NONE, 'liveSessionId'),
  // `reason` is a code (Grok) or a sentence composed by the server (sideband).
  'sideband:unmonitored': keeps(NONE, 'reason'),
  'sideband:transcript-unverified': keeps(NONE, 'itemId', 'messageId', 'reason'),
  // `reason` is the vendor's close reason: kept only while it is a short code.
  // `usage` is the vendor's raw usage object: not listed, withheld.
  'live:closed': codes(NONE, 'reason'),
  // `target` is a vendor-supplied string: kept only while it is a short code.
  'live:delegation': codes(allows(NONE, 'delegationId', 'offsetMs'), 'target'),
  'live:delegation-fallback': allows(
    NONE,
    'delegationId',
    'reason',
    'delegationMode',
    'afterMs',
    'studyContact',
    'suppressed',
    'deferredForSteer',
    'participantTalkingMs',
  ),
  'live:heads-up-spoken': allows(NONE, 'trigger', 'afterRequestMs', 'afterParticipantMs', 'request', 'delivery'),
  'live:opening-silent': allows(NONE, 'afterMs', 'sent'),
  'live:opening-unspoken': allows(NONE, 'afterMs'),
  'live:quiet-check-in': allows(NONE, 'afterMs', 'sent', 'attempt'),
  'live:recovery-silent': allows(NONE, 'attempt', 'afterMs'),
  'live:steer-silent': allows(NONE, 'attempt', 'afterMs'),
  'live:steer-unresolved': allows(NONE, 'afterMs', 'prompts'),
  'content:wiped': allows(
    NONE,
    'wipeId',
    'messagesWiped',
    'messagesSkipped',
    'threadBodiesWiped',
    'triggeredBy',
    'completedAt',
  ),
  'note:signed': allows(NONE, 'note_id', 'note_type', 'shared', 'client_id'),
  'escalation:created': allows(NONE, 'escalation_id', 'client_id', 'assigned_to', 'raised_by'),
  'escalation:updated': allows(NONE, 'escalation_id', 'client_id', 'assigned_to', 'raised_by'),
  // shared/aeDraftsMissing.ts: how many adverse-event drafts are missing. A count.
  'adverse-event:drafts-missing': allows(NONE, 'missing'),
  // An organisation-unknown alert withdrawn (adminBroadcast.ts): ids only.
  'staff:alert-retracted': codes(allows(NONE, 'alertId'), 'event', 'reason'),
  // System alerts (broadcastSystemAlert): no participant data by contract, and
  // never sent through the gate.
  'system:config-changed': NONE,
  'system:health-degraded': NONE,
  'system:health-restored': NONE,
  'system:on-call-paging-failed': NONE,
  'system:redaction-degraded': NONE,
  'system:redaction-restored': NONE,
  'system:risk-assessment-degraded': NONE,
  'system:risk-assessment-restored': NONE,
  'system:routine-checks': NONE,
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

// One warning per (event, field) withheld because nobody classified it: a
// stream would otherwise write a line per event. Bounded.
const unclassifiedLogged = new Set<string>();
let onUnclassifiedField: ((event: string, field: string) => void) | null = null;

/** Where "this field was withheld because it is not classified" is reported
 *  (adminBroadcast.ts logs it). Kept out of this module so it stays pure. */
export function setUnclassifiedFieldReporter(fn: ((event: string, field: string) => void) | null): void {
  onUnclassifiedField = fn;
  unclassifiedLogged.clear();
}

function noteUnclassified(event: string, field: string): void {
  const key = `${event}|${field}`;
  if (unclassifiedLogged.has(key)) return;
  if (unclassifiedLogged.size >= 500) unclassifiedLogged.clear();
  unclassifiedLogged.add(key);
  try {
    onUnclassifiedField?.(event, field);
  } catch {
    // A reporter that fails must not cost the event.
  }
}

/** The allowlist applied to one payload of a classified event. */
function allowlisted(event: string, cls: StaffEventClass, payload: unknown): { kept: Payload; withheld: string[] } {
  const kept: Payload = {};
  const withheld: string[] = [];
  for (const [key, value] of Object.entries(asPayload(payload))) {
    // The server's own delivery note (lateCopy) is not part of the event.
    if (key === 'feed_delivery') kept[key] = value;
    else if (cls.content.includes(key)) {
      if (hasValue(value)) withheld.push(key);
    } else if (cls.allow?.includes(key) || cls.minimal?.includes(key)) kept[key] = value;
    else if ((ORG_UNKNOWN_SAFE_KEYS.has(key) || cls.codes?.includes(key)) && isSafeValue(value)) kept[key] = value;
    // Nothing in it: the key is kept so the shape of the event does not change.
    else if (!hasValue(value)) kept[key] = value;
    else {
      withheld.push(key);
      noteUnclassified(event, key);
    }
  }
  return { kept, withheld };
}

/**
 * Would a researcher the gate would not serve receive this payload changed?
 * True for an event that is not in the table, for an event that declares
 * content fields (its withheld copy always carries the marker), and for any
 * payload holding a field the event's allowlist does not pass. False: the
 * event is sent as it is, to everybody, and the gate is not consulted.
 */
export function gateAltersPayload(event: string, payload: unknown): boolean {
  const cls = STAFF_EVENT_CLASSES[event];
  if (!cls || cls.content.length > 0) return true;
  for (const [key, value] of Object.entries(asPayload(payload))) {
    if (key === 'feed_delivery' || !hasValue(value)) continue;
    if (cls.allow?.includes(key) || cls.minimal?.includes(key)) continue;
    if ((ORG_UNKNOWN_SAFE_KEYS.has(key) || cls.codes?.includes(key)) && isSafeValue(value)) continue;
    return true;
  }
  return false;
}

/**
 * The event as a researcher the gate would not serve receives it: only the
 * fields the event's allowlist passes (see the file header), plus the
 * `redaction_withheld` marker naming what was removed. The marker is there
 * even when nothing held a value, so the receiver can tell this copy from the
 * full one. An event that is not in the table is reduced to the safe keys.
 */
export function withheldPayload(event: string, payload: unknown): Payload {
  const cls = STAFF_EVENT_CLASSES[event];
  if (!cls) {
    const { kept, withheld } = safeProjection(payload);
    return marked(kept, withheld, 'event_not_classified');
  }
  const { kept, withheld } = allowlisted(event, cls, payload);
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

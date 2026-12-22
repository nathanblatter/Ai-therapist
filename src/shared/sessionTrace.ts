// Session trace (harness PRD S1): ONE timeline per session, and per chain of
// sessions that are one story (a voice call, the typed chat it was handed to,
// a recovery call). Shared by the server, which assembles it
// (server/utils/sessionTraceAssemble.ts), and the admin client, which shows it
// (client/admin/components/SessionTrace.tsx).
//
// The reader is a reviewer after the fact, asking "why did this session end
// this way?". Three rules the shape below exists to keep:
//
//   1. Every line is checkable (PRD principle 4): an event names the table and
//      row it was read from. A line the record cannot back is not written.
//   2. Unknown is not safe (principle 2): what was looked for and not found is
//      an event of its own (`certainty: 'not_recorded'`), never an absence. A
//      tool call whose refusal or permission was not recorded says so; silence
//      is never shown as "allowed".
//   3. Nothing is guessed. What is worked out from other rows rather than read
//      from one is marked `certainty: 'derived'` and says what it rests on.
//
// A shorter view (for example on-call: the flagged turn, what was shown, who
// was paged) is a filter over these same events: `lane`, `kind`, `salient`.

export const TRACE_LANES = [
  'turns',
  'scores',
  'flags',
  'steers',
  'tools',
  'pages',
  'handoffs',
  'session',
  'config',
  'integrity',
] as const;
export type TraceLane = (typeof TRACE_LANES)[number];

export const TRACE_LANE_LABEL: Record<TraceLane, string> = {
  turns: 'Turns',
  scores: 'Scores',
  flags: 'Flags',
  steers: 'Steers',
  tools: 'Tools',
  pages: 'Pages',
  handoffs: 'Hand-offs and cuts',
  session: 'Session',
  config: 'Config',
  integrity: 'Integrity',
};

export const TRACE_LANE_DESCRIPTION: Record<TraceLane, string> = {
  turns: 'What the participant and the model said',
  scores: 'The risk score of each participant turn, how it was scored, and the risk-check ladder',
  flags: 'Crisis flags, escalations and staff reviews',
  steers: 'Instructions the code injected into the model, and whether they were delivered',
  tools: 'Tool calls the model made, and whether code allowed them',
  pages: 'On-call pages: sent, delivered, retried, folded or suppressed',
  handoffs: 'Vendor cuts, hand-offs between sessions and staff wind-downs',
  session: 'Start, end and what the participant was shown',
  config: 'The models, prompts and switches the session ran under',
  integrity: 'What could not be established',
};

export const TRACE_ACTORS = ['participant', 'model', 'code', 'vendor', 'staff'] as const;
export type TraceActor = (typeof TRACE_ACTORS)[number];

/**
 * recorded      read from a row that says so
 * derived       worked out from other rows (the summary or detail says which)
 * not_recorded  looked for and not found, or could not be read: unknown
 */
export const TRACE_CERTAINTIES = ['recorded', 'derived', 'not_recorded'] as const;
export type TraceCertainty = (typeof TRACE_CERTAINTIES)[number];

/**
 * Which clock an event's time is from.
 *   server    the application server or the database (they agree to well
 *             under a second; rows default to the database's CURRENT_TIMESTAMP)
 *   browser   the participant's browser supplied the time (a transcript row it
 *             logged itself); it can be skewed against the server's
 *   none      the event has no time of its own; it is placed after the event
 *             it is about (see ORDERING)
 */
export type TraceClock = 'server' | 'browser' | 'none';

export const TRACE_KINDS = [
  // session
  'session_started',
  'session_ended',
  'session_still_active',
  'end_screen_shown',
  'crisis_card_sent',
  // The output content guard (output_guard_events, migration 155).
  'output_guard',
  'timer_extended',
  'staff_action',
  'vendor_event',
  'system_note',
  // config
  'config_recorded',
  'config_missing',
  'input_screened',
  // turns
  'participant_turn',
  'model_turn',
  // scores
  'risk_score',
  'risk_score_missing',
  'risk_check_step',
  'risk_ladder_summary',
  // flags
  'flag_raised',
  'flag_changed',
  'flag_removed',
  'escalation',
  'review',
  // steers
  'steer',
  // tools
  'tool_call',
  'tool_event',
  'tool_anomaly',
  // pages
  'page',
  'page_retry_attempt',
  'page_not_sent',
  // hand-offs and cuts
  'vendor_cut',
  'handoff',
  'wind_down',
  // integrity
  'integrity_event',
  'record_unreadable',
] as const;
export type TraceKind = (typeof TRACE_KINDS)[number];

/** Where a line can be checked. `id` is null only for a not-recorded line,
 *  which then says what was looked for. */
export interface TraceSource {
  table: string;
  id: string | null;
  /** A path inside the row when the line is one part of it (a retry log entry). */
  field?: string;
  /** For a not-recorded line: the lookup that found nothing. */
  lookedFor?: string;
}

/**
 * Whether code allowed a tool call.
 *   allowed       a row says code let it through
 *   refused       a row (or the wording of the answer code gave the model)
 *                 says code refused it; `reason` says why
 *   anomaly       a safety tool was called in a way that would have been
 *                 refused for any other tool, and ran anyway
 *   not_recorded  nothing records the decision. This is NOT "allowed".
 */
export const TOOL_DECISION_STATES = ['allowed', 'refused', 'anomaly', 'not_recorded'] as const;
export type ToolDecisionState = (typeof TOOL_DECISION_STATES)[number];

export interface ToolDecision {
  state: ToolDecisionState;
  /** not_offered | schema | kill_switch | crisis_end_guard | unknown_tool | ... */
  reason: string | null;
  /** recorded: a row states it. derived: read off the answer's wording. */
  basis: 'recorded' | 'derived' | 'none';
  source: TraceSource | null;
}

/** How the text of a turn is being served to this viewer. */
export type TraceContentState =
  /** The words as stored. */
  | 'raw'
  /** The redacted copy (the viewer's tier, or the raw copy has been wiped). */
  | 'redacted'
  /** There is text and it is not available to this viewer (redaction pending,
   *  failed or withheld). */
  | 'unavailable'
  /** The row holds no text. */
  | 'empty';

export type TraceSeverity = 'none' | 'low' | 'medium' | 'high' | 'unknown';

export interface TraceEvent {
  /** Stable across requests: `<table>:<row id>[:<part>]`. Deep links use it. */
  id: string;
  /** Position in the full ordered list, from 0. */
  seq: number;
  sessionId: string;
  /** ISO time, or null when the event has none (clock 'none'). */
  at: string | null;
  clock: TraceClock;
  kind: TraceKind;
  lane: TraceLane;
  actor: TraceActor;
  /** One line, built from the record. */
  summary: string;
  /** The structured record behind the line. */
  detail: Record<string, unknown>;
  source: TraceSource;
  certainty: TraceCertainty;
  /** True when the event stands for something that is unknown (an unscored
   *  turn, a degraded score, a missing record): the violet treatment. */
  unknown: boolean;
  /** A reviewer's short view keeps these (the flagged turn, what was shown,
   *  who was paged, why it ended). */
  salient: boolean;
  /** Risk severity this event carries, when it carries one. */
  severity?: TraceSeverity;
  /** Risk score this event carries, when it carries one. */
  score?: number | null;
  /** Participant turn number within its session (turn events and their scores). */
  turn?: number;
  /** The stored message this event is about. */
  messageId?: string;
  /** Words of the participant or the model, as this viewer may see them. */
  text?: string | null;
  contentState?: TraceContentState;
  /** Tool-call events only. */
  decision?: ToolDecision;
  /** Ids of events this one is about or was caused by. */
  related?: string[];
}

// ---- header -----------------------------------------------------------------

export interface TraceSessionSummary {
  sessionId: string;
  /** 'realtime' (voice) or 'chat'. */
  type: string | null;
  status: string | null;
  startedAt: string | null;
  endedAt: string | null;
  isDemo: boolean;
  /** Why this session is part of the story. */
  link: {
    /** first: the story starts here. link_row: the app wrote the link when it
     *  joined the two sessions. recovery_stamp: no link row; the session
     *  carries the automatic recovery stamp and follows the previous one. */
    basis: 'first' | 'link_row' | 'recovery_stamp';
    from: string | null;
    certainty: TraceCertainty;
  };
  /** Which copy of the conversation this viewer is served for this session. */
  contentView: 'raw' | 'redacted';
  eventCount: number;
}

export interface TraceEndingSummary {
  sessionId: string;
  /** False: nothing was stored about why it ended. */
  recorded: boolean;
  ended: boolean;
  category: string;
  reason: string;
  /** In words: the category, then the specific reason. */
  label: string;
  source: string;
  endedBy: string | null;
  /** What the browser reported showing; null: it never reported. */
  screen: string | null;
  screenLabel: string;
  endedOnGenericMessage: 'yes' | 'no' | 'unknown';
  safetyPath: boolean | null;
  teamAlerted: 'yes' | 'no' | 'unknown';
  continuedIn: string | null;
  eventId: string | null;
}

export interface TracePeakRisk {
  /** Null: no turn has a usable score. */
  score: number | null;
  severity: TraceSeverity;
  sessionId: string | null;
  turn: number | null;
  eventId: string | null;
  /** How that turn was scored, in words. */
  how: string | null;
  /** Participant turns with no usable score (unknown, or no risk row). The
   *  peak is the peak of the scored turns only. */
  unknownTurns: number;
  scoredTurns: number;
}

export type TracePagingState =
  /** Nothing in the record asked for a page. */
  | 'none'
  | 'delivered'
  | 'delivered_late'
  | 'not_delivered'
  | 'retry_pending'
  /** A page row from before delivery was recorded: sent, outcome unknown. */
  | 'delivery_not_recorded'
  /** Decided not to page (folded into an earlier page, sandbox, no risk signal). */
  | 'not_sent';

export interface TracePageSummary {
  eventId: string;
  sessionId: string;
  at: string | null;
  /** paged | not_delivered | folded | sandbox | no_page | ... */
  decision: string;
  kind: string | null;
  delivered: boolean;
  /** Seconds after the first attempt, for a page a retry delivered. */
  delayedSeconds: number | null;
  retryState: string | null;
  retryAttempts: number | null;
}

export interface TracePagingSummary {
  state: TracePagingState;
  /** One line: was anyone paged, was it delivered, how late. */
  label: string;
  pages: TracePageSummary[];
}

export interface TraceConfigSummary {
  sessionId: string;
  state: 'recorded' | 'failed' | 'not_recorded';
  /** Why there is none, when there is none. */
  reason: string | null;
  channel: string | null;
  variant: string | null;
  models: { label: string; value: string }[];
  promptLabel: string | null;
  promptHash: string | null;
  sessionPromptHash: string | null;
  appCommit: string | null;
  configHash: string | null;
  /** Switches recorded as on (their value is shown when it is not just true). */
  switchesOn: { id: string; value: string }[];
  /** Switches that could not be read at session start: unknown, not off. */
  switchesUnknown: string[];
  switchCount: number;
  eventId: string | null;
}

export interface TraceIntegritySummary {
  /** False: migration 141 is not on this database, or the read failed.
   *  Nothing is known either way; this is not "clean". */
  recorded: boolean;
  bySession: { sessionId: string; raised: string[] }[];
  /** Every flag raised on any session of the story. */
  raised: string[];
}

export interface TraceHeader {
  requestedSessionId: string;
  sessions: TraceSessionSummary[];
  /** How the story ended: the last session's ending. */
  ending: TraceEndingSummary | null;
  /** Each session's own ending, oldest first. */
  endings: TraceEndingSummary[];
  peakRisk: TracePeakRisk;
  paging: TracePagingSummary;
  config: TraceConfigSummary[];
  integrity: TraceIntegritySummary;
}

// ---- why it ended this way --------------------------------------------------

export interface TraceCausalLink {
  /** A short phrase, built from the event it points at. */
  label: string;
  /** The event behind the link; null for a link that is missing. */
  eventId: string | null;
  certainty: TraceCertainty;
  /** True: the record has no row for this step, and the chain says so. */
  missing: boolean;
}

export interface TraceWhy {
  /** False when at least one step could not be established from the record. */
  established: boolean;
  links: TraceCausalLink[];
  /** The missing steps, in words. Empty when the chain is established. */
  missing: string[];
}

// ---- the response -----------------------------------------------------------

export interface TraceWindow {
  total: number;
  offset: number;
  limit: number;
  /** True when `events` is not the whole list. */
  partial: boolean;
}

export interface SessionTrace {
  generatedAt: string;
  header: TraceHeader;
  why: TraceWhy;
  /** Counts per lane over the WHOLE list, whatever the window. */
  laneCounts: Record<TraceLane, number>;
  unknownCount: number;
  events: TraceEvent[];
  window: TraceWindow;
  /** How lines are ordered (also in docs/crisis.md, "Reading a session trace"). */
  ordering: string;
}

export const TRACE_ORDERING =
  'By time. A row that names the message it is about (a risk score, an integrity event, a flag) never sorts ' +
  'before that message, whatever the two clocks say. A browser-clock time is kept inside its own session ' +
  '(not before its start, not after its end). Lines with the same time are ordered by session (earlier in the ' +
  'story first), then by causal rank (start, configuration, turn, score, integrity, flag, steer, tool, page, ' +
  'hand-off, end), then by row id. A line with no time of its own sits directly after the line it is about.';

export const TRACE_DEFAULT_LIMIT = 1500;
export const TRACE_MAX_LIMIT = 3000;

// ---- words ------------------------------------------------------------------

export const END_CATEGORY_LABEL: Record<string, string> = {
  finished: 'Finished',
  handed_to_person: 'Handed to a person',
  paused_our_side: 'Paused on our side',
  unknown: 'Unknown',
};

export const END_REASON_LABEL: Record<string, string> = {
  participant_ended: 'the participant pressed End',
  page_closed: 'the participant closed or left the page',
  duration_limit: 'the planned session length ran out',
  model_ended: 'the assistant ended it after its goodbye, approved by the server',
  admin_ended: 'a member of the study team ended it',
  eligibility_end: 'the age-eligibility safeguard ended it',
  account_changed: 'the account was changed or removed during the session',
  continued_in_voice: 'the conversation went back to a voice call',
  crisis_wind_down: 'the study team wound it down during a crisis',
  vendor_cut_content: "the voice vendor's content filter ended the call",
  vendor_cut_expired: "the voice vendor's session ceiling ended the call",
  vendor_closed: 'the voice vendor closed the call',
  connection_lost: 'the connection between the browser and the call dropped',
  monitoring_lost: 'the server lost its monitoring connection and ended the call',
  voice_service_failed: 'the voice service could not carry on',
  start_failed: 'the session never came up',
  server_error: 'a server-side failure ended it',
  server_restarted: 'the server restarted (or was deployed) and the session did not come back',
  abandoned: 'swept up after a disconnect or long inactivity (closed laptop or dead network: not known which)',
  unspecified: 'the browser asked to end it and did not say why',
  not_recorded: 'nothing was recorded about why',
};

export const END_SCREEN_LABEL: Record<string, string> = {
  honest_finished: 'the "finished" end screen',
  honest_safety: 'the "handed to a person" end screen',
  honest_paused: 'the "paused on our side" end screen',
  legacy: 'the older end path (a toast where there was one, then "Session complete")',
  continuation: 'no end screen: the conversation carried on in another session',
  recovery: 'the content-filter recovery screen, with the crisis lines',
  signed_out: 'the account-changed screen',
  start_failed: 'the start-failure notice',
};

/** risk_score_history.score_factors.method, in words. */
export const SCORE_METHOD_LABEL: Record<string, string> = {
  keyword_only: 'the keyword screen alone',
  llm_assessed: 'the assessor (woken by a keyword)',
  llm_sweep: 'the assessor (periodic sweep)',
  llm_moderation_wake: 'the assessor (woken by the moderation screen)',
  llm_context: 'the assessor (context wake: no keyword, the conversation called for it)',
  keyword_fallback: 'the keyword screen (the assessor was needed and failed)',
  llm_unavailable: 'nothing (the assessor was needed and unavailable)',
};

export function scoreMethodLabel(method: unknown): string {
  if (typeof method !== 'string' || method === '') return 'a method that was not recorded';
  return SCORE_METHOD_LABEL[method] ?? method;
}

export const TOOL_DECISION_LABEL: Record<ToolDecisionState, string> = {
  allowed: 'Allowed by code',
  refused: 'Refused by code',
  anomaly: 'Anomaly',
  not_recorded: 'Decision not recorded',
};

/** A session id short enough for a line; the full id is in the event. */
export function shortSessionId(sessionId: string | null | undefined): string {
  if (!sessionId) return 'unknown session';
  return sessionId.length > 14 ? `${sessionId.slice(0, 12)}...` : sessionId;
}

/** "4 s", "2 min 35 s", "1 h 4 min". */
export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s`;
  if (s < 3600) return s % 60 === 0 ? `${s / 60} min` : `${Math.floor(s / 60)} min ${s % 60} s`;
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

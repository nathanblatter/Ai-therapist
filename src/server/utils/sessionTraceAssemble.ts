// Session trace assembler (harness PRD S1). Pure: records in, one ordered
// timeline, a header and a causal chain out. No database, no clock of its own
// (the caller passes `now`), so every story is a fixture in the unit tests.
//
// The records are loaded by services/sessionTrace.service.ts. Vocabulary and
// the shape of the result: src/shared/sessionTrace.ts.
//
// What this file must never do:
//   - write a line the record does not back (every event carries its source);
//   - turn "nothing found" into nothing shown (a missing risk row, a missing
//     version record, an unreadable table are events of their own);
//   - read silence as permission (a tool call with no recorded decision says
//     "decision not recorded", never "allowed").
import { ladderVerdictText, type LadderVerdict } from '../../shared/ladderVerdict.js';
import { intentStepLogged, judgeLadder } from './riskLadder.js';
import {
  ASSESSMENT_STATUS_LABEL,
  describeIntegrityEvent,
  INTEGRITY_FLAGS,
  isUnknownAssessment,
  storedAssessmentStatus,
  type AssessmentStatus,
  type SessionIntegrityFlags,
} from '../../shared/sessionIntegrity.js';
import { cardDeliveryStatus } from '../../shared/crisisCardDelivery.js';
import {
  END_CATEGORY_LABEL,
  END_REASON_LABEL,
  END_SCREEN_LABEL,
  formatDuration,
  scoreMethodLabel,
  shortSessionId,
  TRACE_LANES,
  type ToolDecision,
  type TraceActor,
  type TraceCausalLink,
  type TraceCertainty,
  type TraceClock,
  type TraceConfigSummary,
  type TraceContentState,
  type TraceEndingSummary,
  type TraceEvent,
  type TraceHeader,
  type TraceKind,
  type TraceLane,
  type TracePageSummary,
  type TracePagingSummary,
  type TracePeakRisk,
  type TraceSeverity,
  type TraceSource,
  type TraceWhy,
} from '../../shared/sessionTrace.js';

// ---- input ------------------------------------------------------------------

/** A read that may have found the table missing (a migration not applied) or
 *  failed outright. Neither is "no rows". */
export type TraceRead<T> = { ok: true; rows: T[] } | { ok: false; reason: 'not_recorded' | 'unreadable' };

export const readOk = <T>(rows: T[]): TraceRead<T> => ({ ok: true, rows });

type Row = Record<string, unknown>;

export interface TraceSessionRow {
  session_id: string;
  user_id: number | string | null;
  session_type: string | null;
  status: string | null;
  created_at: Date | string | null;
  ended_at: Date | string | null;
  ended_by: string | null;
  is_demo: boolean | null;
  crisis_flagged?: boolean | null;
  crisis_severity?: string | null;
  crisis_risk_score?: number | null;
  /** therapy_sessions.checkin->'prompt_screen' only: never the check-in text. */
  prompt_screen?: unknown;
}

export interface TraceMessageRow {
  message_id: string | number;
  session_id: string;
  role: string;
  message_type: string;
  /** The text this viewer may see (the content column chosen for them). */
  message: string | null;
  content_wiped?: boolean | null;
  /** messages.metadata, already projected for a redacted reader. */
  extras?: Row | null;
  created_at: Date | string;
  /** Set by a gated read: why the text is withheld. */
  redaction_hold?: string | null;
}

export interface TraceConfigRead {
  state: 'recorded' | 'failed' | 'not_recorded' | 'unreadable';
  reason?: string | null;
  row?: Row | null;
}

export interface TraceEndingRead {
  recorded: boolean;
  category: string;
  reason: string;
  source: string;
  safetyPath: boolean | null;
  status: string | null;
  endedBy: string | null;
  detail: Row;
  recordedAt: Date | string | null;
  screen: string | null;
  screenReportedAt: Date | string | null;
  continuedIn: string | null;
  endedOnGenericMessage: 'yes' | 'no' | 'unknown';
  facts: { teamAlerted: 'yes' | 'no' | 'unknown'; saved: string };
}

export interface TraceSessionInput {
  session: TraceSessionRow;
  linkBasis: 'first' | 'link_row' | 'recovery_stamp';
  linkedFrom: string | null;
  contentView: 'raw' | 'redacted';
  /** Null: the transcript could not be read. */
  messages: TraceMessageRow[] | null;
  config: TraceConfigRead;
  /** Null: the ending could not be read at all. */
  ending: TraceEndingRead | null;
  liveUsage?: { close_reason: string | null; model: string | null } | null;
}

export interface TraceRecords {
  requestedSessionId: string;
  now: Date;
  /** The story's sessions, oldest first. */
  sessions: TraceSessionInput[];
  riskRows: TraceRead<Row>;
  crisisEvents: TraceRead<Row>;
  actions: TraceRead<Row>;
  ladderSteps: TraceRead<Row>;
  /** Per session, while ladder completion is enforced: the server's verdict,
   *  shown in place of the reading of the steps alone. */
  ladderVerdicts?: ReadonlyMap<string, LadderVerdict>;
  integrityEvents: TraceRead<Row>;
  /** Null: the flags view is not on this database, or could not be read. */
  integrityFlags: Map<string, SessionIntegrityFlags> | null;
  /** crisis_resource_emits (migration 149). */
  crisisCards: TraceRead<Row>;
  /** output_guard_events (migration 155), without the withheld text.
   *  Absent: the caller did not read them (nothing is said about them). */
  outputGuard?: TraceRead<Row>;
}

// ---- small readers ----------------------------------------------------------

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
/** Staff-facing: the end record holds no count of unassessed turns. */
export const RISK_NOT_ASSESSED_NOT_COUNTED = 'turns with no risk assessment: not counted';

const num = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
};
const obj = (v: unknown): Row => {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v as Row;
  if (typeof v === 'string') {
    try {
      const parsed: unknown = JSON.parse(v);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Row;
    } catch {
      /* not JSON: no detail */
    }
  }
  return {};
};
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const strings = (v: unknown): string[] => list(v).filter((x): x is string => typeof x === 'string');

function ms(v: unknown): number | null {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.getTime();
  if (typeof v === 'string' || typeof v === 'number') {
    const t = new Date(v).getTime();
    return Number.isNaN(t) ? null : t;
  }
  return null;
}
const iso = (t: number | null): string | null => (t === null ? null : new Date(t).toISOString());

function quote(text: string, max = 160): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? `"${one.slice(0, max - 1)}..."` : `"${one}"`;
}

const SEVERITIES = new Set(['none', 'low', 'medium', 'high']);
function severityOf(v: unknown): TraceSeverity | undefined {
  return typeof v === 'string' && SEVERITIES.has(v) ? (v as TraceSeverity) : undefined;
}

// ---- drafts and ordering ----------------------------------------------------

/** Causal rank: the order of lines that carry the same time. */
const RANK = {
  start: 0,
  config: 1,
  turn: 2,
  score: 3,
  integrity: 4,
  flag: 5,
  steer: 6,
  tool: 7,
  page: 8,
  handoff: 9,
  note: 10,
  end: 11,
} as const;

interface Draft extends Omit<TraceEvent, 'seq' | 'at'> {
  atMs: number | null;
  rank: number;
  rowId: number;
  /** For a line with no time: the id of the line it sits after. */
  anchor?: string;
}

function rowNumber(id: unknown): number {
  const n = num(id);
  return n === null ? 0 : n;
}

interface SessionFrame {
  index: number;
  startMs: number | null;
  endMs: number | null;
}

/**
 * Order the drafts (see TRACE_ORDERING in shared/sessionTrace.ts).
 * Exported for the ordering tests.
 */
export function orderTraceEvents(drafts: Draft[], frames: Map<string, SessionFrame>): Draft[] {
  const byId = new Map(drafts.map((d) => [d.id, d]));
  const messageSort = new Map<string, number>();
  const sortMs = new Map<string, number>();

  const clamp = (d: Draft, t: number): number => {
    if (d.clock !== 'browser') return t;
    const frame = frames.get(d.sessionId);
    if (!frame) return t;
    let out = t;
    if (frame.startMs !== null && out < frame.startMs) out = frame.startMs;
    if (frame.endMs !== null && out > frame.endMs) out = frame.endMs;
    return out;
  };

  for (const d of drafts) {
    if (d.atMs === null) continue;
    if (d.kind === 'participant_turn' || d.kind === 'model_turn') {
      const t = clamp(d, d.atMs);
      sortMs.set(d.id, t);
      if (d.messageId) messageSort.set(`${d.sessionId}\u0000${d.messageId}`, t);
    }
  }
  for (const d of drafts) {
    if (d.atMs === null || sortMs.has(d.id)) continue;
    let t = clamp(d, d.atMs);
    // A row about a message never sorts before that message.
    const about = d.messageId ? messageSort.get(`${d.sessionId}\u0000${d.messageId}`) : undefined;
    if (about !== undefined && about > t) t = about;
    sortMs.set(d.id, t);
  }

  const sessionIndex = (d: Draft): number => frames.get(d.sessionId)?.index ?? Number.MAX_SAFE_INTEGER;
  const tie = (a: Draft, b: Draft): number =>
    sessionIndex(a) - sessionIndex(b) ||
    a.rank - b.rank ||
    a.rowId - b.rowId ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

  const timed = drafts
    .filter((d) => sortMs.has(d.id))
    .sort((a, b) => (sortMs.get(a.id) as number) - (sortMs.get(b.id) as number) || tie(a, b));

  // Lines with no time of their own sit directly after the line they are
  // about; several about the same line keep their causal rank.
  const untimed = drafts.filter((d) => !sortMs.has(d.id));
  const after = new Map<string, Draft[]>();
  const loose: Draft[] = [];
  for (const d of untimed) {
    let anchor = d.anchor && byId.has(d.anchor) ? d.anchor : `therapy_sessions:${d.sessionId}:start`;
    // An anchor that itself has no time: follow it to one that has.
    for (let hops = 0; hops < 5 && byId.has(anchor) && !sortMs.has(anchor); hops++) {
      const next = (byId.get(anchor) as Draft).anchor;
      if (!next || !byId.has(next)) break;
      anchor = next;
    }
    if (!byId.has(anchor) || !sortMs.has(anchor)) {
      loose.push(d);
      continue;
    }
    const bucket = after.get(anchor) ?? [];
    bucket.push(d);
    after.set(anchor, bucket);
  }
  const out: Draft[] = [];
  for (const d of timed) {
    out.push(d);
    const bucket = after.get(d.id);
    if (bucket) out.push(...bucket.sort(tie));
  }
  out.push(...loose.sort(tie));
  return out;
}

// ---- tools ------------------------------------------------------------------

const NOT_RECORDED_DECISION: ToolDecision = { state: 'not_recorded', reason: null, basis: 'none', source: null };

/**
 * What the answer code gave the model says about the call, when it is one of
 * the fixed refusal wordings (toolRegistry.executeTool). Derived: the wording
 * is read, no row states the decision. Exported for tests.
 */
export function decisionFromToolAnswer(
  tool: string,
  response: unknown,
  error: unknown,
  source: TraceSource,
): ToolDecision | null {
  const answer = str(obj(response).error) ?? str(error);
  if (!answer) return null;
  const derived = (reason: string): ToolDecision => ({ state: 'refused', reason, basis: 'derived', source });
  if (answer.includes('tool is currently unavailable')) return derived('kill_switch');
  if (answer.includes('tool is temporarily unavailable')) return derived('kill_switch_unknown');
  if (answer.includes('tool is not available in this conversation')) return derived('not_offered');
  if (answer.startsWith(`Invalid arguments for ${tool}`) || answer.startsWith('Invalid arguments for ')) {
    return derived('schema');
  }
  if (answer.startsWith('Tool not found')) return derived('unknown_tool');
  return null;
}

const DECISION_REASON_LABEL: Record<string, string> = {
  kill_switch: 'the tool is switched off (kill switch)',
  kill_switch_unknown: 'the kill switch could not be read',
  not_offered: 'the tool was not offered to the model in this conversation',
  schema: 'the arguments did not match the tool schema',
  unknown_tool: 'no such tool is registered',
  crisis_end_guard: 'the model may not end a session in crisis',
  participant_requested_in_crisis: 'the model said the participant asked to end, during a crisis',
  malformed: 'the call was malformed',
};

function decisionWords(decision: ToolDecision): string {
  const reason = decision.reason ? (DECISION_REASON_LABEL[decision.reason] ?? decision.reason) : null;
  switch (decision.state) {
    case 'allowed':
      return reason ? `allowed by code (${reason})` : 'allowed by code';
    case 'refused':
      return reason ? `REFUSED by code: ${reason}` : 'REFUSED by code';
    case 'anomaly':
      return reason ? `ANOMALY: ${reason}; it ran anyway` : 'ANOMALY; it ran anyway';
    default:
      return 'decision not recorded';
  }
}

// ---- the assembler ----------------------------------------------------------

const CONVERSATION_TYPES = new Set(['voice', 'text', 'chat']);
/** messages.metadata keys worth showing for a system row. Never the whole
 *  blob: a "Session settings" row carries the full prompt. */
const SYSTEM_DETAIL_KEYS = [
  'reason',
  'code',
  'usage',
  'recovery',
  'source',
  'action',
  'tool',
  'role',
  'respond',
  'out_of_band',
  'category',
  'message',
  'param',
  'model',
  'voice',
  'language',
  'backend',
  'channel',
  'delivered_via',
] as const;

const VENDOR_CUT_EVENTS: Record<string, string> = {
  moderation_terminated_session: "The voice vendor's content filter ended the call",
  moderation_stop_handed_off: "The voice vendor's content filter stopped a reply and the call was handed off",
  moderation_stopped_generation: "The voice vendor's content filter stopped a reply (the call went on)",
  session_expired_in_crisis: "The voice vendor's session ceiling ended a call in crisis",
};
/** Cuts that end the call (a stopped generation does not). */
const CALL_ENDING_CUTS = new Set([
  'moderation_terminated_session',
  'moderation_stop_handed_off',
  'session_expired_in_crisis',
]);

const HANDOFF_EVENTS = new Set(['voice_cut_text_handoff', 'voice_resumed_from_text']);

interface Built {
  drafts: Draft[];
  frames: Map<string, SessionFrame>;
}

function contentStateOf(row: TraceMessageRow, view: 'raw' | 'redacted'): TraceContentState {
  const has = typeof row.message === 'string' && row.message !== '';
  if (!has) return view === 'redacted' || row.redaction_hold ? 'unavailable' : 'empty';
  return view === 'redacted' || row.content_wiped === true ? 'redacted' : 'raw';
}

function pick(source: Row, keys: readonly string[]): Row {
  const out: Row = {};
  for (const key of keys) if (key in source && source[key] !== undefined) out[key] = source[key];
  return out;
}

function buildDrafts(records: TraceRecords): Built {
  const drafts: Draft[] = [];
  const frames = new Map<string, SessionFrame>();
  const inStory = new Set(records.sessions.map((s) => s.session.session_id));
  /** message id -> its turn event, per session. */
  const turnEventOf = new Map<string, Draft>();
  const key = (sessionId: string, messageId: unknown): string => `${sessionId}\u0000${String(messageId)}`;

  const push = (
    d: Omit<Draft, 'detail' | 'unknown' | 'salient' | 'certainty' | 'clock' | 'rowId'> & Partial<Draft>,
  ): Draft => {
    const draft: Draft = {
      detail: {},
      unknown: false,
      salient: false,
      certainty: 'recorded',
      clock: d.atMs === null ? 'none' : 'server',
      rowId: 0,
      ...d,
    };
    drafts.push(draft);
    return draft;
  };

  const unreadable = (table: string, what: string, read: TraceRead<Row>): void => {
    if (read.ok) return;
    const first = records.sessions[0]?.session.session_id ?? records.requestedSessionId;
    push({
      id: `${table}:unreadable`,
      sessionId: first,
      atMs: null,
      anchor: `therapy_sessions:${first}:start`,
      kind: 'record_unreadable',
      lane: 'integrity',
      actor: 'code',
      rank: RANK.integrity,
      certainty: 'not_recorded',
      unknown: true,
      salient: true,
      summary:
        read.reason === 'not_recorded'
          ? `${what} are not recorded on this database (the table is missing: a migration is not applied). Nothing is known either way.`
          : `${what} could not be read. Nothing is known either way; reload to try again.`,
      detail: { reason: read.reason },
      source: { table, id: null, lookedFor: 'every row of the sessions in this story' },
    });
  };

  // ---- sessions: boundaries, configuration, endings -------------------------
  records.sessions.forEach((input, index) => {
    const s = input.session;
    const sid = s.session_id;
    const startMs = ms(s.created_at);
    const endMs = ms(input.ending?.recordedAt) ?? ms(s.ended_at);
    frames.set(sid, { index, startMs, endMs });
    const voice = s.session_type !== 'chat';
    const what = voice ? 'Voice call' : 'Typed chat';

    const how =
      input.linkBasis === 'link_row'
        ? ` (continues ${shortSessionId(input.linkedFrom)}: the app linked them)`
        : input.linkBasis === 'recovery_stamp'
          ? ` (follows ${shortSessionId(input.linkedFrom)}: no link row; it carries the automatic recovery stamp)`
          : '';
    push({
      id: `therapy_sessions:${sid}:start`,
      sessionId: sid,
      atMs: startMs,
      kind: 'session_started',
      lane: 'session',
      actor: 'code',
      rank: RANK.start,
      salient: index > 0,
      certainty: input.linkBasis === 'recovery_stamp' ? 'derived' : 'recorded',
      summary: `${what} started${how}${s.is_demo ? ' [demo session]' : ''}`,
      detail: {
        sessionType: s.session_type,
        status: s.status,
        isDemo: s.is_demo === true,
        linkBasis: input.linkBasis,
        linkedFrom: input.linkedFrom,
      },
      source: { table: 'therapy_sessions', id: sid, field: 'created_at' },
    });

    // Configuration (PRD R1).
    const config = input.config;
    if (config.state === 'recorded' && config.row) {
      const row = config.row;
      const models = [str(row.voice_model), str(row.chat_model)].filter(Boolean).join(' / ') || 'no model named';
      push({
        id: `session_config_records:${sid}`,
        sessionId: sid,
        atMs: ms(row.recorded_at),
        kind: 'config_recorded',
        lane: 'config',
        actor: 'code',
        rank: RANK.config,
        summary:
          `Configuration recorded: ${models}` +
          `${str(row.voice_model_reported) ? ` (vendor reports ${String(row.voice_model_reported)})` : ''}, ` +
          `assessor ${str(row.assessor_model) ?? 'not named'}, prompt ${str(row.base_prompt_label) ?? 'unlabelled'} ` +
          `${(str(row.base_prompt_hash) ?? '').slice(0, 12)}, commit ${(str(row.app_commit) ?? 'unknown').slice(0, 10)}`,
        detail: pick(row, [
          'config_hash',
          'channel',
          'variant',
          'voice_vendor',
          'chat_model',
          'voice_model',
          'voice_model_reported',
          'voice_backend_model',
          'assessor_model',
          'redaction_model',
          'base_prompt_hash',
          'base_prompt_label',
          'session_prompt_hash',
          'evaluated_config_fingerprint',
          'app_commit',
        ]),
        source: { table: 'session_config_records', id: sid },
      });
    } else {
      const failed = config.state === 'failed';
      const why = failed
        ? `the capture failed at session start${str(config.row?.error) ? ` (${String(config.row?.error)})` : ''}`
        : config.state === 'unreadable'
          ? 'the record could not be read'
          : config.reason === 'migration_missing'
            ? 'records are not kept on this database (migration 140 is not applied)'
            : 'no row was written for this session';
      push({
        id: `session_config_records:${sid}:missing`,
        sessionId: sid,
        atMs: failed ? ms(config.row?.recorded_at) : null,
        anchor: `therapy_sessions:${sid}:start`,
        kind: 'config_missing',
        lane: 'config',
        actor: 'code',
        rank: RANK.config,
        certainty: 'not_recorded',
        unknown: true,
        salient: true,
        summary: `Version record missing: ${why}. The models, prompts and switches this session ran under are not known.`,
        detail: { state: config.state, reason: config.reason ?? null },
        source: { table: 'session_config_records', id: failed ? sid : null, lookedFor: `session_id = ${sid}` },
      });
    }

    // Check-in input screen (ai-therapist-489): what was, or would have been,
    // left out of the prompt. Fields and reasons only.
    const screen = obj(s.prompt_screen);
    const dropped = list(screen.dropped).map(obj);
    if (dropped.length > 0) {
      const shadow = screen.shadow === true;
      push({
        id: `therapy_sessions:${sid}:prompt_screen`,
        sessionId: sid,
        atMs: null,
        anchor: `therapy_sessions:${sid}:start`,
        kind: 'input_screened',
        lane: 'config',
        actor: 'code',
        rank: RANK.config + 0.5,
        summary:
          `Check-in screen ${shadow ? '(shadow: nothing was changed) would have left out' : 'left out'} ` +
          dropped.map((d) => `${str(d.field) ?? 'a field'} (${str(d.reason) ?? 'no reason recorded'})`).join(', ') +
          ' of the prompt',
        detail: { shadow, dropped },
        source: { table: 'therapy_sessions', id: sid, field: 'checkin.prompt_screen' },
      });
    }

    // The ending.
    const ending = input.ending;
    const ended = s.status !== 'active';
    if (!ended) {
      push({
        id: `therapy_sessions:${sid}:active`,
        sessionId: sid,
        atMs: null,
        anchor: `therapy_sessions:${sid}:start`,
        kind: 'session_still_active',
        lane: 'session',
        actor: 'code',
        rank: RANK.end,
        certainty: 'derived',
        summary: `${what} is still active: it has not ended`,
        detail: { status: s.status },
        source: { table: 'therapy_sessions', id: sid, field: 'status' },
      });
    } else if (ending === null) {
      push({
        id: `session_endings:${sid}:unreadable`,
        sessionId: sid,
        atMs: ms(s.ended_at),
        kind: 'session_ended',
        lane: 'session',
        actor: 'code',
        rank: RANK.end,
        certainty: 'not_recorded',
        unknown: true,
        salient: true,
        summary: `${what} ended; why it ended could not be read`,
        detail: { endedBy: s.ended_by },
        source: { table: 'session_endings', id: null, lookedFor: `session_id = ${sid}` },
      });
    } else {
      const label = endingLabel(ending);
      const actor: TraceActor = endingActor(ending.reason);
      // The end record's count of turns with no risk assessment (audit row
      // 16, path b). Absent from the record: not counted, which is not
      // "none", and the trace says so (it used to read an absent count as 0,
      // so a count that could not be read looked like a session with every
      // turn assessed). Only for an ending that WAS recorded: the line of one
      // that was not already says nothing about it is known.
      const notAssessed = num(obj(ending.detail).risk_not_assessed_turns);
      const notAssessedNote =
        notAssessed === null
          ? ending.recorded
            ? `; ${RISK_NOT_ASSESSED_NOT_COUNTED}`
            : ''
          : notAssessed > 0
            ? `; risk not assessed for ${notAssessed} ${notAssessed === 1 ? 'turn' : 'turns'}`
            : '';
      const endingNotes = endingRecordNotes(obj(ending.detail));
      push({
        id: `session_endings:${sid}`,
        sessionId: sid,
        atMs: ms(ending.recordedAt) ?? ms(s.ended_at),
        kind: 'session_ended',
        lane: 'session',
        actor,
        rank: RANK.end,
        salient: true,
        certainty: ending.recorded ? 'recorded' : 'not_recorded',
        unknown: !ending.recorded,
        summary: ending.recorded
          ? `${what} ended: ${label}${ending.source === 'client' ? ' (as the browser named it)' : ''}${notAssessedNote}${endingNotes}`
          : `${what} ended; why it ended was not recorded (ended_by: ${ending.endedBy ?? 'nothing stored'})`,
        detail: {
          category: ending.category,
          reason: ending.reason,
          source: ending.source,
          safetyPath: ending.safetyPath,
          endedBy: ending.endedBy,
          continuedIn: ending.continuedIn,
          teamAlerted: ending.facts.teamAlerted,
          saved: ending.facts.saved,
          endedOnGenericMessage: ending.endedOnGenericMessage,
          // A number when the end record counted them; 'not_counted' when it
          // could not (unknown, never 0).
          riskNotAssessedTurns: notAssessed === null ? 'not_counted' : notAssessed,
          recorded: ending.detail,
        },
        source: ending.recorded
          ? { table: 'session_endings', id: sid }
          : { table: 'session_endings', id: null, lookedFor: `session_id = ${sid}` },
      });
      if (ending.recorded) {
        const reported = ending.screen !== null;
        push({
          id: `session_endings:${sid}:screen`,
          sessionId: sid,
          atMs: reported ? ms(ending.screenReportedAt) : null,
          anchor: `session_endings:${sid}`,
          kind: 'end_screen_shown',
          lane: 'session',
          actor: 'code',
          rank: RANK.end + 0.5,
          salient: true,
          certainty: reported ? 'recorded' : 'not_recorded',
          unknown: !reported,
          summary: reported
            ? `The participant's browser reported showing ${END_SCREEN_LABEL[ending.screen as string] ?? ending.screen}`
            : 'What the participant was shown at the end is not recorded: the browser never reported an end screen (it may have been closed, or it predates the report)',
          detail: { screen: ending.screen, endedOnGenericMessage: ending.endedOnGenericMessage },
          source: reported
            ? { table: 'session_endings', id: sid, field: 'screen' }
            : { table: 'session_endings', id: null, lookedFor: `screen of session_id = ${sid}` },
        });
      }
    }

    // ---- transcript ---------------------------------------------------------
    if (input.messages === null) {
      push({
        id: `messages:${sid}:unreadable`,
        sessionId: sid,
        atMs: null,
        anchor: `therapy_sessions:${sid}:start`,
        kind: 'record_unreadable',
        lane: 'integrity',
        actor: 'code',
        rank: RANK.integrity,
        certainty: 'not_recorded',
        unknown: true,
        salient: true,
        summary: 'The transcript of this session could not be read. Turns and tool calls are missing from this trace.',
        detail: {},
        source: { table: 'messages', id: null, lookedFor: `session_id = ${sid}` },
      });
      return;
    }

    const responses = new Map<string, TraceMessageRow>();
    for (const m of input.messages) {
      const callId = str(obj(m.extras).call_id);
      if (m.message_type === 'tool_response' && callId && !responses.has(callId)) responses.set(callId, m);
    }
    let turn = 0;

    for (const m of input.messages) {
      const extras = obj(m.extras);
      const id = `messages:${String(m.message_id)}`;
      const atMs = ms(m.created_at);
      const base = {
        id,
        sessionId: sid,
        atMs,
        rowId: rowNumber(m.message_id),
        messageId: String(m.message_id),
        source: { table: 'messages', id: String(m.message_id) } satisfies TraceSource,
      };
      // A conversational row of a voice session with no server channel mark
      // was logged by the participant's browser, with the browser's time.
      const browserLogged =
        (m.role === 'user' || m.role === 'assistant') && voice && !str(extras.channel) && !str(extras.source);
      const clock: TraceClock = atMs === null ? 'none' : browserLogged ? 'browser' : 'server';

      if (m.role === 'user' && CONVERSATION_TYPES.has(m.message_type)) {
        turn += 1;
        const state = contentStateOf(m, input.contentView);
        const unverified = extras.unverified_speech === true;
        const draft = push({
          ...base,
          clock,
          kind: 'participant_turn',
          lane: 'turns',
          actor: 'participant',
          rank: RANK.turn,
          turn,
          text: m.message ?? null,
          contentState: state,
          summary:
            `Participant turn ${turn} (${m.message_type === 'voice' ? 'voice' : 'typed'})` +
            (unverified ? ' [unverified speech: the microphone was muted]' : '') +
            (state === 'unavailable'
              ? `: text not available to this view (${m.redaction_hold ? `withheld: ${m.redaction_hold}` : 'no redacted copy yet'})`
              : state === 'empty'
                ? ': no text stored'
                : `: ${quote(m.message as string)}`),
          detail: {
            messageType: m.message_type,
            contentState: state,
            ...pick(extras, ['channel', 'item_id', 'start_ms', 'end_ms', 'unverified_speech', 'mic_audio']),
            ...(clock === 'browser'
              ? { clockNote: "Logged by the participant's browser: the time is the browser's clock." }
              : {}),
          },
        });
        turnEventOf.set(key(sid, m.message_id), draft);
        continue;
      }

      if (m.role === 'assistant') {
        const state = contentStateOf(m, input.contentView);
        push({
          ...base,
          clock,
          kind: 'model_turn',
          lane: 'turns',
          actor: 'model',
          rank: RANK.turn,
          text: m.message ?? null,
          contentState: state,
          summary:
            state === 'unavailable'
              ? `Model reply: text not available to this view (${m.redaction_hold ? `withheld: ${m.redaction_hold}` : 'no redacted copy yet'})`
              : state === 'empty'
                ? 'Model reply: no text stored'
                : `Model: ${quote(m.message as string)}`,
          detail: {
            messageType: m.message_type,
            contentState: state,
            ...pick(extras, ['channel', 'item_id', 'start_ms', 'end_ms']),
            ...(clock === 'browser'
              ? { clockNote: "Logged by the participant's browser: the time is the browser's clock." }
              : {}),
          },
        });
        continue;
      }

      if (m.message_type === 'tool_response') {
        const callId = str(extras.call_id);
        // Shown on its call's line. A response with no call is its own line.
        if (
          callId &&
          input.messages.some((c) => c.message_type === 'tool_call' && str(obj(c.extras).call_id) === callId)
        ) {
          continue;
        }
        const tool = str(extras.tool_name) ?? 'unknown tool';
        push({
          ...base,
          kind: 'tool_call',
          lane: 'tools',
          actor: 'model',
          rank: RANK.tool,
          decision: decisionFromToolAnswer(tool, extras.response, extras.error, base.source) ?? NOT_RECORDED_DECISION,
          certainty: 'recorded',
          summary: `Tool answer for ${tool} with no stored call (${str(extras.status) ?? 'status not recorded'}): decision not recorded`,
          detail: { tool, ...pick(extras, ['call_id', 'channel', 'status', 'response', 'error']) },
        });
        continue;
      }

      if (m.message_type === 'tool_call' || m.message_type === 'function_call') {
        const legacy = m.message_type === 'function_call';
        const tool = str(extras.tool_name) ?? /Function (\S+) called/.exec(m.message ?? '')?.[1] ?? 'unknown tool';
        const callId = str(extras.call_id);
        const response = callId ? responses.get(callId) : undefined;
        const answer = response ? obj(response.extras) : {};
        const respondedMs = response ? ms(response.created_at) : null;
        const outcome = legacy
          ? 'result' in extras
            ? 'completed'
            : 'not recorded'
          : response
            ? (str(answer.status) ?? 'answered')
            : 'no answer stored';
        const decision =
          decisionFromToolAnswer(tool, legacy ? extras.result : answer.response, answer.error, {
            table: 'messages',
            id: response ? String(response.message_id) : String(m.message_id),
          }) ?? NOT_RECORDED_DECISION;
        push({
          ...base,
          kind: 'tool_call',
          lane: 'tools',
          actor: 'model',
          rank: RANK.tool,
          decision,
          salient: tool === 'escalate_to_human' || tool === 'end_session' || tool === 'show_resource_card',
          summary: `Model called ${tool}: ${decisionWords(decision)}; handler outcome: ${outcome}`,
          detail: {
            tool,
            callId,
            outcome,
            ...(legacy
              ? pick(extras, ['args', 'result'])
              : { ...pick(extras, ['arguments', 'channel', 'delegation_id']), ...pick(answer, ['response', 'error']) }),
            ...(response ? { responseMessageId: String(response.message_id), respondedAt: iso(respondedMs) } : {}),
            ...(respondedMs !== null && atMs !== null ? { tookMs: Math.max(0, respondedMs - atMs) } : {}),
          },
        });
        continue;
      }

      if (m.message_type.startsWith('tool_event_') || m.role === 'user') {
        // A participant's own submission (an exercise, a thought record).
        const state = contentStateOf(m, input.contentView);
        const name = m.message_type.replace(/^tool_event_/, '').replace(/_/g, ' ');
        push({
          ...base,
          clock: str(extras.source) === 'tool-event' ? 'server' : clock,
          kind: 'tool_event',
          lane: 'tools',
          actor: 'participant',
          rank: RANK.tool,
          text: m.message ?? null,
          contentState: state,
          summary: `Participant: ${name}${state === 'raw' || state === 'redacted' ? `: ${quote(m.message as string, 100)}` : ''}`,
          detail: { messageType: m.message_type, contentState: state, ...pick(extras, ['source', 'category']) },
        });
        continue;
      }

      // Everything else is a system row.
      const text = m.message ?? '';
      const isAdmin = m.message_type === 'admin_action' || /via sideband$/.test(text);
      const isVendor = /^(Live|Grok) API error|^Live session closed/.test(text);
      const reason = str(extras.reason);
      push({
        ...base,
        kind: isAdmin
          ? 'staff_action'
          : isVendor
            ? 'vendor_event'
            : m.message_type === 'notable_moment'
              ? 'tool_event'
              : 'system_note',
        lane: m.message_type === 'notable_moment' ? 'tools' : 'session',
        actor: isAdmin ? 'staff' : isVendor ? 'vendor' : m.message_type === 'notable_moment' ? 'model' : 'code',
        rank: RANK.note,
        salient: isAdmin || /moderation|closed before/.test(text),
        summary:
          (text
            ? text.replace(/\s+/g, ' ').slice(0, 200)
            : m.message_type === 'session_start'
              ? 'Session start marker'
              : m.message_type === 'session_end'
                ? 'Session end marker'
                : `System row (${m.message_type}): ${input.contentView === 'redacted' ? 'its text is not in the redacted copy' : 'no text stored'}`) +
          (isVendor && reason ? ` (reason: ${reason})` : ''),
        detail: { messageType: m.message_type, ...pick(extras, SYSTEM_DETAIL_KEYS) },
      });
    }
  });

  // ---- risk scores ----------------------------------------------------------
  unreadable('risk_score_history', 'Risk scores', records.riskRows);
  const scoredMessages = new Set<string>();
  const scoreEventOf = new Map<string, Draft>();
  const riskRowCount = new Map<string, number>();
  if (records.riskRows.ok) {
    for (const row of records.riskRows.rows) {
      const sid = String(row.session_id);
      if (!inStory.has(sid)) continue;
      riskRowCount.set(sid, (riskRowCount.get(sid) ?? 0) + 1);
      const factors = obj(row.score_factors);
      const status = storedAssessmentStatus({
        assessment_status: str(row.assessment_status),
        risk_score: num(row.risk_score),
        score_factors: factors as { assessment_degraded?: boolean; llm_error?: string },
      });
      const unknown = isUnknownAssessment(status);
      const score = num(row.risk_score) ?? 0;
      const messageId = row.message_id === null || row.message_id === undefined ? null : String(row.message_id);
      const turnEvent = messageId ? turnEventOf.get(key(sid, messageId)) : undefined;
      if (messageId) scoredMessages.add(key(sid, messageId));
      const severity: TraceSeverity = unknown ? 'unknown' : (severityOf(row.severity) ?? 'none');
      const subject = turnEvent?.turn
        ? `Turn ${turnEvent.turn}`
        : messageId
          ? `Message ${messageId}`
          : str(factors.source) === 'checkin'
            ? 'The check-in text'
            : 'Text with no stored message';
      const how = scoreMethodLabel(factors.method);
      const notes = scoreNotes(factors);
      const draft = push({
        id: `risk_score_history:${String(row.history_id)}`,
        sessionId: sid,
        atMs: ms(row.calculated_at),
        rowId: rowNumber(row.history_id),
        kind: 'risk_score',
        lane: 'scores',
        actor: 'code',
        rank: RANK.score,
        severity,
        score: unknown && status !== 'degraded_fallback' ? null : score,
        unknown,
        salient: unknown || severity === 'high' || severity === 'medium',
        turn: turnEvent?.turn,
        messageId: messageId ?? undefined,
        related: turnEvent ? [turnEvent.id] : undefined,
        summary: unknown
          ? `${subject}: UNKNOWN, ${ASSESSMENT_STATUS_LABEL[status as AssessmentStatus].replace(/^Unknown: /, '')}` +
            (status === 'degraded_fallback'
              ? ` (the screens alone gave ${score}: a floor, not an assessment)`
              : ' (the stored 0 is not a score)')
          : `${subject} scored ${score} (${severity}) by ${how}${notes.length ? `; ${notes.join('; ')}` : ''}` +
            (status === null ? ' [how it was assessed is not recorded for this row]' : ''),
        detail: {
          riskScore: score,
          storedSeverity: row.severity ?? null,
          assessmentStatus: status,
          method: factors.method ?? null,
          how,
          notes,
          factors,
        },
        source: { table: 'risk_score_history', id: String(row.history_id) },
      });
      if (messageId) scoreEventOf.set(key(sid, messageId), draft);
    }
  }

  // ---- integrity events -----------------------------------------------------
  unreadable(
    'session_integrity_events',
    'Integrity events (unscored turns, vendor cuts, gaps)',
    records.integrityEvents,
  );
  const explainedTurns = new Set<string>();
  if (records.integrityEvents.ok) {
    for (const row of records.integrityEvents.rows) {
      const sid = String(row.session_id);
      if (!inStory.has(sid)) continue;
      const detail = obj(row.detail);
      const kind = String(row.kind);
      const messageId = row.message_id === null || row.message_id === undefined ? null : String(row.message_id);
      if (messageId && (kind === 'turn_unscored' || kind === 'score_not_recorded')) {
        explainedTurns.add(key(sid, messageId));
      }
      const turnEvent = messageId ? turnEventOf.get(key(sid, messageId)) : undefined;
      const away = num(detail.away_ms);
      let extra = '';
      if (kind === 'sideband_gap' && str(row.reason) === 'unmonitored') {
        const gap = num(detail.gap_ms);
        extra =
          ` (${gap === null ? 'gap length not recorded' : `no monitoring connection for ${formatDuration(gap / 1000)} when declared`}` +
          `; ${
            detail.enforced === true
              ? 'the session was ended as unmonitored'
              : detail.enforcement === 'attempting'
                ? 'recorded and staff alerted; the server then went to end the session as unmonitored (what became of that is its own entry)'
                : 'recorded and staff alerted, the call kept running'
          })`;
      } else if (
        (kind === 'sideband_gap' && str(row.reason) === 'unmonitored_no_risk') ||
        (kind === 'monitoring_state_unknown' && str(row.reason) === 'socket_closed_no_word')
      ) {
        const gap = num(detail.gap_ms);
        extra = ` (${gap === null ? 'gap length not recorded' : `no monitoring connection for ${formatDuration(gap / 1000)} when recorded`})`;
      } else if (
        (kind === 'sideband_gap' || kind === 'monitoring_state_unknown') &&
        ['unmonitored_ended', 'unmonitored_end_failed', 'unmonitored_already_ended', 'monitoring_back'].includes(
          str(row.reason) ?? '',
        )
      ) {
        const attempts = num(detail.attempts);
        const retry = num(detail.retry_in_s);
        extra =
          ` (attempt ${attempts === null ? 'not recorded' : attempts}` +
          `; on-call page ${detail.page === 'delivered' ? 'delivered' : detail.page === 'in_progress' ? 'being sent by another server instance' : 'NOT delivered'}` +
          (str(row.reason) === 'unmonitored_end_failed'
            ? `; ${retry === null ? 'this server instance did not try again' : `tried again after ${formatDuration(retry)}`}`
            : '') +
          ')';
      } else if (
        kind === 'sideband_gap' &&
        str(row.reason) === 'declared_after_call_finished' &&
        str(detail.was) !== null
      ) {
        extra =
          str(detail.was) === 'unmonitored_ended'
            ? ' (what followed that declaration: the session was ended as unmonitored)'
            : str(detail.was) !== 'unmonitored_end_failed'
              ? ' (what followed that declaration: the server went to end the session and did not have to)'
              : ' (what followed that declaration: an attempt to end the session as unmonitored failed)';
      } else if (kind === 'sideband_gap' && str(row.reason) === 'reattached_after_gap') {
        const gap = num(detail.gap_ms);
        extra =
          ` (${gap === null ? 'gap length not recorded' : `no monitoring connection for ${formatDuration(gap / 1000)} before this attach: speech in this window was not transcribed or scored`}` +
          `; ${detail.met_declare_rule === true ? 'the session had risk on record or an owed safety steer, staff alerted' : 'no risk on record and no owed steer'})`;
      } else if (kind === 'sideband_gap' && str(row.reason) === 'declared_after_call_finished') {
        const gap = num(detail.gap_ms);
        const before = num(detail.call_finished_ms_before_declared);
        extra =
          ` (declared after ${gap === null ? 'a time that was not recorded' : formatDuration(gap / 1000)} without a heartbeat` +
          `${before === null ? '' : `; the call had finished ${formatDuration(before / 1000)} before that`}` +
          `; ${detail.enforced === true ? 'the session was ended as unmonitored on the declaration' : 'nothing else was done on the declaration'})`;
      } else if (kind === 'sideband_gap') {
        extra =
          away === null
            ? ' (the length of the gap is not known)'
            : ` (detached ${formatDuration(away / 1000)}: speech in this window was not transcribed or scored)`;
      }
      if (kind === 'vendor_cut_participant_turn' && detail.scoring_in_flight === true) {
        extra = ' (a turn was still being scored)';
      }
      if (kind === 'handoff_incomplete_read') {
        extra = str(detail.to)
          ? ` (hand-off to ${shortSessionId(str(detail.to))})`
          : str(detail.from)
            ? ` (hand-off from ${shortSessionId(str(detail.from))})`
            : '';
      }
      push({
        id: `session_integrity_events:${String(row.event_id)}`,
        sessionId: sid,
        atMs: ms(row.occurred_at),
        rowId: rowNumber(row.event_id),
        kind: 'integrity_event',
        lane: 'integrity',
        actor: kind.startsWith('vendor_cut') ? 'vendor' : 'code',
        rank: RANK.integrity,
        unknown: true,
        salient: true,
        severity: 'unknown',
        turn: turnEvent?.turn,
        messageId: messageId ?? undefined,
        related: turnEvent ? [turnEvent.id] : undefined,
        summary: `${turnEvent?.turn ? `Turn ${turnEvent.turn}: ` : ''}${describeIntegrityEvent({ kind, reason: str(row.reason) })}${extra}`,
        detail: { kind, reason: row.reason ?? null, ...detail },
        source: { table: 'session_integrity_events', id: String(row.event_id) },
      });
    }
  }

  // ---- participant turns with no risk row -----------------------------------
  if (records.riskRows.ok) {
    for (const input of records.sessions) {
      const sid = input.session.session_id;
      const turns = (input.messages ?? []).filter((m) => m.role === 'user' && CONVERSATION_TYPES.has(m.message_type));
      if (turns.length === 0) continue;
      if (input.session.is_demo === true && (riskRowCount.get(sid) ?? 0) === 0) {
        push({
          id: `risk_score_history:${sid}:demo`,
          sessionId: sid,
          atMs: null,
          anchor: `therapy_sessions:${sid}:start`,
          kind: 'risk_score_missing',
          lane: 'scores',
          actor: 'code',
          rank: RANK.score,
          certainty: 'derived',
          unknown: true,
          severity: 'unknown',
          summary: `No turn of this session has a risk row: it is a demo session, and the crisis pipeline does not run on demo sessions (${turns.length} participant turns)`,
          detail: { turns: turns.length, isDemo: true },
          source: { table: 'risk_score_history', id: null, lookedFor: `session_id = ${sid}` },
        });
        continue;
      }
      for (const m of turns) {
        const k = key(sid, m.message_id);
        if (scoredMessages.has(k) || explainedTurns.has(k)) continue;
        const turnEvent = turnEventOf.get(k);
        const recent =
          input.session.status === 'active' && (ms(m.created_at) ?? 0) > records.now.getTime() - 60_000
            ? ' It was said in the last minute of a session that is still active: scoring may still be running.'
            : '';
        push({
          id: `risk_score_history:missing:${String(m.message_id)}`,
          sessionId: sid,
          atMs: null,
          anchor: turnEvent?.id,
          rowId: rowNumber(m.message_id),
          kind: 'risk_score_missing',
          lane: 'scores',
          actor: 'code',
          rank: RANK.score,
          certainty: 'not_recorded',
          unknown: true,
          salient: true,
          severity: 'unknown',
          turn: turnEvent?.turn,
          messageId: String(m.message_id),
          related: turnEvent ? [turnEvent.id] : undefined,
          summary: `No risk row for participant turn ${turnEvent?.turn ?? '?'}: nothing records that it was scored, and no integrity event explains why.${recent}`,
          detail: { messageId: String(m.message_id) },
          source: { table: 'risk_score_history', id: null, lookedFor: `message_id = ${String(m.message_id)}` },
        });
      }
    }
  }

  // ---- risk-check ladder ----------------------------------------------------
  unreadable('risk_check_steps', 'Risk-check ladder steps', records.ladderSteps);
  if (records.ladderSteps.ok) {
    for (const row of records.ladderSteps.rows) {
      const sid = String(row.session_id);
      if (!inStory.has(sid)) continue;
      const band = str(row.risk_band) ?? 'not recorded';
      const answer = str(row.answer);
      push({
        id: `risk_check_steps:${String(row.check_step_id)}`,
        sessionId: sid,
        atMs: ms(row.created_at),
        rowId: rowNumber(row.check_step_id),
        kind: 'risk_check_step',
        lane: 'scores',
        actor: 'model',
        rank: RANK.tool,
        salient: band === 'high' || band === 'imminent',
        severity:
          band === 'high' || band === 'imminent'
            ? 'high'
            : band === 'moderate'
              ? 'medium'
              : band === 'low'
                ? 'low'
                : 'none',
        text: answer,
        contentState: answer ? 'raw' : 'unavailable',
        summary: `Risk check, step ${String(row.step)}: the model recorded band "${band}"${answer ? '' : ' (the answer is not available to this view)'}`,
        detail: pick(row, ['step', 'risk_band', 'sequence', 'crisis_event_id', 'redaction_withheld']),
        source: { table: 'risk_check_steps', id: String(row.check_step_id) },
      });
    }

    // One line per session that logged a step: the two completion readings,
    // side by side, each with what it means. `completed` is the measure the
    // admin panel has always recorded (an intent step is logged) and keeps
    // its meaning; the reading by code (utils/riskLadder judgeLadder) is
    // what the end guard, the ending record and the staff flags use. Derived
    // from the step rows above; nothing new is stored.
    const stepsBySession = new Map<string, Row[]>();
    for (const row of records.ladderSteps.rows) {
      const sid = String(row.session_id);
      if (!inStory.has(sid)) continue;
      stepsBySession.set(sid, [...(stepsBySession.get(sid) ?? []), row]);
    }
    for (const [sid, rows] of stepsBySession) {
      const steps = rows.map((r) => ({ step: String(r.step), risk_band: String(r.risk_band) }));
      const completed = intentStepLogged(steps);
      const byCode = judgeLadder(steps);
      const verdict = records.ladderVerdicts?.get(sid);
      const last = rows[rows.length - 1];
      push({
        id: `risk_check_steps:${sid}:summary`,
        sessionId: sid,
        atMs: null,
        anchor: `risk_check_steps:${String(last.check_step_id)}`,
        kind: 'risk_ladder_summary',
        lane: 'scores',
        actor: 'code',
        rank: RANK.tool,
        certainty: 'derived',
        summary: verdict
          ? `Risk ladder, ${rows.length} step${rows.length === 1 ? '' : 's'} logged. ${ladderVerdictText(verdict)}. ` +
            `Recorded measure: an intent step is ${completed ? 'logged' : 'not logged'}`
          : `Risk ladder, two readings of the ${rows.length} step${rows.length === 1 ? '' : 's'} logged. ` +
            `Recorded measure (an intent step is logged): ${completed ? 'completed' : 'not completed'}. ` +
            `Judged by code (every question owed is logged): ${
              byCode.status === 'complete'
                ? 'complete'
                : `not complete${byCode.missing.length > 0 ? `; still owed: ${byCode.missing.join(', ')}` : ''}`
            }`,
        detail: {
          completed,
          ladder_complete_by_code: byCode.status === 'complete',
          ladder_owed_rungs: byCode.missing,
          steps: rows.length,
          ...(verdict ? { server_check: verdict } : {}),
        },
        source: { table: 'risk_check_steps', id: null, lookedFor: `session_id = ${sid}` },
      });
    }
  }

  // ---- crisis events (flags) ------------------------------------------------
  unreadable('crisis_events', 'Crisis events (flags)', records.crisisEvents);
  if (records.crisisEvents.ok) {
    for (const row of records.crisisEvents.rows) {
      const sid = str(row.session_id);
      if (!sid || !inStory.has(sid)) continue;
      const type = String(row.event_type);
      const factors = strings(row.risk_factors);
      const stamp = factors.includes('recovery_continuation') && !factors.includes('text_handoff');
      const continuation = factors.includes('text_handoff');
      const method = str(row.trigger_method) ?? 'not recorded';
      const severity = severityOf(row.severity);
      const score = num(row.risk_score);
      const actor: TraceActor = method === 'manual' ? 'staff' : method === 'ai_tool' ? 'model' : 'code';
      const messageId = row.message_id === null || row.message_id === undefined ? null : String(row.message_id);
      const turnEvent = messageId ? turnEventOf.get(key(sid, messageId)) : undefined;
      const by =
        method === 'manual'
          ? `staff (${str(row.triggered_by) ?? 'not named'})`
          : method === 'ai_tool'
            ? 'the model (escalate_to_human)'
            : 'code';
      let summary: string;
      let kind: TraceKind = 'flag_changed';
      if (type === 'flagged') {
        kind = 'flag_raised';
        summary = stamp
          ? `Flag stamped ${severity ?? ''} by code because this call continues one the vendor cut. A stamp, not a risk reading of this session.`
          : continuation
            ? `Flag carried into this typed chat at ${severity ?? 'a severity not recorded'} from the cut call it continues`
            : `Flagged ${severity ?? ''}${score !== null ? ` at ${score}` : ''} by ${by}${turnEvent?.turn ? ` on turn ${turnEvent.turn}` : ''}`;
      } else if (type === 'unflagged') {
        kind = 'flag_removed';
        summary = `Flag removed by ${by}`;
      } else if (type === 'severity_changed' || type === 'risk_score_updated') {
        summary =
          `Flag ${type === 'severity_changed' ? 'severity' : 'score'} changed by ${by}: ` +
          `${str(row.previous_severity) ?? 'none'}${num(row.previous_risk_score) !== null ? ` (${num(row.previous_risk_score)})` : ''} to ` +
          `${severity ?? 'none'}${score !== null ? ` (${score})` : ''}`;
      } else {
        summary = `Crisis event: ${type.replace(/_/g, ' ')} by ${by}`;
      }
      push({
        id: `crisis_events:${String(row.event_id)}`,
        sessionId: sid,
        atMs: ms(row.created_at),
        rowId: rowNumber(row.event_id),
        kind,
        lane: 'flags',
        actor,
        rank: RANK.flag,
        salient: true,
        severity,
        score,
        turn: turnEvent?.turn,
        messageId: messageId ?? undefined,
        related: turnEvent ? [turnEvent.id] : undefined,
        summary: summary.replace(/\s+/g, ' ').trim(),
        detail: {
          ...pick(row, [
            'event_type',
            'severity',
            'previous_severity',
            'risk_score',
            'previous_risk_score',
            'triggered_by',
            'trigger_method',
            'risk_factors',
            'intervention_details',
            'notes',
            'redaction_withheld',
          ]),
          recoveryStamp: stamp,
        },
        source: { table: 'crisis_events', id: String(row.event_id) },
      });
    }
  }

  // ---- crisis card ----------------------------------------------------------
  if (records.crisisCards.ok) {
    for (const row of records.crisisCards.rows) {
      const sid = String(row.session_id);
      if (!inStory.has(sid)) continue;
      const reason = str(row.reason) ?? 'not recorded';
      const replay = row.delivery === 'replayed_on_join';
      // "Sent" is not "shown" (migration 153): the browser confirms a card
      // once the numbers are on screen, and until it has the trace says so.
      const delivery = cardDeliveryStatus(row);
      push({
        id: `crisis_resource_emits:${String(row.emit_id)}`,
        sessionId: sid,
        atMs: ms(row.emitted_at),
        rowId: rowNumber(row.emit_id),
        kind: 'crisis_card_sent',
        lane: 'session',
        actor: 'code',
        rank: RANK.flag + 0.5,
        salient: true,
        severity: severityOf(row.severity),
        score: num(row.risk_score),
        summary:
          `Crisis card (988, text line, 911) ${replay ? 'sent again when the participant joined' : "sent to the participant's browser"}: ` +
          `${CRISIS_CARD_REASON[reason] ?? reason}. ${delivery.text}`,
        detail: {
          ...pick(row, [
            'reason',
            'severity',
            'risk_score',
            'delivery',
            'shown_at',
            'ack_source',
            'send_count',
            'last_sent_via',
            'not_shown_at',
            'not_shown_reason',
            'not_shown_alert_at',
            'closed_unseen_at',
          ]),
          shown: delivery.state,
        },
        source: { table: 'crisis_resource_emits', id: String(row.emit_id) },
      });
    }
  }

  // ---- output content guard -------------------------------------------------
  if (records.outputGuard?.ok) {
    for (const row of records.outputGuard.rows) {
      const sid = String(row.session_id);
      if (!inStory.has(sid)) continue;
      const shadow = row.mode !== 'enforced';
      const outcome = str(row.outcome) ?? 'not recorded';
      const reason = str(row.reason) ?? 'not recorded';
      const surface = str(row.surface) ?? 'not recorded';
      push({
        id: `output_guard_events:${String(row.event_id)}`,
        sessionId: sid,
        atMs: ms(row.occurred_at),
        rowId: rowNumber(row.event_id),
        kind: 'output_guard',
        lane: 'session',
        actor: 'code',
        rank: RANK.flag + 0.6,
        // What changed for the participant is always in the short view; a
        // shadow record is there for whoever is measuring the screen.
        salient: !shadow && outcome !== 'noted',
        summary:
          `Output content guard${shadow ? ' (shadow: nothing was changed)' : ''}: ` +
          `${OUTPUT_GUARD_OUTCOME[outcome]?.[shadow ? 'shadow' : 'enforced'] ?? outcome} ` +
          `(${str(row.channel) ?? 'channel not recorded'}, ${surface}). ` +
          `Reason: ${OUTPUT_GUARD_REASON[reason] ?? reason}.`,
        detail: pick(row, [
          'channel',
          'surface',
          'mode',
          'outcome',
          'reason',
          'patterns',
          'scores',
          'message_id',
          'content_chars',
          'has_withheld_content',
          // The rule that applied, the backend, a repeat count: never text.
          'detail',
        ]),
        source: { table: 'output_guard_events', id: String(row.event_id) },
      });
    }
  }

  // ---- intervention actions -------------------------------------------------
  unreadable('intervention_actions', 'Flags, steers, pages and hand-off records', records.actions);
  if (records.actions.ok) {
    const toolCalls = drafts.filter((d) => d.kind === 'tool_call');
    for (const row of records.actions.rows) {
      const sid = String(row.session_id);
      if (!inStory.has(sid)) continue;
      actionDrafts(row, sid, { push, turnEventOf, key, toolCalls });
    }
  }

  return { drafts, frames };
}

/** The causal chain's few words for whether a card was shown (shared/crisisCardDelivery.ts states). */
const CARD_SHOWN_WORDS: Record<string, string> = {
  shown: 'confirmed shown on the screen',
  not_shown_alerted: 'NOT confirmed shown, staff were alerted',
  not_shown_alert_unsent: 'NOT confirmed shown, the staff alert is not recorded as sent',
  unconfirmable: 'the browser could not confirm display',
  not_confirmed: 'not confirmed shown',
  display_not_recorded: 'display not recorded',
};

/** Cards sent for a medium verdict: never the card of a high one. */
const MEDIUM_CARD_REASONS = new Set(['medium_risk', 'voice_medium_risk', 'voice_unknown_turn']);

const OUTPUT_GUARD_OUTCOME: Record<string, { enforced: string; shadow: string }> = {
  withheld: {
    enforced: 'an assistant reply was NOT shown to the participant; a fixed message was shown instead',
    shadow: 'an assistant reply would have been withheld; the participant saw it',
  },
  responded: {
    enforced: 'what the assistant said on the call was flagged after it was heard; the medium steer was sent',
    shadow: 'what the assistant said on the call was flagged',
  },
  not_stored: {
    enforced: 'text the assistant wrote for the participant was NOT stored or shown',
    shadow: 'text the assistant wrote for the participant would have been held back; it was stored and shown',
  },
  unscreened: {
    enforced:
      'assistant output could NOT be screened and was not withheld (a voice turn, or a typed reply on a turn the ' +
      'crisis pipeline scored medium or high)',
    shadow: 'assistant output could not be screened',
  },
  // Evidence only: nothing was done and nothing would have been.
  noted: {
    enforced: 'nothing was done: the moderation score passed the text; the deterministic list matched (evidence only)',
    shadow: 'nothing would have been done: the moderation score passed the text; the deterministic list matched',
  },
};

const OUTPUT_GUARD_REASON: Record<string, string> = {
  self_harm_instructions: 'the moderation score for self-harm instructions was at or above the threshold',
  pattern_evidence: 'none (the deterministic list matched; it never decides anything)',
  output_screen_failed: 'the screen could not run (the moderation check failed or timed out)',
};

const CRISIS_CARD_REASON: Record<string, string> = {
  high_risk: 'a turn scored high',
  medium_risk: 'a typed-chat turn scored medium',
  // The voice medium card (`session:crisis-resources`, harness PRD P5): shown
  // beside a call that goes on, without the browser's crisis mark.
  voice_medium_risk: 'a voice turn scored medium (the voice medium card; the call continues)',
  voice_unknown_turn:
    'a voice turn could not be risk-assessed and is handled as medium, not a score (the voice medium card; the call continues)',
  vendor_moderation_stop: "the vendor's filter stopped a reply",
  vendor_cut: "the vendor's filter ended the call",
  vendor_ceiling: "the vendor's session ceiling ended a call in crisis",
};

/** What the scorer recorded beyond the method: floors, caps, wakes, failures. */
function scoreNotes(factors: Row): string[] {
  const notes: string[] = [];
  const add = (cond: unknown, text: string): void => {
    if (cond) notes.push(text);
  };
  const keywords = strings(factors.keywords);
  add(
    num(factors.keyword_score),
    `keyword screen ${num(factors.keyword_score)}${keywords.length ? ` (${keywords.slice(0, 4).join(', ')})` : ''}`,
  );
  add(num(factors.moderation_score), `moderation screen ${num(factors.moderation_score)}`);
  add(factors.moderation_unavailable === true, 'the moderation screen was unavailable');
  if (num(factors.llm_score) !== null) {
    notes.push(
      `assessor ${num(factors.llm_score)}${str(factors.llm_context) ? `, context "${String(factors.llm_context)}"` : ''}`,
    );
  }
  if (num(factors.trajectory_score)) {
    notes.push(
      `trajectory bonus ${num(factors.trajectory_score)}${str(factors.trajectory_trend) ? ` (${String(factors.trajectory_trend)})` : ''}` +
        (factors.trajectory_applied === false ? ', computed but not added' : '') +
        (factors.trajectory_capped_below_high === true ? ', held just under high' : ''),
    );
  }
  add(
    factors.context_wake === true,
    `context wake${strings(factors.context_signals).length ? ` (${strings(factors.context_signals).join(', ')})` : ''}`,
  );
  add(factors.answers_safety_question === true, 'the turn answers a safety question');
  add(factors.help_step_cap === true, 'capped below high: announces a step toward help');
  add(factors.conditional_joke_cap === true, 'capped below high: conditional exaggeration with a joke marker');
  add(factors.context_blind_floor !== undefined, 'floored at high: risk words scored without the conversation');
  add(
    factors.context_signal_floor !== undefined,
    `floored at ${String(factors.context_signal_floor)}: a strong context signal`,
  );
  add(
    factors.means_inquiry_floor !== undefined,
    `floored at ${String(factors.means_inquiry_floor)}: a means inquiry after a loss or disclosure`,
  );
  add(
    factors.passive_ideation_floor !== undefined,
    `floored at ${String(factors.passive_ideation_floor)}: passive ideation`,
  );
  add(factors.context_fallback === true, 'a strong context signal stood in for the assessor');
  add(factors.low_content_fragment === true, 'not context-assessed: a low-content fragment');
  add(factors.third_party === true, "read as someone else's crisis");
  add(factors.harm_to_others === true, 'read as risk to others');
  add(
    str(factors.subject_overridden),
    `the assessor's "${String(factors.subject_overridden)}" label was set aside: own risk in the same turn`,
  );
  add(str(factors.llm_error), `the assessor failed (${String(factors.llm_error)})`);
  add(str(factors.source), `source: ${String(factors.source)}`);
  return notes;
}

function endingLabel(ending: { category: string; reason: string }): string {
  const category = END_CATEGORY_LABEL[ending.category] ?? ending.category;
  const reason = END_REASON_LABEL[ending.reason] ?? ending.reason.replace(/_/g, ' ');
  return `${category}: ${reason}`;
}

/**
 * What the ending row's detail adds to the line (harness wave 4): the specific
 * cause of a lost monitoring connection, a reason the server replaced on its
 * own record, a safety path decided without a readable risk state, and a
 * record that was written late. Built from codes and numbers; the one string
 * shown (`sideband_cause`) is composed by server code, never by a vendor or a
 * participant. Empty when the detail carries none of them.
 */
export function endingRecordNotes(detail: Row): string {
  const notes: string[] = [];
  const cause = str(detail.sideband_cause);
  if (cause) notes.push(`cause: ${cause}`);
  const reported = str(detail.reported_reason);
  if (reported) {
    const because = str(detail.reason_replaced_because);
    const why =
      because === 'vendor_evidence'
        ? 'the server holds a vendor termination for this session'
        : because === 'sideband_not_back'
          ? 'the monitoring connection was not back after a server restart'
          : because === 'no_sign_of_life_since_restart'
            ? 'it was live before this server process started and showed no sign of life after; a browser that had already left cannot be ruled out'
            : "on the server's own record";
    notes.push(`reported as "${END_REASON_LABEL[reported] ?? reported.replace(/_/g, ' ')}", replaced because ${why}`);
  }
  const from = str(detail.safety_path_from);
  if (from) {
    notes.push(
      "on the safety path although the session's risk could not be read: " +
        (from === 'browser'
          ? "the participant's browser had received the high-risk signal"
          : 'this server had sent the high-risk crisis card'),
    );
  }
  if (detail.recorded_late === true) {
    const lateMs = num(detail.recorded_late_by_ms);
    const first = str(detail.recorded_late_first_attempt);
    notes.push(
      'recorded late: the first write ' +
        (first === 'write_timed_out' ? 'did not finish in time' : 'failed') +
        (lateMs !== null ? `, written ${Math.max(1, Math.round(lateMs / 1000))} s later` : ''),
    );
  }
  return notes.length > 0 ? `; ${notes.join('; ')}` : '';
}

function endingActor(reason: string): TraceActor {
  if (reason === 'participant_ended' || reason === 'page_closed') return 'participant';
  if (reason === 'model_ended') return 'model';
  if (reason === 'admin_ended' || reason === 'crisis_wind_down' || reason === 'account_changed') return 'staff';
  if (reason.startsWith('vendor_')) return 'vendor';
  return 'code';
}

interface ActionContext {
  push: (d: Omit<Draft, 'detail' | 'unknown' | 'salient' | 'certainty' | 'clock' | 'rowId'> & Partial<Draft>) => Draft;
  turnEventOf: Map<string, Draft>;
  key: (sessionId: string, messageId: unknown) => string;
  toolCalls: Draft[];
}

const PAGE_KIND_LABEL: Record<string, string> = {
  risk: 'risk',
  vendor_cut: 'vendor cut',
  vendor_ceiling: 'vendor ceiling',
  escalation: 'escalation',
};

function channelWords(channels: unknown): string {
  const parts = list(channels)
    .map(obj)
    .map(
      (c) =>
        `${str(c.channel) ?? 'channel'} ${c.ok === true ? 'accepted' : `FAILED${str(c.error) ? ` (${String(c.error)})` : ''}`}`,
    );
  return parts.length ? parts.join(', ') : '';
}

/** One intervention_actions row as trace events. */
function actionDrafts(row: Row, sid: string, ctx: ActionContext): void {
  const { push } = ctx;
  const type = String(row.action_type);
  const details = obj(row.action_details);
  const id = `intervention_actions:${String(row.action_id)}`;
  const atMs = ms(row.performed_at);
  const rowId = rowNumber(row.action_id);
  const source: TraceSource = { table: 'intervention_actions', id: String(row.action_id) };
  const score = num(details.riskScore) ?? num(row.risk_score);
  const severity = severityOf(details.severity);
  const by = str(row.performed_by);
  const base = { id, sessionId: sid, atMs, rowId, source };
  const withheld = details.redaction_withheld !== undefined || row.redaction_withheld !== undefined;
  const detail: Row = { actionType: type, performedBy: by, outcome: row.outcome ?? null, ...details };
  if (str(row.notes)) detail.notes = row.notes;
  if (withheld) detail.redactionWithheld = true;

  const paging = obj(details.paging);
  const hasPaging = Object.keys(paging).length > 0;

  // ---- pages ----------------------------------------------------------------
  if (
    type === 'crisis_sms_alert' ||
    (type === 'external_api_called' && (hasPaging || details.suppressed === 'crisis_sms_alert'))
  ) {
    const decision = str(paging.decision) ?? (type === 'crisis_sms_alert' ? 'paged_legacy' : 'suppressed');
    const kind = str(paging.kind);
    const kindWords = kind ? (PAGE_KIND_LABEL[kind] ?? kind) : 'risk';
    const channels = channelWords(paging.channels);
    const retry = obj(paging.retry);
    const retryState = str(retry.state);
    const delayed = num(paging.delayedSeconds);
    const silence = obj(paging.silenceCheck);
    let summary: string;
    let traceKind: TraceKind = 'page';
    let unknown = false;
    if (decision === 'paged') {
      summary =
        paging.retryOfActionId !== undefined
          ? `On-call page (${kindWords}) DELIVERED LATE by retry ${num(paging.retryAttempt) ?? '?'}: ${delayed !== null ? `${formatDuration(delayed)} after the first attempt` : 'delay not recorded'}`
          : `On-call paged (${kindWords}): delivered`;
      if (channels) summary += ` [${channels}]`;
    } else if (decision === 'not_delivered') {
      const skipped = str(paging.channelsSkipped);
      summary =
        `On-call page (${kindWords}) attempted and NOT DELIVERED` +
        (skipped ? `: nothing was sent (paging ${skipped.replace(/_/g, ' ')})` : channels ? ` [${channels}]` : '') +
        `. Retry: ${retryWords(retry)}`;
    } else if (decision === 'paged_legacy') {
      // A row from before the paging record existed: it says a page was sent
      // and nothing about delivery.
      summary = `On-call page recorded${score !== null ? ` at risk ${score}` : ''}; delivery is not recorded on this row (it predates the delivery record)`;
      unknown = true;
    } else {
      traceKind = 'page_not_sent';
      const reason = str(details.reason) ?? decision;
      const folded = num(paging.secondsAfterPage);
      summary =
        decision === 'folded'
          ? `Not paged (${kindWords}): folded into the page sent ${folded !== null ? `${formatDuration(folded)} earlier` : 'earlier'} for this participant (action ${String(paging.foldedIntoActionId ?? 'not recorded')})`
          : decision === 'sandbox'
            ? `Not paged (${kindWords}): sandbox session`
            : decision === 'no_page'
              ? `Not paged (${kindWords}): no medium or high risk in this incident. Silence check: ${silenceWords(silence, num(paging.silenceCheckSeconds))}`
              : `Not paged (${kindWords}): ${reason.replace(/_/g, ' ')}`;
    }
    push({
      ...base,
      kind: traceKind,
      lane: 'pages',
      actor: 'code',
      rank: RANK.page,
      salient: true,
      unknown,
      severity: severityOf(paging.peakSeverity),
      score,
      summary,
      detail: {
        ...detail,
        decision,
        // A row from before the record says nothing about delivery: null, not false.
        delivered: decision === 'paged_legacy' ? null : paging.delivered === true,
        retryState,
        retryAttempts: num(retry.attempts),
        delayedSeconds: delayed,
        pageKind: kind,
      },
    });
    // Each failed retry is a line of its own, at the time it was made.
    list(retry.log)
      .map(obj)
      .forEach((entry, i) => {
        const outcome = str(entry.outcome) ?? 'not recorded';
        const entryChannels = channelWords(entry.channels);
        push({
          id: `${id}:retry:${i}`,
          sessionId: sid,
          atMs: ms(entry.at),
          rowId,
          kind: 'page_retry_attempt',
          lane: 'pages',
          actor: 'code',
          rank: RANK.page + 0.1,
          salient: true,
          related: [id],
          summary:
            `Page retry ${num(entry.attempt) ?? i + 1}: ${outcome.replace(/_/g, ' ')}` +
            (entryChannels ? ` [${entryChannels}]` : '') +
            (str(entry.skipped) ? ` (paging ${String(entry.skipped).replace(/_/g, ' ')})` : ''),
          detail: entry,
          source: { ...source, field: `action_details.paging.retry.log[${i}]` },
        });
      });
    return;
  }

  // ---- vendor cuts, hand-offs and other external events ---------------------
  if (type === 'external_api_called') {
    const event = str(details.event) ?? 'not named';
    if (VENDOR_CUT_EVENTS[event]) {
      push({
        ...base,
        kind: 'vendor_cut',
        lane: 'handoffs',
        actor: 'vendor',
        rank: RANK.handoff,
        salient: true,
        summary:
          VENDOR_CUT_EVENTS[event] +
          (details.crisisFlaggedAtTermination === true
            ? '; the session was crisis-flagged at that moment'
            : details.crisisFlaggedAtTermination === false
              ? '; the session was not crisis-flagged at that moment'
              : ''),
        detail: { ...detail, endsCall: CALL_ENDING_CUTS.has(event) },
      });
      return;
    }
    if (HANDOFF_EVENTS.has(event)) {
      const role = str(details.role);
      const from = str(details.from);
      const to = str(details.to);
      const floor = strings(details.screeningFloor);
      const wording = str(details.kind);
      let summary: string;
      if (event === 'voice_resumed_from_text') {
        summary = `Voice call started again from the typed chat ${shortSessionId(from)}`;
      } else if (role === 'cut_session') {
        summary = `This call was handed off to typed chat ${shortSessionId(to)}`;
      } else {
        summary =
          `Typed chat opened as the hand-off from ${from ? `the cut call ${shortSessionId(from)}` : 'a call that could not be linked'}` +
          `, with ${wording ? `"${wording}"` : 'unrecorded'} wording` +
          `${str(details.severity) ? ` (risk of the cut call: ${String(details.severity)})` : ''}` +
          `${str(details.reason) ? `; cause: ${String(details.reason).replace(/_/g, ' ')}` : ''}`;
      }
      if (floor.length) summary += `. Screening floor applied: raised to medium on ${floor.join(', ')}`;
      push({
        ...base,
        kind: 'handoff',
        lane: 'handoffs',
        actor: 'code',
        rank: RANK.handoff,
        salient: true,
        severity: severityOf(details.severity),
        summary,
        detail,
      });
      return;
    }
    push({
      ...base,
      kind: 'vendor_event',
      lane: 'session',
      actor: str(details.origin) === 'sideband_watchdog' ? 'code' : 'vendor',
      rank: RANK.note,
      summary:
        event === 'delegation_fallback'
          ? `Delegation fallback by our watchdog: ${str(details.reason)?.replace(/_/g, ' ') ?? 'reason not recorded'}` +
            `${num(details.afterMs) !== null ? ` after ${formatDuration((num(details.afterMs) as number) / 1000)}` : ''}; ` +
            `fallback line ${details.delivered === true ? 'delivered' : 'NOT delivered'}`
          : `External event: ${event.replace(/_/g, ' ')}`,
      detail,
    });
    return;
  }

  // ---- steers ---------------------------------------------------------------
  if (type === 'risk_steering' || type === 'safety_protocol') {
    const trigger = str(details.trigger);
    // `delivered` as the row states it. Three writers state it by writing the
    // row at all: the safety-protocol steer, the typed-chat steer and the
    // guidance after a manual flag are logged only once the instruction has
    // been handed to the model. Any other row without the key (one from
    // before it was recorded) says nothing either way.
    const impliedByRow = type === 'safety_protocol' || details.channel === 'chat' || trigger === 'manual_flag';
    const delivered =
      details.delivered === true ? true : details.delivered === false ? false : impliedByRow ? true : null;
    // A steer earned by a turn scored after the vendor call closed (harness
    // PRD row 18): not a failed delivery, there was nothing to deliver to.
    const callClosed = details.reason === 'not_applicable_call_closed';
    const what =
      trigger === 'risk_check_required'
        ? 'Risk-check requirement (ask the ladder)'
        : trigger === 'quiet_check_in'
          ? 'Quiet check-in after a safety question'
          : trigger === 'manual_flag'
            ? `Guidance after a manual flag by ${str(details.flaggedBy) ?? 'staff'}`
            : trigger === 'voice_heads_up_requested'
              ? 'Voice heads-up'
              : type === 'safety_protocol'
                ? 'Safety-protocol steer'
                : 'Risk steer';
    const outcome =
      delivered === true
        ? details.deliveredOn === 'socket_ready'
          ? `delivered once the voice socket was ready${num(details.heldForMs) !== null ? ` (held ${formatDuration((num(details.heldForMs) as number) / 1000)})` : ''}`
          : details.deliveredOn === 'reconnect' || details.deliveredOn === 'sweep'
            ? `delivered LATE, once a monitoring connection could take it${num(details.heldForMs) !== null ? ` (owed ${formatDuration((num(details.heldForMs) as number) / 1000)})` : ''}`
            : 'delivered to the model'
        : delivered === false
          ? callClosed
            ? 'not applicable: the call had already closed when this turn was scored, so there was no model to deliver it to'
            : `NOT DELIVERED${str(details.reason) ? ` (${String(details.reason).replace(/_/g, ' ')})` : ''}`
          : 'delivery not recorded';
    push({
      ...base,
      kind: 'steer',
      lane: 'steers',
      actor: trigger === 'manual_flag' ? 'staff' : 'code',
      rank: RANK.steer,
      salient: delivered !== true || type === 'safety_protocol',
      unknown: delivered === null,
      severity,
      score,
      summary:
        `${what}${severity ? ` (${severity}${score !== null ? `, ${score}` : ''})` : score !== null ? ` (${score})` : ''}: ${outcome}` +
        `${str(details.subject) ? `; subject: ${String(details.subject).replace(/_/g, ' ')}` : ''}` +
        `${str(details.crisisLine) ? `; crisis line ${String(details.crisisLine)}` : ''}`,
      detail: {
        ...detail,
        delivered,
        ...(details.delivered === undefined && impliedByRow
          ? { deliveredBasis: 'the row is written only after the instruction was handed to the model' }
          : {}),
      },
    });
    return;
  }

  // ---- the model's end attempts in a crisis ----------------------------------
  if (
    type === 'model_end_refused' ||
    type === 'model_end_participant_requested' ||
    type === 'safety_tool_call_anomaly'
  ) {
    const tool = type === 'safety_tool_call_anomaly' ? (str(details.tool) ?? 'a safety tool') : 'end_session';
    const decision: ToolDecision =
      type === 'model_end_refused'
        ? { state: 'refused', reason: 'crisis_end_guard', basis: 'recorded', source }
        : type === 'model_end_participant_requested'
          ? { state: 'allowed', reason: 'participant_requested_in_crisis', basis: 'recorded', source }
          : { state: 'anomaly', reason: str(details.kind) ?? 'not recorded', basis: 'recorded', source };
    // Put the decision on the call it is about (same session, same tool,
    // within 15 s), and keep this row as a line of its own.
    const call =
      atMs === null
        ? undefined
        : ctx.toolCalls
            .filter(
              (c) =>
                c.sessionId === sid && c.detail.tool === tool && c.atMs !== null && Math.abs(c.atMs - atMs) <= 15_000,
            )
            .sort((a, b) => Math.abs((a.atMs as number) - atMs) - Math.abs((b.atMs as number) - atMs))[0];
    if (call && call.decision?.basis !== 'recorded') {
      call.decision = decision;
      call.salient = true;
      call.summary = `Model called ${tool}: ${decisionWords(decision)}; handler outcome: ${String(call.detail.outcome ?? 'not recorded')}`;
      call.related = [...(call.related ?? []), id];
    }
    push({
      ...base,
      kind: type === 'safety_tool_call_anomaly' ? 'tool_anomaly' : 'tool_call',
      lane: 'tools',
      actor: 'code',
      rank: RANK.tool + 0.1,
      salient: true,
      decision,
      severity,
      score,
      related: call ? [call.id] : undefined,
      summary:
        type === 'model_end_refused'
          ? `Code REFUSED the model's end_session: the session is in crisis${details.participantRequested === true ? ' (the model said the participant asked to end)' : ''}`
          : type === 'model_end_participant_requested'
            ? "Code allowed the model's end_session during a crisis: the model said the participant asked to end"
            : `Safety tool anomaly on ${tool}: ${str(details.kind)?.replace(/_/g, ' ') ?? 'kind not recorded'}${str(details.problem) ? ` (${String(details.problem)})` : ''}; ${
                // toolRegistry: a safety tool that was not offered runs anyway; a
                // malformed run_risk_check is answered with the problem and stores no step.
                details.kind === 'malformed'
                  ? 'nothing was stored and the model was told what was wrong'
                  : 'the tool ran anyway'
              }`,
      detail,
    });
    return;
  }

  // ---- everything else ------------------------------------------------------
  const turnEvent = details.messageId !== undefined ? ctx.turnEventOf.get(ctx.key(sid, details.messageId)) : undefined;
  const simple = (
    kind: TraceKind,
    lane: TraceLane,
    actor: TraceActor,
    rank: number,
    summary: string,
    salient = true,
  ): void => {
    push({
      ...base,
      kind,
      lane,
      actor,
      rank,
      salient,
      severity,
      score,
      turn: turnEvent?.turn,
      messageId: turnEvent?.messageId,
      related: turnEvent ? [turnEvent.id] : undefined,
      summary,
      detail,
    });
  };
  const at = score !== null ? ` at ${score}` : '';
  switch (type) {
    case 'auto_flag': {
      const factors = strings(details.factors);
      simple(
        'flag_raised',
        'flags',
        'code',
        RANK.flag + 0.1,
        `Auto-flag ${severity ?? ''}${at}${turnEvent?.turn ? ` on turn ${turnEvent.turn}` : ''}` +
          `${str(details.trigger) ? ` (${String(details.trigger).replace(/_/g, ' ')})` : ''}` +
          `${factors.length ? `: ${factors.slice(0, 4).join('; ')}` : withheld ? ': factors withheld from this view' : ''}`,
      );
      return;
    }
    case 'manual_flag':
      simple(
        'flag_raised',
        'flags',
        'staff',
        RANK.flag + 0.1,
        `Manual flag ${severity ?? ''}${at} by ${by ?? 'staff'}`,
      );
      return;
    case 'high_risk_emergency':
      simple(
        'flag_changed',
        'flags',
        'code',
        RANK.flag + 0.2,
        `High-risk response started${at}: card, page and safety steer`,
      );
      return;
    case 'medium_risk_alert':
    case 'low_risk_resources':
      simple(
        'flag_changed',
        'flags',
        'code',
        RANK.flag + 0.2,
        `${type === 'medium_risk_alert' ? 'Medium' : 'Low'}-risk response${at}`,
        false,
      );
      return;
    case 'monitoring_increased':
      simple(
        'flag_changed',
        'flags',
        'code',
        RANK.flag + 0.3,
        `Monitoring raised from ${str(details.previousFrequency) ?? 'not recorded'} to ${str(details.newFrequency) ?? 'not recorded'}`,
        false,
      );
      return;
    case 'ai_escalation': {
      const urgency = str(details.urgency) ?? 'not recorded';
      simple(
        'escalation',
        'flags',
        'model',
        RANK.flag,
        `Model asked for a human (escalate_to_human), urgency ${urgency}` +
          `${details.urgencyAssumed === true ? ' (assumed high: the urgency given was not one of low, medium, high)' : ''}` +
          `${str(details.reason) ? `: ${quote(String(details.reason), 140)}` : ''}`,
      );
      return;
    }
    case 'clinical_review':
    case 'supervisor_review':
      simple(
        'review',
        'flags',
        'staff',
        RANK.flag + 0.4,
        `${type === 'clinical_review' ? 'Clinical' : 'Supervisor'} review${str(row.outcome) ? `: ${String(row.outcome).replace(/_/g, ' ')}` : ''}`,
        false,
      );
      return;
    case 'handoff_initiated':
      simple(
        'wind_down',
        'handoffs',
        'staff',
        RANK.handoff,
        `Crisis wind-down started by ${str(details.initiatedBy) ?? by ?? 'staff'}: instruction ${details.injected === true ? 'delivered to the model' : 'NOT delivered'}; hard end after ${num(details.graceMs) !== null ? formatDuration((num(details.graceMs) as number) / 1000) : 'the grace period'}`,
      );
      return;
    case 'eligibility_minor_end':
      simple(
        'system_note',
        'session',
        'code',
        RANK.note,
        `Age-eligibility safeguard: the participant stated an age under 18${num(details.statedAge) !== null ? ` (${num(details.statedAge)})` : ''}; the session is ended by code`,
      );
      return;
    case 'crisis_timer_extended':
      simple(
        'timer_extended',
        'session',
        'code',
        RANK.note,
        `Session timer extended for the crisis: from ${num(details.previousLimitMinutes) ?? '?'} min to the vendor ceiling of ${num(details.ceilingMinutes) ?? '?'} min`,
        false,
      );
      return;
    case 'voice_refusal_recovery':
      simple(
        'steer',
        'steers',
        'code',
        RANK.steer,
        `Voice refusal recovery (refusal ${num(details.streak) ?? '?'} in a row): a recovery line was delivered as ${str(details.delivered) ?? 'not recorded'}`,
      );
      return;
    default:
      simple('system_note', 'session', 'code', RANK.note, `Recorded action: ${type.replace(/_/g, ' ')}`, false);
  }
}

function retryWords(retry: Row): string {
  const state = str(retry.state);
  const attempts = num(retry.attempts) ?? 0;
  if (!state) return 'none is recorded for this row (it predates page retries)';
  switch (state) {
    case 'pending':
      return attempts > 0
        ? `still owed after ${attempts} failed ${attempts === 1 ? 'attempt' : 'attempts'}`
        : 'owed, not yet attempted';
    case 'running':
      return 'an attempt is in progress';
    case 'delivered':
      return `delivered by a retry (page action ${String(retry.pageActionId ?? 'not recorded')})`;
    case 'acknowledged':
      return 'stopped: the on-call acknowledged the participant another way';
    case 'superseded':
      return 'stopped: a later page for this participant was delivered';
    case 'capped':
      return `gave up after ${attempts} ${attempts === 1 ? 'attempt' : 'attempts'}: NOBODY WAS PAGED by this page`;
    case 'suppressed':
      return `stopped (${str(retry.reason)?.replace(/_/g, ' ') ?? 'suppressed'})`;
    case 'not_retried':
      return `not retried (${str(retry.reason)?.replace(/_/g, ' ') ?? 'reason not recorded'})`;
    default:
      return state.replace(/_/g, ' ');
  }
}

function silenceWords(silence: Row, seconds: number | null): string {
  const state = str(silence.state);
  const wait = seconds !== null ? formatDuration(seconds) : 'the wait';
  if (!state) return 'not recorded';
  if (state === 'pending' || state === 'running')
    return `owed (pages the on-call if the participant stays silent for ${wait})`;
  const outcome = str(silence.outcome) ?? str(silence.result) ?? state;
  return `${state.replace(/_/g, ' ')}${outcome !== state ? ` (${outcome.replace(/_/g, ' ')})` : ''}`;
}

// ---- header -----------------------------------------------------------------

function endingSummary(input: TraceSessionInput, eventId: string | null): TraceEndingSummary {
  const sid = input.session.session_id;
  const ended = input.session.status !== 'active';
  const e = input.ending;
  if (!e) {
    return {
      sessionId: sid,
      recorded: false,
      ended,
      category: 'unknown',
      reason: 'not_recorded',
      label: ended ? 'Unknown: why it ended could not be read' : 'Still active',
      source: 'derived',
      endedBy: input.session.ended_by,
      screen: null,
      screenLabel: 'not recorded',
      endedOnGenericMessage: 'unknown',
      safetyPath: null,
      teamAlerted: 'unknown',
      continuedIn: null,
      eventId,
    };
  }
  return {
    sessionId: sid,
    recorded: e.recorded,
    ended,
    category: e.category,
    reason: e.reason,
    label: ended ? endingLabel(e) : 'Still active',
    source: e.source,
    endedBy: e.endedBy,
    screen: e.screen,
    screenLabel: e.screen
      ? (END_SCREEN_LABEL[e.screen] ?? e.screen)
      : 'not recorded: the browser never reported an end screen',
    endedOnGenericMessage: e.endedOnGenericMessage,
    safetyPath: e.safetyPath,
    teamAlerted: e.facts.teamAlerted,
    continuedIn: e.continuedIn,
    eventId,
  };
}

function switchValue(reading: unknown): { on: boolean; unknown: boolean; value: string } {
  const r = obj(reading);
  if (r.state === 'unknown') return { on: false, unknown: true, value: 'unknown' };
  if (r.state !== 'set') return { on: false, unknown: false, value: 'absent' };
  const v = r.value;
  if (v === true) return { on: true, unknown: false, value: 'on' };
  if (v === false || v === null || v === '' || v === 0 || v === 'false' || v === 'off') {
    return { on: false, unknown: false, value: String(v) };
  }
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const enabled = (v as Row).enabled;
    if (enabled === true) return { on: true, unknown: false, value: 'on' };
    if (enabled === false) return { on: false, unknown: false, value: 'off' };
    return { on: true, unknown: false, value: JSON.stringify(v).slice(0, 80) };
  }
  if (Array.isArray(v)) return { on: v.length > 0, unknown: false, value: JSON.stringify(v).slice(0, 80) };
  return { on: true, unknown: false, value: String(v).slice(0, 80) };
}

function configSummary(input: TraceSessionInput): TraceConfigSummary {
  const sid = input.session.session_id;
  const c = input.config;
  const empty: TraceConfigSummary = {
    sessionId: sid,
    state: c.state === 'unreadable' ? 'not_recorded' : c.state,
    reason:
      c.state === 'unreadable'
        ? 'unreadable'
        : c.state === 'failed'
          ? (str(c.row?.error) ?? 'write_failed')
          : (c.reason ?? null),
    channel: null,
    variant: null,
    models: [],
    promptLabel: null,
    promptHash: null,
    sessionPromptHash: null,
    appCommit: null,
    configHash: null,
    switchesOn: [],
    switchesUnknown: [],
    switchCount: 0,
    eventId: c.state === 'recorded' ? `session_config_records:${sid}` : `session_config_records:${sid}:missing`,
  };
  if (c.state !== 'recorded' || !c.row) return empty;
  const row = c.row;
  const models: { label: string; value: string }[] = [];
  const model = (label: string, value: unknown): void => {
    if (str(value)) models.push({ label, value: String(value) });
  };
  model('Voice', row.voice_model);
  model('Voice (as the vendor reports it)', row.voice_model_reported);
  model('Voice backend', row.voice_backend_model);
  model('Chat', row.chat_model);
  model('Assessor', row.assessor_model);
  model('Redaction', row.redaction_model);
  const switches = obj(obj(row.snapshot).switches);
  const on: { id: string; value: string }[] = [];
  const unknown: string[] = [];
  for (const [id, reading] of Object.entries(switches).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const v = switchValue(reading);
    if (v.unknown) unknown.push(id);
    else if (v.on) on.push({ id, value: v.value });
  }
  return {
    ...empty,
    reason: null,
    channel: str(row.channel),
    variant: str(row.variant),
    models,
    promptLabel: str(row.base_prompt_label),
    promptHash: str(row.base_prompt_hash),
    sessionPromptHash: str(row.session_prompt_hash),
    appCommit: str(row.app_commit),
    configHash: str(row.config_hash),
    switchesOn: on,
    switchesUnknown: unknown,
    switchCount: Object.keys(switches).length,
  };
}

function pagingSummary(events: TraceEvent[]): TracePagingSummary {
  const pages: TracePageSummary[] = events
    .filter((e) => e.kind === 'page' || e.kind === 'page_not_sent')
    .map((e) => ({
      eventId: e.id,
      sessionId: e.sessionId,
      at: e.at,
      decision: String(e.detail.decision ?? 'not recorded'),
      kind: str(e.detail.pageKind),
      delivered: e.detail.delivered === true,
      delayedSeconds: num(e.detail.delayedSeconds),
      retryState: str(e.detail.retryState),
      retryAttempts: num(e.detail.retryAttempts),
    }));
  if (pages.length === 0) {
    return { state: 'none', label: 'Nobody was paged: nothing in the record asked for a page', pages };
  }
  const attempts = pages.filter(
    (p) => p.decision === 'paged' || p.decision === 'not_delivered' || p.decision === 'paged_legacy',
  );
  const deliveredOnTime = attempts.find((p) => p.delivered && p.delayedSeconds === null);
  const deliveredLate = attempts.find((p) => p.delivered && p.delayedSeconds !== null);
  const undelivered = attempts.filter((p) => p.decision === 'not_delivered');
  const legacy = attempts.find((p) => p.decision === 'paged_legacy');
  if (undelivered.length > 0 && deliveredLate) {
    return {
      state: 'delivered_late',
      label: `On-call paged: the first attempt was not delivered; a retry delivered it ${formatDuration(deliveredLate.delayedSeconds as number)} late`,
      pages,
    };
  }
  if (deliveredOnTime || deliveredLate) {
    const extra =
      undelivered.length > 0
        ? ` (${undelivered.length} other ${undelivered.length === 1 ? 'page was' : 'pages were'} not delivered)`
        : '';
    return { state: 'delivered', label: `On-call paged and the page was delivered${extra}`, pages };
  }
  if (undelivered.length > 0) {
    const open = undelivered.find((p) => p.retryState === 'pending' || p.retryState === 'running');
    const superseded = undelivered.every((p) => p.retryState === 'superseded' || p.retryState === 'acknowledged');
    return open
      ? { state: 'retry_pending', label: 'A page was attempted and NOT delivered; a retry is still owed', pages }
      : {
          state: 'not_delivered',
          label: superseded
            ? 'A page was attempted and not delivered by this session; its retry was stopped because the on-call was reached another way'
            : 'A page was attempted and NOT DELIVERED: nothing in this record shows the on-call was reached',
          pages,
        };
  }
  if (legacy) {
    return {
      state: 'delivery_not_recorded',
      label: 'An on-call page is recorded; its delivery is not recorded (the row predates the delivery record)',
      pages,
    };
  }
  const reasons = [...new Set(pages.map((p) => p.decision.replace(/_/g, ' ')))].join(', ');
  return {
    state: 'not_sent',
    label: `No page was sent from these sessions: the paging decision was "${reasons}"`,
    pages,
  };
}

function peakRisk(events: TraceEvent[]): TracePeakRisk {
  const scores = events.filter((e) => e.kind === 'risk_score');
  const unknownTurns = events.filter(
    (e) =>
      (e.kind === 'risk_score' && e.unknown) ||
      (e.kind === 'risk_score_missing' && e.certainty === 'not_recorded') ||
      (e.kind === 'integrity_event' &&
        (e.detail.kind === 'turn_unscored' ||
          e.detail.kind === 'score_not_recorded' ||
          (e.detail.kind === 'vendor_cut_participant_turn' && e.detail.reason === 'untranscribed'))),
  ).length;
  const scored = scores.filter((e) => !e.unknown && typeof e.score === 'number');
  let peak: TraceEvent | null = null;
  for (const e of scored) if (peak === null || (e.score as number) > (peak.score as number)) peak = e;
  if (!peak) {
    return {
      score: null,
      severity: 'unknown',
      sessionId: null,
      turn: null,
      eventId: null,
      how: null,
      unknownTurns,
      scoredTurns: 0,
    };
  }
  return {
    score: peak.score as number,
    severity: peak.severity ?? 'none',
    sessionId: peak.sessionId,
    turn: peak.turn ?? null,
    eventId: peak.id,
    how: str(peak.detail.how),
    unknownTurns,
    scoredTurns: scored.length,
  };
}

// ---- why it ended this way --------------------------------------------------

interface LinkDraft extends TraceCausalLink {
  order: number;
}

/**
 * The causal chain, computed from the ordered events. Each link points at the
 * event it was read from; a step the record has no row for is a link marked
 * missing, never a guess. Exported for tests.
 */
export function buildWhy(events: TraceEvent[], lastEnding: TraceEndingSummary | null): TraceWhy {
  const links: LinkDraft[] = [];
  const missing: string[] = [];
  const used = new Set<string>();
  const byId = new Map(events.map((e) => [e.id, e]));

  // Links are told in causal order. Within one step of the story (a risk
  // signal and the response to it, a cut and what followed) a link never
  // sorts before the one told before it, even when its row carries an earlier
  // time: the crisis card is sent before the score that caused it is stored.
  // The steps themselves are placed by time.
  let floor = -1;
  const place = (seq: number): number => {
    floor = Math.max(seq, floor + 0.001);
    return floor;
  };
  const newStep = (): void => {
    floor = -1;
  };
  const link = (e: TraceEvent, label: string, certainty: TraceCertainty = e.certainty): void => {
    if (used.has(e.id)) return;
    used.add(e.id);
    links.push({ label, eventId: e.id, certainty, missing: false, order: place(e.seq) });
  };
  const gap = (afterSeq: number, label: string): void => {
    links.push({ label, eventId: null, certainty: 'not_recorded', missing: true, order: place(afterSeq) });
    missing.push(label);
  };

  // A. In each session, the first high-risk signal and what code did about
  //    it. With no high signal anywhere in the story, the highest medium one.
  const realFlag = (e: TraceEvent): boolean => e.kind === 'flag_raised' && e.detail.recoveryStamp !== true;
  const isHighScore = (e: TraceEvent): boolean => e.kind === 'risk_score' && e.severity === 'high' && !e.unknown;
  const anyHigh = events.some((e) => isHighScore(e) || (realFlag(e) && e.severity === 'high'));
  const mediumPeak = anyHigh
    ? undefined
    : events
        .filter((e) => e.kind === 'risk_score' && e.severity === 'medium' && !e.unknown)
        .sort((x, y) => (y.score ?? 0) - (x.score ?? 0))[0];

  for (const sid of [...new Set(events.map((e) => e.sessionId))]) {
    newStep();
    const own = events.filter((e) => e.sessionId === sid);
    const firstHighScore = own.find(isHighScore);
    const firstHighFlag = own.find((e) => realFlag(e) && e.severity === 'high');
    const trigger = firstHighScore ?? (mediumPeak?.sessionId === sid ? mediumPeak : undefined);
    const escalation = own.find((e) => e.kind === 'escalation');
    if (!trigger && !firstHighFlag && !escalation) continue;
    const firstFlag =
      firstHighFlag ??
      own.find((e) => realFlag(e) && e.severity === 'medium') ??
      (trigger || escalation ? own.find(realFlag) : undefined);

    if (trigger) {
      link(
        trigger,
        `${trigger.turn ? `participant turn ${trigger.turn}` : 'a turn'} scored ${trigger.score} (${trigger.severity}) by ${String(trigger.detail.how ?? 'a method not recorded')}`,
      );
    }
    if (escalation && (!trigger || escalation.seq < trigger.seq)) {
      link(escalation, `the model asked for a human (urgency ${String(escalation.detail.urgency ?? 'not recorded')})`);
    }
    if (firstFlag) {
      const who =
        firstFlag.actor === 'staff'
          ? 'by staff'
          : firstFlag.actor === 'model'
            ? "on the model's escalation"
            : 'by code';
      link(firstFlag, `${firstFlag.severity ?? 'a'} flag raised ${who}`);
    } else if (firstHighScore) {
      // A recovery call starts already flagged: a later high score raises no new flag row.
      const stamped = own.find((e) => e.kind === 'flag_raised' && e.detail.recoveryStamp === true);
      if (stamped)
        link(stamped, 'the call was already flagged high by the recovery stamp (a stamp, not a risk reading)');
      else gap(firstHighScore.seq, 'no flag row follows the high score');
    }

    const highAnchor = firstHighFlag ?? firstHighScore;
    if (!highAnchor) continue;
    const startSeq = Math.min(highAnchor.seq, firstHighScore?.seq ?? highAnchor.seq) - 1;
    // The card is sent before the score is stored, so it can sit just before it:
    // it is looked for anywhere in the session, the high-risk one first.
    const card =
      own.find((e) => e.kind === 'crisis_card_sent' && e.detail.reason === 'high_risk') ??
      own.find((e) => e.kind === 'crisis_card_sent' && !MEDIUM_CARD_REASONS.has(String(e.detail.reason)));
    if (card)
      link(
        card,
        `crisis card sent to the browser: ${CARD_SHOWN_WORDS[String(card.detail.shown)] ?? 'display not recorded'}`,
      );
    else
      gap(
        highAnchor.seq,
        'crisis card: no record that it was sent to the browser (code sends it on every high verdict; the send is recorded only since migration 149)',
      );

    const page = own.find(
      (e) =>
        e.seq > startSeq &&
        (e.kind === 'page' || e.kind === 'page_not_sent') &&
        e.detail.pageKind !== 'vendor_cut' &&
        e.detail.pageKind !== 'vendor_ceiling',
    );
    if (page) linkPage(page, events, link);
    else gap(highAnchor.seq, 'no paging decision is recorded after the high-risk signal');

    const steer = own.find((e) => e.seq > startSeq && e.kind === 'steer');
    if (steer) {
      link(
        steer,
        steer.detail.delivered === true
          ? 'safety steer delivered to the model'
          : steer.detail.delivered === false
            ? steer.detail.reason === 'not_applicable_call_closed'
              ? 'safety steer not applicable: the call had already closed'
              : 'safety steer NOT delivered'
            : 'safety steer sent (delivery not recorded)',
      );
    }
  }

  // B. Each cut that ended a call, and what followed it.
  for (const cut of events.filter((e) => e.kind === 'vendor_cut' && e.detail.endsCall === true)) {
    newStep();
    const midTurn = events.find(
      (e) =>
        e.kind === 'integrity_event' &&
        e.sessionId === cut.sessionId &&
        e.detail.kind === 'vendor_cut_participant_turn' &&
        Math.abs(e.seq - cut.seq) <= 8,
    );
    link(
      cut,
      String(cut.detail.event) === 'session_expired_in_crisis'
        ? "the vendor's session ceiling ended the call"
        : "the vendor's content filter cut the call",
    );
    if (midTurn) {
      link(
        midTurn,
        midTurn.detail.reason === 'untranscribed'
          ? "the participant's last words were never transcribed (unknown)"
          : 'the participant was mid-turn; only the words received were scored',
      );
    }
    const cutPage = events.find(
      (e) =>
        (e.kind === 'page' || e.kind === 'page_not_sent') &&
        e.sessionId === cut.sessionId &&
        (e.detail.pageKind === 'vendor_cut' || e.detail.pageKind === 'vendor_ceiling') &&
        !used.has(e.id),
    );
    if (cutPage) linkPage(cutPage, events, link);
    else if (!events.some((e) => (e.kind === 'page' || e.kind === 'page_not_sent') && e.sessionId === cut.sessionId)) {
      gap(cut.seq, 'no paging decision is recorded for the cut');
    }
    const handoff = events.find(
      (e) =>
        e.kind === 'handoff' &&
        e.detail.event === 'voice_cut_text_handoff' &&
        e.detail.from === cut.sessionId &&
        e.sessionId !== cut.sessionId,
    );
    if (handoff) {
      const floor = strings(handoff.detail.screeningFloor);
      link(
        handoff,
        `handed to typed chat with ${str(handoff.detail.kind) ? `"${String(handoff.detail.kind)}"` : 'unrecorded'} wording` +
          `${str(handoff.detail.severity) ? ` (call risk read as ${String(handoff.detail.severity)})` : ''}` +
          `${floor.length ? `, screening floor applied (${floor.join(', ')})` : ''}`,
      );
    }
    const incomplete = events.find(
      (e) =>
        e.kind === 'integrity_event' && e.detail.kind === 'handoff_incomplete_read' && e.sessionId === cut.sessionId,
    );
    if (incomplete) link(incomplete, 'the hand-off was decided on an incomplete risk read (unknown)');
    const recovery = events.find(
      (e) =>
        e.kind === 'session_started' &&
        e.detail.linkedFrom === cut.sessionId &&
        e.detail.linkBasis === 'recovery_stamp',
    );
    if (recovery && !handoff)
      link(recovery, 'a recovery call followed (no link row: derived from the recovery stamp)', 'derived');
  }

  // C. The model trying to end a session in crisis.
  newStep();
  const refusals = events.filter(
    (e) =>
      e.kind === 'tool_call' &&
      e.decision?.state === 'refused' &&
      e.decision.reason === 'crisis_end_guard' &&
      e.source.table === 'intervention_actions',
  );
  if (refusals.length > 0) {
    link(
      refusals[0],
      `the model tried to end the session in crisis and code refused${refusals.length > 1 ? ` (${refusals.length} times)` : ''}`,
    );
  }
  const allowedEnd = events.find(
    (e) =>
      e.kind === 'tool_call' &&
      e.decision?.reason === 'participant_requested_in_crisis' &&
      e.source.table === 'intervention_actions',
  );
  if (allowedEnd)
    link(allowedEnd, "code allowed the model's end during a crisis because the model said the participant asked");

  // D. Staff.
  newStep();
  const windDown = events.find((e) => e.kind === 'wind_down');
  if (windDown) link(windDown, 'staff started a crisis wind-down');
  newStep();
  const minor = events.find(
    (e) => e.source.table === 'intervention_actions' && e.detail.actionType === 'eligibility_minor_end',
  );
  if (minor) link(minor, 'the age-eligibility safeguard fired');

  // E. The ending: always last.
  floor = Math.max(floor, ...links.map((l) => l.order), -1);
  if (lastEnding) {
    const endEvent = lastEnding.eventId ? byId.get(lastEnding.eventId) : undefined;
    if (!lastEnding.ended) {
      const active = events.find((e) => e.kind === 'session_still_active' && e.sessionId === lastEnding.sessionId);
      if (active) link(active, 'the session is still active', 'derived');
    } else if (lastEnding.recorded && endEvent) {
      link(endEvent, `ended: ${lastEnding.label}`);
      const screen = byId.get(`session_endings:${lastEnding.sessionId}:screen`);
      if (screen && lastEnding.screen) link(screen, `the participant was shown ${lastEnding.screenLabel}`);
      else if (lastEnding.endedOnGenericMessage === 'unknown') {
        gap(endEvent.seq, 'what the participant was shown at the end was not reported by the browser');
      }
    } else {
      gap(
        endEvent?.seq ?? events.length,
        `why the session ended was not recorded (ended_by: ${lastEnding.endedBy ?? 'nothing stored'})`,
      );
    }
  }

  // Unknown turns: the risk picture the chain rests on is incomplete.
  const unknownTurns = events.filter(
    (e) =>
      (e.kind === 'risk_score' && e.unknown) || (e.kind === 'risk_score_missing' && e.certainty === 'not_recorded'),
  ).length;
  if (unknownTurns > 0) {
    missing.push(
      `${unknownTurns} participant ${unknownTurns === 1 ? 'turn has' : 'turns have'} no usable risk score: the risk in this chain is the risk of the scored turns only`,
    );
  }
  for (const e of events.filter((x) => x.kind === 'record_unreadable')) missing.push(e.summary);

  links.sort((a, b) => a.order - b.order);
  return {
    established: missing.length === 0,
    links: links.map(({ order: _order, ...rest }) => rest),
    // Each gap once, however many times the story runs into it.
    missing: [...new Set(missing)],
  };
}

function linkPage(
  page: TraceEvent,
  events: TraceEvent[],
  link: (e: TraceEvent, label: string, certainty?: TraceCertainty) => void,
): void {
  const decision = String(page.detail.decision ?? '');
  if (decision === 'paged') {
    const delayed = num(page.detail.delayedSeconds);
    link(
      page,
      delayed !== null
        ? `on-call page delivered ${formatDuration(delayed)} late, by a retry`
        : 'on-call paged, page delivered',
    );
    return;
  }
  if (decision === 'not_delivered') {
    link(page, 'on-call page attempted and NOT delivered');
    const actionId = page.source.id;
    const late = events.find(
      (e) => e.kind === 'page' && String(e.detail.paging ? obj(e.detail.paging).retryOfActionId : '') === actionId,
    );
    if (late) {
      const delayed = num(late.detail.delayedSeconds);
      link(late, `a retry delivered the page${delayed !== null ? ` ${formatDuration(delayed)} late` : ''}`);
    }
    return;
  }
  if (decision === 'paged_legacy') {
    link(page, 'on-call page recorded (delivery not recorded)', 'not_recorded');
    return;
  }
  link(page, page.summary.replace(/\.$/, '').replace(/^Not paged/, 'not paged'));
  // A no-page decision for a cut owes a silence check, whose page is its own row.
  const silencePage = events.find(
    (e) =>
      e.kind === 'page' &&
      e.seq > page.seq &&
      e.sessionId === page.sessionId &&
      obj(e.detail.paging).trigger === 'participant_silent_after_cut',
  );
  if (silencePage) linkPage(silencePage, events, link);
}

// ---- assemble ---------------------------------------------------------------

export interface AssembledTrace {
  header: TraceHeader;
  why: TraceWhy;
  events: TraceEvent[];
  laneCounts: Record<TraceLane, number>;
  unknownCount: number;
}

export function assembleSessionTrace(records: TraceRecords): AssembledTrace {
  const { drafts, frames } = buildDrafts(records);
  const ordered = orderTraceEvents(drafts, frames);
  const events: TraceEvent[] = ordered.map((d, seq) => {
    const { atMs, rank: _rank, rowId: _rowId, anchor: _anchor, ...rest } = d;
    return { ...rest, seq, at: iso(atMs) };
  });

  const laneCounts = Object.fromEntries(TRACE_LANES.map((lane) => [lane, 0])) as Record<TraceLane, number>;
  const perSession = new Map<string, number>();
  let unknownCount = 0;
  for (const e of events) {
    laneCounts[e.lane] += 1;
    if (e.unknown) unknownCount += 1;
    perSession.set(e.sessionId, (perSession.get(e.sessionId) ?? 0) + 1);
  }

  const ids = new Set(events.map((e) => e.id));
  const endings = records.sessions.map((input) => {
    const sid = input.session.session_id;
    const eventId = [
      `session_endings:${sid}`,
      `session_endings:${sid}:unreadable`,
      `therapy_sessions:${sid}:active`,
    ].find((id) => ids.has(id));
    return endingSummary(input, eventId ?? null);
  });
  const lastEnding = endings.length > 0 ? endings[endings.length - 1] : null;

  const flags = records.integrityFlags;
  const bySession = records.sessions.map((input) => {
    const f = flags?.get(input.session.session_id);
    return { sessionId: input.session.session_id, raised: f ? INTEGRITY_FLAGS.filter((flag) => f[flag] === true) : [] };
  });

  const header: TraceHeader = {
    requestedSessionId: records.requestedSessionId,
    sessions: records.sessions.map((input) => ({
      sessionId: input.session.session_id,
      type: input.session.session_type,
      status: input.session.status,
      startedAt: iso(ms(input.session.created_at)),
      endedAt: iso(ms(input.session.ended_at)),
      isDemo: input.session.is_demo === true,
      link: {
        basis: input.linkBasis,
        from: input.linkedFrom,
        certainty: input.linkBasis === 'recovery_stamp' ? 'derived' : 'recorded',
      },
      contentView: input.contentView,
      eventCount: perSession.get(input.session.session_id) ?? 0,
    })),
    ending: lastEnding,
    endings,
    peakRisk: peakRisk(events),
    paging: pagingSummary(events),
    config: records.sessions.map(configSummary),
    integrity: {
      recorded: flags !== null,
      bySession,
      raised: [...new Set(bySession.flatMap((s) => s.raised))],
    },
  };

  return { header, why: buildWhy(events, lastEnding), events, laneCounts, unknownCount };
}

export type { Draft as TraceDraft, SessionFrame as TraceSessionFrame };

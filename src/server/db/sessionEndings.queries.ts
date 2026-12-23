// Data-access for how sessions ended (harness PRD P3; migration 144).
//
// One row per ended session in `session_endings`: the category a participant
// can be shown, the specific reason, who named it, and the screen the browser
// reported showing. services/sessionEnding.service.ts decides what to write;
// this file only reads and writes.
//
// THE TABLE MAY NOT EXIST. Prod lags migrations, and recording an ending must
// never be the thing that breaks ending a session. Callers get
// `isMissingEndingsTable(err)` to tell "migration 144 is not applied" from a
// real failure; the service turns the first into "not recorded".
//
// Imported directly by the service rather than through db/index.js (the same
// reason as paging.queries.ts): the many tests that mock db/index.js with a
// partial factory keep working, and these queries fall through to the pool.
import { pool } from '../config/db.js';
import type { EndCategory, EndReason, EndScreen } from '../../shared/sessionEnding.js';

export interface SessionEndingRow {
  session_id: string;
  category: EndCategory;
  reason: EndReason | string;
  source: 'server' | 'client';
  safety_path: boolean | null;
  detail: Record<string, unknown>;
  recorded_at: Date;
  screen: EndScreen | string | null;
  screen_reported_at: Date | null;
}

/** Postgres "undefined_table": migration 144 has not been applied here. */
export function isMissingEndingsTable(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === '42P01';
}

export interface UpsertSessionEndingInput {
  sessionId: string;
  category: EndCategory;
  reason: EndReason;
  source: 'server' | 'client';
  safetyPath: boolean | null;
  detail: Record<string, unknown>;
  /**
   * A retry composed from evidence that COULD be read, when the first attempt
   * could not read it: who reported the ending. If that first attempt landed
   * after all, this row takes its place (see upsertSessionEnding).
   */
  replacesUnreadableFrom?: 'server' | 'client';
}

/** The detail keys of a row a background retry created. */
export const RECORDED_LATE_KEYS = [
  'recorded_late',
  'recorded_late_by_ms',
  'recorded_late_first_attempt',
  'recorded_late_attempts',
] as const;

export type StoredSessionEnding = SessionEndingRow & { inserted: boolean };

/**
 * Record how a session ended. The first record stands, with one exception: a
 * cause the SERVER saw itself replaces one the browser only named. Detail is
 * merged either way (the keys already stored win), so a later, lower-priority
 * report still leaves its trace, for example the cause the browser gave for a
 * session the server had already ended.
 *
 * `inserted` says whether THIS call created the row. The `recorded_late` keys
 * a background retry carries (sessionEnding.service) are kept only on a row
 * it created: a row that was already there was written by somebody else, or by
 * the first attempt landing after its caller stopped waiting, and is not a
 * late record. Decided inside the statement, so no write can land in between.
 *
 * `replacesUnreadableFrom`: the same report, composed again from readable
 * evidence, meets its own first attempt that had been composed blind (same
 * reporter, same reported cause, risk unreadable). Then reason, category,
 * safety path and detail move together to the new reading, instead of the
 * new detail landing beside the old reason. A first attempt that was on the
 * safety path because this process or the browser knew of a crisis stays on
 * it, with its category. No other row is ever replaced this way.
 */
export async function upsertSessionEnding(input: UpsertSessionEndingInput): Promise<StoredSessionEnding | null> {
  const retakes = `($8::text IS NOT NULL
         AND session_endings.source = $8::text
         AND (session_endings.detail -> $9::text) IS NOT DISTINCT FROM (EXCLUDED.detail -> $9::text)
         AND (session_endings.safety_path IS NULL OR session_endings.detail ? 'risk_state_unreadable_at_end'))`;
  const serverOverBrowser = `(session_endings.source = 'client' AND EXCLUDED.source = 'server')`;
  const result = await pool.query<StoredSessionEnding>(
    `INSERT INTO session_endings (session_id, category, reason, source, safety_path, detail)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)
     ON CONFLICT (session_id) DO UPDATE SET
       category = CASE WHEN ${retakes} AND session_endings.safety_path IS TRUE THEN session_endings.category
                       WHEN ${retakes} OR ${serverOverBrowser}
                       THEN EXCLUDED.category ELSE session_endings.category END,
       reason = CASE WHEN ${retakes} OR ${serverOverBrowser}
                     THEN EXCLUDED.reason ELSE session_endings.reason END,
       safety_path = COALESCE(session_endings.safety_path, EXCLUDED.safety_path),
       detail = CASE WHEN ${retakes}
                     THEN (session_endings.detail - $10::text[]
                             - CASE WHEN EXCLUDED.safety_path IS TRUE THEN $11::text[] ELSE '{}'::text[] END)
                          || (EXCLUDED.detail - $7::text[])
                     ELSE (EXCLUDED.detail - $7::text[]) || session_endings.detail END,
       source = CASE WHEN ${serverOverBrowser}
                     THEN 'server' ELSE session_endings.source END
     RETURNING *, (xmax = 0) AS inserted`,
    [
      input.sessionId,
      input.category,
      input.reason,
      input.source,
      input.safetyPath,
      JSON.stringify(input.detail),
      [...RECORDED_LATE_KEYS],
      input.replacesUnreadableFrom ?? null,
      input.replacesUnreadableFrom === 'client' ? 'client_cause' : 'server_reason',
      // What the blind attempt wrote as unknown; the new reading says it or leaves it out.
      ['ladder', 'safety_steers_never_injected'],
      ['safety_path_from', 'risk_state_unreadable_at_end'],
    ],
  );
  return result.rows[0] ?? null;
}

/** Add to the detail of an ending that is already on record; what it says stays.
 *  Nothing when the session has no ending row (or migration 144 is missing). */
export async function addToSessionEnding(sessionId: string, detail: Record<string, string>): Promise<void> {
  try {
    await pool.query('UPDATE session_endings SET detail = $2::jsonb || detail WHERE session_id = $1', [
      sessionId,
      JSON.stringify(detail),
    ]);
  } catch (err) {
    if (!isMissingEndingsTable(err)) throw err;
  }
}

export async function getSessionEndingRow(sessionId: string): Promise<SessionEndingRow | null> {
  const result = await pool.query<SessionEndingRow>('SELECT * FROM session_endings WHERE session_id = $1', [sessionId]);
  return result.rows[0] ?? null;
}

/**
 * Store what the browser says it showed. The first report stands (a retry or
 * a second tab must not rewrite it). False when the session has no ending row.
 */
export async function setSessionEndingScreen(sessionId: string, screen: EndScreen): Promise<boolean> {
  const result = await pool.query(
    `UPDATE session_endings
        SET screen = COALESCE(screen, $2),
            screen_reported_at = COALESCE(screen_reported_at, CURRENT_TIMESTAMP)
      WHERE session_id = $1`,
    [sessionId, screen],
  );
  return (result.rowCount ?? 0) > 0;
}

/** intervention_actions events the sideband writes when the voice vendor ends
 *  (or stops) a call (sidebandManager.handleModerationTermination). */
export const VENDOR_CONTENT_CUT_EVENTS = ['moderation_terminated_session', 'moderation_stop_handed_off'] as const;
export const VENDOR_CEILING_EVENT = 'session_expired_in_crisis';

export interface EndingEvidence {
  status: string;
  endedBy: string | null;
  sessionType: string | null;
  crisisFlagged: boolean;
  crisisSeverity: string | null;
  /**
   * The session's flag is only the automatic stamp a recovery VOICE session
   * gets the moment it starts (markSessionCrisisContinuation: always high,
   * whatever the session it continues was). That stamp says "this follows a
   * vendor cut", not "this participant is at high risk"; the paging policy
   * does not count it either (paging.queries getParticipantFlagEvents). The
   * real risk is then the incident's, which the service reads from the chain.
   * A typed hand-off chat's stamp is different: it carries the incident's
   * real severity ('text_handoff'), so it is believed as it stands.
   */
  flagIsRecoveryStampOnly: boolean;
  /** Participant and assistant messages stored for the session. */
  conversationMessages: number;
  /** Vendor-termination events recorded against the session. */
  vendorEvents: string[];
  /** When the session row was created. Null: not readable as a time. */
  createdAt: Date | null;
  /** The newest stored message of any kind; null when there is none. */
  lastMessageAt: Date | null;
}

function asDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d;
}

/** What the server already holds about a session that bears on how it ended.
 *  Null when the session row does not exist. */
export async function getEndingEvidence(sessionId: string): Promise<EndingEvidence | null> {
  const result = await pool.query<{
    status: string;
    ended_by: string | null;
    session_type: string | null;
    crisis_flagged: boolean | null;
    crisis_severity: string | null;
    recovery_stamp: boolean | null;
    own_flag: boolean | null;
    conversation_messages: string | number;
    vendor_events: string[] | null;
    created_at: Date | string | null;
    last_message_at: Date | string | null;
  }>(
    `SELECT ts.status, ts.ended_by, ts.session_type, ts.crisis_flagged, ts.crisis_severity,
            ts.created_at,
            (SELECT max(m.created_at) FROM messages m WHERE m.session_id = ts.session_id) AS last_message_at,
            EXISTS (SELECT 1 FROM crisis_events ce
                     WHERE ce.session_id = ts.session_id
                       AND ce.event_type = 'flagged'
                       AND ce.risk_factors @> '["recovery_continuation"]'::jsonb
                       AND NOT ce.risk_factors @> '["text_handoff"]'::jsonb) AS recovery_stamp,
            EXISTS (SELECT 1 FROM crisis_events ce
                     WHERE ce.session_id = ts.session_id
                       AND ce.event_type IN ('flagged', 'risk_score_updated', 'severity_changed')
                       AND NOT (COALESCE(ce.risk_factors @> '["recovery_continuation"]'::jsonb, FALSE)
                                AND NOT COALESCE(ce.risk_factors @> '["text_handoff"]'::jsonb, FALSE))) AS own_flag,
            (SELECT count(*) FROM messages m
              WHERE m.session_id = ts.session_id AND m.role IN ('user', 'assistant')) AS conversation_messages,
            (SELECT array_agg(DISTINCT ia.action_details->>'event')
               FROM intervention_actions ia
              WHERE ia.session_id = ts.session_id
                AND ia.action_details->>'event' = ANY($2::text[])) AS vendor_events
       FROM therapy_sessions ts
      WHERE ts.session_id = $1`,
    [sessionId, [...VENDOR_CONTENT_CUT_EVENTS, VENDOR_CEILING_EVENT]],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    status: row.status,
    endedBy: row.ended_by,
    sessionType: row.session_type,
    crisisFlagged: row.crisis_flagged === true,
    crisisSeverity: row.crisis_severity,
    flagIsRecoveryStampOnly: row.recovery_stamp === true && row.own_flag !== true,
    conversationMessages: Number(row.conversation_messages) || 0,
    vendorEvents: row.vendor_events ?? [],
    createdAt: asDate(row.created_at),
    lastMessageAt: asDate(row.last_message_at),
  };
}

/**
 * How many paging decisions against these sessions REACHED the on-call: a
 * page recorded as delivered, an event folded into a page that was
 * (crisisPaging.service: `paging.delivered` true, or `paging.decision`
 * 'folded'), or a page no channel accepted at first whose retry was later
 * delivered or acknowledged by the on-call (`paging.retry.state`,
 * ai-therapist-499). A page that was attempted and not delivered, or whose
 * retry is still owed, capped or suppressed, does not count.
 */
export async function countPagesThatReachedOnCall(sessionIds: string[]): Promise<number> {
  if (sessionIds.length === 0) return 0;
  const result = await pool.query<{ n: string | number }>(
    `SELECT count(*) AS n
       FROM intervention_actions ia
      WHERE ia.session_id = ANY($1::text[])
        AND ia.action_details ? 'paging'
        AND (ia.action_details #>> '{paging,delivered}' = 'true'
             OR ia.action_details #>> '{paging,decision}' = 'folded'
             OR ia.action_details #>> '{paging,retry,state}' IN ('delivered', 'acknowledged'))`,
    [sessionIds],
  );
  return Number(result.rows[0]?.n) || 0;
}

/**
 * The session this one continued in, if the app linked one to it: a typed
 * chat that took over a cut voice call, or a voice call started again from
 * such a chat (db/textHandoff.queries: an intervention_actions row on the NEW
 * session naming the old one under `from`). Null when there is none.
 */
export async function getContinuationOf(sessionId: string): Promise<string | null> {
  const result = await pool.query<{ session_id: string }>(
    `SELECT ia.session_id
       FROM intervention_actions ia
      WHERE ia.action_details->>'event' IN ('voice_cut_text_handoff', 'voice_resumed_from_text')
        AND ia.action_details->>'from' = $1
      ORDER BY ia.performed_at ASC
      LIMIT 1`,
    [sessionId],
  );
  return result.rows[0]?.session_id ?? null;
}

export interface EndingScreenCountRow {
  category: EndCategory;
  reason: string;
  screen: string | null;
  continued: boolean;
  /** The abandon sweep ended the session and the server then named the cause
   *  (sessionEnding.service classifyEnding): `reason` is no longer
   *  `abandoned`, and there was still nobody at the screen. */
  swept: boolean;
  sessions: number;
}

/**
 * Endings recorded in a period, grouped by category, reason, reported screen
 * and whether the session continued in another one. The service labels each
 * group "ended on a generic message" or not (shared/sessionEnding.ts).
 * Demo sessions are left out. Sessions of harness and sandbox accounts are
 * not: they are few, and the caller can see them in the groups.
 */
export async function getEndingScreenCounts(since: Date, until: Date): Promise<EndingScreenCountRow[]> {
  const result = await pool.query<{
    category: EndCategory;
    reason: string;
    screen: string | null;
    continued: boolean;
    swept: boolean;
    sessions: string | number;
  }>(
    `SELECT se.category, se.reason, se.screen,
            EXISTS (
              SELECT 1 FROM intervention_actions ia
               WHERE ia.action_details->>'event' IN ('voice_cut_text_handoff', 'voice_resumed_from_text')
                 AND ia.action_details->>'from' = se.session_id
            ) AS continued,
            COALESCE(se.detail->>'reported_reason' = 'abandoned', FALSE) AS swept,
            count(*) AS sessions
       FROM session_endings se
       JOIN therapy_sessions ts ON ts.session_id = se.session_id
      WHERE se.recorded_at >= $1 AND se.recorded_at < $2
        AND ts.is_demo IS NOT TRUE
      GROUP BY 1, 2, 3, 4, 5
      ORDER BY 1, 2, 3, 4, 5`,
    [since, until],
  );
  return result.rows.map((r) => ({ ...r, sessions: Number(r.sessions) || 0 }));
}

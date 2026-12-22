// Data-access for the session trace (harness PRD S1): which sessions are one
// story, and the story's rows from each table in ONE query per table (never
// one per event, and the integrity view is read once for the whole story).
//
// Read-only. The assembler (server/utils/sessionTraceAssemble.ts) decides what
// each row means; this file only fetches.
//
// Imported directly by services/sessionTrace.service.ts rather than through
// db/index.js (the same arrangement as db/paging.queries and
// db/textHandoff.queries): the many tests that mock db/index.js with a partial
// factory keep working.
import { pool } from '../config/db.js';
import { getIncidentChainSessionIds, INCIDENT_CHAIN_BACKSTOP_MS } from './paging.queries.js';
import { HANDOFF_EVENT, VOICE_RETURN_EVENT } from './textHandoff.queries.js';

const UNDEFINED_TABLE = '42P01';
const UNDEFINED_COLUMN = '42703';

function isMissing(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === UNDEFINED_TABLE || code === UNDEFINED_COLUMN;
}

type Row = Record<string, unknown>;

export interface TraceChainSessionRow {
  session_id: string;
  user_id: number | string | null;
  session_type: string | null;
  status: string | null;
  created_at: Date | null;
  ended_at: Date | null;
  ended_by: string | null;
  is_demo: boolean | null;
  crisis_flagged: boolean | null;
  crisis_severity: string | null;
  crisis_risk_score: number | null;
  /** checkin->'prompt_screen' only (fields and reasons): never the check-in text. */
  prompt_screen: unknown;
}

export interface TraceChainSession {
  session: TraceChainSessionRow;
  /** first: the story starts here. link_row: the app wrote the link when it
   *  joined the two. recovery_stamp: no link row; the session carries the
   *  automatic recovery stamp and follows the previous one (derived). */
  linkBasis: 'first' | 'link_row' | 'recovery_stamp';
  linkedFrom: string | null;
}

/** How many sessions forward of the requested one are followed. */
const FORWARD_HOPS = 12;
/** A stamped recovery session with no link row is looked for this long after its predecessor started. */
const FORWARD_WINDOW_HOURS = 12;

const sameOwner = (a: unknown, b: unknown): boolean =>
  (a === null || a === undefined ? null : String(a)) === (b === null || b === undefined ? null : String(b));

/**
 * The sessions that continued `sessionId`, nearest first: the session the app
 * linked to it (a hand-off or return-to-voice row naming it under `from`),
 * then stamped recovery sessions of the same participant with no link row of
 * their own, which the caller checks against getIncidentChainSessionIds.
 */
async function getForwardCandidates(sessionId: string): Promise<{ session_id: string; linked: boolean }[]> {
  const result = await pool.query<{ session_id: string; linked: boolean }>(
    `SELECT cand.session_id, cand.linked
       FROM (
         (SELECT n.session_id, TRUE AS linked, ia.performed_at AS at
            FROM intervention_actions ia
            JOIN therapy_sessions n ON n.session_id = ia.session_id
            JOIN therapy_sessions f ON f.session_id = $1
           WHERE ia.action_type = 'external_api_called'
             AND ia.action_details->>'event' = ANY($2::text[])
             AND ia.action_details->>'from' = $1
             AND n.session_id <> $1
             AND n.user_id IS NOT DISTINCT FROM f.user_id
           ORDER BY ia.performed_at ASC
           LIMIT 1)
         UNION ALL
         (SELECT n.session_id, FALSE AS linked, n.created_at AS at
            FROM therapy_sessions f
            JOIN therapy_sessions n ON n.user_id = f.user_id
           WHERE f.session_id = $1
             AND f.user_id IS NOT NULL
             AND n.session_id <> f.session_id
             AND n.created_at > f.created_at
             AND n.created_at <= f.created_at + make_interval(hours => $3::int)
             AND EXISTS (SELECT 1 FROM crisis_events ce
                          WHERE ce.session_id = n.session_id
                            AND ce.event_type = 'flagged'
                            AND ce.risk_factors @> '["recovery_continuation"]'::jsonb)
             AND NOT EXISTS (SELECT 1 FROM intervention_actions ia
                              WHERE ia.session_id = n.session_id
                                AND ia.action_type = 'external_api_called'
                                AND ia.action_details->>'event' = ANY($2::text[])
                                AND ia.action_details ? 'from')
           ORDER BY n.created_at ASC
           LIMIT 4)
       ) cand
      ORDER BY cand.linked DESC, cand.at ASC`,
    [sessionId, [HANDOFF_EVENT, VOICE_RETURN_EVENT], FORWARD_WINDOW_HOURS],
  );
  return result.rows;
}

/** The session's start time; undefined when there is no such session. */
async function getSessionCreatedAt(sessionId: string): Promise<Date | null | undefined> {
  const result = await pool.query<{ created_at: Date | null }>(
    'SELECT created_at FROM therapy_sessions WHERE session_id = $1',
    [sessionId],
  );
  return result.rows[0] ? result.rows[0].created_at : undefined;
}

function backstopFor(createdAt: Date | null | undefined): Date {
  return new Date((createdAt ? createdAt.getTime() : Date.now()) - INCIDENT_CHAIN_BACKSTOP_MS);
}

/**
 * The story `sessionId` belongs to, oldest session first: the sessions it
 * continues (getIncidentChainSessionIds, the one definition of an incident's
 * chain, which the paging policy and the hand-off also read) and the sessions
 * that continued it. Null when there is no such session.
 *
 * Every session returned has the same owner as `sessionId` (or, like it, no
 * owner): the caller's access was checked for `sessionId`, and a session of
 * anyone else is never added to the story.
 */
export async function getTraceChain(sessionId: string): Promise<TraceChainSession[] | null> {
  const createdAt = await getSessionCreatedAt(sessionId);
  if (createdAt === undefined) return null;

  // Backwards: newest first, starting with the session itself.
  const back = await getIncidentChainSessionIds(sessionId, backstopFor(createdAt));
  const ids = [...back].reverse();

  // Forwards, one hop at a time.
  let current = sessionId;
  for (let hop = 0; hop < FORWARD_HOPS; hop++) {
    const candidates = await getForwardCandidates(current);
    let next: string | null = null;
    for (const candidate of candidates) {
      if (ids.includes(candidate.session_id)) continue;
      if (candidate.linked) {
        next = candidate.session_id;
        break;
      }
      // No link row: it continues `current` only if the incident chain says so.
      const chain = await getIncidentChainSessionIds(
        candidate.session_id,
        backstopFor(await getSessionCreatedAt(candidate.session_id)),
      );
      if (chain[1] === current) {
        next = candidate.session_id;
        break;
      }
    }
    if (next === null) break;
    ids.push(next);
    current = next;
  }

  const sessions = await pool.query<TraceChainSessionRow>(
    `SELECT session_id, user_id, session_type, status, created_at, ended_at, ended_by, is_demo,
            crisis_flagged, crisis_severity, crisis_risk_score,
            checkin->'prompt_screen' AS prompt_screen
       FROM therapy_sessions
      WHERE session_id = ANY($1::text[])`,
    [ids],
  );
  const byId = new Map(sessions.rows.map((row) => [row.session_id, row]));
  const requested = byId.get(sessionId);
  if (!requested) return null;

  const links = await pool.query<{ session_id: string; from_id: string | null }>(
    `SELECT session_id, action_details->>'from' AS from_id
       FROM intervention_actions
      WHERE session_id = ANY($1::text[])
        AND action_type = 'external_api_called'
        AND action_details->>'event' = ANY($2::text[])
        AND action_details ? 'from'`,
    [ids, [HANDOFF_EVENT, VOICE_RETURN_EVENT]],
  );
  const linkedFrom = new Set(links.rows.map((row) => `${row.session_id}\u0000${row.from_id ?? ''}`));

  const story: TraceChainSession[] = [];
  for (const id of ids) {
    const session = byId.get(id);
    if (!session || !sameOwner(session.user_id, requested.user_id)) continue;
    const previous = story.length > 0 ? story[story.length - 1].session.session_id : null;
    story.push({
      session,
      linkBasis: previous === null ? 'first' : linkedFrom.has(`${id}\u0000${previous}`) ? 'link_row' : 'recovery_stamp',
      linkedFrom: previous,
    });
  }
  return story;
}

/** Risk rows of these sessions, oldest first. `assessment_status` is read
 *  through to_jsonb, so a database without the column (migration 141) answers
 *  NULL for it instead of failing the read. */
export async function getTraceRiskRows(sessionIds: string[]): Promise<Row[]> {
  const result = await pool.query<Row>(
    `SELECT r.history_id, r.session_id, r.message_id, r.risk_score, r.severity, r.score_factors, r.calculated_at,
            to_jsonb(r)->>'assessment_status' AS assessment_status
       FROM risk_score_history r
      WHERE r.session_id = ANY($1::text[])
      ORDER BY r.calculated_at ASC, r.history_id ASC`,
    [sessionIds],
  );
  return result.rows;
}

export async function getTraceCrisisEvents(sessionIds: string[]): Promise<Row[]> {
  const result = await pool.query<Row>(
    `SELECT event_id, session_id, event_type, severity, previous_severity, risk_score, previous_risk_score,
            triggered_by, trigger_method, message_id, risk_factors, intervention_details, notes, created_at
       FROM crisis_events
      WHERE session_id = ANY($1::text[])
      ORDER BY created_at ASC, event_id ASC`,
    [sessionIds],
  );
  return result.rows;
}

export async function getTraceInterventionActions(sessionIds: string[]): Promise<Row[]> {
  const result = await pool.query<Row>(
    `SELECT action_id, session_id, action_type, risk_score, action_details, performed_by, performed_at, outcome, notes
       FROM intervention_actions
      WHERE session_id = ANY($1::text[])
      ORDER BY performed_at ASC, action_id ASC`,
    [sessionIds],
  );
  return result.rows;
}

export async function getTraceRiskCheckSteps(sessionIds: string[]): Promise<Row[]> {
  const result = await pool.query<Row>(
    `SELECT check_step_id, session_id, crisis_event_id, step, answer, risk_band, sequence, created_at
       FROM risk_check_steps
      WHERE session_id = ANY($1::text[])
      ORDER BY created_at ASC, check_step_id ASC`,
    [sessionIds],
  );
  return result.rows;
}

/** Integrity events of these sessions. Null: not recorded on this database (migration 141). */
export async function getTraceIntegrityEvents(sessionIds: string[]): Promise<Row[] | null> {
  try {
    const result = await pool.query<Row>(
      `SELECT event_id, session_id, message_id, kind, reason, detail, occurred_at
         FROM session_integrity_events
        WHERE session_id = ANY($1::text[])
        ORDER BY occurred_at ASC, event_id ASC`,
      [sessionIds],
    );
    return result.rows;
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
}

/**
 * Crisis cards sent for these sessions, with what is known about whether
 * each was shown (migration 153). The display columns are read through
 * to_jsonb, so a database without them answers NULL for each and
 * `display_recorded` false instead of failing the read. Null: not recorded on
 * this database (migration 149).
 */
export async function getTraceCrisisCards(sessionIds: string[]): Promise<Row[] | null> {
  try {
    const result = await pool.query<Row>(
      `SELECT c.emit_id, c.session_id, c.reason, c.severity, c.risk_score, c.delivery, c.emitted_at,
              to_jsonb(c) ? 'shown_at' AS display_recorded,
              to_jsonb(c)->>'emit_key' AS emit_key,
              (to_jsonb(c)->>'shown_at')::timestamptz AS shown_at,
              to_jsonb(c)->>'ack_source' AS ack_source,
              (to_jsonb(c)->>'send_count')::int AS send_count,
              (to_jsonb(c)->>'last_sent_at')::timestamptz AS last_sent_at,
              to_jsonb(c)->>'last_sent_via' AS last_sent_via,
              (to_jsonb(c)->>'not_shown_at')::timestamptz AS not_shown_at,
              to_jsonb(c)->>'not_shown_reason' AS not_shown_reason,
              (to_jsonb(c)->>'not_shown_alert_at')::timestamptz AS not_shown_alert_at,
              (to_jsonb(c)->>'closed_unseen_at')::timestamptz AS closed_unseen_at
         FROM crisis_resource_emits c
        WHERE c.session_id = ANY($1::text[])
        ORDER BY c.emitted_at ASC, c.emit_id ASC`,
      [sessionIds],
    );
    return result.rows;
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
}

export async function getTraceLiveUsage(
  sessionIds: string[],
): Promise<Map<string, { close_reason: string | null; model: string | null }>> {
  const result = await pool.query<{ session_id: string; close_reason: string | null; model: string | null }>(
    'SELECT session_id, close_reason, model FROM live_usage WHERE session_id = ANY($1::text[])',
    [sessionIds],
  );
  return new Map(result.rows.map((row) => [row.session_id, { close_reason: row.close_reason, model: row.model }]));
}

// ---- the crisis card record (migration 149) ---------------------------------

let lastMissingLogAt = 0;
let lastMissingDisplayLogAt = 0;

export interface CrisisResourceEmitInput {
  sessionId: string;
  reason: string;
  severity: string | null;
  riskScore: number | null;
  delivery: 'room_emit' | 'replayed_on_join';
  /** The id the browser confirms the card with (migration 153). Absent for a
   *  legacy replay row, which is not a card of its own. */
  emitKey?: string | null;
}

function logEmitNotRecorded(input: CrisisResourceEmitInput, err: unknown): void {
  if (isMissing(err)) {
    const now = Date.now();
    if (now - lastMissingLogAt >= 60_000) {
      lastMissingLogAt = now;
      console.error(
        '[CrisisResources] the crisis card send is NOT RECORDED: migration 149 (149_crisis_resource_emits.sql) is ' +
          'not applied on this database. The card itself was sent.',
      );
    }
  } else {
    console.error(
      `[CrisisResources] FAILED to record the crisis card sent for ${input.sessionId.substring(0, 12)}... ` +
        '(the card itself was sent):',
      err,
    );
  }
}

/**
 * Record that a crisis card was sent to a participant's browser. Returns true
 * when the row was written. Never throws: recording must not touch the crisis
 * path it records. On a database without the table (migration 149 not
 * applied) the write is dropped with one loud line a minute. On a database
 * without the display columns (migration 153 not applied) the row is written
 * as migration 149 knew it, without the id, and one loud line a minute says
 * that the card's display cannot be recorded there.
 */
export async function insertCrisisResourceEmit(input: CrisisResourceEmitInput): Promise<boolean> {
  const legacy = () =>
    pool.query(
      `INSERT INTO crisis_resource_emits (session_id, reason, severity, risk_score, delivery)
       VALUES ($1, $2, $3, $4, $5)`,
      [input.sessionId, input.reason, input.severity, input.riskScore, input.delivery],
    );
  try {
    if (!input.emitKey) {
      await legacy();
      return true;
    }
    try {
      await pool.query(
        `INSERT INTO crisis_resource_emits (session_id, reason, severity, risk_score, delivery, emit_key)
         VALUES ($1, $2, $3, $4, $5, $6::uuid)`,
        [input.sessionId, input.reason, input.severity, input.riskScore, input.delivery, input.emitKey],
      );
      return true;
    } catch (err) {
      if ((err as { code?: string } | null)?.code !== UNDEFINED_COLUMN) throw err;
      const now = Date.now();
      if (now - lastMissingDisplayLogAt >= 60_000) {
        lastMissingDisplayLogAt = now;
        console.error(
          '[CrisisResources] whether the crisis card was SHOWN is NOT RECORDED: migration 153 ' +
            '(153_crisis_card_shown.sql) is not applied on this database. The card was sent and its send is recorded.',
        );
      }
      await legacy();
      return true;
    }
  } catch (err) {
    logEmitNotRecorded(input, err);
    return false;
  }
}

/** Test hook: forget the log throttle. */
export function _resetCrisisResourceEmitLogForTests(): void {
  lastMissingLogAt = 0;
  lastMissingDisplayLogAt = 0;
}

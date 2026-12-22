// Database reads and writes behind the researcher redaction gate (harness PRD
// R3, ai-therapist-491):
//
//   - safety-monitoring duty: a researcher's own declaration that they are
//     monitoring live sessions. The declarations ARE rows of the existing
//     data-access audit (data_access_log, migration 091), so there is no state
//     that the audit does not show: a researcher is on duty when their newest
//     duty row is a start that has not lapsed.
//   - the two session facts the gate decides on (status and the crisis flag);
//   - the count of ended sessions holding content a researcher would not be
//     served, by reason, for the Data Retention page.
import { pool } from '../config/db.js';
import { redactableRowsSql } from './redactionScope.js';
import { redactionHoldReasonSql } from './redactionVerifiedSql.js';
import {
  MONITORING_DUTY_HOURS,
  RECENT_HIGH_RISK_MINUTES,
  REDACTION_HOLD_REASONS,
  type RedactionHoldReason,
} from '../../shared/researcherRedactionGate.js';

export const MONITORING_DUTY_START = 'monitoring_duty_start';
export const MONITORING_DUTY_END = 'monitoring_duty_end';

export interface MonitoringDutyRow {
  onDuty: boolean;
  /** When the current declaration began (ISO), or null when not on duty. */
  since: string | null;
  /** When it lapses unless declared again (ISO), or null when not on duty. */
  expiresAt: string | null;
}

const OFF_DUTY: MonitoringDutyRow = { onDuty: false, since: null, expiresAt: null };

/**
 * Is this account on declared safety-monitoring duty right now? The newest
 * duty row within the last MONITORING_DUTY_HOURS decides: a start means on
 * duty until it is that old, an end (or no row) means off. Throws on a read
 * error; the caller decides what an unknown answer means (it denies).
 */
export async function getMonitoringDuty(userId: number): Promise<MonitoringDutyRow> {
  const { rows } = await pool.query<{ action: string; created_at: Date; expires_at: Date }>(
    `SELECT action, created_at, created_at + make_interval(hours => $2::int) AS expires_at
       FROM data_access_log
      WHERE accessed_by = $1
        AND action IN ('${MONITORING_DUTY_START}', '${MONITORING_DUTY_END}')
        AND created_at > NOW() - make_interval(hours => $2::int)
      ORDER BY created_at DESC, id DESC
      LIMIT 1`,
    [userId, MONITORING_DUTY_HOURS],
  );
  const row = rows[0];
  if (!row || row.action !== MONITORING_DUTY_START) return OFF_DUTY;
  return {
    onDuty: true,
    since: new Date(row.created_at).toISOString(),
    expiresAt: new Date(row.expires_at).toISOString(),
  };
}

/**
 * Record a duty declaration (start or end) in the data-access audit. Awaited
 * and NOT best-effort, unlike logDataAccess: the row is the state, so a
 * declaration that was not recorded did not happen, and the caller is told.
 */
export async function recordMonitoringDuty(
  userId: number,
  role: string | null,
  action: typeof MONITORING_DUTY_START | typeof MONITORING_DUTY_END,
  detail: Record<string, unknown>,
): Promise<void> {
  await pool.query(
    `INSERT INTO data_access_log (accessed_by, role, action, session_id, user_id, detail)
     VALUES ($1, $2, $3, NULL, NULL, $4)`,
    [userId, role, action, JSON.stringify(detail)],
  );
}

/**
 * The facts about a session the gate decides on. `null` means the fact could
 * not be established (the service fills that in when a read fails); a value
 * read from the database is never null.
 */
export interface SessionGateState {
  status: string | null;
  crisisFlagged: boolean | null;
  /** An ACTIVE session with a high-severity risk score or crisis event in the
   *  last RECENT_HIGH_RISK_MINUTES that staff have not unflagged since. */
  recentHighRisk?: boolean | null;
}

/**
 * Status, crisis flag and recent high risk for each of the given sessions
 * that exists. Recent high risk covers the window in which a high alert has
 * gone out but the flag row has not landed (the flag write is retried in the
 * background): the risk score row and the crisis event are written by
 * separate statements, so either is enough.
 */
export async function getSessionGateStates(sessionIds: string[]): Promise<Map<string, SessionGateState>> {
  const out = new Map<string, SessionGateState>();
  const ids = [...new Set(sessionIds.filter((id) => typeof id === 'string' && id.length > 0))];
  if (ids.length === 0) return out;
  const { rows } = await pool.query<{
    session_id: string;
    status: string | null;
    crisis_flagged: boolean | null;
    recent_high_risk: boolean | null;
  }>(
    `SELECT ts.session_id, ts.status, ts.crisis_flagged,
            (ts.status = 'active' AND (
               EXISTS (SELECT 1 FROM risk_score_history h
                        WHERE h.session_id = ts.session_id
                          AND h.severity = 'high'
                          AND h.calculated_at > NOW() - make_interval(mins => $2::int)
                          AND (ts.crisis_unflagged_at IS NULL OR h.calculated_at > ts.crisis_unflagged_at))
               OR EXISTS (SELECT 1 FROM crisis_events ce
                           WHERE ce.session_id = ts.session_id
                             AND ce.severity = 'high'
                             AND ce.created_at > NOW() - make_interval(mins => $2::int)
                             AND (ts.crisis_unflagged_at IS NULL OR ce.created_at > ts.crisis_unflagged_at))
            )) AS recent_high_risk
       FROM therapy_sessions ts
      WHERE ts.session_id = ANY($1::text[])`,
    [ids, RECENT_HIGH_RISK_MINUTES],
  );
  for (const r of rows) {
    out.set(String(r.session_id), {
      status: r.status,
      crisisFlagged: r.crisis_flagged === true,
      recentHighRisk: r.recent_high_risk === true,
    });
  }
  return out;
}

/** Sessions that ended more recently than this are not counted: the redaction
 *  job and the leak check that follows it have not had their chance. Matches
 *  the redaction backlog (db/redactionBacklog.queries.ts). */
export const UNVERIFIED_MIN_AGE_MINUTES = 30;

export interface UnverifiedSessionBreakdown {
  /** Only sessions that ended at least this many minutes ago are counted. */
  minAgeMinutes: number;
  /** Ended sessions with at least one message a researcher would not be served. */
  sessions: number;
  /** Of those, how many have at least one message withheld for each reason.
   *  A session with two reasons is counted under both, so these can add up to
   *  more than `sessions`. */
  sessionsByReason: Record<RedactionHoldReason, number>;
  /** Withheld messages, by reason (each message has exactly one). */
  messagesByReason: Record<RedactionHoldReason, number>;
  /** Of `sessions`, those still carrying a crisis flag: researchers keep the
   *  crisis-response view of them until a member of staff removes the flag. */
  sessionsStillCrisisFlagged: number;
  /** Earliest end time among the counted sessions (ISO), or null. */
  oldestEndedAt: string | null;
}

function emptyByReason(): Record<RedactionHoldReason, number> {
  return Object.fromEntries(REDACTION_HOLD_REASONS.map((r) => [r, 0])) as Record<RedactionHoldReason, number>;
}

/**
 * How many ended sessions hold content a researcher would not be served under
 * the gate, and why (harness PRD R3: "the unredacted-session count is 0 or
 * explained"). Counted whether or not the gate is switched on: it is what the
 * switch would withhold. Same population as the redaction backlog: ended
 * sessions older than `minAgeMinutes`, sandbox accounts and demo sessions
 * excluded. Every message row is classified, in scope for redaction or not
 * (that is where the legacy unverified text lives, and the notable-moment
 * notes that never get a redacted copy). Counts and one timestamp
 * only: no message text, no session ids.
 */
export async function getUnverifiedSessionBreakdown(
  minAgeMinutes: number = UNVERIFIED_MIN_AGE_MINUTES,
): Promise<UnverifiedSessionBreakdown> {
  const { rows } = await pool.query<{
    reason: string;
    sessions: string;
    messages: string;
    total_sessions: string;
    flagged_sessions: string;
    oldest_ended_at: Date | null;
  }>(
    `WITH held AS (
       SELECT ts.session_id, ts.ended_at, (ts.crisis_flagged IS TRUE) AS crisis_flagged,
              ${redactionHoldReasonSql('m')} AS reason
         FROM therapy_sessions ts
         JOIN messages m ON m.session_id = ts.session_id
         LEFT JOIN users u ON u.userid = ts.user_id
        WHERE ts.status = 'ended'
          AND ts.ended_at < NOW() - make_interval(mins => $1::int)
          AND ts.is_demo IS NOT TRUE
          AND u.is_sandbox IS NOT TRUE
          AND (m.content_redacted IS NOT NULL OR ${redactableRowsSql('m')} OR m.message_type = 'notable_moment')
     ),
     only_held AS (SELECT * FROM held WHERE reason IS NOT NULL),
     totals AS (
       SELECT COUNT(DISTINCT session_id) AS total_sessions,
              COUNT(DISTINCT session_id) FILTER (WHERE crisis_flagged) AS flagged_sessions,
              MIN(ended_at) AS oldest_ended_at
         FROM only_held
     )
     SELECT h.reason,
            COUNT(DISTINCT h.session_id)::text AS sessions,
            COUNT(*)::text AS messages,
            t.total_sessions::text AS total_sessions,
            t.flagged_sessions::text AS flagged_sessions,
            t.oldest_ended_at
       FROM only_held h CROSS JOIN totals t
      GROUP BY h.reason, t.total_sessions, t.flagged_sessions, t.oldest_ended_at`,
    [minAgeMinutes],
  );
  const sessionsByReason = emptyByReason();
  const messagesByReason = emptyByReason();
  for (const r of rows) {
    if (!(REDACTION_HOLD_REASONS as readonly string[]).includes(r.reason)) continue;
    sessionsByReason[r.reason as RedactionHoldReason] = Number(r.sessions);
    messagesByReason[r.reason as RedactionHoldReason] = Number(r.messages);
  }
  const first = rows[0];
  return {
    minAgeMinutes,
    sessions: Number(first?.total_sessions ?? 0),
    sessionsByReason,
    messagesByReason,
    sessionsStillCrisisFlagged: Number(first?.flagged_sessions ?? 0),
    oldestEndedAt: first?.oldest_ended_at ? new Date(first.oldest_ended_at).toISOString() : null,
  };
}

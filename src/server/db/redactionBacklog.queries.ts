// How many ended sessions are still without a redacted transcript, and since
// when (ai-therapist-485). The in-process redaction health tracker
// (services/redactionHealth.service.ts) knows only what this process has seen;
// this count comes from the database, so it survives restarts and deploys and
// also shows a gap the job never attempted.
//
// Scope matches the 15-minute gap sweep (services/contentWipe.service.ts,
// findEndedSessionsWithRedactionGaps): ended sessions, rows in the shared
// redaction scope (db/redactionScope.ts) whose original content is still
// present and content_redacted is NULL, sandbox accounts excluded. Rows marked
// redaction_rejected (ai-therapist-382) are counted apart: the sweep does not
// retry them, they wait for a person in Redaction Review.
//
// Counts and timestamps only: no message text, no session ids.
import { pool } from '../config/db.js';
import { redactableRowsSql } from './redactionScope.js';

/** Sessions that ended more recently than this are not counted: the end-of-
 *  session job and at least one 15-minute sweep have not had their chance. */
export const REDACTION_BACKLOG_MIN_AGE_MINUTES = 30;

export interface RedactionBacklog {
  /** Only sessions that ended at least this many minutes ago are counted. */
  minAgeMinutes: number;
  /** Ended sessions with at least one in-scope message lacking redacted text. */
  sessions: number;
  /** Of those, sessions in which no in-scope message has redacted text at all
   *  (the shape of a provider outage: the whole transcript is missing). */
  sessionsWithNoRedactedMessage: number;
  /** Of those, sessions whose only gaps are rejected outputs awaiting review. */
  sessionsAwaitingReviewOnly: number;
  /** Messages the sweep will retry (not rejected). */
  pendingMessages: number;
  /** Messages whose output was rejected and wait for a person. */
  rejectedMessages: number;
  /** Earliest end time among sessions with a retryable gap (ISO), or null. */
  oldestPendingEndedAt: string | null;
  /** Earliest end time among all counted sessions (ISO), or null. */
  oldestEndedAt: string | null;
}

interface BacklogRow {
  sessions: string;
  sessions_with_no_redacted_message: string;
  sessions_awaiting_review_only: string;
  pending_messages: string | null;
  rejected_messages: string | null;
  oldest_pending_ended_at: Date | null;
  oldest_ended_at: Date | null;
}

export async function getRedactionBacklog(
  minAgeMinutes: number = REDACTION_BACKLOG_MIN_AGE_MINUTES,
): Promise<RedactionBacklog> {
  const rejected = `(COALESCE(m.metadata, '{}'::jsonb) ? 'redaction_rejected')`;
  const gap = `(m.content IS NOT NULL AND m.content_redacted IS NULL)`;
  const { rows } = await pool.query<BacklogRow>(
    `WITH per_session AS (
       SELECT ts.ended_at,
              COUNT(*) FILTER (WHERE ${gap} AND NOT ${rejected}) AS pending,
              COUNT(*) FILTER (WHERE ${gap} AND ${rejected}) AS rejected,
              COUNT(*) FILTER (WHERE m.content_redacted IS NOT NULL) AS redacted
         FROM therapy_sessions ts
         JOIN messages m ON m.session_id = ts.session_id
         LEFT JOIN users u ON u.userid = ts.user_id
        WHERE ts.status = 'ended'
          AND ts.ended_at < NOW() - make_interval(mins => $1::int)
          AND ${redactableRowsSql('m')}
          AND u.is_sandbox IS NOT TRUE
        GROUP BY ts.session_id, ts.ended_at
       HAVING COUNT(*) FILTER (WHERE ${gap}) > 0
     )
     SELECT COUNT(*) AS sessions,
            COUNT(*) FILTER (WHERE redacted = 0) AS sessions_with_no_redacted_message,
            COUNT(*) FILTER (WHERE pending = 0) AS sessions_awaiting_review_only,
            SUM(pending) AS pending_messages,
            SUM(rejected) AS rejected_messages,
            MIN(ended_at) FILTER (WHERE pending > 0) AS oldest_pending_ended_at,
            MIN(ended_at) AS oldest_ended_at
       FROM per_session`,
    [minAgeMinutes],
  );
  const r = rows[0];
  const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);
  return {
    minAgeMinutes,
    sessions: Number(r?.sessions ?? 0),
    sessionsWithNoRedactedMessage: Number(r?.sessions_with_no_redacted_message ?? 0),
    sessionsAwaitingReviewOnly: Number(r?.sessions_awaiting_review_only ?? 0),
    pendingMessages: Number(r?.pending_messages ?? 0),
    rejectedMessages: Number(r?.rejected_messages ?? 0),
    oldestPendingEndedAt: iso(r?.oldest_pending_ended_at),
    oldestEndedAt: iso(r?.oldest_ended_at),
  };
}

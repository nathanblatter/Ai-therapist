// Data-access for the redaction-verification tool.
import { pool } from '../config/db.js';
import { REDACTABLE_ROWS_SQL } from './redactionScope.js';
import { IRB_STUDY_ORG_ID_SQL } from './organizations.queries.js';
import {
  leakCheckErroredUnreviewedSql,
  leakCheckFlaggedSql,
  leakCheckFlaggedUnreviewedSql,
  leakCheckNeedsReviewSql,
} from './leakCheckSql.js';

/**
 * Organization scope for the review queue (ai-therapist-272): the message's
 * session owner must be in the caller's org ($N); an anonymous session
 * (`therapy_sessions.user_id IS NULL`) is IRB-study custody and matches only
 * when $N is the irb-study org. Written as EXISTS so the outer query's
 * unqualified `messages` column references stay unambiguous.
 */
function sessionOrgScopeSql(orgParam: string): string {
  return `EXISTS (
    SELECT 1 FROM therapy_sessions ts
    LEFT JOIN users u ON u.userid = ts.user_id
    WHERE ts.session_id = messages.session_id
      AND (u.organization_id = ${orgParam}
        OR (ts.user_id IS NULL AND ${orgParam} = ${IRB_STUDY_ORG_ID_SQL})))`;
}

/**
 * Fingerprint of a row's redacted text as the reviewer was shown it. The
 * review queue returns it with each row and an approval sends it back, so an
 * approval is of that text and no other (approveRedaction).
 */
const REDACTED_TEXT_SHA256_SQL = `encode(sha256(convert_to(content_redacted, 'UTF8')), 'hex')`;

/**
 * The review queue: leak-flagged messages first (ai-therapist-262), then
 * messages whose leak check errored (ai-therapist-288: never verified, so a
 * researcher must look), then a random sample. Reviewed rows drop back into
 * the sample. Scoped with the shared redaction predicate so tool_event_% rows
 * (participant free text from thought records and fear ladders) are eligible
 * for verification too, and to the caller's organization (272).
 */
export async function getRandomRedactedMessages(
  orgId: number,
  opts: { excludeActiveSessions?: boolean } = {},
): Promise<Record<string, unknown>[]> {
  // Researcher redaction gate (harness audit row 14): text of a session that
  // is still live goes only to a researcher on safety-monitoring duty, in the
  // review queue as on every other surface. Off (the default): today's SQL.
  const liveClause = opts.excludeActiveSessions
    ? `
      AND NOT EXISTS (SELECT 1 FROM therapy_sessions live
                       WHERE live.session_id = messages.session_id AND live.status = 'active')`
    : '';
  const result = await pool.query(
    `SELECT message_id, content_redacted, role, message_type, created_at,
           ${REDACTED_TEXT_SHA256_SQL} AS redacted_sha256,
           metadata->'redaction_check' AS redaction_check,
           COALESCE((metadata->>'redaction_passthrough')::boolean, false) AS redaction_passthrough,
           COALESCE((metadata->>'redaction_prescreened')::boolean, false) AS redaction_prescreened
    FROM messages
    WHERE content_redacted IS NOT NULL AND ${REDACTABLE_ROWS_SQL}
      AND ${sessionOrgScopeSql('$1')}${liveClause}
    ORDER BY ${leakCheckFlaggedUnreviewedSql()} DESC, ${leakCheckErroredUnreviewedSql()} DESC, RANDOM()
    LIMIT 20`,
    [orgId],
  );
  return result.rows;
}

export interface LeakCheckBacklog {
  /** The check ran and says an identifier may remain; nobody has reviewed it. */
  flaggedUnreviewed: number;
  /** The check could not run (an API error); nobody has reviewed it. */
  erroredUnreviewed: number;
}

/**
 * Leak-check rows in the caller's org still waiting for a researcher, by
 * state. The two counts are disjoint (a row that somehow carries both is
 * counted as flagged) and both mean "needs review".
 */
export async function countLeakCheckBacklog(orgId: number): Promise<LeakCheckBacklog> {
  const result = await pool.query<{ flagged: string; errored: string }>(
    `SELECT COUNT(*) FILTER (WHERE ${leakCheckFlaggedSql()})::text AS flagged,
            COUNT(*) FILTER (WHERE NOT ${leakCheckFlaggedSql()})::text AS errored
       FROM messages
      WHERE ${leakCheckNeedsReviewSql()} AND content_redacted IS NOT NULL AND ${REDACTABLE_ROWS_SQL}
        AND ${sessionOrgScopeSql('$1')}`,
    [orgId],
  );
  return {
    flaggedUnreviewed: Number(result.rows[0]?.flagged ?? 0),
    erroredUnreviewed: Number(result.rows[0]?.errored ?? 0),
  };
}

/** Mark a message's leak-check as human-reviewed (no-op when never checked). */
const MARK_REVIEWED_SQL = `
  UPDATE messages
     SET metadata = jsonb_set(metadata, '{redaction_check,reviewed}', 'true'::jsonb)
   WHERE message_id = $1 AND metadata ? 'redaction_check'`;

/**
 * Overwrite a message's redacted content and record WHO corrected it in
 * redaction_review_log (091), in one transaction — a correction without its
 * accountability row must not exist. Returns false if no such message.
 */
export async function updateRedactedContent(
  messageId: string,
  contentRedacted: string,
  reviewedBy: number | null,
): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // The embedding (085) was computed from the pre-correction text, which is
    // exactly what the reviewer judged to leak; clear it so the sweep
    // re-embeds the corrected text and semantic search never ranks on it.
    const result = await client.query(
      'UPDATE messages SET content_redacted = $1, embedding = NULL WHERE message_id = $2 RETURNING message_id',
      [contentRedacted, messageId],
    );
    if ((result.rowCount ?? 0) === 0) {
      await client.query('ROLLBACK');
      return false;
    }
    await client.query(
      `INSERT INTO redaction_review_log (message_id, reviewed_by, action)
       VALUES ($1, $2, 'corrected')`,
      [messageId, reviewedBy],
    );
    await client.query(MARK_REVIEWED_SQL, [messageId]);
    await client.query('COMMIT');
    return true;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export type RedactionApprovalResult =
  /** The approval row was written. */
  | 'recorded'
  /** No such message. */
  | 'not_found'
  /** The row has no redacted text (never redacted, wiped, or emptied for a
   *  re-redaction): there is nothing to approve. */
  | 'not_redacted'
  /** The redacted text is not the text the reviewer was shown. */
  | 'text_changed';

/**
 * Record a no-change sign-off from the /redact verification tool: the reviewer
 * looked at the sampled message and approved the auto-redaction as-is.
 *
 * An approval releases the row to research use (the leak-check review state,
 * and under the researcher redaction gate the row's text), so it is only
 * written for text that exists and that the reviewer saw (harness PRD R3
 * review, A5):
 *   - a row whose redacted column is NULL is refused: an approval of nothing
 *     would otherwise wait on the row and verify whatever the redaction job
 *     wrote into it next;
 *   - `shownSha256` is the fingerprint the review queue sent with the row
 *     (redacted_sha256). When given, the row is approved only while its text
 *     still has that fingerprint, checked in the same statement that writes
 *     the approval, so a row re-redacted or edited between the reviewer
 *     loading the page and pressing approve is not approved.
 * After the approval, a later re-redaction or edit makes it stale by time
 * (db/redactionVerifiedSql.ts): the log row records when, the row's metadata
 * records when its text last changed.
 */
export async function approveRedaction(
  messageId: string,
  reviewedBy: number | null,
  shownSha256: string | null,
): Promise<RedactionApprovalResult> {
  const result = await pool.query(
    `INSERT INTO redaction_review_log (message_id, reviewed_by, action)
     SELECT message_id, $2, 'approved' FROM messages
      WHERE message_id = $1
        AND content_redacted IS NOT NULL
        AND ($3::text IS NULL OR ${REDACTED_TEXT_SHA256_SQL} = $3::text)
     RETURNING review_id`,
    [messageId, reviewedBy, shownSha256],
  );
  if ((result.rowCount ?? 0) === 0) {
    const why = await pool.query<{ has_text: boolean }>(
      'SELECT content_redacted IS NOT NULL AS has_text FROM messages WHERE message_id = $1',
      [messageId],
    );
    const row = why.rows?.[0];
    if (!row) return 'not_found';
    return row.has_text ? 'text_changed' : 'not_redacted';
  }
  await pool.query(MARK_REVIEWED_SQL, [messageId]);
  return 'recorded';
}

/**
 * The same sign-off for a caller that has no fingerprint of what was shown
 * (server-side callers and tests). True when the approval was recorded; false
 * when the message does not exist or has no redacted text.
 */
export async function recordRedactionApproval(messageId: string, reviewedBy: number | null): Promise<boolean> {
  return (await approveRedaction(messageId, reviewedBy, null)) === 'recorded';
}

// ---------------------------------------------------------------------------
// Redaction review log reads (ai-therapist-197): who approved or corrected
// which sampled message. No FK to messages, so the session/participant
// context is a LEFT JOIN that goes null once the message is deleted.
// Org scoping (ai-therapist-272): when `orgId` is set, only rows whose
// message's session owner is in that org; rows with no owner — an anonymous
// session, or a message deleted since review — are IRB-study custody.
// ---------------------------------------------------------------------------

export interface RedactionReviewLogRow {
  review_id: number;
  message_id: number;
  reviewed_by: number | null;
  reviewer_username: string | null;
  action: 'approved' | 'corrected';
  session_id: string | null;
  participant_user_id: number | null;
  created_at: string;
}

export interface RedactionReviewLogFilters {
  reviewedBy?: number | null;
  action?: 'approved' | 'corrected' | null;
  limit: number;
  offset: number;
}

export async function listRedactionReviewLog(
  filters: RedactionReviewLogFilters,
  orgId: number | null = null,
): Promise<{ rows: RedactionReviewLogRow[]; total: number }> {
  const from = `
    FROM redaction_review_log rrl
    LEFT JOIN users u ON u.userid = rrl.reviewed_by
    LEFT JOIN messages m ON m.message_id = rrl.message_id
    LEFT JOIN therapy_sessions ts ON ts.session_id = m.session_id
    LEFT JOIN users pu ON pu.userid = ts.user_id`;
  const where = `
    WHERE ($1::int IS NULL OR rrl.reviewed_by = $1)
      AND ($2::text IS NULL OR rrl.action = $2)
      AND ($3::int IS NULL OR pu.organization_id = $3
        OR (ts.user_id IS NULL AND $3 = ${IRB_STUDY_ORG_ID_SQL}))`;
  const params = [filters.reviewedBy ?? null, filters.action ?? null, orgId];
  const [page, count] = await Promise.all([
    pool.query<RedactionReviewLogRow>(
      `SELECT rrl.review_id, rrl.message_id, rrl.reviewed_by, u.username AS reviewer_username,
              rrl.action, m.session_id::text AS session_id, ts.user_id AS participant_user_id,
              rrl.created_at::text AS created_at
       ${from} ${where}
       ORDER BY rrl.review_id DESC
       LIMIT $4 OFFSET $5`,
      [...params, filters.limit, filters.offset],
    ),
    pool.query<{ count: string }>(`SELECT COUNT(*) AS count ${from} ${where}`, params),
  ]);
  return { rows: page.rows, total: parseInt(count.rows[0].count, 10) };
}

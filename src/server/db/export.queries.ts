// Data-access for the admin research-data export. Each export type has its own
// query; the route decides which to call and how to serialise (JSON/CSV).
//
// Two values are interpolated into SQL rather than bound: the content column
// (role-derived, whitelisted to two literals) and the aggregation date format
// (whitelisted to three literals). Neither is raw user input.
import { pool } from '../config/db.js';
import { projectRowsMetadata } from './metadataProjection.js';
import { messageTextSql, redactionHoldSelectSql, type RedactedReadOptions } from './adminSessions.queries.js';
import { ownerOrgScopeSql } from './organizations.queries.js';
import { withLongQueries } from '../config/dbLongQueries.js';

export type ExportRow = Record<string, unknown>;

// Therapists may export raw content; everyone else gets the redacted column.
// Raw content is nulled by the retention wipe after ~24h, so the raw tier
// falls back to the redacted copy per row (messageTextSql, ai-therapist-234)
// rather than exporting blank messages.
export type ExportContentColumn = 'content' | 'content_redacted';

export interface ExportFilters {
  sessionId: string | null;
  startDate: string | null;
  endDate: string | null;
  crisisOnly: boolean;
}

// Researcher org restriction (caseworker portal C13): when orgId is set,
// limit to sessions owned by that organization's users. Anonymous sessions
// (ts.user_id IS NULL) are irb-study custody and export only for that org,
// the same predicate the list queries and by-id gates apply (ai-therapist-278).
function orgClause(orgId: number | null | undefined, paramIndex: number): string {
  if (orgId === null || orgId === undefined) return '';
  return `
      AND ${ownerOrgScopeSql(`$${paramIndex}`, 'ts.user_id')}`;
}

/** Per-session metadata, no message content. */
async function getMetadataExportUnbounded(f: ExportFilters, orgId?: number | null): Promise<ExportRow[]> {
  const result = await pool.query(
    `
    SELECT
      ts.session_id,
      ts.session_name,
      u.username,
      ts.session_type,
      ts.created_at as session_start,
      ts.ended_at as session_end,
      EXTRACT(EPOCH FROM (ts.ended_at - ts.created_at))/60 as duration_minutes,
      ts.crisis_flagged,
      ts.crisis_severity,
      ts.crisis_risk_score,
      COUNT(m.message_id) as message_count
    FROM therapy_sessions ts
    LEFT JOIN users u ON ts.user_id = u.userid
    LEFT JOIN messages m ON ts.session_id = m.session_id
    WHERE
      ts.is_demo IS NOT TRUE
      AND ($1::VARCHAR IS NULL OR ts.session_id = $1)
      AND ($2::TIMESTAMP IS NULL OR ts.created_at >= $2)
      AND ($3::TIMESTAMP IS NULL OR ts.created_at <= $3)
      AND ($4::BOOLEAN IS FALSE OR ts.crisis_flagged = TRUE)${orgClause(orgId, 5)}
    GROUP BY ts.session_id, ts.session_name, u.username, ts.session_type, ts.created_at, ts.ended_at, ts.crisis_flagged, ts.crisis_severity, ts.crisis_risk_score
    ORDER BY ts.created_at DESC
  `,
    orgId === null || orgId === undefined
      ? [f.sessionId, f.startDate, f.endDate, f.crisisOnly]
      : [f.sessionId, f.startDate, f.endDate, f.crisisOnly, orgId],
  );
  return result.rows;
}

/** The first id of the random range (migration 161). Lower ids were issued in
 *  order by the sequence. */
const FIRST_RANDOM_USERID = 10_000_000;

/** The order research ids are numbered in: accounts with a sequential id by
 *  that id, as always, then accounts with a random id by when they joined. By
 *  id alone, a new random id would land between two others and renumber every
 *  participant after it in the next export. */
const RESEARCH_ID_ORDER = `u.userid >= ${FIRST_RANDOM_USERID},
             CASE WHEN u.userid >= ${FIRST_RANDOM_USERID} THEN u.created_at END, u.userid`;

/** Messages with per-user research IDs in place of identities. */
async function getAnonymizedExportUnbounded(
  f: ExportFilters,
  contentColumn: ExportContentColumn,
  orgId?: number | null,
  opts: RedactedReadOptions = {},
): Promise<ExportRow[]> {
  const verifiedOnly = opts.verifiedOnly === true;
  const result = await pool.query(
    `
    SELECT
      m.message_id as id,
      m.session_id,
      ts.session_name,
      CASE WHEN u.userid IS NULL THEN 'ANON'
           ELSE 'RID_' || LPAD(DENSE_RANK() OVER (ORDER BY ${RESEARCH_ID_ORDER})::TEXT, 3, '0') END as research_id,
      m.role,
      m.message_type,
      ${messageTextSql(contentColumn, 'm', verifiedOnly)} as message,
      ${redactionHoldSelectSql(contentColumn, 'm', verifiedOnly)}
      m.metadata as extras,
      m.created_at
    FROM messages m
    INNER JOIN therapy_sessions ts ON m.session_id = ts.session_id
    LEFT JOIN users u ON ts.user_id = u.userid
    WHERE
      ts.is_demo IS NOT TRUE
      AND ($1::VARCHAR IS NULL OR m.session_id = $1)
      AND ($2::TIMESTAMP IS NULL OR ts.created_at >= $2)
      AND ($3::TIMESTAMP IS NULL OR ts.created_at <= $3)
      AND ($4::BOOLEAN IS FALSE OR ts.crisis_flagged = TRUE)${orgClause(orgId, 5)}
    ORDER BY m.created_at ASC
  `,
    orgId === null || orgId === undefined
      ? [f.sessionId, f.startDate, f.endDate, f.crisisOnly]
      : [f.sessionId, f.startDate, f.endDate, f.crisisOnly, orgId],
  );
  // Redacted content column == a role that may not see raw participant text,
  // so metadata drops to the telemetry allowlist too (ai-therapist-217).
  return contentColumn === 'content_redacted' ? projectRowsMetadata(result.rows) : result.rows;
}

/** Aggregated session statistics bucketed by day/week/month. */
async function getAggregatedExportUnbounded(
  f: ExportFilters,
  aggregationPeriod: string,
  orgId?: number | null,
): Promise<ExportRow[]> {
  const dateFormat = aggregationPeriod === 'day' ? 'YYYY-MM-DD' : aggregationPeriod === 'week' ? 'IYYY-IW' : 'YYYY-MM';
  const result = await pool.query(
    `
    SELECT
      TO_CHAR(ts.created_at, '${dateFormat}') as period,
      COUNT(DISTINCT ts.session_id) as total_sessions,
      COUNT(DISTINCT ts.user_id) as unique_users,
      AVG(EXTRACT(EPOCH FROM (ts.ended_at - ts.created_at))/60) as avg_duration_minutes,
      SUM(CASE WHEN ts.crisis_flagged THEN 1 ELSE 0 END) as crisis_flagged_count,
      AVG(ts.crisis_risk_score) as avg_risk_score,
      COUNT(DISTINCT CASE WHEN ts.session_type = 'realtime' THEN ts.session_id END) as realtime_sessions,
      COUNT(DISTINCT CASE WHEN ts.session_type = 'chat' THEN ts.session_id END) as chat_sessions
    FROM therapy_sessions ts
    WHERE
      ts.is_demo IS NOT TRUE
      AND ($1::TIMESTAMP IS NULL OR ts.created_at >= $1)
      AND ($2::TIMESTAMP IS NULL OR ts.created_at <= $2)
      AND ($3::BOOLEAN IS FALSE OR ts.crisis_flagged = TRUE)${orgClause(orgId, 4)}
    GROUP BY TO_CHAR(ts.created_at, '${dateFormat}')
    ORDER BY period
  `,
    orgId === null || orgId === undefined
      ? [f.startDate, f.endDate, f.crisisOnly]
      : [f.startDate, f.endDate, f.crisisOnly, orgId],
  );
  return result.rows;
}

/** Full message export. A single session skips the session/user joins. */
async function getFullExportUnbounded(
  f: ExportFilters,
  contentColumn: ExportContentColumn,
  orgId?: number | null,
  opts: RedactedReadOptions = {},
): Promise<ExportRow[]> {
  const verifiedOnly = opts.verifiedOnly === true;
  if (f.sessionId) {
    // Org scoping must hold on the single-session fast path too: without the
    // EXISTS guard an org-scoped researcher could export any org's session by
    // naming its id. Same owner-org predicate as orgClause (anonymous sessions
    // are irb-study custody); the $2::int cast types the parameter.
    const result = await pool.query(
      `
      SELECT
        m.message_id as id,
        m.session_id,
        m.role,
        m.message_type,
        ${messageTextSql(contentColumn, 'm', verifiedOnly)} as message,
        ${redactionHoldSelectSql(contentColumn, 'm', verifiedOnly)}
        m.metadata as extras,
        m.created_at
      FROM messages m
      WHERE m.session_id = $1
        AND ($2::int IS NULL OR EXISTS (
          SELECT 1 FROM therapy_sessions ts
          WHERE ts.session_id = m.session_id
            AND ${ownerOrgScopeSql('$2', 'ts.user_id')}))
      ORDER BY m.created_at ASC
    `,
      [f.sessionId, orgId ?? null],
    );
    return contentColumn === 'content_redacted' ? projectRowsMetadata(result.rows) : result.rows;
  }

  const result = await pool.query(
    `
    SELECT
      m.message_id as id,
      m.session_id,
      ts.session_name,
      u.username,
      m.role,
      m.message_type,
      ${messageTextSql(contentColumn, 'm', verifiedOnly)} as message,
      ${redactionHoldSelectSql(contentColumn, 'm', verifiedOnly)}
      m.metadata as extras,
      m.created_at
    FROM messages m
    INNER JOIN therapy_sessions ts ON m.session_id = ts.session_id
    LEFT JOIN users u ON ts.user_id = u.userid
    WHERE
      ts.is_demo IS NOT TRUE
      AND ($1::TIMESTAMP IS NULL OR ts.created_at >= $1)
      AND ($2::TIMESTAMP IS NULL OR ts.created_at <= $2)
      AND ($3::BOOLEAN IS FALSE OR ts.crisis_flagged = TRUE)${orgClause(orgId, 4)}
    ORDER BY m.created_at ASC
  `,
    orgId === null || orgId === undefined
      ? [f.startDate, f.endDate, f.crisisOnly]
      : [f.startDate, f.endDate, f.crisisOnly, orgId],
  );
  return contentColumn === 'content_redacted' ? projectRowsMetadata(result.rows) : result.rows;
}

// Bulk work: these run under the long statement limit instead of the pool's
// default (config/dbLongQueries.ts, ai-therapist-366).
export const getMetadataExport: typeof getMetadataExportUnbounded = (...args) =>
  withLongQueries('researcher_export', () => getMetadataExportUnbounded(...args));

export const getAnonymizedExport: typeof getAnonymizedExportUnbounded = (...args) =>
  withLongQueries('researcher_export', () => getAnonymizedExportUnbounded(...args));

export const getAggregatedExport: typeof getAggregatedExportUnbounded = (...args) =>
  withLongQueries('researcher_export', () => getAggregatedExportUnbounded(...args));

export const getFullExport: typeof getFullExportUnbounded = (...args) =>
  withLongQueries('researcher_export', () => getFullExportUnbounded(...args));

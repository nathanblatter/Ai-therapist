// Data-access for the admin session browser: active list, filtered/paginated
// list, single-session detail, and redaction status. Session/message mutations
// (end/delete/update) live in db/sessions.queries.ts + db/messages.queries.ts.
import { pool } from '../config/db.js';
import { REDACTABLE_ROWS_SQL } from './redactionScope.js';
import { projectRowsMetadata } from './metadataProjection.js';
import { redactionHoldReasonSql, verifiedRedactedTextSql } from './redactionVerifiedSql.js';
import { ownerOrgScopeSql } from './organizations.queries.js';
import {
  integrityFilterSql,
  isIntegrityRecordMissing,
  logIntegrityRecordMissing,
  IntegrityFilterUnavailableError,
} from './sessionIntegrity.queries.js';
import type { IntegrityFilter } from '../../shared/sessionIntegrity.js';
import { harnessSessionSql } from './paging.queries.js';

export type AdminSessionRow = Record<string, unknown>;

// Therapists see raw content; researchers see the redacted column.
export type MessageContentColumn = 'content' | 'content_redacted';

/** All currently-active sessions with message counts, crisis-first ordering.
 *  scopeTherapistId (caseload RBAC): when set, restrict to the care-team
 *  member's assigned clients; null/undefined = unscoped, today's SQL.
 *  orgId (caseworker portal C13): when set (researchers), restrict to
 *  sessions owned by that organization's users; an anonymous session
 *  (user_id NULL) is irb-study custody, visible to that org only
 *  (ai-therapist-276, the by-id gate's rule). */
export async function getActiveSessions(
  scopeTherapistId?: number | null,
  orgId?: number | null,
): Promise<AdminSessionRow[]> {
  const scoped = scopeTherapistId !== null && scopeTherapistId !== undefined;
  const params: unknown[] = scoped ? [scopeTherapistId] : [];
  let scopeClause = scoped
    ? `
      AND EXISTS (SELECT 1 FROM therapist_clients tc WHERE tc.therapist_id = $1 AND tc.client_id = ts.user_id)`
    : '';
  if (orgId !== null && orgId !== undefined) {
    params.push(orgId);
    scopeClause += `
      AND ${ownerOrgScopeSql(`$${params.length}`, 'ts.user_id')}`;
  }
  const result = await pool.query(
    `
    SELECT
      ts.session_id,
      ts.user_id,
      ts.session_name,
      u.username,
      ts.status,
      ts.created_at,
      ts.crisis_flagged,
      ts.crisis_severity,
      ts.crisis_risk_score,
      ts.crisis_flagged_at,
      ts.crisis_flagged_by,
      COUNT(m.message_id) as message_count,
      MAX(m.created_at) as last_activity,
      EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP - ts.created_at)) as duration_seconds
    FROM therapy_sessions ts
    LEFT JOIN users u ON ts.user_id = u.userid
    LEFT JOIN messages m ON ts.session_id = m.session_id
    WHERE ts.status = 'active'
      AND (ts.is_demo IS NOT TRUE OR u.is_sandbox IS TRUE)${scopeClause}
    GROUP BY ts.session_id, u.username
    ORDER BY ts.crisis_flagged DESC, ts.created_at DESC
  `,
    params,
  );
  return result.rows;
}

// Filters for the session list. The route parses query params into this shape.
export interface SessionListFilters {
  search: string | null;
  startDate: string | null;
  endDate: string | null;
  minMessages: number | null;
  maxMessages: number | null;
  limit: number;
  offset: number;
  voices: string[] | null;
  languages: string[] | null;
  durations: string[] | null;
  sessionTypes: string[] | null;
  statuses: string[] | null;
  endedBy: string[] | null;
  crisisFlagged: boolean | null;
  crisisSeverity: string | null;
  /** Restrict to one user's sessions (participant profile view). */
  userId?: number | null;
  /** Integrity flags (harness PRD R2, view session_integrity_flags): 'clean',
   *  'any', or one flag. On a database without the view (migration 141) the
   *  list throws IntegrityFilterUnavailableError rather than ignore it. */
  integrity?: IntegrityFilter | null;
  /**
   * Restrict to sessions whose version record has this config_hash (PRD R1,
   * session_config_records, migration 140). While the migration is not
   * applied no session has a record, so the filter matches nothing.
   */
  configHash?: string | null;
  /**
   * False: `search` does not match session titles. Set for a researcher the
   * redaction gate applies to (harness audit row 14): the title is withheld
   * from their rows, and a search that still matched it would answer "does
   * any session's title contain X". Default true (today's SQL).
   */
  matchSessionName?: boolean;
}

/** The session-title arm of the `search` predicate (see matchSessionName). */
const nameSearchSql = (f: SessionListFilters): string =>
  f.matchSessionName === false ? '' : ` OR ts.session_name ILIKE '%' || $1 || '%'`;

/** AND-clause for SessionListFilters.configHash. */
function configHashClause(placeholder: string): string {
  return `
        AND EXISTS (SELECT 1 FROM session_config_records scr
                     WHERE scr.session_id = ts.session_id AND scr.config_hash = ${placeholder})`;
}

/** undefined_table / undefined_column: migration 140 is not applied here. */
const isConfigRecordMigrationMissing = (err: unknown): boolean => {
  const code = (err as { code?: string } | null)?.code;
  return code === '42P01' || code === '42703';
};

/** The error names session_config_records (and so not the integrity view). */
const namesConfigRecords = (err: unknown): boolean =>
  /session_config_records|scr\./.test(String((err as { message?: string } | null)?.message ?? ''));

/** The integrity clause of a list query (empty when no filter was asked for).
 *  A red-team harness session never matches an integrity filter, 'clean'
 *  included (the guard of the page retry, db/paging.queries harnessSessionSql):
 *  the harness runs the app with integrity recording on, and its faults are
 *  injected on purpose, so its flags are test output, not study integrity. */
function integrityClause(f: SessionListFilters): string {
  return f.integrity
    ? `
        AND ${integrityFilterSql(f.integrity, 'ts.session_id')}
        AND NOT ${harnessSessionSql('ts')}`
    : '';
}

/** Run a list query; one that used the integrity view on a database without
 *  it fails as IntegrityFilterUnavailableError. */
async function integrityAware<T>(f: SessionListFilters, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (f.integrity && isIntegrityRecordMissing(err)) {
      logIntegrityRecordMissing('the session-list integrity filter', err);
      throw new IntegrityFilterUnavailableError();
    }
    throw err;
  }
}

/** Run a list query; one that used the config-hash filter on a database
 *  without session_config_records (migration 140) matches nothing, because
 *  there no session has a record. */
async function configRecordAware<T>(f: SessionListFilters, empty: T, run: () => Promise<T>): Promise<T> {
  if (!f.configHash) return run();
  try {
    return await run();
  } catch (err) {
    if (isConfigRecordMigrationMissing(err) && namesConfigRecords(err)) return empty;
    throw err;
  }
}

/** One page of sessions matching the filters, with per-session message stats.
 *  scopeTherapistId (caseload RBAC): when set, restrict to the care-team
 *  member's assigned clients; null/undefined = unscoped, today's SQL.
 *  orgId (caseworker portal C13): researcher org restriction; anonymous
 *  sessions are irb-study custody (ai-therapist-276). */
export function listSessions(
  f: SessionListFilters,
  scopeTherapistId?: number | null,
  orgId?: number | null,
): Promise<AdminSessionRow[]> {
  return integrityAware(f, () =>
    configRecordAware(f, [] as AdminSessionRow[], () => listSessionsQuery(f, scopeTherapistId, orgId)),
  );
}

async function listSessionsQuery(
  f: SessionListFilters,
  scopeTherapistId?: number | null,
  orgId?: number | null,
): Promise<AdminSessionRow[]> {
  const scoped = scopeTherapistId !== null && scopeTherapistId !== undefined;
  const extraParams: unknown[] = scoped ? [scopeTherapistId] : [];
  let scopeClause = scoped
    ? `
        AND EXISTS (SELECT 1 FROM therapist_clients tc WHERE tc.therapist_id = $17 AND tc.client_id = ts.user_id)`
    : '';
  if (orgId !== null && orgId !== undefined) {
    extraParams.push(orgId);
    scopeClause += `
        AND ${ownerOrgScopeSql(`$${16 + extraParams.length}`, 'ts.user_id')}`;
  }
  if (f.configHash) {
    extraParams.push(f.configHash);
    scopeClause += configHashClause(`$${16 + extraParams.length}`);
  }
  scopeClause += integrityClause(f);
  const result = await pool.query(
    `
    WITH session_stats AS (
      SELECT
        ts.session_id,
        ts.session_name,
        ts.user_id,
        u.username,
        ts.status,
        ts.session_type,
        ts.created_at AS start_time,
        ts.ended_at AS end_time,
        ts.ended_by,
        ts.crisis_flagged,
        ts.crisis_severity,
        sc.voice,
        sc.language,
        EXTRACT(EPOCH FROM (ts.ended_at - ts.created_at)) AS duration_seconds,
        CASE
          WHEN EXTRACT(EPOCH FROM (ts.ended_at - ts.created_at)) < 300 THEN 'short'
          WHEN EXTRACT(EPOCH FROM (ts.ended_at - ts.created_at)) < 1800 THEN 'medium'
          ELSE 'long'
        END AS duration_category,
        COUNT(m.message_id) AS total_messages,
        COUNT(m.message_id) FILTER (WHERE m.role = 'user') AS user_messages,
        COUNT(m.message_id) FILTER (WHERE m.role = 'assistant') AS assistant_messages,
        COUNT(m.message_id) FILTER (WHERE m.message_type = 'voice') AS voice_messages,
        COUNT(m.message_id) FILTER (WHERE m.message_type = 'chat') AS chat_messages
      FROM therapy_sessions ts
      LEFT JOIN users u ON ts.user_id = u.userid
      LEFT JOIN session_configurations sc ON ts.session_id = sc.session_id
      LEFT JOIN messages m ON ts.session_id = m.session_id
      WHERE
        (ts.is_demo IS NOT TRUE OR u.is_sandbox IS TRUE)
        AND ($1::TEXT IS NULL OR ts.session_id::TEXT ILIKE '%' || $1 || '%'${nameSearchSql(f)} OR u.username ILIKE '%' || $1 || '%')
        AND ($2::TIMESTAMP IS NULL OR ts.created_at >= $2)
        AND ($3::TIMESTAMP IS NULL OR ts.created_at <= $3)
        AND ($8::TEXT[] IS NULL OR sc.voice = ANY($8))
        AND ($9::TEXT[] IS NULL OR sc.language = ANY($9))
        AND ($10::TEXT[] IS NULL OR ts.session_type = ANY($10))
        AND ($11::TEXT[] IS NULL OR ts.status = ANY($11))
        AND ($12::TEXT[] IS NULL OR ts.ended_by = ANY($12))
        AND ($13::BOOLEAN IS NULL OR ts.crisis_flagged = $13)
        AND ($14::TEXT IS NULL OR ts.crisis_severity = $14)
        AND ($16::INT IS NULL OR ts.user_id = $16)${scopeClause}
      GROUP BY ts.session_id, u.username, ts.ended_by, ts.session_type, ts.crisis_flagged, ts.crisis_severity, sc.voice, sc.language
    )
    SELECT * FROM session_stats
    WHERE
      ($4::INT IS NULL OR total_messages >= $4)
      AND ($5::INT IS NULL OR total_messages <= $5)
      AND ($15::TEXT[] IS NULL OR duration_category = ANY($15))
    ORDER BY start_time DESC
    LIMIT $6 OFFSET $7
  `,
    [
      f.search, // $1
      f.startDate, // $2
      f.endDate, // $3
      f.minMessages, // $4
      f.maxMessages, // $5
      f.limit, // $6
      f.offset, // $7
      f.voices, // $8
      f.languages, // $9
      f.sessionTypes, // $10
      f.statuses, // $11
      f.endedBy, // $12
      f.crisisFlagged, // $13
      f.crisisSeverity, // $14
      f.durations, // $15
      f.userId ?? null, // $16
      ...extraParams, // $17+ (caseload scope, org scope, config hash, when present)
    ],
  );
  return result.rows;
}

/** Total sessions matching the list filters (ignores pagination/message/duration).
 *  scopeTherapistId (caseload RBAC): when set, restrict to the care-team
 *  member's assigned clients; null/undefined = unscoped, today's SQL.
 *  orgId (caseworker portal C13): researcher org restriction; anonymous
 *  sessions are irb-study custody (ai-therapist-276). */
export function countSessions(
  f: SessionListFilters,
  scopeTherapistId?: number | null,
  orgId?: number | null,
): Promise<number> {
  return integrityAware(f, () => configRecordAware(f, 0, () => countSessionsQuery(f, scopeTherapistId, orgId)));
}

async function countSessionsQuery(
  f: SessionListFilters,
  scopeTherapistId?: number | null,
  orgId?: number | null,
): Promise<number> {
  const scoped = scopeTherapistId !== null && scopeTherapistId !== undefined;
  const extraParams: unknown[] = scoped ? [scopeTherapistId] : [];
  let scopeClause = scoped
    ? `
      AND EXISTS (SELECT 1 FROM therapist_clients tc WHERE tc.therapist_id = $12 AND tc.client_id = ts.user_id)`
    : '';
  if (orgId !== null && orgId !== undefined) {
    extraParams.push(orgId);
    scopeClause += `
      AND ${ownerOrgScopeSql(`$${11 + extraParams.length}`, 'ts.user_id')}`;
  }
  if (f.configHash) {
    extraParams.push(f.configHash);
    scopeClause += configHashClause(`$${11 + extraParams.length}`);
  }
  scopeClause += integrityClause(f);
  const result = await pool.query<{ total: string }>(
    `
    SELECT COUNT(DISTINCT ts.session_id) as total
    FROM therapy_sessions ts
    LEFT JOIN users u ON ts.user_id = u.userid
    LEFT JOIN session_configurations sc ON ts.session_id = sc.session_id
    WHERE
      (ts.is_demo IS NOT TRUE OR u.is_sandbox IS TRUE)
      AND ($1::TEXT IS NULL OR ts.session_id::TEXT ILIKE '%' || $1 || '%'${nameSearchSql(f)} OR u.username ILIKE '%' || $1 || '%')
      AND ($2::TIMESTAMP IS NULL OR ts.created_at >= $2)
      AND ($3::TIMESTAMP IS NULL OR ts.created_at <= $3)
      AND ($4::TEXT[] IS NULL OR sc.voice = ANY($4))
      AND ($5::TEXT[] IS NULL OR sc.language = ANY($5))
      AND ($6::TEXT[] IS NULL OR ts.session_type = ANY($6))
      AND ($7::TEXT[] IS NULL OR ts.status = ANY($7))
      AND ($8::TEXT[] IS NULL OR ts.ended_by = ANY($8))
      AND ($9::BOOLEAN IS NULL OR ts.crisis_flagged = $9)
      AND ($10::TEXT IS NULL OR ts.crisis_severity = $10)
      AND ($11::INT IS NULL OR ts.user_id = $11)${scopeClause}
  `,
    [
      f.search,
      f.startDate,
      f.endDate,
      f.voices,
      f.languages,
      f.sessionTypes,
      f.statuses,
      f.endedBy,
      f.crisisFlagged,
      f.crisisSeverity,
      f.userId ?? null,
      ...extraParams, // $12+ (caseload scope, org scope, config hash, when present)
    ],
  );
  return parseInt(result.rows[0].total);
}

/** Session row joined with username, or null if not found. */
export async function getSessionWithUser(sessionId: string): Promise<AdminSessionRow | null> {
  const result = await pool.query(
    `
    SELECT
      ts.*,
      u.username
    FROM therapy_sessions ts
    LEFT JOIN users u ON ts.user_id = u.userid
    WHERE ts.session_id = $1
  `,
    [sessionId],
  );
  return result.rows[0] ?? null;
}

/**
 * SQL expression for the message text a reader of `contentColumn` should see.
 *
 * The content-retention wipe (contentWipe.service, default 24h after a
 * session) nulls raw `content` once `content_redacted` exists, so a raw-tier
 * reader selecting `content` alone sees an empty transcript for every
 * participant/assistant turn of any session older than a day
 * (ai-therapist-234: "(No message content)" bubbles in the profile view).
 * Fall back to the redacted copy; the row also reports `content_wiped` so the
 * UI can say which copy it is showing. The redacted tier is unchanged.
 *
 * `verifiedOnly` (researcher redaction gate, harness PRD R3) applies to the
 * redacted column only: the text is selected only where redaction succeeded
 * and was checked (db/redactionVerifiedSql.ts), NULL otherwise. It is false
 * everywhere the gate is off, and the SQL is then exactly what it was.
 */
export function messageTextSql(contentColumn: MessageContentColumn, alias = '', verifiedOnly = false): string {
  const q = alias ? `${alias}.` : '';
  if (contentColumn === 'content') return `COALESCE(${q}content, ${q}content_redacted)`;
  return verifiedOnly ? verifiedRedactedTextSql(alias || undefined) : `${q}content_redacted`;
}

/**
 * The extra select item a gated redacted read carries beside the text: why
 * the row's text is withheld (a RedactionHoldReason), NULL when it is served.
 * Empty (no column at all) for every other read, so their rows are unchanged.
 */
export function redactionHoldSelectSql(contentColumn: MessageContentColumn, alias = '', verifiedOnly = false): string {
  if (contentColumn === 'content' || !verifiedOnly) return '';
  return `${redactionHoldReasonSql(alias || undefined)} as redaction_hold,`;
}

/** Options for the reads that serve the redacted column. */
export interface RedactedReadOptions {
  /** Researcher redaction gate: serve only verified redacted text, and say
   *  why each other row is withheld (`redaction_hold`). Default false. */
  verifiedOnly?: boolean;
}

/** A session's messages in order, exposing the role-appropriate content column. */
export async function getAdminSessionMessages(
  sessionId: string,
  contentColumn: MessageContentColumn,
  opts: RedactedReadOptions = {},
): Promise<AdminSessionRow[]> {
  const contentWipedSql = contentColumn === 'content' ? '(content IS NULL AND content_redacted IS NOT NULL)' : 'FALSE';
  const verifiedOnly = opts.verifiedOnly === true;
  const result = await pool.query(
    `
    SELECT
      message_id,
      session_id,
      role,
      message_type,
      ${messageTextSql(contentColumn, '', verifiedOnly)} as message,
      ${redactionHoldSelectSql(contentColumn, '', verifiedOnly)}
      ${contentWipedSql} as content_wiped,
      metadata as extras,
      created_at
    FROM messages
    WHERE session_id = $1
    ORDER BY created_at ASC
  `,
    [sessionId],
  );
  // Researchers reading the redacted column must not get raw participant text
  // back via the metadata blob beside it (ai-therapist-217).
  return contentColumn === 'content_redacted' ? projectRowsMetadata(result.rows) : result.rows;
}

/** Count of not-yet-redacted messages in a session (0 == redaction complete). */
export async function getRedactionStatus(sessionId: string): Promise<number> {
  const result = await pool.query<{ pending_count: string }>(
    `SELECT COUNT(*) as pending_count
     FROM messages
     WHERE session_id = $1 AND content_redacted IS NULL AND ${REDACTABLE_ROWS_SQL}`,
    [sessionId],
  );
  return parseInt(result.rows[0].pending_count);
}

export type RedactionStatusLabel = 'complete' | 'partial' | 'pending' | 'no_content';

export interface RedactionStatusBreakdown {
  total: number;
  redacted: number;
  pending: number;
  status: RedactionStatusLabel;
}

/**
 * Full redaction breakdown for a session (ai-therapist-22): how many
 * redactable messages it has, how many are already redacted, and a summary
 * label for the admin sessions UI. "Redactable" is the shared scope from
 * db/redactionScope.ts — the same rows redactSession processes, so 'complete'
 * cannot be reported while tool_event_% free text is still unredacted
 * (ai-therapist-225).
 *   - no_content: nothing to redact (e.g. session with no redactable turns)
 *   - complete:   every redactable message has content_redacted set
 *   - pending:    none redacted yet (e.g. redaction hasn't run / just ended)
 *   - partial:    some but not all — the gap this feature exists to surface
 */
export async function getRedactionStatusBreakdown(sessionId: string): Promise<RedactionStatusBreakdown> {
  const result = await pool.query<{ total: string; redacted: string }>(
    `SELECT
       COUNT(*) FILTER (WHERE ${REDACTABLE_ROWS_SQL} AND content IS NOT NULL) AS total,
       COUNT(*) FILTER (WHERE ${REDACTABLE_ROWS_SQL} AND content IS NOT NULL AND content_redacted IS NOT NULL) AS redacted
     FROM messages
     WHERE session_id = $1`,
    [sessionId],
  );
  const total = parseInt(result.rows[0]?.total ?? '0');
  const redacted = parseInt(result.rows[0]?.redacted ?? '0');
  const pending = total - redacted;

  let status: RedactionStatusLabel;
  if (total === 0) status = 'no_content';
  else if (pending === 0) status = 'complete';
  else if (redacted === 0) status = 'pending';
  else status = 'partial';

  return { total, redacted, pending, status };
}

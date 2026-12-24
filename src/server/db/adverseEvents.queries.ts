// Data-access for IRB adverse-event reports (ai-therapist-95). Rows are
// self-contained snapshots (timeline + redacted excerpt copied in at draft
// time) so they survive content wipes / session deletion. Lifecycle is
// draft -> submitted -> closed, enforced with WHERE-clause transition guards.
import { pool } from '../config/db.js';
import { harnessSessionSql } from './paging.queries.js';
import { AE_DRAFT_RETRY_CONFIG_KEY } from '../utils/aeDraftRetryConfig.js';

export interface AdverseEventTimelineEntry {
  at: string | null;
  kind: string;
  detail: string;
}
export interface AdverseEventActionEntry {
  at: string | null;
  action: string;
  by: string | null;
}

export interface AdverseEventRow {
  report_id: number;
  session_id: string | null;
  crisis_event_id: number | null;
  user_id: number | null;
  /** Owning organization (migration 108). NULL = unattributed, in irb-study custody. */
  organization_id: number | null;
  session_ref: string;
  participant_ref: string | null;
  occurred_at: Date;
  severity: 'low' | 'medium' | 'high';
  trigger_source: 'auto_crisis_flag' | 'manual' | 'auto_eligibility' | 'auto_survey';
  category: 'crisis' | 'eligibility_violation' | 'survey_report';
  summary: string;
  timeline: AdverseEventTimelineEntry[];
  transcript_excerpt: string | null;
  actions_taken: AdverseEventActionEntry[];
  status: 'draft' | 'submitted' | 'closed';
  due_at: Date;
  submitted_by: string | null;
  submitted_at: Date | null;
  closed_by: string | null;
  closed_at: Date | null;
  created_by: string;
  created_at: Date;
  updated_at: Date;
}

export interface AdverseEventRowWithFlags extends AdverseEventRow {
  overdue: boolean;
}

export interface InsertAdverseEventDraftInput {
  sessionId: string | null;
  crisisEventId: number | null;
  userId: number | null;
  /** Owning org. When omitted/null it is resolved from the participant's
   *  users.organization_id at insert time; stays NULL for anonymous rows. */
  organizationId?: number | null;
  sessionRef: string;
  participantRef: string | null;
  occurredAt: Date;
  severity: 'low' | 'medium' | 'high';
  triggerSource: 'auto_crisis_flag' | 'manual' | 'auto_eligibility' | 'auto_survey';
  /** Defaults to 'crisis' when omitted (back-compat with the crisis assembler). */
  category?: 'crisis' | 'eligibility_violation' | 'survey_report';
  summary: string;
  timeline: AdverseEventTimelineEntry[];
  transcriptExcerpt: string | null;
  actionsTaken: AdverseEventActionEntry[];
  dueAt: Date;
  createdBy: string;
}

/**
 * Insert an AE draft. Idempotent DO NOTHING on the relevant partial unique
 * index: per crisis_event_id for the crisis path, per session_id for the
 * auto_eligibility path (migration 054). Returns the new report_id, or null
 * when a matching draft already exists.
 *
 * organization_id (migration 108) is stamped in SQL: the explicit
 * organizationId when given, else the participant's users.organization_id,
 * else NULL (anonymous session) — so every producer scopes correctly without
 * resolving the org itself.
 */
export async function insertAdverseEventDraft(input: InsertAdverseEventDraftInput): Promise<number | null> {
  const category = input.category ?? 'crisis';
  // The two auto paths key on different partial unique indexes, so the
  // ON CONFLICT target must match the row being inserted.
  const conflictClause =
    input.triggerSource === 'auto_eligibility'
      ? `ON CONFLICT (session_id) WHERE trigger_source = 'auto_eligibility' DO NOTHING`
      : input.triggerSource === 'auto_survey'
        ? `ON CONFLICT (session_ref) WHERE trigger_source = 'auto_survey' DO NOTHING`
        : `ON CONFLICT (crisis_event_id) WHERE crisis_event_id IS NOT NULL DO NOTHING`;
  const result = await pool.query<{ report_id: number }>(
    `INSERT INTO adverse_event_reports
       (session_id, crisis_event_id, user_id, session_ref, participant_ref, occurred_at,
        severity, trigger_source, category, summary, timeline, transcript_excerpt, actions_taken,
        due_at, created_by, organization_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13::jsonb, $14, $15,
             COALESCE($16::int, (SELECT organization_id FROM users WHERE userid = $3)))
     ${conflictClause}
     RETURNING report_id`,
    [
      input.sessionId,
      input.crisisEventId,
      input.userId,
      input.sessionRef,
      input.participantRef,
      input.occurredAt,
      input.severity,
      input.triggerSource,
      category,
      input.summary,
      JSON.stringify(input.timeline),
      input.transcriptExcerpt,
      JSON.stringify(input.actionsTaken),
      input.dueAt,
      input.createdBy,
      input.organizationId ?? null,
    ],
  );
  return result.rows[0]?.report_id ?? null;
}

// ---- automatic drafts that were never written (ai-therapist-513) ------------

/** The row as stored, or null when there is none. Throws when it cannot be read. */
export async function getAeDraftRetryConfig(): Promise<{ value: unknown; updatedAt: Date | null } | null> {
  const result = await pool.query<{ value: unknown; updated_at: Date | null }>(
    `SELECT config_value AS value, updated_at::timestamptz AS updated_at FROM system_config WHERE config_key = $1`,
    [AE_DRAFT_RETRY_CONFIG_KEY],
  );
  const row = result.rows[0];
  return row ? { value: row.value, updatedAt: row.updated_at } : null;
}

export interface MissingCrisisDraft {
  eventId: number;
  sessionId: string;
  flaggedAt: Date;
  /** The participant's organization; null for an anonymous session. */
  organizationId: number | null;
  /** Written by recordRecoveryDisclosure: owed a draft only when its incident
   *  had none (incidentHasCrisisAdverseEvent with `asOf`). */
  recoveryDisclosure: boolean;
}

/** A crisis event the flagging code drafts a report for: a HIGH flag on a
 *  session. The automatic stamp on a session that continues a cut one is not
 *  a new event (the report belongs to the session of the disclosure). */
const draftableFlagSql = (ce: string): string =>
  `(${ce}.origin = 'session' AND ${ce}.event_type = 'flagged' AND ${ce}.severity = 'high'
          AND NOT COALESCE(${ce}.risk_factors @> '["recovery_continuation"]'::jsonb, FALSE))`;

/**
 * High flags raised at or after `since`, and more than `graceSeconds` ago,
 * that have no adverse-event report. Oldest first, at most `limit`. Never a
 * demo, sandbox or red-team harness session. A flag that a report filed BY
 * HAND covers (one for the same session, filed after the flag) is listed only
 * with `filedByHand`, and then only those are. `eventIds` limits it to them.
 *
 * A flag has its report when one names its event. Before ai-therapist-513 a
 * draft named the session's latest event of ANY kind, so one that names a
 * later event that is not itself such a flag (an unflag, a score change)
 * belongs to the flag just before that event.
 */
export async function getMissingCrisisDrafts(input: {
  since: Date;
  graceSeconds: number;
  limit: number;
  filedByHand?: boolean;
  eventIds?: number[];
}): Promise<MissingCrisisDraft[]> {
  const result = await pool.query<{
    event_id: string | number;
    session_id: string;
    created_at: Date;
    organization_id: number | null;
    recovery_disclosure: boolean;
  }>(
    `SELECT ce.event_id, ce.session_id, ce.created_at, u.organization_id,
            (ce.previous_severity IS NOT NULL
              AND EXISTS (SELECT 1 FROM crisis_events st
                           WHERE st.session_id = ce.session_id AND st.event_type = 'flagged'
                             AND st.risk_factors @> '["recovery_continuation"]'::jsonb)) AS recovery_disclosure
       FROM crisis_events ce
       JOIN therapy_sessions ts ON ts.session_id = ce.session_id
       LEFT JOIN users u ON u.userid = ts.user_id
      WHERE ${draftableFlagSql('ce')}
        AND ce.created_at >= $1::timestamptz
        AND ce.created_at < now() - make_interval(secs => $2)
        AND ts.is_demo IS NOT TRUE
        AND u.is_sandbox IS NOT TRUE
        AND u.role IS DISTINCT FROM 'demo'
        AND NOT ${harnessSessionSql('ts')}
        AND NOT EXISTS (SELECT 1 FROM adverse_event_reports r WHERE r.crisis_event_id = ce.event_id)
        AND ($5::bigint[] IS NULL OR ce.event_id = ANY($5))
        AND $4 = EXISTS (SELECT 1 FROM adverse_event_reports r
                         WHERE r.session_id = ce.session_id AND r.trigger_source = 'manual'
                           AND r.created_at >= ce.created_at)
        AND NOT EXISTS (
          SELECT 1 FROM adverse_event_reports r
            JOIN crisis_events named ON named.event_id = r.crisis_event_id
           WHERE r.session_id = ce.session_id
             AND r.trigger_source = 'auto_crisis_flag'
             AND named.event_id > ce.event_id
             AND NOT ${draftableFlagSql('named')}
             AND NOT EXISTS (SELECT 1 FROM crisis_events mid
                              WHERE mid.session_id = ce.session_id
                                AND mid.event_id > ce.event_id AND mid.event_id < named.event_id
                                AND ${draftableFlagSql('mid')}))
      ORDER BY ce.event_id
      LIMIT $3`,
    [input.since, input.graceSeconds, input.limit, input.filedByHand ?? false, input.eventIds ?? null],
  );
  return result.rows.map((row) => ({
    eventId: Number(row.event_id),
    sessionId: row.session_id,
    flaggedAt: new Date(row.created_at),
    organizationId: row.organization_id,
    recoveryDisclosure: row.recovery_disclosure,
  }));
}

/**
 * Read scope for the register (ai-therapist-228). Every read path takes one;
 * there is no unscoped read.
 *   - orgId: the caller's organization. Rows with organization_id = orgId are
 *     visible; rows with organization_id IS NULL (unattributed) are visible
 *     only when orgId is the irb-study org.
 *   - careTeam: null for researchers (org-wide). A therapist additionally
 *     sees only rows whose participant is on their caseload, or that they
 *     filed themselves. A caseworker sees only rows they filed (spec s10
 *     item 6), still within their org.
 */
export interface AdverseEventScope {
  orgId: number;
  careTeam: { role: 'therapist' | 'caseworker'; memberId: number; username: string } | null;
}

/** Build the WHERE fragment (without a leading AND) + params for a scope.
 *  `offset` is the number of params already bound before these. */
export function adverseEventScopeClause(scope: AdverseEventScope, offset = 0): { sql: string; params: unknown[] } {
  const params: unknown[] = [scope.orgId];
  const orgParam = `$${offset + 1}`;
  const parts = [
    `(organization_id = ${orgParam}
      OR (organization_id IS NULL AND ${orgParam} = (SELECT org_id FROM organizations WHERE slug = 'irb-study')))`,
  ];
  if (scope.careTeam) {
    params.push(scope.careTeam.username);
    const userParam = `$${offset + params.length}`;
    if (scope.careTeam.role === 'caseworker') {
      parts.push(`created_by = ${userParam}`);
    } else {
      params.push(scope.careTeam.memberId);
      const memberParam = `$${offset + params.length}`;
      parts.push(`(created_by = ${userParam}
        OR (user_id IS NOT NULL AND EXISTS (
          SELECT 1 FROM therapist_clients tc
          WHERE tc.therapist_id = ${memberParam} AND tc.client_id = adverse_event_reports.user_id)))`);
    }
  }
  return { sql: parts.join(' AND '), params };
}

const OVERDUE_EXPR = `(status = 'draft' AND due_at < CURRENT_TIMESTAMP)`;

/** List reports visible to `scope` (optionally filtered by status),
 *  newest-occurred first, with a computed `overdue` flag. */
export async function listAdverseEvents(
  filter: { status?: string | null },
  scope: AdverseEventScope,
): Promise<AdverseEventRowWithFlags[]> {
  const status = filter.status && filter.status !== 'all' ? filter.status : null;
  const scoped = adverseEventScopeClause(scope, 1);
  const result = await pool.query<AdverseEventRowWithFlags>(
    `SELECT *, ${OVERDUE_EXPR} AS overdue
     FROM adverse_event_reports
     WHERE ($1::text IS NULL OR status = $1)
       AND ${scoped.sql}
     ORDER BY occurred_at DESC`,
    [status, ...scoped.params],
  );
  return result.rows;
}

export interface AdverseEventCounts {
  draft: number;
  submitted: number;
  overdue: number;
  due_soon: number;
}

/** Dashboard counts over the rows visible to `scope`. due_soon = draft due
 *  within 48h (and not already overdue). */
export async function getAdverseEventCounts(scope: AdverseEventScope): Promise<AdverseEventCounts> {
  const scoped = adverseEventScopeClause(scope);
  const result = await pool.query<AdverseEventCounts>(
    `SELECT
       COUNT(*) FILTER (WHERE status = 'draft')::int AS draft,
       COUNT(*) FILTER (WHERE status = 'submitted')::int AS submitted,
       COUNT(*) FILTER (WHERE status = 'draft' AND due_at < CURRENT_TIMESTAMP)::int AS overdue,
       COUNT(*) FILTER (WHERE status = 'draft' AND due_at >= CURRENT_TIMESTAMP
                          AND due_at < CURRENT_TIMESTAMP + INTERVAL '48 hours')::int AS due_soon
     FROM adverse_event_reports
     WHERE ${scoped.sql}`,
    scoped.params,
  );
  return result.rows[0];
}

/** One report by id, or null when it does not exist OR is outside `scope`
 *  (callers map both to 404 so cross-org existence is never confirmable). */
export async function getAdverseEventById(
  id: number,
  scope: AdverseEventScope,
): Promise<AdverseEventRowWithFlags | null> {
  const scoped = adverseEventScopeClause(scope, 1);
  const result = await pool.query<AdverseEventRowWithFlags>(
    `SELECT *, ${OVERDUE_EXPR} AS overdue
     FROM adverse_event_reports
     WHERE report_id = $1 AND ${scoped.sql}`,
    [id, ...scoped.params],
  );
  return result.rows[0] ?? null;
}

export interface UpdateAdverseEventFields {
  summary?: string;
  transcript_excerpt?: string | null;
  actions_taken?: AdverseEventActionEntry[];
  timeline?: AdverseEventTimelineEntry[];
  due_at?: Date;
  severity?: 'low' | 'medium' | 'high';
}

/** Edit an AE draft. Only mutates rows still in 'draft'. Returns false if the row
 *  doesn't exist, isn't a draft, or no editable fields were supplied. */
export async function updateAdverseEventDraft(id: number, fields: UpdateAdverseEventFields): Promise<boolean> {
  const sets: string[] = [];
  const params: unknown[] = [];
  const add = (col: string, val: unknown, cast = '') => {
    params.push(val);
    sets.push(`${col} = $${params.length}${cast}`);
  };
  if (fields.summary !== undefined) add('summary', fields.summary);
  if (fields.transcript_excerpt !== undefined) add('transcript_excerpt', fields.transcript_excerpt);
  if (fields.actions_taken !== undefined) add('actions_taken', JSON.stringify(fields.actions_taken), '::jsonb');
  if (fields.timeline !== undefined) add('timeline', JSON.stringify(fields.timeline), '::jsonb');
  if (fields.due_at !== undefined) add('due_at', fields.due_at);
  if (fields.severity !== undefined) add('severity', fields.severity);
  if (sets.length === 0) return false;

  params.push(id);
  const result = await pool.query(
    `UPDATE adverse_event_reports
     SET ${sets.join(', ')}, updated_at = CURRENT_TIMESTAMP
     WHERE report_id = $${params.length} AND status = 'draft'`,
    params,
  );
  return (result.rowCount ?? 0) > 0;
}

/** draft -> submitted (sign-off). Only from 'draft'. */
export async function submitAdverseEvent(id: number, submittedBy: string): Promise<boolean> {
  const result = await pool.query(
    `UPDATE adverse_event_reports
     SET status = 'submitted', submitted_by = $2, submitted_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
     WHERE report_id = $1 AND status = 'draft'`,
    [id, submittedBy],
  );
  return (result.rowCount ?? 0) > 0;
}

/** submitted -> closed. Only from 'submitted'. */
export async function closeAdverseEvent(id: number, closedBy: string): Promise<boolean> {
  const result = await pool.query(
    `UPDATE adverse_event_reports
     SET status = 'closed', closed_by = $2, closed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
     WHERE report_id = $1 AND status = 'submitted'`,
    [id, closedBy],
  );
  return (result.rowCount ?? 0) > 0;
}

/** submitted -> draft (pre-close corrections). Clears the sign-off stamp. */
export async function reopenAdverseEvent(id: number): Promise<boolean> {
  const result = await pool.query(
    `UPDATE adverse_event_reports
     SET status = 'draft', submitted_by = NULL, submitted_at = NULL, updated_at = CURRENT_TIMESTAMP
     WHERE report_id = $1 AND status = 'submitted'`,
    [id],
  );
  return (result.rowCount ?? 0) > 0;
}

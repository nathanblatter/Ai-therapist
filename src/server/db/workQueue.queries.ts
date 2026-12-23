// Data-access for work_items (caseworker portal, migration 073). Producers
// are idempotent: UNIQUE (item_type, source_table, source_id) + ON CONFLICT
// DO NOTHING. Ownership is enforced IN the queries (assignee = me, or pool
// item for a client on my caseload) so routes keep 404-over-403 semantics
// without a second lookup.
import { pool } from '../config/db.js';
import type { CareTeamRole, StaffCommsRole } from '../../shared/roles.js';

export type WorkItemType =
  | 'crisis_flag'
  | 'message_crisis'
  | 'adverse_event'
  | 'escalation_inbound'
  | 'escalation_response'
  | 'note_awaiting_signature'
  | 'inactivity'
  | 'screener_worsening'
  | 'screener_trend'
  | 'message_unread_stale'
  | 'survey_drift'
  | 'participant_enrolled'
  | 'participant_withdrawal';

export type WorkItemSeverity = 'info' | 'warning' | 'urgent';
export type WorkItemStatus = 'open' | 'acked' | 'resolved' | 'expired';

export interface WorkItemRow {
  item_id: number;
  org_id: number;
  client_id: number | null;
  assignee_id: number | null;
  assignee_role: StaffCommsRole | null;
  item_type: WorkItemType;
  severity: WorkItemSeverity;
  title: string;
  detail: unknown;
  source_table: string;
  source_id: string;
  status: WorkItemStatus;
  acked_by: number | null;
  acked_at: string | null;
  resolved_by: number | null;
  resolved_at: string | null;
  resolution_note: string | null;
  is_sandbox: boolean;
  created_at: string;
}

const ITEM_COLUMNS = `item_id, org_id, client_id, assignee_id, assignee_role, item_type,
       severity, title, detail, source_table, source_id, status,
       acked_by, acked_at::text AS acked_at,
       resolved_by, resolved_at::text AS resolved_at, resolution_note,
       is_sandbox, created_at::text AS created_at`;

// A member can see an item when they are the assignee, or when it is a pool
// item (assignee NULL) for a client on their caseload.
const MEMBER_VISIBILITY = `(
      assignee_id = $1
      OR (assignee_id IS NULL AND client_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM therapist_clients tc WHERE tc.therapist_id = $1 AND tc.client_id = work_items.client_id
      ))
    )`;

export interface EnqueueWorkItemInput {
  orgId: number;
  clientId?: number | null;
  assigneeId?: number | null;
  assigneeRole?: StaffCommsRole | null;
  itemType: WorkItemType;
  severity?: WorkItemSeverity;
  title: string;
  detail?: unknown; // reason payload; NEVER transcript/message text
  sourceTable: string;
  sourceId: string;
  isSandbox?: boolean;
  /** When true, a resolved/expired item with the same source key is
   *  reactivated (reset to a fresh open item) instead of being a no-op —
   *  the source condition re-fired after the item was closed (crisis
   *  re-flag, escalation reopen, renewed inactivity). Open/acked duplicates
   *  are still a no-op either way, so producers never double-notify. */
  reopen?: boolean;
  /** With `reopen`: reactivate only an item that was closed BEFORE this
   *  moment. For a producer that is finishing something late (the crisis
   *  pipeline completing the response to an earlier turn): an item a person
   *  closed AFTER that turn was closed knowing about it and stays closed; one
   *  closed before the turn is about something older and is reopened. */
  reopenIfClosedBefore?: Date;
}

/**
 * Idempotent insert. Returns the created row, or null when an OPEN/ACKED item
 * with the same (item_type, source_table, source_id) already exists (no
 * re-notify). With `reopen`, a resolved/expired row is reactivated in place
 * (status back to open, ack/resolve state cleared, title/detail/severity/
 * assignee and created_at refreshed) and returned, so the caller notifies
 * again — a re-fired condition after closure must reach a human.
 */
export async function insertWorkItem(input: EnqueueWorkItemInput): Promise<WorkItemRow | null> {
  const onConflict = input.reopen
    ? `ON CONFLICT (item_type, source_table, source_id) DO UPDATE
       SET status = 'open',
           severity = EXCLUDED.severity,
           title = EXCLUDED.title,
           detail = EXCLUDED.detail,
           assignee_id = EXCLUDED.assignee_id,
           assignee_role = EXCLUDED.assignee_role,
           acked_by = NULL, acked_at = NULL,
           resolved_by = NULL, resolved_at = NULL, resolution_note = NULL,
           created_at = now()
       WHERE work_items.status IN ('resolved', 'expired')${
         input.reopenIfClosedBefore
           ? ` AND COALESCE(work_items.resolved_at, work_items.created_at) < $12::timestamptz`
           : ''
       }`
    : `ON CONFLICT (item_type, source_table, source_id) DO NOTHING`;
  const result = await pool.query<WorkItemRow>(
    `INSERT INTO work_items
       (org_id, client_id, assignee_id, assignee_role, item_type, severity,
        title, detail, source_table, source_id, is_sandbox)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ${onConflict}
     RETURNING ${ITEM_COLUMNS}`,
    [
      input.orgId,
      input.clientId ?? null,
      input.assigneeId ?? null,
      input.assigneeRole ?? null,
      input.itemType,
      input.severity ?? 'info',
      input.title,
      input.detail === undefined ? null : JSON.stringify(input.detail),
      input.sourceTable,
      input.sourceId,
      input.isSandbox ?? false,
      ...(input.reopen && input.reopenIfClosedBefore ? [input.reopenIfClosedBefore] : []),
    ],
  );
  return result.rows[0] ?? null;
}

/**
 * Rewrite the title and detail of an item that is still OPEN or ACKED, for a
 * producer whose item counts something that has grown (one item per session
 * listing how many of its turns were never risk-assessed). Returns the row,
 * or null when there is no open item with that source key. No re-notify.
 */
export async function refreshOpenWorkItem(input: {
  itemType: WorkItemType;
  sourceTable: string;
  sourceId: string;
  title: string;
  detail?: unknown;
}): Promise<WorkItemRow | null> {
  const result = await pool.query<WorkItemRow>(
    `UPDATE work_items
        SET title = $4, detail = $5
      WHERE item_type = $1 AND source_table = $2 AND source_id = $3
        AND status IN ('open', 'acked')
      RETURNING ${ITEM_COLUMNS}`,
    [
      input.itemType,
      input.sourceTable,
      input.sourceId,
      input.title,
      input.detail === undefined ? null : JSON.stringify(input.detail),
    ],
  );
  return result.rows[0] ?? null;
}

/** The items of one producer whose source ids share a prefix, in any status. */
export async function listWorkItemsBySourcePrefix(
  itemType: WorkItemType,
  sourceTable: string,
  sourceIdPrefix: string,
): Promise<WorkItemRow[]> {
  const result = await pool.query<WorkItemRow>(
    `SELECT ${ITEM_COLUMNS} FROM work_items
      WHERE item_type = $1 AND source_table = $2 AND starts_with(source_id, $3)
      ORDER BY item_id`,
    [itemType, sourceTable, sourceIdPrefix],
  );
  return result.rows;
}

/** Expire an OPEN or ACKED item whose condition no longer holds. */
export async function expireWorkItem(itemId: number): Promise<void> {
  await pool.query(`UPDATE work_items SET status = 'expired' WHERE item_id = $1 AND status IN ('open', 'acked')`, [
    itemId,
  ]);
}

/** Is there an item with this source key, in any status? */
export async function workItemExists(itemType: WorkItemType, sourceTable: string, sourceId: string): Promise<boolean> {
  const result = await pool.query(
    `SELECT 1 FROM work_items WHERE item_type = $1 AND source_table = $2 AND source_id = $3 LIMIT 1`,
    [itemType, sourceTable, sourceId],
  );
  return result.rows.length > 0;
}

/** One work item by id, or null (researcher/org read path). */
export async function getWorkItemById(itemId: number): Promise<WorkItemRow | null> {
  const result = await pool.query<WorkItemRow>(`SELECT ${ITEM_COLUMNS} FROM work_items WHERE item_id = $1`, [itemId]);
  return result.rows[0] ?? null;
}

/** A member's visible items (own + caseload pool), newest first. */
export async function listWorkItemsForMember(
  memberId: number,
  options: { statuses?: WorkItemStatus[]; limit?: number } = {},
): Promise<WorkItemRow[]> {
  const statuses = options.statuses ?? ['open', 'acked'];
  const result = await pool.query<WorkItemRow>(
    `SELECT ${ITEM_COLUMNS} FROM work_items
     WHERE ${MEMBER_VISIBILITY}
       AND status = ANY($2)
     ORDER BY created_at DESC, item_id DESC
     LIMIT $3`,
    [memberId, statuses, options.limit ?? 200],
  );
  return result.rows;
}

/** Org-wide items (researcher read), newest first. */
export async function listWorkItemsForOrg(
  orgId: number,
  options: { statuses?: WorkItemStatus[]; limit?: number } = {},
): Promise<WorkItemRow[]> {
  const statuses = options.statuses ?? ['open', 'acked'];
  const result = await pool.query<WorkItemRow>(
    `SELECT ${ITEM_COLUMNS} FROM work_items
     WHERE org_id = $1 AND status = ANY($2)
     ORDER BY created_at DESC, item_id DESC
     LIMIT $3`,
    [orgId, statuses, options.limit ?? 200],
  );
  return result.rows;
}

/**
 * Ack an open item the member can see. Returns the updated row, or null when
 * the item is missing, not visible to the member, or not open — the route
 * maps null to 404 (invisible) / 409 (raced), after a getWorkItemById check.
 */
export async function ackWorkItem(itemId: number, memberId: number): Promise<WorkItemRow | null> {
  const result = await pool.query<WorkItemRow>(
    `UPDATE work_items
     SET status = 'acked', acked_by = $1, acked_at = now()
     WHERE item_id = $2 AND status = 'open' AND ${MEMBER_VISIBILITY}
     RETURNING ${ITEM_COLUMNS}`,
    [memberId, itemId],
  );
  return result.rows[0] ?? null;
}

/** Org-scoped ack (researcher: unscoped in the org, no caseload edge). */
export async function ackWorkItemForOrg(itemId: number, orgId: number, actorId: number): Promise<WorkItemRow | null> {
  const result = await pool.query<WorkItemRow>(
    `UPDATE work_items
     SET status = 'acked', acked_by = $1, acked_at = now()
     WHERE item_id = $2 AND status = 'open' AND org_id = $3
     RETURNING ${ITEM_COLUMNS}`,
    [actorId, itemId, orgId],
  );
  return result.rows[0] ?? null;
}

/** Org-scoped resolve (researcher). Same null semantics as resolveWorkItem. */
export async function resolveWorkItemForOrg(
  itemId: number,
  orgId: number,
  actorId: number,
  resolutionNote: string | null,
): Promise<WorkItemRow | null> {
  const result = await pool.query<WorkItemRow>(
    `UPDATE work_items
     SET status = 'resolved', resolved_by = $1, resolved_at = now(), resolution_note = $4
     WHERE item_id = $2 AND status IN ('open', 'acked') AND org_id = $3
     RETURNING ${ITEM_COLUMNS}`,
    [actorId, itemId, orgId, resolutionNote],
  );
  return result.rows[0] ?? null;
}

/** Resolve an open/acked item the member can see. Same null semantics as ack. */
export async function resolveWorkItem(
  itemId: number,
  memberId: number,
  resolutionNote: string | null,
): Promise<WorkItemRow | null> {
  const result = await pool.query<WorkItemRow>(
    `UPDATE work_items
     SET status = 'resolved', resolved_by = $1, resolved_at = now(), resolution_note = $3
     WHERE item_id = $2 AND status IN ('open', 'acked') AND ${MEMBER_VISIBILITY}
     RETURNING ${ITEM_COLUMNS}`,
    [memberId, itemId, resolutionNote],
  );
  return result.rows[0] ?? null;
}

/**
 * The subset of the given work-item ids that are sandbox-origin
 * (work_items.is_sandbox). Used by the digest sweep to keep sandbox-origin
 * notifications out of real recipients' emails.
 */
export async function getSandboxWorkItemIds(itemIds: number[]): Promise<number[]> {
  if (itemIds.length === 0) return [];
  const result = await pool.query<{ item_id: number }>(
    `SELECT item_id FROM work_items WHERE item_id = ANY($1) AND is_sandbox = TRUE`,
    [itemIds],
  );
  return result.rows.map((row) => Number(row.item_id));
}

/**
 * Expire open/acked items by source (e.g. an inactivity item auto-expiring on
 * re-engagement, or the daily reconciliation sweep). Returns expired item ids.
 */
export async function expireWorkItemsBySource(
  itemType: WorkItemType,
  sourceTable: string,
  sourceIds: string[],
): Promise<number[]> {
  if (sourceIds.length === 0) return [];
  const result = await pool.query<{ item_id: number }>(
    `UPDATE work_items
     SET status = 'expired'
     WHERE item_type = $1 AND source_table = $2 AND source_id = ANY($3)
       AND status IN ('open', 'acked')
     RETURNING item_id`,
    [itemType, sourceTable, sourceIds],
  );
  return result.rows.map((row) => row.item_id);
}

/** One PHQ-2 / GAD-2 administration for the screener_trend sweep. */
export interface ScreenerTrendReadingRow {
  client_id: number;
  scale: string;
  response_id: number;
  score: number;
  created_at: string;
}

/**
 * The last `perScale` PHQ-2 / GAD-2 administrations per client and scale
 * (oldest first within each group), limited to readings in the last
 * `lookbackDays`. Who is covered:
 *   - any client with at least one care-team edge (the item reaches that care
 *     team through MEMBER_VISIBILITY; sandbox clients included, in-app only,
 *     like every other kind), and
 *   - real participants with NO care team (role 'participant', not sandbox):
 *     the IRB study population. Their item is visible in the researcher org
 *     view and the sweep notifies the org's researchers.
 * Never read: demo/harness sessions (therapy_sessions.is_demo), withdrawn
 * participants, staff/demo/sandbox accounts with no care team, anonymous
 * sessions. created_at is returned as an ISO-8601 UTC string so the caller's
 * Date parsing does not depend on the session's DateStyle/TimeZone.
 */
export async function listScreenerTrendReadings(
  lookbackDays: number,
  perScale: number,
): Promise<ScreenerTrendReadingRow[]> {
  const result = await pool.query<ScreenerTrendReadingRow>(
    `WITH ranked AS (
       SELECT ts.user_id AS client_id, sr.scale, sr.response_id, sr.score,
              sr.created_at,
              ROW_NUMBER() OVER (PARTITION BY ts.user_id, sr.scale
                                 ORDER BY sr.created_at DESC, sr.response_id DESC) AS rn
       FROM scale_responses sr
       JOIN therapy_sessions ts ON ts.session_id = sr.session_id
       JOIN users u ON u.userid = ts.user_id
       WHERE sr.scale IN ('phq2', 'gad2')
         AND ts.is_demo IS NOT TRUE
         AND u.study_status <> 'withdrawn'
         AND sr.created_at > now() - ($1 || ' days')::interval
         AND (
           EXISTS (SELECT 1 FROM therapist_clients tc WHERE tc.client_id = ts.user_id)
           OR (u.role = 'participant' AND u.is_sandbox = FALSE)
         )
     )
     SELECT client_id, scale, response_id, score,
            to_char(ranked.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at
     FROM ranked
     WHERE rn <= $2
     ORDER BY client_id, scale, ranked.created_at, response_id`,
    [lookbackDays, perScale],
  );
  return result.rows.map((row) => ({
    ...row,
    client_id: Number(row.client_id),
    response_id: Number(row.response_id),
    score: Number(row.score),
  }));
}

/**
 * Expire a client's open/acked screener_trend items for one scale, except
 * `keepSourceId` (the item for the current reading, when there is one).
 * Used when a newer reading supersedes an item and when scores recover.
 * With a `keepSourceId`, nothing is expired unless that item actually exists:
 * enqueueWorkItem swallows insert failures, and a failed insert must not
 * leave the client with no live item. Returns the expired rows so the caller
 * can emit work_item:updated.
 */
export async function expireScreenerTrendItems(
  clientId: number,
  scale: string,
  keepSourceId: string | null,
): Promise<WorkItemRow[]> {
  const result = await pool.query<WorkItemRow>(
    `UPDATE work_items
     SET status = 'expired'
     WHERE item_type = 'screener_trend' AND client_id = $1
       AND detail->>'scale' = $2
       AND status IN ('open', 'acked')
       AND (
         $3::text IS NULL
         OR (
           source_id <> $3
           AND EXISTS (
             SELECT 1 FROM work_items kept
             WHERE kept.item_type = 'screener_trend' AND kept.source_table = 'scale_responses'
               AND kept.source_id = $3
           )
         )
       )
     RETURNING ${ITEM_COLUMNS}`,
    [clientId, scale, keepSourceId],
  );
  return result.rows;
}

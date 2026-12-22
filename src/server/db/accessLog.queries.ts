// Data-access audit log (migration 091): append-only record of WHO viewed
// transcripts, streamed recordings, or ran research exports. Writes are
// strictly fire-and-forget — an audit-log failure is loudly logged but must
// never block or fail the data access it records.
import { pool } from '../config/db.js';
import { noteSafetyWriteLost } from '../utils/safetyWriteLoss.js';

export type DataAccessAction =
  | 'transcript_view'
  | 'recording_stream'
  /** Whole-file download of a recording (ai-therapist-199): audio left the system. */
  | 'recording_download'
  | 'export'
  | 'dataset_export'
  /** Reading a participant's access history (ai-therapist-197): the audit
   *  trail is self-auditing; the global list view is NOT logged. */
  | 'audit_log_view'
  /** Opening a filled worksheet instance in the review queue (ai-therapist-89):
   *  the participant's answers are shown to the reviewer. The queue list
   *  (titles only) is NOT logged. */
  | 'worksheet_review'
  /** Researcher semantic search over redacted transcripts (ai-therapist-177):
   *  one row per session that had messages returned, carrying the query text
   *  and the returned message ids; one session-less row when nothing matched. */
  | 'semantic_search'
  /** A system_config value was changed: detail carries the key and the old
   *  and new value. Not an access to one participant's data, but a change to
   *  what the system does, kept in the same log so one screen and the IRB
   *  packet show it. Two writers: a guarded features flag
   *  (config.queries setGuardedFeatureFlagAudited, inside the transaction
   *  that changes the flag), and every save through PUT /admin/api/config/:key
   *  (routes/admin/config.routes.ts, after the write, best-effort like every
   *  other row here). */
  | 'config_flag_change'
  /** A researcher declared, or ended, safety-monitoring duty (harness PRD R3,
   *  db/redactionGate.queries.ts). The rows are also the duty state, so they
   *  are written awaited by recordMonitoringDuty, not through logDataAccess. */
  | 'monitoring_duty_start'
  | 'monitoring_duty_end'
  /** With the researcher redaction gate on, a researcher joined the live
   *  room of a session (raw transcript stream): detail.gate says on what
   *  ground (on_duty, crisis_response, recent_high_risk, state_unknown). */
  | 'live_monitor_join'
  /** With the researcher redaction gate on, a researcher asked for a session
   *  recording (raw audio) and it was withheld: detail.gate is the basis. */
  | 'recording_withheld'
  /** A signed-in account whose row has no organisation was served as the
   *  study organisation (middleware/org.ts orgIdFor, harness audit row 12).
   *  Not an access to one participant's data: a record that a scope was
   *  decided by a fallback. detail.reason and detail.served_as_org. */
  | 'organization_fallback'
  /** With the researcher redaction gate on, a researcher opened the
   *  Redaction Review queue, which shows redacted text nobody has verified
   *  yet: detail.message_ids names what was shown, detail.gate the ground
   *  (on_duty, or review_queue with live sessions left out). */
  | 'redaction_review_view';

export interface DataAccessLogInput {
  /** userid of the account performing the access (null if unknown). */
  accessedBy: number | null;
  /** Session role of the accessor at access time. */
  role: string | null;
  action: DataAccessAction;
  /** Therapy session the access concerns, when applicable. */
  sessionId?: string | null;
  /** Participant/user the access concerns, when applicable. */
  userId?: number | null;
  /** Free-form context (export type, format, filters, ...). */
  detail?: unknown;
}

/**
 * Append one data-access row. Fire-and-forget: never throws, never rejects.
 * Call without awaiting from request handlers.
 */
export function logDataAccess(input: DataAccessLogInput): Promise<void> {
  return pool
    .query(
      `INSERT INTO data_access_log (accessed_by, role, action, session_id, user_id, detail)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        input.accessedBy,
        input.role,
        input.action,
        input.sessionId ?? null,
        input.userId ?? null,
        input.detail === undefined ? null : JSON.stringify(input.detail),
      ],
    )
    .then(() => undefined)
    .catch((err) => {
      noteSafetyWriteLost('data_access_audit');
      console.error('[data-access-log] failed to record access row:', err);
    });
}

/** Who last CHANGED a system_config key, and when, from the audit rows. */
export interface ConfigLastChange {
  by: string | null;
  at: string;
}

/**
 * The newest 'config_flag_change' row per key that records a change (a row
 * whose detail says `changed: false` is a save that altered nothing and is
 * skipped). system_config.updated_by cannot answer this: the System Config
 * page saves every section at once, so it names whoever pressed Save last,
 * whether or not they changed that key. Keys with no audited change yet are
 * absent.
 */
export async function getLastConfigChanges(): Promise<Record<string, ConfigLastChange>> {
  const { rows } = await pool.query<{ key: string; by: string | null; at: string }>(
    `SELECT DISTINCT ON (dal.detail->>'key')
            dal.detail->>'key' AS key,
            COALESCE(dal.detail->>'actor_username', actor.username) AS by,
            to_char(dal.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at
       FROM data_access_log dal
       LEFT JOIN users actor ON actor.userid = dal.accessed_by
      WHERE dal.action = 'config_flag_change'
        AND dal.detail->>'key' IS NOT NULL
        AND (dal.detail->>'changed') IS DISTINCT FROM 'false'
      ORDER BY dal.detail->>'key', dal.created_at DESC, dal.id DESC`,
  );
  const out: Record<string, ConfigLastChange> = {};
  for (const r of rows) out[r.key] = { by: r.by, at: r.at };
  return out;
}

// ---------------------------------------------------------------------------
// Reads (ai-therapist-197). The audit trail was cited to the IRB as the
// control answering "who can see participant data", so it must be readable.
// Every row is joined to the actor's username and — via the therapy session
// when the writer did not stamp user_id (recording streams) — to the
// participant it concerns. Rows outlive account deletion, so both joins are
// LEFT and usernames may be null.
// ---------------------------------------------------------------------------

/** Every action value the log may hold, including the self-audit row. */
export const DATA_ACCESS_ACTIONS: readonly DataAccessAction[] = [
  'transcript_view',
  'recording_stream',
  'recording_download',
  'export',
  'dataset_export',
  'audit_log_view',
  'worksheet_review',
  'semantic_search',
  'config_flag_change',
  'monitoring_duty_start',
  'monitoring_duty_end',
  'live_monitor_join',
  'recording_withheld',
  'organization_fallback',
  'redaction_review_view',
] as const;

export function isDataAccessAction(value: unknown): value is DataAccessAction {
  return typeof value === 'string' && (DATA_ACCESS_ACTIONS as readonly string[]).includes(value);
}

export interface DataAccessLogRow {
  id: number;
  accessed_by: number | null;
  actor_username: string | null;
  role: string | null;
  action: DataAccessAction;
  session_id: string | null;
  /** The participant the row concerns: the stamped user_id, else the owner
   *  of session_id. Null for participant-less rows (dataset exports). */
  participant_user_id: number | null;
  participant_username: string | null;
  detail: unknown;
  created_at: string;
}

export interface DataAccessLogFilters {
  participantUserId?: number | null;
  sessionId?: string | null;
  /** Case-insensitive substring match on the actor's username. */
  actorUsername?: string | null;
  action?: DataAccessAction | null;
  /** ISO timestamps (inclusive lower / exclusive upper bound). */
  since?: string | null;
  until?: string | null;
  limit: number;
  offset: number;
}

export interface DataAccessLogPage {
  rows: DataAccessLogRow[];
  total: number;
}

// Shared FROM/JOIN clause: resolve the participant through the therapy
// session when the writer only knew the session id. therapy_sessions.
// session_id is a UUID while the log stores text, so compare as text.
const DATA_ACCESS_FROM = `
  FROM data_access_log dal
  LEFT JOIN therapy_sessions ts ON dal.session_id IS NOT NULL AND ts.session_id::text = dal.session_id
  LEFT JOIN users actor ON actor.userid = dal.accessed_by
  LEFT JOIN users participant ON participant.userid = COALESCE(dal.user_id, ts.user_id)`;

const DATA_ACCESS_SELECT = `
  SELECT dal.id, dal.accessed_by, actor.username AS actor_username, dal.role, dal.action,
         dal.session_id, COALESCE(dal.user_id, ts.user_id) AS participant_user_id,
         participant.username AS participant_username, dal.detail,
         dal.created_at::text AS created_at`;

/**
 * Filtered, paginated page of the data-access log with a total count.
 * `orgId` (C13 researcher scoping): when set, only rows whose actor or
 * participant belongs to that organization are returned; null = unscoped.
 * 'config_flag_change' rows are shown to every organization: system_config
 * is server-wide, so the change applies to all of them whoever made it.
 */
export async function listDataAccessLog(
  filters: DataAccessLogFilters,
  orgId: number | null = null,
): Promise<DataAccessLogPage> {
  const where = `
    WHERE ($1::int IS NULL OR COALESCE(dal.user_id, ts.user_id) = $1)
      AND ($2::text IS NULL OR dal.session_id = $2)
      AND ($3::text IS NULL OR actor.username ILIKE '%' || $3 || '%')
      AND ($4::text IS NULL OR dal.action = $4)
      AND ($5::timestamptz IS NULL OR dal.created_at >= $5)
      AND ($6::timestamptz IS NULL OR dal.created_at < $6)
      AND ($7::int IS NULL OR actor.organization_id = $7 OR participant.organization_id = $7
           OR dal.action = 'config_flag_change')`;
  const params = [
    filters.participantUserId ?? null,
    filters.sessionId ?? null,
    filters.actorUsername ?? null,
    filters.action ?? null,
    filters.since ?? null,
    filters.until ?? null,
    orgId,
  ];
  const [page, count] = await Promise.all([
    pool.query<DataAccessLogRow>(
      `${DATA_ACCESS_SELECT} ${DATA_ACCESS_FROM} ${where}
       ORDER BY dal.id DESC
       LIMIT $8 OFFSET $9`,
      [...params, filters.limit, filters.offset],
    ),
    pool.query<{ count: string }>(`SELECT COUNT(*) AS count ${DATA_ACCESS_FROM} ${where}`, params),
  ]);
  return { rows: page.rows, total: parseInt(count.rows[0].count, 10) };
}

/** One actor x action line of a participant's access history. */
export interface ParticipantAccessActor {
  accessed_by: number | null;
  actor_username: string | null;
  role: string | null;
  action: DataAccessAction;
  count: number;
  first_at: string;
  last_at: string;
}

export interface ParticipantAccessHistory extends DataAccessLogPage {
  /** Every (actor, action) pair that touched this participant, most recent first. */
  actors: ParticipantAccessActor[];
}

/**
 * Everything anyone has done to one participant's data: rows stamped with
 * their user_id plus rows against any of their therapy sessions, with a
 * per-actor rollup so "who has seen my sessions?" is one read.
 */
export async function getParticipantAccessHistory(
  participantUserId: number,
  page: { limit: number; offset: number },
): Promise<ParticipantAccessHistory> {
  const where = 'WHERE COALESCE(dal.user_id, ts.user_id) = $1';
  const [rows, count, actors] = await Promise.all([
    pool.query<DataAccessLogRow>(
      `${DATA_ACCESS_SELECT} ${DATA_ACCESS_FROM} ${where}
       ORDER BY dal.id DESC
       LIMIT $2 OFFSET $3`,
      [participantUserId, page.limit, page.offset],
    ),
    pool.query<{ count: string }>(`SELECT COUNT(*) AS count ${DATA_ACCESS_FROM} ${where}`, [participantUserId]),
    pool.query<ParticipantAccessActor>(
      `SELECT dal.accessed_by, actor.username AS actor_username, dal.role, dal.action,
              COUNT(*)::int AS count,
              MIN(dal.created_at)::text AS first_at, MAX(dal.created_at)::text AS last_at
       ${DATA_ACCESS_FROM} ${where}
       GROUP BY dal.accessed_by, actor.username, dal.role, dal.action
       ORDER BY MAX(dal.created_at) DESC`,
      [participantUserId],
    ),
  ]);
  return { rows: rows.rows, total: parseInt(count.rows[0].count, 10), actors: actors.rows };
}

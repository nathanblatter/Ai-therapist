// Client error-beacon storage (pass-3 telemetry, migration 059). The public
// /api/client-events route validates kind against an allowlist and caps the
// detail payload BEFORE calling into here; these queries assume sanitized
// input shapes but still bind everything as parameters.
import { pool } from '../config/db.js';
import { VIDEO_GRANT_EVENT_KINDS } from '../../shared/videoPrototype.js';

export interface InsertClientEventInput {
  sessionId?: string | null;
  userId?: number | null;
  kind: string;
  detail?: Record<string, unknown> | null;
  userAgent?: string | null;
}

export interface ClientEventKindStat {
  kind: string;
  count: number;
  last_seen: Date;
}

/** Persist one browser-reported event. Fire-and-forget from the route. */
export async function insertClientEvent(input: InsertClientEventInput): Promise<void> {
  await pool.query(
    `INSERT INTO client_events (session_id, user_id, kind, detail, user_agent)
     VALUES ($1, $2, $3, $4, $5)`,
    [
      input.sessionId ?? null,
      input.userId ?? null,
      input.kind,
      input.detail ? JSON.stringify(input.detail) : null,
      input.userAgent ?? null,
    ],
  );
}

/**
 * Per-kind counts over the trailing window, for the admin ops dashboard's
 * "client errors" list. The camera-grant rows of the stage video prototype
 * (kind `video_grant_*`, written by services/videoPrototype.service.ts) share
 * this table and are a record, not errors: they are left out here.
 */
export async function getClientEventStats(days: number): Promise<ClientEventKindStat[]> {
  const result = await pool.query(
    `SELECT kind, COUNT(*)::int AS count, MAX(created_at) AS last_seen
     FROM client_events
     WHERE created_at >= NOW() - make_interval(days => $1)
       AND NOT (kind = ANY($2::text[]))
     GROUP BY kind
     ORDER BY count DESC`,
    [days, [...VIDEO_GRANT_EVENT_KINDS]],
  );
  return result.rows as ClientEventKindStat[];
}

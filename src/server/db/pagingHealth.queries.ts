// Read-only: what the most recent on-call pages did, for the health strip
// (services/pagingHealth.service, PRD S3). Reads the rows the paging policy
// already writes (db/paging.queries: one 'crisis_sms_alert' row per page, the
// decision under action_details.paging). No new table and no migration.
//
// Returns times, delivered or not, and channel error codes. No session id, no
// summary text, no risk score.
import { pool } from '../config/db.js';

export interface PageDeliveryRow {
  at: Date;
  /** At least one channel accepted the page. */
  delivered: boolean;
  /** `<channel>:<error code>` for each channel that was tried and failed. */
  failedChannels: string[];
}

interface Row {
  performed_at: Date;
  delivered: boolean | null;
  channels: unknown;
}

/**
 * Pages attempted since `since`, newest first. A page that was not attempted
 * at all (paging switched off, or no channel configured: `channelsSkipped`)
 * is left out: that is the configuration's state, which the caller reads
 * directly, and an old skipped row must not outlive the fix.
 */
export async function getRecentPageDeliveries(since: Date, limit: number = 10): Promise<PageDeliveryRow[]> {
  const result = await pool.query<Row>(
    `SELECT ia.performed_at,
            (ia.action_details->'paging'->>'delivered')::boolean AS delivered,
            ia.action_details->'paging'->'channels' AS channels
       FROM intervention_actions ia
      WHERE ia.action_type = 'crisis_sms_alert'
        AND ia.performed_at >= $1
        AND ia.action_details ? 'paging'
        AND COALESCE(ia.action_details->'paging'->>'channelsSkipped', '') = ''
      ORDER BY ia.performed_at DESC
      LIMIT $2`,
    [since, limit],
  );
  return result.rows.map((row) => ({
    at: new Date(row.performed_at),
    delivered: row.delivered === true,
    failedChannels: failedChannels(row.channels),
  }));
}

function failedChannels(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const c = entry as { channel?: unknown; ok?: unknown; error?: unknown };
    if (c.ok === true || typeof c.channel !== 'string') continue;
    out.push(`${c.channel}:${typeof c.error === 'string' && c.error !== '' ? c.error : 'error'}`);
  }
  return out;
}

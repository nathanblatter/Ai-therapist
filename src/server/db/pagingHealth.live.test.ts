// The page-delivery read for the health strip (PRD S3) against a REAL
// Postgres: the SQL decides which rows are "pages that were attempted", so a
// mocked pool cannot test it. Skipped unless asked for:
//
//   PAGING_SQL_DATABASE_URL=postgresql://.../rt_scratch_db \
//     npx vitest run src/server/db/pagingHealth.live.test.ts
//
// The database must be a THROWAWAY one at the migration head
// (src/database/scripts/migrateFromScratch.ts). The file refuses any database
// whose name does not start with `rt_` or contain `scratch`. Rows are found by
// a time window of their own (far in the past), so other rows do not matter.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import pg from 'pg';

const URL_ = process.env.PAGING_SQL_DATABASE_URL ?? '';
const dbName = (() => {
  try {
    return new URL(URL_).pathname.replace(/^\//, '');
  } catch {
    return '';
  }
})();
const LIVE = URL_ !== '' && (dbName.startsWith('rt_') || dbName.includes('scratch'));

const { holder } = vi.hoisted(() => ({ holder: { pool: null as unknown } }));
vi.mock('../config/db.js', () => ({
  get pool() {
    return holder.pool;
  },
}));

const { getRecentPageDeliveries } = await import('./pagingHealth.queries.js');

let pool: pg.Pool;
let sessionId: string;
const actionIds: number[] = [];
// A window nothing else writes into.
const BASE = Date.UTC(2001, 0, 1, 12, 0, 0);
const at = (minutes: number) => new Date(BASE + minutes * 60_000);

async function action(type: string, details: Record<string, unknown>, minutes: number): Promise<void> {
  const r = await pool.query(
    `INSERT INTO intervention_actions (session_id, action_type, action_details, performed_at)
     VALUES ($1, $2, $3::jsonb, $4) RETURNING action_id`,
    [sessionId, type, JSON.stringify(details), at(minutes)],
  );
  actionIds.push(Number(r.rows[0].action_id));
}

describe.skipIf(!LIVE)('getRecentPageDeliveries in Postgres (PRD S3)', () => {
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: URL_ });
    holder.pool = pool;
    const s = await pool.query(`INSERT INTO therapy_sessions (status) VALUES ('ended') RETURNING session_id`);
    sessionId = s.rows[0].session_id;

    // Returned: delivered on the only channel.
    await action(
      'crisis_sms_alert',
      {
        paging: {
          decision: 'paged',
          delivered: true,
          channels: [{ channel: 'imessage', ok: true, error: null }],
          channelsSkipped: null,
          summary: 'Paged on-call: do not select me',
        },
      },
      10,
    );
    // Returned: every channel failed.
    await action(
      'crisis_sms_alert',
      {
        paging: {
          decision: 'not_delivered',
          delivered: false,
          channels: [
            { channel: 'imessage', ok: false, error: 'http_502' },
            { channel: 'aws_sms', ok: false, error: 'timeout' },
          ],
          channelsSkipped: null,
        },
      },
      20,
    );
    // Returned: a row from before per-channel records (no channels, no channelsSkipped key).
    await action('crisis_sms_alert', { paging: { decision: 'paged', delivered: true } }, 30);
    // Not returned: nothing was attempted (no channel configured / switched off).
    await action(
      'crisis_sms_alert',
      { paging: { decision: 'not_delivered', delivered: false, channels: [], channelsSkipped: 'not_configured' } },
      40,
    );
    await action(
      'crisis_sms_alert',
      { paging: { decision: 'not_delivered', delivered: false, channels: [], channelsSkipped: 'disabled' } },
      41,
    );
    // Not returned: a decision not to page, and an unrelated action.
    await action('external_api_called', { paging: { decision: 'sandbox', delivered: false } }, 42);
    await action('crisis_sms_alert', { note: 'no paging payload' }, 43);
  });

  afterAll(async () => {
    if (!pool) return;
    await pool.query(`DELETE FROM intervention_actions WHERE action_id = ANY($1::bigint[])`, [actionIds]);
    await pool.query(`DELETE FROM therapy_sessions WHERE session_id = $1`, [sessionId]);
    await pool.end();
  });

  it('returns attempted pages only, newest first, with what each channel did', async () => {
    const rows = (await getRecentPageDeliveries(at(0), 100)).filter((r) => r.at.getTime() < at(60).getTime());
    expect(rows).toEqual([
      { at: at(30), delivered: true, failedChannels: [] },
      { at: at(20), delivered: false, failedChannels: ['imessage:http_502', 'aws_sms:timeout'] },
      { at: at(10), delivered: true, failedChannels: [] },
    ]);
  });

  it('honours the cutoff and the limit', async () => {
    const rows = (await getRecentPageDeliveries(at(15), 100)).filter((r) => r.at.getTime() < at(60).getTime());
    expect(rows.map((r) => r.at)).toEqual([at(30), at(20)]);
    expect(await getRecentPageDeliveries(at(0), 1)).toHaveLength(1);
  });
});

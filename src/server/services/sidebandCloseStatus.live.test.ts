// "The old connection's disconnected mark cannot undo the new one's" is a
// condition in SQL, so it is run against a REAL Postgres. Skipped unless asked
// for (CI: the sql-tests job):
//
//   HARNESS_STATE_SQL_DATABASE_URL=postgresql://.../rt_scratch_db \
//     npx vitest run src/server/services/sidebandCloseStatus.live.test.ts
//
// A THROWAWAY database at the migration head only (name `rt_...` or `...scratch...`).
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import pg from 'pg';

const URL_ = process.env.HARNESS_STATE_SQL_DATABASE_URL ?? '';
const dbName = (() => {
  try {
    return new URL(URL_).pathname.replace(/^\//, '');
  } catch {
    return '';
  }
})();
const LIVE = URL_ !== '' && (dbName.startsWith('rt_') || dbName.includes('scratch'));

const h = vi.hoisted(() => ({ pool: null as unknown }));
vi.mock('../config/db.js', () => ({
  get pool() {
    return h.pool;
  },
}));
const { markSidebandDisconnected, readStatusAtClose } = await import('./sidebandCloseStatus.js');

const ID = `close_mark_${Date.now().toString(36)}`;
let pool: pg.Pool;

describe.skipIf(!LIVE)('the disconnected mark on the session row', () => {
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: URL_, options: '-c timezone=America/Denver' });
    h.pool = pool;
    await pool.query(`INSERT INTO therapy_sessions (session_id, status) VALUES ($1, 'active')`, [ID]);
  });
  afterAll(async () => {
    await pool.query('DELETE FROM therapy_sessions WHERE session_id = $1', [ID]);
    await pool.end();
  });

  const connected = async () =>
    (await pool.query('SELECT sideband_connected AS c FROM therapy_sessions WHERE session_id = $1', [ID])).rows[0].c;

  it.each([
    ['set before the close', `now() - interval '1 minute'`, false],
    ['never dated', 'NULL', false],
    ['set 2 s after the close (the next connection)', `now() + interval '2 seconds'`, true],
  ])('a connection %s', async (_name, at, stays) => {
    await pool.query(
      `UPDATE therapy_sessions SET sideband_connected = TRUE, sideband_connected_at = ${at} WHERE session_id = $1`,
      [ID],
    );
    await markSidebandDisconnected(ID, Date.now());
    expect(await connected()).toBe(stays);
  });

  it('reads the status', async () => {
    expect(await readStatusAtClose(ID, 5_000)).toBe('active');
    expect(await readStatusAtClose(`${ID}_none`, 5_000)).toBe('over');
  });
});

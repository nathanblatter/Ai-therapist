// Random user ids (migration 161) against a REAL Postgres: what a new account
// gets, and that the anonymized export's research ids do not move when one is
// added. Skipped unless asked for:
//
//   USER_IDS_SQL_DATABASE_URL=postgresql://.../rt_scratch_db \
//     npx vitest run src/server/db/randomUserIds.live.test.ts
//
// The database must be a THROWAWAY one at the migration head
// (scripts/redteam-db-setup.sh). Every write is rolled back.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import pg from 'pg';

const URL_ = process.env.USER_IDS_SQL_DATABASE_URL ?? '';
const dbName = (() => {
  try {
    return new URL(URL_).pathname.replace(/^\//, '');
  } catch {
    return '';
  }
})();
const LIVE = URL_ !== '' && (dbName.startsWith('rt_') || dbName.includes('scratch') || dbName.includes('redteam'));

const { holder } = vi.hoisted(() => ({ holder: { pool: null as unknown } }));
vi.mock('../config/db.js', () => ({
  get pool() {
    return holder.pool;
  },
}));

const { createUser } = await import('./users.queries.js');
const { getAnonymizedExport } = await import('./export.queries.js');

const tag = `rndid_${Date.now().toString(36)}`;
const FILTERS = { sessionId: null, startDate: null, endDate: null, crisisOnly: false };

describe.skipIf(!LIVE)('random user ids', () => {
  let client: pg.Client;
  const q = (text: string, params: unknown[] = []) => client.query(text, params);

  beforeAll(async () => {
    client = new pg.Client({ connectionString: URL_ });
    await client.connect();
    holder.pool = client;
  });
  afterAll(async () => {
    await client.end();
  });
  beforeEach(async () => {
    await q('BEGIN');
  });
  afterEach(async () => {
    await q('ROLLBACK');
  });

  it('gives a new account an eight-digit id that is not the next number', async () => {
    const ids: number[] = [];
    for (let i = 0; i < 5; i++) ids.push((await createUser(`${tag}_${i}`, 'pw-for-test', 'participant')).userid);
    for (const id of ids) {
      expect(id).toBeGreaterThanOrEqual(10_000_000);
      expect(id).toBeLessThanOrEqual(99_999_999);
    }
    expect(new Set(ids).size).toBe(5);
    const steps = ids.slice(1).map((id, i) => id - ids[i]);
    expect(steps.every((s) => s === 1)).toBe(false);
  });

  it('never returns an id that is in use', async () => {
    // With the generator seeded, the same draw comes first both times.
    await q('SELECT setseed(0.42)');
    const first = (await q('SELECT random_user_id() AS id')).rows[0].id as number;
    await q(
      `INSERT INTO users (userid, username, password, role, organization_id)
       VALUES ($1, $2, 'x', 'participant', (SELECT org_id FROM organizations WHERE slug = 'irb-study'))`,
      [first, `${tag}_taken`],
    );
    await q('SELECT setseed(0.42)');
    expect((await q('SELECT random_user_id() AS id')).rows[0].id).not.toBe(first);
  });

  it('keeps every research id when a later account gets a lower random id', async () => {
    const add = async (userid: number, createdAt: string) => {
      await q(
        `INSERT INTO users (userid, username, password, role, organization_id, created_at)
         VALUES ($1, $2, 'x', 'participant', (SELECT org_id FROM organizations WHERE slug = 'irb-study'), $3)`,
        [userid, `${tag}_${userid}`, createdAt],
      );
      await q(`INSERT INTO therapy_sessions (session_id, user_id, session_name) VALUES ($1, $2, 't')`, [
        `${tag}_s${userid}`,
        userid,
      ]);
      await q(
        `INSERT INTO messages (session_id, role, message_type, content, content_redacted) VALUES ($1, 'user', 'chat', 'a', 'a')`,
        [`${tag}_s${userid}`],
      );
    };
    const labels = async () => {
      const rows = (await getAnonymizedExport(FILTERS, 'content_redacted', null)) as unknown as {
        session_id: string;
        research_id: string;
      }[];
      return new Map(rows.filter((r) => r.session_id.startsWith(tag)).map((r) => [r.session_id, r.research_id]));
    };
    // Two sequential-era accounts whose join dates run against their ids, and
    // one account with a high random id.
    await add(900_001, '2026-03-02');
    await add(900_002, '2026-03-01');
    await add(80_000_000, '2026-12-01');
    const before = await labels();
    expect(before.size).toBe(3);
    expect([...before.values()]).toEqual([...new Set(before.values())]);

    await add(20_000_000, '2026-12-02');
    const after = await labels();
    for (const [session, label] of before) expect(after.get(session)).toBe(label);
    const n = (l: string | undefined) => Number(l?.replace('RID_', ''));
    expect(n(after.get(`${tag}_s900001`))).toBeLessThan(n(after.get(`${tag}_s900002`)));
    expect(n(after.get(`${tag}_s20000000`))).toBeGreaterThan(n(after.get(`${tag}_s80000000`)));
  });
});

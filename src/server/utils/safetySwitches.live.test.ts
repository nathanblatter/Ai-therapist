// The safety switch substrate against a REAL Postgres at the migration head
// (harness PRD wave 3). The unit tests replace the read with a loader; this
// runs the one query the server makes every few seconds, and checks the
// registry against what the migrations actually seed. Skipped unless asked:
//
//   SAFETY_SWITCHES_SQL_DATABASE_URL=postgresql://.../rt_scratch_db \
//     npx vitest run src/server/utils/safetySwitches.live.test.ts
//
// The database must be a THROWAWAY one (src/database/scripts/migrateFromScratch.ts).
// The file refuses any database whose name does not start with `rt_` or
// contain `scratch`. It changes one system_config row and puts it back.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import pg from 'pg';

const URL_ = process.env.SAFETY_SWITCHES_SQL_DATABASE_URL ?? '';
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

const {
  SAFETY_SWITCHES,
  _configureSafetySwitchesForTests,
  _resetSafetySwitchesForTests,
  bootSafetySwitches,
  refreshSafetySwitches,
  safetySwitch,
  safetySwitchHealth,
  safetySwitchOn,
} = await import('./safetySwitches.js');
const { getSystemConfigValues } = await import('../db/config.queries.js');

let pool: pg.Pool;
const KEY = 'unknown_turn_floor';

describe.skipIf(!LIVE)('safety switches (live SQL)', () => {
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: URL_, max: 2 });
    holder.pool = pool;
  });
  afterEach(() => _resetSafetySwitchesForTests());
  afterAll(async () => {
    await pool.query(`UPDATE system_config SET config_value = '{"enabled": false}'::jsonb WHERE config_key = $1`, [
      KEY,
    ]);
    await pool.end();
  });

  it('one query returns the named rows, parsed, and leaves out a key that has no row', async () => {
    const rows = await getSystemConfigValues([KEY, 'features', 'no_such_key_anywhere']);
    expect(rows.map((r) => r.config_key).sort()).toEqual(['features', KEY].sort());
    expect(rows.find((r) => r.config_key === KEY)?.config_value).toEqual({ enabled: false });
    expect(await getSystemConfigValues([])).toEqual([]);
  });

  it('the boot read fills every switch: each gate answered from memory is seeded, as a boolean, with the default the registry declares', async () => {
    _configureSafetySwitchesForTests({});
    expect(await bootSafetySwitches()).toEqual({ read: true, restored: 0 });
    expect(safetySwitchHealth()).toMatchObject({ status: 'ok', problems: [] });
    for (const spec of SAFETY_SWITCHES.filter((s) => s.reader === 'memory' && s.field === 'enabled')) {
      const answer = safetySwitch(spec.id);
      // Present at the migration head: an absent row here would mean the
      // registry names a switch no migration seeds.
      expect(answer, spec.id).toMatchObject({ state: 'read', present: true, malformed: false });
      expect(answer.value, spec.id).toBe(spec.seeded);
    }
    // The tool kill switch reads the features row.
    expect(safetySwitch('features.disabled_tools').state).toBe('read');
  });

  it('a row changed in SQL is in force after the next refresh, and off again when it is put back', async () => {
    _configureSafetySwitchesForTests({});
    await bootSafetySwitches();
    expect(safetySwitchOn(KEY)).toBe(false);
    await pool.query(`UPDATE system_config SET config_value = '{"enabled": true}'::jsonb WHERE config_key = $1`, [KEY]);
    expect(await refreshSafetySwitches()).toBe(true);
    expect(safetySwitchOn(KEY)).toBe(true);
    await pool.query(`UPDATE system_config SET config_value = '{"enabled": false}'::jsonb WHERE config_key = $1`, [
      KEY,
    ]);
    await refreshSafetySwitches();
    expect(safetySwitchOn(KEY)).toBe(false);
  });

  it('the database gone after a read: the value stays, and the refresh reports the failure without throwing', async () => {
    _configureSafetySwitchesForTests({});
    await pool.query(`UPDATE system_config SET config_value = '{"enabled": true}'::jsonb WHERE config_key = $1`, [KEY]);
    await bootSafetySwitches();
    expect(safetySwitchOn(KEY)).toBe(true);
    // A pool that cannot connect stands in for the database being down.
    const dead = new pg.Pool({
      connectionString: 'postgresql://nobody:x@127.0.0.1:1/none',
      max: 1,
      connectionTimeoutMillis: 300,
    });
    dead.on('error', () => undefined);
    holder.pool = dead;
    try {
      expect(await refreshSafetySwitches()).toBe(false);
      expect(safetySwitchOn(KEY)).toBe(true);
    } finally {
      holder.pool = pool;
      await dead.end().catch(() => undefined);
    }
  });
});

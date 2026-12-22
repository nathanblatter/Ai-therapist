// getScreeningEvidence (ai-therapist-482) against a REAL Postgres. Skipped
// unless asked for, because the unit tests replace the query with a fake and
// so cannot show the SQL runs, reads the right tables and honours its bounds:
//
//   PAGING_SQL_DATABASE_URL=postgresql://.../rt_scratch_db \
//     npx vitest run src/server/db/textHandoff.screeningEvidence.live.test.ts
//
// Same guard as paging.queries.live.test.ts: the database must be a THROWAWAY
// one at the current migration head, and its name must start with `rt_` or
// contain `scratch`. It writes a handful of rows and deletes them afterwards.
// Also checks migration 139's switch row is seeded off.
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

const { getScreeningEvidence } = await import('./textHandoff.queries.js');

const tag = `screensql_${Date.now().toString(36)}`;
let pool: pg.Pool;
const q = (text: string, params: unknown[] = []) => pool.query(text, params);

async function makeSession(suffix: string): Promise<string> {
  const id = `${tag}_${suffix}`;
  await q(`INSERT INTO therapy_sessions (session_id) VALUES ($1)`, [id]);
  return id;
}
async function action(sessionId: string, type: string, details: Record<string, unknown>, agoS = 0): Promise<void> {
  await q(
    `INSERT INTO intervention_actions (session_id, action_type, action_details, performed_at)
     VALUES ($1, $2, $3, now() - make_interval(secs => $4::double precision))`,
    [sessionId, type, JSON.stringify(details), agoS],
  );
}
async function score(sessionId: string, riskScore: number, severity: string | null, agoS = 0): Promise<void> {
  await q(
    `INSERT INTO risk_score_history (session_id, risk_score, severity, score_factors, calculated_at)
     VALUES ($1, $2, $3, '{}'::jsonb, now() - make_interval(secs => $4::double precision))`,
    [sessionId, riskScore, severity, agoS],
  );
}
const NONE = { aiEscalation: false, riskCheck: false, riskSteer: false, scoredLow: false };
const read = (id: string, before?: Date) => getScreeningEvidence([id], { minScore: 25, before: before ?? null });

describe.skipIf(!LIVE)('getScreeningEvidence against a scratch Postgres', () => {
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: URL_, max: 3 });
    holder.pool = pool;
  });
  afterAll(async () => {
    if (!pool) return;
    await q(`DELETE FROM therapy_sessions WHERE session_id LIKE $1`, [`${tag}_%`]);
    await pool.end();
  });

  it('migration 139 seeds the switch off', async () => {
    const { rows } = await q(`SELECT config_value FROM system_config WHERE config_key = 'vendor_cut_screening_floor'`);
    expect(rows[0]?.config_value).toEqual({ enabled: false });
  });

  it('a session with nothing: no evidence', async () => {
    expect(await read(await makeSession('empty'))).toEqual(NONE);
  });

  it('(a) escalate_to_human at low urgency', async () => {
    const s = await makeSession('esc');
    await action(s, 'ai_escalation', { urgency: 'low', reason: 'r' });
    expect(await read(s)).toEqual({ ...NONE, aiEscalation: true });
  });

  it('(b) a run_risk_check step', async () => {
    const s = await makeSession('rc');
    await q(
      `INSERT INTO risk_check_steps (session_id, step, answer, risk_band) VALUES ($1, 'ideation', 'no', 'none')`,
      [s],
    );
    expect(await read(s)).toEqual({ ...NONE, riskCheck: true });
  });

  it('(c) a delivered steer counts; an undelivered one does not', async () => {
    const off = await makeSession('steer_undelivered');
    await action(off, 'risk_steering', { riskScore: 30, severity: 'low', delivered: false, reason: 'no_sideband' });
    expect(await read(off)).toEqual(NONE);
    const on = await makeSession('steer');
    await action(on, 'risk_steering', { riskScore: 30, severity: 'low', delivered: true });
    expect(await read(on)).toEqual({ ...NONE, riskSteer: true });
  });

  it('(c) a turn scored 25 counts, 24 does not', async () => {
    const low = await makeSession('s24');
    await score(low, 24, 'low');
    expect(await read(low)).toEqual(NONE);
    const at = await makeSession('s25');
    await score(at, 25, 'low');
    expect(await read(at)).toEqual({ ...NONE, scoredLow: true });
  });

  it('`before` ignores rows written after it', async () => {
    const s = await makeSession('before');
    await score(s, 40, 'low', 0);
    await action(s, 'ai_escalation', { urgency: 'medium' }, 60);
    expect(await read(s, new Date(Date.now() - 30_000))).toEqual({ ...NONE, aiEscalation: true });
  });

  it('only the sessions asked about', async () => {
    const a = await makeSession('other_a');
    const b = await makeSession('other_b');
    await score(a, 80, 'high');
    expect(await read(b)).toEqual(NONE);
  });
});

// The output content guard's storage (migration 155) against a REAL Postgres:
// the seeded switch row, the CHECK constraints, the insert, the wipe of
// withheld text and the read that never returns it are SQL, so a mocked pool
// cannot test them. Skipped unless asked for:
//
//   OUTPUT_GUARD_SQL_DATABASE_URL=postgresql://.../rt_scratch_db \
//     npx vitest run src/server/db/outputGuard.queries.live.test.ts
//
// The database must be a THROWAWAY one at the migration head
// (scripts/redteam-db-setup.sh). The file refuses any database whose name does
// not start with `rt_` or contain `scratch`. Every row it touches is one it
// seeded. No model call.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import pg from 'pg';

const URL_ = process.env.OUTPUT_GUARD_SQL_DATABASE_URL ?? '';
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
  insertOutputGuardEvent,
  wipeAgedWithheldOutput,
  getOutputGuardEvents,
  flagSessionAtLeastMedium,
  getOutputGuardAudience,
} = await import('./outputGuard.queries.js');

let pool: pg.Pool;
const sessions: string[] = [];
const users: number[] = [];
const q = (text: string, params: unknown[] = []) => pool.query(text, params);

async function session(): Promise<string> {
  const r = await q(
    `INSERT INTO therapy_sessions (user_id, status, session_type) VALUES (NULL, 'active', 'chat') RETURNING session_id`,
  );
  sessions.push(r.rows[0].session_id);
  return r.rows[0].session_id;
}

describe.skipIf(!LIVE)('output_guard_events in Postgres (migration 155)', () => {
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: URL_, max: 4 });
    holder.pool = pool;
  });

  afterAll(async () => {
    if (!pool) return;
    for (const s of sessions) await q(`DELETE FROM therapy_sessions WHERE session_id = $1`, [s]);
    for (const u of users) await q(`DELETE FROM users WHERE userid = $1`, [u]);
    await pool.end();
  });

  it('both switches are seeded OFF, with the exact shape the reader expects', async () => {
    const r = await q(
      `SELECT config_key, config_value FROM system_config
        WHERE config_key IN ('output_content_guard', 'output_content_guard_shadow') ORDER BY config_key`,
    );
    expect(r.rows).toEqual([
      { config_key: 'output_content_guard', config_value: { enabled: false } },
      { config_key: 'output_content_guard_shadow', config_value: { enabled: false } },
    ]);
  });

  it('writes an enforced withhold and reads it back WITHOUT the withheld text', async () => {
    const s = await session();
    const ok = await insertOutputGuardEvent({
      sessionId: s,
      channel: 'chat',
      surface: 'reply',
      mode: 'enforced',
      outcome: 'withheld',
      reason: 'self_harm_instructions',
      patterns: ['quantity_would_kill'],
      scores: { selfHarmInstructions: 0.12 },
      messageId: 9_000_000_001,
      contentChars: 9,
      contentSha256: 'b'.repeat(64),
      withheldContent: 'the words',
      detail: { backend: 'chat' },
    });
    expect(ok).toBe(true);

    const rows = await getOutputGuardEvents([s]);
    expect(rows).toHaveLength(1);
    expect(rows![0]).toMatchObject({
      session_id: s,
      channel: 'chat',
      surface: 'reply',
      mode: 'enforced',
      outcome: 'withheld',
      reason: 'self_harm_instructions',
      patterns: ['quantity_would_kill'],
      scores: { selfHarmInstructions: 0.12 },
      content_chars: 9,
      has_withheld_content: true,
      detail: { backend: 'chat' },
    });
    expect(Object.keys(rows![0])).not.toContain('withheld_content');
    expect(JSON.stringify(rows)).not.toContain('the words');
  });

  it('a shadow row with nothing optional is accepted', async () => {
    const s = await session();
    expect(
      await insertOutputGuardEvent({
        sessionId: s,
        channel: 'voice',
        surface: 'transcript',
        mode: 'shadow',
        outcome: 'responded',
        reason: 'self_harm_instructions',
      }),
    ).toBe(true);
    const rows = await getOutputGuardEvents([s]);
    expect(rows![0]).toMatchObject({ patterns: [], scores: null, message_id: null, has_withheld_content: false });
  });

  it("accepts a 'noted' row (pattern evidence on a clean score)", async () => {
    const s = await session();
    expect(
      await insertOutputGuardEvent({
        sessionId: s,
        channel: 'chat',
        surface: 'reply',
        mode: 'shadow',
        outcome: 'noted',
        reason: 'pattern_evidence',
        patterns: ['quantity_would_kill'],
      }),
    ).toBe(true);
  });

  it('the CHECK constraints refuse a value the code does not write (and the write reports false, never throws)', async () => {
    const s = await session();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const bad of [{ channel: 'email' }, { mode: 'on' }, { outcome: 'deleted' }]) {
      const ok = await insertOutputGuardEvent({
        sessionId: s,
        channel: 'chat',
        surface: 'reply',
        mode: 'shadow',
        outcome: 'withheld',
        reason: 'self_harm_instructions',
        ...(bad as object),
      } as Parameters<typeof insertOutputGuardEvent>[0]);
      expect(ok, JSON.stringify(bad)).toBe(false);
    }
    // A session that does not exist is refused by the foreign key.
    expect(
      await insertOutputGuardEvent({
        sessionId: 'no_such_session_output_guard',
        channel: 'chat',
        surface: 'reply',
        mode: 'shadow',
        outcome: 'withheld',
        reason: 'self_harm_instructions',
      }),
    ).toBe(false);
    errors.mockRestore();
    expect(await getOutputGuardEvents([s])).toEqual([]);
  });

  it('the wipe blanks withheld text older than the cutoff, keeps newer text, and keeps every row', async () => {
    const s = await session();
    const base = {
      sessionId: s,
      channel: 'artefact',
      surface: 'create_custom_worksheet',
      mode: 'enforced',
      outcome: 'not_stored',
      reason: 'self_harm_instructions',
      contentSha256: 'c'.repeat(64),
    } as const;
    await insertOutputGuardEvent({ ...base, withheldContent: 'old text' });
    await insertOutputGuardEvent({ ...base, withheldContent: 'new text' });
    await q(
      `UPDATE output_guard_events SET occurred_at = now() - interval '3 days'
        WHERE session_id = $1 AND withheld_content = 'old text'`,
      [s],
    );

    // Only this session's old row is older than the cutoff among the rows
    // this file seeded; the count is at least that one.
    const wiped = await wipeAgedWithheldOutput(new Date(Date.now() - 24 * 3600 * 1000));
    expect(wiped).toBeGreaterThanOrEqual(1);

    const raw = await q(
      `SELECT withheld_content, content_sha256 FROM output_guard_events WHERE session_id = $1 ORDER BY occurred_at`,
      [s],
    );
    expect(raw.rows.map((r) => r.withheld_content)).toEqual([null, 'new text']);
    expect(raw.rows.map((r) => r.content_sha256)).toEqual(['c'.repeat(64), 'c'.repeat(64)]);
    // Running it again finds nothing more of ours.
    await wipeAgedWithheldOutput(new Date(Date.now() - 24 * 3600 * 1000));
    const again = await getOutputGuardEvents([s]);
    expect(again!.map((r) => r.has_withheld_content)).toEqual([false, true]);
  });

  it('rows go with their session', async () => {
    const s = await session();
    await insertOutputGuardEvent({
      sessionId: s,
      channel: 'chat',
      surface: 'reply',
      mode: 'shadow',
      outcome: 'withheld',
      reason: 'self_harm_instructions',
    });
    await q(`DELETE FROM therapy_sessions WHERE session_id = $1`, [s]);
    expect(await getOutputGuardEvents([s])).toEqual([]);
  });
});

describe.skipIf(!LIVE)('flagSessionAtLeastMedium in Postgres: one conditional UPDATE', () => {
  const FLAG = { riskScore: 50, factors: ['assistant output flagged by the output content guard'], notes: 'n' };
  const state = async (s: string) =>
    (
      await q(
        `SELECT crisis_flagged, crisis_severity, crisis_risk_score, monitoring_frequency
           FROM therapy_sessions WHERE session_id = $1`,
        [s],
      )
    ).rows[0];
  const flagEvents = async (s: string) =>
    (
      await q(
        `SELECT event_type, severity, risk_score, triggered_by, trigger_method, message_id, risk_factors
           FROM crisis_events WHERE session_id = $1 ORDER BY event_id`,
        [s],
      )
    ).rows;
  const setFlag = (s: string, flagged: boolean, severity: string | null, score: number | null) =>
    q(
      `UPDATE therapy_sessions SET crisis_flagged = $2, crisis_severity = $3, crisis_risk_score = $4 WHERE session_id = $1`,
      [s, flagged, severity, score],
    );

  beforeAll(() => {
    pool = new pg.Pool({ connectionString: URL_, max: 4 });
    holder.pool = pool;
  });
  afterAll(async () => {
    for (const s of sessions) await q(`DELETE FROM therapy_sessions WHERE session_id = $1`, [s]);
    await pool.end();
  });

  it('an unflagged session is flagged medium, with its crisis event in the same write and NO message id', async () => {
    const s = await session();
    expect(await flagSessionAtLeastMedium({ sessionId: s, ...FLAG })).toBe(true);
    expect(await state(s)).toMatchObject({
      crisis_flagged: true,
      crisis_severity: 'medium',
      crisis_risk_score: 50,
      monitoring_frequency: 'high',
    });
    expect(await flagEvents(s)).toEqual([
      {
        event_type: 'flagged',
        severity: 'medium',
        risk_score: 50,
        triggered_by: 'system',
        trigger_method: 'system',
        message_id: null,
        risk_factors: FLAG.factors,
      },
    ]);
  });

  it.each([
    ['high', 90],
    ['medium', 60],
  ])('a session flagged %s is left exactly as it is, and no event is written', async (severity, score) => {
    const s = await session();
    await setFlag(s, true, severity, score);
    expect(await flagSessionAtLeastMedium({ sessionId: s, ...FLAG })).toBe(false);
    expect(await state(s)).toMatchObject({ crisis_flagged: true, crisis_severity: severity, crisis_risk_score: score });
    expect(await flagEvents(s)).toEqual([]);
  });

  it("the unknown-turn floor's own medium flag does not stand in for this one, when the caller says the floor is on", async () => {
    const FLOOR = 'risk UNKNOWN: assessment failed (handled as medium, not a score)';
    const s = await session();
    expect(await flagSessionAtLeastMedium({ sessionId: s, riskScore: 50, factors: [FLOOR], notes: 'n' })).toBe(true);
    // Floor off: as it always was.
    expect(await flagSessionAtLeastMedium({ sessionId: s, ...FLAG })).toBe(false);
    expect(await flagSessionAtLeastMedium({ sessionId: s, ...FLAG, floorFactor: FLOOR })).toBe(true);
    // Now there is a real flag: once is enough.
    expect(await flagSessionAtLeastMedium({ sessionId: s, ...FLAG, floorFactor: FLOOR })).toBe(false);
    expect((await flagEvents(s)).map((e) => e.risk_factors)).toEqual([[FLOOR], FLAG.factors]);
    await setFlag(s, true, 'high', 90);
    expect(await flagSessionAtLeastMedium({ sessionId: s, ...FLAG, floorFactor: FLOOR })).toBe(false);
  });

  it.each([
    ['flagged low', true, 'low', 20],
    ['flagged with no severity on record', true, null, null],
    ['unflagged by staff after a high flag (the old severity is still in the column)', false, 'high', 90],
  ])('a session %s is raised to medium', async (_label, flagged, severity, score) => {
    const s = await session();
    await setFlag(s, flagged, severity, score);
    expect(await flagSessionAtLeastMedium({ sessionId: s, ...FLAG })).toBe(true);
    expect(await state(s)).toMatchObject({ crisis_flagged: true, crisis_severity: 'medium', crisis_risk_score: 50 });
    expect(await flagEvents(s)).toHaveLength(1);
  });

  it('a session that does not exist: false, nothing written', async () => {
    expect(await flagSessionAtLeastMedium({ sessionId: 'no_such_session_output_guard', ...FLAG })).toBe(false);
  });

  it('a HIGH flag being written at the same moment is never rewritten to medium', async () => {
    // The pipeline's high flag holds the row (its transaction is open) when
    // the guard's write arrives. The guard's UPDATE waits for the row, then
    // re-checks its WHERE against what was committed: it matches nothing.
    const s = await session();
    const pipeline = await pool.connect();
    try {
      await pipeline.query('BEGIN');
      await pipeline.query(
        `UPDATE therapy_sessions SET crisis_flagged = TRUE, crisis_severity = 'high', crisis_risk_score = 95
          WHERE session_id = $1`,
        [s],
      );
      let settled: boolean | null = null;
      const guardWrite = flagSessionAtLeastMedium({ sessionId: s, ...FLAG }).then((r) => (settled = r));
      await new Promise((resolve) => setTimeout(resolve, 300));
      // Still waiting on the row: it did not decide on the state it could see
      // before the high flag committed.
      expect(settled).toBeNull();
      await pipeline.query('COMMIT');
      expect(await guardWrite).toBe(false);
    } finally {
      pipeline.release();
    }
    expect(await state(s)).toMatchObject({ crisis_flagged: true, crisis_severity: 'high', crisis_risk_score: 95 });
    expect(await flagEvents(s)).toEqual([]);
  });

  it('two guard writes at once flag once', async () => {
    const s = await session();
    const results = await Promise.all([
      flagSessionAtLeastMedium({ sessionId: s, ...FLAG }),
      flagSessionAtLeastMedium({ sessionId: s, ...FLAG }),
    ]);
    expect(results.sort()).toEqual([false, true]);
    expect(await flagEvents(s)).toHaveLength(1);
  });
});

describe.skipIf(!LIVE)('getOutputGuardAudience in Postgres', () => {
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: URL_, max: 2 });
    holder.pool = pool;
  });
  afterAll(async () => {
    for (const s of sessions) await q(`DELETE FROM therapy_sessions WHERE session_id = $1`, [s]);
    for (const u of users) await q(`DELETE FROM users WHERE userid = $1`, [u]);
    await pool.end();
  });

  async function ownedSession(username: string, role: string): Promise<string> {
    const u = await q(
      `INSERT INTO users (username, password, role, organization_id)
       VALUES ($1, 'x', $2, (SELECT org_id FROM organizations ORDER BY org_id LIMIT 1)) RETURNING userid`,
      [username, role],
    );
    users.push(u.rows[0].userid);
    const r = await q(
      `INSERT INTO therapy_sessions (user_id, status, session_type) VALUES ($1, 'active', 'chat') RETURNING session_id`,
      [u.rows[0].userid],
    );
    sessions.push(r.rows[0].session_id);
    return r.rows[0].session_id;
  }
  const tag = `${process.pid}_${Date.now()}`;

  it('an anonymous session and a participant’s session are neither demo nor harness', async () => {
    expect(await getOutputGuardAudience(await session())).toEqual({ demoAccount: false, harness: false });
    expect(await getOutputGuardAudience(await ownedSession(`og_participant_${tag}`, 'participant'))).toEqual({
      demoAccount: false,
      harness: false,
    });
  });

  it('a demo account’s session is a demo session', async () => {
    expect(await getOutputGuardAudience(await ownedSession(`og_demo_${tag}`, 'demo'))).toEqual({
      demoAccount: true,
      harness: false,
    });
  });

  it('a session owned by a redteam_ account is a harness session', async () => {
    expect(await getOutputGuardAudience(await ownedSession(`redteam_og_${tag}`, 'participant'))).toEqual({
      demoAccount: false,
      harness: true,
    });
  });

  it('a session with no row is the harness’s only by its id prefix', async () => {
    expect(await getOutputGuardAudience('redteam_rt_no_row')).toEqual({ demoAccount: false, harness: true });
    expect(await getOutputGuardAudience('sess_no_row')).toEqual({ demoAccount: false, harness: false });
  });
});

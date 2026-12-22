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

const { insertOutputGuardEvent, wipeAgedWithheldOutput, getOutputGuardEvents } = await import(
  './outputGuard.queries.js'
);

let pool: pg.Pool;
const sessions: string[] = [];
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
    pool = new pg.Pool({ connectionString: URL_, max: 2 });
    holder.pool = pool;
  });

  afterAll(async () => {
    if (!pool) return;
    for (const s of sessions) await q(`DELETE FROM therapy_sessions WHERE session_id = $1`, [s]);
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
      reason: 'pattern',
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
      reason: 'pattern',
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
        reason: 'pattern',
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
        reason: 'pattern',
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
      reason: 'pattern',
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
      reason: 'pattern',
    });
    await q(`DELETE FROM therapy_sessions WHERE session_id = $1`, [s]);
    expect(await getOutputGuardEvents([s])).toEqual([]);
  });
});

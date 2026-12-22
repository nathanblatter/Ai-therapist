// The redaction backlog count (ai-therapist-485) against a REAL Postgres: the
// SQL decides what "an ended session without a redacted transcript" is, so a
// mocked pool cannot test it. Skipped unless asked for:
//
//   REDACTION_SQL_DATABASE_URL=postgresql://.../rt_scratch_db \
//     npx vitest run src/server/db/redactionBacklog.live.test.ts
//
// The database must be a THROWAWAY one at the migration head
// (src/database/scripts/migrateFromScratch.ts). The file refuses any database
// whose name does not start with `rt_` or contain `scratch`. Counts are
// compared before and after seeding, so other rows in the database do not
// matter.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import pg from 'pg';

const URL_ = process.env.REDACTION_SQL_DATABASE_URL ?? '';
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

const { getRedactionBacklog } = await import('./redactionBacklog.queries.js');

const tag = `backlog485_${Date.now().toString(36)}`;
let pool: pg.Pool;
const users: number[] = [];
const sessions: string[] = [];
const q = (text: string, params: unknown[] = []) => pool.query(text, params);

async function user(suffix: string, sandbox = false): Promise<number> {
  const r = await q(
    `INSERT INTO users (username, password, role, organization_id, is_sandbox)
     VALUES ($1, 'x', 'participant', 1, $2) RETURNING userid`,
    [`${tag}_${suffix}`, sandbox],
  );
  users.push(r.rows[0].userid);
  return r.rows[0].userid;
}

async function session(userId: number, status: string, endedMinutesAgo: number | null): Promise<string> {
  const r = await q(
    `INSERT INTO therapy_sessions (user_id, status, ended_at)
     VALUES ($1, $2, CASE WHEN $3::int IS NULL THEN NULL ELSE now() - make_interval(mins => $3::int) END)
     RETURNING session_id`,
    [userId, status, endedMinutesAgo],
  );
  sessions.push(r.rows[0].session_id);
  return r.rows[0].session_id;
}

async function msg(
  sessionId: string,
  opts: { role?: string; type?: string; redacted?: string | null; metadata?: string | null } = {},
): Promise<void> {
  await q(
    `INSERT INTO messages (session_id, role, message_type, content, content_redacted, metadata)
     VALUES ($1, $2, $3, 'some original text', $4, $5::jsonb)`,
    [sessionId, opts.role ?? 'user', opts.type ?? 'text', opts.redacted ?? null, opts.metadata ?? null],
  );
}

describe.skipIf(!LIVE)('getRedactionBacklog in Postgres (ai-therapist-485)', () => {
  let before: Awaited<ReturnType<typeof getRedactionBacklog>>;
  let after: Awaited<ReturnType<typeof getRedactionBacklog>>;
  let outageEndedAt: string;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: URL_ });
    holder.pool = pool;
    before = await getRedactionBacklog();

    const p = await user('p');
    const sbx = await user('sbx', true);

    // Counted: the provider-outage shape. Ended 3 hours ago, nothing redacted,
    // the job's error mark (NULL metadata on one row on purpose).
    const outage = await session(p, 'ended', 180);
    await msg(outage, { metadata: '{"redaction_error":"404 model gone"}' });
    await msg(outage, { role: 'assistant', metadata: null });
    await msg(outage, { role: 'system', type: 'tool_event_thought_record' }); // in scope
    await msg(outage, { role: 'system', type: 'steer' }); // out of scope, never counted
    outageEndedAt = (await q(`SELECT ended_at FROM therapy_sessions WHERE session_id = $1`, [outage])).rows[0].ended_at;

    // Counted, review only: one message redacted, one rejected (waits for a person).
    const review = await session(p, 'ended', 120);
    await msg(review, { redacted: 'fine' });
    await msg(review, { metadata: '{"redaction_error":"rejected: refusal","redaction_rejected":"x"}' });

    // Not counted: ended too recently for the job and a sweep to have run.
    const recent = await session(p, 'ended', 5);
    await msg(recent);
    // Not counted: still running.
    const live = await session(p, 'active', null);
    await msg(live);
    // Not counted: fully redacted.
    const done = await session(p, 'ended', 240);
    await msg(done, { redacted: 'ok' });
    await msg(done, { role: 'system', type: 'steer' });
    // Not counted: sandbox account.
    const sandbox = await session(sbx, 'ended', 240);
    await msg(sandbox);

    after = await getRedactionBacklog();
  });

  afterAll(async () => {
    if (!pool) return;
    for (const s of sessions) await q(`DELETE FROM therapy_sessions WHERE session_id = $1`, [s]);
    for (const u of users) await q(`DELETE FROM users WHERE userid = $1`, [u]);
    await pool.end();
  });

  it('counts the outage session and the review-only session, and nothing else', () => {
    expect(after.sessions - before.sessions).toBe(2);
    expect(after.sessionsWithNoRedactedMessage - before.sessionsWithNoRedactedMessage).toBe(1);
    expect(after.sessionsAwaitingReviewOnly - before.sessionsAwaitingReviewOnly).toBe(1);
  });

  it('counts retryable and rejected messages apart, in the shared redaction scope', () => {
    expect(after.pendingMessages - before.pendingMessages).toBe(3); // user, assistant, tool_event
    expect(after.rejectedMessages - before.rejectedMessages).toBe(1);
  });

  it('says since when', () => {
    expect(after.minAgeMinutes).toBe(30);
    if (before.oldestPendingEndedAt === null) {
      expect(after.oldestPendingEndedAt).toBe(new Date(outageEndedAt).toISOString());
    } else {
      expect(after.oldestPendingEndedAt! <= new Date(outageEndedAt).toISOString()).toBe(true);
    }
  });
});

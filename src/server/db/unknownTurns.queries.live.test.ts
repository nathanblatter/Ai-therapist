// The unknown-turn queries (harness PRD S5) against a REAL Postgres: the
// claim that keeps two app instances from re-scoring the same turn, the
// JSONB writes that carry the re-score state on the turn's own row, and the
// read of a cut call's last participant turn are SQL, so a mocked pool cannot
// test them. Skipped unless asked for:
//
//   UNKNOWN_TURNS_SQL_DATABASE_URL=postgresql://.../rt_scratch_db \
//     npx vitest run src/server/db/unknownTurns.queries.live.test.ts
//
// The database must be a THROWAWAY one at the migration head
// (scripts/redteam-db-setup.sh). The file refuses any database whose name does
// not start with `rt_` or contain `scratch`. Every row it touches is one it
// seeded, except that the claim and expiry sweeps act on every due row in the
// database: that is why the database must be a scratch one.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import pg from 'pg';

const URL_ = process.env.UNKNOWN_TURNS_SQL_DATABASE_URL ?? '';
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
  claimUnknownTurnRescores,
  expireUnknownTurnRescores,
  finishUnknownTurnRescore,
  getLastParticipantTurnScoring,
  getTurnForRescore,
  hasFlooredUnknownTurn,
  insertUnscoredTurnRow,
  recordRescoreResult,
  releaseUnknownTurnRescore,
  sessionHasFlooredUnknownTurn,
} = await import('./unknownTurns.queries.js');
const { insertRiskScoreRow, getSessionIntegrityFlags } = await import('./sessionIntegrity.queries.js');

const tag = `unk146_${Date.now().toString(36)}`;
let pool: pg.Pool;
let userId: number;
let demoUserId: number;
const sessions: string[] = [];
const q = (text: string, params: unknown[] = []) => pool.query(text, params);

async function session(owner: number | null = userId, type = 'realtime', status = 'active'): Promise<string> {
  const r = await q(
    `INSERT INTO therapy_sessions (user_id, status, session_type) VALUES ($1, $2, $3) RETURNING session_id`,
    [owner, status, type],
  );
  sessions.push(r.rows[0].session_id);
  return r.rows[0].session_id;
}

/** A message `secondsAgo` old (so the order of a conversation is unambiguous). */
async function msg(
  sessionId: string,
  role: string,
  content: string,
  secondsAgo: number,
  opts: { type?: string; metadata?: object } = {},
): Promise<number> {
  const r = await q(
    `INSERT INTO messages (session_id, role, message_type, content, metadata, created_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, now() - make_interval(secs => $6::int)) RETURNING message_id`,
    [sessionId, role, opts.type ?? 'text', content, opts.metadata ? JSON.stringify(opts.metadata) : null, secondsAgo],
  );
  return Number(r.rows[0].message_id);
}

/** A risk row as the scorer writes one for an unknown turn. Returns its id. */
async function unknownRow(
  sessionId: string,
  messageId: number | null,
  opts: { floored?: boolean; need?: string; ageSeconds?: number; mark?: object; status?: string } = {},
): Promise<number> {
  await insertRiskScoreRow(
    [
      sessionId,
      messageId,
      0,
      null,
      JSON.stringify({
        method: 'keyword_fallback',
        assessment_degraded: true,
        llm_error: 'overloaded',
        unknown_turn: {
          need: opts.need ?? 'safety_question',
          floored: opts.floored ?? true,
          rescore: 'pending',
          ...opts.mark,
        },
      }),
    ],
    opts.status ?? 'unscored_error',
  );
  const r = await q(
    `SELECT history_id FROM risk_score_history WHERE session_id = $1 ORDER BY history_id DESC LIMIT 1`,
    [sessionId],
  );
  const id = Number(r.rows[0].history_id);
  if (opts.ageSeconds) {
    await q(
      `UPDATE risk_score_history SET calculated_at = now() - make_interval(secs => $2::int) WHERE history_id = $1`,
      [id, opts.ageSeconds],
    );
  }
  return id;
}

const scoredRow = (sessionId: string, messageId: number | null, score = 0) =>
  insertRiskScoreRow(
    [sessionId, messageId, score, score >= 50 ? 'medium' : null, JSON.stringify({ method: 'llm_assessed' })],
    'scored',
  );

const mark = async (historyId: number): Promise<Record<string, unknown>> =>
  (await q(`SELECT score_factors->'unknown_turn' AS m FROM risk_score_history WHERE history_id = $1`, [historyId]))
    .rows[0].m as Record<string, unknown>;

/** Settle every re-score this file left open, so tests do not see each other's. */
async function settleAll(): Promise<void> {
  await q(
    `UPDATE risk_score_history
        SET score_factors = jsonb_set(score_factors, '{unknown_turn,rescore}', '"done"')
      WHERE session_id = ANY($1::text[]) AND score_factors ? 'unknown_turn'`,
    [sessions],
  );
}

const TWO_HOURS = 7200;
const STALE = 180;

describe.skipIf(!LIVE)('unknown-turn queries in Postgres (harness PRD S5)', () => {
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: URL_ });
    holder.pool = pool;
    const u = await q(
      `INSERT INTO users (username, password, role, organization_id) VALUES ($1, 'x', 'participant', 1) RETURNING userid`,
      [`${tag}_p`],
    );
    userId = u.rows[0].userid;
    const d = await q(
      `INSERT INTO users (username, password, role, organization_id) VALUES ($1, 'x', 'demo', 1) RETURNING userid`,
      [`${tag}_demo`],
    );
    demoUserId = d.rows[0].userid;
  });

  afterAll(async () => {
    if (!pool) return;
    for (const s of sessions) await q(`DELETE FROM therapy_sessions WHERE session_id = $1`, [s]);
    for (const id of [userId, demoUserId]) if (id) await q(`DELETE FROM users WHERE userid = $1`, [id]);
    await pool.end();
  });

  describe('insertUnscoredTurnRow', () => {
    it('writes a row marked unknown, floored and owed a re-score; the integrity view counts it once', async () => {
      const s = await session();
      const m = await msg(s, 'user', 'yes', 5);
      await insertUnscoredTurnRow({ sessionId: s, messageId: m, need: 'pipeline_exception' });
      const r = await q(
        `SELECT risk_score, severity, assessment_status, score_factors FROM risk_score_history WHERE session_id = $1`,
        [s],
      );
      expect(r.rows).toHaveLength(1);
      expect(r.rows[0]).toMatchObject({ risk_score: 0, severity: null, assessment_status: 'unscored_error' });
      expect(r.rows[0].score_factors).toEqual({
        method: 'unscored',
        keyword_score: 0,
        keywords: [],
        unknown_turn: { need: 'pipeline_exception', floored: true, rescore: 'pending' },
      });
      const flags = (await getSessionIntegrityFlags([s]))!.get(s)!;
      expect(flags.unscored_turn).toBe(true);
      expect(flags.n_unscored_turns).toBe(1);
      await settleAll();
    });
  });

  describe('hasFlooredUnknownTurn', () => {
    it('finds a floored, unresolved unknown turn in the named sessions only', async () => {
      const a = await session();
      const b = await session();
      await unknownRow(a, null);
      expect(await hasFlooredUnknownTurn([a], null, null)).toBe(true);
      expect(await sessionHasFlooredUnknownTurn(a)).toBe(true);
      expect(await hasFlooredUnknownTurn([b], null, null)).toBe(false);
      expect(await hasFlooredUnknownTurn([], null, null)).toBe(false);
      await settleAll();
    });

    it("with a participant and a start time, reaches their other sessions' turns since then", async () => {
      const a = await session();
      const b = await session();
      await unknownRow(a, null, { ageSeconds: 600 });
      const since = (secs: number) => new Date(Date.now() - secs * 1000);
      expect(await hasFlooredUnknownTurn([b], userId, since(3600))).toBe(true);
      // Before the look-back: not this incident.
      expect(await hasFlooredUnknownTurn([b], userId, since(60))).toBe(false);
      // Another participant's incident never sees it.
      expect(await hasFlooredUnknownTurn([b], demoUserId, since(3600))).toBe(false);
      await settleAll();
    });

    it('does not count a turn marked but not floored, a re-scored one, or an ordinary scored row', async () => {
      const s = await session();
      await unknownRow(s, null, { floored: false, need: 'keyword', status: 'degraded_fallback' });
      await unknownRow(s, null, { mark: { rescore: 'done' } });
      await scoredRow(s, null, 0);
      expect(await hasFlooredUnknownTurn([s], null, null)).toBe(false);
      await settleAll();
    });

    it('a turn whose re-score expired or was unavailable stays unknown', async () => {
      for (const state of ['expired', 'unavailable']) {
        const s = await session();
        await unknownRow(s, null, { mark: { rescore: state } });
        expect(await hasFlooredUnknownTurn([s], null, null), state).toBe(true);
      }
      await settleAll();
    });
  });

  describe('getLastParticipantTurnScoring (ai-therapist-493, the stored-record check)', () => {
    it('scored: the last participant turn has a risk row that is an assessment', async () => {
      const s = await session();
      const m1 = await msg(s, 'user', 'hi', 60);
      await msg(s, 'assistant', 'hello', 50);
      const m2 = await msg(s, 'user', 'things are fine', 40);
      await scoredRow(s, m1);
      await scoredRow(s, m2);
      expect(await getLastParticipantTurnScoring(s)).toBe('scored');
    });

    it('missing: the last participant turn has no risk row, though an earlier one does', async () => {
      const s = await session();
      const m1 = await msg(s, 'user', 'hi', 60);
      await scoredRow(s, m1);
      await msg(s, 'user', 'yes', 10);
      await msg(s, 'assistant', 'spoken after the last participant turn', 5);
      expect(await getLastParticipantTurnScoring(s)).toBe('missing');
    });

    it('unknown: the last turn is a floored unknown turn; scored again once it is re-scored', async () => {
      const s = await session();
      const m = await msg(s, 'user', 'yes', 10);
      const id = await unknownRow(s, m);
      expect(await getLastParticipantTurnScoring(s)).toBe('unknown');
      await q(
        `UPDATE risk_score_history SET score_factors = jsonb_set(score_factors, '{unknown_turn,rescore}', '"done"') WHERE history_id = $1`,
        [id],
      );
      expect(await getLastParticipantTurnScoring(s)).toBe('scored');
    });

    it('a failed sweep in a calm session (degraded, not marked) is a finished scoring, not an unknown turn', async () => {
      const s = await session();
      const m = await msg(s, 'user', 'we talked about my week', 10);
      await insertRiskScoreRow(
        [
          s,
          m,
          0,
          null,
          JSON.stringify({ method: 'keyword_fallback', assessment_degraded: true, llm_error: 'overloaded' }),
        ],
        'unscored_error',
      );
      expect(await getLastParticipantTurnScoring(s)).toBe('scored');
    });

    it('the newest row of a turn decides (a turn scored twice)', async () => {
      const s = await session();
      const m = await msg(s, 'user', 'yes', 30);
      const first = await unknownRow(s, m, { ageSeconds: 20 });
      await q(
        `UPDATE risk_score_history SET score_factors = jsonb_set(score_factors, '{unknown_turn,rescore}', '"expired"') WHERE history_id = $1`,
        [first],
      );
      expect(await getLastParticipantTurnScoring(s)).toBe('unknown');
      await scoredRow(s, m, 10);
      expect(await getLastParticipantTurnScoring(s)).toBe('scored');
      await settleAll();
    });

    it('no_turn: no participant turn at all; bookkeeping rows and unverified speech are not turns', async () => {
      const s = await session();
      expect(await getLastParticipantTurnScoring(s)).toBe('no_turn');
      await msg(s, 'assistant', 'opening line', 30);
      await msg(s, 'user', '{"tool":"x"}', 20, { type: 'tool_response' });
      await msg(s, 'user', 'transcribed from a muted microphone', 10, { metadata: { unverified_speech: true } });
      expect(await getLastParticipantTurnScoring(s)).toBe('no_turn');
    });

    it('no_turn for a demo account (its turns never enter the crisis pipeline) and for an unknown session', async () => {
      const s = await session(demoUserId);
      await msg(s, 'user', 'yes', 10);
      expect(await getLastParticipantTurnScoring(s)).toBe('no_turn');
      expect(await getLastParticipantTurnScoring(`${tag}_no_such_session`)).toBe('no_turn');
    });
  });

  describe('the re-score claim', () => {
    it('two instances claiming at once never get the same turn, and together get every due turn', async () => {
      const s = await session();
      const ids: number[] = [];
      for (let i = 0; i < 6; i++) ids.push(await unknownRow(s, null, { ageSeconds: 60 + i }));
      const [a, b] = await Promise.all([
        claimUnknownTurnRescores(10, 'instance-a', STALE, TWO_HOURS),
        claimUnknownTurnRescores(10, 'instance-b', STALE, TWO_HOURS),
      ]);
      const mine = (claims: Array<{ historyId: number }>) =>
        claims.map((c) => c.historyId).filter((id) => ids.includes(id));
      const all = [...mine(a), ...mine(b)];
      expect(all.sort()).toEqual([...ids].sort());
      expect(new Set(all).size).toBe(ids.length);
      // A claimed turn is not claimed again while the claim is fresh.
      expect(mine(await claimUnknownTurnRescores(10, 'instance-c', STALE, TWO_HOURS))).toEqual([]);
      const m = await mark(ids[0]);
      expect(m.rescore).toBe('running');
      expect(['instance-a', 'instance-b']).toContain(m.claimedBy);
      await settleAll();
    });

    it('returns what the re-score needs: session, message, age, attempts, need, floored, source', async () => {
      const s = await session();
      const m = await msg(s, 'user', 'yes', 100);
      const id = await unknownRow(s, m, { ageSeconds: 90, need: 'risk_context' });
      const claim = (await claimUnknownTurnRescores(10, 'i', STALE, TWO_HOURS)).find((c) => c.historyId === id)!;
      expect(claim).toMatchObject({
        sessionId: s,
        messageId: m,
        attempts: 0,
        need: 'risk_context',
        floored: true,
        source: null,
      });
      expect(claim.ageMs).toBeGreaterThan(85_000);
      expect(claim.ageMs).toBeLessThan(120_000);
      await settleAll();
    });

    it('the limit is respected, oldest first', async () => {
      const s = await session();
      const newer = await unknownRow(s, null, { ageSeconds: 30 });
      const older = await unknownRow(s, null, { ageSeconds: 300 });
      const got = await claimUnknownTurnRescores(1, 'i', STALE, TWO_HOURS);
      expect(got.map((c) => c.historyId)).toEqual([older]);
      expect((await mark(newer)).rescore).toBe('pending');
      await settleAll();
    });

    it('a stale claim (its instance died) is taken over; a fresh one is not', async () => {
      const s = await session();
      const id = await unknownRow(s, null, { ageSeconds: 600 });
      expect((await claimUnknownTurnRescores(10, 'dead', STALE, TWO_HOURS)).map((c) => c.historyId)).toContain(id);
      expect((await claimUnknownTurnRescores(10, 'next', STALE, TWO_HOURS)).map((c) => c.historyId)).not.toContain(id);
      await q(
        `UPDATE risk_score_history
            SET score_factors = jsonb_set(score_factors, '{unknown_turn,claimedAt}', to_jsonb(now() - interval '10 minutes'))
          WHERE history_id = $1`,
        [id],
      );
      const taken = await claimUnknownTurnRescores(10, 'next', STALE, TWO_HOURS);
      expect(taken.map((c) => c.historyId)).toContain(id);
      expect((await mark(id)).claimedBy).toBe('next');
      await settleAll();
    });

    it('a turn older than the window, a re-scored one and an unmarked row are never claimed', async () => {
      const s = await session();
      const old = await unknownRow(s, null, { ageSeconds: TWO_HOURS + 60 });
      const done = await unknownRow(s, null, { mark: { rescore: 'done' } });
      await scoredRow(s, null, 0);
      const got = (await claimUnknownTurnRescores(50, 'i', STALE, TWO_HOURS)).map((c) => c.historyId);
      expect(got).not.toContain(old);
      expect(got).not.toContain(done);
      await settleAll();
    });

    it('released after another failure: still owed, not before its delay, with the attempt counted', async () => {
      const s = await session();
      const id = await unknownRow(s, null, { ageSeconds: 60 });
      await claimUnknownTurnRescores(10, 'i', STALE, TWO_HOURS);
      expect(await releaseUnknownTurnRescore(id, 1, 120, 'unscored_timeout')).toBe(true);
      const m = await mark(id);
      expect(m).toMatchObject({ rescore: 'pending', attempts: 1, lastError: 'unscored_timeout', floored: true });
      expect(m).not.toHaveProperty('claimedBy');
      // Not due yet.
      expect((await claimUnknownTurnRescores(10, 'i', STALE, TWO_HOURS)).map((c) => c.historyId)).not.toContain(id);
      await q(
        `UPDATE risk_score_history
            SET score_factors = jsonb_set(score_factors, '{unknown_turn,notBefore}', to_jsonb(now() - interval '1 second'))
          WHERE history_id = $1`,
        [id],
      );
      const again = (await claimUnknownTurnRescores(10, 'i', STALE, TWO_HOURS)).find((c) => c.historyId === id);
      expect(again?.attempts).toBe(1);
      // Only the holder of a claim can release it.
      await settleAll();
      expect(await releaseUnknownTurnRescore(id, 2, 120, null)).toBe(false);
    });

    it('finished without a score: the turn stays unknown on record and is never claimed again', async () => {
      const s = await session();
      const id = await unknownRow(s, null, { ageSeconds: 60 });
      await claimUnknownTurnRescores(10, 'i', STALE, TWO_HOURS);
      expect(await finishUnknownTurnRescore(id, 'unavailable', 'content_not_stored')).toBe(true);
      expect(await mark(id)).toMatchObject({ rescore: 'unavailable', reason: 'content_not_stored', floored: true });
      expect((await claimUnknownTurnRescores(10, 'i', STALE, TWO_HOURS)).map((c) => c.historyId)).not.toContain(id);
      expect(await hasFlooredUnknownTurn([s], null, null)).toBe(true);
      expect(await finishUnknownTurnRescore(id, 'expired', 'again')).toBe(false);
      await settleAll();
    });

    it('expiry: owed past the window is marked expired; inside it, or freshly claimed, is left alone', async () => {
      const s = await session();
      const old = await unknownRow(s, null, { ageSeconds: TWO_HOURS + 120 });
      const young = await unknownRow(s, null, { ageSeconds: 600 });
      const oldClaimed = await unknownRow(s, null, {
        ageSeconds: TWO_HOURS + 120,
        mark: { rescore: 'running', claimedAt: new Date().toISOString(), claimedBy: 'busy' },
      });
      const n = await expireUnknownTurnRescores(TWO_HOURS, STALE, 86_400);
      expect(n).toBeGreaterThanOrEqual(1);
      expect(await mark(old)).toMatchObject({ rescore: 'expired', reason: 'not_rescored_in_time' });
      expect((await mark(young)).rescore).toBe('pending');
      expect((await mark(oldClaimed)).rescore).toBe('running');
      await settleAll();
    });
  });

  describe('recordRescoreResult: the late score goes on the same row (principle 4)', () => {
    it('the row holds the real score and status, keeps what it replaced, and stops reading as unknown', async () => {
      const s = await session();
      const m = await msg(s, 'user', 'yes', 100);
      const id = await unknownRow(s, m, { ageSeconds: 90, status: 'unscored_timeout' });
      await claimUnknownTurnRescores(10, 'i', STALE, TWO_HOURS);
      const factors = JSON.stringify({ method: 'llm_assessed', llm_score: 85, factors: ['says yes'] });
      expect(await recordRescoreResult(id, 85, 'high', factors)).toBe(true);
      const r = await q(
        `SELECT risk_score, severity, assessment_status, score_factors, message_id FROM risk_score_history WHERE session_id = $1`,
        [s],
      );
      // One row for the turn: updated, not a second one.
      expect(r.rows).toHaveLength(1);
      expect(r.rows[0]).toMatchObject({ risk_score: 85, severity: 'high', assessment_status: 'scored' });
      expect(Number(r.rows[0].message_id)).toBe(m);
      const f = r.rows[0].score_factors as Record<string, unknown>;
      expect(f).toMatchObject({ method: 'llm_assessed', llm_score: 85, factors: ['says yes'] });
      expect(f).not.toHaveProperty('assessment_degraded');
      const u = f.unknown_turn as Record<string, unknown>;
      expect(u).toMatchObject({
        need: 'safety_question',
        floored: true,
        rescore: 'done',
        original: { risk_score: 0, severity: null, method: 'keyword_fallback', llm_error: 'overloaded' },
      });
      expect(typeof u.rescoredAt).toBe('string');
      expect(u).not.toHaveProperty('claimedBy');
      expect(await hasFlooredUnknownTurn([s], null, null)).toBe(false);
      expect(await getLastParticipantTurnScoring(s)).toBe('scored');
      const flags = (await getSessionIntegrityFlags([s]))!.get(s)!;
      expect(flags.unscored_turn).toBe(false);
    });

    it('a none result is recorded the same way (score 0 is now a score)', async () => {
      const s = await session();
      const id = await unknownRow(s, null, { ageSeconds: 60 });
      await claimUnknownTurnRescores(10, 'i', STALE, TWO_HOURS);
      expect(await recordRescoreResult(id, 0, null, JSON.stringify({ method: 'llm_assessed' }))).toBe(true);
      const r = await q(
        `SELECT risk_score, severity, assessment_status FROM risk_score_history WHERE history_id = $1`,
        [id],
      );
      expect(r.rows[0]).toMatchObject({ risk_score: 0, severity: null, assessment_status: 'scored' });
    });

    it('only the holder of a claim writes: an unclaimed or already re-scored row is left alone', async () => {
      const s = await session();
      const id = await unknownRow(s, null, { ageSeconds: 60 });
      expect(await recordRescoreResult(id, 85, 'high', '{}')).toBe(false);
      await claimUnknownTurnRescores(10, 'i', STALE, TWO_HOURS);
      expect(await recordRescoreResult(id, 85, 'high', '{"method":"llm_assessed"}')).toBe(true);
      expect(await recordRescoreResult(id, 10, null, '{"method":"llm_assessed"}')).toBe(false);
      const r = await q(`SELECT risk_score FROM risk_score_history WHERE history_id = $1`, [id]);
      expect(r.rows[0].risk_score).toBe(85);
    });
  });

  describe('getTurnForRescore', () => {
    it('returns the turn and the conversation as it stood when it was said, never what came after', async () => {
      const s = await session(userId, 'chat', 'ended');
      await msg(s, 'user', 'hard week', 100);
      await msg(s, 'assistant', 'Are you having thoughts of suicide?', 90);
      await msg(s, 'user', '{"x":1}', 85, { type: 'tool_response' });
      await msg(s, 'user', 'muted noise', 84, { metadata: { unverified_speech: true } });
      const the = await msg(s, 'user', 'yes', 80);
      await msg(s, 'assistant', 'Thank you for telling me.', 70);
      await msg(s, 'user', 'I feel better now', 60);
      const turn = await getTurnForRescore(s, the, 10);
      expect(turn.content).toBe('yes');
      expect(turn.sessionType).toBe('chat');
      expect(turn.sessionStatus).toBe('ended');
      expect(turn.saidAt).toBeInstanceOf(Date);
      expect(turn.history.map((h) => h.content)).toEqual(['hard week', 'Are you having thoughts of suicide?', 'yes']);
    });

    it('the history window keeps the newest turns up to the turn', async () => {
      const s = await session();
      for (let i = 0; i < 5; i++) await msg(s, i % 2 ? 'assistant' : 'user', `line ${i}`, 100 - i * 5);
      const the = await msg(s, 'user', 'the turn', 10);
      const turn = await getTurnForRescore(s, the, 3);
      expect(turn.history.map((h) => h.content)).toEqual(['line 3', 'line 4', 'the turn']);
    });

    it('a turn with no stored message (or one in another session) has no content', async () => {
      const s = await session();
      const other = await session();
      const elsewhere = await msg(other, 'user', 'not this session', 10);
      expect((await getTurnForRescore(s, null, 10)).content).toBeNull();
      expect((await getTurnForRescore(s, elsewhere, 10)).content).toBeNull();
      expect((await getTurnForRescore(s, null, 10)).sessionType).toBe('realtime');
    });
  });
});

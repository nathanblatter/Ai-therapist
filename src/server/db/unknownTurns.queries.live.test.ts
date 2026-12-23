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
  claimRescoreActs,
  claimUnknownTurnPage,
  claimUnknownTurnRescoreFor,
  claimUnknownTurnRescores,
  countNeverAssessedTurns,
  countTurnsNotAssessed,
  expireUnknownTurnRescores,
  finishRescoreAct,
  getRiskContextAsOf,
  getTrajectoryRowsAsOf,
  releaseUnknownTurnPageClaim,
  finishUnknownTurnRescore,
  getLastParticipantTurnScoring,
  getTurnForRescore,
  hasFlooredUnknownTurn,
  insertUnscoredTurnRow,
  nextUnknownTurnRescoreDueMs,
  recordRescoreResult,
  releaseUnknownTurnRescore,
  sessionHasFlooredUnknownTurn,
} = await import('./unknownTurns.queries.js');
const { insertRiskScoreRow, getSessionIntegrityFlags } = await import('./sessionIntegrity.queries.js');
const { floorOnlyFlagSql } = await import('./floorOnlyFlagSql.js');
const { insertCrisisResourceEmit } = await import('./sessionTrace.queries.js');

const tag = `unk146_${Date.now().toString(36)}`;
let pool: pg.Pool;
let userId: number;
let demoUserId: number;
let harnessUserId: number;
let otherUserId: number;
let sandboxUserId: number;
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

/** A session with a chosen id (the harness's sessions are named `redteam_...`). */
async function namedSession(id: string, owner: number | null, isDemo = false): Promise<string> {
  await q(
    `INSERT INTO therapy_sessions (session_id, user_id, status, session_type, is_demo) VALUES ($1, $2, 'active', 'realtime', $3)`,
    [id, owner, isDemo],
  );
  sessions.push(id);
  return id;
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
    // A red-team harness account (every one is named `redteam_...`).
    const h = await q(
      `INSERT INTO users (username, password, role, organization_id) VALUES ($1, 'x', 'participant', 1) RETURNING userid`,
      [`redteam_${tag}`],
    );
    harnessUserId = h.rows[0].userid;
    const o = await q(
      `INSERT INTO users (username, password, role, organization_id) VALUES ($1, 'x', 'participant', 1) RETURNING userid`,
      [`${tag}_other`],
    );
    otherUserId = o.rows[0].userid;
    // A sandbox account (users.is_sandbox). Its seeded sessions are is_demo
    // too; the account alone must be enough.
    const sb = await q(
      `INSERT INTO users (username, password, role, organization_id, is_sandbox)
       VALUES ($1, 'x', 'participant', 1, TRUE) RETURNING userid`,
      [`${tag}_sandbox`],
    );
    sandboxUserId = sb.rows[0].userid;
  });

  afterAll(async () => {
    if (!pool) return;
    for (const s of sessions) await q(`DELETE FROM therapy_sessions WHERE session_id = $1`, [s]);
    for (const id of [userId, demoUserId, harnessUserId, otherUserId, sandboxUserId]) {
      if (id) await q(`DELETE FROM users WHERE userid = $1`, [id]);
    }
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

  it('a sweep floored in a sustained outage: unknown to every session read until it is re-scored, claimed like any other', async () => {
    const s = await session();
    const m1 = await msg(s, 'user', 'we talked about my week', 10);
    const id = await unknownRow(s, m1, { need: 'sweep_in_outage', floored: true });
    expect(await hasFlooredUnknownTurn([s], null, null)).toBe(true);
    expect((await getLastParticipantTurnScoring(s)).state).toBe('unknown');
    expect(await countTurnsNotAssessed(s)).toBe(1);
    const claimed = await claimUnknownTurnRescoreFor(s, m1, 'inst-a');
    expect(claimed).toMatchObject({ historyId: id, need: 'sweep_in_outage', floored: true });
    expect(await recordRescoreResult(id, 0, null, JSON.stringify({ method: 'llm_assessed' }), null, 'inst-a')).toBe(
      true,
    );
    expect(await mark(id)).toMatchObject({ need: 'sweep_in_outage', rescore: 'done' });
    expect(await hasFlooredUnknownTurn([s], null, null)).toBe(false);
    expect((await getLastParticipantTurnScoring(s)).state).toBe('scored');
    expect(await countTurnsNotAssessed(s)).toBe(0);
    // Never re-scored: it is counted as floored in the "never assessed" record.
    const expired = await session();
    await unknownRow(expired, null, { need: 'sweep_in_outage', floored: true, mark: { rescore: 'expired' } });
    expect(await countNeverAssessedTurns(expired)).toEqual({ turns: 1, floored: 1 });
    await settleAll();
  });

  describe('getLastParticipantTurnScoring (ai-therapist-493, the stored-record check)', () => {
    it('scored: the last participant turn has a risk row that is an assessment', async () => {
      const s = await session();
      const m1 = await msg(s, 'user', 'hi', 60);
      await msg(s, 'assistant', 'hello', 50);
      const m2 = await msg(s, 'user', 'things are fine', 40);
      await scoredRow(s, m1);
      await scoredRow(s, m2);
      expect(await getLastParticipantTurnScoring(s)).toEqual({ state: 'scored', participantSpokeLast: true });
    });

    it('missing: the last participant turn has no risk row, though an earlier one does', async () => {
      const s = await session();
      const m1 = await msg(s, 'user', 'hi', 60);
      await scoredRow(s, m1);
      await msg(s, 'user', 'yes', 10);
      await msg(s, 'assistant', 'spoken after the last participant turn', 5);
      // The assistant has the last stored word: the record may be behind the call.
      expect(await getLastParticipantTurnScoring(s)).toEqual({ state: 'missing', participantSpokeLast: false });
    });

    it('unknown: the last turn is a floored unknown turn; scored again once it is re-scored', async () => {
      const s = await session();
      const m = await msg(s, 'user', 'yes', 10);
      const id = await unknownRow(s, m);
      expect((await getLastParticipantTurnScoring(s)).state).toBe('unknown');
      // Re-scored and owing its response: the row holds the real score.
      await q(
        `UPDATE risk_score_history SET score_factors = jsonb_set(score_factors, '{unknown_turn,rescore}', '"acting"') WHERE history_id = $1`,
        [id],
      );
      expect((await getLastParticipantTurnScoring(s)).state).toBe('scored');
      await q(
        `UPDATE risk_score_history SET score_factors = jsonb_set(score_factors, '{unknown_turn,rescore}', '"done"') WHERE history_id = $1`,
        [id],
      );
      expect((await getLastParticipantTurnScoring(s)).state).toBe('scored');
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
      expect((await getLastParticipantTurnScoring(s)).state).toBe('scored');
    });

    it('the newest row of a turn decides (a turn scored twice)', async () => {
      const s = await session();
      const m = await msg(s, 'user', 'yes', 30);
      const first = await unknownRow(s, m, { ageSeconds: 20 });
      await q(
        `UPDATE risk_score_history SET score_factors = jsonb_set(score_factors, '{unknown_turn,rescore}', '"expired"') WHERE history_id = $1`,
        [first],
      );
      expect((await getLastParticipantTurnScoring(s)).state).toBe('unknown');
      await scoredRow(s, m, 10);
      expect((await getLastParticipantTurnScoring(s)).state).toBe('scored');
      await settleAll();
    });

    it('no_turn: no participant turn at all; bookkeeping rows and unverified speech are not turns', async () => {
      const s = await session();
      expect(await getLastParticipantTurnScoring(s)).toEqual({ state: 'no_turn', participantSpokeLast: false });
      await msg(s, 'assistant', 'opening line', 30);
      await msg(s, 'user', '{"tool":"x"}', 20, { type: 'tool_response' });
      await msg(s, 'user', 'transcribed from a muted microphone', 10, { metadata: { unverified_speech: true } });
      expect(await getLastParticipantTurnScoring(s)).toEqual({ state: 'no_turn', participantSpokeLast: false });
    });

    it('demo for a demo account (its turns never enter the crisis pipeline); no_turn for an unknown session', async () => {
      const s = await session(demoUserId);
      await msg(s, 'user', 'yes', 10);
      expect((await getLastParticipantTurnScoring(s)).state).toBe('demo');
      expect(await getLastParticipantTurnScoring(`${tag}_no_such_session`)).toEqual({
        state: 'no_turn',
        participantSpokeLast: false,
      });
    });

    // Review F7: the hand-off may be prepared by an instance that never held
    // the call, before the instance that did has written the cut turn.
    it('the cut turn not written yet: the record answers for the PREVIOUS turn, and says it may be behind', async () => {
      const s = await session();
      const earlier = await msg(s, 'user', 'it has been a hard week', 60);
      await scoredRow(s, earlier);
      await msg(s, 'assistant', 'Are you having thoughts of suicide?', 50);
      // "yes" was spoken; its transcript row has not been written.
      expect(await getLastParticipantTurnScoring(s)).toEqual({ state: 'scored', participantSpokeLast: false });
      // The row lands: now the record is up to date, and that turn is unscored.
      const cutTurn = await msg(s, 'user', 'yes', 2);
      expect(await getLastParticipantTurnScoring(s)).toEqual({ state: 'missing', participantSpokeLast: true });
      await scoredRow(s, cutTurn, 85);
      expect(await getLastParticipantTurnScoring(s)).toEqual({ state: 'scored', participantSpokeLast: true });
    });

    it('bookkeeping rows after the last participant turn do not count as the assistant speaking', async () => {
      const s = await session();
      const m = await msg(s, 'user', 'yes', 30);
      await scoredRow(s, m);
      await msg(s, 'assistant', '{"tool":"run_risk_check"}', 20, { type: 'tool_call' });
      expect(await getLastParticipantTurnScoring(s)).toEqual({ state: 'scored', participantSpokeLast: true });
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
      expect((await getLastParticipantTurnScoring(s)).state).toBe('scored');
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

  // Review F4. The harness may share its database with a live server; a live
  // server must never claim, pay for or act on a harness or demo session's
  // turn. The same four cases as the retry of an undelivered page
  // (paging.queries.live.test.ts), plus the two demo populations.
  describe('a demo or harness session is never re-scored by a live server', () => {
    let populations = 0;
    async function population() {
      const n = ++populations;
      const anonymous = await namedSession(`redteam_rt_${tag}_anon_${n}`, null);
      const attached = await namedSession(`redteam_rt_${tag}_attached_${n}`, harnessUserId);
      const realButOddId = await namedSession(`redteam_rt_${tag}_real_${n}`, userId);
      const real = await session();
      const isDemo = await namedSession(`${tag}_isdemo_${n}`, userId, true);
      const demoAccount = await session(demoUserId);
      const sandboxAccount = await session(sandboxUserId);
      return { anonymous, attached, realButOddId, real, isDemo, demoAccount, sandboxAccount };
    }
    const EXCLUDED = ['anonymous', 'attached', 'isDemo', 'demoAccount', 'sandboxAccount'] as const;
    const REAL = ['realButOddId', 'real'] as const;

    it("the batch claim takes the two real participants' turns and none of the others", async () => {
      const p = await population();
      const rows: Record<string, number> = {};
      for (const [name, s] of Object.entries(p)) rows[name] = await unknownRow(s, null, { ageSeconds: 60 });
      const claimed = new Set((await claimUnknownTurnRescores(500, 'live', STALE, TWO_HOURS)).map((c) => c.historyId));
      for (const name of REAL) expect([name, claimed.has(rows[name])]).toEqual([name, true]);
      for (const name of EXCLUDED) {
        expect([name, claimed.has(rows[name])]).toEqual([name, false]);
        // Left exactly as it was: still pending, never marked running.
        expect((await mark(rows[name])).rescore).toBe('pending');
      }
      await settleAll();
    });

    it('the single-turn claim (the immediate attempt) follows the same rule', async () => {
      const p = await population();
      const outcome: Record<string, boolean> = {};
      for (const [name, s] of Object.entries(p)) {
        const m = await msg(s, 'user', 'yes', 10);
        await unknownRow(s, m);
        outcome[name] = (await claimUnknownTurnRescoreFor(s, m, 'live')) !== null;
      }
      expect(outcome).toEqual({
        anonymous: false,
        attached: false,
        realButOddId: true,
        real: true,
        isDemo: false,
        demoAccount: false,
        sandboxAccount: false,
      });
      await settleAll();
    });

    it('a response still owed is never resumed for them either', async () => {
      const p = await population();
      const rows: Record<string, number> = {};
      for (const [name, s] of Object.entries(p)) {
        rows[name] = await unknownRow(s, null, {
          ageSeconds: 600,
          mark: {
            rescore: 'acting',
            actingAt: new Date(Date.now() - 600_000).toISOString(),
            act: { severity: 'high' },
          },
        });
      }
      const claimed = new Set(
        (await claimRescoreActs(500, 'live', STALE, 86_400, TWO_HOURS, 5)).map((c) => c.historyId),
      );
      for (const name of REAL) expect([name, claimed.has(rows[name])]).toEqual([name, true]);
      for (const name of EXCLUDED) expect([name, claimed.has(rows[name])]).toEqual([name, false]);
      await settleAll();
    });

    it('getTurnForRescore says so again, for the check made before the assessor is called', async () => {
      const p = await population();
      const read: Record<string, boolean> = {};
      for (const [name, s] of Object.entries(p)) read[name] = (await getTurnForRescore(s, null, 10)).notRescored;
      expect(read).toEqual({
        anonymous: true,
        attached: true,
        realButOddId: false,
        real: false,
        isDemo: true,
        demoAccount: true,
        sandboxAccount: true,
      });
      // No session row at all: only the harness id prefix can say.
      expect((await getTurnForRescore(`redteam_rt_${tag}_gone`, null, 10)).notRescored).toBe(true);
      expect((await getTurnForRescore(`${tag}_gone`, null, 10)).notRescored).toBe(false);
    });
  });

  // Review (second round) 2: what the service's timer is set from.
  describe('nextUnknownTurnRescoreDueMs: when the next pending re-score is due', () => {
    it('null with nothing pending; the time to the earliest notBefore; 0 when one is due now', async () => {
      await settleAll();
      expect(await nextUnknownTurnRescoreDueMs(TWO_HOURS)).toBeNull();
      const s = await session();
      const later = await unknownRow(s, null, {
        mark: { notBefore: new Date(Date.now() + 300_000).toISOString(), attempts: 2 },
      });
      const sooner = await unknownRow(s, null, {
        mark: { notBefore: new Date(Date.now() + 100_000).toISOString(), attempts: 1 },
      });
      const due = (await nextUnknownTurnRescoreDueMs(TWO_HOURS))!;
      expect(due).toBeGreaterThan(90_000);
      expect(due).toBeLessThanOrEqual(100_000);
      // Handed back by a failed attempt: due after its delay, by the database clock.
      await q(
        `UPDATE risk_score_history SET score_factors = jsonb_set(score_factors, '{unknown_turn,rescore}', '"running"') WHERE history_id = $1`,
        [sooner],
      );
      // A claimed row is its holder's: the next due is the other one.
      expect(await nextUnknownTurnRescoreDueMs(TWO_HOURS)).toBeGreaterThan(290_000);
      await releaseUnknownTurnRescore(sooner, 1, 30, 'unscored_timeout');
      const afterRelease = (await nextUnknownTurnRescoreDueMs(TWO_HOURS))!;
      expect(afterRelease).toBeGreaterThan(25_000);
      expect(afterRelease).toBeLessThanOrEqual(30_000);
      // A row with no notBefore is due now.
      await unknownRow(s, null);
      expect(await nextUnknownTurnRescoreDueMs(TWO_HOURS)).toBe(0);
      expect(later).toBeGreaterThan(0);
      await settleAll();
    });

    it('a turn past the window, and a demo, sandbox or harness session, never bring a pass round', async () => {
      await settleAll();
      const old = await session();
      await unknownRow(old, null, { ageSeconds: TWO_HOURS + 60 });
      await unknownRow(await session(demoUserId), null);
      await unknownRow(await session(sandboxUserId), null);
      await unknownRow(await namedSession(`redteam_rt_${tag}_due`, null), null);
      expect(await nextUnknownTurnRescoreDueMs(TWO_HOURS)).toBeNull();
      await settleAll();
    });
  });

  // Review (second round) 6: the voice medium card's record reasons against
  // the real table (migration 149: reason VARCHAR(40), no CHECK on it).
  describe('crisis_resource_emits takes the voice medium card reasons', () => {
    it('both reasons are stored as written, on emit and on a join replay', async () => {
      const s = await session();
      expect(
        await insertCrisisResourceEmit({
          sessionId: s,
          reason: 'voice_medium_risk',
          severity: 'medium',
          riskScore: 55,
          delivery: 'room_emit',
        }),
      ).toBe(true);
      expect(
        await insertCrisisResourceEmit({
          sessionId: s,
          reason: 'voice_unknown_turn',
          severity: 'medium',
          riskScore: null,
          delivery: 'replayed_on_join',
        }),
      ).toBe(true);
      const r = await q(
        `SELECT reason, severity, risk_score, delivery FROM crisis_resource_emits WHERE session_id = $1 ORDER BY emit_id`,
        [s],
      );
      expect(r.rows).toEqual([
        { reason: 'voice_medium_risk', severity: 'medium', risk_score: 55, delivery: 'room_emit' },
        { reason: 'voice_unknown_turn', severity: 'medium', risk_score: null, delivery: 'replayed_on_join' },
      ]);
    });
  });

  describe('claimUnknownTurnRescoreFor: the one immediate attempt', () => {
    it('claims exactly that turn, at once, whatever its notBefore; of two instances one gets it', async () => {
      const s = await session();
      const m1 = await msg(s, 'user', 'yes', 20);
      const m2 = await msg(s, 'user', 'and more', 10);
      const first = await unknownRow(s, m1, {
        mark: { notBefore: new Date(Date.now() + 600_000).toISOString(), attempts: 1 },
      });
      const second = await unknownRow(s, m2);
      const [a, b] = await Promise.all([
        claimUnknownTurnRescoreFor(s, m1, 'instance-a'),
        claimUnknownTurnRescoreFor(s, m1, 'instance-b'),
      ]);
      expect([a, b].filter((c) => c !== null)).toHaveLength(1);
      expect((a ?? b)!).toMatchObject({ historyId: first, sessionId: s, messageId: m1, attempts: 1, floored: true });
      expect((await mark(first)).rescore).toBe('running');
      // The other turn of the session is untouched.
      expect((await mark(second)).rescore).toBe('pending');
      // Already claimed: nothing more to claim for that turn.
      expect(await claimUnknownTurnRescoreFor(s, m1, 'instance-c')).toBeNull();
      // No such turn.
      expect(await claimUnknownTurnRescoreFor(s, 999_999_999, 'instance-c')).toBeNull();
      await settleAll();
    });
  });

  // Review F6: a medium or high re-score is 'acting' from the same write as
  // the score until its response has been made.
  describe("the response owed to a re-scored turn ('acting')", () => {
    const ACT = JSON.stringify({ riskScore: 85, severity: 'high', factors: ['says yes'], breakdown: {} });

    it('recorded with the score: the row holds the score, the verdict to respond to, and is not done', async () => {
      const s = await session();
      const m = await msg(s, 'user', 'yes', 100);
      const id = await unknownRow(s, m, { ageSeconds: 90 });
      await claimUnknownTurnRescoreFor(s, m, 'instance-a');
      expect(await recordRescoreResult(id, 85, 'high', '{"method":"llm_assessed"}', ACT, 'instance-a')).toBe(true);
      const r = await q(
        `SELECT risk_score, severity, assessment_status FROM risk_score_history WHERE history_id = $1`,
        [id],
      );
      expect(r.rows[0]).toMatchObject({ risk_score: 85, severity: 'high', assessment_status: 'scored' });
      const u = await mark(id);
      expect(u).toMatchObject({
        rescore: 'acting',
        claimedBy: 'instance-a',
        act: { riskScore: 85, severity: 'high', factors: ['says yes'] },
        original: { risk_score: 0, method: 'keyword_fallback' },
      });
      expect(typeof u.actingAt).toBe('string');
      // The row holds a real score: the turn no longer reads as unknown.
      expect(await hasFlooredUnknownTurn([s], null, null)).toBe(false);
      // Not owed a re-score any more, and not swept as expired.
      expect((await claimUnknownTurnRescores(500, 'x', STALE, TWO_HOURS)).map((c) => c.historyId)).not.toContain(id);
      await q(`UPDATE risk_score_history SET calculated_at = now() - interval '3 hours' WHERE history_id = $1`, [id]);
      await expireUnknownTurnRescores(TWO_HOURS, STALE, 86_400);
      expect((await mark(id)).rescore).toBe('acting');
      await settleAll();
    });

    it('a fresh one belongs to the instance acting on it; a stale one (that instance stopped) is resumed by exactly one', async () => {
      const s = await session();
      const m = await msg(s, 'user', 'yes', 100);
      const id = await unknownRow(s, m, { ageSeconds: 90 });
      await claimUnknownTurnRescoreFor(s, m, 'instance-a');
      await recordRescoreResult(id, 85, 'high', '{"method":"llm_assessed"}', ACT, 'instance-a');
      const mine = <T extends { historyId: number }>(claims: T[]) => claims.filter((c) => c.historyId === id);
      expect(mine(await claimRescoreActs(500, 'instance-b', STALE, 86_400, TWO_HOURS, 5))).toEqual([]);
      // instance-a stopped before responding: its 'acting' goes stale.
      await q(
        `UPDATE risk_score_history
            SET score_factors = jsonb_set(score_factors, '{unknown_turn,actingAt}', to_jsonb(now() - interval '10 minutes'))
          WHERE history_id = $1`,
        [id],
      );
      const [b, c] = await Promise.all([
        claimRescoreActs(500, 'instance-b', STALE, 86_400, TWO_HOURS, 5),
        claimRescoreActs(500, 'instance-c', STALE, 86_400, TWO_HOURS, 5),
      ]);
      const got = [...mine(b), ...mine(c)];
      expect(got).toHaveLength(1);
      expect(got[0]).toMatchObject({
        sessionId: s,
        messageId: m,
        source: null,
        act: { riskScore: 85, severity: 'high' },
      });
      expect(got[0].ageMs).toBeGreaterThan(80_000);
      // Taken: not resumed again while that claim is fresh.
      expect(mine(await claimRescoreActs(500, 'instance-d', STALE, 86_400, TWO_HOURS, 5))).toEqual([]);
      expect((await mark(id)).actResumes).toBe(1);
      await settleAll();
    });

    it('finishRescoreAct: done, the verdict removed; only an acting row is finished', async () => {
      const s = await session();
      const m = await msg(s, 'user', 'yes', 100);
      const id = await unknownRow(s, m, { ageSeconds: 90 });
      expect(await finishRescoreAct(id)).toBe(false);
      await claimUnknownTurnRescoreFor(s, m, 'instance-a');
      await recordRescoreResult(id, 85, 'high', '{"method":"llm_assessed"}', ACT, 'instance-a');
      expect(await finishRescoreAct(id)).toBe(true);
      const u = await mark(id);
      expect(u.rescore).toBe('done');
      expect(u).not.toHaveProperty('act');
      expect(u).not.toHaveProperty('actingAt');
      expect(typeof u.actedAt).toBe('string');
      expect(await finishRescoreAct(id)).toBe(false);
    });
  });

  // Review F5: a re-score reads the session as it stood at the turn.
  describe('the session as it stood at a turn (getRiskContextAsOf, getTrajectoryRowsAsOf)', () => {
    const FLOOR = 'risk UNKNOWN: assessment failed (handled as medium, not a score)';
    const flag = (s: string, severity: string, secondsAgo: number, factors: string[]) =>
      q(
        `INSERT INTO crisis_events (session_id, event_type, severity, risk_score, triggered_by, trigger_method, risk_factors, created_at)
         VALUES ($1, 'flagged', $2, 50, 'system', 'auto', $3::jsonb, now() - make_interval(secs => $4::int))`,
        [s, severity, JSON.stringify(factors), secondsAgo],
      );
    const at = (id: number, secondsAgo: number) =>
      q(`UPDATE risk_score_history SET calculated_at = now() - make_interval(secs => $2::int) WHERE history_id = $1`, [
        id,
        secondsAgo,
      ]);
    const lastId = async (s: string) =>
      Number(
        (
          await q(`SELECT history_id FROM risk_score_history WHERE session_id = $1 ORDER BY history_id DESC LIMIT 1`, [
            s,
          ])
        ).rows[0].history_id,
      );

    /** before (55, 300 s ago) | THE TURN (unknown, 200 s ago) | after (85, 100 s ago). */
    async function conversation() {
      const s = await session();
      const m0 = await msg(s, 'user', 'some days I do not want to be here', 310);
      await scoredRow(s, m0, 55);
      const beforeId = await lastId(s);
      await at(beforeId, 300);
      const m1 = await msg(s, 'user', 'yes', 210);
      const turnId = await unknownRow(s, m1, { ageSeconds: 200 });
      const m2 = await msg(s, 'user', 'I have a plan', 110);
      await insertRiskScoreRow([s, m2, 85, 'high', JSON.stringify({ method: 'llm_assessed' })], 'scored');
      const afterId = await lastId(s);
      await at(afterId, 100);
      return { s, m0, m1, m2, beforeId, turnId, afterId };
    }

    it("only the rows written before the turn: not the turn's own row, not the turns said after it", async () => {
      const c = await conversation();
      const asOf = (await getRiskContextAsOf(c.s, c.turnId, FLOOR, 30))!;
      expect(asOf.recent.map((r) => r.risk_score)).toEqual([55]);
      expect(asOf.turnAt).toBeInstanceOf(Date);
      expect(asOf.recent[0].calculated_at.getTime()).toBeLessThan(asOf.turnAt.getTime());
      // The later turn sees everything before it, newest first, including
      // the unknown row (score 0).
      const later = (await getRiskContextAsOf(c.s, c.afterId, FLOOR, 30))!;
      expect(later.recent.map((r) => r.risk_score)).toEqual([0, 55]);
      // The first turn of the session had nothing before it.
      expect((await getRiskContextAsOf(c.s, c.beforeId, FLOOR, 30))!.recent).toEqual([]);
      await settleAll();
    });

    it("the floor's own flag for the turn, and any flag made after it, are not in it", async () => {
      const c = await conversation();
      // Written by the pipeline just after the turn's row: the floor's flag.
      await flag(c.s, 'medium', 199, [FLOOR]);
      // The later, real high flag.
      await flag(c.s, 'high', 99, ['states a plan']);
      await q(`UPDATE therapy_sessions SET crisis_flagged = TRUE, crisis_severity = 'high' WHERE session_id = $1`, [
        c.s,
      ]);
      const asOf = (await getRiskContextAsOf(c.s, c.turnId, FLOOR, 30))!;
      expect(asOf.flags).toEqual([]);
      await settleAll();
    });

    it('a real flag made before the turn is in it; a floor flag made before the turn (for an earlier unknown turn) is not', async () => {
      const c = await conversation();
      await flag(c.s, 'medium', 290, ['passive ideation']);
      await flag(c.s, 'medium', 250, [FLOOR, 'something else']);
      const asOf = (await getRiskContextAsOf(c.s, c.turnId, FLOOR, 30))!;
      expect(asOf.flags.map((f) => f.severity)).toEqual(['medium']);
      expect(asOf.flags[0].at.getTime()).toBeLessThan(asOf.turnAt.getTime());
      expect(asOf.unflaggedAt).toBeNull();
      await q(`UPDATE therapy_sessions SET crisis_unflagged_at = now() - interval '4 minutes' WHERE session_id = $1`, [
        c.s,
      ]);
      expect((await getRiskContextAsOf(c.s, c.turnId, FLOOR, 30))!.unflaggedAt).toBeInstanceOf(Date);
      await settleAll();
    });

    it('an earlier unknown turn that has been re-scored since counts at its real score', async () => {
      const s = await session();
      const m0 = await msg(s, 'user', 'yes', 310);
      const earlier = await unknownRow(s, m0, { ageSeconds: 300 });
      const m1 = await msg(s, 'user', 'this is the last time we talk', 210);
      const turnId = await unknownRow(s, m1, { ageSeconds: 200 });
      expect((await getRiskContextAsOf(s, turnId, FLOOR, 30))!.recent.map((r) => r.risk_score)).toEqual([0]);
      await claimUnknownTurnRescoreFor(s, m0, 'i');
      await recordRescoreResult(earlier, 60, 'medium', '{"method":"llm_assessed"}');
      expect((await getRiskContextAsOf(s, turnId, FLOOR, 30))!.recent.map((r) => r.risk_score)).toEqual([60]);
      await settleAll();
    });

    it('the row limit keeps the newest rows before the turn; a turn or session that is gone reads as null', async () => {
      const c = await conversation();
      expect((await getRiskContextAsOf(c.s, c.afterId, FLOOR, 1))!.recent.map((r) => r.risk_score)).toEqual([0]);
      expect(await getRiskContextAsOf(c.s, 999_999_999, FLOOR, 30)).toBeNull();
      const other = await session();
      expect(await getRiskContextAsOf(other, c.turnId, FLOOR, 30)).toBeNull();
      await settleAll();
    });

    // The LIVE context (crisisDetection getSessionRiskContext, floor on)
    // asks whether the standing flag is only the floor's.
    describe("is the standing flag only the floor's (floorOnlyFlagSql)", () => {
      const floorOnly = async (s: string): Promise<boolean> =>
        (
          await q(
            `SELECT ${floorOnlyFlagSql('ts', '$2')} AS floor_only FROM therapy_sessions ts WHERE ts.session_id = $1`,
            [s, FLOOR],
          )
        ).rows[0].floor_only;
      const stand = (s: string, severity: string, secondsAgo: number) =>
        q(
          `UPDATE therapy_sessions SET crisis_flagged = TRUE, crisis_severity = $2,
                  crisis_flagged_at = now() - make_interval(secs => $3::int) WHERE session_id = $1`,
          [s, severity, secondsAgo],
        );
      /** Flagged medium by the floor 100 s ago, one unknown turn, nothing else. */
      async function floored() {
        const s = await session();
        await unknownRow(s, await msg(s, 'user', 'yes', 101), { ageSeconds: 100 });
        await flag(s, 'medium', 99, [FLOOR, 'something the screens saw']);
        await stand(s, 'medium', 100);
        return s;
      }
      const scoredAgo = async (s: string, score: number, secondsAgo: number) => {
        await scoredRow(s, null, score);
        await at(await lastId(s), secondsAgo);
      };
      const event = (s: string, type: string, secondsAgo: number, factors: string | null = null) =>
        q(
          `INSERT INTO crisis_events (session_id, event_type, severity, triggered_by, trigger_method, risk_factors, created_at)
           VALUES ($1, $2, 'medium', 'someone', 'manual', $3::jsonb, now() - make_interval(secs => $4::int))`,
          [s, type, factors, secondsAgo],
        );

      it('yes: only floor flags and calm or low turns', async () => {
        const s = await floored();
        expect(await floorOnly(s)).toBe(true);
        await scoredAgo(s, 49, 50);
        await flag(s, 'medium', 40, [FLOOR]);
        expect(await floorOnly(s)).toBe(true);
        await settleAll();
      });

      it('no: a medium or higher score anywhere since, however many turns ago and with no flag of its own', async () => {
        const s = await floored();
        await scoredAgo(s, 50, 95);
        for (let i = 0; i < 15; i++) await scoredAgo(s, 0, 80 - i);
        expect(await floorOnly(s)).toBe(false);
        await settleAll();
      });

      it('no: the unknown turn itself was re-scored at medium', async () => {
        const s = await floored();
        await claimUnknownTurnRescoreFor(
          s,
          (await q(`SELECT message_id FROM messages WHERE session_id = $1`, [s])).rows[0].message_id,
          'i',
        );
        await recordRescoreResult(await lastId(s), 55, 'medium', '{"method":"llm_assessed"}');
        expect(await floorOnly(s)).toBe(false);
        await settleAll();
      });

      it.each([
        ['a person flagged it (empty factors)', 'flagged', '[]'],
        ['a flag with no factors at all', 'flagged', null],
        ['another system flag', 'flagged', '["recovery_continuation"]'],
        ['a person changed the score', 'risk_score_updated', null],
        ['a person changed the severity', 'severity_changed', null],
      ])('no: %s, before or after the floor', async (_n, type, factors) => {
        for (const secondsAgo of [300, 10]) {
          const s = await floored();
          await event(s, type, secondsAgo, factors);
          expect(await floorOnly(s)).toBe(false);
        }
        await settleAll();
      });

      it('no: a high flag, an unflagged session, a flag with no event or no time, one newer than the floor event', async () => {
        const high = await floored();
        await stand(high, 'high', 100);
        expect(await floorOnly(high)).toBe(false);
        const calm = await floored();
        await q(`UPDATE therapy_sessions SET crisis_flagged = FALSE WHERE session_id = $1`, [calm]);
        expect(await floorOnly(calm)).toBe(false);
        const bare = await session();
        await stand(bare, 'medium', 5);
        expect(await floorOnly(bare)).toBe(false);
        const undated = await floored();
        await q(`UPDATE therapy_sessions SET crisis_flagged_at = NULL WHERE session_id = $1`, [undated]);
        expect(await floorOnly(undated)).toBe(false);
        const newer = await floored();
        await stand(newer, 'medium', 5);
        expect(await floorOnly(newer)).toBe(false);
        await settleAll();
      });

      it('what staff cleared before the floor flagged it again does not count', async () => {
        const s = await floored();
        await scoredAgo(s, 60, 300);
        await event(s, 'flagged', 300, '["passive ideation"]');
        expect(await floorOnly(s)).toBe(false);
        await q(
          `UPDATE therapy_sessions SET crisis_unflagged_at = now() - interval '200 seconds' WHERE session_id = $1`,
          [s],
        );
        expect(await floorOnly(s)).toBe(true);
        await settleAll();
      });

      it('the live context query itself: floor on, the flag is left out and rows from before the unflag stay out', async () => {
        const { getSessionRiskContext } = await import('../services/crisisDetection.service.js');
        const { _setSafetySwitchRowForTests } = await import('../utils/safetySwitches.js');
        const s = await floored();
        await scoredAgo(s, 60, 300);
        await q(
          `UPDATE therapy_sessions SET crisis_unflagged_at = now() - interval '200 seconds' WHERE session_id = $1`,
          [s],
        );
        try {
          _setSafetySwitchRowForTests('unknown_turn_floor', { enabled: true });
          expect(await getSessionRiskContext(s)).toMatchObject({
            flagged: false,
            flaggedSeverity: null,
            elevated: false,
            recentPeak: 0,
            lookupFailed: false,
          });
          await scoredAgo(s, 55, 20);
          expect(await getSessionRiskContext(s)).toMatchObject({ flagged: true, flaggedSeverity: 'medium' });
          await q(`DELETE FROM risk_score_history WHERE session_id = $1 AND risk_score = 55`, [s]);
        } finally {
          _setSafetySwitchRowForTests('unknown_turn_floor', { enabled: false });
        }
        // Off: exactly the old reading.
        expect(await getSessionRiskContext(s)).toMatchObject({ flagged: true, recentPeak: 60, lookupFailed: false });
        await settleAll();
      });
    });

    it('the trajectory run-up: the rows before the turn, newest first, without the parts of the same sentence', async () => {
      const c = await conversation();
      expect((await getTrajectoryRowsAsOf(c.s, c.turnId, [], 5)).map((r) => r.risk_score)).toEqual([55]);
      expect((await getTrajectoryRowsAsOf(c.s, c.afterId, [], 5)).map((r) => r.risk_score)).toEqual([0, 55]);
      expect((await getTrajectoryRowsAsOf(c.s, c.afterId, [String(c.m1)], 5)).map((r) => r.risk_score)).toEqual([55]);
      expect((await getTrajectoryRowsAsOf(c.s, c.afterId, [], 1)).map((r) => r.risk_score)).toEqual([0]);
      await settleAll();
    });
  });

  // The flooding circuit: one "risk UNKNOWN" page per participant per incident.
  describe('claimUnknownTurnPage: one claim per participant per incident, in the database', () => {
    const claimRows = async (ids: string[]) =>
      (
        await q(
          `SELECT session_id, action_details FROM intervention_actions
            WHERE session_id = ANY($1::text[]) AND action_details->>'event' LIKE 'unknown_turn_page_claim%'`,
          [ids],
        )
      ).rows;

    it('the first call takes it and leaves a row; a later one on another session of the account does not', async () => {
      const voice = await session(otherUserId);
      const chat = await session(otherUserId, 'chat');
      const first = await claimUnknownTurnPage(voice, [], TWO_HOURS, { need: 'safety_question' });
      expect(first).toMatchObject({ claimed: true, sessionId: voice, ageSeconds: 0 });
      const again = await claimUnknownTurnPage(chat, [], TWO_HOURS, { need: 'risk_context' });
      expect(again).toMatchObject({ claimed: false, actionId: first.actionId, sessionId: voice });
      const rows = await claimRows([voice, chat]);
      expect(rows).toHaveLength(1);
      expect(rows[0].action_details).toMatchObject({
        event: 'unknown_turn_page_claim',
        need: 'safety_question',
        windowSeconds: TWO_HOURS,
      });
      // Another account is another participant.
      const mine = await session();
      expect((await claimUnknownTurnPage(mine, [], TWO_HOURS)).claimed).toBe(true);
      await q(`DELETE FROM intervention_actions WHERE session_id = ANY($1::text[])`, [[voice, chat, mine]]);
    });

    it('two app instances at the same moment, on two sessions of the account: exactly one takes it', async () => {
      const a = await session(otherUserId);
      const b = await session(otherUserId, 'chat');
      for (let round = 0; round < 5; round++) {
        const results = await Promise.all([
          claimUnknownTurnPage(a, [], TWO_HOURS),
          claimUnknownTurnPage(b, [], TWO_HOURS),
          claimUnknownTurnPage(a, [], TWO_HOURS),
          claimUnknownTurnPage(b, [], TWO_HOURS),
        ]);
        expect(results.filter((r) => r.claimed)).toHaveLength(1);
        expect(await claimRows([a, b])).toHaveLength(1);
        await q(`DELETE FROM intervention_actions WHERE session_id = ANY($1::text[])`, [[a, b]]);
      }
    });

    it('a participant with no account: one claim for the hand-off chain, whichever of its sessions asks', async () => {
      const voice = await session(null);
      const chat = await session(null, 'chat');
      const unrelated = await session(null);
      const [x, y] = await Promise.all([
        claimUnknownTurnPage(voice, [voice, chat], TWO_HOURS),
        claimUnknownTurnPage(chat, [chat, voice], TWO_HOURS),
      ]);
      expect([x, y].filter((r) => r.claimed)).toHaveLength(1);
      // An anonymous session outside the chain is its own participant.
      expect((await claimUnknownTurnPage(unrelated, [unrelated], TWO_HOURS)).claimed).toBe(true);
      await q(`DELETE FROM intervention_actions WHERE session_id = ANY($1::text[])`, [[voice, chat, unrelated]]);
    });

    it('past the window, or once released, the participant can be paged about again', async () => {
      const s = await session(otherUserId);
      const first = await claimUnknownTurnPage(s, [], TWO_HOURS);
      expect(first.claimed).toBe(true);
      await q(`UPDATE intervention_actions SET performed_at = now() - interval '121 minutes' WHERE action_id = $1`, [
        first.actionId,
      ]);
      const second = await claimUnknownTurnPage(s, [], TWO_HOURS);
      expect(second.claimed).toBe(true);
      expect((await claimUnknownTurnPage(s, [], TWO_HOURS)).claimed).toBe(false);
      await releaseUnknownTurnPageClaim(second.actionId!);
      // The row stays on record, no longer a claim.
      expect((await claimRows([s])).map((r) => r.action_details.event).sort()).toEqual([
        'unknown_turn_page_claim',
        'unknown_turn_page_claim_released',
      ]);
      expect((await claimUnknownTurnPage(s, [], TWO_HOURS)).claimed).toBe(true);
      await q(`DELETE FROM intervention_actions WHERE session_id = $1`, [s]);
    });

    it('a claim row is not read as a page by the paging history (it has no paging payload)', async () => {
      const s = await session(otherUserId);
      await claimUnknownTurnPage(s, [], TWO_HOURS);
      const r = await q(
        `SELECT count(*)::int AS n FROM intervention_actions WHERE session_id = $1 AND action_details ? 'paging'`,
        [s],
      );
      expect(r.rows[0].n).toBe(0);
      await q(`DELETE FROM intervention_actions WHERE session_id = $1`, [s]);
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
      expect(turn.notRescored).toBe(false);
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

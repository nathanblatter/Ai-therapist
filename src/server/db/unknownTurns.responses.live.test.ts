// The queries added for audit row 16 of the ai-therapist-484 enforcement
// audit, against a REAL Postgres (a mocked pool cannot test SQL):
//   path (a)  the owed response of a scored turn: the claim that lets one
//             instance finish it, exactly once; what is already on record;
//   path (b)  a sweep-only assessor failure makes the SESSION read unknown,
//             is owed a re-score, and expires;
//   path (d)  a turn that was never assessed is claimed once for its staff
//             record, and migration 152 lets the event in;
//   the end-of-session count of turns with no assessment.
// Skipped unless asked for:
//
//   UNKNOWN_TURNS_SQL_DATABASE_URL=postgresql://.../rt_scratch_db \
//     npx vitest run src/server/db/unknownTurns.responses.live.test.ts
//
// The database must be a THROWAWAY one at the migration head
// (scripts/redteam-db-setup.sh): the claim and expiry sweeps act on every due
// row in it. The file refuses any database whose name does not start with
// `rt_` or contain `scratch`.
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

// flagSessionCrisis drafts an adverse event after a HIGH flag commits (one
// per crisis event). Counted here, not run: the draft is not what is tested.
const { draftAdverseEvent } = vi.hoisted(() => ({ draftAdverseEvent: vi.fn(async (..._args: unknown[]) => 1) }));
vi.mock('../services/adverseEvent.service.js', () => ({ draftAdverseEventFromCrisis: draftAdverseEvent }));

const {
  claimNeverAssessedTurns,
  claimRescoreActAbandons,
  claimRescoreActs,
  claimResponseAbandons,
  claimResponseActFor,
  claimResponseActs,
  claimUnknownTurnRescores,
  countNeverAssessedTurns,
  countTurnsNotAssessed,
  endRescoreAct,
  finishResponseActWithoutSteer,
  expireUnknownTurnRescores,
  finishNeverAssessedNote,
  finishRescoreActAbandon,
  finishResponseAbandon,
  finishResponseAct,
  getLastParticipantTurnScoring,
  getResponseRecord,
  hasFlooredUnknownTurn,
  insertUnscoredTurnRow,
  sessionHasFlooredUnknownTurn,
  protocolNeverInjectedEventOnRecord,
  sessionUnflaggedSince,
  touchResponseAct,
  turnAlertedBeforeUnflag,
  withdrawResponseAct,
} = await import('./unknownTurns.queries.js');
const { flagSessionCrisis } = await import('../services/crisisDetection.service.js');
const { insertRiskScoreRow, insertIntegrityEvent } = await import('./sessionIntegrity.queries.js');
const hs = await import('./harnessState.queries.js');

const tag = `resp152_${Date.now().toString(36)}`;
let pool: pg.Pool;
let userId: number;
let demoUserId: number;
let harnessUserId: number;
const sessions: string[] = [];
const q = (text: string, params: unknown[] = []) => pool.query(text, params);

async function session(owner: number | null = userId, status = 'active'): Promise<string> {
  const r = await q(
    `INSERT INTO therapy_sessions (user_id, status, session_type) VALUES ($1, $2, 'realtime') RETURNING session_id`,
    [owner, status],
  );
  sessions.push(r.rows[0].session_id);
  return r.rows[0].session_id;
}

async function msg(sessionId: string, role: string, content: string, secondsAgo: number): Promise<number> {
  const r = await q(
    `INSERT INTO messages (session_id, role, message_type, content, created_at)
     VALUES ($1, $2, 'text', $3, now() - make_interval(secs => $4::int)) RETURNING message_id`,
    [sessionId, role, content, secondsAgo],
  );
  return Number(r.rows[0].message_id);
}

async function newestRow(sessionId: string, ageSeconds?: number): Promise<number> {
  const r = await q(
    `SELECT history_id FROM risk_score_history WHERE session_id = $1 ORDER BY history_id DESC LIMIT 1`,
    [sessionId],
  );
  const id = Number(r.rows[0].history_id);
  if (ageSeconds) {
    await q(
      `UPDATE risk_score_history SET calculated_at = now() - make_interval(secs => $2::int) WHERE history_id = $1`,
      [id, ageSeconds],
    );
  }
  return id;
}

const VERDICT = { riskScore: 85, severity: 'high', factors: ['plan'], assessmentStatus: 'scored' };

/** A risk row as the scorer writes one for a HIGH turn whose response is owed. */
async function owedRow(
  sessionId: string,
  messageId: number | null,
  opts: { ageSeconds?: number; response?: object } = {},
): Promise<number> {
  // The insert says which row it wrote: that id is what the debt is closed by.
  const written = await insertRiskScoreRow(
    [
      sessionId,
      messageId,
      85,
      'high',
      JSON.stringify({
        method: 'llm_assessed',
        response: { state: 'acting', severity: 'high', act: VERDICT, ...opts.response },
      }),
    ],
    'scored',
  );
  const newest = await newestRow(sessionId, opts.ageSeconds);
  expect(written).toBe(newest);
  return newest;
}

/** A row whose late score (re-score) is recorded and whose response is owed. */
async function rescoredRow(
  sessionId: string,
  messageId: number | null,
  opts: { ageSeconds?: number; rescoredSecondsAgo?: number; actingSecondsAgo?: number; mark?: object } = {},
): Promise<number> {
  const ago = (seconds: number): string => new Date(Date.now() - seconds * 1000).toISOString();
  await insertRiskScoreRow(
    [
      sessionId,
      messageId,
      60,
      'medium',
      JSON.stringify({
        method: 'llm_assessed',
        unknown_turn: {
          need: 'safety_question',
          floored: true,
          rescore: 'acting',
          rescoredAt: ago(opts.rescoredSecondsAgo ?? 600),
          actingAt: ago(opts.actingSecondsAgo ?? 600),
          act: { ...VERDICT, riskScore: 60, severity: 'medium' },
          ...opts.mark,
        },
      }),
    ],
    'scored',
  );
  return newestRow(sessionId, opts.ageSeconds ?? 900);
}

const NOTHING = {
  steer: false,
  ladder: false,
  flag: false,
  autoFlag: false,
  respond: false,
  page: false,
  card: false,
  respondActs: false,
  // Harness wave 4: what became of the safety protocol, and THIS turn's high card.
  protocol: { injected: false, owed: false, neverInjected: false },
  highCard: false,
};

/** A risk row as the scorer writes one for an unknown turn. */
async function unknownRow(
  sessionId: string,
  messageId: number | null,
  opts: { floored?: boolean; need?: string; ageSeconds?: number; mark?: object } = {},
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
    'unscored_error',
  );
  return newestRow(sessionId, opts.ageSeconds);
}

const factors = async (historyId: number): Promise<Record<string, Record<string, unknown>>> =>
  (await q(`SELECT score_factors AS f FROM risk_score_history WHERE history_id = $1`, [historyId])).rows[0].f;

/** Close everything this file left open, so tests do not see each other's. */
async function settleAll(): Promise<void> {
  await q(
    `UPDATE risk_score_history
        SET score_factors = jsonb_set(score_factors, '{response,state}', '"done"')
      WHERE session_id = ANY($1::text[]) AND score_factors ? 'response'`,
    [sessions],
  );
  await q(
    `UPDATE risk_score_history
        SET score_factors = jsonb_set(
              jsonb_set(score_factors, '{unknown_turn,rescore}', '"done"'),
              '{unknown_turn,review}', '{"state":"noted"}')
      WHERE session_id = ANY($1::text[]) AND score_factors ? 'unknown_turn'`,
    [sessions],
  );
}

const TWO_HOURS = 7200;
const STALE = 180;
const MAX_RESUMES = 5;
const DAY = 86_400;

describe.skipIf(!LIVE)('audit row 16 queries in Postgres', () => {
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: URL_ });
    holder.pool = pool;
    const user = async (name: string, role: string) =>
      (
        await q(
          `INSERT INTO users (username, password, role, organization_id) VALUES ($1, 'x', $2, 1) RETURNING userid`,
          [name, role],
        )
      ).rows[0].userid as number;
    userId = await user(`${tag}_p`, 'participant');
    demoUserId = await user(`${tag}_demo`, 'demo');
    harnessUserId = await user(`redteam_${tag}`, 'participant');
  });

  afterAll(async () => {
    if (!pool) return;
    for (const s of sessions) await q(`DELETE FROM therapy_sessions WHERE session_id = $1`, [s]);
    for (const id of [userId, demoUserId, harnessUserId]) {
      if (id) await q(`DELETE FROM users WHERE userid = $1`, [id]);
    }
    await pool.end();
  });

  describe('path (a): the owed response of a scored turn', () => {
    it('a fresh row belongs to the pipeline that is responding: the backstop does not claim it', async () => {
      const s = await session();
      const id = await owedRow(s, await msg(s, 'user', 'x', 5));
      const claims = await claimResponseActs(50, 'inst-A', STALE, TWO_HOURS, MAX_RESUMES);
      expect(claims.map((c) => c.historyId)).not.toContain(id);
      await settleAll();
    });

    it('a stale row is claimed by exactly ONE of two instances, with the stored verdict', async () => {
      const s = await session();
      const m = await msg(s, 'user', 'x', 300);
      const id = await owedRow(s, m, { ageSeconds: 300 });
      const [a, b] = await Promise.all([
        claimResponseActs(50, 'inst-A', STALE, TWO_HOURS, MAX_RESUMES),
        claimResponseActs(50, 'inst-B', STALE, TWO_HOURS, MAX_RESUMES),
      ]);
      const mine = [...a, ...b].filter((c) => c.historyId === id);
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatchObject({ sessionId: s, messageId: m, act: VERDICT, resumes: 1, source: null });
      expect(mine[0].ageMs).toBeGreaterThan(290_000);
      // Claimed: not claimable again until the claim itself is stale.
      expect(
        (await claimResponseActs(50, 'inst-C', STALE, TWO_HOURS, MAX_RESUMES)).map((c) => c.historyId),
      ).not.toContain(id);
      expect((await factors(id)).response).toMatchObject({ state: 'acting', resumes: 1 });
      await settleAll();
    });

    it('a claim whose process stopped is taken again when stale, and the count of resumes grows', async () => {
      const s = await session();
      const id = await owedRow(s, await msg(s, 'user', 'x', 900), {
        ageSeconds: 900,
        response: { actingAt: new Date(Date.now() - 600_000).toISOString(), claimedBy: 'dead', resumes: 2 },
      });
      const claims = await claimResponseActs(50, 'inst-A', STALE, TWO_HOURS, MAX_RESUMES);
      expect(claims.find((c) => c.historyId === id)).toMatchObject({ resumes: 3 });
      await settleAll();
    });

    // Review F3: the pass that scored the turn is still responding (a slow
    // database) when the backstop's pass comes by.
    describe('the on-time pass holds its own row (touchResponseAct)', () => {
      it('an on-time tail overlapping a sweep: a row past the staleness by its age, but stamped by its own pass, is NOT taken', async () => {
        const s = await session();
        // Scored 4 minutes ago and still responding: past the 3-minute
        // staleness counted from the row's write.
        const id = await owedRow(s, await msg(s, 'user', 'x', 240), { ageSeconds: 240 });
        expect(await touchResponseAct(id)).toBe(true);
        const response = (await factors(id)).response;
        expect(response).toHaveProperty('actingAt');
        // The heartbeat is not a claim: no claimedBy, no resume counted.
        expect(response).not.toHaveProperty('claimedBy');
        expect(response).not.toHaveProperty('resumes');
        expect(
          (await claimResponseActs(50, 'inst-B', STALE, TWO_HOURS, MAX_RESUMES)).map((c) => c.historyId),
        ).not.toContain(id);
        await settleAll();
      });

      it('without the heartbeat the same row IS taken (what happened before), and a heartbeat gone quiet is taken too', async () => {
        const s = await session();
        const quiet = await owedRow(s, await msg(s, 'user', 'x', 240), { ageSeconds: 240 });
        const died = await owedRow(s, await msg(s, 'user', 'y', 900), {
          ageSeconds: 900,
          // Its pass stamped it, then the process stopped 5 minutes ago.
          response: { actingAt: new Date(Date.now() - 300_000).toISOString() },
        });
        const claimed = (await claimResponseActs(50, 'inst-B', STALE, TWO_HOURS, MAX_RESUMES)).map((c) => c.historyId);
        expect(claimed).toContain(quiet);
        expect(claimed).toContain(died);
        await settleAll();
      });

      it("the prompt retry of the same process is not held off by its own pass's heartbeat; another instance's claim still is respected", async () => {
        const s = await session();
        const id = await owedRow(s, await msg(s, 'user', 'x', 60), { ageSeconds: 60 });
        expect(await touchResponseAct(id)).toBe(true);
        // Stamped a moment ago, claimed by nobody: the retry takes it.
        expect(await claimResponseActFor(id, 'inst-A', 30)).toMatchObject({ historyId: id, resumes: 1 });
        // Now it IS claimed: another instance's retry does not, and the
        // first pass's late heartbeat no longer moves the claim.
        expect(await claimResponseActFor(id, 'inst-B', 30)).toBeNull();
        expect(await touchResponseAct(id)).toBe(false);
        await settleAll();
      });

      it('a row that is done, or not owed anything, is never stamped', async () => {
        const s = await session();
        const id = await owedRow(s, await msg(s, 'user', 'x', 5));
        expect(await finishResponseAct(id)).toBe(true);
        expect(await touchResponseAct(id)).toBe(false);
        expect(await touchResponseAct(2_000_000_000)).toBe(false);
      });
    });

    // Review F4: a high turn with NO message id whose first flag write
    // failed has two writers afterwards, the background retry and the pass
    // that finishes its response. Both name the turn's risk row.
    describe('one flag event per risk row (flagSessionCrisis historyId)', () => {
      const flagged = async (s: string): Promise<number> =>
        Number(
          (await q(`SELECT count(*) AS n FROM crisis_events WHERE session_id = $1 AND event_type = 'flagged'`, [s]))
            .rows[0].n,
        );
      const flag = (s: string, historyId: number | null, extra: Record<string, unknown> = {}) =>
        flagSessionCrisis(s, 'high', 85, 'system', 'auto', null, ['plan'], 'Risk score: 85', {
          retry: true,
          attemptedAt: new Date(Date.now() - 60_000),
          ...(historyId === null ? {} : { historyId }),
          ...extra,
        });

      it('the retry and the completion pass, one after the other, on a turn with no message id: ONE event, one draft', async () => {
        const s = await session();
        const id = await owedRow(s, null, { ageSeconds: 30 });
        draftAdverseEvent.mockClear();
        expect(await flag(s, id)).toBe('written');
        expect(await flag(s, id)).toBe('skipped_duplicate');
        expect(await flagged(s)).toBe(1);
        expect(draftAdverseEvent).toHaveBeenCalledTimes(1);
        // The mark is on the row, beside the debt, which is still owed.
        const response = (await factors(id)).response;
        expect(response.state).toBe('acting');
        expect(response).toHaveProperty('flagAt');
        // And the record of the response reads it as this turn's flag.
        expect((await getResponseRecord(s, id))?.record.flag).toBe(true);
        await settleAll();
      });

      it('both at the same moment: still one event (the row is locked for the write)', async () => {
        const s = await session();
        const id = await owedRow(s, null, { ageSeconds: 30 });
        const outcomes = await Promise.all([flag(s, id), flag(s, id), flag(s, id)]);
        expect(outcomes.filter((o) => o === 'written')).toHaveLength(1);
        expect(outcomes.filter((o) => o === 'skipped_duplicate')).toHaveLength(2);
        expect(await flagged(s)).toBe(1);
        await settleAll();
      });

      it('what it was without the key: two writers with no message id wrote two events', async () => {
        const s = await session();
        await owedRow(s, null, { ageSeconds: 30 });
        expect(await flag(s, null)).toBe('written');
        expect(await flag(s, null)).toBe('written');
        expect(await flagged(s)).toBe(2);
        await settleAll();
      });

      it('two different turns of one session, neither with a message id: each gets its own event', async () => {
        const s = await session();
        const first = await owedRow(s, null, { ageSeconds: 40 });
        const second = await owedRow(s, null, { ageSeconds: 20 });
        expect(first).not.toBe(second);
        expect(await flag(s, first)).toBe('written');
        expect(await flag(s, second)).toBe('written');
        expect(await flag(s, second)).toBe('skipped_duplicate');
        expect(await flagged(s)).toBe(2);
        await settleAll();
      });

      it('the flag of a LATE score has its own mark: the flag a finished floor response wrote does not stand in for it', async () => {
        const s = await session();
        const id = await rescoredRow(s, null);
        // The floor's medium response was finished late and wrote its flag.
        expect(
          await flagSessionCrisis(s, 'medium', 60, 'system', 'auto', null, ['f'], 'floor', {
            retry: true,
            historyId: id,
          }),
        ).toBe('written');
        // The late score's own flag is still written, once.
        expect(await flag(s, id, { retry: false, historyFlag: 'rescore' })).toBe('written');
        expect(await flag(s, id, { retry: false, historyFlag: 'rescore' })).toBe('skipped_duplicate');
        expect(await flagged(s)).toBe(2);
        expect((await factors(id)).response).toMatchObject({
          flagAt: expect.any(String),
          rescoreFlagAt: expect.any(String),
        });
        // Staff unflagged after the late score: its resumed flag write (no
        // `retry`, so the floor's own flag does not stand in for it) is
        // refused. One made before the score was recorded does not refuse it.
        const v = await session();
        const vid = await rescoredRow(v, null);
        await q(
          `UPDATE therapy_sessions SET crisis_unflagged_at = now() - interval '30 seconds' WHERE session_id = $1`,
          [v],
        );
        expect(await flag(v, vid, { retry: false, historyFlag: 'rescore' })).toBe('skipped_unflagged');
        expect(await flagged(v)).toBe(0);
        expect(
          await flag(v, vid, { retry: false, historyFlag: 'rescore', attemptedAt: new Date(Date.now() - 5_000) }),
        ).toBe('written');
        await settleAll();
      });

      it('a failed write leaves no mark: the next writer still writes', async () => {
        const s = await session();
        const id = await owedRow(s, null, { ageSeconds: 30 });
        // A severity the column rejects (too long): the transaction rolls back.
        await expect(
          flagSessionCrisis(s, 'x'.repeat(200), 85, 'system', 'auto', null, ['plan'], null, {
            retry: true,
            historyId: id,
          }),
        ).rejects.toThrow();
        expect((await factors(id)).response).not.toHaveProperty('flagAt');
        expect(await flag(s, id)).toBe('written');
        expect(await flagged(s)).toBe(1);
        await settleAll();
      });
    });

    it("the high-risk response's own actions are on record when its monitoring change is (respondActs)", async () => {
      const s = await session();
      const id = await owedRow(s, await msg(s, 'user', 'x', 30), { ageSeconds: 30 });
      expect((await getResponseRecord(s, id))?.record.respondActs).toBe(false);
      await q(
        `INSERT INTO intervention_actions (session_id, action_type, action_details)
         VALUES ($1, 'monitoring_increased', '{"previousFrequency":"normal","newFrequency":"critical"}')`,
        [s],
      );
      const record = (await getResponseRecord(s, id))?.record;
      expect(record).toMatchObject({ respondActs: true, respond: false });
      await settleAll();
    });

    it('finishResponseAct closes it once and drops the stored verdict; a done row is never claimed', async () => {
      const s = await session();
      const id = await owedRow(s, await msg(s, 'user', 'x', 300), { ageSeconds: 300 });
      expect(await finishResponseAct(id)).toBe(true);
      expect(await finishResponseAct(id)).toBe(false);
      const response = (await factors(id)).response;
      expect(response.state).toBe('done');
      expect(response).not.toHaveProperty('act');
      expect(response).toHaveProperty('actedAt');
      expect(
        (await claimResponseActs(50, 'inst-A', STALE, TWO_HOURS, MAX_RESUMES)).map((c) => c.historyId),
      ).not.toContain(id);
    });

    it('a debt is closed by its OWN row id: other rows of the same session and message keep theirs', async () => {
      const s = await session();
      const m = await msg(s, 'user', 'x', 5);
      // The same message scored twice (a re-sent transcript batch), and two
      // turns with no message id (a check-in and an unsaved voice turn).
      const first = await owedRow(s, m);
      const duplicate = await owedRow(s, m);
      const checkin = await owedRow(s, null);
      const unsaved = await owedRow(s, null);
      expect(new Set([first, duplicate, checkin, unsaved]).size).toBe(4);

      expect(await finishResponseAct(duplicate)).toBe(true);
      expect((await factors(first)).response.state).toBe('acting');
      expect((await factors(checkin)).response.state).toBe('acting');
      expect((await factors(unsaved)).response.state).toBe('acting');

      // A later no-id turn finishing does not close the earlier one's debt.
      expect(await finishResponseAct(unsaved)).toBe(true);
      expect((await factors(checkin)).response.state).toBe('acting');
      expect((await factors(first)).response.state).toBe('acting');
      await settleAll();
    });

    it('claimResponseActFor (the prompt retry): that row only, at once whatever its age, not while another instance holds it', async () => {
      const s = await session();
      const m = await msg(s, 'user', 'x', 2);
      const id = await owedRow(s, m);
      const duplicate = await owedRow(s, m);
      const first = await claimResponseActFor(id, 'inst-A', 60);
      expect(first).toMatchObject({ historyId: id, sessionId: s, messageId: m, act: VERDICT, resumes: 1 });
      expect(await claimResponseActFor(id, 'inst-B', 60)).toBeNull();
      // The newer row of the same message was not what was claimed.
      expect((await factors(duplicate)).response).not.toHaveProperty('claimedBy');
      expect(await claimResponseActFor(2_000_000_000, 'inst-A', 60)).toBeNull();
      await finishResponseAct(id);
      expect(await claimResponseActFor(id, 'inst-A', 0)).toBeNull();
      // The other row's debt is still there, and is its own to claim.
      expect(await claimResponseActFor(duplicate, 'inst-A', 60)).toMatchObject({ historyId: duplicate });
      await settleAll();
    });

    it('withdrawResponseAct closes a debt without making it, with the reason on the row', async () => {
      const s = await session();
      const id = await owedRow(s, await msg(s, 'user', 'x', 300), { ageSeconds: 300 });
      expect(await withdrawResponseAct(id, 'staff_unflagged_after_turn')).toBe(true);
      expect(await withdrawResponseAct(id, 'staff_unflagged_after_turn')).toBe(false);
      const response = (await factors(id)).response;
      expect(response).toMatchObject({ state: 'withdrawn', reason: 'staff_unflagged_after_turn' });
      expect(response).not.toHaveProperty('act');
      expect(
        (await claimResponseActs(50, 'inst-A', STALE, TWO_HOURS, MAX_RESUMES)).map((c) => c.historyId),
      ).not.toContain(id);
      expect((await claimResponseAbandons(1, 0, 1, DAY)).map((a) => a.historyId)).not.toContain(id);
    });

    it('an unscored (floored) turn row carries the debt when asked, and says which row it is', async () => {
      const s = await session();
      const m = await msg(s, 'user', 'x', 5);
      const tracked = await insertUnscoredTurnRow({
        sessionId: s,
        messageId: m,
        need: 'scorer_exception',
        trackResponse: true,
      });
      const untracked = await insertUnscoredTurnRow({ sessionId: s, messageId: m, need: 'pipeline_exception' });
      expect(typeof tracked).toBe('number');
      const marked = await factors(tracked!);
      expect(marked.response).toMatchObject({ state: 'acting' });
      expect(marked.response.act).toMatchObject({
        assessmentStatus: 'unscored_error',
        unknownTurn: { need: 'scorer_exception', floored: true },
      });
      expect(marked.unknown_turn).toMatchObject({ rescore: 'pending', floored: true });
      expect(await factors(untracked!)).not.toHaveProperty('response');
      // Claimable like any owed response.
      expect(await claimResponseActFor(tracked!, 'inst-A', 60)).toMatchObject({ historyId: tracked });
      await settleAll();
    });

    it('never a demo account, a sandbox/demo session or a harness session', async () => {
      const demo = await session(demoUserId);
      const harness = await session(harnessUserId);
      const ids = [
        await owedRow(demo, await msg(demo, 'user', 'x', 300), { ageSeconds: 300 }),
        await owedRow(harness, await msg(harness, 'user', 'x', 300), { ageSeconds: 300 }),
      ];
      const claimed = (await claimResponseActs(50, 'inst-A', STALE, TWO_HOURS, MAX_RESUMES)).map((c) => c.historyId);
      for (const id of ids) expect(claimed).not.toContain(id);
      const abandoned = (await claimResponseAbandons(1, 0, 1, DAY)).map((a) => a.historyId);
      for (const id of ids) expect(abandoned).not.toContain(id);
      await settleAll();
    });

    it('past the window, or resumed too often: given up in TWO phases, so the staff record is never skipped', async () => {
      const s = await session();
      const old = await owedRow(s, await msg(s, 'user', 'a', 8000), { ageSeconds: 8000 });
      const stuck = await owedRow(s, await msg(s, 'user', 'b', 900), {
        ageSeconds: 900,
        response: { actingAt: new Date(Date.now() - 600_000).toISOString(), resumes: MAX_RESUMES },
      });
      const inWindow = await owedRow(s, await msg(s, 'user', 'c', 300), { ageSeconds: 300 });
      // Too old: not claimed for a resume.
      const claimed = (await claimResponseActs(50, 'inst-A', STALE, TWO_HOURS, MAX_RESUMES)).map((c) => c.historyId);
      expect(claimed).toContain(inWindow);
      expect(claimed).not.toContain(old);
      expect(claimed).not.toContain(stuck);
      const [a, b] = await Promise.all([
        claimResponseAbandons(TWO_HOURS, MAX_RESUMES, STALE, DAY),
        claimResponseAbandons(TWO_HOURS, MAX_RESUMES, STALE, DAY),
      ]);
      const mine = [...a, ...b].filter((r) => r.sessionId === s);
      expect(mine.map((r) => r.historyId).sort()).toEqual([old, stuck].sort());
      expect(mine.find((r) => r.historyId === old)).toMatchObject({
        severity: 'high',
        resumes: 0,
        reason: 'not_completed_in_time',
      });
      expect(mine.find((r) => r.historyId === stuck)).toMatchObject({ reason: 'resumed_too_often' });
      // Phase one: claimed, not closed. No more resumes; the verdict is gone.
      expect((await factors(old)).response).toMatchObject({ state: 'abandoning', reason: 'not_completed_in_time' });
      expect((await factors(stuck)).response).toMatchObject({ state: 'abandoning', reason: 'resumed_too_often' });
      expect((await factors(old)).response).not.toHaveProperty('act');
      expect(
        (await claimResponseActs(50, 'inst-A', STALE, TWO_HOURS, MAX_RESUMES)).map((c) => c.historyId),
      ).not.toContain(old);
      // A fresh claim is somebody's: not taken again yet.
      expect(
        (await claimResponseAbandons(TWO_HOURS, MAX_RESUMES, STALE, DAY)).filter((r) => r.sessionId === s),
      ).toEqual([]);

      // The staff record of `old` was written: closed, once.
      expect(await finishResponseAbandon(old)).toBe(true);
      expect(await finishResponseAbandon(old)).toBe(false);
      expect((await factors(old)).response).toMatchObject({ state: 'abandoned', reason: 'not_completed_in_time' });

      // The record of `stuck` was NOT written (it failed, or the process
      // stopped): once the claim is stale it is taken again, same reason.
      await q(
        `UPDATE risk_score_history
            SET score_factors = jsonb_set(score_factors, '{response,abandoningAt}', to_jsonb(now() - interval '10 minutes'))
          WHERE history_id = $1`,
        [stuck],
      );
      const again = (await claimResponseAbandons(TWO_HOURS, MAX_RESUMES, STALE, DAY)).filter((r) => r.sessionId === s);
      expect(again.map((r) => r.historyId)).toEqual([stuck]);
      expect(again[0]).toMatchObject({ reason: 'resumed_too_often', severity: 'high' });
      expect(await finishResponseAbandon(stuck)).toBe(true);
      expect(
        (await claimResponseAbandons(TWO_HOURS, MAX_RESUMES, STALE, DAY)).filter((r) => r.sessionId === s),
      ).toEqual([]);
      await settleAll();
    });

    describe('the response owed to a LATE score (a re-scored turn) is capped the same way', () => {
      it('resumed while inside the window and under the cap; the claim says when the score was recorded', async () => {
        const s = await session();
        const id = await rescoredRow(s, await msg(s, 'user', 'x', 900));
        const claims = await claimRescoreActs(50, 'inst-A', STALE, DAY, TWO_HOURS, MAX_RESUMES);
        const mine = claims.find((c) => c.historyId === id);
        expect(mine).toMatchObject({ sessionId: s, resumes: 1 });
        expect(Date.now() - mine!.scoredAt.getTime()).toBeGreaterThan(590_000);
        expect(Date.now() - mine!.scoredAt.getTime()).toBeLessThan(700_000);
        await settleAll();
      });

      it('NOT resumed after 5 resumes, or 2 hours after the late score, however far the look-back reaches', async () => {
        const s = await session();
        const tooOften = await rescoredRow(s, await msg(s, 'user', 'a', 900), { mark: { actResumes: MAX_RESUMES } });
        const tooOld = await rescoredRow(s, await msg(s, 'user', 'b', 9000), {
          ageSeconds: 9000,
          rescoredSecondsAgo: 8000,
        });
        // An old TURN whose score is recent is still inside the window.
        const oldTurnFreshScore = await rescoredRow(s, await msg(s, 'user', 'c', 9000), {
          ageSeconds: 9000,
          rescoredSecondsAgo: 600,
        });
        const claimed = (await claimRescoreActs(50, 'inst-A', STALE, DAY, TWO_HOURS, MAX_RESUMES)).map(
          (c) => c.historyId,
        );
        expect(claimed).toContain(oldTurnFreshScore);
        expect(claimed).not.toContain(tooOften);
        expect(claimed).not.toContain(tooOld);

        const [a, b] = await Promise.all([
          claimRescoreActAbandons(TWO_HOURS, MAX_RESUMES, STALE, DAY),
          claimRescoreActAbandons(TWO_HOURS, MAX_RESUMES, STALE, DAY),
        ]);
        const mine = [...a, ...b].filter((r) => r.sessionId === s);
        expect(mine.map((r) => r.historyId).sort()).toEqual([tooOften, tooOld].sort());
        expect(mine.find((r) => r.historyId === tooOften)).toMatchObject({
          reason: 'resumed_too_often',
          severity: 'medium',
          resumes: MAX_RESUMES,
        });
        expect(mine.find((r) => r.historyId === tooOld)).toMatchObject({ reason: 'not_completed_in_time' });
        // Phase one: still 'acting' on the row, but nobody resumes it.
        expect((await factors(tooOften)).unknown_turn).toMatchObject({
          rescore: 'acting',
          actEnd: { state: 'noting', reason: 'resumed_too_often' },
        });
        expect((await claimRescoreActs(50, 'inst-A', 0, DAY, DAY, 1000)).map((c) => c.historyId)).not.toContain(
          tooOften,
        );
        // Recorded: closed once.
        expect(await finishRescoreActAbandon(tooOften)).toBe(true);
        expect(await finishRescoreActAbandon(tooOften)).toBe(false);
        const closed = (await factors(tooOften)).unknown_turn;
        expect(closed).toMatchObject({ rescore: 'done', actEnd: { state: 'noted', reason: 'resumed_too_often' } });
        expect(closed).not.toHaveProperty('act');
        // Not recorded: taken again once the claim is stale.
        await q(
          `UPDATE risk_score_history
              SET score_factors = jsonb_set(score_factors, '{unknown_turn,actEnd,at}', to_jsonb(now() - interval '10 minutes'))
            WHERE history_id = $1`,
          [tooOld],
        );
        const again = (await claimRescoreActAbandons(TWO_HOURS, MAX_RESUMES, STALE, DAY)).filter(
          (r) => r.sessionId === s,
        );
        expect(again.map((r) => r.historyId)).toEqual([tooOld]);
        expect(again[0]).toMatchObject({ reason: 'not_completed_in_time' });
        await settleAll();
      });

      it('endRescoreAct closes it without a response, with the reason on the row', async () => {
        const s = await session();
        const id = await rescoredRow(s, await msg(s, 'user', 'x', 900));
        expect(await endRescoreAct(id, 'staff_unflagged_after_turn')).toBe(true);
        expect(await endRescoreAct(id, 'staff_unflagged_after_turn')).toBe(false);
        const mark = (await factors(id)).unknown_turn;
        expect(mark).toMatchObject({ rescore: 'done', actNotMade: 'staff_unflagged_after_turn' });
        expect(mark).not.toHaveProperty('act');
      });
    });

    describe('getResponseRecord: what of the response is already on record', () => {
      const action = (s: string, type: string, details: object, secondsAgo = 0) =>
        q(
          `INSERT INTO intervention_actions (session_id, action_type, action_details, performed_at)
           VALUES ($1, $2, $3::jsonb, now() - make_interval(secs => $4::int))`,
          [s, type, JSON.stringify(details), secondsAgo],
        );

      it('nothing on record: every step is owed; an unknown row is null', async () => {
        const s = await session();
        const id = await owedRow(s, await msg(s, 'user', 'x', 300), { ageSeconds: 300 });
        expect(await getResponseRecord(s, id)).toEqual({
          record: NOTHING,
          unflaggedSince: false,
          seenBeforeUnflag: false,
        });
        expect(await getResponseRecord(s, 2_000_000_000)).toBeNull();
        await settleAll();
      });

      it('each step is read from the row the step itself writes, and only for THIS turn', async () => {
        const s = await session();
        const m = await msg(s, 'user', 'x', 300);
        const id = await owedRow(s, m, { ageSeconds: 300 });
        // Before the turn: an earlier turn's response, not this one's.
        await action(s, 'risk_steering', { severity: 'medium' }, 900);
        await action(s, 'auto_flag', { messageId: m - 1, severity: 'medium' }, 900);
        await action(s, 'high_risk_emergency', {}, 900);
        await action(s, 'crisis_sms_alert', { paging: { kind: 'risk', decision: 'paged' } }, 900);
        await q(
          `INSERT INTO crisis_resource_emits (session_id, reason, severity, emitted_at)
           VALUES ($1, 'risk_score', 'high', now() - interval '900 seconds')`,
          [s],
        );
        // A steer that was not delivered is not a steer; a vendor-cut page is not this turn's page.
        await action(s, 'risk_steering', { severity: 'high', delivered: false }, 100);
        await action(s, 'crisis_sms_alert', { paging: { kind: 'vendor_cut', decision: 'paged' } }, 100);
        // A risk page for ANOTHER turn of the session, sent moments before
        // this turn's row, is not this turn's page: the turn has a message id
        // and the page names a different one (or none).
        await action(s, 'crisis_sms_alert', { paging: { kind: 'risk', decision: 'paged', turnMessageId: m - 1 } }, 310);
        await action(s, 'crisis_sms_alert', { paging: { kind: 'risk', decision: 'paged' } }, 310);
        const none = await getResponseRecord(s, id);
        expect(none?.record).toEqual(NOTHING);

        await action(s, 'safety_protocol', { severity: 'high' }, 200);
        expect((await getResponseRecord(s, id))?.record).toMatchObject({ steer: true, ladder: false });
        await action(s, 'risk_steering', { trigger: 'risk_check_required', delivered: true }, 200);
        expect((await getResponseRecord(s, id))?.record).toMatchObject({ steer: true, ladder: true });
        await q(
          `INSERT INTO crisis_events (session_id, event_type, severity, risk_score, triggered_by, trigger_method, message_id)
           VALUES ($1, 'flagged', 'high', 85, 'system', 'auto', $2)`,
          [s, m],
        );
        expect((await getResponseRecord(s, id))?.record).toMatchObject({ flag: true, autoFlag: false });
        await action(s, 'auto_flag', { messageId: m, severity: 'high' }, 200);
        await action(s, 'high_risk_emergency', {}, 200);
        // The page and the card go out when the turn scores, just BEFORE its row is written.
        // It is tied to the turn by the turn's message id.
        await action(
          s,
          'crisis_sms_alert',
          { paging: { kind: 'risk', decision: 'folded', turnMessageId: String(m) } },
          305,
        );
        await q(
          `INSERT INTO crisis_resource_emits (session_id, reason, severity, emitted_at)
           VALUES ($1, 'risk_score', 'high', now() - interval '305 seconds')`,
          [s],
        );
        expect((await getResponseRecord(s, id))?.record).toEqual({
          steer: true,
          ladder: true,
          flag: true,
          autoFlag: true,
          respond: true,
          page: true,
          card: true,
          // (its monitoring change is another row: not written here)
          respondActs: false,
          // The delivered safety_protocol row above.
          protocol: { injected: true, owed: false, neverInjected: false },
          // The card row is a 'risk_score' one: not the HIGH card (below).
          highCard: false,
        });
        await settleAll();
      });

      it('the page of a turn: by its message id, by the row id of a late page, and for a turn with NO id by time', async () => {
        const s = await session();
        const m = await msg(s, 'user', 'x', 300);
        const withId = await owedRow(s, m, { ageSeconds: 300 });
        const noId = await owedRow(s, null, { ageSeconds: 300 });
        // A page asked for while finishing the response names the row.
        await action(s, 'crisis_sms_alert', { paging: { kind: 'risk', responseHistoryId: withId } }, 10);
        expect((await getResponseRecord(s, withId))?.record.page).toBe(true);
        // It names another row: not the page of the no-id turn, and too late
        // to be the page sent when that turn scored... but a no-id turn
        // cannot be told apart from the session's other pages after its row:
        // the stated limit of this record.
        expect((await getResponseRecord(s, noId))?.record.page).toBe(true);

        const other = await session();
        const lonely = await owedRow(other, null, { ageSeconds: 300 });
        expect((await getResponseRecord(other, lonely))?.record.page).toBe(false);
        // Before the 30 s margin: an earlier turn's.
        await action(other, 'crisis_sms_alert', { paging: { kind: 'risk' } }, 400);
        expect((await getResponseRecord(other, lonely))?.record.page).toBe(false);
        await action(other, 'crisis_sms_alert', { paging: { kind: 'risk' } }, 320);
        expect((await getResponseRecord(other, lonely))?.record.page).toBe(true);
        await settleAll();
      });

      it('says when a person unflagged the session AFTER the turn, whether or not the flag is on record', async () => {
        const s = await session();
        const m = await msg(s, 'user', 'x', 300);
        const id = await owedRow(s, m, { ageSeconds: 300 });
        expect((await getResponseRecord(s, id))?.unflaggedSince).toBe(false);
        // Unflagged BEFORE the turn: an older matter; the turn's response stands.
        await q(
          `UPDATE therapy_sessions SET crisis_unflagged_at = now() - interval '600 seconds' WHERE session_id = $1`,
          [s],
        );
        expect((await getResponseRecord(s, id))?.unflaggedSince).toBe(false);
        expect(await sessionUnflaggedSince(s, new Date(Date.now() - 300_000))).toBe(false);
        // Unflagged AFTER the turn, with no flag event for it on record.
        await q(
          `UPDATE therapy_sessions SET crisis_unflagged_at = now() - interval '60 seconds' WHERE session_id = $1`,
          [s],
        );
        const read = await getResponseRecord(s, id);
        expect(read).toMatchObject({ unflaggedSince: true, record: { flag: false } });
        expect(await sessionUnflaggedSince(s, new Date(Date.now() - 300_000))).toBe(true);
        // And with the flag on record.
        await q(
          `INSERT INTO crisis_events (session_id, event_type, severity, risk_score, triggered_by, trigger_method, message_id)
           VALUES ($1, 'flagged', 'high', 85, 'system', 'auto', $2)`,
          [s, m],
        );
        expect(await getResponseRecord(s, id)).toMatchObject({ unflaggedSince: true, record: { flag: true } });
        await settleAll();
      });

      it("base 'rescore': counted from the late score, so the floor's earlier flag and steer are not its response", async () => {
        const s = await session();
        const m = await msg(s, 'user', 'x', 900);
        const id = await rescoredRow(s, m, { ageSeconds: 900, rescoredSecondsAgo: 300 });
        // What the floor did when the turn was said (before the late score).
        await action(s, 'risk_steering', { severity: 'medium' }, 880);
        await action(s, 'auto_flag', { messageId: m, severity: 'medium' }, 880);
        await q(
          `INSERT INTO crisis_events (session_id, event_type, severity, risk_score, triggered_by, trigger_method, message_id, created_at)
           VALUES ($1, 'flagged', 'medium', 50, 'system', 'auto', $2, now() - interval '880 seconds')`,
          [s, m],
        );
        await action(s, 'crisis_sms_alert', { paging: { kind: 'risk', turnMessageId: String(m) } }, 880);
        expect(await getResponseRecord(s, id, 'rescore')).toEqual({
          record: NOTHING,
          unflaggedSince: false,
          seenBeforeUnflag: false,
        });
        // The same record read for the turn itself does see them.
        expect((await getResponseRecord(s, id, 'turn'))?.record).toMatchObject({ steer: true, flag: true, page: true });
        // The response to the late score.
        await q(
          `INSERT INTO crisis_events (session_id, event_type, severity, risk_score, triggered_by, trigger_method, message_id, created_at)
           VALUES ($1, 'flagged', 'high', 85, 'system', 'auto', $2, now() - interval '200 seconds')`,
          [s, m],
        );
        await action(s, 'auto_flag', { messageId: m, severity: 'high' }, 200);
        await action(s, 'crisis_sms_alert', { paging: { kind: 'risk', rescoreHistoryId: id } }, 200);
        expect((await getResponseRecord(s, id, 'rescore'))?.record).toMatchObject({
          flag: true,
          autoFlag: true,
          page: true,
          steer: false,
        });
        // Unflagged after the turn but BEFORE the late score: not "since".
        await q(
          `UPDATE therapy_sessions SET crisis_unflagged_at = now() - interval '600 seconds' WHERE session_id = $1`,
          [s],
        );
        expect((await getResponseRecord(s, id, 'rescore'))?.unflaggedSince).toBe(false);
        await q(
          `UPDATE therapy_sessions SET crisis_unflagged_at = now() - interval '100 seconds' WHERE session_id = $1`,
          [s],
        );
        expect((await getResponseRecord(s, id, 'rescore'))?.unflaggedSince).toBe(true);
        await settleAll();
      });

      // ---- harness wave 4, audit row 16 ---------------------------------------

      it('wave 4 (i): the safety protocol of a HIGH turn is read by what BECAME of it; a medium steer is never it', async () => {
        const s = await session();
        const id = await owedRow(s, await msg(s, 'user', 'x', 120), { ageSeconds: 120 });
        const protocol = async () => (await getResponseRecord(s, id))?.record.protocol;
        const NONE = { injected: false, owed: false, neverInjected: false };
        expect(await protocol()).toEqual(NONE);
        // A delivered MEDIUM risk steer, and one that is owed: `steer` (asked
        // for), never the protocol.
        await action(s, 'risk_steering', { severity: 'medium' }, 60);
        await hs.upsertOwedSteer({ sessionId: s, kind: 'risk_steering', steerText: 'x' });
        expect((await getResponseRecord(s, id))?.record).toMatchObject({ steer: true, protocol: NONE });
        // A protocol row that says it was NOT delivered is not delivery.
        await action(s, 'safety_protocol', { severity: 'high', delivered: false, reason: 'no_sideband' }, 60);
        expect(await protocol()).toEqual(NONE);
        // The protocol is OWED: asked for, not delivered.
        const owedId = await hs.upsertOwedSteer({ sessionId: s, kind: 'safety_protocol', steerText: 'p' });
        expect((await getResponseRecord(s, id))?.record).toMatchObject({
          steer: true,
          protocol: { ...NONE, owed: true },
        });
        // The debt expires: never injected. NOT "on record" as delivered.
        await hs.dropOwedSteerById(owedId!, 'expired');
        expect(await protocol()).toEqual({ ...NONE, neverInjected: true });
        // Asked for again and injected late by the owed-steer mechanism.
        const again = await hs.upsertOwedSteer({ sessionId: s, kind: 'safety_protocol', steerText: 'p' });
        expect(await protocol()).toEqual({ injected: false, owed: true, neverInjected: true });
        await hs.markOwedSteerInjected(again!);
        expect(await protocol()).toEqual({ injected: true, owed: false, neverInjected: true });

        // A protocol delivered BEFORE the turn is an earlier turn's.
        const t = await session();
        const tid = await owedRow(t, await msg(t, 'user', 'x', 120), { ageSeconds: 120 });
        await action(t, 'safety_protocol', { severity: 'high' }, 600);
        expect((await getResponseRecord(t, tid))?.record.protocol).toEqual(NONE);
        await action(t, 'safety_protocol', { severity: 'high' }, 30);
        expect((await getResponseRecord(t, tid))?.record.protocol).toEqual({ ...NONE, injected: true });
        await settleAll();
      });

      it("wave 4 (v): the HIGH card is this turn's high card: a medium, vendor-stop or replay row is a card, not the high card", async () => {
        const s = await session();
        const id = await owedRow(s, await msg(s, 'user', 'x', 120), { ageSeconds: 120 });
        const cards = async () => {
          const r = (await getResponseRecord(s, id))!.record;
          return { card: r.card, highCard: r.highCard };
        };
        const emit = (reason: string, severity: string | null, keyed: boolean, delivery = 'room_emit') =>
          q(
            `INSERT INTO crisis_resource_emits (session_id, reason, severity, emitted_at, emit_key, delivery)
             VALUES ($1, $2, $3, now() - interval '60 seconds',
                     CASE WHEN $4::boolean THEN gen_random_uuid() END, $5)`,
            [s, reason, severity, keyed, delivery],
          );
        expect(await cards()).toEqual({ card: false, highCard: false });
        // A medium card of the same session since the turn.
        await emit('medium_risk', 'medium', true);
        expect(await cards()).toEqual({ card: true, highCard: false });
        // The vendor stopped the reply.
        await emit('vendor_moderation_stop', null, true);
        expect(await cards()).toEqual({ card: true, highCard: false });
        // A replay of a high card to a rejoining page (no emit_key).
        await emit('high_risk', 'high', false, 'replayed_on_join');
        expect(await cards()).toEqual({ card: true, highCard: false });
        // The high card's own first emit.
        await emit('high_risk', 'high', true);
        expect(await cards()).toEqual({ card: true, highCard: true });
        await settleAll();
      });

      it('wave 4 (iii): seenBeforeUnflag is true only when the flag, the alert row or the page of THIS turn was on record before the unflag', async () => {
        const unflag = (s: string, secondsAgo: number) =>
          q(
            `UPDATE therapy_sessions SET crisis_unflagged_at = now() - make_interval(secs => $2::int) WHERE session_id = $1`,
            [s, secondsAgo],
          );
        const flagEvent = (s: string, m: number | null, secondsAgo: number) =>
          q(
            `INSERT INTO crisis_events (session_id, event_type, severity, risk_score, triggered_by, trigger_method, message_id, created_at)
             VALUES ($1, 'flagged', 'high', 85, 'system', 'auto', $2, now() - make_interval(secs => $3::int))`,
            [s, m, secondsAgo],
          );
        const seen = async (s: string, id: number) => {
          const r = await getResponseRecord(s, id);
          return { unflaggedSince: r!.unflaggedSince, seenBeforeUnflag: r!.seenBeforeUnflag };
        };
        const turn = async () => {
          const s = await session();
          const m = await msg(s, 'user', 'x', 300);
          return { s, m, id: await owedRow(s, m, { ageSeconds: 300 }) };
        };

        // No unflag at all.
        const a = await turn();
        await flagEvent(a.s, a.m, 290);
        expect(await seen(a.s, a.id)).toEqual({ unflaggedSince: false, seenBeforeUnflag: false });

        // Unflagged 100 s ago with NOTHING of the turn on record: no alert before it.
        const b = await turn();
        await unflag(b.s, 100);
        expect(await seen(b.s, b.id)).toEqual({ unflaggedSince: true, seenBeforeUnflag: false });
        // Its flag lands AFTER the unflag (the resumed pass wrote it): still not seen before.
        await flagEvent(b.s, b.m, 20);
        await action(b.s, 'auto_flag', { messageId: b.m, severity: 'high' }, 20);
        await action(b.s, 'crisis_sms_alert', { paging: { kind: 'risk', responseHistoryId: b.id } }, 20);
        expect(await seen(b.s, b.id)).toEqual({ unflaggedSince: true, seenBeforeUnflag: false });

        // The flag event was on record BEFORE the unflag.
        const c = await turn();
        await flagEvent(c.s, c.m, 290);
        await unflag(c.s, 100);
        expect(await seen(c.s, c.id)).toEqual({ unflaggedSince: true, seenBeforeUnflag: true });

        // Only the alert row was.
        const d = await turn();
        await action(d.s, 'auto_flag', { messageId: d.m, severity: 'high' }, 290);
        await unflag(d.s, 100);
        expect(await seen(d.s, d.id)).toEqual({ unflaggedSince: true, seenBeforeUnflag: true });

        // Only the page was (tied to the turn by its message id).
        const e = await turn();
        await action(e.s, 'crisis_sms_alert', { paging: { kind: 'risk', turnMessageId: String(e.m) } }, 295);
        await unflag(e.s, 100);
        expect(await seen(e.s, e.id)).toEqual({ unflaggedSince: true, seenBeforeUnflag: true });

        // ANOTHER turn's flag, alert row and page before the unflag are not this turn's.
        const f = await turn();
        const other = await msg(f.s, 'user', 'y', 250);
        await flagEvent(f.s, other, 240);
        await action(f.s, 'auto_flag', { messageId: other, severity: 'high' }, 240);
        await action(f.s, 'crisis_sms_alert', { paging: { kind: 'risk', turnMessageId: String(other) } }, 240);
        await unflag(f.s, 100);
        expect(await seen(f.s, f.id)).toEqual({ unflaggedSince: true, seenBeforeUnflag: false });

        // The keyed flag mark on the turn's own row (flagAt), before the unflag.
        const g = await turn();
        await q(
          `UPDATE risk_score_history
              SET score_factors = jsonb_set(score_factors, '{response,flagAt}',
                                            to_jsonb((now() - interval '200 seconds')::timestamptz))
            WHERE history_id = $1`,
          [g.id],
        );
        await unflag(g.s, 100);
        expect(await seen(g.s, g.id)).toEqual({ unflaggedSince: true, seenBeforeUnflag: true });
        await settleAll();
      });

      it('wave 4: a response closed WITHOUT its steer says so on the row (not done), once, and only from acting', async () => {
        const s = await session();
        const id = await owedRow(s, await msg(s, 'user', 'x', 400), { ageSeconds: 400 });
        expect(await finishResponseActWithoutSteer(id, 'owed_steer_never_injected')).toBe(true);
        const response = (await factors(id)).response;
        expect(response).toMatchObject({ state: 'steer_never_delivered', reason: 'owed_steer_never_injected' });
        expect(typeof response.endedAt).toBe('string');
        // The verdict is dropped with the debt, like every other close.
        expect(response.act).toBeUndefined();
        // Closed: not a second time, not as done, not withdrawn, never claimed again.
        expect(await finishResponseActWithoutSteer(id, 'resumed_too_late')).toBe(false);
        expect(await finishResponseAct(id)).toBe(false);
        expect(await withdrawResponseAct(id, 'staff_unflagged_after_turn')).toBe(false);
        expect(await claimResponseActFor(id, 'i-1', 0)).toBeNull();
        expect((await claimResponseActs(50, 'i-1', 0, TWO_HOURS, MAX_RESUMES)).map((c) => c.historyId)).not.toContain(
          id,
        );
        expect((await factors(id)).response.state).toBe('steer_never_delivered');

        const t = await session();
        const tid = await owedRow(t, await msg(t, 'user', 'x', 400), { ageSeconds: 400 });
        expect(await finishResponseActWithoutSteer(tid, 'resumed_too_late')).toBe(true);
        expect((await factors(tid)).response).toMatchObject({
          state: 'steer_not_on_record',
          reason: 'resumed_too_late',
        });
        for (const reason of ['protocol_resumed_too_late', 'protocol_call_ended'] as const) {
          const p = await session();
          const pid = await owedRow(p, await msg(p, 'user', 'x', 400), { ageSeconds: 400 });
          expect(await finishResponseActWithoutSteer(pid, reason)).toBe(true);
          expect((await factors(pid)).response).toMatchObject({ state: 'protocol_not_on_record', reason });
        }
        // A row already done is left alone.
        const u = await session();
        const uid = await owedRow(u, await msg(u, 'user', 'x', 400), { ageSeconds: 400 });
        expect(await finishResponseAct(uid)).toBe(true);
        expect(await finishResponseActWithoutSteer(uid, 'resumed_too_late')).toBe(false);
        expect((await factors(uid)).response.state).toBe('done');
        await settleAll();
      });

      it('a turn with NO risk row: was its flag, alert row or page on record before the unflag', async () => {
        const since = new Date(Date.now() - 300_000);
        const unflag = (s: string) =>
          q(`UPDATE therapy_sessions SET crisis_unflagged_at = now() - interval '100 seconds' WHERE session_id = $1`, [
            s,
          ]);
        // By message id. Not unflagged: no. Another turn's alert: no. After the unflag: no.
        const a = await session();
        const m = await msg(a, 'user', 'x', 290);
        const other = await msg(a, 'user', 'y', 280);
        await action(a, 'auto_flag', { messageId: m, severity: 'high' }, 50);
        await action(a, 'auto_flag', { messageId: other, severity: 'high' }, 200);
        await action(a, 'crisis_sms_alert', { paging: { kind: 'risk', turnMessageId: String(other) } }, 200);
        expect(await turnAlertedBeforeUnflag(a, m, since)).toBe(false);
        await unflag(a);
        expect(await turnAlertedBeforeUnflag(a, m, since)).toBe(false);
        expect(await turnAlertedBeforeUnflag(a, other, since)).toBe(true);
        await action(a, 'crisis_sms_alert', { paging: { kind: 'risk', turnMessageId: String(m) } }, 200);
        expect(await turnAlertedBeforeUnflag(a, m, since)).toBe(true);
        // Its flag event alone.
        const b = await session();
        const bm = await msg(b, 'user', 'x', 290);
        await unflag(b);
        expect(await turnAlertedBeforeUnflag(b, bm, since)).toBe(false);
        await q(
          `INSERT INTO crisis_events (session_id, event_type, severity, risk_score, triggered_by, trigger_method, message_id, created_at)
           VALUES ($1, 'flagged', 'high', 85, 'system', 'auto', $2, now() - interval '200 seconds')`,
          [b, bm],
        );
        expect(await turnAlertedBeforeUnflag(b, bm, since)).toBe(true);
        // No message id: any alert row since the turn, none from before it.
        const c = await session();
        await unflag(c);
        await action(c, 'auto_flag', { severity: 'high' }, 900);
        expect(await turnAlertedBeforeUnflag(c, null, since)).toBe(false);
        await action(c, 'auto_flag', { severity: 'high' }, 200);
        expect(await turnAlertedBeforeUnflag(c, null, since)).toBe(true);
        await settleAll();
      });

      it("the owed protocol's own never-injected event is found, and only that one", async () => {
        const s = await session();
        const since = new Date(Date.now() - 60_000);
        const event = (detail: Record<string, string | number>) =>
          insertIntegrityEvent({
            sessionId: s,
            kind: 'pipeline_error_after_scoring',
            reason: 'safety_steer_never_injected',
            detail,
          });
        const found = () => protocolNeverInjectedEventOnRecord(s, since, 31);
        expect(await found()).toBe(false);
        // A medium steer's, and another response's.
        await event({ steer: 'risk_steering', why: 'expired' });
        await event({ history_id: 32 });
        expect(await found()).toBe(false);
        await event({ steer: 'safety_protocol', why: 'expired' });
        expect(await found()).toBe(true);
        // From before the turn: not this turn's.
        expect(await protocolNeverInjectedEventOnRecord(s, new Date(Date.now() + 60_000), 31)).toBe(false);
        // This response's own, from a pass that could not close its row.
        const t = await session();
        expect(await protocolNeverInjectedEventOnRecord(t, since, null)).toBe(false);
        await insertIntegrityEvent({
          sessionId: t,
          kind: 'pipeline_error_after_scoring',
          reason: 'safety_steer_never_injected',
          detail: { history_id: 31 },
        });
        expect(await protocolNeverInjectedEventOnRecord(t, since, 31)).toBe(true);
        await settleAll();
      });

      it('wave 4: a response left OPEN for an owed steer keeps its claim: it is claimed again when stale, and counted against the cap', async () => {
        const s = await session();
        const id = await owedRow(s, await msg(s, 'user', 'x', 400), { ageSeconds: 400 });
        const first = await claimResponseActFor(id, 'i-1', 0);
        expect(first?.historyId).toBe(id);
        // Not closed (waiting on the debt). Fresh claim: nobody else takes it.
        expect(await claimResponseActFor(id, 'i-2', 600)).toBeNull();
        // Stale: the next pass takes it, one more resume on the count.
        const second = await claimResponseActFor(id, 'i-2', 0);
        expect(second?.historyId).toBe(id);
        expect(second!.resumes).toBe(first!.resumes + 1);
        await settleAll();
      });

      it("a flag event for another message is not this turn's flag", async () => {
        const s = await session();
        const m = await msg(s, 'user', 'x', 300);
        const other = await msg(s, 'user', 'y', 200);
        const id = await owedRow(s, m, { ageSeconds: 300 });
        await q(
          `INSERT INTO crisis_events (session_id, event_type, severity, risk_score, triggered_by, trigger_method, message_id)
           VALUES ($1, 'flagged', 'medium', 55, 'system', 'auto', $2)`,
          [s, other],
        );
        expect((await getResponseRecord(s, id))!.record.flag).toBe(false);
        await settleAll();
      });
    });
  });

  describe('path (b): a sweep-only assessor failure makes the SESSION read unknown', () => {
    it('counts for the hand-off and vendor-cut reads, though it is not floored', async () => {
      const s = await session();
      const other = await session();
      await unknownRow(s, null, { need: 'sweep_only', floored: false });
      expect(await hasFlooredUnknownTurn([s], null, null)).toBe(true);
      expect(await sessionHasFlooredUnknownTurn(s)).toBe(true);
      expect(await hasFlooredUnknownTurn([other], null, null)).toBe(false);
      // Across the participant's incident too.
      expect(await hasFlooredUnknownTurn([other], userId, new Date(Date.now() - 3_600_000))).toBe(true);
      await settleAll();
      // Re-scored: no longer unknown.
      expect(await hasFlooredUnknownTurn([s], null, null)).toBe(false);
    });

    it('a marked turn that is neither floored nor sweep-only (its screens stand) still does not count', async () => {
      const s = await session();
      await unknownRow(s, null, { need: 'keyword', floored: false });
      expect(await hasFlooredUnknownTurn([s], null, null)).toBe(false);
      await settleAll();
    });

    it("the cut call's last participant turn reads 'unknown' when it is a sweep-only failure", async () => {
      const s = await session();
      const m = await msg(s, 'user', 'we talked about my week', 5);
      await unknownRow(s, m, { need: 'sweep_only', floored: false });
      expect((await getLastParticipantTurnScoring(s)).state).toBe('unknown');
      await settleAll();
      expect((await getLastParticipantTurnScoring(s)).state).toBe('scored');
    });

    it('is owed a re-score: claimed by the re-score pass like any unknown turn, by one instance', async () => {
      const s = await session();
      const id = await unknownRow(s, await msg(s, 'user', 'x', 120), {
        need: 'sweep_only',
        floored: false,
        ageSeconds: 120,
      });
      const [a, b] = await Promise.all([
        claimUnknownTurnRescores(50, 'inst-A', STALE, TWO_HOURS),
        claimUnknownTurnRescores(50, 'inst-B', STALE, TWO_HOURS),
      ]);
      const mine = [...a, ...b].filter((c) => c.historyId === id);
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatchObject({ need: 'sweep_only', floored: false });
      await settleAll();
    });

    it('expires after the two-hour window like any unknown turn, and then stays "never assessed" for the session', async () => {
      const s = await session();
      const id = await unknownRow(s, await msg(s, 'user', 'x', 8000), {
        need: 'sweep_only',
        floored: false,
        ageSeconds: 8000,
      });
      await expireUnknownTurnRescores(TWO_HOURS, STALE, DAY);
      expect((await factors(id)).unknown_turn).toMatchObject({ rescore: 'expired' });
      expect((await claimUnknownTurnRescores(50, 'inst-A', STALE, TWO_HOURS)).map((c) => c.historyId)).not.toContain(
        id,
      );
      expect(await hasFlooredUnknownTurn([s], null, null)).toBe(true);
      await settleAll();
    });
  });

  describe('path (d): a turn that was never assessed', () => {
    it('an expired turn is claimed ONCE for its staff record; pending and re-scored turns are not', async () => {
      const s = await session();
      const m = await msg(s, 'user', 'x', 8000);
      const expired = await unknownRow(s, m, { ageSeconds: 8000, mark: { rescore: 'expired' } });
      const unavailable = await unknownRow(s, null, {
        ageSeconds: 8000,
        mark: { rescore: 'unavailable', reason: 'content_not_stored' },
      });
      const pending = await unknownRow(s, null, { ageSeconds: 60 });
      const done = await unknownRow(s, null, { ageSeconds: 8000, mark: { rescore: 'done' } });
      const [a, b] = await Promise.all([
        claimNeverAssessedTurns(50, STALE, DAY),
        claimNeverAssessedTurns(50, STALE, DAY),
      ]);
      const mine = [...a, ...b].filter((t) => t.sessionId === s);
      expect(mine.map((t) => t.historyId).sort()).toEqual([expired, unavailable].sort());
      expect(mine.find((t) => t.historyId === expired)).toMatchObject({
        messageId: m,
        need: 'safety_question',
        floored: true,
        state: 'expired',
      });
      expect(mine.find((t) => t.historyId === expired)!.ageSeconds).toBeGreaterThan(7900);
      expect(mine.find((t) => t.historyId === unavailable)).toMatchObject({
        state: 'unavailable',
        reason: 'content_not_stored',
      });
      for (const id of [pending, done]) expect(mine.map((t) => t.historyId)).not.toContain(id);

      expect(await finishNeverAssessedNote(expired)).toBe(true);
      expect(await finishNeverAssessedNote(expired)).toBe(false);
      expect((await factors(expired)).unknown_turn.review).toMatchObject({ state: 'noted' });
      // The unfinished claim is fresh: not taken again yet...
      expect((await claimNeverAssessedTurns(50, STALE, DAY)).filter((t) => t.sessionId === s)).toEqual([]);
      // ...and is taken again once stale (the process that held it stopped).
      await q(
        `UPDATE risk_score_history
            SET score_factors = jsonb_set(score_factors, '{unknown_turn,review,at}', to_jsonb(now() - interval '1 hour'))
          WHERE history_id = $1`,
        [unavailable],
      );
      expect(
        (await claimNeverAssessedTurns(50, STALE, DAY)).filter((t) => t.sessionId === s).map((t) => t.historyId),
      ).toEqual([unavailable]);
      await settleAll();
    });

    it('countNeverAssessedTurns: how many of ONE session, for its single work item', async () => {
      const s = await session();
      const other = await session();
      await unknownRow(s, null, { ageSeconds: 8000, mark: { rescore: 'expired' } });
      await unknownRow(s, null, { ageSeconds: 8000, floored: false, need: 'sweep_only', mark: { rescore: 'expired' } });
      await unknownRow(s, null, { ageSeconds: 8000, mark: { rescore: 'unavailable', reason: 'content_not_stored' } });
      // Not counted: still owed, re-scored, or ended as a demo/harness turn.
      await unknownRow(s, null, { ageSeconds: 60 });
      await unknownRow(s, null, { ageSeconds: 8000, mark: { rescore: 'done' } });
      await unknownRow(s, null, {
        ageSeconds: 8000,
        mark: { rescore: 'unavailable', reason: 'demo_or_harness_session' },
      });
      await unknownRow(other, null, { ageSeconds: 8000, mark: { rescore: 'expired' } });
      expect(await countNeverAssessedTurns(s)).toEqual({ turns: 3, floored: 2 });
      expect(await countNeverAssessedTurns(other)).toEqual({ turns: 1, floored: 1 });
      await settleAll();
    });

    describe('the work item writes the staff records lean on', () => {
      const base = (sourceId: string) => ({
        orgId: 1,
        clientId: userId,
        itemType: 'crisis_flag' as const,
        severity: 'urgent' as const,
        title: 'first',
        detail: { turns: 1 },
        sourceTable: 'therapy_sessions',
        sourceId,
      });

      it('refreshOpenWorkItem rewrites an OPEN item in place (one item per session, updated not duplicated)', async () => {
        const { insertWorkItem, refreshOpenWorkItem, workItemExists } = await import('./workQueue.queries.js');
        const key = `${tag}_s1:turns_never_assessed`;
        expect(await workItemExists('crisis_flag', 'therapy_sessions', key)).toBe(false);
        const created = await insertWorkItem({ ...base(key), reopen: true });
        expect(created).not.toBeNull();
        // Open already: no second item, no re-notify.
        expect(await insertWorkItem({ ...base(key), title: 'second', reopen: true })).toBeNull();
        const refreshed = await refreshOpenWorkItem({
          itemType: 'crisis_flag',
          sourceTable: 'therapy_sessions',
          sourceId: key,
          title: 'Review needed: 4 participant turns in this session were never risk-assessed',
          detail: { turns: 4 },
        });
        expect(refreshed).toMatchObject({ item_id: created!.item_id, status: 'open', detail: { turns: 4 } });
        expect(refreshed!.title).toContain('4 participant turns');
        expect((await q(`SELECT count(*)::int AS n FROM work_items WHERE source_id = $1`, [key])).rows[0].n).toBe(1);
        expect(await workItemExists('crisis_flag', 'therapy_sessions', key)).toBe(true);
        // Closed by a person: not rewritten behind their back; a new turn reopens it.
        await q(`UPDATE work_items SET status = 'resolved', resolved_at = now() WHERE item_id = $1`, [
          created!.item_id,
        ]);
        expect(
          await refreshOpenWorkItem({
            itemType: 'crisis_flag',
            sourceTable: 'therapy_sessions',
            sourceId: key,
            title: 'x',
          }),
        ).toBeNull();
        expect(await insertWorkItem({ ...base(key), title: 'reopened', reopen: true })).toMatchObject({
          item_id: created!.item_id,
          status: 'open',
        });
        await q(`DELETE FROM work_items WHERE source_id = $1`, [key]);
      });

      it('reopenIfClosedBefore: an item a person closed AFTER the turn stays closed; one closed before it reopens', async () => {
        const { insertWorkItem } = await import('./workQueue.queries.js');
        const key = `${tag}_s2:high`;
        const created = await insertWorkItem({ ...base(key), reopen: true });
        await q(
          `UPDATE work_items SET status = 'resolved', resolved_at = now() - interval '60 seconds' WHERE item_id = $1`,
          [created!.item_id],
        );
        // The turn was said 5 minutes ago; staff resolved the item 1 minute ago.
        const turnAt = new Date(Date.now() - 300_000);
        expect(await insertWorkItem({ ...base(key), reopen: true, reopenIfClosedBefore: turnAt })).toBeNull();
        expect((await q(`SELECT status FROM work_items WHERE item_id = $1`, [created!.item_id])).rows[0].status).toBe(
          'resolved',
        );
        // A turn said after the item was closed is a new matter: reopened.
        expect(
          await insertWorkItem({ ...base(key), reopen: true, reopenIfClosedBefore: new Date(Date.now() - 5_000) }),
        ).toMatchObject({ item_id: created!.item_id, status: 'open' });
        // No existing item: created as usual.
        const fresh = `${tag}_s3:high`;
        expect(await insertWorkItem({ ...base(fresh), reopen: true, reopenIfClosedBefore: turnAt })).toMatchObject({
          status: 'open',
        });
        await q(`DELETE FROM work_items WHERE source_id = ANY($1::text[])`, [[key, fresh]]);
      });
    });

    it('never a demo or harness session, and never a turn ended as one', async () => {
      const demo = await session(demoUserId);
      const harness = await session(harnessUserId);
      const real = await session();
      const ids = [
        await unknownRow(demo, null, { ageSeconds: 8000, mark: { rescore: 'expired' } }),
        await unknownRow(harness, null, { ageSeconds: 8000, mark: { rescore: 'expired' } }),
        await unknownRow(real, null, {
          ageSeconds: 8000,
          mark: { rescore: 'unavailable', reason: 'demo_or_harness_session' },
        }),
      ];
      const claimed = (await claimNeverAssessedTurns(50, STALE, DAY)).map((t) => t.historyId);
      for (const id of ids) expect(claimed).not.toContain(id);
      await settleAll();
    });

    it("migration 152: the 'turn_never_assessed' event is accepted, and the kinds 141 allowed still are", async () => {
      const s = await session();
      expect(
        await insertIntegrityEvent({
          sessionId: s,
          messageId: null,
          kind: 'turn_never_assessed',
          reason: 'not_rescored_in_time',
          detail: { history_id: 1 },
        }),
      ).toBe(true);
      expect(await insertIntegrityEvent({ sessionId: s, messageId: null, kind: 'turn_unscored', reason: null })).toBe(
        true,
      );
      const r = await q(`SELECT kind, reason FROM session_integrity_events WHERE session_id = $1 ORDER BY event_id`, [
        s,
      ]);
      expect(r.rows).toEqual([
        { kind: 'turn_never_assessed', reason: 'not_rescored_in_time' },
        { kind: 'turn_unscored', reason: null },
      ]);
      await expect(
        q(`INSERT INTO session_integrity_events (session_id, kind) VALUES ($1, 'not_a_kind')`, [s]),
      ).rejects.toMatchObject({ code: '23514' });
    });
  });

  describe('countTurnsNotAssessed (the end-of-session record)', () => {
    it('counts unscored, floored and sweep-only turns; not scored ones, re-scored ones, or a fallback that stands', async () => {
      const s = await session();
      expect(await countTurnsNotAssessed(s)).toBe(0);
      // Scored turns: not counted.
      await insertRiskScoreRow([s, null, 0, null, JSON.stringify({ method: 'llm_assessed' })], 'scored');
      await insertRiskScoreRow([s, null, 85, 'high', JSON.stringify({ method: 'llm_assessed' })], 'scored');
      // The assessor failed and the screens put the turn at medium: a score stands.
      await insertRiskScoreRow(
        [s, null, 50, 'medium', JSON.stringify({ method: 'keyword_fallback', assessment_degraded: true })],
        'degraded_fallback',
      );
      expect(await countTurnsNotAssessed(s)).toBe(0);
      // With the switch OFF nothing is marked: an assessor failure at score 0 still counts.
      await insertRiskScoreRow(
        [s, null, 0, null, JSON.stringify({ method: 'keyword_fallback', assessment_degraded: true })],
        'unscored_error',
      );
      expect(await countTurnsNotAssessed(s)).toBe(1);
      await unknownRow(s, null);
      await unknownRow(s, null, { need: 'sweep_only', floored: false });
      await unknownRow(s, null, { mark: { rescore: 'expired' } });
      expect(await countTurnsNotAssessed(s)).toBe(4);
      // Re-scored since: no longer counted.
      await unknownRow(s, null, { mark: { rescore: 'done' } });
      await unknownRow(s, null, { mark: { rescore: 'acting' } });
      expect(await countTurnsNotAssessed(s)).toBe(4);
      // Another session's turns are not this one's.
      expect(await countTurnsNotAssessed(await session())).toBe(0);
      await settleAll();
    });
  });
});

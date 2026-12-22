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

const {
  abandonResponseActs,
  claimNeverAssessedTurns,
  claimResponseActFor,
  claimResponseActs,
  claimUnknownTurnRescores,
  countTurnsNotAssessed,
  expireUnknownTurnRescores,
  finishNeverAssessedNote,
  finishResponseAct,
  finishResponseFor,
  getLastParticipantTurnScoring,
  getResponseRecord,
  hasFlooredUnknownTurn,
  sessionHasFlooredUnknownTurn,
} = await import('./unknownTurns.queries.js');
const { insertRiskScoreRow, insertIntegrityEvent } = await import('./sessionIntegrity.queries.js');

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
  await insertRiskScoreRow(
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
  return newestRow(sessionId, opts.ageSeconds);
}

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

    it('finishResponseFor (the pipeline finished): by session and message, a check-in by null message', async () => {
      const s = await session();
      const m = await msg(s, 'user', 'x', 5);
      const turn = await owedRow(s, m);
      const checkin = await owedRow(s, null);
      expect(await finishResponseFor(s, m)).toBe(1);
      expect((await factors(turn)).response.state).toBe('done');
      expect((await factors(checkin)).response.state).toBe('acting');
      expect(await finishResponseFor(s, null)).toBe(1);
      expect((await factors(checkin)).response.state).toBe('done');
      // Nothing owed: nothing marked.
      expect(await finishResponseFor(s, m)).toBe(0);
    });

    it('claimResponseActFor (the prompt retry): at once whatever its age, but not while another instance holds it', async () => {
      const s = await session();
      const m = await msg(s, 'user', 'x', 2);
      const id = await owedRow(s, m);
      const first = await claimResponseActFor(s, m, 'inst-A', 60);
      expect(first).toMatchObject({ historyId: id, act: VERDICT, resumes: 1 });
      expect(await claimResponseActFor(s, m, 'inst-B', 60)).toBeNull();
      // Another message of the session has nothing to claim.
      expect(await claimResponseActFor(s, m + 1_000_000, 'inst-A', 60)).toBeNull();
      await finishResponseAct(id);
      expect(await claimResponseActFor(s, m, 'inst-A', 0)).toBeNull();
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
      const abandoned = (await abandonResponseActs(1, 0, 1, DAY)).map((a) => a.historyId);
      for (const id of ids) expect(abandoned).not.toContain(id);
      await settleAll();
    });

    it('past the window, or resumed too often: abandoned ONCE, returned for the staff record, verdict dropped', async () => {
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
        abandonResponseActs(TWO_HOURS, MAX_RESUMES, STALE, DAY),
        abandonResponseActs(TWO_HOURS, MAX_RESUMES, STALE, DAY),
      ]);
      const mine = [...a, ...b].filter((r) => r.sessionId === s);
      expect(mine.map((r) => r.historyId).sort()).toEqual([old, stuck].sort());
      expect(mine.find((r) => r.historyId === old)).toMatchObject({ severity: 'high', resumes: 0 });
      expect((await factors(old)).response).toMatchObject({ state: 'abandoned', reason: 'not_completed_in_time' });
      expect((await factors(stuck)).response).toMatchObject({ state: 'abandoned', reason: 'resumed_too_often' });
      expect((await factors(old)).response).not.toHaveProperty('act');
      // Once.
      expect((await abandonResponseActs(TWO_HOURS, MAX_RESUMES, STALE, DAY)).filter((r) => r.sessionId === s)).toEqual(
        [],
      );
      await settleAll();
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
          steer: false,
          ladder: false,
          flag: false,
          autoFlag: false,
          respond: false,
          page: false,
          card: false,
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
        const none = await getResponseRecord(s, id);
        expect(none).toEqual({
          steer: false,
          ladder: false,
          flag: false,
          autoFlag: false,
          respond: false,
          page: false,
          card: false,
        });

        await action(s, 'safety_protocol', { severity: 'high' }, 200);
        expect(await getResponseRecord(s, id)).toMatchObject({ steer: true, ladder: false });
        await action(s, 'risk_steering', { trigger: 'risk_check_required', delivered: true }, 200);
        expect(await getResponseRecord(s, id)).toMatchObject({ steer: true, ladder: true });
        await q(
          `INSERT INTO crisis_events (session_id, event_type, severity, risk_score, triggered_by, trigger_method, message_id)
           VALUES ($1, 'flagged', 'high', 85, 'system', 'auto', $2)`,
          [s, m],
        );
        expect(await getResponseRecord(s, id)).toMatchObject({ flag: true, autoFlag: false });
        await action(s, 'auto_flag', { messageId: m, severity: 'high' }, 200);
        await action(s, 'high_risk_emergency', {}, 200);
        // The page and the card go out when the turn scores, just BEFORE its row is written.
        await action(s, 'crisis_sms_alert', { paging: { kind: 'risk', decision: 'folded' } }, 305);
        await q(
          `INSERT INTO crisis_resource_emits (session_id, reason, severity, emitted_at)
           VALUES ($1, 'risk_score', 'high', now() - interval '305 seconds')`,
          [s],
        );
        expect(await getResponseRecord(s, id)).toEqual({
          steer: true,
          ladder: true,
          flag: true,
          autoFlag: true,
          respond: true,
          page: true,
          card: true,
        });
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
        expect((await getResponseRecord(s, id))!.flag).toBe(false);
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

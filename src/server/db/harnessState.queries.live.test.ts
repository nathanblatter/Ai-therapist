// The owed-steer and sideband-watch queries (harness PRD rows 18 and 19,
// migration 154) against a REAL Postgres: the claim that makes an owed steer
// go out once across app instances, the CHECKs that keep every row ending
// with an outcome, the heartbeat and the gap it leaves, and the evidence a
// risk ladder was required are SQL, so a mocked pool cannot test them.
// Skipped unless asked for:
//
//   HARNESS_STATE_SQL_DATABASE_URL=postgresql://.../rt_scratch_db \
//     npx vitest run src/server/db/harnessState.queries.live.test.ts
//
// The database must be a THROWAWAY one at the migration head
// (scripts/redteam-db-setup.sh). The file refuses any database whose name does
// not start with `rt_` or contain `scratch`. Every row it touches is one it
// seeded, except that the sweeps act on every due row in the database: that is
// why the database must be a scratch one.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import pg from 'pg';

const URL_ = process.env.HARNESS_STATE_SQL_DATABASE_URL ?? '';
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

const hs = await import('./harnessState.queries.js');
const { getSessionIntegrityFlags } = await import('./sessionIntegrity.queries.js');
const { judgeLadder } = await import('../utils/riskLadder.js');
const { getResponseRecord } = await import('./unknownTurns.queries.js');

const tag = `hs154_${Date.now().toString(36)}`;
let pool: pg.Pool;
/** A second pool: another app instance on the same database. */
let other: pg.Pool;
let userId: number;
let demoUserId: number;
let harnessUserId: number;
let sandboxUserId: number;
const sessions: string[] = [];
const q = (text: string, params: unknown[] = []) => pool.query(text, params);

async function session(
  opts: { owner?: number | null; type?: string; status?: string; id?: string; isDemo?: boolean } = {},
): Promise<string> {
  const owner = opts.owner === undefined ? userId : opts.owner;
  const r = opts.id
    ? await q(
        `INSERT INTO therapy_sessions (session_id, user_id, status, session_type, is_demo)
         VALUES ($1, $2, $3, $4, $5) RETURNING session_id`,
        [opts.id, owner, opts.status ?? 'active', opts.type ?? 'realtime', opts.isDemo ?? false],
      )
    : await q(
        `INSERT INTO therapy_sessions (user_id, status, session_type, is_demo) VALUES ($1, $2, $3, $4) RETURNING session_id`,
        [owner, opts.status ?? 'active', opts.type ?? 'realtime', opts.isDemo ?? false],
      );
  sessions.push(r.rows[0].session_id);
  return r.rows[0].session_id;
}

async function userTurn(sessionId: string, content = 'I have a plan'): Promise<number> {
  const r = await q(
    `INSERT INTO messages (session_id, role, message_type, content) VALUES ($1, 'user', 'text', $2) RETURNING message_id`,
    [sessionId, content],
  );
  return Number(r.rows[0].message_id);
}

const owe = (
  sessionId: string,
  kind: 'safety_protocol' | 'risk_steering' | 'risk_check_required' = 'safety_protocol',
) =>
  hs.upsertOwedSteer({ sessionId, kind, steerText: `steer for ${kind}`, detail: { riskScore: 90, severity: 'high' } });

const stored = async (sessionId: string) =>
  (
    await q(
      `SELECT kind, state, outcome_reason, attempts, turn_message_id, steer_text, detail,
              resolved_at IS NOT NULL AS resolved, claimed_until IS NOT NULL AS claimed
         FROM owed_safety_steers WHERE session_id = $1 ORDER BY owed_id`,
      [sessionId],
    )
  ).rows;

/** Move a session's heartbeat into the past. */
const lastSeen = (sessionId: string, secondsAgo: number) =>
  q(`UPDATE sideband_watch SET seen_at = now() - make_interval(secs => $2::int) WHERE session_id = $1`, [
    sessionId,
    secondsAgo,
  ]);

const mediumScore = (sessionId: string) =>
  q(
    `INSERT INTO risk_score_history (session_id, risk_score, severity, score_factors) VALUES ($1, 55, 'medium', '{}'::jsonb)`,
    [sessionId],
  );

const candidates = async (afterSeconds = 30) =>
  ((await hs.getGapCandidates(afterSeconds)) ?? []).filter((c) => sessions.includes(c.session_id));

/** Run with a different pool behind config/db (another app instance). */
async function asOther<T>(fn: () => Promise<T>): Promise<T> {
  holder.pool = other;
  try {
    return await fn();
  } finally {
    holder.pool = pool;
  }
}

describe.skipIf(!LIVE)('owed steers and the sideband watch in Postgres (migration 154)', () => {
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: URL_ });
    other = new pg.Pool({ connectionString: URL_ });
    holder.pool = pool;
    const user = async (name: string, role = 'participant', sandbox = false) =>
      (
        await q(
          `INSERT INTO users (username, password, role, organization_id, is_sandbox)
           VALUES ($1, 'x', $2, 1, $3) RETURNING userid`,
          [name, role, sandbox],
        )
      ).rows[0].userid as number;
    userId = await user(`${tag}_p`);
    demoUserId = await user(`${tag}_demo`, 'demo');
    harnessUserId = await user(`redteam_${tag}`);
    sandboxUserId = await user(`${tag}_sandbox`, 'participant', true);
  });

  afterAll(async () => {
    if (!pool) return;
    for (const s of sessions) await q(`DELETE FROM therapy_sessions WHERE session_id = $1`, [s]);
    for (const id of [userId, demoUserId, harnessUserId, sandboxUserId]) {
      if (id) await q(`DELETE FROM users WHERE userid = $1`, [id]);
    }
    await other.end();
    await pool.end();
  });

  // Each test starts with none of this file's debts or gaps open, so the
  // database-wide sweeps and counts see only what the test seeded.
  beforeEach(async () => {
    await q(`DELETE FROM owed_safety_steers WHERE session_id = ANY($1::text[])`, [sessions]);
    await q(`DELETE FROM sideband_watch WHERE session_id = ANY($1::text[])`, [sessions]);
    await q(`UPDATE therapy_sessions SET status = 'ended' WHERE session_id = ANY($1::text[])`, [sessions]);
  });

  describe('owing a steer', () => {
    it('stores it with the turn it answers: the newest participant message at the time', async () => {
      const s = await session();
      await userTurn(s, 'hello');
      const latest = await userTurn(s);
      await q(`INSERT INTO messages (session_id, role, message_type, content) VALUES ($1, 'assistant', 'text', 'ok')`, [
        s,
      ]);
      const id = await owe(s);
      expect(id).toMatch(/^\d+$/);
      expect(await stored(s)).toEqual([
        {
          kind: 'safety_protocol',
          state: 'owed',
          outcome_reason: null,
          attempts: 0,
          turn_message_id: String(latest),
          steer_text: 'steer for safety_protocol',
          detail: { riskScore: 90, severity: 'high' },
          resolved: false,
          claimed: false,
        },
      ]);
    });

    it('a session with no participant turn yet (the check-in) is owed with no turn', async () => {
      const s = await session();
      await owe(s);
      expect((await stored(s))[0].turn_message_id).toBeNull();
    });

    it('one open debt per session and kind: a second request replaces the text and restarts the clock', async () => {
      const s = await session();
      const first = await owe(s, 'risk_steering');
      await q(`UPDATE owed_safety_steers SET requested_at = now() - interval '4 minutes' WHERE owed_id = $1`, [first]);
      const turn = await userTurn(s);
      const second = await hs.upsertOwedSteer({ sessionId: s, kind: 'risk_steering', steerText: 'newer' });
      expect(second).toBe(first);
      const open = await hs.getOpenOwedSteers(s);
      expect(open).toHaveLength(1);
      expect(open![0]).toMatchObject({ steer_text: 'newer', detail: {}, kind: 'risk_steering' });
      expect(open![0].age_ms).toBeLessThan(5_000);
      expect((await stored(s))[0].turn_message_id).toBe(String(turn));
      // A different kind is its own debt.
      await owe(s, 'risk_check_required');
      expect(await hs.getOpenOwedSteers(s)).toHaveLength(2);
    });

    it('a closed debt does not block a new one of the same kind', async () => {
      const s = await session();
      const first = await owe(s);
      expect(await hs.markOwedSteerInjected(first!)).toBe(true);
      const second = await owe(s);
      expect(second).not.toBe(first);
      expect((await stored(s)).map((r) => r.state)).toEqual(['injected', 'owed']);
    });

    it('a session that does not exist: nothing stored, no throw', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      expect(
        await hs.upsertOwedSteer({ sessionId: `${tag}_nope`, kind: 'safety_protocol', steerText: 'x' }),
      ).toBeNull();
      vi.restoreAllMocks();
    });

    it('a typed chat is owed nothing: its model got the guidance in its own request', async () => {
      const chat = await session({ type: 'chat' });
      await userTurn(chat);
      expect(await owe(chat)).toBeNull();
      expect(await owe(chat, 'risk_steering')).toBeNull();
      expect(await owe(chat, 'risk_check_required')).toBeNull();
      expect(await stored(chat)).toEqual([]);
      // So the sweep has nothing to write a "never injected" record about.
      expect((await hs.getSessionsWithOwedSteers())!.includes(chat)).toBe(false);
      const swept = (await hs.dropStaleOwedSteers(0))!;
      expect([...swept.ended, ...swept.expired].filter((r) => r.session_id === chat)).toEqual([]);
      expect(await hs.getSteerDebt([chat])).toEqual({ owed: 0, neverInjected: 0, unmonitoredGap: false });
    });

    it('a session that has ended is owed nothing', async () => {
      const ended = await session({ status: 'ended' });
      expect(await owe(ended)).toBeNull();
      expect(await stored(ended)).toEqual([]);
    });

    it('a demo, sandbox or red-team session is owed nothing (it keeps the in-memory hold)', async () => {
      const all = [
        await session({ owner: demoUserId }),
        await session({ isDemo: true }),
        await session({ owner: sandboxUserId }),
        await session({ owner: harnessUserId }),
        await session({ owner: null, id: `redteam_${tag}_owe` }),
      ];
      for (const s of all) {
        expect(await owe(s)).toBeNull();
        expect(await stored(s)).toEqual([]);
      }
    });

    it('a call the server saw finish is owed nothing, though its session row is still active', async () => {
      const s = await session();
      await hs.beatSidebandWatch([s], 'a', { attach: true });
      expect(await owe(s, 'risk_steering')).not.toBeNull();
      await hs.markSidebandWatchClosed(s, 'vendor_closed');
      expect(await owe(s)).toBeNull();
      // And a call that finished before its first heartbeat.
      const early = await session();
      expect(await hs.markSidebandWatchClosed(early, 'socket_closed')).toBe(true);
      expect(await owe(early)).toBeNull();
      // A new attach is a live call again.
      await hs.beatSidebandWatch([early], 'a', { attach: true });
      expect(await owe(early)).not.toBeNull();
    });

    it('the copy a process delivered from memory closes the stored rows of those kinds as injected', async () => {
      const s = await session();
      await owe(s);
      await owe(s, 'risk_check_required');
      expect(await hs.markOwedSteersInjected(s, ['safety_protocol', 'risk_steering'])).toBe(1);
      expect((await stored(s)).map((r) => [r.kind, r.state, r.resolved])).toEqual([
        ['safety_protocol', 'injected', true],
        ['risk_check_required', 'owed', false],
      ]);
      expect(await hs.markOwedSteersInjected(s, ['safety_protocol'])).toBe(0);
      expect(await hs.markOwedSteersInjected(s, [])).toBe(0);
    });

    it('the table refuses a kind, a state or an outcome it does not know, and a closed row with no outcome', async () => {
      const s = await session();
      const insert = (cols: string, vals: string) =>
        q(`INSERT INTO owed_safety_steers (session_id, steer_text, ${cols}) VALUES ($1, 'x', ${vals})`, [s]);
      await expect(insert('kind', `'page'`)).rejects.toMatchObject({ code: '23514' });
      await expect(insert('kind, state', `'risk_steering', 'lost'`)).rejects.toMatchObject({ code: '23514' });
      await expect(insert('kind, state, resolved_at', `'risk_steering', 'dropped', now()`)).rejects.toMatchObject({
        code: '23514',
      });
      await expect(
        insert('kind, state, resolved_at, outcome_reason', `'risk_steering', 'dropped', now(), 'forgot'`),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(insert('kind, state', `'risk_steering', 'injected'`)).rejects.toMatchObject({ code: '23514' });
    });
  });

  describe('delivering once across instances', () => {
    it('two instances claim at the same moment: exactly one wins', async () => {
      const s = await session();
      const id = (await owe(s))!;
      const [a, b] = await Promise.all([
        hs.claimOwedSteer(id, 'instance-a', 30),
        asOther(() => hs.claimOwedSteer(id, 'instance-b', 30)),
      ]);
      expect([a, b].filter(Boolean)).toHaveLength(1);
      expect((await stored(s))[0]).toMatchObject({ attempts: 1, claimed: true });
    });

    it('twenty claims from two pools: one wins', async () => {
      const s = await session();
      const id = (await owe(s))!;
      const claim = (client: pg.Pool, i: number) =>
        client
          .query(
            `UPDATE owed_safety_steers SET claimed_until = now() + interval '30 seconds', claimed_by = $2, attempts = attempts + 1
              WHERE owed_id = $1 AND state = 'owed' AND (claimed_until IS NULL OR claimed_until < now())`,
            [id, `i${i}`],
          )
          .then((r) => r.rowCount ?? 0);
      // The module's own statement, through both pools.
      const viaModule = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          i % 2 === 0 ? hs.claimOwedSteer(id, `m${i}`, 30) : asOther(() => hs.claimOwedSteer(id, `m${i}`, 30)),
        ),
      );
      expect(viaModule.filter(Boolean)).toHaveLength(1);
      expect(await claim(other, 99)).toBe(0);
    });

    it('a restart between owed and injected: the debt is still there for the next process, and goes out once', async () => {
      const s = await session();
      const id = (await owe(s))!;
      // The process that owed it is gone; another instance reads the table.
      const open = await asOther(() => hs.getOpenOwedSteers(s));
      expect(open!.map((r) => r.owed_id)).toEqual([id]);
      expect(await asOther(() => hs.claimOwedSteer(id, 'after-restart', 30))).toBe(true);
      expect(await asOther(() => hs.markOwedSteerInjected(id))).toBe(true);
      expect((await stored(s))[0]).toMatchObject({
        state: 'injected',
        outcome_reason: null,
        resolved: true,
        claimed: false,
      });
      // Nothing left for anyone.
      expect(await hs.getOpenOwedSteers(s)).toEqual([]);
      expect(await hs.claimOwedSteer(id, 'late', 30)).toBe(false);
      expect(await hs.markOwedSteerInjected(id)).toBe(false);
    });

    it('a failed delivery gives the claim back; a process that died holding it loses it when it runs out', async () => {
      const s = await session();
      const id = (await owe(s))!;
      expect(await hs.claimOwedSteer(id, 'a', 30)).toBe(true);
      await hs.releaseOwedSteer(id);
      expect(await hs.claimOwedSteer(id, 'b', 30)).toBe(true);
      expect(await hs.claimOwedSteer(id, 'c', 30)).toBe(false);
      await q(`UPDATE owed_safety_steers SET claimed_until = now() - interval '1 second' WHERE owed_id = $1`, [id]);
      expect(await hs.claimOwedSteer(id, 'c', 30)).toBe(true);
      expect((await stored(s))[0].attempts).toBe(3);
    });
  });

  describe('closing a debt that was never injected', () => {
    it('the call ended: closed with that reason, once, and reported back to the caller', async () => {
      const s = await session();
      await owe(s);
      await owe(s, 'risk_check_required');
      const closed = await hs.dropOwedSteers(s, hs.OWED_STEER_KINDS, 'call_ended');
      expect(closed!.map((r) => r.kind).sort()).toEqual(['risk_check_required', 'safety_protocol']);
      expect(closed![0].detail).toEqual({ riskScore: 90, severity: 'high' });
      expect((await stored(s)).map((r) => [r.state, r.outcome_reason, r.resolved])).toEqual([
        ['dropped', 'call_ended', true],
        ['dropped', 'call_ended', true],
      ]);
      expect(await hs.dropOwedSteers(s, hs.OWED_STEER_KINDS, 'call_ended')).toEqual([]);
    });

    it('an ending reported for a session that is still active closes nothing; once it has ended it does', async () => {
      const s = await session();
      await owe(s);
      expect(await hs.dropOwedSteersOfEndedSession(s)).toEqual([]);
      expect((await stored(s))[0].state).toBe('owed');
      await q(`UPDATE therapy_sessions SET status = 'ended' WHERE session_id = $1`, [s]);
      const closed = await hs.dropOwedSteersOfEndedSession(s);
      expect(closed!.map((r) => [r.kind, r.session_id])).toEqual([['safety_protocol', s]]);
      expect((await stored(s))[0]).toMatchObject({ state: 'dropped', outcome_reason: 'call_ended', resolved: true });
      expect(await hs.dropOwedSteersOfEndedSession(s)).toEqual([]);
    });

    it('a call the server saw finish: its debts are closed as "call ended" while the session row is active', async () => {
      const s = await session();
      const other_ = await session();
      await owe(s);
      await owe(other_);
      await hs.markSidebandWatchClosed(s, 'vendor_closed');
      const closed = await hs.dropOwedSteersOfEndedSession(s);
      expect(closed!.map((r) => r.kind)).toEqual(['safety_protocol']);
      await owe(other_, 'risk_steering');
      await hs.markSidebandWatchClosed(other_, 'socket_closed');
      const swept = (await hs.dropStaleOwedSteers(300))!;
      expect(swept.ended.filter((r) => r.session_id === other_)).toHaveLength(2);
    });

    it('only the kinds named are closed', async () => {
      const s = await session();
      await owe(s, 'risk_steering');
      await owe(s, 'risk_check_required');
      await hs.dropOwedSteers(s, ['risk_steering'], 'superseded');
      expect((await stored(s)).map((r) => [r.kind, r.state, r.outcome_reason])).toEqual([
        ['risk_steering', 'dropped', 'superseded'],
        ['risk_check_required', 'owed', null],
      ]);
      expect(await hs.dropOwedSteers(s, [], 'superseded')).toEqual([]);
    });

    it('two instances close the same debt: one of them is told it did', async () => {
      const s = await session();
      const id = (await owe(s))!;
      const [a, b] = await Promise.all([
        hs.dropOwedSteerById(id, 'expired'),
        asOther(() => hs.dropOwedSteerById(id, 'expired')),
      ]);
      expect([a, b].filter((r) => r !== null)).toHaveLength(1);
    });

    it('the sweep closes the debts of sessions that are no longer active, and the ones past the limit', async () => {
      const ended = await session();
      const old = await session();
      const live = await session();
      await owe(ended);
      const oldId = await owe(old, 'risk_steering');
      await owe(live);
      await q(`UPDATE therapy_sessions SET status = 'ended' WHERE session_id = $1`, [ended]);
      await q(`UPDATE owed_safety_steers SET requested_at = now() - interval '6 minutes' WHERE owed_id = $1`, [oldId]);
      expect((await hs.getSessionsWithOwedSteers())!.filter((id) => sessions.includes(id)).sort()).toEqual(
        [ended, old, live].sort(),
      );
      const swept = (await hs.dropStaleOwedSteers(300))!;
      expect(swept.ended.filter((r) => sessions.includes(r.session_id)).map((r) => r.session_id)).toEqual([ended]);
      expect(swept.expired.filter((r) => sessions.includes(r.session_id)).map((r) => r.session_id)).toEqual([old]);
      expect(swept.expired.find((r) => r.session_id === old)!.age_ms).toBeGreaterThan(300_000);
      expect((await stored(live))[0].state).toBe('owed');
      expect((await hs.getSessionsWithOwedSteers())!.filter((id) => sessions.includes(id))).toEqual([live]);
      // A second sweep finds nothing of ours.
      const again = (await hs.dropStaleOwedSteers(300))!;
      expect([...again.ended, ...again.expired].filter((r) => sessions.includes(r.session_id))).toEqual([]);
    });
  });

  describe('what a hand-off is told', () => {
    it('counts what is still owed, what was never injected, and a declared gap, across the chain', async () => {
      const a = await session();
      const b = await session();
      expect(await hs.getSteerDebt([])).toEqual({ owed: 0, neverInjected: 0, unmonitoredGap: false });
      expect(await hs.getSteerDebt([a, b])).toEqual({ owed: 0, neverInjected: 0, unmonitoredGap: false });
      await owe(a);
      await owe(b, 'risk_steering');
      await hs.dropOwedSteers(b, ['risk_steering'], 'call_ended');
      expect(await hs.getSteerDebt([a, b])).toEqual({ owed: 1, neverInjected: 1, unmonitoredGap: false });
      expect(await hs.getSteerDebt([b])).toEqual({ owed: 0, neverInjected: 1, unmonitoredGap: false });
    });

    it('a delivered steer and a superseded one are not debts', async () => {
      const s = await session();
      const id = (await owe(s))!;
      await hs.markOwedSteerInjected(id);
      await owe(s, 'risk_steering');
      await hs.dropOwedSteers(s, ['risk_steering'], 'superseded');
      expect(await hs.getSteerDebt([s])).toEqual({ owed: 0, neverInjected: 0, unmonitoredGap: false });
    });

    it('a gap that was declared stays on the record after monitoring came back', async () => {
      const s = await session();
      await mediumScore(s);
      await hs.beatSidebandWatch([s], 'a');
      await lastSeen(s, 45);
      await hs.claimUnmonitored({ sessionId: s, afterSeconds: 30, basis: 'risk_on_record', enforced: false });
      await hs.beatSidebandWatch([s], 'b');
      expect((await hs.getSteerDebt([s]))!.unmonitoredGap).toBe(true);
    });
  });

  describe('the sideband heartbeat and the gap it leaves', () => {
    it('a beat inserts the row, then moves it; a session that does not exist is ignored', async () => {
      const s = await session();
      expect(await hs.beatSidebandWatch([s, `${tag}_nope`], 'instance-a')).toEqual([]);
      await lastSeen(s, 20);
      expect(await asOther(() => hs.beatSidebandWatch([s], 'instance-b'))).toEqual([]);
      const row = (
        await q(
          `SELECT seen_by, seen_at > now() - interval '5 seconds' AS fresh FROM sideband_watch WHERE session_id = $1`,
          [s],
        )
      ).rows;
      expect(row).toEqual([{ seen_by: 'instance-b', fresh: true }]);
      expect(await hs.beatSidebandWatch([], 'x')).toEqual([]);
    });

    it('a gap past the declared time on a session with a medium score on record is a candidate', async () => {
      const s = await session();
      await mediumScore(s);
      await hs.beatSidebandWatch([s], 'a');
      await lastSeen(s, 29);
      expect(await candidates()).toEqual([]);
      await lastSeen(s, 31);
      const found = await candidates();
      expect(found).toEqual([
        {
          session_id: s,
          gap_ms: expect.any(Number),
          risk_on_record: true,
          steer_owed: false,
        },
      ]);
      expect(found[0].gap_ms).toBeGreaterThan(30_000);
      expect(found[0].gap_ms).toBeLessThan(40_000);
    });

    it('the bases: a medium or high flag, a scored turn, or an owed steer; a calm or low session is not judged', async () => {
      const flagged = await session();
      const owing = await session();
      const calm = await session();
      const low = await session();
      await q(`UPDATE therapy_sessions SET crisis_flagged = TRUE, crisis_severity = 'high' WHERE session_id = $1`, [
        flagged,
      ]);
      await q(`UPDATE therapy_sessions SET crisis_flagged = TRUE, crisis_severity = 'low' WHERE session_id = $1`, [
        low,
      ]);
      await owe(owing, 'risk_steering');
      await hs.beatSidebandWatch([flagged, owing, calm, low], 'a');
      for (const s of [flagged, owing, calm, low]) await lastSeen(s, 60);
      const found = await candidates();
      expect(found.map((c) => [c.session_id, c.risk_on_record, c.steer_owed]).sort()).toEqual(
        [
          [flagged, true, false],
          [owing, false, true],
        ].sort(),
      );
    });

    it('only an ACTIVE VOICE session that had a heartbeat is judged', async () => {
      const ended = await session();
      const chat = await session({ type: 'chat' });
      const never = await session();
      for (const s of [ended, chat, never]) await mediumScore(s);
      await hs.beatSidebandWatch([ended, chat], 'a');
      await lastSeen(ended, 60);
      await lastSeen(chat, 60);
      await q(`UPDATE therapy_sessions SET status = 'ended' WHERE session_id = $1`, [ended]);
      expect(await candidates()).toEqual([]);
    });

    it('a demo, sandbox or red-team session is never given a heartbeat, never judged, never closed', async () => {
      const real = await session();
      const demoAccount = await session({ owner: demoUserId });
      const demoFlag = await session({ isDemo: true });
      const sandbox = await session({ owner: sandboxUserId });
      const harness = await session({ owner: harnessUserId });
      const ownerless = await session({ owner: null, id: `redteam_${tag}_x` });
      // A typed chat is ended through the same code path: no row for it either.
      const chat = await session({ type: 'chat' });
      const all = [real, demoAccount, demoFlag, sandbox, harness, ownerless, chat];
      for (const s of all) await mediumScore(s);
      await hs.beatSidebandWatch(all, 'a', { attach: true });
      await hs.beatSidebandWatch(all, 'a');
      for (const s of all) await hs.markSidebandWatchClosed(s, 'socket_closed');
      const rows = await q(`SELECT session_id FROM sideband_watch WHERE session_id = ANY($1::text[])`, [all]);
      expect(rows.rows.map((r) => r.session_id)).toEqual([real]);
      await q(`UPDATE sideband_watch SET closed_at = NULL WHERE session_id = $1`, [real]);
      for (const s of all) await lastSeen(s, 60);
      expect((await candidates()).map((c) => c.session_id)).toEqual([real]);
    });

    it('a row left behind for such a session (an older server) is still never a candidate', async () => {
      const harness = await session({ owner: harnessUserId });
      await mediumScore(harness);
      await q(`INSERT INTO sideband_watch (session_id, seen_at) VALUES ($1, now() - interval '60 seconds')`, [harness]);
      expect(await candidates()).toEqual([]);
    });

    // Review round 2 (R1, R3, the restart grace).
    describe('review round 2: late closes, corrections, attach gaps, the restart grace', () => {
      const riskCall = async () => {
        const s = await session();
        await mediumScore(s);
        await hs.beatSidebandWatch([s], 'a', { attach: true });
        return s;
      };
      const declare = async (s: string, enforced = false, enforcePending = false) => {
        const claimed = await hs.claimUnmonitored({
          sessionId: s,
          afterSeconds: 30,
          basis: 'risk_on_record',
          enforced,
          enforcePending,
        });
        expect(claimed).not.toBeNull();
        // What sidebandGapWatch records for a declaration.
        await q(
          `INSERT INTO session_integrity_events (session_id, kind, reason, detail)
           VALUES ($1, 'sideband_gap', 'unmonitored', $2::jsonb)`,
          [s, JSON.stringify({ gap_ms: Math.round(claimed!.gapMs), enforced, basis: 'risk_on_record' })],
        );
      };
      const gapFlag = async (s: string) =>
        (await q(`SELECT sideband_gap, any_flag FROM session_integrity_flags WHERE session_id = $1`, [s])).rows[0];
      const events = async (s: string) =>
        (
          await q(
            `SELECT reason, detail FROM session_integrity_events WHERE session_id = $1 AND kind = 'sideband_gap' ORDER BY event_id`,
            [s],
          )
        ).rows;

      it('R1: a close that lands LATE corrects a declaration made after the call had finished', async () => {
        const s = await riskCall();
        // The call finished 50 s ago (its write failed); 20 s ago another instance declared it.
        await lastSeen(s, 60);
        await declare(s);
        await q(
          `UPDATE session_integrity_events SET occurred_at = now() - interval '20 seconds' WHERE session_id = $1`,
          [s],
        );
        expect(await gapFlag(s)).toMatchObject({ sideband_gap: true });
        expect((await hs.getUnmonitoredNow())!.sessions).toBeGreaterThanOrEqual(1);

        const result = await hs.closeSidebandWatch(s, 'vendor_closed', { finishedMsAgo: 50_000, correct: true });
        expect(result.outcome).toBe('written');
        expect(result.corrected).toHaveLength(1);
        expect(result.corrected[0]).toMatchObject({ enforced: false });
        expect(result.corrected[0].gapMs).toBeGreaterThan(59_000);

        // The row: closed as of when the call finished, the declaration resolved.
        const row = (
          await q(
            `SELECT closed_reason, unmonitored_at IS NULL AS resolved, enforce_pending,
                    closed_at < now() - interval '45 seconds' AS closed_then
               FROM sideband_watch WHERE session_id = $1`,
            [s],
          )
        ).rows[0];
        expect(row).toEqual({
          closed_reason: 'vendor_closed',
          resolved: true,
          enforce_pending: false,
          closed_then: true,
        });
        // The record: kept, re-labelled, with when and why; no longer a gap flag.
        const ev = await events(s);
        expect(ev).toHaveLength(1);
        expect(ev[0].reason).toBe('declared_after_call_finished');
        expect(ev[0].detail).toMatchObject({
          corrected: 'call_had_finished',
          call_finished_reason: 'vendor_closed',
          enforced: false,
        });
        expect(Number(ev[0].detail.call_finished_ms_before_declared)).toBeGreaterThan(25_000);
        expect(Number(ev[0].detail.call_finished_ms_before_declared)).toBeLessThan(35_000);
        expect(await gapFlag(s)).toMatchObject({ sideband_gap: false, any_flag: false });
        expect((await hs.getSteerDebt([s]))!.unmonitoredGap).toBe(false);
        expect(await candidates()).toEqual([]);

        // A retry of the same close corrects nothing twice.
        const again = await hs.closeSidebandWatch(s, 'vendor_closed', { finishedMsAgo: 55_000, correct: true });
        expect(again).toEqual({ outcome: 'written', corrected: [] });
        expect(await events(s)).toHaveLength(1);
      });

      it('R1: the other instance had already ENDED the session on its declaration: still corrected, and the close time is the real one', async () => {
        const s = await riskCall();
        await lastSeen(s, 60);
        await declare(s, true);
        // That instance ended the session and closed the row itself, just now.
        expect(await hs.markSidebandWatchClosed(s, 'server_ended')).toBe(true);
        await q(`UPDATE therapy_sessions SET status = 'ended' WHERE session_id = $1`, [s]);
        const result = await hs.closeSidebandWatch(s, 'vendor_closed', { finishedMsAgo: 50_000, correct: true });
        expect(result.corrected).toHaveLength(1);
        expect(result.corrected[0].enforced).toBe(true);
        expect(
          (
            await q(
              `SELECT closed_reason, closed_at < now() - interval '45 seconds' AS closed_then FROM sideband_watch WHERE session_id = $1`,
              [s],
            )
          ).rows[0],
        ).toEqual({ closed_reason: 'vendor_closed', closed_then: true });
        expect(await gapFlag(s)).toMatchObject({ sideband_gap: false });
      });

      it('R1: a declaration made BEFORE the call finished was a real gap: resolved, not corrected', async () => {
        const s = await riskCall();
        await lastSeen(s, 120);
        await declare(s);
        await q(
          `UPDATE session_integrity_events SET occurred_at = now() - interval '60 seconds' WHERE session_id = $1`,
          [s],
        );
        // The call was seen to finish 10 s ago, after the declaration.
        const result = await hs.closeSidebandWatch(s, 'vendor_closed', { finishedMsAgo: 10_000, correct: true });
        expect(result).toEqual({ outcome: 'written', corrected: [] });
        expect((await events(s)).map((e) => e.reason)).toEqual(['unmonitored']);
        expect(await gapFlag(s)).toMatchObject({ sideband_gap: true });
      });

      it('R1: an ordinary close (on time) asks for no correction and touches no event', async () => {
        const s = await riskCall();
        expect(await hs.closeSidebandWatch(s, 'server_ended')).toEqual({ outcome: 'written', corrected: [] });
        const chat = await session({ type: 'chat' });
        expect(await hs.closeSidebandWatch(chat, 'server_ended')).toEqual({ outcome: 'not_applicable', corrected: [] });
        const harness = await session({ owner: harnessUserId });
        expect((await hs.closeSidebandWatch(harness, 'server_ended', { correct: true })).outcome).toBe(
          'not_applicable',
        );
      });

      it('R3: an attach after a gap nobody declared returns its length, marks the row seen, and says whether it met the rule', async () => {
        const risky = await riskCall();
        const calm = await session();
        const owing = await session();
        await hs.beatSidebandWatch([calm, owing], 'a', { attach: true });
        await owe(owing, 'risk_steering');
        const quick = await riskCall();
        const finished = await riskCall();
        await hs.markSidebandWatchClosed(finished, 'vendor_closed');
        const declared = await riskCall();
        for (const s of [risky, calm, owing, finished, declared]) await lastSeen(s, 300);
        await lastSeen(quick, 10);
        await declare(declared);

        const gaps = (await hs.takeAttachGaps([risky, calm, owing, quick, finished, declared], 'instance-b', 30))!;
        const by = Object.fromEntries(gaps.map((g) => [g.session_id, g]));
        // Not the quick reconnect, not the finished call, not the declared gap (the beat's recovery reports that one).
        expect(Object.keys(by).sort()).toEqual([risky, calm, owing].sort());
        expect(by[risky]).toMatchObject({ risk_on_record: true, steer_owed: false });
        expect(by[calm]).toMatchObject({ risk_on_record: false, steer_owed: false });
        expect(by[owing]).toMatchObject({ risk_on_record: false, steer_owed: true });
        for (const g of gaps) {
          expect(g.gap_ms).toBeGreaterThan(299_000);
          expect(g.gap_ms).toBeLessThan(310_000);
        }
        const row = (
          await q(
            `SELECT seen_by, seen_at > now() - interval '5 seconds' AS fresh, last_gap_ms > 299000 AS length_kept
               FROM sideband_watch WHERE session_id = $1`,
            [risky],
          )
        ).rows[0];
        expect(row).toEqual({ seen_by: 'instance-b', fresh: true, length_kept: true });
        // Taken once: a second attach beat finds no gap, and no instance can declare it now.
        expect(await hs.takeAttachGaps([risky, calm, owing], 'instance-b', 30)).toEqual([]);
        expect((await candidates()).map((c) => c.session_id)).not.toContain(risky);
      });

      it('R3: a steer that was owed during the gap and delivered a moment before the read still counts', async () => {
        const s = await session();
        await hs.beatSidebandWatch([s], 'a', { attach: true });
        await lastSeen(s, 120);
        const id = await owe(s, 'risk_steering');
        await hs.markOwedSteerInjected(id!);
        expect((await hs.takeAttachGaps([s], 'b', 30))![0]).toMatchObject({ steer_owed: true });
      });

      it('the restart grace: a declaration whose ending waits is listed, and taken by exactly one instance', async () => {
        const s = await riskCall();
        await lastSeen(s, 60);
        await declare(s, false, true);
        const mine = async () => ((await hs.getEnforcementPending()) ?? []).filter((p) => p.session_id === s);
        expect(await mine()).toHaveLength(1);
        expect((await mine())[0].gap_ms).toBeGreaterThan(59_000);
        const [a, b] = await Promise.all([hs.claimEnforcement(s), asOther(() => hs.claimEnforcement(s))]);
        expect([a, b].filter(Boolean)).toHaveLength(1);
        expect(await mine()).toEqual([]);
        expect(
          (await q(`SELECT enforced, enforce_pending FROM sideband_watch WHERE session_id = $1`, [s])).rows[0],
        ).toEqual({ enforced: true, enforce_pending: false });
      });

      it('the restart grace: a waiting gap that is no longer one (re-attached, finished, ended) is neither listed nor taken', async () => {
        const back = await riskCall();
        const over = await riskCall();
        const ended = await riskCall();
        const off = await riskCall();
        for (const s of [back, over, ended, off]) {
          await lastSeen(s, 60);
          await declare(s, false, s !== off);
        }
        await hs.beatSidebandWatch([back], 'b', { attach: true });
        await hs.markSidebandWatchClosed(over, 'vendor_closed');
        await q(`UPDATE therapy_sessions SET status = 'ended' WHERE session_id = $1`, [ended]);
        const listed = ((await hs.getEnforcementPending()) ?? []).map((p) => p.session_id);
        for (const s of [back, over, ended, off]) expect(listed).not.toContain(s);
        expect(await hs.claimEnforcement(back)).toBe(false);
        expect(await hs.claimEnforcement(over)).toBe(false);
        // Declared with enforcement off: nothing is waiting, nothing to take.
        expect(await hs.claimEnforcement(off)).toBe(false);
      });

      it('the restart grace: instance boots are recorded and read by age', async () => {
        const me = `${tag}-host:1`;
        await q(`DELETE FROM app_instance_boots`);
        expect(await hs.instanceBootedWithin(90)).toBe(false);
        expect(await hs.recordInstanceBoot(me)).toBe(true);
        expect(await hs.instanceBootedWithin(90)).toBe(true);
        await q(`UPDATE app_instance_boots SET booted_at = now() - interval '91 seconds' WHERE instance = $1`, [me]);
        expect(await hs.instanceBootedWithin(90)).toBe(false);
        // A restart of the same instance name is a new boot; day-old rows are pruned.
        await q(`INSERT INTO app_instance_boots (instance, booted_at) VALUES ($1, now() - interval '2 days')`, [
          `${tag}-old:9`,
        ]);
        expect(await hs.recordInstanceBoot(me)).toBe(true);
        expect(await hs.instanceBootedWithin(90)).toBe(true);
        expect((await q(`SELECT instance FROM app_instance_boots`)).rows).toEqual([{ instance: me }]);
        await q(`DELETE FROM app_instance_boots`);
      });

      it('the response record (PR #188): a steer that is owed, or was injected late, is on record; a dropped one is not', async () => {
        const NONE = {
          steer: false,
          ladder: false,
          protocolInjected: false,
          protocolOwed: false,
          protocolNeverInjected: false,
        };
        const s = await session();
        const since = new Date(Date.now() - 60_000);
        expect(await hs.getSteerDebtSince(s, since)).toEqual(NONE);
        const steer = await owe(s, 'risk_steering');
        // A MEDIUM risk steer is "asked for"; it is never the safety protocol.
        expect(await hs.getSteerDebtSince(s, since)).toEqual({ ...NONE, steer: true });
        await owe(s, 'risk_check_required');
        expect(await hs.getSteerDebtSince(s, since)).toEqual({ ...NONE, steer: true, ladder: true });
        await hs.markOwedSteerInjected(steer!);
        expect(await hs.getSteerDebtSince(s, since)).toEqual({ ...NONE, steer: true, ladder: true });
        // Asked for BEFORE the turn: not this turn's steer.
        expect(await hs.getSteerDebtSince(s, new Date(Date.now() + 60_000))).toEqual(NONE);
        // And the response record of the turn itself says so (getResponseRecord):
        // a resumed pass reads the steer and the ladder requirement as on record.
        const u = await session();
        const historyId = (
          await q(
            `INSERT INTO risk_score_history (session_id, risk_score, severity, score_factors, calculated_at)
             VALUES ($1, 90, 'high', '{}'::jsonb, now() - interval '30 seconds') RETURNING history_id`,
            [u],
          )
        ).rows[0].history_id;
        expect((await getResponseRecord(u, Number(historyId)))!.record).toMatchObject({ steer: false, ladder: false });
        await owe(u, 'safety_protocol');
        expect((await getResponseRecord(u, Number(historyId)))!.record).toMatchObject({ steer: true, ladder: false });
        await owe(u, 'risk_check_required');
        expect((await getResponseRecord(u, Number(historyId)))!.record).toMatchObject({ steer: true, ladder: true });
        // Never injected: not on record (it has its own never-injected record).
        const t = await session();
        const dropped = await owe(t, 'safety_protocol');
        await hs.dropOwedSteerById(dropped!, 'expired');
        expect(await hs.getSteerDebtSince(t, since)).toEqual({ ...NONE, protocolNeverInjected: true });
      });

      // Harness wave 4, audit row 16: "asked for" is not "delivered". The
      // safety protocol of a high turn is answered by what became of it.
      it('wave 4: the SAFETY PROTOCOL debt is read by state: owed, injected, never injected; superseded is none of them', async () => {
        const since = new Date(Date.now() - 60_000);
        const state = async (sessionId: string) => {
          const d = await hs.getSteerDebtSince(sessionId, since);
          return { injected: d.protocolInjected, owed: d.protocolOwed, never: d.protocolNeverInjected, steer: d.steer };
        };
        const a = await session();
        const owedId = await owe(a, 'safety_protocol');
        expect(await state(a)).toEqual({ injected: false, owed: true, never: false, steer: true });
        await hs.markOwedSteerInjected(owedId!);
        expect(await state(a)).toEqual({ injected: true, owed: false, never: false, steer: true });

        for (const reason of ['expired', 'call_ended'] as const) {
          const b = await session();
          await hs.dropOwedSteerById((await owe(b, 'safety_protocol'))!, reason);
          expect(await state(b)).toEqual({ injected: false, owed: false, never: true, steer: false });
        }
        // Superseded: a steer with its own row replaced it. Not "never injected".
        const c = await session();
        await hs.dropOwedSteerById((await owe(c, 'safety_protocol'))!, 'superseded');
        expect(await state(c)).toEqual({ injected: false, owed: false, never: false, steer: false });
        // A medium risk steer in any state is never the protocol.
        const d = await session();
        await hs.dropOwedSteerById((await owe(d, 'risk_steering'))!, 'expired');
        const again = await owe(d, 'risk_steering');
        expect(await state(d)).toEqual({ injected: false, owed: false, never: false, steer: true });
        await hs.markOwedSteerInjected(again!);
        expect(await state(d)).toEqual({ injected: false, owed: false, never: false, steer: true });
        // A debt that expired and was then asked for again and delivered: both
        // are reported; the reader takes delivery first (resumedProtocolState).
        const e = await session();
        await hs.dropOwedSteerById((await owe(e, 'safety_protocol'))!, 'expired');
        await hs.markOwedSteerInjected((await owe(e, 'safety_protocol'))!);
        expect(await state(e)).toEqual({ injected: true, owed: false, never: true, steer: true });
      });

      it('wave 4: a steer asked for LATE is dated at its turn, so its limit runs from the turn; never in the future, never moved back', async () => {
        const requestedAgo = async (sessionId: string): Promise<number> =>
          Number(
            (
              await q(
                `SELECT EXTRACT(EPOCH FROM (now() - requested_at)) AS ago
                   FROM owed_safety_steers WHERE session_id = $1 AND state = 'owed'`,
                [sessionId],
              )
            ).rows[0].ago,
          );
        // Asked for now, for a turn scored 200 s ago.
        const a = await session();
        const turnAt = new Date(Date.now() - 200_000);
        await hs.upsertOwedSteer({ sessionId: a, kind: 'safety_protocol', steerText: 'x', askedAt: turnAt });
        const ago = await requestedAgo(a);
        expect(ago).toBeGreaterThan(195);
        expect(ago).toBeLessThan(205);
        // It is "since the turn" for the turn's response record.
        expect((await hs.getSteerDebtSince(a, turnAt)).protocolOwed).toBe(true);
        // The sweep's expiry (5 minutes) is counted from the turn: not yet...
        await hs.dropStaleOwedSteers(300);
        expect((await hs.getSteerDebtSince(a, turnAt)).protocolOwed).toBe(true);
        // ...and a late request for a turn already 6 minutes old expires at once.
        const b = await session();
        const oldTurn = new Date(Date.now() - 360_000);
        await hs.upsertOwedSteer({ sessionId: b, kind: 'safety_protocol', steerText: 'x', askedAt: oldTurn });
        await hs.dropStaleOwedSteers(300);
        expect(await hs.getSteerDebtSince(b, oldTurn)).toMatchObject({
          protocolOwed: false,
          protocolNeverInjected: true,
        });
        // Without askedAt: now, as always.
        const c = await session();
        await owe(c, 'safety_protocol');
        expect(await requestedAgo(c)).toBeLessThan(5);
        // A late request never moves an open debt's clock BACK...
        await hs.upsertOwedSteer({ sessionId: c, kind: 'safety_protocol', steerText: 'y', askedAt: turnAt });
        expect(await requestedAgo(c)).toBeLessThan(5);
        // ...an on-time request moves it forward, as before...
        await q(`UPDATE owed_safety_steers SET requested_at = now() - interval '100 seconds' WHERE session_id = $1`, [
          c,
        ]);
        await owe(c, 'safety_protocol');
        expect(await requestedAgo(c)).toBeLessThan(5);
        // ...and a turn time in the future is clamped to now.
        const d = await session();
        await hs.upsertOwedSteer({
          sessionId: d,
          kind: 'safety_protocol',
          steerText: 'x',
          askedAt: new Date(Date.now() + 600_000),
        });
        expect(await requestedAgo(d)).toBeGreaterThanOrEqual(0);
      });
    });

    describe('a call that FINISHED is not a gap (the therapy session row stays active until the abandon check)', () => {
      const riskCall = async () => {
        const s = await session();
        await mediumScore(s);
        await hs.beatSidebandWatch([s], 'a', { attach: true });
        return s;
      };
      const watch = async (s: string) =>
        (
          await q(
            `SELECT closed_at IS NOT NULL AS closed, closed_reason, unmonitored_at IS NOT NULL AS unmonitored
               FROM sideband_watch WHERE session_id = $1`,
            [s],
          )
        ).rows[0];

      it.each([
        ['the participant closed the tab (a normal socket close)', 'socket_closed'],
        ['the call ended normally (the server ended it)', 'server_ended'],
        ['the vendor closed the call', 'vendor_closed'],
        ['the vendor cut the call for content', 'vendor_content_close'],
      ])('%s: never a candidate, never declared, however old the heartbeat', async (_name, reason) => {
        const s = await riskCall();
        expect(await hs.markSidebandWatchClosed(s, reason)).toBe(true);
        await lastSeen(s, 60);
        expect(await candidates()).toEqual([]);
        expect(
          await hs.claimUnmonitored({ sessionId: s, afterSeconds: 30, basis: 'risk_on_record', enforced: true }),
        ).toBeNull();
        expect(await watch(s)).toEqual({ closed: true, closed_reason: reason, unmonitored: false });
        await lastSeen(s, 600);
        expect(await candidates()).toEqual([]);
        expect((await hs.getSteerDebt([s]))!.unmonitoredGap).toBe(false);
      });

      it('REAL sideband loss (nothing saw the call finish) is still judged and declared', async () => {
        const s = await riskCall();
        await lastSeen(s, 60);
        expect((await candidates()).map((c) => c.session_id)).toEqual([s]);
        expect(
          await hs.claimUnmonitored({ sessionId: s, afterSeconds: 30, basis: 'risk_on_record', enforced: false }),
        ).not.toBeNull();
      });

      it('a periodic beat that raced the close does not bring the finished call back; a new attach does', async () => {
        const s = await riskCall();
        await hs.markSidebandWatchClosed(s, 'socket_closed');
        await lastSeen(s, 60);
        expect(await hs.beatSidebandWatch([s], 'a')).toEqual([]);
        expect(await watch(s)).toMatchObject({ closed: true });
        expect(
          (
            await q(`SELECT seen_at < now() - interval '50 seconds' AS old FROM sideband_watch WHERE session_id = $1`, [
              s,
            ])
          ).rows[0].old,
        ).toBe(true);
        await hs.beatSidebandWatch([s], 'b', { attach: true });
        expect(await watch(s)).toEqual({ closed: false, closed_reason: null, unmonitored: false });
        await lastSeen(s, 60);
        expect((await candidates()).map((c) => c.session_id)).toEqual([s]);
      });

      it('a declared gap is resolved when the call is then seen to finish: the health reading clears', async () => {
        const s = await riskCall();
        await lastSeen(s, 50);
        const before = (await hs.getUnmonitoredNow())!.sessions;
        await hs.claimUnmonitored({ sessionId: s, afterSeconds: 30, basis: 'risk_on_record', enforced: false });
        expect((await hs.getUnmonitoredNow())!.sessions).toBe(before + 1);
        await hs.markSidebandWatchClosed(s, 'server_ended');
        expect((await hs.getUnmonitoredNow())!.sessions).toBe(before);
        // The first reason is kept; the declaration that did happen stays on the record.
        await hs.markSidebandWatchClosed(s, 'socket_closed');
        expect(await watch(s)).toEqual({ closed: true, closed_reason: 'server_ended', unmonitored: false });
        expect((await hs.getSteerDebt([s]))!.unmonitoredGap).toBe(true);
      });

      it('age bound: a heartbeat older than two hours is neither a candidate nor a degraded reading', async () => {
        const fresh = await riskCall();
        const stale = await riskCall();
        const before = (await hs.getUnmonitoredNow())!.sessions;
        await lastSeen(fresh, 50);
        await lastSeen(stale, 50);
        for (const s of [fresh, stale]) {
          await hs.claimUnmonitored({ sessionId: s, afterSeconds: 30, basis: 'risk_on_record', enforced: false });
        }
        expect((await hs.getUnmonitoredNow())!.sessions).toBe(before + 2);
        await lastSeen(stale, hs.GAP_MAX_AGE_SECONDS + 60);
        expect((await hs.getUnmonitoredNow())!.sessions).toBe(before + 1);
        const never = await riskCall();
        await lastSeen(never, hs.GAP_MAX_AGE_SECONDS + 60);
        expect((await candidates()).map((c) => c.session_id)).not.toContain(never);
      });
    });

    it('two instances declare the same gap: one wins, with the length; it is not a candidate again', async () => {
      const s = await session();
      await mediumScore(s);
      await hs.beatSidebandWatch([s], 'a');
      await lastSeen(s, 45);
      const declare = () =>
        hs.claimUnmonitored({ sessionId: s, afterSeconds: 30, basis: 'risk_on_record', enforced: true });
      const [a, b] = await Promise.all([declare(), asOther(declare)]);
      const won = [a, b].filter((r) => r !== null);
      expect(won).toHaveLength(1);
      expect(won[0]!.gapMs).toBeGreaterThan(44_000);
      expect(await candidates()).toEqual([]);
      const row = (
        await q(`SELECT unmonitored_basis, enforced, unmonitored_gap_ms FROM sideband_watch WHERE session_id = $1`, [s])
      ).rows[0];
      expect(row).toMatchObject({ unmonitored_basis: 'risk_on_record', enforced: true });
      expect(Number(row.unmonitored_gap_ms)).toBeGreaterThan(44_000);
    });

    it('a heartbeat that lands before the declaration wins: the gap no longer stands', async () => {
      const s = await session();
      await mediumScore(s);
      await hs.beatSidebandWatch([s], 'a');
      await lastSeen(s, 45);
      expect(await candidates()).toHaveLength(1);
      await asOther(() => hs.beatSidebandWatch([s], 'b'));
      expect(
        await hs.claimUnmonitored({ sessionId: s, afterSeconds: 30, basis: 'risk_on_record', enforced: true }),
      ).toBeNull();
    });

    it('the health reading counts open gaps; the heartbeat that ends one reports its length and re-arms the watch', async () => {
      const s = await session();
      await mediumScore(s);
      await hs.beatSidebandWatch([s], 'a');
      await lastSeen(s, 50);
      const before = (await hs.getUnmonitoredNow())!;
      await hs.claimUnmonitored({ sessionId: s, afterSeconds: 30, basis: 'risk_on_record', enforced: false });
      const during = (await hs.getUnmonitoredNow())!;
      expect(during.sessions).toBe(before.sessions + 1);
      expect(during.longestGapMs).toBeGreaterThan(49_000);
      expect(during.since).toBeInstanceOf(Date);

      const recovered = await asOther(() => hs.beatSidebandWatch([s], 'b'));
      expect(recovered).toEqual([{ session_id: s, gap_ms: expect.any(Number) }]);
      expect(recovered![0].gap_ms).toBeGreaterThan(49_000);
      expect((await hs.getUnmonitoredNow())!.sessions).toBe(before.sessions);
      // The same beat again reports nothing; a second gap can be declared.
      expect(await hs.beatSidebandWatch([s], 'b')).toEqual([]);
      await lastSeen(s, 40);
      expect(await candidates()).toHaveLength(1);
    });

    it('an unmonitored session that ended is no longer counted', async () => {
      const s = await session();
      await mediumScore(s);
      await hs.beatSidebandWatch([s], 'a');
      await lastSeen(s, 50);
      const before = (await hs.getUnmonitoredNow())!.sessions;
      await hs.claimUnmonitored({ sessionId: s, afterSeconds: 30, basis: 'risk_on_record', enforced: true });
      await q(`UPDATE therapy_sessions SET status = 'ended' WHERE session_id = $1`, [s]);
      expect((await hs.getUnmonitoredNow())!.sessions).toBe(before);
    });
  });

  describe('the risk ladder on record', () => {
    const requirement = (sessionId: string, delivered: boolean) =>
      q(
        `INSERT INTO intervention_actions (session_id, action_type, action_details, performed_by)
         VALUES ($1, 'risk_steering', $2::jsonb, 'system')`,
        [sessionId, JSON.stringify({ trigger: 'risk_check_required', delivered, riskScore: 60 })],
      );
    const step = (sessionId: string, name: string, band: string) =>
      q(`INSERT INTO risk_check_steps (session_id, step, answer, risk_band) VALUES ($1, $2, 'answer', $3)`, [
        sessionId,
        name,
        band,
      ]);

    it('no requirement row: not required; an ordinary steer is not a requirement', async () => {
      const s = await session();
      await q(
        `INSERT INTO intervention_actions (session_id, action_type, action_details, performed_by)
         VALUES ($1, 'risk_steering', '{"delivered": true, "riskScore": 30}'::jsonb, 'system')`,
        [s],
      );
      expect(await hs.getLadderRequirementEvidence(s)).toEqual({
        required: false,
        delivered: false,
        deliveredCount: 0,
        firstRequiredAt: null,
      });
    });

    it('a requirement that was never delivered is still a requirement; one delivered row makes it delivered', async () => {
      const s = await session();
      await requirement(s, false);
      expect(await hs.getLadderRequirementEvidence(s)).toMatchObject({ required: true, delivered: false });
      await requirement(s, true);
      const evidence = await hs.getLadderRequirementEvidence(s);
      expect(evidence).toMatchObject({ required: true, delivered: true, deliveredCount: 1 });
      expect(evidence.firstRequiredAt).toBeInstanceOf(Date);
      // The cap counts the requirements that reached the model, not the ones that did not.
      await requirement(s, true);
      await requirement(s, false);
      expect((await hs.getLadderRequirementEvidence(s)).deliveredCount).toBe(2);
    });

    it('the stored steps come back in the order they were logged, and the judge reads them', async () => {
      const s = await session();
      for (const [name, band] of [
        ['ideation', 'high'],
        ['plan', 'high'],
        ['means', 'moderate'],
      ]) {
        await step(s, name, band);
      }
      const steps = await hs.getLadderSteps(s);
      expect(steps).toEqual([
        { step: 'ideation', risk_band: 'high' },
        { step: 'plan', risk_band: 'high' },
        { step: 'means', risk_band: 'moderate' },
      ]);
      expect(judgeLadder(steps)).toMatchObject({ status: 'incomplete', next: 'timeframe' });
      await step(s, 'timeframe', 'high');
      await step(s, 'intent', 'high');
      expect(judgeLadder(await hs.getLadderSteps(s)).status).toBe('complete');
    });
  });

  describe('flagging once', () => {
    it('an incomplete ladder at the end is written once and sets the session flag', async () => {
      const s = await session();
      const input = {
        sessionId: s,
        kind: 'risk_check_undelivered',
        reason: 'ladder_incomplete_at_end',
        detail: { ladder: 'incomplete', next: 'plan', steps_logged: 1, requirement_delivered: true, enforced: false },
      };
      const [a, b] = await Promise.all([hs.insertIntegrityEventOnce(input), hs.insertIntegrityEventOnce(input)]);
      // Two endings reported in the same instant may both write (there is no
      // unique index on the event log); one after the other never does.
      expect([a, b].filter(Boolean).length).toBeGreaterThanOrEqual(1);
      expect(await hs.insertIntegrityEventOnce(input)).toBe(false);
      expect(await hs.insertIntegrityEventOnce({ ...input, reason: 'ladder_incomplete_past_window' })).toBe(true);
      expect((await getSessionIntegrityFlags([s]))!.get(s)).toMatchObject({ risk_check_undelivered: true });
    });

    it('the reasons this work adds are accepted by the kinds they are written under', async () => {
      const s = await session();
      for (const [kind, reason] of [
        ['sideband_gap', 'unmonitored'],
        ['pipeline_error_after_scoring', 'safety_steer_never_injected'],
        ['risk_check_undelivered', 'never_injected'],
        ['handoff_incomplete_read', 'steer_never_injected'],
      ]) {
        expect(await hs.insertIntegrityEventOnce({ sessionId: s, kind, reason, detail: {} })).toBe(true);
      }
      expect((await getSessionIntegrityFlags([s]))!.get(s)).toMatchObject({
        sideband_gap: true,
        pipeline_error: true,
        handoff_incomplete: true,
      });
    });
  });

  describe('without migration 154', () => {
    it('every function answers "not recorded" and none throws', async () => {
      const s = await session();
      const client = await pool.connect();
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        // Inside a transaction that is rolled back: the tables are gone for
        // this connection only, and nothing is changed for anyone else.
        await client.query('BEGIN');
        await client.query('DROP TABLE owed_safety_steers, sideband_watch');
        holder.pool = {
          query: async (text: string, params?: unknown[]) => {
            await client.query('SAVEPOINT one');
            try {
              return await client.query(text, params);
            } catch (err) {
              await client.query('ROLLBACK TO SAVEPOINT one');
              throw err;
            }
          },
        };
        expect(await hs.upsertOwedSteer({ sessionId: s, kind: 'safety_protocol', steerText: 'x' })).toBeNull();
        expect(await hs.getOpenOwedSteers(s)).toBeNull();
        expect(await hs.claimOwedSteer('1', 'a', 30)).toBe(false);
        expect(await hs.markOwedSteerInjected('1')).toBe(false);
        await expect(hs.releaseOwedSteer('1')).resolves.toBeUndefined();
        expect(await hs.dropOwedSteers(s, hs.OWED_STEER_KINDS, 'call_ended')).toBeNull();
        expect(await hs.dropOwedSteerById('1', 'expired')).toBeNull();
        expect(await hs.dropOwedSteersOfEndedSession(s)).toBeNull();
        expect(await hs.dropStaleOwedSteers(300)).toBeNull();
        expect(await hs.getSessionsWithOwedSteers()).toBeNull();
        expect(await hs.getSteerDebt([s])).toBeNull();
        // The record since a turn says the debts cannot be known, both when the
        // table is first found missing and while that is remembered.
        const since = new Date(Date.now() - 60_000);
        expect(await hs.getSteerDebtSince(s, since)).toMatchObject({ protocolOwed: false, storeMissing: true });
        hs._resetHarnessStateLogThrottleForTests();
        expect(await hs.getSteerDebtSince(s, since)).toMatchObject({ protocolOwed: false, storeMissing: true });
        expect(await hs.beatSidebandWatch([s], 'a')).toBeNull();
        expect(await hs.getGapCandidates(30)).toBeNull();
        expect(
          await hs.claimUnmonitored({ sessionId: s, afterSeconds: 30, basis: 'steer_owed', enforced: false }),
        ).toBeNull();
        expect(await hs.getUnmonitoredNow()).toBeNull();
        // The ladder evidence does not depend on the migration.
        expect(await hs.getLadderRequirementEvidence(s)).toMatchObject({ required: false });
        expect(await hs.getLadderSteps(s)).toEqual([]);
      } finally {
        holder.pool = pool;
        await client.query('ROLLBACK');
        client.release();
        vi.restoreAllMocks();
      }
      // Still there for everyone else (once the back-off is over).
      hs._resetHarnessStateLogThrottleForTests();
      expect(await hs.getOpenOwedSteers(s)).toEqual([]);
    });

    it('is found out ONCE: one log line, and no further query until the back-off ends', async () => {
      const s = await session();
      const client = await pool.connect();
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      let queries = 0;
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        await client.query('BEGIN');
        await client.query('DROP TABLE owed_safety_steers, sideband_watch');
        holder.pool = {
          query: async (text: string, params?: unknown[]) => {
            queries += 1;
            await client.query('SAVEPOINT one');
            try {
              return await client.query(text, params);
            } catch (err) {
              await client.query('ROLLBACK TO SAVEPOINT one');
              throw err;
            }
          },
        };
        hs._resetHarnessStateLogThrottleForTests();
        const sweep = async () => {
          await hs.beatSidebandWatch([s], 'a');
          await hs.dropStaleOwedSteers(300);
          await hs.getSessionsWithOwedSteers();
          await hs.getGapCandidates(30);
          await hs.getUnmonitoredNow();
        };
        await sweep();
        expect(queries).toBe(1);
        expect(errors).toHaveBeenCalledTimes(1);
        expect(String(errors.mock.calls[0][0])).toMatch(/migration 154/);
        // A sweep every 10 seconds for nine minutes: silence, and nothing asked.
        for (let i = 0; i < 54; i++) {
          vi.advanceTimersByTime(10_000);
          await sweep();
        }
        expect(queries).toBe(1);
        expect(errors).toHaveBeenCalledTimes(1);
        // Past the back-off: asked once more, one more line.
        vi.advanceTimersByTime(hs.MISSING_BACKOFF_MS);
        await sweep();
        expect(queries).toBe(2);
        expect(errors).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
        holder.pool = pool;
        await client.query('ROLLBACK');
        client.release();
        vi.restoreAllMocks();
        hs._resetHarnessStateLogThrottleForTests();
      }
    });
  });
});

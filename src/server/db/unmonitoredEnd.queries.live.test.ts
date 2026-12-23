// "At most one page and one correction per incident, across app instances and
// restarts" (review of PR 197, F3 c) is SQL on the sideband_watch row
// (migration 159), so it is proved against a REAL Postgres: the queries from
// two pools, and the whole ending service as two separate copies (two app
// processes) that share only the database. The pager is a mock that counts.
// Skipped unless asked for, like harnessState.queries.live.test.ts:
//
//   HARNESS_STATE_SQL_DATABASE_URL=postgresql://.../rt_scratch_db \
//     npx vitest run src/server/db/unmonitoredEnd.queries.live.test.ts
//
// A THROWAWAY database at the migration head only (name `rt_...` or
// `...scratch...`).
import { readFileSync } from 'node:fs';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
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

const h = vi.hoisted(() => ({
  pool: null as unknown,
  sendCrisisAlert: vi.fn(),
  notice: vi.fn(),
  event: vi.fn(),
}));
vi.mock('../config/db.js', () => ({
  get pool() {
    return h.pool;
  },
}));
vi.mock('../utils/pagerBlankedProcess.js', () => ({ isPagerBlankedHarnessProcess: () => false }));
vi.mock('../services/crisisAlert.service.js', () => ({ sendCrisisAlert: h.sendCrisisAlert }));
vi.mock('../services/harnessStateNotice.js', () => ({ emitHarnessStateNotice: h.notice }));
vi.mock('../services/sessionIntegrity.service.js', () => ({ noteIntegrityEvent: h.event }));

type Ending = typeof import('../services/unmonitoredEnding.service.js');
const uq = await import('./unmonitoredEnd.queries.js');
const hs = await import('./harnessState.queries.js');

const tag = `ue159_${Date.now().toString(36)}`;
const FILE = (n: string) => readFileSync(new URL(`../../database/migrations/${n}`, import.meta.url), 'utf8');
let pool: pg.Pool;
let other: pg.Pool;
let userId: number;
let sandboxId: number;
const sessions: string[] = [];
const q = (text: string, params: unknown[] = []) => pool.query(text, params);

/** The incident a claim was made for. */
const incidentOf = async (s: string) => ({
  incident: (await q(`SELECT end_incident_at::text AS i FROM sideband_watch WHERE session_id = $1`, [s])).rows[0]
    .i as string,
});
/** A live voice session whose last heartbeat was `ago` seconds ago. */
async function lostCall(ago = 45, owner = userId): Promise<string> {
  const s = (
    await q(
      `INSERT INTO therapy_sessions (user_id, status, session_type) VALUES ($1, 'active', 'realtime') RETURNING session_id`,
      [owner],
    )
  ).rows[0].session_id as string;
  sessions.push(s);
  await hs.beatSidebandWatch([s], 'a', { attach: true });
  await q(`UPDATE sideband_watch SET seen_at = now() - make_interval(secs => $2::int) WHERE session_id = $1`, [s, ago]);
  return s;
}
const row = async (s: string) => (await q(`SELECT * FROM sideband_watch WHERE session_id = $1`, [s])).rows[0];
/** Time passes for the incident: everything on it is `seconds` older. */
const age = (s: string, seconds: number) =>
  q(
    `UPDATE sideband_watch
        SET seen_at = seen_at - make_interval(secs => $2::int),
            end_incident_at = end_incident_at - make_interval(secs => $2::int),
            end_paged_at = end_paged_at - make_interval(secs => $2::int),
            end_first_failed_at = end_first_failed_at - make_interval(secs => $2::int),
            end_next_attempt_at = end_next_attempt_at - make_interval(secs => $2::int)
      WHERE session_id = $1`,
    [s, seconds],
  );

/** An app process: its own memory, the shared database. */
async function process_(): Promise<Ending> {
  vi.resetModules();
  return import('../services/unmonitoredEnding.service.js');
}
/** One attempt that pages and then fails, as sidebandManager makes it. */
async function failOnce(p: Ending, s: string, retry = false) {
  const page = await p.pageUnmonitoredOnce(s, 'voice session was ended automatically', { retry });
  return p.settleUnmonitoredEnd({
    sessionId: s,
    outcome: { result: 'failed', page, failure: 'end_failed' },
    what: 'w',
    source: 'gap_watch',
  });
}
const pages = () => {
  const t = h.sendCrisisAlert.mock.calls.map((c) => String(c[0]));
  return [t.filter((x) => /was ended automatically/.test(x)).length, t.filter((x) => /CORRECTION/.test(x)).length];
};

describe.skipIf(!LIVE)('the pages and the backoff of an unmonitored ending in Postgres (migration 159)', () => {
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: URL_ });
    other = new pg.Pool({ connectionString: URL_ });
    h.pool = pool;
    const user = async (name: string, sandbox: boolean) =>
      (
        await q(
          `INSERT INTO users (username, password, role, organization_id, is_sandbox)
           VALUES ($1, 'x', 'participant', 1, $2) RETURNING userid`,
          [name, sandbox],
        )
      ).rows[0].userid as number;
    userId = await user(`${tag}_p`, false);
    sandboxId = await user(`${tag}_s`, true);
  });
  afterAll(async () => {
    if (!pool) return;
    for (const s of sessions) await q(`DELETE FROM therapy_sessions WHERE session_id = $1`, [s]);
    await q(`DELETE FROM users WHERE userid = ANY($1::int[])`, [[userId, sandboxId]]);
    await other.end();
    await pool.end();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    h.pool = pool;
    h.sendCrisisAlert.mockResolvedValue(true);
    uq._resetEndStateMissingForTests();
    for (const k of ['log', 'warn', 'error'] as const) vi.spyOn(console, k).mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  it('the first page is taken by exactly one of many callers on two pools', async () => {
    const s = await lostCall();
    const claims = await Promise.all(
      Array.from({ length: 16 }, async (_, i) => {
        h.pool = i % 2 ? pool : other;
        return uq.claimEndPage(s);
      }),
    );
    expect(claims.filter((c) => c.claim === 'taken')).toHaveLength(1);
    // Not "not delivered": it is being sent.
    expect(claims.filter((c) => c.claim === 'sending')).toHaveLength(15);
    await uq.recordEndPage(s, true, await incidentOf(s));
    // A caller that thinks nothing was delivered does not take that back.
    await uq.recordEndPage(s, false, await incidentOf(s));
    expect(await uq.claimEndPage(s)).toEqual({ claim: 'delivered' });
    await age(s, 3_600);
    expect(await uq.claimEndPage(s)).toEqual({ claim: 'delivered' });
  });

  it('a claim with no answer is taken again after 30 s, by one caller; a refused page by a trigger, not by a retry', async () => {
    const s = await lostCall();
    const first = await uq.claimEndPage(s);
    expect(first).toMatchObject({ claim: 'taken' });
    await age(s, 25);
    expect(await uq.claimEndPage(s)).toMatchObject({ claim: 'sending' });
    await age(s, 6);
    const again = await Promise.all([uq.claimEndPage(s, { resendRefused: false }), uq.claimEndPage(s)]);
    expect(again.map((c) => c.claim).sort()).toEqual(['sending', 'taken']);
    await uq.recordEndPage(s, false, await incidentOf(s));
    expect(await uq.claimEndPage(s, { resendRefused: false })).toEqual({ claim: 'refused' });
    expect(await uq.claimEndPage(s, { resendRefused: true })).toMatchObject({ claim: 'taken' });
  });

  it('a page is recorded on the gap it was sent for, never on the next one', async () => {
    const s = await lostCall();
    const old = await incidentOf(s).catch(() => null);
    expect(old?.incident ?? null).toBeNull();
    await uq.claimEndPage(s);
    const first = await incidentOf(s);
    await hs.beatSidebandWatch([s], 'b', { attach: true });
    await q(`UPDATE sideband_watch SET seen_at = clock_timestamp() WHERE session_id = $1`, [s]);
    // Sent without a claim before the heartbeat: not this gap's page.
    expect(await uq.recordEndPage(s, true, { sentMs: 60_000 })).toBe(false);
    await uq.claimEndPage(s);
    expect(await uq.recordEndPage(s, true, first)).toBe(false);
    expect(await uq.reclaimEndPage(s, first.incident)).toEqual({ claim: 'unavailable' });
    expect(await uq.claimEndPage(s)).toMatchObject({ claim: 'sending' });
  });

  it('PAGES, the claimant died before the send: a trigger that finds it busy sends it once the claim is 30 s old', async () => {
    const s = await lostCall();
    await uq.claimEndPage(s);
    const b = await process_();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      expect(await b.pageUnmonitoredOnce(s, 'voice session was ended automatically')).toBe('in_progress');
      expect(h.sendCrisisAlert).not.toHaveBeenCalled();
      // Only the claim ages: the incident is named by its own start.
      await q(`UPDATE sideband_watch SET end_paged_at = end_paged_at - interval '31 seconds' WHERE session_id = $1`, [
        s,
      ]);
      vi.advanceTimersByTime(5_000);
    } finally {
      vi.useRealTimers();
    }
    await vi.waitFor(async () => expect((await row(s)).end_page_delivered).toBe(true));
    expect(pages()).toEqual([1, 0]);
    await failOnce(await process_(), s);
    expect(pages()).toEqual([1, 0]);
  });

  it('a boot re-attach answered 404 and a failed status read: recorded, and the research flag is NOT set', async () => {
    const s = await lostCall();
    const a = await process_();
    await a.settleUnmonitoredEnd({
      sessionId: s,
      outcome: { result: 'failed', page: 'not_attempted', failure: 'status_unreadable' },
      what: 'attach rejected with HTTP 404',
      source: 'sideband',
    });
    await a.settleUnmonitoredEnd({
      sessionId: s,
      outcome: { result: 'ended', page: 'delivered' },
      what: 'attach rejected with HTTP 404',
      source: 'sideband',
    });
    const events = async () =>
      (await q(`SELECT kind, reason FROM session_integrity_events WHERE session_id = $1 ORDER BY event_id`, [s])).rows;
    await vi.waitFor(async () => expect(await events()).toHaveLength(2));
    expect(await events()).toEqual([
      { kind: 'monitoring_state_unknown', reason: 'unmonitored_end_failed' },
      { kind: 'monitoring_state_unknown', reason: 'unmonitored_ended' },
    ]);
    expect(h.event).not.toHaveBeenCalled();
    expect(
      (await q(`SELECT sideband_gap, any_flag FROM session_integrity_flags WHERE session_id = $1`, [s])).rows[0],
    ).toEqual({ sideband_gap: false, any_flag: false });
    // Unknown is not safe: a hand-off with enforcement on still counts it.
    expect(await hs.hasMonitoringGapOnRecord([s], null, null)).toBe(true);
  });

  it('who ended it: the stored value, whether it is a staff account, and the recorded reason', async () => {
    const s = await lostCall();
    const end = (by: string | null) =>
      q(`UPDATE therapy_sessions SET status = 'ended', ended_by = $2 WHERE session_id = $1`, [s, by]);
    await q(`UPDATE users SET role = 'researcher' WHERE userid = $1`, [sandboxId]);
    try {
      await end(`${tag}_s`);
      expect(await uq.readEndedBy(s)).toEqual({ endedBy: `${tag}_s`, staffAccount: true, serverReason: null });
    } finally {
      await q(`UPDATE users SET role = 'participant' WHERE userid = $1`, [sandboxId]);
    }
    await end(`${tag}_p`);
    expect(await uq.readEndedBy(s)).toMatchObject({ staffAccount: false });
    await end('system');
    await q(
      `INSERT INTO session_endings (session_id, category, reason, source, detail)
       VALUES ($1, 'paused_our_side', 'monitoring_lost', 'server', '{"server_reason": "sideband_lost"}'::jsonb)`,
      [s],
    );
    expect(await uq.readEndedBy(s)).toEqual({ endedBy: 'system', staffAccount: false, serverReason: 'sideband_lost' });
  });

  it('a heartbeat ends the incident: the next gap has its own page, attempts and correction', async () => {
    const s = await lostCall();
    await uq.claimEndPage(s);
    await uq.recordEndPage(s, true, await incidentOf(s));
    await uq.recordEndFailure(s, 10_000, 300_000);
    await hs.beatSidebandWatch([s], 'b', { attach: true });
    expect(await uq.claimEndAttempt(s, 30_000)).toEqual({ claim: 'back' });
    expect(await uq.readRecoveredEnding(s, 45_000)).toEqual({ attempts: 1, paged: true, delivered: true });
    expect(await uq.claimEndCorrection(s)).toBe(false);
    expect(await uq.readEndState(s)).toEqual({ attempts: 0, paged: false, delivered: false, sending: false });
    expect(await uq.claimEndPage(s)).toMatchObject({ claim: 'taken' });
    expect(await uq.recordEndFailure(s, 10_000, 300_000)).toMatchObject({ attempts: 1 });
  });

  it('the backoff doubles, is capped, and holds for every instance; one instance gets the retry', async () => {
    const s = await lostCall();
    const waits: number[] = [];
    for (let i = 0; i < 7; i++) waits.push((await uq.recordEndFailure(s, 10_000, 300_000))!.retryInMs);
    expect(waits.map((w) => Math.round(w / 1000))).toEqual([10, 20, 40, 80, 160, 300, 300]);
    h.pool = other;
    expect(await uq.claimEndAttempt(s, 30_000)).toMatchObject({ claim: 'wait' });
    await age(s, 301);
    const got = await Promise.all([uq.claimEndAttempt(s, 30_000), uq.claimEndAttempt(s, 30_000)]);
    expect(got.map((g) => g.claim).sort()).toEqual(['go', 'wait']);
  });

  it('a declared gap in its backoff is not in the queue of any instance, and is again when it is over', async () => {
    const s = await lostCall();
    await hs.claimUnmonitored({ sessionId: s, afterSeconds: 30, basis: 'risk_on_record', enforced: false });
    await uq.recordEndFailure(s, 10_000, 300_000);
    expect(await hs.requeueEnforcement(s)).toBe('queued');
    const queued = async () => ((await hs.getEnforcementPending()) ?? []).some((p) => p.session_id === s);
    expect(await queued()).toBe(false);
    expect(await hs.claimEnforcement(s)).toBe(false);
    await age(s, 11);
    expect(await queued()).toBe(true);
    expect(await hs.claimEnforcement(s)).toBe(true);
  });

  it('the correction: once, only for a delivered page, only while the session is active', async () => {
    const s = await lostCall();
    await uq.claimEndPage(s);
    await uq.recordEndPage(s, false, await incidentOf(s));
    expect(await uq.claimEndCorrection(s)).toBe(false);
    await uq.recordEndPage(s, true, await incidentOf(s));
    await q(`UPDATE therapy_sessions SET status = 'ended' WHERE session_id = $1`, [s]);
    expect(await uq.claimEndCorrection(s)).toBe(false);
    await q(`UPDATE therapy_sessions SET status = 'active' WHERE session_id = $1`, [s]);
    const got = await Promise.all(Array.from({ length: 8 }, () => uq.claimEndCorrection(s)));
    expect(got.filter(Boolean)).toHaveLength(1);
  });

  it('PAGES, two processes and a restart, one incident that keeps failing: 1 page and 1 correction', async () => {
    const s = await lostCall();
    const a = await process_();
    const b = await process_();
    expect(a).not.toBe(b);
    await Promise.all([failOnce(a, s), failOnce(b, s)]);
    expect(pages()).toEqual([1, 0]);
    await age(s, 30);
    await failOnce(a, s);
    expect(pages()).toEqual([1, 0]);
    // The restart: a process with no memory.
    const c = await process_();
    await age(s, 40);
    await failOnce(c, s);
    expect(pages()).toEqual([1, 1]);
    await age(s, 400);
    await Promise.all([failOnce(b, s), failOnce(await process_(), s)]);
    expect(pages()).toEqual([1, 1]);
    expect((await row(s)).end_attempts).toBe(6);
  });

  it('PAGES, no channel accepts it: once per trigger (a second one, a restart), not per retry; accepted, never again', async () => {
    h.sendCrisisAlert.mockResolvedValue(false);
    const s = await lostCall();
    const a = await process_();
    await failOnce(a, s);
    for (let i = 0; i < 3; i++) {
      await age(s, 100);
      await failOnce(a, s, true);
    }
    expect(h.sendCrisisAlert).toHaveBeenCalledTimes(1);
    await failOnce(a, s);
    expect(h.sendCrisisAlert).toHaveBeenCalledTimes(2);
    const b = await process_();
    await failOnce(b, s);
    expect(h.sendCrisisAlert).toHaveBeenCalledTimes(3);
    expect(h.notice.mock.calls.every((c) => /page was NOT delivered/.test(String(c[2])))).toBe(true);
    h.sendCrisisAlert.mockClear();
    h.sendCrisisAlert.mockResolvedValue(true);
    await failOnce(await process_(), s);
    await failOnce(await process_(), s);
    await failOnce(b, s);
    expect(pages()[0]).toBe(1);
  });

  it('PAGES, a sandbox session: the first page as before, no correction, no notice, no event, no row', async () => {
    const s = await lostCall(45, sandboxId);
    const a = await process_();
    await failOnce(a, s);
    await failOnce(a, s);
    expect(pages()).toEqual([1, 0]);
    expect(h.notice).not.toHaveBeenCalled();
    expect(h.event).not.toHaveBeenCalled();
    expect(await row(s)).toBeUndefined();
  });

  it('a session whose beats never landed still has one page (its row is made then)', async () => {
    const s = await lostCall();
    await q(`DELETE FROM sideband_watch WHERE session_id = $1`, [s]);
    expect(await uq.claimEndPage(s)).toMatchObject({ claim: 'taken', seenAgoMs: null });
    expect(await uq.claimEndPage(s)).toMatchObject({ claim: 'sending' });
  });

  it('WITHOUT migration 159: every answer is "not available", the rest of the watch works, one page per process', async () => {
    const s = await lostCall();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(FILE('159_unmonitored_end_state_rollback.sql').replace(/^(BEGIN|COMMIT);$/gm, ''));
      h.pool = {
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
      expect(await uq.claimEndPage(s)).toEqual({ claim: 'unavailable' });
      uq._resetEndStateMissingForTests();
      expect(await uq.recordEndPage(s, true, { sentMs: 0 })).toBe(false);
      uq._resetEndStateMissingForTests();
      expect(await uq.recordEndFailure(s, 1, 1)).toBeNull();
      uq._resetEndStateMissingForTests();
      expect(await uq.claimEndAttempt(s, 1)).toEqual({ claim: 'unavailable' });
      uq._resetEndStateMissingForTests();
      expect(await uq.claimEndCorrection(s)).toBe(false);
      uq._resetEndStateMissingForTests();
      expect(await uq.readEndState(s)).toBeNull();
      expect(await hs.requeueEnforcement(s)).toBe('gap_over');
      const a = await process_();
      for (let i = 0; i < 3; i++) await failOnce(a, s);
      expect(pages()).toEqual([1, 0]);
      // The queue and the unknown-state event do not need the columns.
      await hs.claimUnmonitored({
        sessionId: s,
        afterSeconds: 30,
        basis: 'risk_on_record',
        enforced: false,
        enforcePending: true,
      });
      expect(((await hs.getEnforcementPending()) ?? []).some((p) => p.session_id === s)).toBe(true);
      expect(await hs.claimEnforcement(s)).toBe(true);
      expect(await hs.insertStateUnknownEvent(s, {})).toBe(false);
    } finally {
      h.pool = pool;
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('whether a sideband was opened again, from therapy_sessions', async () => {
    const s = await lostCall();
    expect(await uq.sidebandOpenedWithin(s, 60_000)).toBe(false);
    await q(
      `UPDATE therapy_sessions SET sideband_connected = TRUE, sideband_connected_at = CURRENT_TIMESTAMP WHERE session_id = $1`,
      [s],
    );
    expect(await uq.sidebandOpenedWithin(s, 60_000)).toBe(true);
    await q(`UPDATE therapy_sessions SET sideband_connected_at = now() - interval '5 minutes' WHERE session_id = $1`, [
      s,
    ]);
    expect(await uq.sidebandOpenedWithin(s, 60_000)).toBe(false);
  });

  it('whether another instance has beaten for the call: recently, and not this one', async () => {
    const { INSTANCE } = await import('../utils/instanceId.js');
    const s = await lostCall(20);
    expect(await uq.beatenElsewhereWithin(s, 60_000)).toBe(true);
    expect(await uq.beatenElsewhereWithin(s, 10_000)).toBe(false);
    // An incident opened since that beat: the one who beat has lost the call.
    await q(`UPDATE sideband_watch SET end_incident_at = now() WHERE session_id = $1`, [s]);
    expect(await uq.beatenElsewhereWithin(s, 60_000)).toBe(false);
    await q(`UPDATE sideband_watch SET end_incident_at = NULL WHERE session_id = $1`, [s]);
    await q(`UPDATE sideband_watch SET seen_at = now() - interval '40 seconds' WHERE session_id = $1`, [s]);
    expect(await uq.beatenElsewhereWithin(s, 60 * 60_000)).toBe(false);
    await hs.beatSidebandWatch([s], INSTANCE, { attach: true });
    expect(await uq.beatenElsewhereWithin(s, 60_000)).toBe(false);
  });

  it('the migration can be applied twice, rolled back and applied again, keeping every other kind', async () => {
    const client = await pool.connect();
    const strip = (sql: string) => sql.replace(/^(BEGIN|COMMIT);$/gm, '');
    const kinds = async () =>
      (
        await client.query(
          `SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'session_integrity_events_kind_check'`,
        )
      ).rows[0].d as string;
    const columns = async () =>
      (
        await client.query(
          `SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'sideband_watch' AND column_name LIKE 'end\\_%'`,
        )
      ).rows[0].n as number;
    try {
      await client.query('BEGIN');
      const before = await kinds();
      expect(FILE('159_unmonitored_end_state.sql')).toMatch(
        /^BEGIN;[\s\S]*^SET LOCAL lock_timeout = '3s';[\s\S]*^ALTER TABLE/m,
      );
      await client.query(strip(FILE('159_unmonitored_end_state.sql')));
      expect(await kinds()).toBe(before);
      expect(await columns()).toBe(7);
      await client.query(strip(FILE('159_unmonitored_end_state_rollback.sql')));
      expect(await columns()).toBe(0);
      expect(await kinds()).not.toContain('monitoring_state_unknown');
      expect(await kinds()).toContain('sideband_gap');
      await client.query(strip(FILE('159_unmonitored_end_state.sql')));
      expect(await columns()).toBe(7);
      expect((await kinds()).split("'").sort()).toEqual(before.split("'").sort());
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});

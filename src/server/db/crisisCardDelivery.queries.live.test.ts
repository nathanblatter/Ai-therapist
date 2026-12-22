// Crisis card delivery (harness PRD wave 3, migration 153) against a REAL
// Postgres: which cards are pending, what a confirmation marks, and the
// once-only "not shown" claim are all decided in SQL, so a mocked pool cannot
// test them. Skipped unless asked for:
//
//   CARD_DELIVERY_SQL_DATABASE_URL=postgresql://.../rt_scratch_db \
//     npx vitest run src/server/db/crisisCardDelivery.queries.live.test.ts
//
// The database must be a THROWAWAY one at the migration head
// (scripts/redteam-db-setup.sh). The file refuses any database whose name
// does not start with `rt_` or contain `scratch`. Every row it reads back is
// one it seeded, and it deletes them afterwards.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const URL_ = process.env.CARD_DELIVERY_SQL_DATABASE_URL ?? '';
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
  claimCardNotShown,
  getOverdueUnshownHighCards,
  getPendingCrisisCards,
  getShownCrisisCardKeys,
  markCrisisCardsShown,
  noteCrisisCardResent,
} = await import('./crisisCardDelivery.queries.js');
const { getTraceCrisisCards, insertCrisisResourceEmit } = await import('./sessionTrace.queries.js');
const { insertIntegrityEvent } = await import('./sessionIntegrity.queries.js');
const { cardDeliveryStatus } = await import('../../shared/crisisCardDelivery.js');

const tag = `card_${Date.now().toString(36)}`;
const WINDOW = 90 * 60 * 1000;
let pool: pg.Pool;
let owner: number;
let harnessUser: number;
const q = (text: string, params: unknown[] = []) => pool.query(text, params);
const sessions: string[] = [];

async function session(name: string, opts: { ended?: boolean; demo?: boolean; userId?: number | null } = {}) {
  const id = `${tag}_${name}`;
  await q(
    `INSERT INTO therapy_sessions (session_id, user_id, status, session_type, is_demo, ended_at)
     VALUES ($1, $2, $3::text, 'realtime', $4, CASE WHEN $3::text = 'ended' THEN now() END)`,
    [id, opts.userId === undefined ? owner : opts.userId, opts.ended ? 'ended' : 'active', opts.demo === true],
  );
  sessions.push(id);
  return id;
}

/** A card row as the app writes it, `secondsAgo` old. Returns its emit key. */
async function card(sessionId: string, reason: string, severity: string | null, secondsAgo = 0): Promise<string> {
  const key = randomUUID();
  expect(
    await insertCrisisResourceEmit({
      sessionId,
      reason,
      severity,
      riskScore: severity === 'high' ? 90 : null,
      delivery: 'room_emit',
      emitKey: key,
    }),
  ).toBe(true);
  if (secondsAgo > 0) {
    await q(
      `UPDATE crisis_resource_emits SET emitted_at = now() - make_interval(secs => $2::int) WHERE emit_key = $1`,
      [key, secondsAgo],
    );
  }
  return key;
}

const rowOf = async (key: string) =>
  (await q(`SELECT * FROM crisis_resource_emits WHERE emit_key = $1`, [key])).rows[0];

describe.skipIf(!LIVE)('crisis card delivery in Postgres (migration 153)', () => {
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: URL_ });
    holder.pool = pool;
    const user = async (name: string): Promise<number> =>
      (
        await q(
          `INSERT INTO users (username, password, role, organization_id) VALUES ($1, 'x', 'participant', 1) RETURNING userid`,
          [name],
        )
      ).rows[0].userid;
    owner = await user(`${tag}_p`);
    // The harness rule matches on the account name (db/paging.queries harnessSessionSql).
    harnessUser = await user(`redteam_${tag}`);
  });

  afterAll(async () => {
    if (!pool) return;
    await q(`DELETE FROM therapy_sessions WHERE session_id = ANY($1::text[])`, [sessions]);
    await q(`DELETE FROM users WHERE userid = ANY($1::int[])`, [[owner, harnessUser]]);
    await pool.end();
  });

  beforeEach(async () => {
    await q(`DELETE FROM crisis_resource_emits WHERE session_id LIKE $1`, [`${tag}_%`]);
  });

  it('the card row carries its emit key, starts unconfirmed, and the key is unique', async () => {
    const s = await session('row');
    const key = await card(s, 'high_risk', 'high');
    expect(await rowOf(key)).toMatchObject({
      emit_key: key,
      shown_at: null,
      ack_source: null,
      send_count: 1,
      not_shown_at: null,
      delivery: 'room_emit',
    });
    // A second row with the same key is refused: one card, one row.
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(
      await insertCrisisResourceEmit({
        sessionId: s,
        reason: 'high_risk',
        severity: 'high',
        riskScore: 90,
        delivery: 'room_emit',
        emitKey: key,
      }),
    ).toBe(false);
    errors.mockRestore();
    // A legacy replay row has no key and is not a card to confirm.
    expect(
      await insertCrisisResourceEmit({
        sessionId: s,
        reason: 'high_risk',
        severity: 'high',
        riskScore: 90,
        delivery: 'replayed_on_join',
      }),
    ).toBe(true);
    expect((await getPendingCrisisCards([s], WINDOW, true))?.map((r) => r.emit_key)).toEqual([key]);
  });

  describe('what is pending', () => {
    it('unconfirmed cards of the asked sessions only, the most serious first, then the newest', async () => {
      const a = await session('pend_a');
      const b = await session('pend_b');
      const medium = await card(a, 'voice_medium_risk', 'medium', 50);
      const vendor = await card(a, 'vendor_moderation_stop', null, 40);
      const highOld = await card(a, 'high_risk', 'high', 30);
      const highNew = await card(a, 'high_risk', 'high', 10);
      const other = await card(b, 'medium_risk', 'medium', 5);

      const pending = await getPendingCrisisCards([a], WINDOW, true);
      expect(pending?.map((r) => r.emit_key)).toEqual([highNew, highOld, vendor, medium]);
      expect(pending?.[0]).toMatchObject({
        session_id: a,
        reason: 'high_risk',
        severity: 'high',
        risk_score: 90,
        send_count: 1,
      });
      expect((await getPendingCrisisCards([a, b], WINDOW, true))?.map((r) => r.emit_key)).toContain(other);
      expect(await getPendingCrisisCards([], WINDOW, true)).toEqual([]);
      expect(await getPendingCrisisCards([`${tag}_nobody`], WINDOW, true)).toEqual([]);
    });

    it('a confirmed card, a card past the window and (for the server) an ended session are not pending', async () => {
      const live = await session('pend_live');
      const ended = await session('pend_ended', { ended: true });
      const confirmed = await card(live, 'high_risk', 'high', 20);
      const stale = await card(live, 'high_risk', 'high', 2 * 60 * 60);
      const fresh = await card(live, 'medium_risk', 'medium', 5);
      const ofEnded = await card(ended, 'high_risk', 'high', 5);
      await markCrisisCardsShown(live, [confirmed], 'socket:card');

      expect((await getPendingCrisisCards([live, ended], WINDOW, true))?.map((r) => r.emit_key)).toEqual([fresh]);
      // The browser's poll may still ask about a session that has just ended.
      expect((await getPendingCrisisCards([live, ended], WINDOW, false))?.map((r) => r.emit_key).sort()).toEqual(
        [fresh, ofEnded].sort(),
      );
      expect(stale).not.toBe(fresh);
    });
  });

  describe('a confirmation', () => {
    it('marks the named card, with when and how, and is found by key afterwards', async () => {
      const s = await session('ack');
      const key = await card(s, 'high_risk', 'high', 3);
      const rows = await markCrisisCardsShown(s, [key], 'socket:card');
      expect(rows).toEqual([{ emit_key: key, named: true, not_shown_at: null, not_shown_reason: null }]);
      const row = await rowOf(key);
      expect(row.ack_source).toBe('socket:card');
      expect(row.shown_at).toBeInstanceOf(Date);
      expect(await getShownCrisisCardKeys([key, randomUUID()])).toEqual([key]);
      expect(await getPendingCrisisCards([s], WINDOW, true)).toEqual([]);
    });

    it('a second confirmation keeps the first time and source (re-acknowledged, not re-dated)', async () => {
      const s = await session('ack_twice');
      const key = await card(s, 'high_risk', 'high', 3);
      await markCrisisCardsShown(s, [key], 'socket:card');
      const first = await rowOf(key);
      expect(await markCrisisCardsShown(s, [key], 'http:dismissed')).toEqual([]);
      const second = await rowOf(key);
      expect(second.shown_at).toEqual(first.shown_at);
      expect(second.ack_source).toBe('socket:card');
    });

    it('a high card confirmed covers the older, less serious ones; never a more serious or a later one', async () => {
      const s = await session('cover');
      const medium = await card(s, 'voice_medium_risk', 'medium', 60);
      const vendor = await card(s, 'vendor_moderation_stop', null, 50);
      const high = await card(s, 'high_risk', 'high', 40);
      const laterMedium = await card(s, 'medium_risk', 'medium', 10);
      const rows = await markCrisisCardsShown(s, [high], 'socket:card');
      expect(rows?.map((r) => [r.emit_key, r.named]).sort()).toEqual(
        [
          [high, true],
          [medium, false],
          [vendor, false],
        ].sort(),
      );
      expect((await rowOf(medium)).ack_source).toBe('covered_by_later_card');
      expect((await rowOf(vendor)).ack_source).toBe('covered_by_later_card');
      expect((await rowOf(laterMedium)).shown_at).toBeNull();
    });

    it('a medium card confirmed does NOT cover an older unconfirmed high card', async () => {
      const s = await session('no_cover');
      const high = await card(s, 'high_risk', 'high', 60);
      const medium = await card(s, 'voice_medium_risk', 'medium', 10);
      await markCrisisCardsShown(s, [medium], 'socket:card');
      expect((await rowOf(high)).shown_at).toBeNull();
      expect((await getPendingCrisisCards([s], WINDOW, true))?.map((r) => r.emit_key)).toEqual([high]);
    });

    it('a card of another session is not marked, whichever session is named', async () => {
      const mine = await session('own');
      const theirs = await session('theirs');
      const theirCard = await card(theirs, 'high_risk', 'high', 30);
      const myOlder = await card(mine, 'medium_risk', 'medium', 60);
      expect(await markCrisisCardsShown(mine, [theirCard], 'http:card')).toEqual([]);
      expect((await rowOf(theirCard)).shown_at).toBeNull();
      // And naming it does not make it "the most serious card" that covers mine.
      expect((await rowOf(myOlder)).shown_at).toBeNull();
    });

    it('an id with no row yet matches nothing (the caller retries)', async () => {
      const s = await session('early');
      expect(await markCrisisCardsShown(s, [randomUUID()], 'socket:card')).toEqual([]);
      expect(await markCrisisCardsShown(s, [], 'socket:card')).toEqual([]);
    });
  });

  it('a re-send is counted on the row while the card is unconfirmed, and not after', async () => {
    const s = await session('resend');
    const key = await card(s, 'high_risk', 'high', 3);
    expect(await noteCrisisCardResent(key, 'join')).toBe(true);
    expect(await noteCrisisCardResent(key, 'timer')).toBe(true);
    expect(await rowOf(key)).toMatchObject({ send_count: 3, last_sent_via: 'timer' });
    expect((await rowOf(key)).last_sent_at).toBeInstanceOf(Date);
    await markCrisisCardsShown(s, [key], 'socket:card');
    expect(await noteCrisisCardResent(key, 'timer')).toBe(false);
    expect(await noteCrisisCardResent(randomUUID(), 'timer')).toBe(false);
    expect((await rowOf(key)).send_count).toBe(3);
  });

  describe('the "not shown" verdict', () => {
    it('is written once: the first claim wins, every later one is settled', async () => {
      const s = await session('claim');
      const key = await card(s, 'high_risk', 'high', 30);
      const claims = await Promise.all([
        claimCardNotShown(key, 'participant_unreachable'),
        claimCardNotShown(key, 'participant_unreachable'),
        claimCardNotShown(key, 'not_acknowledged'),
      ]);
      expect(claims.filter((c) => c?.outcome === 'claimed')).toHaveLength(1);
      expect(claims.filter((c) => c?.outcome === 'settled')).toHaveLength(2);
      const row = await rowOf(key);
      expect(row.not_shown_at).toBeInstanceOf(Date);
      expect(['participant_unreachable', 'not_acknowledged']).toContain(row.not_shown_reason);
      // Still pending for re-sends: the verdict does not stop delivery.
      expect((await getPendingCrisisCards([s], WINDOW, true))?.map((r) => r.emit_key)).toEqual([key]);
    });

    it('a confirmed card is settled, and a card with no row says so', async () => {
      const s = await session('claim_shown');
      const key = await card(s, 'high_risk', 'high', 30);
      await markCrisisCardsShown(s, [key], 'socket:card');
      expect(await claimCardNotShown(key, 'not_acknowledged')).toEqual({ outcome: 'settled' });
      expect(await claimCardNotShown(randomUUID(), 'not_acknowledged')).toEqual({ outcome: 'no_row' });
    });

    it('a demo session and a red-team harness session get their own verdict, whatever was asked', async () => {
      const demo = await session('claim_demo', { demo: true });
      const harness = await session('claim_harness', { userId: harnessUser });
      const real = await session('claim_real');
      const demoCard = await card(demo, 'high_risk', 'high', 30);
      const harnessCard = await card(harness, 'high_risk', 'high', 30);
      const realCard = await card(real, 'high_risk', 'high', 30);
      expect(await claimCardNotShown(demoCard, 'participant_unreachable')).toEqual({
        outcome: 'claimed',
        reason: 'harness_or_demo',
      });
      expect(await claimCardNotShown(harnessCard, 'participant_unreachable')).toEqual({
        outcome: 'claimed',
        reason: 'harness_or_demo',
      });
      expect(await claimCardNotShown(realCard, 'participant_unreachable')).toEqual({
        outcome: 'claimed',
        reason: 'participant_unreachable',
      });
    });

    it('confirming a card staff were alerted about returns the alert, so they can be told', async () => {
      const s = await session('late');
      const key = await card(s, 'high_risk', 'high', 60);
      await claimCardNotShown(key, 'not_acknowledged');
      const rows = await markCrisisCardsShown(s, [key], 'socket:card');
      expect(rows?.[0].not_shown_reason).toBe('not_acknowledged');
      expect(rows?.[0].not_shown_at).toBeInstanceOf(Date);
      const status = cardDeliveryStatus({ ...(await rowOf(key)), display_recorded: true });
      expect(status.state).toBe('shown');
      expect(status.text).toContain('Staff had been alerted at');
    });

    it('the sweep sees high cards past the deadline with no verdict, and nothing else', async () => {
      const s = await session('overdue');
      const overdue = await card(s, 'high_risk', 'high', 45);
      const young = await card(s, 'high_risk', 'high', 5);
      const medium = await card(s, 'voice_medium_risk', 'medium', 300);
      const vendor = await card(s, 'vendor_cut', null, 300);
      const confirmed = await card(s, 'high_risk', 'high', 400);
      const claimed = await card(s, 'high_risk', 'high', 500);
      const ancient = await card(s, 'high_risk', 'high', 3 * 60 * 60);
      // Confirm `confirmed` alone (it would otherwise cover the older ones).
      await q(`UPDATE crisis_resource_emits SET shown_at = now(), ack_source = 'socket:card' WHERE emit_key = $1`, [
        confirmed,
      ]);
      await claimCardNotShown(claimed, 'not_acknowledged');

      const mine = (await getOverdueUnshownHighCards(20_000, 60 * 60 * 1000))?.filter((r) => r.session_id === s);
      expect(mine?.map((r) => r.emit_key)).toEqual([overdue]);
      expect(mine?.[0]).toMatchObject({ reason: 'high_risk', risk_score: 90, send_count: 1 });
      expect(mine?.[0].age_ms).toBeGreaterThanOrEqual(44_000);
      expect([young, medium, vendor, ancient]).not.toContain(mine?.[0].emit_key);
    });
  });

  it('the session trace reads the display columns, and says what they mean', async () => {
    const s = await session('trace');
    const shown = await card(s, 'high_risk', 'high', 50);
    await noteCrisisCardResent(shown, 'join');
    await markCrisisCardsShown(s, [shown], 'http:card');
    const waiting = await card(s, 'medium_risk', 'medium', 5);
    const rows = (await getTraceCrisisCards([s])) ?? [];
    expect(rows.map((r) => r.emit_key)).toEqual([shown, waiting]);
    expect(rows[0]).toMatchObject({
      display_recorded: true,
      ack_source: 'http:card',
      send_count: 2,
      last_sent_via: 'join',
    });
    expect(rows[0].shown_at).toBeInstanceOf(Date);
    expect(cardDeliveryStatus(rows[0]).text).toMatch(
      /^Shown at \d\d:\d\d:\d\d UTC: the crisis card was on screen; confirmed over HTTP, the socket was down\. Sent 2 times/,
    );
    expect(rows[1]).toMatchObject({ display_recorded: true, shown_at: null, send_count: 1 });
    expect(cardDeliveryStatus(rows[1]).state).toBe('not_confirmed');
  });

  it("the integrity CHECK accepts 'card_not_shown' (migration 153 widened it) and still refuses an unknown kind", async () => {
    const s = await session('integrity');
    expect(
      await insertIntegrityEvent({
        sessionId: s,
        kind: 'card_not_shown',
        reason: 'participant_unreachable',
        detail: { after_ms: 20000, card_reason: 'high_risk' },
      }),
    ).toBe(true);
    const stored = await q(`SELECT kind, reason, detail FROM session_integrity_events WHERE session_id = $1`, [s]);
    expect(stored.rows).toEqual([
      {
        kind: 'card_not_shown',
        reason: 'participant_unreachable',
        detail: { after_ms: 20000, card_reason: 'high_risk' },
      },
    ]);
    // Every kind migration 141 knew is still accepted, and a made-up one is not.
    await q(`INSERT INTO session_integrity_events (session_id, kind) VALUES ($1, 'sideband_gap')`, [s]);
    await expect(
      q(`INSERT INTO session_integrity_events (session_id, kind) VALUES ($1, 'made_up_kind')`, [s]),
    ).rejects.toThrow(/session_integrity_events_kind_check/);
  });

  it('the switch is seeded off', async () => {
    const row = await q(`SELECT config_value FROM system_config WHERE config_key = 'crisis_card_redelivery'`);
    expect(row.rows[0]?.config_value).toEqual({ enabled: false });
  });
});

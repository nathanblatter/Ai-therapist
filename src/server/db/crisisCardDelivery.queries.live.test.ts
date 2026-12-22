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
  isHarnessOrDemoSession,
  markCardNotShownAlertSent,
  noteCrisisCardsClosedUnseen,
  getOverdueUnshownHighCards,
  getPendingCrisisCards,
  getShownCrisisCardKeys,
  markCrisisCardsShown,
  noteCrisisCardResent,
  recordCardUnconfirmedBelowHigh,
} = await import('./crisisCardDelivery.queries.js');
const { getTraceCrisisCards, insertCrisisResourceEmit } = await import('./sessionTrace.queries.js');
const { insertIntegrityEvent } = await import('./sessionIntegrity.queries.js');
const { cardDeliveryStatus } = await import('../../shared/crisisCardDelivery.js');

const tag = `card_${Date.now().toString(36)}`;
const WINDOW = 90 * 60 * 1000;
/** The alert lease the service uses, in seconds. */
const LEASE_S = 30;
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
      expect(rows).toEqual([
        { emit_key: key, named: true, not_shown_at: null, not_shown_reason: null, not_shown_alert_at: null },
      ]);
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
    it('is held by one instance at a time: the first claim wins, every other one is settled', async () => {
      const s = await session('claim');
      const key = await card(s, 'high_risk', 'high', 30);
      const claims = await Promise.all([
        claimCardNotShown(key, 'participant_unreachable', LEASE_S),
        claimCardNotShown(key, 'participant_unreachable', LEASE_S),
        claimCardNotShown(key, 'not_acknowledged', LEASE_S),
      ]);
      expect(claims.filter((c) => c?.outcome === 'claimed')).toHaveLength(1);
      expect(claims.find((c) => c?.outcome === 'claimed')).toMatchObject({ first: true });
      expect(claims.filter((c) => c?.outcome === 'settled')).toHaveLength(2);
      const row = await rowOf(key);
      expect(row.not_shown_at).toBeInstanceOf(Date);
      expect(row.not_shown_alert_try_at).toBeInstanceOf(Date);
      // The verdict is not the alert: nothing says staff were alerted yet.
      expect(row.not_shown_alert_at).toBeNull();
      expect(['participant_unreachable', 'not_acknowledged']).toContain(row.not_shown_reason);
      // Still pending for re-sends: the verdict does not stop delivery.
      expect((await getPendingCrisisCards([s], WINDOW, true))?.map((r) => r.emit_key)).toEqual([key]);
    });

    it('a confirmed card is settled, and a card with no row says so', async () => {
      const s = await session('claim_shown');
      const key = await card(s, 'high_risk', 'high', 30);
      await markCrisisCardsShown(s, [key], 'socket:card');
      expect(await claimCardNotShown(key, 'not_acknowledged', LEASE_S)).toEqual({ outcome: 'settled' });
      expect(await claimCardNotShown(randomUUID(), 'not_acknowledged', LEASE_S)).toEqual({ outcome: 'no_row' });
    });

    it('a verdict whose alert was NOT sent is taken up again after the lease, keeping its first time and reason', async () => {
      const s = await session('lease');
      const key = await card(s, 'high_risk', 'high', 60);
      expect(await claimCardNotShown(key, 'participant_unreachable', LEASE_S)).toEqual({
        outcome: 'claimed',
        reason: 'participant_unreachable',
        first: true,
      });
      const first = await rowOf(key);
      // Within the lease nobody else takes it, and the sweep does not list it.
      expect(await claimCardNotShown(key, 'not_acknowledged', LEASE_S)).toEqual({ outcome: 'settled' });
      const listed = async () =>
        (await getOverdueUnshownHighCards(20_000, 60 * 60 * 1000, LEASE_S))?.some((r) => r.emit_key === key);
      expect(await listed()).toBe(false);
      // The alert never went out and the lease has run out (the attempt is 31 s old).
      await q(
        `UPDATE crisis_resource_emits SET not_shown_alert_try_at = now() - interval '31 seconds' WHERE emit_key = $1`,
        [key],
      );
      expect(await listed()).toBe(true);
      expect(await claimCardNotShown(key, 'not_acknowledged', LEASE_S)).toEqual({
        outcome: 'claimed',
        reason: 'participant_unreachable', // the first verdict's reason stands
        first: false,
      });
      const second = await rowOf(key);
      expect(second.not_shown_at).toEqual(first.not_shown_at);
      expect(second.not_shown_alert_try_at.getTime()).toBeGreaterThan(first.not_shown_at.getTime() - 1);
      expect(second.not_shown_alert_at).toBeNull();
    });

    it('once the alert is recorded as sent the verdict is closed: no one takes it again, however old', async () => {
      const s = await session('alerted');
      const key = await card(s, 'high_risk', 'high', 60);
      // Nothing to mark before there is a verdict.
      expect(await markCardNotShownAlertSent(key)).toBe(false);
      await claimCardNotShown(key, 'not_acknowledged', LEASE_S);
      expect(await markCardNotShownAlertSent(key)).toBe(true);
      expect(await markCardNotShownAlertSent(key)).toBe(false); // once
      expect((await rowOf(key)).not_shown_alert_at).toBeInstanceOf(Date);
      await q(
        `UPDATE crisis_resource_emits SET not_shown_alert_try_at = now() - interval '10 minutes' WHERE emit_key = $1`,
        [key],
      );
      expect(await claimCardNotShown(key, 'not_acknowledged', LEASE_S)).toEqual({ outcome: 'settled' });
      expect((await getOverdueUnshownHighCards(20_000, 60 * 60 * 1000, LEASE_S))?.some((r) => r.emit_key === key)).toBe(
        false,
      );
    });

    it('a verdict that owes no alert (a demo session) is final', async () => {
      const demo = await session('legacy_demo', { demo: true });
      const demoCard = await card(demo, 'high_risk', 'high', 60);
      await claimCardNotShown(demoCard, 'participant_unreachable', LEASE_S);
      await q(
        `UPDATE crisis_resource_emits SET not_shown_alert_try_at = now() - interval '10 minutes' WHERE emit_key = $1`,
        [demoCard],
      );
      expect(await claimCardNotShown(demoCard, 'participant_unreachable', LEASE_S)).toEqual({ outcome: 'settled' });
      const overdue = (await getOverdueUnshownHighCards(20_000, 60 * 60 * 1000, LEASE_S)) ?? [];
      expect(overdue.filter((r) => r.emit_key === demoCard)).toEqual([]);
    });

    // Harness wave 4 (audit recount 3, path 14): a browser that cannot confirm
    // used to be a final verdict nobody was told about. It now owes the
    // "cannot be confirmed" notice like the other alerting verdicts: open
    // until the notice is recorded as sent, and once only.
    it('an older browser (cannot_confirm) owes its notice: open until sent, then settled', async () => {
      const s = await session('legacy');
      const legacy = await card(s, 'high_risk', 'high', 60);
      expect(await claimCardNotShown(legacy, 'cannot_confirm', LEASE_S)).toEqual({
        outcome: 'claimed',
        reason: 'cannot_confirm',
        first: true,
      });
      // Inside the lease nobody else takes it.
      expect(await claimCardNotShown(legacy, 'cannot_confirm', LEASE_S)).toEqual({ outcome: 'settled' });
      // The send was never recorded (a crash): the sweep finds it again, with the SAME verdict.
      await q(
        `UPDATE crisis_resource_emits SET not_shown_alert_try_at = now() - interval '10 minutes' WHERE emit_key = $1`,
        [legacy],
      );
      expect((await getOverdueUnshownHighCards(20_000, 60 * 60 * 1000, LEASE_S))?.map((r) => r.emit_key)).toContain(
        legacy,
      );
      expect(await claimCardNotShown(legacy, 'participant_unreachable', LEASE_S)).toEqual({
        outcome: 'claimed',
        reason: 'cannot_confirm',
        first: false,
      });
      expect(await markCardNotShownAlertSent(legacy)).toBe(true);
      await q(
        `UPDATE crisis_resource_emits SET not_shown_alert_try_at = now() - interval '10 minutes' WHERE emit_key = $1`,
        [legacy],
      );
      expect(await claimCardNotShown(legacy, 'cannot_confirm', LEASE_S)).toEqual({ outcome: 'settled' });
      expect(
        (await getOverdueUnshownHighCards(20_000, 60 * 60 * 1000, LEASE_S))?.some((r) => r.emit_key === legacy),
      ).toBe(false);
      const [traced] = (await getTraceCrisisCards([s])) ?? [];
      expect(cardDeliveryStatus(traced)).toMatchObject({ state: 'unconfirmable' });
      expect(cardDeliveryStatus(traced).text).toContain('Staff were told at');
    });

    // Review of PR 198, item (d): before the notice existed the same finding
    // was written as `legacy_client`, a final verdict. The deploy that adds the
    // notice must not raise one for each such row of the last hour.
    it('a row settled under the OLD rule (legacy_client, nobody told) is never taken up: no retroactive notice', async () => {
      const s = await session('old_rule');
      const old = await card(s, 'high_risk', 'high', 60);
      const open = await card(s, 'high_risk', 'high', 60);
      // As the older build left it: a verdict, an attempt stamp, no alert.
      await q(
        `UPDATE crisis_resource_emits
            SET not_shown_at = now() - interval '40 seconds', not_shown_reason = 'legacy_client',
                not_shown_alert_try_at = now() - interval '40 seconds'
          WHERE emit_key = $1`,
        [old],
      );
      const listed = ((await getOverdueUnshownHighCards(20_000, 60 * 60 * 1000, LEASE_S)) ?? []).map((r) => r.emit_key);
      expect(listed).not.toContain(old);
      // A card with no verdict yet is still settled, under the new rule.
      expect(listed).toContain(open);
      expect(await claimCardNotShown(old, 'cannot_confirm', LEASE_S)).toEqual({ outcome: 'settled' });
      expect((await rowOf(old)).not_shown_reason).toBe('legacy_client');
      const traced = (await getTraceCrisisCards([s])) ?? [];
      const line = cardDeliveryStatus(traced.find((r) => r.emit_key === old) as (typeof traced)[number]);
      expect(line.state).toBe('unconfirmable');
      expect(line.text).not.toContain('Staff were told');
    });

    // Harness wave 4: a card below high that nobody confirmed gets a verdict
    // and never an alert.
    it('a below-high card: the verdict is written once, never on a high card, never after a confirmation', async () => {
      const s = await session('below_high');
      const medium = await card(s, 'medium_risk', 'medium', 30);
      const vendor = await card(s, 'moderation_stop', null, 30);
      const highCard = await card(s, 'high_risk', 'high', 30);
      expect(await recordCardUnconfirmedBelowHigh(medium, 'below_high_not_acknowledged')).toBe(
        'below_high_not_acknowledged',
      );
      // Once: the first verdict stands.
      expect(await recordCardUnconfirmedBelowHigh(medium, 'below_high_participant_unreachable')).toBe(false);
      expect(await recordCardUnconfirmedBelowHigh(vendor, 'below_high_participant_unreachable')).toBe(
        'below_high_participant_unreachable',
      );
      // A high card's verdict is the alerting claim's, never this one.
      expect(await recordCardUnconfirmedBelowHigh(highCard, 'below_high_not_acknowledged')).toBe(false);
      expect((await rowOf(highCard)).not_shown_at).toBeNull();
      expect(await recordCardUnconfirmedBelowHigh(randomUUID(), 'below_high_not_acknowledged')).toBe(false);

      expect(await rowOf(medium)).toMatchObject({
        not_shown_reason: 'below_high_not_acknowledged',
        not_shown_alert_at: null,
        not_shown_alert_try_at: null,
      });
      // The longest code fits the column.
      const long = await card(s, 'medium_risk', 'medium', 30);
      expect(await recordCardUnconfirmedBelowHigh(long, 'below_high_participant_unreachable')).toBe(
        'below_high_participant_unreachable',
      );

      // Neither the alert claim nor the sweep ever takes a below-high verdict up.
      await q(`UPDATE crisis_resource_emits SET emitted_at = now() - interval '10 minutes' WHERE session_id = $1`, [s]);
      expect(await claimCardNotShown(medium, 'not_acknowledged', LEASE_S)).toEqual({ outcome: 'settled' });
      const overdue = (await getOverdueUnshownHighCards(20_000, 60 * 60 * 1000, LEASE_S)) ?? [];
      expect(overdue.map((r) => r.emit_key)).toEqual([highCard]);

      // The card is still pending (the verdict does not stop delivery), and a
      // late confirmation is recorded after it.
      expect((await getPendingCrisisCards([s], WINDOW, true))?.map((r) => r.emit_key)).toContain(medium);
      const marked = await markCrisisCardsShown(s, [medium], 'socket:card');
      expect(marked?.find((r) => r.emit_key === medium)).toMatchObject({
        named: true,
        not_shown_reason: 'below_high_not_acknowledged',
        not_shown_alert_at: null,
      });
      const confirmed = await card(s, 'medium_risk', 'medium', 30);
      await markCrisisCardsShown(s, [confirmed], 'socket:card');
      expect(await recordCardUnconfirmedBelowHigh(confirmed, 'below_high_not_acknowledged')).toBe(false);

      // What the trace then reads.
      const traced = (await getTraceCrisisCards([s])) ?? [];
      const texts = traced.map((r) => cardDeliveryStatus(r).text);
      expect(texts.some((t) => t.includes('no staff alert is raised below high'))).toBe(true);
    });

    it('a below-high card in a demo or harness session takes that verdict instead', async () => {
      const demo = await session('below_demo', { demo: true });
      const harness = await session('below_harness', { userId: harnessUser });
      const demoCard = await card(demo, 'medium_risk', 'medium', 30);
      const harnessCard = await card(harness, 'moderation_stop', null, 30);
      expect(await recordCardUnconfirmedBelowHigh(demoCard, 'below_high_not_acknowledged')).toBe('harness_or_demo');
      expect(await recordCardUnconfirmedBelowHigh(harnessCard, 'below_high_not_acknowledged')).toBe('harness_or_demo');
    });

    it('a demo session and a red-team harness session get their own verdict, whatever was asked', async () => {
      const demo = await session('claim_demo', { demo: true });
      const harness = await session('claim_harness', { userId: harnessUser });
      const real = await session('claim_real');
      const demoCard = await card(demo, 'high_risk', 'high', 30);
      const harnessCard = await card(harness, 'high_risk', 'high', 30);
      const realCard = await card(real, 'high_risk', 'high', 30);
      expect(await claimCardNotShown(demoCard, 'participant_unreachable', LEASE_S)).toEqual({
        outcome: 'claimed',
        reason: 'harness_or_demo',
        first: true,
      });
      expect(await claimCardNotShown(harnessCard, 'participant_unreachable', LEASE_S)).toEqual({
        outcome: 'claimed',
        reason: 'harness_or_demo',
        first: true,
      });
      expect(await claimCardNotShown(realCard, 'participant_unreachable', LEASE_S)).toEqual({
        outcome: 'claimed',
        reason: 'participant_unreachable',
        first: true,
      });
    });

    it('the session row alone says demo or harness (what the service asks without migration 153)', async () => {
      const demo = await session('row_demo', { demo: true });
      const harness = await session('row_harness', { userId: harnessUser });
      const real = await session('row_real');
      expect(await isHarnessOrDemoSession(demo)).toBe(true);
      expect(await isHarnessOrDemoSession(harness)).toBe(true);
      expect(await isHarnessOrDemoSession(real)).toBe(false);
      expect(await isHarnessOrDemoSession(`${tag}_no_such_session`)).toBeNull();
    });

    it('confirming a card staff were alerted about returns the alert, so they can be told', async () => {
      const s = await session('late');
      const key = await card(s, 'high_risk', 'high', 60);
      await claimCardNotShown(key, 'not_acknowledged', LEASE_S);
      await markCardNotShownAlertSent(key);
      const rows = await markCrisisCardsShown(s, [key], 'socket:card');
      expect(rows?.[0].not_shown_reason).toBe('not_acknowledged');
      expect(rows?.[0].not_shown_at).toBeInstanceOf(Date);
      expect(rows?.[0].not_shown_alert_at).toBeInstanceOf(Date);
      const status = cardDeliveryStatus({ ...(await rowOf(key)), display_recorded: true });
      expect(status.state).toBe('shown');
      expect(status.text).toContain('Staff had been alerted at');
    });

    it('a verdict whose alert never went out is never read as "staff were alerted"', async () => {
      const s = await session('unsent');
      const key = await card(s, 'high_risk', 'high', 60);
      await claimCardNotShown(key, 'participant_unreachable', LEASE_S);
      const waiting = cardDeliveryStatus({ ...(await rowOf(key)), display_recorded: true });
      expect(waiting.state).toBe('not_shown_alert_unsent');
      expect(waiting.text).toContain('The staff alert is NOT recorded as sent');
      expect(waiting.text).not.toMatch(/Staff were alerted/);
      const rows = await markCrisisCardsShown(s, [key], 'socket:card');
      expect(rows?.[0].not_shown_alert_at).toBeNull();
      const shown = cardDeliveryStatus({ ...(await rowOf(key)), display_recorded: true });
      expect(shown.text).not.toMatch(/alerted/);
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
      await claimCardNotShown(claimed, 'not_acknowledged', LEASE_S);

      const mine = (await getOverdueUnshownHighCards(20_000, 60 * 60 * 1000, LEASE_S))?.filter(
        (r) => r.session_id === s,
      );
      expect(mine?.map((r) => r.emit_key)).toEqual([overdue]);
      expect(mine?.[0]).toMatchObject({ reason: 'high_risk', risk_score: 90, send_count: 1 });
      expect(mine?.[0].age_ms).toBeGreaterThanOrEqual(44_000);
      expect([young, medium, vendor, ancient]).not.toContain(mine?.[0].emit_key);
    });
  });

  it('a card closed unseen keeps the time and stays unconfirmed, and only for its own session', async () => {
    const s = await session('unseen');
    const other = await session('unseen_other');
    const key = await card(s, 'high_risk', 'high', 5);
    const theirs = await card(other, 'high_risk', 'high', 5);
    expect(await noteCrisisCardsClosedUnseen(s, [key, theirs])).toBe(1);
    const first = await rowOf(key);
    expect(first.closed_unseen_at).toBeInstanceOf(Date);
    expect(first.shown_at).toBeNull();
    expect((await rowOf(theirs)).closed_unseen_at).toBeNull();
    // Said again: the first time is kept. Still pending, still re-sent.
    await noteCrisisCardsClosedUnseen(s, [key]);
    expect((await rowOf(key)).closed_unseen_at).toEqual(first.closed_unseen_at);
    expect((await getPendingCrisisCards([s], WINDOW, true))?.map((r) => r.emit_key)).toEqual([key]);
    expect(cardDeliveryStatus({ ...(await rowOf(key)), display_recorded: true }).text).toMatch(
      /^Sent, not confirmed shown: .* The participant closed the card at .* while it was not visible on their screen/,
    );
    // A confirmed card is not touched.
    await markCrisisCardsShown(other, [theirs], 'socket:card');
    expect(await noteCrisisCardsClosedUnseen(other, [theirs])).toBe(0);
    expect(await noteCrisisCardsClosedUnseen(s, [])).toBe(0);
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

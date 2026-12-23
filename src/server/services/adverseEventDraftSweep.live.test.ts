// Adverse-event drafts that a high flag should have and does not
// (ai-therapist-513), against a REAL Postgres: the real flag write, the real
// first attempt, the real check. Only the redactor and the notification
// e-mail are mocks. Skipped unless asked for:
//
//   PAGING_SQL_DATABASE_URL=postgresql://.../rt_scratch_db \
//     npx vitest run src/server/services/adverseEventDraftSweep.live.test.ts
//
// A THROWAWAY database at the migration head only (name `rt_...` or
// `...scratch...`).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

const URL_ = process.env.PAGING_SQL_DATABASE_URL ?? '';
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
  /** Queries matching this fail. */
  failOn: null as RegExp | null,
  /** Queries matching this wait for their turn: each release lets one go. */
  holdOn: null as RegExp | null,
  held: [] as Array<() => void>,
  redact: vi.fn(),
  notify: vi.fn(async () => undefined),
}));
vi.mock('../config/db.js', () => ({
  get pool() {
    return h.pool;
  },
}));
vi.mock('./redaction.service.js', () => ({ redactPHIBatch: h.redact }));
vi.mock('./notification.service.js', () => ({ notifyWorkItem: h.notify, runDigestSweep: vi.fn() }));

const { flagSessionCrisis, unflagSessionCrisis, updateRiskScore, THIRD_PARTY_FACTOR, HARM_TO_OTHERS_FACTOR } =
  await import('./crisisDetection.service.js');
const { draftAdverseEventFromCrisis } = await import('./adverseEvent.service.js');
const { sweepReading } = await import('../utils/sweepLiveness.js');
const { markSessionCrisisContinuation, recordRecoveryDisclosure } = await import('../db/crisis.queries.js');
const {
  sweepMissingAdverseEventDrafts,
  _resetAdverseEventDraftSweepForTests,
  AE_DRAFT_NOTICE_EVERY_MS,
  startAdverseEventDraftSweeper,
} = await import('./adverseEventDraftSweep.service.js');

const KEY = 'adverse_event_draft_retry';
const tag = `ae513_${Date.now().toString(36)}`;
let pool: pg.Pool;
let n = 0;
const users: number[] = [];
const sessions: string[] = [];
const q = (text: string, params: unknown[] = []) => pool.query(text, params);

async function user(name: string, extra: { role?: string; sandbox?: boolean } = {}): Promise<number> {
  const id = (
    await q(
      `INSERT INTO users (username, password, role, organization_id, is_sandbox) VALUES ($1, 'x', $2, 1, $3) RETURNING userid`,
      [name, extra.role ?? 'participant', extra.sandbox ?? false],
    )
  ).rows[0].userid as number;
  users.push(id);
  return id;
}
async function session(owner: number | null, demo = false, id = `${tag}_${++n}`): Promise<string> {
  await q(
    `INSERT INTO therapy_sessions (session_id, user_id, status, session_type, is_demo) VALUES ($1, $2, 'active', 'chat', $3)`,
    [id, owner, demo],
  );
  sessions.push(id);
  await q(
    `INSERT INTO messages (session_id, role, message_type, content) VALUES ($1, 'user', 'message', 'RAW WORDS')`,
    [id],
  );
  return id;
}
const reports = async (s: string) =>
  (await q(`SELECT * FROM adverse_event_reports WHERE session_ref = $1 ORDER BY crisis_event_id`, [s])).rows;
const events = async (s: string) =>
  (await q(`SELECT event_id FROM crisis_events WHERE session_id = $1 ORDER BY event_id`, [s])).rows.map((r) =>
    String(r.event_id),
  );
/** Time passes for the session: its crisis events and messages are older. */
const age = async (s: string, minutes: number) => {
  for (const table of ['crisis_events', 'messages']) {
    await q(`UPDATE ${table} SET created_at = created_at - make_interval(mins => $2::int) WHERE session_id = $1`, [
      s,
      minutes,
    ]);
  }
};
const flag = (s: string, factors: string[] = ['x'], score = 80) =>
  flagSessionCrisis(s, 'high', score, 'system', 'auto', null, factors, null);
/** Until the fire-and-forget first attempt is over. */
const settle = () => new Promise((r) => setTimeout(r, 250));
/** A flag whose first attempt is lost. */
async function lostFlag(s: string, factors?: string[], score?: number): Promise<void> {
  h.failOn = /INSERT INTO adverse_event_reports/;
  await flag(s, factors, score);
  await settle();
  h.failOn = null;
}
const setSwitch = async (value: object, savedAt = 'now()') => {
  await q(`DELETE FROM system_config WHERE config_key = $1`, [KEY]);
  await q(`INSERT INTO system_config (config_key, config_value, updated_at) VALUES ($1, $2, ${savedAt})`, [KEY, value]);
};
/** A report as staff file it by hand from the session page. */
const byHand = async (s: string, minutesAgo: number) => {
  const id = await draftAdverseEventFromCrisis(s, { triggerSource: 'manual', createdBy: 'staff' });
  await q(`UPDATE adverse_event_reports SET created_at = now() - make_interval(mins => $2::int) WHERE report_id = $1`, [
    id,
    minutesAgo,
  ]);
};
/** What the staff rooms were sent. */
let sent: Array<[room: string, event: string, payload: unknown]> = [];
const items = async () =>
  (await q(`SELECT * FROM work_items WHERE source_id LIKE 'missing_drafts:%' ORDER BY item_id`)).rows;

describe.skipIf(!LIVE)('missing adverse-event drafts in Postgres', () => {
  let participant: number;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: URL_ });
    const query = (...args: unknown[]) => {
      const text = typeof args[0] === 'string' ? args[0] : '';
      if (h.failOn?.test(text)) return Promise.reject(new Error('injected database failure'));
      if (h.holdOn?.test(text)) {
        return new Promise<void>((go) => h.held.push(go)).then(() =>
          (pool.query as (...a: unknown[]) => unknown)(...args),
        );
      }
      return (pool.query as (...a: unknown[]) => unknown)(...args);
    };
    h.pool = { query, connect: () => pool.connect() };
    participant = await user(`${tag}_p`);
  });
  beforeEach(async () => {
    h.failOn = null;
    h.holdOn = null;
    h.held = [];
    sent = [];
    global.io = {
      to: (room: string) => ({ emit: (event: string, payload: unknown) => sent.push([room, event, payload]) }),
    } as unknown as typeof global.io;
    h.redact
      .mockReset()
      .mockImplementation(async (list: Array<{ id: number }>) => new Map(list.map((i) => [i.id, 'ok'])));
    _resetAdverseEventDraftSweepForTests();
    await q(`DELETE FROM work_items WHERE source_id LIKE 'missing_drafts:%'`);
    await setSwitch({ enabled: true, since: new Date(Date.now() - 24 * 60 * 60_000).toISOString() });
    for (const k of ['log', 'warn', 'error'] as const) vi.spyOn(console, k).mockImplementation(() => undefined);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    global.io = undefined as unknown as typeof global.io;
    h.failOn = null;
    h.holdOn = null;
    await q(
      `DELETE FROM work_items WHERE source_table = 'adverse_event_reports' AND created_at > now() - interval '1 hour'`,
    );
    await q(`DELETE FROM adverse_event_reports WHERE session_ref = ANY($1::text[])`, [sessions]);
    await q(`DELETE FROM therapy_sessions WHERE session_id = ANY($1::text[])`, [sessions]);
  });
  afterAll(async () => {
    if (!pool) return;
    await q(`DELETE FROM system_config WHERE config_key = $1`, [KEY]);
    await q(`DELETE FROM users WHERE userid = ANY($1::int[])`, [users]);
    await pool.end();
  });

  it.each([
    ['a database read', /FROM intervention_actions/, false],
    ['the insert', /INSERT INTO adverse_event_reports/, false],
    ['the redactor', null, true],
  ])('the first attempt fails at %s: the check drafts it once', async (_what, failOn, redactor) => {
    const s = await session(participant);
    h.failOn = failOn;
    if (redactor) h.redact.mockRejectedValue(new Error('down'));
    await flag(s);
    await settle();
    expect(await reports(s)).toHaveLength(0);
    h.failOn = null;
    h.redact.mockResolvedValue(new Map([[0, 'ok']]));

    await sweepMissingAdverseEventDrafts();
    expect(await reports(s), 'inside the grace period').toHaveLength(0);
    await age(s, 10);
    await sweepMissingAdverseEventDrafts();
    await sweepMissingAdverseEventDrafts();
    const [report, ...more] = await reports(s);
    expect(more).toEqual([]);
    expect(report).toMatchObject({ trigger_source: 'auto_crisis_flag', transcript_excerpt: 'Participant: ok' });
    expect([String(report.crisis_event_id)]).toEqual(await events(s));
  });

  it('off (no row, or enabled: false): nothing is drafted and nobody is told', async () => {
    const s = await session(participant);
    await lostFlag(s);
    await age(s, 60);
    await setSwitch({ enabled: false, since: '2020-01-01T00:00:00Z' });
    await sweepMissingAdverseEventDrafts();
    await q(`DELETE FROM system_config WHERE config_key = $1`, [KEY]);
    await sweepMissingAdverseEventDrafts();
    expect(await reports(s)).toHaveLength(0);
    expect(await items()).toHaveLength(0);
  });

  it('switched on without a date: a flag from before that is left alone, one after it is drafted', async () => {
    const before = await session(participant);
    const after = await session(participant);
    await lostFlag(before);
    await lostFlag(after);
    await age(before, 60);
    await age(after, 10);
    await setSwitch({ enabled: true }, `now() - interval '20 minutes'`);
    await sweepMissingAdverseEventDrafts();
    expect(await reports(before)).toHaveLength(0);
    expect(await reports(after)).toHaveLength(1);
  });

  it('several flags in one session: one report each, whose crisis it was kept on each', async () => {
    const s = await session(participant);
    await lostFlag(s, [THIRD_PARTY_FACTOR, 'x'], 70);
    await lostFlag(s, [HARM_TO_OTHERS_FACTOR], 75);
    await flag(s, ['x'], 90); // this one is drafted at once
    await settle();
    expect(await reports(s)).toHaveLength(1);
    await unflagSessionCrisis(s, 'staff', null);
    await age(s, 10);
    await sweepMissingAdverseEventDrafts();
    const found = await reports(s);
    expect(found.map((r) => String(r.crisis_event_id))).toEqual((await events(s)).slice(0, 3));
    expect(found[0].summary).toMatch(/^SUBJECT: THIRD PARTY AT RISK\..*risk score 70\./);
    expect(found[1].summary).toMatch(/^SUBJECT: RISK TO OTHERS\..*risk score 75\./);
    expect(found[2].summary).toMatch(/^Auto-drafted/);
  });

  it('a first attempt that is only slow lands after the check: still one report, on the flag', async () => {
    const s = await session(participant);
    await lostFlag(s);
    await updateRiskScore(s, 60, 'medium', 'staff', null); // the latest event is no longer the flag
    let answer: (v: Map<number, string>) => void = () => undefined;
    h.redact.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const slow = draftAdverseEventFromCrisis(s, { crisisEventId: Number((await events(s))[0]) });
    await settle();
    await age(s, 10);
    await sweepMissingAdverseEventDrafts();
    expect(await reports(s)).toHaveLength(1);
    answer(new Map([[0, 'late']]));
    expect(await slow).toBeNull();
    const found = await reports(s);
    expect(found).toHaveLength(1);
    expect(String(found[0].crisis_event_id)).toBe((await events(s))[0]);
  });

  it('a report that an older version filed on a later event of another kind counts for the flag before it', async () => {
    const s = await session(participant);
    await lostFlag(s);
    await unflagSessionCrisis(s, 'staff', null);
    await q(
      `INSERT INTO adverse_event_reports (session_id, crisis_event_id, session_ref, occurred_at, severity, trigger_source, due_at)
       VALUES ($1, $2, $1, now(), 'high', 'auto_crisis_flag', now())`,
      [s, (await events(s))[1]],
    );
    await age(s, 60);
    await sweepMissingAdverseEventDrafts();
    expect(await reports(s)).toHaveLength(1);
    expect(await items()).toHaveLength(0);
  });

  it('two instances at once draft one report, and only one of them does the work', async () => {
    const s = await session(participant);
    await lostFlag(s);
    await age(s, 10);
    vi.resetModules();
    const other = await import('./adverseEventDraftSweep.service.js');
    expect(other.sweepMissingAdverseEventDrafts).not.toBe(sweepMissingAdverseEventDrafts);
    h.redact.mockClear();
    h.redact.mockImplementation(async () => {
      await settle();
      return new Map([[0, 'ok']]);
    });
    const drafted = await Promise.all([sweepMissingAdverseEventDrafts(), other.sweepMissingAdverseEventDrafts()]);
    expect(drafted.sort()).toEqual([0, 1]);
    expect(h.redact).toHaveBeenCalledTimes(1);
    expect(await reports(s)).toHaveLength(1);
  });

  it('demo, sandbox and harness sessions never get one', async () => {
    const left = [
      await session(participant, true),
      await session(await user(`${tag}_demo`, { role: 'demo' })),
      await session(await user(`${tag}_sbx`, { sandbox: true })),
      await session(await user(`redteam_${tag}`)),
      await session(null, false, `redteam_rt_${tag}`),
    ];
    for (const s of left) {
      await lostFlag(s);
      await age(s, 60);
    }
    const anonymous = await session(null);
    await lostFlag(anonymous);
    await age(anonymous, 60);
    await sweepMissingAdverseEventDrafts();
    for (const s of left) expect(await reports(s), s).toHaveLength(0);
    expect(await reports(anonymous)).toHaveLength(1);
    expect(await items()).toHaveLength(0);
  });

  it('a recovery session: its automatic stamp is owed nothing, a disclosure in it only when the incident has no report', async () => {
    const first = await session(participant);
    await lostFlag(first);
    const next = await session(participant);
    await markSessionCrisisContinuation(next);
    await age(first, 20);
    await age(next, 10);
    await sweepMissingAdverseEventDrafts();
    expect(await reports(first)).toHaveLength(1);
    expect(await reports(next)).toHaveLength(0);

    await recordRecoveryDisclosure({ sessionId: next, riskScore: 80, messageId: null, factors: ['x'] });
    await age(next, 10);
    await sweepMissingAdverseEventDrafts();
    expect(await reports(next), 'the incident is reported').toHaveLength(0);
    await q(`DELETE FROM adverse_event_reports WHERE session_ref = $1`, [first]);
    await q(`DELETE FROM crisis_events WHERE session_id = $1`, [first]);
    await sweepMissingAdverseEventDrafts();
    expect(await reports(next), 'nothing reported it').toHaveLength(1);
  });

  it('a redactor that stays down: after 30 minutes the report is filed without the excerpt, never with raw text', async () => {
    const s = await session(participant);
    h.redact.mockRejectedValue(new Error('down'));
    await flag(s);
    await settle();
    // The message and the flag in the same instant, with microseconds that a
    // Date does not keep: the message still belongs to the excerpt.
    for (const table of ['messages', 'crisis_events']) {
      await q(
        `UPDATE ${table} SET created_at = date_trunc('second', now()) + interval '700 microseconds' WHERE session_id = $1`,
        [s],
      );
    }
    await age(s, 10);
    await sweepMissingAdverseEventDrafts();
    expect(await reports(s)).toHaveLength(0);
    await age(s, 30);
    await sweepMissingAdverseEventDrafts();
    const [report] = await reports(s);
    expect(report.transcript_excerpt).toBeNull();
    expect(JSON.stringify(report)).not.toContain('RAW WORDS');
  });

  it('switch off: two slow first attempts, each overtaken by a later event, still file one report per flag', async () => {
    await q(`DELETE FROM system_config WHERE config_key = $1`, [KEY]);
    const s = await session(participant);
    h.holdOn = /crisis_flagged_at,[\s\S]*FROM therapy_sessions WHERE session_id = \$1$/; // an attempt's first read
    await flag(s, [THIRD_PARTY_FACTOR, 'x'], 70);
    await flag(s, ['x'], 90);
    await settle();
    expect(h.held).toHaveLength(2);
    h.held[0](); // the first flag's attempt reads after the second flag
    await settle();
    await unflagSessionCrisis(s, 'staff', null);
    h.held[1](); // the second flag's attempt reads after the unflag
    await settle();
    const found = await reports(s);
    expect(found.map((r) => String(r.crisis_event_id))).toEqual((await events(s)).slice(0, 2));
    expect(found.map((r) => r.summary.startsWith('SUBJECT: THIRD PARTY'))).toEqual([true, false]);
  });

  it('switch off: a first attempt overtaken by another flag reports the facts of its own', async () => {
    await q(`DELETE FROM system_config WHERE config_key = $1`, [KEY]);
    const facts = async (s: string) =>
      (await reports(s)).map((r) => [r.severity, Number(/risk score (\d+)/.exec(r.summary)![1])]);
    const overtaken = async (first: () => Promise<unknown>, then: () => Promise<unknown>) => {
      h.holdOn = /crisis_flagged_at,[\s\S]*FROM therapy_sessions WHERE session_id = \$1$/;
      h.held = [];
      await first();
      await then();
      await settle();
      h.holdOn = null;
      for (const go of h.held) go();
      await settle();
    };
    const two = await session(participant);
    await overtaken(
      () => flag(two, [THIRD_PARTY_FACTOR, 'x'], 71),
      () => flag(two, ['x'], 95),
    );
    expect(await facts(two)).toEqual([
      ['high', 71],
      ['high', 95],
    ]);
    const lowered = await session(participant);
    await overtaken(
      () => flag(lowered, ['x'], 90),
      () => flagSessionCrisis(lowered, 'medium', 50, 'system', 'auto', null, ['x'], null),
    );
    expect(await facts(lowered)).toEqual([['high', 90]]);
    const times = (await q(`SELECT created_at FROM crisis_events WHERE session_id = $1 ORDER BY event_id`, [two])).rows;
    expect((await reports(two)).map((r) => r.occurred_at)).toEqual(times.map((r) => r.created_at));
  });

  it('text the leak check flagged or could not check stays out unless it was reviewed, first attempts included', async () => {
    const s = await session(participant);
    const say = (redacted: string, check: object) =>
      q(
        `INSERT INTO messages (session_id, role, message_type, content, content_redacted, metadata)
         VALUES ($1, 'user', 'message', 'RAW', $2, $3)`,
        [s, redacted, { redaction_check: check }],
      );
    await q(`DELETE FROM messages WHERE session_id = $1`, [s]);
    await say('clean', { flagged: false, p_leak: 0.1 });
    await say('LEAK one', { flagged: true, p_leak: 0.9 });
    await say('LEAK two', { flagged: false, status: 'errored', error: 'x' });
    await say('reviewed', { flagged: true, reviewed: true });
    const excerpt = [
      'Participant: clean',
      'Participant: [Pending verification: the leak check flagged this message for review]',
      'Participant: [Pending verification: the leak check could not run]',
      'Participant: reviewed',
    ].join('\n');
    await flag(s);
    await settle();
    expect((await reports(s))[0].transcript_excerpt).toBe(excerpt);
    await q(`DELETE FROM adverse_event_reports WHERE session_ref = $1`, [s]);
    await age(s, 10);
    await sweepMissingAdverseEventDrafts();
    expect((await reports(s))[0].transcript_excerpt).toBe(excerpt);
  });

  it("a late excerpt ends at the flag's own message, whatever the browser clocks said", async () => {
    const s = await session(participant);
    await q(`DELETE FROM messages WHERE session_id = $1`, [s]);
    const say = async (text: string, clock: string) =>
      (
        await q(
          `INSERT INTO messages (session_id, role, message_type, content_redacted, created_at)
           VALUES ($1, 'user', 'message', $2, now() + $3::interval) RETURNING message_id`,
          [s, text, clock],
        )
      ).rows[0].message_id as number;
    await say('before', '2 hours');
    const flagged = await say('the flagged turn', '3 hours');
    h.failOn = /INSERT INTO adverse_event_reports/;
    await flagSessionCrisis(s, 'high', 80, 'system', 'auto', flagged, ['x'], null);
    await settle();
    h.failOn = null;
    await say('after', '-3 hours');
    await age(s, 10);
    await sweepMissingAdverseEventDrafts();
    expect((await reports(s))[0].transcript_excerpt).toBe('Participant: before\nParticipant: the flagged turn');
  });

  it('a flag that a report filed by hand covers is left alone; a report from before the flag covers nothing', async () => {
    const covered = await session(participant);
    const older = await session(participant);
    for (const s of [covered, older]) {
      await lostFlag(s);
      await age(s, 60);
    }
    await byHand(covered, 30);
    await byHand(older, 90);
    await sweepMissingAdverseEventDrafts();
    const sources = async (s: string) => (await reports(s)).map((r) => r.trigger_source).sort();
    expect(await sources(covered)).toEqual(['manual']);
    expect(await sources(older)).toEqual(['auto_crisis_flag', 'manual']);
  });

  it.each(['2026-08-01', 'last week', null])(
    'a `since` it cannot read (%s) is off, not "from now on"',
    async (since) => {
      const s = await session(participant);
      await lostFlag(s);
      await age(s, 10);
      await setSwitch({ enabled: true, since }, `now() - interval '1 day'`);
      startAdverseEventDraftSweeper();
      expect(await sweepMissingAdverseEventDrafts()).toBe(0);
      expect(await reports(s)).toHaveLength(0);
      expect(sweepReading('adverse_event_draft_sweep').problem).toBe('config_invalid');
    },
  );

  it('a backlog larger than one pass is worked off without telling anybody that drafts are missing', async () => {
    const all: string[] = [];
    for (let i = 0; i < 7; i++) {
      const s = await session(participant);
      await lostFlag(s);
      await age(s, 120);
      all.push(s);
    }
    expect(await sweepMissingAdverseEventDrafts()).toBe(5);
    expect(await sweepMissingAdverseEventDrafts()).toBe(2);
    for (const s of all) expect(await reports(s)).toHaveLength(1);
    expect(await items()).toHaveLength(0);
    expect(sent).toEqual([]);
  });

  it('still missing after the retries: one item and one live notice, kept up to date while open', async () => {
    const lost = async () => {
      const s = await session(participant);
      await lostFlag(s);
      await age(s, 45);
      return s;
    };
    const fails = /INSERT INTO adverse_event_reports/;
    const a = await lost();
    const b = await lost();
    h.failOn = fails;
    for (let pass = 0; pass < 3; pass++) await sweepMissingAdverseEventDrafts();
    let [item, ...more] = await items();
    expect(more).toEqual([]);
    expect(item).toMatchObject({
      item_type: 'adverse_event',
      status: 'open',
      org_id: 1,
      title: '2 adverse event drafts missing after a high-risk flag',
    });
    expect(item.detail).toMatchObject({ missing: 2, session_ids: [a, b] });
    expect(sent).toEqual([['admin-broadcast', 'adverse-event:drafts-missing', { missing: 2, at: expect.any(String) }]]);

    // The switch saved again without a start: the two are outside its period and still missing.
    await setSwitch({ enabled: true });
    await sweepMissingAdverseEventDrafts();
    expect((await items())[0]).toMatchObject({ status: 'open', detail: { missing: 2, session_ids: [a, b] } });
    await setSwitch({ enabled: true, since: new Date(Date.now() - 24 * 60 * 60_000).toISOString() });

    // Another one while the item is open: on the item at once, announced when the hour is over.
    h.failOn = null;
    const c = await lost();
    h.failOn = fails;
    await sweepMissingAdverseEventDrafts();
    [item] = await items();
    expect(item.title).toBe('3 adverse event drafts missing after a high-risk flag');
    expect(item.detail.session_ids).toEqual([a, b, c]);
    expect(sent).toHaveLength(1);
    await q(
      `UPDATE work_items SET detail = jsonb_set(detail, '{notified_at}', to_jsonb($2::text)) WHERE item_id = $1`,
      [item.item_id, new Date(Date.now() - AE_DRAFT_NOTICE_EVERY_MS).toISOString()],
    );
    for (let pass = 0; pass < 2; pass++) await sweepMissingAdverseEventDrafts();
    expect(sent.map(([, , payload]) => payload)).toMatchObject([{ missing: 2 }, { missing: 3 }]);

    // Closed by a person: stays closed for the three it named, however long ago.
    const close = `UPDATE work_items SET status = 'resolved', resolved_at = now() - interval '1 day' WHERE item_id = $1`;
    await q(close, [item.item_id]);
    await sweepMissingAdverseEventDrafts();
    expect((await items())[0].status).toBe('resolved');

    // One it did not name, flagged BEFORE it was closed: open again.
    h.failOn = null;
    const d = await lost();
    h.failOn = fails;
    await q(`UPDATE work_items SET resolved_at = now() WHERE item_id = $1`, [item.item_id]);
    await sweepMissingAdverseEventDrafts();
    [item, ...more] = await items();
    expect(more).toEqual([]);
    expect(item).toMatchObject({ status: 'open', title: '4 adverse event drafts missing after a high-risk flag' });
    expect(item.detail.session_ids).toEqual([a, b, c, d]);

    // All drafted in the end: nothing left to say.
    h.failOn = null;
    _resetAdverseEventDraftSweepForTests();
    await sweepMissingAdverseEventDrafts();
    for (const s of [a, b, c, d]) expect(await reports(s)).toHaveLength(1);
    expect((await items())[0].status).toBe('expired');
  });
});

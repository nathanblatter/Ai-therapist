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
const { markSessionCrisisContinuation, recordRecoveryDisclosure } = await import('../db/crisis.queries.js');
const { sweepMissingAdverseEventDrafts, _resetAdverseEventDraftSweepForTests, AE_DRAFT_MISSING_TITLE } = await import(
  './adverseEventDraftSweep.service.js'
);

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
const items = async () =>
  (await q(`SELECT * FROM work_items WHERE source_id LIKE 'missing_drafts:%' ORDER BY item_id`)).rows;

describe.skipIf(!LIVE)('missing adverse-event drafts in Postgres', () => {
  let participant: number;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: URL_ });
    const query = (...args: unknown[]) => {
      const text = typeof args[0] === 'string' ? args[0] : '';
      if (h.failOn?.test(text)) return Promise.reject(new Error('injected database failure'));
      return (pool.query as (...a: unknown[]) => unknown)(...args);
    };
    h.pool = { query, connect: () => pool.connect() };
    participant = await user(`${tag}_p`);
  });
  beforeEach(async () => {
    h.failOn = null;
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
    h.failOn = null;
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
    const slow = draftAdverseEventFromCrisis(s);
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

  it('still missing after the retries: one work item however many sessions and passes, reopened only for a newer one', async () => {
    const a = await session(participant);
    const b = await session(participant);
    for (const s of [a, b]) {
      await lostFlag(s);
      await age(s, 45);
    }
    h.failOn = /INSERT INTO adverse_event_reports/;
    for (let pass = 0; pass < 3; pass++) await sweepMissingAdverseEventDrafts();
    let [item, ...more] = await items();
    expect(more).toEqual([]);
    expect(item).toMatchObject({
      item_type: 'adverse_event',
      status: 'open',
      org_id: 1,
      title: AE_DRAFT_MISSING_TITLE,
    });
    expect(item.detail).toEqual({ missing: 2, session_ids: [a, b] });

    await q(`UPDATE work_items SET status = 'resolved', resolved_at = now() WHERE item_id = $1`, [item.item_id]);
    await sweepMissingAdverseEventDrafts();
    expect((await items())[0].status, 'closed by a person who knew').toBe('resolved');
    await q(`UPDATE work_items SET resolved_at = now() - interval '20 minutes' WHERE item_id = $1`, [item.item_id]);
    await sweepMissingAdverseEventDrafts();
    [item, ...more] = await items();
    expect(more).toEqual([]);
    expect(item.status).toBe('open');
  });
});

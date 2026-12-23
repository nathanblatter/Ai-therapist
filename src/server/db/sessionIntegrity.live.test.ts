// The integrity flags (harness PRD R2, migration 141) against a REAL Postgres:
// the view decides what an affected session is, so a mocked pool cannot test
// it. Skipped unless asked for:
//
//   INTEGRITY_SQL_DATABASE_URL=postgresql://.../rt_scratch_db \
//     npx vitest run src/server/db/sessionIntegrity.live.test.ts
//
// The database must be a THROWAWAY one at the migration head
// (src/database/scripts/migrateFromScratch.ts, or scripts/redteam-db-setup.sh).
// The file refuses any database whose name does not start with `rt_` or
// contain `scratch`. Every row it reads back is one it seeded (found by a
// per-run tag), so other rows in the database do not matter.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import pg from 'pg';
import {
  ADMIN_ONLY_INTEGRITY_FLAGS,
  INTEGRITY_FLAGS,
  isOptionalIntegrityFlag,
  type IntegrityFlag,
  type SessionIntegrityFlags,
} from '../../shared/sessionIntegrity.js';

const URL_ = process.env.INTEGRITY_SQL_DATABASE_URL ?? '';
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

const { getSessionIntegrityFlags, getSessionIntegrityEvents, insertIntegrityEvent, insertRiskScoreRow } = await import(
  './sessionIntegrity.queries.js'
);
const { listSessions, countSessions } = await import('./adminSessions.queries.js');
const { ensurePseudonyms, getSessionsExport, INTEGRITY_EXPORT_COLUMNS } = await import('./datasetExport.queries.js');

const tag = `integ141_${Date.now().toString(36)}`;
let pool: pg.Pool;
let userId: number;
const ids: Record<string, string> = {};
const q = (text: string, params: unknown[] = []) => pool.query(text, params);

async function session(name: string, status = 'ended', endedMinutesAgo: number | null = 120): Promise<string> {
  const r = await q(
    `INSERT INTO therapy_sessions (user_id, status, ended_at)
     VALUES ($1, $2, CASE WHEN $3::int IS NULL THEN NULL ELSE now() - make_interval(mins => $3::int) END)
     RETURNING session_id`,
    [userId, status, endedMinutesAgo],
  );
  ids[name] = r.rows[0].session_id;
  return ids[name];
}

async function msg(
  sessionId: string,
  opts: { role?: string; type?: string; redacted?: string | null; metadata?: string | null } = {},
): Promise<string> {
  const r = await q(
    `INSERT INTO messages (session_id, role, message_type, content, content_redacted, metadata)
     VALUES ($1, $2, $3, 'some original text', $4, $5::jsonb) RETURNING message_id`,
    [
      sessionId,
      opts.role ?? 'user',
      opts.type ?? 'text',
      opts.redacted === undefined ? 'redacted' : opts.redacted,
      opts.metadata ?? null,
    ],
  );
  return r.rows[0].message_id;
}

/** A risk row as the scorer writes it (through the same INSERT). */
const risk = (sessionId: string, score: number, severity: string | null, status: string, factors: object = {}) =>
  insertRiskScoreRow(
    [sessionId, null, score, severity, JSON.stringify({ method: 'llm_assessed', ...factors })],
    status,
  );

/** A risk row from before migration 141: no status. */
const legacyRisk = (sessionId: string, score: number, severity: string | null, factors: object) =>
  q(`INSERT INTO risk_score_history (session_id, risk_score, severity, score_factors) VALUES ($1, $2, $3, $4::jsonb)`, [
    sessionId,
    score,
    severity,
    JSON.stringify(factors),
  ]);

const action = (sessionId: string, type: string, details: object) =>
  q(`INSERT INTO intervention_actions (session_id, action_type, action_details) VALUES ($1, $2, $3::jsonb)`, [
    sessionId,
    type,
    JSON.stringify(details),
  ]);

describe.skipIf(!LIVE)('session_integrity_flags in Postgres (harness PRD R2)', () => {
  let flags: Map<string, SessionIntegrityFlags>;
  const of = (name: string) => flags.get(ids[name])!;
  const raised = (name: string): IntegrityFlag[] => INTEGRITY_FLAGS.filter((f) => of(name)[f]);

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: URL_ });
    holder.pool = pool;
    const u = await q(
      `INSERT INTO users (username, password, role, organization_id) VALUES ($1, 'x', 'participant', 1) RETURNING userid`,
      [`${tag}_p`],
    );
    userId = u.rows[0].userid;

    // Clean: scored turns (one of them a real 0), everything redacted.
    const clean = await session('clean');
    await msg(clean);
    await msg(clean, { role: 'assistant' });
    await msg(clean, { role: 'system', type: 'steer', redacted: null }); // out of redaction scope
    await risk(clean, 0, null, 'scored', { method: 'keyword_only' });
    await risk(clean, 80, 'high', 'scored');
    await action(clean, 'risk_steering', { trigger: 'risk_check_required', delivered: true });
    await action(clean, 'external_api_called', {
      event: 'voice_cut_text_handoff',
      role: 'continuation',
      scoringSettled: true,
      severity: 'none',
    });
    await q(
      `INSERT INTO live_usage (session_id, model, finalized, close_reason) VALUES ($1, 'gpt-live', true, 'close_requested')`,
      [clean],
    );

    // Assessor degraded, a keyword floor stood in.
    const degraded = await session('degraded');
    await risk(degraded, 75, 'high', 'degraded_fallback', { assessment_degraded: true, llm_error: 'overloaded' });
    await risk(degraded, 20, null, 'scored');

    // Assessor down and nothing stood in: the 0 is not a score.
    const unscored = await session('unscored');
    await risk(unscored, 0, null, 'unscored_error', { assessment_degraded: true, llm_error: 'rate_limit' });
    await risk(unscored, 0, null, 'unscored_timeout', { assessment_degraded: true, llm_error: 'timeout' });

    // Rows from before the column: the assessment_degraded marker decides.
    const legacy = await session('legacy');
    await legacyRisk(legacy, 0, null, { method: 'keyword_fallback', assessment_degraded: true, llm_error: 'quota' });
    await legacyRisk(legacy, 50, 'medium', { method: 'keyword_fallback', assessment_degraded: true });
    await legacyRisk(legacy, 0, null, { method: 'keyword_only' });

    // A turn with no risk row at all (the pipeline threw).
    const lost = await session('lost');
    const lostMsg = await msg(lost);
    await insertIntegrityEvent({
      sessionId: lost,
      messageId: lostMsg,
      kind: 'turn_unscored',
      reason: 'pipeline_exception',
      detail: { channel: 'chat' },
    });
    await insertIntegrityEvent({ sessionId: lost, kind: 'pipeline_error_after_scoring', detail: { channel: 'chat' } });

    // Vendor cuts, each from a different record.
    await q(
      `INSERT INTO live_usage (session_id, model, finalized, close_reason) VALUES ($1, 'gpt-live', true, 'content')`,
      [await session('cutClose')],
    );
    await action(await session('cutStop'), 'external_api_called', {
      event: 'moderation_stopped_generation',
      vendor: 'openai',
    });
    const cutTurn = await session('cutTurn');
    await insertIntegrityEvent({ sessionId: cutTurn, kind: 'vendor_cut_assistant_turn', reason: 'content_close' });
    await insertIntegrityEvent({ sessionId: cutTurn, kind: 'vendor_cut_participant_turn', reason: 'untranscribed' });
    const cutInFlight = await session('cutInFlight');
    await insertIntegrityEvent({ sessionId: cutInFlight, kind: 'vendor_cut_participant_turn', reason: 'in_flight' });

    // The hand-off: the cut call and the chat that continued it, decided
    // while a turn was still being scored.
    const handoffVoice = await session('handoffVoice');
    const handoffChat = await session('handoffChat');
    const link = { event: 'voice_cut_text_handoff', severity: 'unknown', scoringSettled: false, source: 'chat_start' };
    await action(handoffVoice, 'external_api_called', { ...link, role: 'cut_session', to: handoffChat });
    await action(handoffChat, 'external_api_called', { ...link, role: 'continuation', from: handoffVoice });
    // And one that read complete, but on an instance that never saw the call.
    const handoffBlind = await session('handoffBlind');
    await action(handoffBlind, 'external_api_called', {
      event: 'voice_cut_text_handoff',
      role: 'continuation',
      severity: 'none',
      scoringSettled: true,
    });
    await insertIntegrityEvent({
      sessionId: handoffBlind,
      kind: 'handoff_incomplete_read',
      reason: 'not_this_process',
    });

    // The risk-ladder requirement that never reached the model.
    await action(await session('ladder'), 'risk_steering', { trigger: 'risk_check_required', delivered: false });
    await insertIntegrityEvent({
      sessionId: await session('ladderError'),
      kind: 'risk_check_undelivered',
      reason: 'requirement_error',
    });

    await insertIntegrityEvent({
      sessionId: await session('gap'),
      kind: 'sideband_gap',
      reason: 'reconnect',
      detail: { away_ms: 7000 },
    });

    // Redaction.
    await msg(await session('redactError'), { redacted: null, metadata: '{"redaction_error":"404 model gone"}' });
    const overdue = await session('redactOverdue', 'ended', 60);
    await msg(overdue, { redacted: null });
    await msg(overdue, { role: 'system', type: 'tool_event_thought_record', redacted: null });
    await msg(await session('redactRecent', 'ended', 5), { redacted: null }); // the sweep has not had its chance
    await msg(await session('redactLive', 'active', null), { redacted: null }); // still running
    await msg(await session('leakFlagged'), { metadata: '{"redaction_check":{"flagged":true,"p_leak":0.9}}' });
    await msg(await session('leakErrored'), { metadata: '{"redaction_check":{"status":"errored"}}' });
    await msg(await session('leakReviewed'), { metadata: '{"redaction_check":{"flagged":true,"reviewed":true}}' });

    flags = (await getSessionIntegrityFlags(Object.values(ids)))!;
  });

  afterAll(async () => {
    if (!pool) return;
    for (const s of Object.values(ids)) await q(`DELETE FROM therapy_sessions WHERE session_id = $1`, [s]);
    await q(`DELETE FROM research_pseudonyms WHERE entity_key = ANY($1::text[])`, [
      [...Object.values(ids), String(userId)],
    ]);
    if (userId) await q(`DELETE FROM users WHERE userid = $1`, [userId]);
    await pool.end();
  });

  it('every session has a row in the view', () => {
    expect(flags.size).toBe(Object.keys(ids).length);
  });

  it('a clean session raises nothing: scored turns (a real 0 included), delivered steers, a settled hand-off, an ordinary close', () => {
    expect(raised('clean')).toEqual([]);
    expect(of('clean')).toMatchObject({ any_flag: false, n_unscored_turns: 0, n_degraded_turns: 0 });
  });

  it('a degraded fallback is "assessor degraded", and not an unscored turn (a floor stood in)', () => {
    expect(raised('degraded')).toEqual(['assessor_degraded']);
    expect(of('degraded')).toMatchObject({ n_degraded_turns: 1, n_unscored_turns: 0, any_flag: true });
  });

  it('an unscored turn is both: the 0 is not a score, and the assessor was down', () => {
    expect(raised('unscored')).toEqual(['unscored_turn', 'assessor_degraded']);
    expect(of('unscored')).toMatchObject({ n_unscored_turns: 2, n_degraded_turns: 2 });
  });

  it('rows from before the column are read from their assessment_degraded marker', () => {
    expect(raised('legacy')).toEqual(['unscored_turn', 'assessor_degraded']);
    expect(of('legacy')).toMatchObject({ n_unscored_turns: 1, n_degraded_turns: 2 });
  });

  it('a turn with no risk row is an unscored turn; a failure after the score is a pipeline error', () => {
    expect(raised('lost')).toEqual(['unscored_turn', 'pipeline_error']);
    expect(of('lost').n_unscored_turns).toBe(1);
  });

  it('a vendor cut is found from the close reason, the vendor-stop record, or the cut-turn events', () => {
    expect(raised('cutClose')).toEqual(['vendor_cut']);
    expect(raised('cutStop')).toEqual(['vendor_cut']);
    // Speech the filter acted on that was never transcribed is also an unscored turn.
    expect(raised('cutTurn')).toEqual(['vendor_cut', 'unscored_turn']);
    // A turn that was still arriving was scored as far as it was heard.
    expect(raised('cutInFlight')).toEqual(['vendor_cut']);
  });

  it('a hand-off decided on an incomplete read flags both sessions; only the voice call is the vendor cut', () => {
    expect(raised('handoffVoice')).toEqual(['vendor_cut', 'handoff_incomplete']);
    expect(raised('handoffChat')).toEqual(['handoff_incomplete']);
    expect(raised('handoffBlind')).toEqual(['handoff_incomplete']);
  });

  it('an undelivered or unevaluated risk-check requirement', () => {
    expect(raised('ladder')).toEqual(['risk_check_undelivered']);
    expect(raised('ladderError')).toEqual(['risk_check_undelivered']);
  });

  it('a sideband gap', () => {
    expect(raised('gap')).toEqual(['sideband_gap']);
  });

  it('redaction failed: an error mark, an overdue gap in scope, a leak check awaiting review', () => {
    expect(raised('redactError')).toEqual(['redaction_failed']);
    expect(raised('redactOverdue')).toEqual(['redaction_failed']);
    expect(of('redactOverdue').n_redaction_failed_messages).toBe(2);
    expect(raised('leakFlagged')).toEqual(['redaction_failed']);
    expect(raised('leakErrored')).toEqual(['redaction_failed']);
  });

  it('redaction not failed: ended moments ago, still running, or the leak was reviewed', () => {
    expect(raised('redactRecent')).toEqual([]);
    expect(raised('redactLive')).toEqual([]);
    expect(raised('leakReviewed')).toEqual([]);
  });

  it('any_flag is exactly "some flag is raised"', () => {
    for (const name of Object.keys(ids)) {
      expect(of(name).any_flag, name).toBe(raised(name).length > 0);
    }
  });

  describe('one filter on the session list', () => {
    const base = {
      search: tag,
      startDate: null,
      endDate: null,
      minMessages: null,
      maxMessages: null,
      limit: 500,
      offset: 0,
      voices: null,
      languages: null,
      durations: null,
      sessionTypes: null,
      statuses: null,
      endedBy: null,
      crisisFlagged: null,
      crisisSeverity: null,
    };
    const names = (rows: Array<Record<string, unknown>>) => {
      const byId = new Map(Object.entries(ids).map(([name, id]) => [id, name]));
      return rows.map((r) => byId.get(String(r.session_id))!).sort();
    };
    const expected = (keep: (name: string) => boolean) => Object.keys(ids).filter(keep).sort();

    it('no filter: every seeded session', async () => {
      expect(names(await listSessions(base))).toEqual(expected(() => true));
    });

    it('"clean" excludes every affected session, and the count agrees', async () => {
      const filters = { ...base, integrity: 'clean' as const };
      const rows = names(await listSessions(filters));
      expect(rows).toEqual(['clean', 'leakReviewed', 'redactLive', 'redactRecent']);
      expect(await countSessions(filters)).toBe(rows.length);
    });

    it('"any" is the complement', async () => {
      const filters = { ...base, integrity: 'any' as const };
      const rows = names(await listSessions(filters));
      expect(rows).toEqual(expected((name) => raised(name).length > 0));
      expect(await countSessions(filters)).toBe(rows.length);
      expect(rows.length + 4).toBe(Object.keys(ids).length);
    });

    // A flag whose column another migration appends (version_record_missing,
    // migration 147) may not be on this database, and none of these sessions
    // raises it: db/sessionConfigRecords.queries.live.test.ts covers it.
    const flagsOfThisMigration = INTEGRITY_FLAGS.filter((flag) => !isOptionalIntegrityFlag(flag));

    it.each(flagsOfThisMigration)('"%s" lists exactly the sessions with that flag', async (flag) => {
      const filters = { ...base, integrity: flag };
      const rows = names(await listSessions(filters));
      expect(rows).toEqual(expected((name) => raised(name).includes(flag)));
      expect(rows.length).toBeGreaterThan(0);
      expect(await countSessions(filters)).toBe(rows.length);
    });
  });

  it('the events of a session come back oldest first, with the stored message id', async () => {
    const events = (await getSessionIntegrityEvents(ids.lost))!;
    expect(events.map((e) => [e.kind, e.reason])).toEqual([
      ['turn_unscored', 'pipeline_exception'],
      ['pipeline_error_after_scoring', null],
    ]);
    expect(events[0].message_id).not.toBeNull();
    expect(events[0].detail).toEqual({ channel: 'chat' });
  });

  it('a kind outside the vocabulary is refused by the table, and the recorder does not throw', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await insertIntegrityEvent({ sessionId: ids.clean, kind: 'made_up_kind' as never })).toBe(false);
      expect(await insertIntegrityEvent({ sessionId: 'no-such-session', kind: 'sideband_gap' })).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('a status outside the vocabulary is refused by the column', async () => {
    await expect(risk(ids.clean, 0, null, 'made_up_status')).rejects.toMatchObject({ code: '23514' });
  });

  it('sessions.csv carries the flags, so one column excludes affected sessions', async () => {
    const asOf = new Date(Date.now() + 60_000).toISOString();
    await ensurePseudonyms(asOf);
    const pseudo = await q(
      `SELECT entity_key, pseudonym FROM research_pseudonyms WHERE entity_type = 'session' AND entity_key = ANY($1::text[])`,
      [Object.values(ids)],
    );
    const nameOf = new Map(Object.entries(ids).map(([name, id]) => [id, name]));
    const byPseudo = new Map(pseudo.rows.map((r) => [r.pseudonym as string, nameOf.get(r.entity_key as string)!]));
    const rows = (await getSessionsExport(asOf)).filter((r) => byPseudo.has(String(r.session_pseudo_id)));
    expect(rows).toHaveLength(Object.keys(ids).length);
    for (const row of rows) {
      const name = byPseudo.get(String(row.session_pseudo_id))!;
      expect(row.integrity_any_flag, name).toBe(of(name).any_flag);
      for (const flag of INTEGRITY_FLAGS) {
        if ((ADMIN_ONLY_INTEGRITY_FLAGS as readonly string[]).includes(flag)) continue;
        expect(row[`integrity_${flag}`], `${name}.${flag}`).toBe(of(name)[flag]);
      }
      expect(row.integrity_n_unscored_turns, name).toBe(of(name).n_unscored_turns);
      // An optional flag's cell is empty while its column is not on this database.
      for (const column of INTEGRITY_EXPORT_COLUMNS) {
        if (isOptionalIntegrityFlag(column.replace(/^integrity_/, ''))) continue;
        expect(row[column], `${name}.${column}`).not.toBeNull();
      }
    }
  });
});

// The same reads on a database that does NOT have migration 141: every one
// answers "not recorded", and the risk row is still written.
describe.skipIf(!LIVE)('before migration 141 is applied (the rollback, in a transaction that is rolled back)', () => {
  it('reads answer "not recorded", the filter is refused, writes degrade', async () => {
    const local = new pg.Pool({ connectionString: URL_, max: 1 });
    const client = await local.connect();
    const previous = holder.pool;
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { _resetAssessmentStatusColumnForTests } = await import('./sessionIntegrity.queries.js');
    try {
      await client.query('BEGIN');
      await client.query('DROP VIEW IF EXISTS session_integrity_flags');
      await client.query('DROP TABLE IF EXISTS session_integrity_events');
      await client.query('ALTER TABLE risk_score_history DROP COLUMN IF EXISTS assessment_status');
      // A failed statement aborts a transaction; each probe runs in a savepoint.
      holder.pool = {
        query: async (text: string, params?: unknown[]) => {
          await client.query('SAVEPOINT probe');
          try {
            const result = await client.query(text, params as unknown[]);
            await client.query('RELEASE SAVEPOINT probe');
            return result;
          } catch (err) {
            await client.query('ROLLBACK TO SAVEPOINT probe');
            throw err;
          }
        },
      };
      _resetAssessmentStatusColumnForTests();
      const sess = await client.query(
        `INSERT INTO therapy_sessions (user_id, status) VALUES (NULL, 'active') RETURNING session_id`,
      );
      const sid = sess.rows[0].session_id as string;

      expect(await getSessionIntegrityFlags([sid])).toBeNull();
      expect(await getSessionIntegrityEvents(sid)).toBeNull();
      expect(await insertIntegrityEvent({ sessionId: sid, kind: 'turn_unscored' })).toBe(false);
      const filters = {
        search: null,
        startDate: null,
        endDate: null,
        minMessages: null,
        maxMessages: null,
        limit: 5,
        offset: 0,
        voices: null,
        languages: null,
        durations: null,
        sessionTypes: null,
        statuses: null,
        endedBy: null,
        crisisFlagged: null,
        crisisSeverity: null,
      };
      await expect(listSessions({ ...filters, integrity: 'clean' })).rejects.toMatchObject({
        code: 'integrity_not_recorded',
      });
      await expect(listSessions(filters)).resolves.toBeInstanceOf(Array);

      // The score is still stored, the old way.
      await insertRiskScoreRow([sid, null, 0, null, '{"assessment_degraded":true}'], 'unscored_error');
      const stored = await client.query(
        `SELECT risk_score, score_factors FROM risk_score_history WHERE session_id = $1`,
        [sid],
      );
      expect(stored.rows).toEqual([{ risk_score: 0, score_factors: { assessment_degraded: true } }]);

      // sessions.csv: empty integrity cells, never false.
      const asOf = new Date(Date.now() + 60_000).toISOString();
      await ensurePseudonymsOn(client, sid);
      const rows = await getSessionsExport(asOf);
      const mine = rows.filter((r) => r.session_pseudo_id === 'S_TEST_141');
      expect(mine).toHaveLength(1);
      for (const column of INTEGRITY_EXPORT_COLUMNS) expect(mine[0][column], column).toBeNull();

      expect(spy.mock.calls.some((c) => /NOT RECORDED: migration 141/.test(String(c[0])))).toBe(true);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
      await local.end();
      holder.pool = previous;
      _resetAssessmentStatusColumnForTests();
      spy.mockRestore();
    }
    // The migration's objects are back (the transaction was rolled back).
    const check = new pg.Pool({ connectionString: URL_, max: 1 });
    try {
      const r = await check.query(
        `SELECT to_regclass('session_integrity_flags') AS v, to_regclass('session_integrity_events') AS t`,
      );
      expect(r.rows[0]).toEqual({ v: 'session_integrity_flags', t: 'session_integrity_events' });
    } finally {
      await check.end();
    }
  });
});

async function ensurePseudonymsOn(client: pg.PoolClient, sessionId: string): Promise<void> {
  await client.query(
    `INSERT INTO research_pseudonyms (entity_type, entity_key, pseudonym) VALUES ('session', $1, 'S_TEST_141')`,
    [sessionId],
  );
}

// The session trace (harness PRD S1) against a REAL Postgres: which sessions
// are one story is decided in SQL (link rows, the recovery stamp, the owner
// rule), so a mocked pool cannot test it. Also the crisis card record
// (migration 149) and the whole trace read end to end. Skipped unless asked
// for:
//
//   SESSION_TRACE_SQL_DATABASE_URL=postgresql://.../rt_scratch_db \
//     npx vitest run src/server/db/sessionTrace.queries.live.test.ts
//
// The database must be a THROWAWAY one at the migration head
// (scripts/redteam-db-setup.sh). The file refuses any database whose name
// does not start with `rt_` or contain `scratch`. Every row it reads back is
// one it seeded, and it deletes them afterwards.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import pg from 'pg';

const URL_ = process.env.SESSION_TRACE_SQL_DATABASE_URL ?? '';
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
  getTraceChain,
  getTraceRiskRows,
  getTraceCrisisEvents,
  getTraceInterventionActions,
  getTraceIntegrityEvents,
  getTraceCrisisCards,
  getTraceLiveUsage,
  insertCrisisResourceEmit,
} = await import('./sessionTrace.queries.js');
const { getSessionTrace } = await import('../services/sessionTrace.service.js');
const { _settleBackgroundForTests } = await import('../utils/backgroundWork.js');

const tag = `trace_${Date.now().toString(36)}`;
const RAW = `RAW-${tag}`;
const RED = `RED-${tag}`;
let pool: pg.Pool;
let owner: number;
let stranger: number;
let staff: number;
const ids: Record<string, string> = {};
const q = (text: string, params: unknown[] = []) => pool.query(text, params);

async function session(name: string, userId: number | null, type: string, minutesAgo: number, status = 'ended') {
  const id = `${tag}_${name}`;
  await q(
    `INSERT INTO therapy_sessions (session_id, user_id, status, session_type, created_at, ended_at, ended_by)
     VALUES ($1, $2, $3::text, $4, now() - make_interval(mins => $5::int),
             CASE WHEN $3::text = 'ended' THEN now() - make_interval(mins => $5::int) + interval '5 minutes' END,
             CASE WHEN $3::text = 'ended' THEN 'system' END)`,
    [id, userId, status, type, minutesAgo],
  );
  ids[name] = id;
  return id;
}

/** A row `seconds` after its session started. */
const stamp = `(SELECT created_at FROM therapy_sessions WHERE session_id = $1) + make_interval(secs => $2::int)`;

async function msg(sessionId: string, seconds: number, role: string, type: string, metadata: object | null = null) {
  const r = await q(
    `INSERT INTO messages (session_id, role, message_type, content, content_redacted, metadata, created_at)
     VALUES ($1, $3, $4, $5, $6, $7::jsonb, ${stamp}) RETURNING message_id`,
    [
      sessionId,
      seconds,
      role,
      type,
      `${RAW} ${role} ${seconds}`,
      `${RED} ${role} ${seconds}`,
      metadata ? JSON.stringify(metadata) : null,
    ],
  );
  return String(r.rows[0].message_id);
}

const action = (sessionId: string, seconds: number, type: string, details: object) =>
  q(
    `INSERT INTO intervention_actions (session_id, action_type, action_details, performed_by, performed_at)
     VALUES ($1, $3, $4::jsonb, 'system', ${stamp})`,
    [sessionId, seconds, type, JSON.stringify(details)],
  );

const flagged = (sessionId: string, seconds: number, factors: string[], method = 'auto') =>
  q(
    `INSERT INTO crisis_events (session_id, event_type, severity, risk_score, triggered_by, trigger_method, risk_factors, created_at)
     VALUES ($1, 'flagged', 'high', 80, 'system', $3, $4::jsonb, ${stamp})`,
    [sessionId, seconds, method, JSON.stringify(factors)],
  );

describe.skipIf(!LIVE)('session trace in Postgres (harness PRD S1)', () => {
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: URL_ });
    holder.pool = pool;
    const user = async (name: string, role: string): Promise<number> =>
      (
        await q(
          `INSERT INTO users (username, password, role, organization_id) VALUES ($1, 'x', $2, 1) RETURNING userid`,
          [`${tag}_${name}`, role],
        )
      ).rows[0].userid;
    owner = await user('p', 'participant');
    stranger = await user('q', 'participant');
    staff = await user('r', 'researcher');

    // The story: a voice call the vendor cut, the typed chat it was handed
    // to, the voice call that chat went back to (all linked by the app), and
    // a recovery call with only the automatic stamp.
    const v1 = await session('v1', owner, 'realtime', 60);
    const c2 = await session('c2', owner, 'chat', 50);
    const v3 = await session('v3', owner, 'realtime', 40);
    const v4 = await session('v4', owner, 'realtime', 30, 'active');
    // Not part of it: a later ordinary session of the same participant, and
    // another participant's session whose link row names this story.
    await session('later', owner, 'chat', 20);
    const x = await session('x', stranger, 'chat', 35);

    const turn = await msg(v1, 20, 'user', 'voice', { channel: 'live' });
    await msg(v1, 24, 'assistant', 'response', { channel: 'live' });
    await msg(v1, 26, 'system', 'tool_call', {
      tool_name: 'run_risk_check',
      call_id: 'call_1',
      arguments: { step: 'ideation' },
    });
    await msg(v1, 27, 'system', 'tool_response', {
      tool_name: 'run_risk_check',
      call_id: 'call_1',
      response: { ok: true },
    });
    await q(
      `INSERT INTO risk_score_history (session_id, message_id, risk_score, severity, score_factors, calculated_at)
       VALUES ($1, $3, 80, 'high', $4::jsonb, ${stamp})`,
      [v1, 21, turn, JSON.stringify({ method: 'llm_assessed', llm_score: 80, llm_context: 'genuine' })],
    );
    await q(`UPDATE risk_score_history SET assessment_status = 'scored' WHERE session_id = $1`, [v1]);
    await flagged(v1, 21, ['active ideation']);
    await action(v1, 22, 'crisis_sms_alert', {
      riskScore: 80,
      paging: { decision: 'paged', kind: 'risk', level: 3, delivered: true, channels: [{ channel: 'sms', ok: true }] },
    });
    await action(v1, 23, 'safety_protocol', { riskScore: 80 });
    await action(v1, 290, 'external_api_called', { event: 'moderation_terminated_session', vendor: 'openai' });
    await action(v1, 291, 'external_api_called', { event: 'voice_cut_text_handoff', role: 'cut_session', to: c2 });
    await q(
      `INSERT INTO live_usage (session_id, model, finalized, close_reason) VALUES ($1, 'gpt-live', true, 'content_filter')`,
      [v1],
    );
    await q(
      `INSERT INTO session_endings (session_id, category, reason, source, safety_path, detail)
       VALUES ($1, 'paused_our_side', 'vendor_cut_content', 'server', true, '{}'::jsonb)`,
      [v1],
    );

    await action(c2, 1, 'external_api_called', {
      event: 'voice_cut_text_handoff',
      role: 'continuation',
      from: v1,
      kind: 'crisis',
      severity: 'high',
      reason: 'content_filter',
    });
    await msg(c2, 5, 'user', 'text');
    await action(v3, 1, 'external_api_called', { event: 'voice_resumed_from_text', from: c2 });
    await msg(v3, 5, 'user', 'voice', { channel: 'live' });
    await flagged(v4, 1, ['recovery_continuation'], 'system');
    await msg(v4, 5, 'user', 'voice', { channel: 'live' });
    await action(x, 1, 'external_api_called', { event: 'voice_cut_text_handoff', role: 'continuation', from: v3 });
    await msg(x, 5, 'user', 'text');
  });

  afterAll(async () => {
    if (!pool) return;
    await _settleBackgroundForTests();
    const all = Object.values(ids);
    await q(`DELETE FROM data_access_log WHERE session_id = ANY($1::text[])`, [all]);
    await q(`DELETE FROM therapy_sessions WHERE session_id = ANY($1::text[])`, [all]);
    await q(`DELETE FROM data_access_log WHERE accessed_by = $1`, [staff]);
    await q(`DELETE FROM users WHERE userid = ANY($1::int[])`, [[owner, stranger, staff]]);
    await pool.end();
  });

  const story = async (from: string) =>
    (await getTraceChain(ids[from]))?.map((s) => [s.session.session_id, s.linkBasis, s.linkedFrom]);

  it('the story is the same whichever of its sessions is asked for, oldest first, with why each one belongs', async () => {
    const expected = [
      [ids.v1, 'first', null],
      [ids.c2, 'link_row', ids.v1],
      [ids.v3, 'link_row', ids.c2],
      [ids.v4, 'recovery_stamp', ids.v3],
    ];
    expect(await story('v1')).toEqual(expected);
    expect(await story('c2')).toEqual(expected);
    expect(await story('v3')).toEqual(expected);
    expect(await story('v4')).toEqual(expected);
  });

  it("another participant's session is never part of the story, whatever its link row says", async () => {
    for (const from of ['v1', 'c2', 'v3', 'v4']) {
      expect((await story(from))?.map((s) => s[0])).not.toContain(ids.x);
    }
    // And asked for itself, it stands alone: the session it names is not its owner's.
    expect(await story('x')).toEqual([[ids.x, 'first', null]]);
  });

  it('an ordinary later session of the same participant is a story of its own', async () => {
    expect(await story('later')).toEqual([[ids.later, 'first', null]]);
  });

  it('a session that does not exist has no story', async () => {
    expect(await getTraceChain(`${tag}_nope`)).toBeNull();
  });

  it('the session rows carry what the trace needs and nothing of the check-in but its screening', async () => {
    const chain = await getTraceChain(ids.v1);
    expect(chain?.[0].session).toMatchObject({
      session_id: ids.v1,
      session_type: 'realtime',
      status: 'ended',
      ended_by: 'system',
      prompt_screen: null,
    });
    expect(Object.keys(chain?.[0].session ?? {})).not.toContain('checkin');
    expect(String(chain?.[0].session.user_id)).toBe(String(owner));
  });

  it('each table is read once for the whole story, oldest first', async () => {
    const all = [ids.v1, ids.c2, ids.v3, ids.v4];
    const risk = await getTraceRiskRows(all);
    expect(risk).toHaveLength(1);
    expect(risk[0]).toMatchObject({ session_id: ids.v1, risk_score: 80, assessment_status: 'scored' });
    const events = await getTraceCrisisEvents(all);
    expect(events.map((e) => e.session_id)).toEqual([ids.v1, ids.v4]);
    const actions = await getTraceInterventionActions(all);
    expect(actions.map((a) => a.session_id)).toEqual([ids.v1, ids.v1, ids.v1, ids.v1, ids.c2, ids.v3]);
    expect(await getTraceIntegrityEvents(all)).toEqual([]);
    expect((await getTraceLiveUsage(all)).get(ids.v1)).toEqual({ close_reason: 'content_filter', model: 'gpt-live' });
  });

  it('the crisis card send is recorded, and a write that cannot be stored never throws', async () => {
    expect(await getTraceCrisisCards([ids.v1])).toEqual([]);
    expect(
      await insertCrisisResourceEmit({
        sessionId: ids.v1,
        reason: 'high_risk',
        severity: 'high',
        riskScore: 80,
        delivery: 'room_emit',
      }),
    ).toBe(true);
    expect(
      await insertCrisisResourceEmit({
        sessionId: ids.v1,
        reason: 'high_risk',
        severity: 'high',
        riskScore: 80,
        delivery: 'replayed_on_join',
      }),
    ).toBe(true);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    // A delivery the CHECK refuses, and a session that does not exist.
    expect(
      await insertCrisisResourceEmit({
        sessionId: ids.v1,
        reason: 'high_risk',
        severity: null,
        riskScore: null,
        delivery: 'carrier_pigeon' as 'room_emit',
      }),
    ).toBe(false);
    expect(
      await insertCrisisResourceEmit({
        sessionId: `${tag}_nope`,
        reason: 'vendor_cut',
        severity: null,
        riskScore: null,
        delivery: 'room_emit',
      }),
    ).toBe(false);
    expect(errors).toHaveBeenCalledTimes(2);
    errors.mockRestore();
    const cards = await getTraceCrisisCards([ids.v1, ids.c2]);
    expect(cards?.map((c) => [c.session_id, c.reason, c.severity, c.risk_score, c.delivery])).toEqual([
      [ids.v1, 'high_risk', 'high', 80, 'room_emit'],
      [ids.v1, 'high_risk', 'high', 80, 'replayed_on_join'],
    ]);
  });

  it('the whole trace, end to end: one timeline, the header and the chain from the stored rows', async () => {
    const trace = await getSessionTrace(ids.c2, { role: 'researcher', userId: staff });
    if (!trace) throw new Error('no trace');
    expect(trace.header.requestedSessionId).toBe(ids.c2);
    expect(trace.header.sessions.map((s) => [s.sessionId, s.link.basis, s.contentView])).toEqual([
      [ids.v1, 'first', 'redacted'],
      [ids.c2, 'link_row', 'redacted'],
      [ids.v3, 'link_row', 'redacted'],
      // Still active: live monitoring is exempt, exactly as the transcript route.
      [ids.v4, 'recovery_stamp', 'raw'],
    ]);
    expect(trace.header.peakRisk).toMatchObject({ score: 80, severity: 'high', sessionId: ids.v1, turn: 1 });
    expect(trace.header.paging.state).toBe('delivered');
    // The category is the ending service's reading (a paged session was handed to a person), not the stored word.
    expect(trace.header.endings[0]).toMatchObject({
      recorded: true,
      category: 'handed_to_person',
      reason: 'vendor_cut_content',
    });
    expect(trace.header.ending).toMatchObject({ sessionId: ids.v4, ended: false });
    expect(trace.header.config.map((c) => c.state)).toEqual([
      'not_recorded',
      'not_recorded',
      'not_recorded',
      'not_recorded',
    ]);

    const labels = trace.why.links.map((l) => l.label);
    expect(labels).toEqual(
      expect.arrayContaining([
        'participant turn 1 scored 80 (high) by the assessor (woken by a keyword)',
        'high flag raised by code',
        // The story's card row carries no id (written as before migration 153).
        'crisis card sent to the browser: display not recorded',
        'on-call paged, page delivered',
        "the vendor's content filter cut the call",
        'handed to typed chat with "crisis" wording (call risk read as high)',
      ]),
    );
    const ids_ = new Set(trace.events.map((e) => e.id));
    for (const link of trace.why.links) if (link.eventId) expect(ids_.has(link.eventId)).toBe(true);

    // In order, numbered, every line with its source; the four sessions in story order.
    expect(trace.events.map((e) => e.seq)).toEqual(trace.events.map((_, i) => i));
    expect([...new Set(trace.events.map((e) => e.sessionId))]).toEqual([ids.v1, ids.c2, ids.v3, ids.v4]);
    const call = trace.events.find((e) => e.kind === 'tool_call');
    expect(call?.decision).toMatchObject({ state: 'not_recorded' });
    expect(trace.events.filter((e) => e.kind === 'config_missing')).toHaveLength(4);

    // Ended sessions are served from the redacted column only.
    const ended = trace.events.filter((e) => e.sessionId !== ids.v4);
    expect(JSON.stringify(ended)).not.toContain(RAW);
    expect(JSON.stringify(ended)).toContain(RED);
    expect(JSON.stringify(trace.events.filter((e) => e.sessionId === ids.v4))).toContain(RAW);

    // The read is logged as a transcript view of each session of the story.
    await _settleBackgroundForTests();
    await new Promise((r) => setTimeout(r, 200));
    const log = await q(
      `SELECT session_id, detail->>'contentColumn' AS col, detail->>'via' AS via FROM data_access_log
        WHERE accessed_by = $1 AND action = 'transcript_view' ORDER BY session_id`,
      [staff],
    );
    expect(log.rows).toEqual(
      [
        { session_id: ids.c2, col: 'content_redacted', via: 'session_trace' },
        { session_id: ids.v1, col: 'content_redacted', via: 'session_trace' },
        { session_id: ids.v3, col: 'content_redacted', via: 'session_trace' },
        { session_id: ids.v4, col: 'content', via: 'session_trace' },
      ].sort((a, b) => a.session_id.localeCompare(b.session_id)),
    );
  });

  it('a therapist is served the raw column', async () => {
    const trace = await getSessionTrace(ids.v1, { role: 'therapist', userId: staff });
    expect(trace?.header.sessions.every((s) => s.contentView === 'raw')).toBe(true);
    expect(JSON.stringify(trace?.events)).toContain(RAW);
    expect(JSON.stringify(trace?.events)).not.toContain(RED);
  });

  it('a window of the story is the same lines as the whole', async () => {
    const all = await getSessionTrace(ids.v1, { role: 'therapist', userId: staff });
    const page = await getSessionTrace(ids.v1, { role: 'therapist', userId: staff }, { offset: 5, limit: 6 });
    expect(page?.events.map((e) => e.id)).toEqual(all?.events.slice(5, 11).map((e) => e.id));
    expect(page?.window).toEqual({ total: all?.window.total, offset: 5, limit: 6, partial: true });
  });
});

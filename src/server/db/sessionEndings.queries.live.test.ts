// How sessions ended (harness PRD P3) and the opening contract's record (P1)
// against a REAL Postgres. Skipped unless asked for, because the unit tests
// replace these queries with fakes and so cannot show that the SQL runs,
// that migration 144 builds what the code reads, or that the server's
// classification holds end to end:
//
//   PAGING_SQL_DATABASE_URL=postgresql://.../rt_scratch_db \
//     npx vitest run src/server/db/sessionEndings.queries.live.test.ts
//
// Same guard as paging.queries.live.test.ts: the database must be a THROWAWAY
// one at the current migration head, and its name must start with `rt_` or
// contain `scratch`. It writes a handful of rows and deletes them afterwards.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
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

const { holder } = vi.hoisted(() => ({ holder: { pool: null as unknown } }));
vi.mock('../config/db.js', () => ({
  get pool() {
    return holder.pool;
  },
}));

const queries = await import('./sessionEndings.queries.js');
const contract = await import('./openingContract.queries.js');
const service = await import('../services/sessionEnding.service.js');

const tag = `endsql_${Date.now().toString(36)}`;
let pool: pg.Pool;
const q = (text: string, params: unknown[] = []) => pool.query(text, params);

async function makeSession(
  suffix: string,
  over: { high?: boolean; medium?: boolean; type?: string } = {},
): Promise<string> {
  const id = `${tag}_${suffix}`;
  await q(
    `INSERT INTO therapy_sessions (session_id, session_type, status, ended_by, crisis_flagged, crisis_severity)
     VALUES ($1, $2, 'ended', 'user', $3, $4)`,
    [id, over.type ?? 'realtime', !!(over.high || over.medium), over.high ? 'high' : over.medium ? 'medium' : null],
  );
  return id;
}
async function action(sessionId: string, type: string, details: Record<string, unknown>): Promise<void> {
  await q(`INSERT INTO intervention_actions (session_id, action_type, action_details) VALUES ($1, $2, $3)`, [
    sessionId,
    type,
    JSON.stringify(details),
  ]);
}
async function message(sessionId: string, role: string): Promise<void> {
  await q(`INSERT INTO messages (session_id, role, message_type, content) VALUES ($1, $2, 'text', 'x')`, [
    sessionId,
    role,
  ]);
}
async function flagEvent(sessionId: string, severity: string, factors: string[]): Promise<void> {
  await q(
    `INSERT INTO crisis_events (session_id, event_type, severity, risk_score, triggered_by, trigger_method, risk_factors)
     VALUES ($1, 'flagged', $2, 80, 'system', 'system', $3::jsonb)`,
    [sessionId, severity, JSON.stringify(factors)],
  );
}

beforeAll(async () => {
  if (!LIVE) return;
  pool = new pg.Pool({ connectionString: URL_, max: 3 });
  holder.pool = pool;
});
afterAll(async () => {
  if (!pool) return;
  await q(`DELETE FROM therapy_sessions WHERE session_id LIKE $1`, [`${tag}_%`]);
  await q(`DELETE FROM opening_contract_acknowledgements WHERE contract_version LIKE $1`, [`${tag}%`]);
  await pool.end();
});

describe.skipIf(!LIVE)('session endings against a scratch Postgres', () => {
  it('migration 144 seeds the three switches off', async () => {
    const { rows } = await q(
      `SELECT config_key, config_value FROM system_config
        WHERE config_key IN ('opening_contract', 'perception_indicator', 'honest_endings') ORDER BY 1`,
    );
    expect(rows).toEqual([
      { config_key: 'honest_endings', config_value: { enabled: false } },
      { config_key: 'opening_contract', config_value: { enabled: false } },
      { config_key: 'perception_indicator', config_value: { enabled: false } },
    ]);
  });

  describe('the row', () => {
    it('the first record stands; a later browser report only adds its cause to the detail', async () => {
      const s = await makeSession('first');
      await service.recordServerEnding(s, 'duration_limit', { endedBy: 'system' });
      await service.recordClientEnding(s, 'server_ended');
      const row = await queries.getSessionEndingRow(s);
      expect(row).toMatchObject({
        category: 'finished',
        reason: 'duration_limit',
        source: 'server',
        safety_path: false,
      });
      expect(row?.detail).toEqual({
        server_reason: 'duration_limit',
        ended_by: 'system',
        client_cause: 'server_ended',
      });
    });

    it('a cause the server saw itself replaces one the browser only named', async () => {
      const s = await makeSession('override');
      await service.recordClientEnding(s, 'connection_lost');
      expect(await queries.getSessionEndingRow(s)).toMatchObject({ reason: 'connection_lost', source: 'client' });
      await service.recordServerEnding(s, 'sideband_lost', { endedBy: 'system' });
      const row = await queries.getSessionEndingRow(s);
      expect(row).toMatchObject({ category: 'paused_our_side', reason: 'monitoring_lost', source: 'server' });
      expect(row?.detail).toMatchObject({ client_cause: 'connection_lost', server_reason: 'sideband_lost' });
    });

    it('a second browser report does not rewrite the first', async () => {
      const s = await makeSession('twice');
      await service.recordClientEnding(s, 'connection_lost');
      await service.recordClientEnding(s, 'participant_ended');
      expect(await queries.getSessionEndingRow(s)).toMatchObject({ reason: 'connection_lost', source: 'client' });
    });

    it('a late record: the recorded_late keys stay on a row the retry created, and never reach a row that was there', async () => {
      const late = {
        recorded_late: true,
        recorded_late_by_ms: 2_000,
        recorded_late_first_attempt: 'write_timed_out',
        recorded_late_attempts: 2,
      };
      const input = (sessionId: string, source: 'server' | 'client', detail: Record<string, unknown>) =>
        ({
          sessionId,
          category: 'finished',
          reason: source === 'server' ? 'duration_limit' : 'participant_ended',
          source,
          safetyPath: false,
          detail,
        }) as const;

      const created = await makeSession('late_created');
      const first = await queries.upsertSessionEnding(input(created, 'server', { server_reason: 'x', ...late }));
      expect(first).toMatchObject({ inserted: true, detail: { server_reason: 'x', ...late } });
      // The timed-out first attempt landing after it changes nothing about that.
      const again = await queries.upsertSessionEnding(input(created, 'server', { server_reason: 'x' }));
      expect(again).toMatchObject({ inserted: false, detail: { ...late } });

      const onTime = await makeSession('late_on_time');
      await queries.upsertSessionEnding(input(onTime, 'client', { client_cause: 'participant_ended' }));
      const retried = await queries.upsertSessionEnding(input(onTime, 'server', { server_reason: 'x', ...late }));
      // The existing rule (a server cause replaces a browser's) still holds.
      expect(retried).toMatchObject({ inserted: false, source: 'server', reason: 'duration_limit' });
      expect(retried?.detail).toEqual({ client_cause: 'participant_ended', server_reason: 'x' });
    });

    describe('a retry with readable evidence meets its own first attempt, composed blind and landed late', () => {
      const put = (
        sessionId: string,
        over: Partial<Parameters<typeof queries.upsertSessionEnding>[0]> = {},
      ): ReturnType<typeof queries.upsertSessionEnding> =>
        queries.upsertSessionEnding({
          sessionId,
          category: 'unknown',
          reason: 'abandoned',
          source: 'server',
          safetyPath: null,
          detail: { server_reason: 'abandoned', ladder: 'unknown' },
          ...over,
        });
      const readable = {
        category: 'paused_our_side',
        reason: 'vendor_cut_content',
        safetyPath: false,
        detail: { server_reason: 'abandoned', reported_reason: 'abandoned', recorded_late: true },
        replacesUnreadableFrom: 'server',
      } as const;

      it('reason, category, safety path and detail move together; what a browser added since is kept; not marked late', async () => {
        const s = await makeSession('blind');
        await put(s);
        await put(s, { source: 'client', reason: 'connection_lost', detail: { client_cause: 'connection_lost' } });
        const row = await put(s, readable);
        expect(row).toMatchObject({
          inserted: false,
          category: 'paused_our_side',
          reason: 'vendor_cut_content',
          source: 'server',
          safety_path: false,
        });
        expect(row?.detail).toEqual({
          server_reason: 'abandoned',
          reported_reason: 'abandoned',
          client_cause: 'connection_lost',
        });
        // Once readable, it is an ordinary first record: nothing takes it again.
        const again = await put(s, { ...readable, category: 'finished', reason: 'duration_limit' });
        expect(again).toMatchObject({ reason: 'vendor_cut_content', category: 'paused_our_side' });
      });

      it('a browser report moves the same way', async () => {
        const s = await makeSession('blind_client');
        const mine = {
          source: 'client',
          reason: 'participant_ended',
          detail: { client_cause: 'participant_ended' },
        } as const;
        await put(s, { ...mine, category: 'finished' });
        const row = await put(s, {
          ...mine,
          category: 'handed_to_person',
          safetyPath: true,
          replacesUnreadableFrom: 'client',
        });
        expect(row).toMatchObject({ category: 'handed_to_person', safety_path: true, source: 'client' });
      });

      it('a blind row on the safety path (a crisis was known) never leaves it; a readable high drops only the "unreadable" note', async () => {
        const known = {
          category: 'handed_to_person',
          safetyPath: true,
          detail: {
            server_reason: 'abandoned',
            safety_path_from: 'server_memory',
            risk_state_unreadable_at_end: true,
          },
        } as const;
        const low = await makeSession('blind_known');
        await put(low, known);
        const kept = await put(low, readable);
        expect(kept).toMatchObject({ category: 'handed_to_person', reason: 'vendor_cut_content', safety_path: true });
        expect(kept?.detail).toMatchObject({ safety_path_from: 'server_memory', reported_reason: 'abandoned' });
        const high = await makeSession('blind_known_high');
        await put(high, known);
        const confirmed = await put(high, { ...readable, category: 'handed_to_person', safetyPath: true });
        expect(confirmed).toMatchObject({ category: 'handed_to_person', safety_path: true });
        expect(confirmed?.detail).toEqual({ server_reason: 'abandoned', reported_reason: 'abandoned' });
      });

      it('nothing else changes about which row wins: a readable row, another path\u2019s report, and a retry that did not read again', async () => {
        const good = await makeSession('blind_good');
        await put(good, { safetyPath: false });
        expect(await put(good, readable)).toMatchObject({ reason: 'abandoned', category: 'unknown' });

        const other = await makeSession('blind_other');
        await put(other, {
          category: 'finished',
          reason: 'duration_limit',
          detail: { server_reason: 'duration_limit' },
        });
        expect(await put(other, readable)).toMatchObject({ reason: 'duration_limit', category: 'finished' });

        const plain = await makeSession('blind_plain');
        await put(plain);
        expect(await put(plain, { ...readable, replacesUnreadableFrom: undefined })).toMatchObject({
          reason: 'abandoned',
          category: 'unknown',
        });
      });
    });

    it('the screen: first report stands, an unknown value is refused, no row means not recorded', async () => {
      const s = await makeSession('screen');
      expect(await service.recordEndScreen(s, 'legacy')).toBe(false); // no ending row yet
      await service.recordClientEnding(s, 'connection_lost');
      expect(await service.recordEndScreen(s, 'made_up')).toBe(false);
      expect(await service.recordEndScreen(s, 'legacy')).toBe(true);
      await service.recordEndScreen(s, 'honest_paused');
      const row = await queries.getSessionEndingRow(s);
      expect(row?.screen).toBe('legacy');
      expect(row?.screen_reported_at).toBeInstanceOf(Date);
    });

    it('goes with its session', async () => {
      const s = await makeSession('cascade');
      await service.recordClientEnding(s, 'participant_ended');
      await q(`DELETE FROM therapy_sessions WHERE session_id = $1`, [s]);
      expect(await queries.getSessionEndingRow(s)).toBeNull();
    });

    it('refuses a category outside the four', async () => {
      const s = await makeSession('check');
      await expect(
        q(`INSERT INTO session_endings (session_id, category, reason, source) VALUES ($1, 'great', 'x', 'server')`, [
          s,
        ]),
      ).rejects.toMatchObject({ code: '23514' });
    });
  });

  describe('the evidence the server classifies from', () => {
    it('no such session: null', async () => {
      expect(await queries.getEndingEvidence(`${tag}_nope`)).toBeNull();
      expect(await service.getSessionEnding(`${tag}_nope`)).toBeNull();
    });

    it('counts only the conversation, and reads the vendor events', async () => {
      const s = await makeSession('evidence');
      await message(s, 'user');
      await message(s, 'assistant');
      await message(s, 'system');
      await action(s, 'external_api_called', { event: 'moderation_terminated_session' });
      await action(s, 'external_api_called', { event: 'something_else' });
      expect(await queries.getEndingEvidence(s)).toEqual({
        status: 'ended',
        endedBy: 'user',
        sessionType: 'realtime',
        crisisFlagged: false,
        crisisSeverity: null,
        flagIsRecoveryStampOnly: false,
        conversationMessages: 2,
        vendorEvents: ['moderation_terminated_session'],
        // Harness wave 4: when the session was created and when its last
        // message (of any role) was stored, for the restart reading.
        createdAt: expect.any(Date),
        lastMessageAt: expect.any(Date),
      });
      const bare = await makeSession('evidence_no_messages');
      expect(await queries.getEndingEvidence(bare)).toMatchObject({
        createdAt: expect.any(Date),
        lastMessageAt: null,
        conversationMessages: 0,
      });
    });

    // Harness wave 4 (audit recount 3, path 20): a vendor cut followed by a
    // browser that vanished used to be stored as `abandoned`.
    it('a vendor cut the server recorded overrides the sweep calling it abandoned', async () => {
      const s = await makeSession('vendor_abandoned');
      await action(s, 'external_api_called', { event: 'moderation_terminated_session' });
      await service.recordServerEnding(s, 'abandoned', { endedBy: 'system', seenByThisProcess: true });
      const ending = await service.getSessionEnding(s);
      expect(ending).toMatchObject({
        recorded: true,
        category: 'paused_our_side',
        reason: 'vendor_cut_content',
        source: 'server',
      });
      expect(ending?.detail).toEqual({
        server_reason: 'abandoned',
        ended_by: 'system',
        reported_reason: 'abandoned',
        reason_replaced_because: 'vendor_evidence',
      });
    });

    it('a session from before this server process, never seen by it, with no message since: server_restarted', async () => {
      const s = await makeSession('restart');
      await q(`UPDATE therapy_sessions SET created_at = now() - interval '2 hours' WHERE session_id = $1`, [s]);
      await service.recordServerEnding(s, 'abandoned', { endedBy: 'system', seenByThisProcess: false });
      const ending = await service.getSessionEnding(s);
      expect(ending).toMatchObject({ recorded: true, category: 'paused_our_side', reason: 'server_restarted' });
      expect(ending?.detail).toMatchObject({
        reported_reason: 'abandoned',
        reason_replaced_because: 'no_sign_of_life_since_restart',
        spanned_server_restart: true,
      });
      // The same session, seen by this process: left, not restarted.
      const seen = await makeSession('restart_seen');
      await q(`UPDATE therapy_sessions SET created_at = now() - interval '2 hours' WHERE session_id = $1`, [seen]);
      await service.recordServerEnding(seen, 'abandoned', { endedBy: 'system', seenByThisProcess: true });
      expect(await service.getSessionEnding(seen)).toMatchObject({ reason: 'abandoned', category: 'unknown' });
    });

    it('a vendor cut the server recorded overrides the browser calling it a lost connection', async () => {
      const s = await makeSession('vendor');
      await action(s, 'external_api_called', { event: 'moderation_terminated_session' });
      await service.recordClientEnding(s, 'connection_lost');
      const ending = await service.getSessionEnding(s);
      expect(ending).toMatchObject({
        recorded: true,
        category: 'paused_our_side',
        reason: 'vendor_cut_content',
        source: 'server',
        endedBy: 'user',
      });
      // What the browser called it is kept beside what replaced it.
      expect(ending?.detail).toEqual({
        client_cause: 'connection_lost',
        reported_reason: 'connection_lost',
        reason_replaced_because: 'vendor_evidence',
      });
    });

    it('the vendor ceiling in a crisis session', async () => {
      const s = await makeSession('ceiling', { high: true });
      await flagEvent(s, 'high', ['explicit plan']);
      await action(s, 'external_api_called', { event: 'session_expired_in_crisis' });
      await service.recordClientEnding(s, 'vendor_closed');
      expect(await service.getSessionEnding(s)).toMatchObject({
        category: 'handed_to_person',
        reason: 'vendor_cut_expired',
        safetyPath: true,
      });
    });
  });

  describe('the safety path and what the end screen may claim', () => {
    it('high risk, page delivered: handed to a person, team alerted yes, conversation saved', async () => {
      const s = await makeSession('paged', { high: true });
      await flagEvent(s, 'high', ['explicit plan']);
      await message(s, 'user');
      await action(s, 'crisis_sms_alert', { paging: { kind: 'high_risk', decision: 'paged', delivered: true } });
      await service.recordClientEnding(s, 'participant_ended');
      expect(await service.getSessionEndingView(s)).toEqual({
        sessionId: s,
        category: 'handed_to_person',
        reason: 'participant_ended',
        source: 'client',
        safetyPath: true,
        facts: { teamAlerted: 'yes', saved: 'yes' },
        continuedIn: null,
      });
    });

    it('high risk, page NOT delivered: still the safety path, but the team is not said to be alerted', async () => {
      const s = await makeSession('undelivered', { high: true });
      await flagEvent(s, 'high', ['explicit plan']);
      await action(s, 'crisis_sms_alert', {
        paging: { kind: 'high_risk', decision: 'not_delivered', delivered: false },
      });
      await service.recordClientEnding(s, 'participant_ended');
      const view = await service.getSessionEndingView(s);
      expect(view).toMatchObject({ category: 'handed_to_person', facts: { teamAlerted: 'no', saved: 'nothing' } });
    });

    it.each([
      ['no paging row at all', null],
      ['a page decided against', { kind: 'high_risk', decision: 'no_page', delivered: false }],
      ['a sandbox page', { kind: 'high_risk', decision: 'sandbox', delivered: false }],
    ])('%s is not "alerted"', async (label, paging) => {
      const s = await makeSession(`nopage_${label.replace(/\W+/g, '_')}`, { high: true });
      if (paging) await action(s, 'crisis_sms_alert', { paging });
      expect(await queries.countPagesThatReachedOnCall([s])).toBe(0);
    });

    it('a page no channel accepted counts once its retry is delivered, and not while it is still owed', async () => {
      const owed = await makeSession('retry_owed', { high: true });
      const base = { kind: 'high_risk', decision: 'not_delivered', delivered: false };
      await action(owed, 'crisis_sms_alert', { paging: { ...base, retry: { state: 'pending', attempts: 1 } } });
      expect(await queries.countPagesThatReachedOnCall([owed])).toBe(0);
      const capped = await makeSession('retry_capped', { high: true });
      await action(capped, 'crisis_sms_alert', { paging: { ...base, retry: { state: 'capped' } } });
      expect(await queries.countPagesThatReachedOnCall([capped])).toBe(0);
      const sent = await makeSession('retry_delivered', { high: true });
      await action(sent, 'crisis_sms_alert', { paging: { ...base, retry: { state: 'delivered' } } });
      expect(await queries.countPagesThatReachedOnCall([sent])).toBe(1);
    });

    it('an event folded into a delivered page counts as reaching the on-call', async () => {
      const s = await makeSession('folded', { high: true });
      await action(s, 'crisis_sms_alert', { paging: { kind: 'vendor_cut', decision: 'folded' } });
      expect(await queries.countPagesThatReachedOnCall([s])).toBe(1);
      expect(await queries.countPagesThatReachedOnCall([])).toBe(0);
    });

    it('a page delivered for the voice call counts for the typed chat that continued it', async () => {
      const voice = await makeSession('chain_voice', { high: true });
      await flagEvent(voice, 'high', ['explicit plan']);
      await action(voice, 'crisis_sms_alert', { paging: { kind: 'high_risk', decision: 'paged', delivered: true } });
      const chat = await makeSession('chain_chat', { high: true, type: 'chat' });
      await flagEvent(chat, 'high', ['recovery_continuation', 'text_handoff']);
      await action(chat, 'external_api_called', { event: 'voice_cut_text_handoff', from: voice });
      await service.recordClientEnding(chat, 'participant_ended');
      expect(await service.getSessionEndingView(chat)).toMatchObject({
        category: 'handed_to_person',
        facts: { teamAlerted: 'yes' },
      });
      // And the voice call is recorded as having continued, not ended on a screen.
      expect(await queries.getContinuationOf(voice)).toBe(chat);
      expect(await queries.getContinuationOf(chat)).toBeNull();
    });

    it('medium risk is not the safety path', async () => {
      const s = await makeSession('medium', { medium: true });
      await flagEvent(s, 'medium', ['passive ideation']);
      await service.recordClientEnding(s, 'participant_ended');
      expect(await service.getSessionEnding(s)).toMatchObject({ category: 'finished', safetyPath: false });
    });

    it('a recovery call stamped high after a cut of a session with NO risk is not the safety path', async () => {
      const cut = await makeSession('stamp_cut');
      const recovery = await makeSession('stamp_recovery', { high: true });
      await flagEvent(recovery, 'high', ['recovery_continuation']);
      await action(recovery, 'external_api_called', { event: 'voice_resumed_from_text', from: cut });
      expect((await queries.getEndingEvidence(recovery))?.flagIsRecoveryStampOnly).toBe(true);
      await service.recordClientEnding(recovery, 'participant_ended');
      expect(await service.getSessionEnding(recovery)).toMatchObject({ category: 'finished', safetyPath: false });
    });

    it('a recovery call stamped high after a cut of a session that WAS at high risk is', async () => {
      const cut = await makeSession('stamp_cut_high', { high: true });
      await flagEvent(cut, 'high', ['explicit plan']);
      const recovery = await makeSession('stamp_recovery_high', { high: true });
      await flagEvent(recovery, 'high', ['recovery_continuation']);
      await action(recovery, 'external_api_called', { event: 'voice_resumed_from_text', from: cut });
      await service.recordClientEnding(recovery, 'participant_ended');
      expect(await service.getSessionEnding(recovery)).toMatchObject({
        category: 'handed_to_person',
        safetyPath: true,
      });
    });

    it('a recovery call with a real high flag of its own is, whatever the chain says', async () => {
      const recovery = await makeSession('stamp_own', { high: true });
      await flagEvent(recovery, 'high', ['recovery_continuation']);
      await flagEvent(recovery, 'high', ['explicit plan']);
      expect((await queries.getEndingEvidence(recovery))?.flagIsRecoveryStampOnly).toBe(false);
    });

    it('a flag that lands after the end moves the ending onto the safety path', async () => {
      const s = await makeSession('late');
      await service.recordClientEnding(s, 'participant_ended');
      expect(await service.getSessionEnding(s)).toMatchObject({ category: 'finished' });
      await q(`UPDATE therapy_sessions SET crisis_flagged = TRUE, crisis_severity = 'high' WHERE session_id = $1`, [s]);
      await flagEvent(s, 'high', ['explicit plan']);
      expect(await service.getSessionEnding(s)).toMatchObject({ category: 'handed_to_person', safetyPath: true });
    });
  });

  describe('a session with no record', () => {
    it('answers "not recorded", with ended_by as all there is, and never as finished', async () => {
      const s = await makeSession('norecord');
      expect(await service.getSessionEnding(s)).toMatchObject({
        recorded: false,
        category: 'unknown',
        reason: 'not_recorded',
        source: 'derived',
        endedBy: 'user',
        screen: null,
        endedOnGenericMessage: 'unknown',
      });
    });
  });

  describe('counting generic endings', () => {
    it('groups by category, reason, screen and continuation, and labels each group', async () => {
      const since = new Date(Date.now() - 60_000);
      const generic = await makeSession('sum_generic');
      await service.recordClientEnding(generic, 'connection_lost');
      await service.recordEndScreen(generic, 'legacy');
      const honest = await makeSession('sum_honest');
      await service.recordClientEnding(honest, 'connection_lost');
      await service.recordEndScreen(honest, 'honest_paused');
      const silent = await makeSession('sum_silent');
      await service.recordClientEnding(silent, 'connection_lost');
      // Swept, and renamed by the server from what it holds; and the same
      // cause with a participant who was at the screen and reported nothing.
      const swept = await makeSession('sum_swept');
      const present = await makeSession('sum_present');
      for (const id of [swept, present])
        await action(id, 'external_api_called', { event: 'moderation_terminated_session' });
      await service.recordServerEnding(swept, 'abandoned', { endedBy: 'system' });
      await service.recordClientEnding(present, 'connection_lost');
      const demo = await makeSession('sum_demo');
      await q(`UPDATE therapy_sessions SET is_demo = TRUE WHERE session_id = $1`, [demo]);
      await service.recordClientEnding(demo, 'connection_lost');
      await service.recordEndScreen(demo, 'legacy');

      const summary = await service.summarizeEndings(since, new Date(Date.now() + 60_000));
      expect(summary.recorded).toBe(true);
      const mine = (screen: string | null) =>
        summary.groups.find((g) => g.reason === 'connection_lost' && g.screen === screen && !g.continued);
      expect(mine('legacy')).toMatchObject({ endedOnGenericMessage: 'yes' });
      expect(mine('honest_paused')).toMatchObject({ endedOnGenericMessage: 'no' });
      expect(mine(null)).toMatchObject({ endedOnGenericMessage: 'unknown' });
      const cut = (wasSwept: boolean) =>
        summary.groups.find((g) => g.reason === 'vendor_cut_content' && g.screen === null && g.swept === wasSwept);
      expect(cut(true)).toMatchObject({ endedOnGenericMessage: 'no' });
      expect(cut(false)).toMatchObject({ endedOnGenericMessage: 'unknown' });
      // Totals add up, and the demo session is left out of the legacy group.
      const { yes, no, unknown } = summary.endedOnGenericMessage;
      expect(yes + no + unknown).toBe(summary.total);
      expect(yes).toBeGreaterThanOrEqual(1);
      const others = await q(
        `SELECT count(*)::int AS n FROM session_endings se JOIN therapy_sessions ts USING (session_id)
          WHERE se.reason = 'connection_lost' AND se.screen = 'legacy' AND ts.is_demo IS NOT TRUE
            AND NOT EXISTS (SELECT 1 FROM intervention_actions ia WHERE ia.action_details->>'from' = se.session_id)
            AND se.recorded_at >= $1`,
        [since],
      );
      expect(mine('legacy')?.sessions).toBe(others.rows[0].n);
    });
  });
});

describe.skipIf(!LIVE)('opening contract acknowledgements against a scratch Postgres', () => {
  it('records who, when, which wording and its hash; the newest for a version is read back', async () => {
    const version = `${tag}_v1`;
    const { rows } = await q(`SELECT userid FROM users ORDER BY userid LIMIT 1`);
    const userId = rows[0]?.userid as number | undefined;
    expect(userId, 'the scratch database has the seeded initial user').toBeTypeOf('number');
    expect(await contract.getOpeningContractAck(userId!, version)).toBeNull();
    const first = await contract.insertOpeningContractAck({
      userId: userId!,
      contractVersion: version,
      bodyHash: 'a'.repeat(64),
    });
    expect(first.acknowledged_at).toBeInstanceOf(Date);
    expect(await contract.getOpeningContractAck(userId!, version)).toMatchObject({
      user_id: userId,
      contract_version: version,
      body_hash: 'a'.repeat(64),
    });
    // Another wording version is another question.
    expect(await contract.getOpeningContractAck(userId!, `${tag}_v2`)).toBeNull();
  });

  it('an anonymous browser session is recorded with no user', async () => {
    const row = await contract.insertOpeningContractAck({
      userId: null,
      contractVersion: `${tag}_anon`,
      bodyHash: 'b'.repeat(64),
    });
    expect(row.user_id).toBeNull();
  });
});

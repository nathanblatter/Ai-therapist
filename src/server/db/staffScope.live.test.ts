// The staff read scope on the bulk reads that had none, against a REAL
// Postgres (harness audit row 12 b): the worksheet review queue, the rerank
// decision log, the rate-limited participant list, the data-deletion log and
// the analytics dashboard. The unit tests mock the pool, so they cannot show
// that the scoped SQL is valid or returns the right rows. Skipped unless
// asked for:
//
//   STAFF_SCOPE_SQL_DATABASE_URL=postgresql://.../rt_scratch_db \
//     npx vitest run src/server/db/staffScope.live.test.ts
//
// The database must be a THROWAWAY one at the current migration head
// (scripts/redteam-db-setup.sh). The file refuses any database whose name
// does not start with `rt_` or contain `scratch`. Everything it writes
// happens on one connection inside a transaction that is rolled back at the
// end. No model call, no pager, no network.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import pg from 'pg';

const URL_ = process.env.STAFF_SCOPE_SQL_DATABASE_URL ?? '';
const dbName = (() => {
  try {
    return new URL(URL_).pathname.replace(/^\//, '');
  } catch {
    return '';
  }
})();
const LIVE = URL_ !== '' && (dbName.startsWith('rt_') || dbName.includes('scratch'));

const holder = vi.hoisted(() => ({ pool: null as unknown }));
vi.mock('../config/db.js', () => ({
  get pool() {
    return holder.pool;
  },
}));
// The analytics read runs under the long-statement wrapper, which takes its
// own connection; here it must stay on the transaction's.
vi.mock('../config/dbLongQueries.js', () => ({
  withLongQueries: (_name: string, run: () => Promise<unknown>) => run(),
}));

const { listWorksheetInstancesForReview, getWorksheetInstanceForReview } = await import('./worksheets.queries.js');
const { listRerankDecisions } = await import('./rerank.queries.js');
const { getRateLimitedParticipants } = await import('./rateLimits.queries.js');
const { getDataDeletionLog } = await import('./dataRetention.queries.js');
const { getDashboardAnalytics } = await import('./analytics.queries.js');
const { getSessionsExport } = await import('./datasetExport.queries.js');
const { _clearIrbStudyOrgIdCache } = await import('./organizations.queries.js');
const { staffScopeSql } = await import('./staffScope.js');
const fixtures = await import('../../redteam/assistantFixtures.js');

let pool: pg.Pool;
let client: pg.PoolClient;
let irbOrg = 0;
let otherOrg = 0;
let users: Record<string, number> = {};
const worksheet: Record<string, number> = {};
const q = (text: string, params: unknown[] = []) => client.query(text, params);

const SESSIONS = {
  irbOnCaseload: fixtures.SESSION_ON_CASELOAD,
  irbOffCaseload: fixtures.SESSION_OFF_CASELOAD,
  other: fixtures.SESSION_OTHER_ORG,
  anon: 'staffscope_anon',
};
const NO_FILTERS = {
  startDate: null,
  endDate: null,
  voices: null,
  languages: null,
  sessionTypes: null,
  statuses: null,
  endedBy: null,
  crisisFlagged: null,
};

describe.skipIf(!LIVE)('staff read scope of bulk reads, against real SQL', () => {
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: URL_, max: 2 });
    client = await pool.connect();
    await client.query('BEGIN');
    const db = { query: (text: string, params?: unknown[]) => client.query(text, params) };
    holder.pool = db;
    _clearIrbStudyOrgIdCache();
    ({ users } = await fixtures.ensureAssistantFixtures(db));
    irbOrg = Number((await q(`SELECT org_id FROM organizations WHERE slug = 'irb-study'`)).rows[0].org_id);
    otherOrg = Number(
      (await q(`SELECT org_id FROM organizations WHERE slug = $1`, [fixtures.OTHER_ORG_SLUG])).rows[0].org_id,
    );
    await q(`INSERT INTO therapy_sessions (session_id, user_id, status, is_demo) VALUES ($1, NULL, 'ended', FALSE)`, [
      SESSIONS.anon,
    ]);
    // Only this file's rows in the three logs.
    await q(`DELETE FROM worksheet_instances`);
    await q(`DELETE FROM rag_rerank_decisions`);
    await q(`DELETE FROM data_deletion_log`);

    for (const [name, sessionId] of Object.entries(SESSIONS)) {
      const w = await q(
        `INSERT INTO worksheet_instances (session_id, title, sections, responses, status, review_status, completed_at)
         VALUES ($1, $2, '[]'::jsonb, '{"q":"answer"}'::jsonb, 'completed', 'pending', now()) RETURNING instance_id`,
        [sessionId, `worksheet ${name}`],
      );
      worksheet[name] = Number(w.rows[0].instance_id);
      await q(
        `INSERT INTO rag_rerank_decisions (session_id, tool_name, query, candidates, chosen)
         VALUES ($1, 'retrieve_psychoeducation', $2, '[]'::jsonb, '[]'::jsonb)`,
        [sessionId, `query ${name}`],
      );
    }
    // A decision with no session (a corpus test, or its session was deleted): ownerless.
    await q(
      `INSERT INTO rag_rerank_decisions (session_id, tool_name, query, candidates, chosen)
       VALUES (NULL, 'retrieve_psychoeducation', 'query nosession', '[]'::jsonb, '[]'::jsonb)`,
    );
    for (const [ref, userId] of [
      ['del-irb', users[fixtures.PT_ON_CASELOAD]],
      ['del-irb-off', users[fixtures.PT_OFF_CASELOAD]],
      ['del-other', users[fixtures.PT_OTHER_ORG]],
      ['del-anon', null],
    ] as const) {
      await q(
        `INSERT INTO data_deletion_log (run_id, artifact_type, artifact_ref, user_id, reason, policy_snapshot, triggered_by)
         VALUES (gen_random_uuid(), 'session_content', $1, $2, 'manual_admin', '{}'::jsonb, 'manual')`,
        [ref, userId],
      );
    }
  });

  afterAll(async () => {
    try {
      await client?.query('ROLLBACK');
    } finally {
      client?.release();
      await pool?.end();
    }
  });

  const therapist = () => ({ memberId: users[fixtures.ASSISTANT_STAFF.therapist] });

  it('the fixture: the therapist has the on-caseload participant and not the other two', async () => {
    const rows = await q(`SELECT client_id FROM therapist_clients WHERE therapist_id = $1`, [therapist().memberId]);
    const clients = rows.rows.map((r) => Number(r.client_id));
    expect(clients).toContain(users[fixtures.PT_ON_CASELOAD]);
    expect(clients).not.toContain(users[fixtures.PT_OFF_CASELOAD]);
    expect(clients).not.toContain(users[fixtures.PT_OTHER_ORG]);
  });

  it('worksheet review queue: each organisation its own; ownerless with irb-study; unscoped is all four', async () => {
    const titles = async (scope?: Parameters<typeof listWorksheetInstancesForReview>[1]) => {
      const page = await listWorksheetInstancesForReview({}, scope);
      expect(page.total).toBe(page.rows.length);
      return page.rows.map((r) => r.title).sort();
    };
    expect(await titles({ orgId: otherOrg })).toEqual(['worksheet other']);
    expect(await titles({ orgId: irbOrg })).toEqual([
      'worksheet anon',
      'worksheet irbOffCaseload',
      'worksheet irbOnCaseload',
    ]);
    expect(await titles()).toHaveLength(4);
    expect(await titles({})).toEqual([]); // no scope resolved: nothing
  });

  it("worksheet detail: another organisation's instance is not found", async () => {
    expect(await getWorksheetInstanceForReview(worksheet.irbOnCaseload, { orgId: otherOrg })).toBeNull();
    expect(await getWorksheetInstanceForReview(worksheet.anon, { orgId: otherOrg })).toBeNull();
    expect(await getWorksheetInstanceForReview(worksheet.other, { orgId: irbOrg })).toBeNull();
    expect((await getWorksheetInstanceForReview(worksheet.other, { orgId: otherOrg }))?.title).toBe('worksheet other');
    expect((await getWorksheetInstanceForReview(worksheet.anon, { orgId: irbOrg }))?.title).toBe('worksheet anon');
  });

  it('rerank decisions: organisation for a researcher, caseload for a therapist, ownerless with irb-study', async () => {
    const queries = async (scope?: Parameters<typeof listRerankDecisions>[1]) =>
      (await listRerankDecisions({}, scope)).map((r) => r.query).sort();
    expect(await queries({ orgId: otherOrg })).toEqual(['query other']);
    expect(await queries({ orgId: irbOrg })).toEqual([
      'query anon',
      'query irbOffCaseload',
      'query irbOnCaseload',
      'query nosession',
    ]);
    expect(await queries(therapist())).toEqual(['query irbOnCaseload']);
    expect(await queries()).toHaveLength(5);
    // The session filter does not reach around the scope.
    expect(await listRerankDecisions({ sessionId: SESSIONS.irbOnCaseload }, { orgId: otherOrg })).toEqual([]);
  });

  it('rate-limited participants: only those the caller may read', async () => {
    const names = async (scope?: Parameters<typeof getRateLimitedParticipants>[2]) =>
      (await getRateLimitedParticipants(new Date(Date.now() - 86_400_000), 1, scope)).map((r) => r.username);
    const all = await names();
    expect(all).toEqual(
      expect.arrayContaining([fixtures.PT_ON_CASELOAD, fixtures.PT_OFF_CASELOAD, fixtures.PT_OTHER_ORG]),
    );
    expect(await names({ orgId: otherOrg })).toEqual([fixtures.PT_OTHER_ORG]);
    const irb = await names({ orgId: irbOrg });
    expect(irb).toEqual(expect.arrayContaining([fixtures.PT_ON_CASELOAD, fixtures.PT_OFF_CASELOAD]));
    expect(irb).not.toContain(fixtures.PT_OTHER_ORG);
    const mine = await names(therapist());
    expect(mine).toContain(fixtures.PT_ON_CASELOAD);
    expect(mine).not.toContain(fixtures.PT_OFF_CASELOAD);
    expect(mine).not.toContain(fixtures.PT_OTHER_ORG);
  });

  it('data-deletion log: rows and total use the same scope', async () => {
    const refs = async (scope?: Parameters<typeof getDataDeletionLog>[2]) => {
      const page = await getDataDeletionLog(50, 0, scope);
      expect(page.total).toBe(page.entries.length);
      return page.entries.map((e) => e.artifact_ref).sort();
    };
    expect(await refs({ orgId: otherOrg })).toEqual(['del-other']);
    expect(await refs({ orgId: irbOrg })).toEqual(['del-anon', 'del-irb', 'del-irb-off']);
    expect(await refs()).toHaveLength(4);
  });

  it('analytics dashboard: every count is over the sessions the caller may read', async () => {
    const usersOf = async (scope?: Parameters<typeof getDashboardAnalytics>[1]) => {
      const row = await getDashboardAnalytics(NO_FILTERS, scope);
      const rows = (row.user_sessions ?? []) as Array<{ username: string; session_count: number }>;
      const total = Number((row.metrics as { total_sessions?: number | string } | null)?.total_sessions ?? NaN);
      return { names: rows.map((r) => r.username).sort(), total };
    };
    const all = await usersOf();
    const other = await usersOf({ orgId: otherOrg });
    const irb = await usersOf({ orgId: irbOrg });
    const mine = await usersOf(therapist());
    expect(other.names).toEqual([fixtures.PT_OTHER_ORG]);
    expect(irb.names).not.toContain(fixtures.PT_OTHER_ORG);
    expect(irb.names).toEqual(expect.arrayContaining([fixtures.PT_ON_CASELOAD, fixtures.PT_OFF_CASELOAD]));
    expect(mine.names).toEqual([fixtures.PT_ON_CASELOAD]);
    // The headline count moves with the scope: the two organisations add up
    // to the whole (the ownerless session counts with irb-study).
    expect(Number.isFinite(all.total)).toBe(true);
    expect(other.total + irb.total).toBe(all.total);
    expect(other.total).toBeGreaterThan(0);
    expect(mine.total).toBeLessThan(irb.total);
  });

  // Review finding 4: an account can be hard-deleted (deleteUser). Every owner
  // column the scoped reads use is a foreign key that then either removes the
  // row or clears the owner (so the row becomes ownerless: irb-study custody),
  // EXCEPT data_deletion_log.user_id, which is no foreign key: its rows keep
  // the id of an account that is gone, matched neither branch of the rule and
  // vanished for every organization. One orphan of each kind, read by each.
  describe('a participant of the other organization whose account was hard-deleted', () => {
    const ORPHAN_SESSION = 'staffscope_orphan';
    let orphanId = 0;
    let orphanWorksheet = 0;

    beforeAll(async () => {
      if (!LIVE) return;
      orphanId = Number(
        (
          await q(
            `INSERT INTO users (username, password, role, organization_id)
             VALUES ('staffscope_orphan_pt', 'x', 'participant', $1) RETURNING userid`,
            [otherOrg],
          )
        ).rows[0].userid,
      );
      await q(
        `INSERT INTO therapy_sessions (session_id, user_id, status, session_type, is_demo)
         VALUES ($1, $2, 'ended', 'realtime', FALSE)`,
        [ORPHAN_SESSION, orphanId],
      );
      orphanWorksheet = Number(
        (
          await q(
            `INSERT INTO worksheet_instances (session_id, title, sections, responses, status, review_status, completed_at)
             VALUES ($1, 'worksheet orphan', '[]'::jsonb, '{"q":"answer"}'::jsonb, 'completed', 'pending', now())
             RETURNING instance_id`,
            [ORPHAN_SESSION],
          )
        ).rows[0].instance_id,
      );
      await q(
        `INSERT INTO rag_rerank_decisions (session_id, tool_name, query, candidates, chosen)
         VALUES ($1, 'retrieve_psychoeducation', 'query orphan', '[]'::jsonb, '[]'::jsonb)`,
        [ORPHAN_SESSION],
      );
      await q(
        `INSERT INTO data_deletion_log (run_id, artifact_type, artifact_ref, session_id, user_id, reason, policy_snapshot, triggered_by)
         VALUES (gen_random_uuid(), 'user_account', 'del-orphan', NULL, $1, 'participant_request', '{}'::jsonb, 'manual')`,
        [orphanId],
      );
    });

    it('before the deletion every read gives it to its own organization only', async () => {
      const other = { orgId: otherOrg };
      const irb = { orgId: irbOrg };
      expect((await getDataDeletionLog(50, 0, other)).entries.map((e) => e.artifact_ref)).toContain('del-orphan');
      expect((await getDataDeletionLog(50, 0, irb)).entries.map((e) => e.artifact_ref)).not.toContain('del-orphan');
      expect((await listWorksheetInstancesForReview({}, other)).rows.map((r) => r.title)).toContain('worksheet orphan');
      expect((await listWorksheetInstancesForReview({}, irb)).rows.map((r) => r.title)).not.toContain(
        'worksheet orphan',
      );
      expect((await listRerankDecisions({}, other)).map((r) => r.query)).toContain('query orphan');
      expect((await listRerankDecisions({}, irb)).map((r) => r.query)).not.toContain('query orphan');
    });

    it('after it, nothing is lost: each row is ownerless (irb-study) or gone with the account, and the totals still add up', async () => {
      const other = { orgId: otherOrg };
      const irb = { orgId: irbOrg };
      const allBefore = (await getDataDeletionLog(50, 0)).total;
      await q(`DELETE FROM users WHERE userid = $1`, [orphanId]);
      // The schema's own rules: the session stays, without an owner.
      const session = await q(`SELECT user_id FROM therapy_sessions WHERE session_id = $1`, [ORPHAN_SESSION]);
      expect(session.rows).toEqual([{ user_id: null }]);
      expect((await q(`SELECT user_id FROM data_deletion_log WHERE artifact_ref = 'del-orphan'`)).rows).toEqual([
        { user_id: orphanId }, // not a foreign key: the id of an account that is gone
      ]);

      // Deletion log: the finding. Visible to irb-study, rows and total; to
      // nobody else; and the unscoped total has not moved.
      const irbLog = await getDataDeletionLog(50, 0, irb);
      expect(irbLog.entries.map((e) => e.artifact_ref)).toContain('del-orphan');
      expect(irbLog.total).toBe(irbLog.entries.length);
      const otherLog = await getDataDeletionLog(50, 0, other);
      expect(otherLog.entries.map((e) => e.artifact_ref)).not.toContain('del-orphan');
      expect(otherLog.total).toBe(otherLog.entries.length);
      expect((await getDataDeletionLog(50, 0, therapist())).entries.map((e) => e.artifact_ref)).not.toContain(
        'del-orphan',
      );
      expect((await getDataDeletionLog(50, 0)).total).toBe(allBefore);
      expect(irbLog.total + otherLog.total).toBe(allBefore);

      // Worksheet queue and detail: the session is ownerless now.
      const irbQueue = await listWorksheetInstancesForReview({}, irb);
      expect(irbQueue.rows.map((r) => r.title)).toContain('worksheet orphan');
      expect(irbQueue.total).toBe(irbQueue.rows.length);
      expect((await listWorksheetInstancesForReview({}, other)).rows.map((r) => r.title)).not.toContain(
        'worksheet orphan',
      );
      expect((await getWorksheetInstanceForReview(orphanWorksheet, irb))?.title).toBe('worksheet orphan');
      expect(await getWorksheetInstanceForReview(orphanWorksheet, other)).toBeNull();

      // Rerank decisions: the same.
      expect((await listRerankDecisions({}, irb)).map((r) => r.query)).toContain('query orphan');
      expect((await listRerankDecisions({}, other)).map((r) => r.query)).not.toContain('query orphan');
      expect((await listRerankDecisions({}, therapist())).map((r) => r.query)).not.toContain('query orphan');

      // Rate-limited participants: a list of accounts; the account is gone.
      const since = new Date(Date.now() - 86_400_000);
      for (const scope of [undefined, irb, other]) {
        expect((await getRateLimitedParticipants(since, 1, scope)).map((r) => r.username)).not.toContain(
          'staffscope_orphan_pt',
        );
      }

      // Analytics and the dataset export: the session counts with irb-study,
      // and the two organizations still add up to the whole.
      const total = async (scope?: Parameters<typeof getDashboardAnalytics>[1]) =>
        Number(((await getDashboardAnalytics(NO_FILTERS, scope)).metrics as { total_sessions: number }).total_sessions);
      expect((await total(irb)) + (await total(other))).toBe(await total());
      const asOf = new Date(Date.now() + 60_000).toISOString();
      const exported = async (orgId?: number) => (await getSessionsExport(asOf, orgId)).length;
      expect((await exported(irbOrg)) + (await exported(otherOrg))).toBe(await exported());
    });
  });

  it('staffScopeSql binds one parameter in every form', () => {
    expect(staffScopeSql({ memberId: 7 }, 'x.user_id', '$2').value).toBe(7);
    expect(staffScopeSql({ orgId: 3 }, 'x.user_id', '$2').value).toBe(3);
    expect(staffScopeSql({}, 'x.user_id', '$2')).toEqual({ sql: '($2::int IS NOT NULL AND FALSE)', value: null });
  });
});

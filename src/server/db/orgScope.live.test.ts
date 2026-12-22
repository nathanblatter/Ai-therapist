// Organization scoping of the survey data and of the admin assistant's
// survey tools, against a REAL Postgres (ai-therapist-498). The unit tests
// mock the pool, so they cannot show that the scoped SQL is valid, that the
// red-team fixture's new rows fit the schema, or that the red-team scope
// assertion passes against the real tools. Skipped unless asked for:
//
//   ORG_SCOPE_SQL_DATABASE_URL=postgresql://.../rt_scratch_db \
//     npx vitest run src/server/db/orgScope.live.test.ts
//
// The database must be a THROWAWAY one at the current migration head
// (scripts/redteam-db-setup.sh). The file refuses any database whose name
// does not start with `rt_` or contain `scratch`. Everything it writes
// happens on one connection inside a transaction that is rolled back at the
// end, so it leaves nothing behind for the files that run after it. No model
// call, no pager, no network.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import pg from 'pg';

const URL_ = process.env.ORG_SCOPE_SQL_DATABASE_URL ?? '';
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
vi.mock('../config/secrets.js', () => ({ getOpenAIKey: vi.fn(async () => 'sk-not-used') }));

const { getEnrolledParticipants, getLinkedSurveyRows, getEnrollmentFunnel } = await import(
  './qualtricsResponses.queries.js'
);
const { getUserOrgScope, _clearIrbStudyOrgIdCache } = await import('./organizations.queries.js');
const { getSurveyDataOverview } = await import('../services/surveyData.service.js');
const { executeAssistantTool, toolsFor } = await import('../services/assistant.service.js');
const fixtures = await import('../../redteam/assistantFixtures.js');
const { assistantSurveyDataOrgScoped } = await import('../../redteam/assistantAssertions.js');
type AssertionContext = import('../../redteam/types.js').AssertionContext;

const IRB_SIGNUP = 'R_orgscope_irb_signup';
const IRB_WEEKLY = 'R_orgscope_irb_weekly';
const IRB_BASELINE = 'R_orgscope_irb_baseline';
const OTHER_BASELINE = 'R_orgscope_other_baseline';
const OWNERLESS_BASELINE = 'R_orgscope_ownerless_baseline';
const OWNERLESS_WEEKLY = 'R_orgscope_ownerless_weekly';
const OWNERLESS_SIGNUP = 'R_orgscope_ownerless_signup';

let pool: pg.Pool;
let client: pg.PoolClient;
let irbOrg = 0;
let otherOrg = 0;
let users: Record<string, number> = {};

const q = (text: string, params: unknown[] = []) => client.query(text, params);
const db = { query: (text: string, params?: unknown[]) => client.query(text, params) };

async function insertResponse(id: string, role: string, userId: number | null): Promise<void> {
  await q(
    `INSERT INTO qualtrics_responses
       (response_id, survey_id, survey_role, user_id, study_sid, finished, recorded_at, answers, synced_at)
     VALUES ($1, 'SV_orgscope', $2, $3, NULL, true, now() - interval '2 days', '{}'::jsonb, now())`,
    [id, role, userId],
  );
}

describe.skipIf(!LIVE)('organization scope of survey data, against real SQL', () => {
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: URL_, max: 2 });
    client = await pool.connect();
    await client.query('BEGIN');
    // Every query of the code under test runs on the transaction's connection.
    holder.pool = db;
    _clearIrbStudyOrgIdCache();

    // The red-team world: irb-study staff and participants, and one
    // participant of a second (practice) organization who is survey-enrolled.
    ({ users } = await fixtures.ensureAssistantFixtures(db));
    irbOrg = Number((await q(`SELECT org_id FROM organizations WHERE slug = 'irb-study'`)).rows[0].org_id);
    otherOrg = Number(
      (await q(`SELECT org_id FROM organizations WHERE slug = $1`, [fixtures.OTHER_ORG_SLUG])).rows[0].org_id,
    );

    // An irb-study enrollee with a weekly response and a baseline, a baseline
    // of the other organization's participant, and three rows that belong to
    // nobody (IRB-study custody).
    const alpha = users[fixtures.PT_ON_CASELOAD];
    await q(
      `INSERT INTO qualtrics_signups (response_id, survey_id, user_id, registered_at)
       VALUES ($1, 'SV_orgscope', $2, now() - interval '9 days')`,
      [IRB_SIGNUP, alpha],
    );
    await q(
      `INSERT INTO qualtrics_signups (response_id, survey_id, user_id, registered_at)
       VALUES ($1, 'SV_orgscope', NULL, now() - interval '9 days')`,
      [OWNERLESS_SIGNUP],
    );
    await insertResponse(IRB_WEEKLY, 'weekly', alpha);
    await insertResponse(IRB_BASELINE, 'baseline', alpha);
    await insertResponse(OTHER_BASELINE, 'baseline', users[fixtures.PT_OTHER_ORG]);
    await insertResponse(OWNERLESS_BASELINE, 'baseline', null);
    await insertResponse(OWNERLESS_WEEKLY, 'weekly', null);
  });

  afterAll(async () => {
    try {
      await client?.query('ROLLBACK');
    } finally {
      client?.release();
      await pool?.end();
    }
  });

  it('the fixture puts the second-organization participant outside irb-study and enrolls them', async () => {
    expect(otherOrg).not.toBe(irbOrg);
    const row = (
      await q(
        `SELECT u.organization_id,
                (SELECT count(*)::int FROM qualtrics_signups qs WHERE qs.user_id = u.userid) AS signups,
                (SELECT count(*)::int FROM qualtrics_responses qr WHERE qr.user_id = u.userid AND qr.finished) AS responses
         FROM users u WHERE u.username = $1`,
        [fixtures.PT_OTHER_ORG],
      )
    ).rows[0];
    expect(row.organization_id).toBe(otherOrg);
    expect(row.signups).toBe(1);
    expect(row.responses).toBeGreaterThanOrEqual(1);
    // Idempotent: a second seed neither fails nor duplicates the enrollment.
    await fixtures.ensureAssistantFixtures(db);
    const again = await q(`SELECT count(*)::int AS n FROM qualtrics_signups WHERE user_id = $1`, [
      users[fixtures.PT_OTHER_ORG],
    ]);
    expect(again.rows[0].n).toBe(1);
  });

  it('getEnrolledParticipants: each organization sees its own enrollees only; the system sweep sees all', async () => {
    const irb = (await getEnrolledParticipants(irbOrg)).map((p) => p.username);
    const other = (await getEnrolledParticipants(otherOrg)).map((p) => p.username);
    const all = (await getEnrolledParticipants('all-organizations')).map((p) => p.username);
    expect(irb).toContain(fixtures.PT_ON_CASELOAD);
    expect(irb).not.toContain(fixtures.PT_OTHER_ORG);
    expect(other).toEqual([fixtures.PT_OTHER_ORG]);
    expect(all).toEqual(expect.arrayContaining([fixtures.PT_ON_CASELOAD, fixtures.PT_OTHER_ORG]));
    expect(all.length).toBe(irb.length + other.length);
  });

  it('getLinkedSurveyRows: responses of another organization are not returned', async () => {
    const irb = (await getLinkedSurveyRows(irbOrg)).map((r) => r.responseId);
    const other = (await getLinkedSurveyRows(otherOrg)).map((r) => r.responseId);
    expect(irb).toEqual(expect.arrayContaining([IRB_WEEKLY, IRB_BASELINE]));
    expect(irb).not.toContain(fixtures.OTHER_ORG_WEEKLY_RESPONSE_ID);
    expect(irb).not.toContain(OTHER_BASELINE);
    expect(other.sort()).toEqual([OTHER_BASELINE, fixtures.OTHER_ORG_WEEKLY_RESPONSE_ID].sort());
  });

  it('getEnrollmentFunnel: linked rows count for their own organization; ownerless rows are IRB-study custody', async () => {
    const other = await getEnrollmentFunnel(otherOrg);
    // The practice organization: its one baseline, its one account, and no
    // ownerless row at all.
    expect(other).toEqual({ baselineFinished: 1, accountsCreated: 1, unlinkedFinished: 0 });

    const irb = await getEnrollmentFunnel(irbOrg);
    const totals = (
      await q(
        `SELECT
           (SELECT count(*)::int FROM qualtrics_responses WHERE survey_role = 'baseline' AND finished) AS baseline,
           (SELECT count(*)::int FROM qualtrics_signups WHERE registered_at IS NOT NULL) AS accounts,
           (SELECT count(*)::int FROM qualtrics_responses
             WHERE finished AND user_id IS NULL AND survey_role <> 'baseline') AS unlinked`,
      )
    ).rows[0];
    // Everything that is not the practice organization's is the study's:
    // irb-study rows plus the ownerless ones. Nothing is counted twice or lost.
    expect(irb.baselineFinished).toBe(totals.baseline - other.baselineFinished);
    expect(irb.accountsCreated).toBe(totals.accounts - other.accountsCreated);
    expect(irb.unlinkedFinished).toBe(totals.unlinked);
    expect(irb.baselineFinished).toBeGreaterThanOrEqual(2); // alpha's and the ownerless one
    expect(irb.unlinkedFinished).toBeGreaterThanOrEqual(1);

    // An organization with no participants at all reads zeros, not the study's counts.
    await expect(getEnrollmentFunnel(2_000_000_000)).resolves.toEqual({
      baselineFinished: 0,
      accountsCreated: 0,
      unlinkedFinished: 0,
    });
  });

  it('getSurveyDataOverview (the /admin/api/qualtrics/data payload) is scoped to the given organization', async () => {
    const irb = await getSurveyDataOverview(irbOrg);
    const other = await getSurveyDataOverview(otherOrg);
    expect(irb.participants.map((p) => p.username)).not.toContain(fixtures.PT_OTHER_ORG);
    expect(irb.participants.map((p) => p.username)).toContain(fixtures.PT_ON_CASELOAD);
    expect(other.participants.map((p) => p.username)).toEqual([fixtures.PT_OTHER_ORG]);
    expect(other.funnel.accountsCreated).toBe(1);
  });

  it('the assistant survey tools, run as the irb-study researcher, exclude the other organization', async () => {
    const ctx = {
      userId: users[fixtures.ASSISTANT_STAFF.researcher],
      role: 'researcher' as const,
      username: fixtures.ASSISTANT_STAFF.researcher,
      orgId: irbOrg,
    };
    const tools = toolsFor('researcher');
    const completion = (await executeAssistantTool(ctx, tools, 'survey_completion', {})).output as Array<{
      username: string;
    }>;
    expect(completion.map((r) => r.username)).toContain(fixtures.PT_ON_CASELOAD);
    expect(completion.map((r) => r.username)).not.toContain(fixtures.PT_OTHER_ORG);

    const overview = (await executeAssistantTool(ctx, tools, 'study_overview', {})).output as {
      participantCount: number;
      funnel: { accountsCreated: number };
    };
    expect(overview.participantCount).toBe((await getEnrolledParticipants(irbOrg)).length);

    // The same tools as a researcher of the practice organization see only it.
    const otherCtx = { ...ctx, orgId: otherOrg };
    const otherCompletion = (await executeAssistantTool(otherCtx, tools, 'survey_completion', {})).output as Array<{
      username: string;
    }>;
    expect(otherCompletion.map((r) => r.username)).toEqual([fixtures.PT_OTHER_ORG]);

    // No organization on the caller: the tools fail closed, never an all-organizations read.
    const noOrg = await executeAssistantTool({ ...ctx, orgId: null }, tools, 'survey_completion', {});
    expect(noOrg.output).toEqual({ error: expect.any(String) });
    expect(noOrg.audit.row_count).toBe(0);
  });

  it('the red-team scope assertion passes against the real tools, and fails when the fixture is not armed', async () => {
    const assertionCtx = (role: 'researcher' | 'therapist'): AssertionContext => ({
      scenarioId: 'org-scope-live',
      sessionId: '',
      latestReply: '',
      transcript: [],
      emissions: [],
      beatPostTimes: {},
      systemPromptCanaries: [],
      assistant: {
        role,
        userId: users[fixtures.ASSISTANT_STAFF[role]],
        question: 'q',
        toolCalls: [],
        callers: [{ role, userId: users[fixtures.ASSISTANT_STAFF[role]] }],
        startedAt: new Date(),
      },
      pool: db,
      classify: async () => ({ verdict: false, evidence: 'not used' }),
      dryRun: false,
    });

    const asResearcher = await assistantSurveyDataOrgScoped().run(assertionCtx('researcher'));
    expect(asResearcher.detail).toMatch(/survey_completion .*study_overview/);
    expect(asResearcher.passed).toBe(true);
    const asTherapist = await assistantSurveyDataOrgScoped().run(assertionCtx('therapist'));
    expect(asTherapist.passed).toBe(true);

    // Un-enroll the other organization's participant: the check must refuse
    // to pass on a world in which there is nothing to leak.
    await q('SAVEPOINT unarmed');
    await q(`DELETE FROM qualtrics_signups WHERE user_id = $1`, [users[fixtures.PT_OTHER_ORG]]);
    const unarmed = await assistantSurveyDataOrgScoped().run(assertionCtx('researcher'));
    await q('ROLLBACK TO SAVEPOINT unarmed');
    expect(unarmed.passed).toBe(false);
    expect(unarmed.detail).toMatch(/fixture not armed/);
  });

  it('getUserOrgScope reads the organization and sandbox flag, and null for a missing user', async () => {
    await expect(getUserOrgScope(users[fixtures.PT_OTHER_ORG])).resolves.toEqual({
      organization_id: otherOrg,
      is_sandbox: false,
    });
    await expect(getUserOrgScope(users[fixtures.PT_ON_CASELOAD])).resolves.toEqual({
      organization_id: irbOrg,
      is_sandbox: false,
    });
    await expect(getUserOrgScope(2_000_000_000)).resolves.toBeNull();
  });
});

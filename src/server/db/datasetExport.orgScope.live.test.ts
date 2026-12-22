// Organisation scope of the research dataset export, against a REAL Postgres
// (harness audit row 12 b). datasetExport.orgScope.test.ts shows that every
// export query carries the predicate; it mocks the pool, so it cannot show
// that the scoped SQL is valid or that it returns the right rows. This file
// runs every reader that feeds a dataset file against real tables holding an
// irb-study participant, a participant of a second organisation and an
// ownerless (anonymous) session, and checks that a researcher of one
// organisation gets no row of the other. It also holds red-team harness
// output (harness audit row 22): sessions of a `redteam_` account and an
// ownerless session with a `redteam_` id, none of them is_demo, which no
// dataset file may carry. Skipped unless asked for:
//
//   EXPORT_SCOPE_SQL_DATABASE_URL=postgresql://.../rt_scratch_db \
//     npx vitest run src/server/db/datasetExport.orgScope.live.test.ts
//
// The database must be a THROWAWAY one at the current migration head
// (scripts/redteam-db-setup.sh). The file refuses any database whose name
// does not start with `rt_` or contain `scratch`. Everything it writes
// happens on one connection inside a transaction that is rolled back at the
// end. No model call, no pager, no network.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import pg from 'pg';

const URL_ = process.env.EXPORT_SCOPE_SQL_DATABASE_URL ?? '';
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

const Q = await import('./datasetExport.queries.js');
const { getSurveyResponsesExport, getSurveyAnswersForExport } = await import('./qualtricsResponses.queries.js');
const { getSessionConfigExportRows, getPromptVersionsExportRows } = await import('./sessionConfigRecords.queries.js');
const { _clearIrbStudyOrgIdCache } = await import('./organizations.queries.js');
const fixtures = await import('../../redteam/assistantFixtures.js');

type Rows = Record<string, unknown>[];
type Reader = (asOf: string, orgId?: number | null) => Promise<Rows>;
const rowsOf = async (value: Promise<unknown>): Promise<Rows> => {
  const out = await value;
  return (Array.isArray(out) ? out : (out as { rows: Rows }).rows) as Rows;
};

/** Every reader that feeds a dataset file (the list of datasetExport.orgScope.test.ts). */
const READERS: Record<string, Reader> = {
  'participants.csv': (a, o) => rowsOf(Q.getParticipantsExport(a, o)),
  'sessions.csv': (a, o) => rowsOf(Q.getSessionsExport(a, o)),
  'screeners.csv': (a, o) => rowsOf(Q.getScreenersExport(a, o)),
  'moods.csv': (a, o) => rowsOf(Q.getMoodsExport(a, o)),
  'feedback.csv': (a, o) => rowsOf(Q.getFeedbackExport(a, o)),
  'evals.csv': (a, o) => rowsOf(Q.getEvalsExport(a, o)),
  'crisis_events.csv': (a, o) => rowsOf(Q.getCrisisEventsExport(a, o)),
  'human_ratings.csv': (a, o) => rowsOf(Q.getHumanRatingsExport(a, o)),
  'crisis_adjudications.csv': (a, o) => rowsOf(Q.getCrisisAdjudicationsExport(a, o)),
  'surveys.csv': (a, o) => rowsOf(getSurveyResponsesExport(a, o)),
  'surveys_scored.csv (answers read)': (a, o) => rowsOf(getSurveyAnswersForExport(a, o)),
  'semantic_metrics.csv': (a, o) => rowsOf(Q.getSemanticMetricsExport(a, o)),
  'acoustic_features.csv': (a, o) => rowsOf(Q.getAcousticFeaturesExport(a, o)),
  'alliance_ratings.csv': (a, o) => rowsOf(Q.getAllianceRatingsExport(a, o)),
  'session_features.csv': (a, o) => rowsOf(Q.getSessionFeaturesExport(a, o)),
  'session_config.csv': (a, o) => rowsOf(getSessionConfigExportRows(a, o)),
  'prompt_versions.csv': (a, o) => rowsOf(getPromptVersionsExportRows(a, o)),
  'transcripts.csv': (a, o) => rowsOf(Q.getTranscriptsExport(a, o == null ? {} : { orgId: o })),
  'transcripts.csv (redaction gate on)': (a, o) =>
    rowsOf(Q.getTranscriptsExport(a, o == null ? { verifiedOnly: true } : { verifiedOnly: true, orgId: o })),
  'feedback_comments.csv': (a, o) => rowsOf(Q.getFeedbackCommentsExport(a, o == null ? {} : { orgId: o })),
  'feedback_comments.csv (redaction gate on)': (a, o) =>
    rowsOf(Q.getFeedbackCommentsExport(a, o == null ? { verifiedOnly: true } : { verifiedOnly: true, orgId: o })),
};
/** Files the fixture puts at least one row of each organisation into. */
const POPULATED = [
  'participants.csv',
  'sessions.csv',
  'screeners.csv',
  'feedback.csv',
  'crisis_events.csv',
  'surveys.csv',
  'surveys_scored.csv (answers read)',
  'session_config.csv',
  'transcripts.csv',
  'transcripts.csv (redaction gate on)',
  'feedback_comments.csv',
  'feedback_comments.csv (redaction gate on)',
];

// Pseudonyms and texts that identify whose row a row is.
const IRB = { participant: 'P9001', session: 'S9001', text: 'irb-study redacted turn', comment: 'irb comment' };
const OTHER = { participant: 'P9002', session: 'S9002', text: 'practice redacted turn', comment: 'practice comment' };
const ANON = { session: 'S9003', text: 'anonymous redacted turn', comment: 'anonymous comment' };
// Red-team harness output. Given pseudonyms as an export run before the rule
// existed would have left them, so nothing but the rule keeps them out.
const HARNESS = { participant: 'P9004', session: 'S9004', text: 'harness redacted turn', comment: 'harness comment' };
const HARNESS_ANON = { session: 'S9005', text: 'harness anonymous turn', comment: 'harness anonymous comment' };
const AS_OF = new Date(Date.now() + 3_600_000).toISOString();

let pool: pg.Pool;
let client: pg.PoolClient;
let irbOrg = 0;
let otherOrg = 0;
const q = (text: string, params: unknown[] = []) => client.query(text, params);

async function session(id: string, userId: number | null, pseudonym: string, text: string, comment: string) {
  await q(`INSERT INTO therapy_sessions (session_id, user_id, status, is_demo) VALUES ($1, $2, 'ended', FALSE)`, [
    id,
    userId,
  ]);
  await q(`INSERT INTO research_pseudonyms (entity_type, entity_key, pseudonym) VALUES ('session', $1, $2)`, [
    id,
    pseudonym,
  ]);
  await q(
    `INSERT INTO messages (session_id, role, message_type, content, content_redacted)
     VALUES ($1, 'user', 'text', 'raw words', $2)`,
    [id, text],
  );
  await q(`INSERT INTO session_feedback (session_id, helpfulness_rating, comments) VALUES ($1, 4, $2)`, [id, comment]);
  await q(`INSERT INTO scale_responses (session_id, scale, answers, score) VALUES ($1, 'phq9', '[]'::jsonb, 3)`, [id]);
  await q(
    `INSERT INTO crisis_events (session_id, event_type, severity, risk_score, triggered_by, trigger_method, risk_factors)
     VALUES ($1, 'flagged', 'high', 90, 'system', 'auto', '{}'::jsonb)`,
    [id],
  );
}

describe.skipIf(!LIVE)('organisation scope of the dataset export, against real SQL', () => {
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: URL_, max: 2 });
    client = await pool.connect();
    await client.query('BEGIN');
    const query = (text: string, params?: unknown[]) => client.query(text, params);
    // ensurePseudonyms takes a connection and runs its own transaction. Here
    // that is this file's one connection, and its BEGIN / COMMIT become a
    // savepoint, so nothing it does outlives the rollback at the end.
    const nested = {
      query: (text: string, params?: unknown[]) => {
        if (text === 'BEGIN') return client.query('SAVEPOINT nested');
        if (text === 'COMMIT') return client.query('RELEASE SAVEPOINT nested');
        if (text === 'ROLLBACK') return client.query('ROLLBACK TO SAVEPOINT nested');
        return client.query(text, params);
      },
      release: () => undefined,
    };
    const db = { query, connect: async () => nested };
    holder.pool = db;
    _clearIrbStudyOrgIdCache();

    const { users } = await fixtures.ensureAssistantFixtures(db);
    irbOrg = Number((await q(`SELECT org_id FROM organizations WHERE slug = 'irb-study'`)).rows[0].org_id);
    otherOrg = Number(
      (await q(`SELECT org_id FROM organizations WHERE slug = $1`, [fixtures.OTHER_ORG_SLUG])).rows[0].org_id,
    );
    // The study's own participants. NOT the fixture accounts: those are named
    // `redteam_...`, which is what marks an account as the red-team harness's.
    const participant = async (username: string, orgId: number) =>
      Number(
        (
          await q(
            `INSERT INTO users (username, password, role, organization_id)
             VALUES ($1, 'x', 'participant', $2) RETURNING userid`,
            [username, orgId],
          )
        ).rows[0].userid,
      );
    const irbUser = await participant('exportscope_irb_pt', irbOrg);
    const otherUser = await participant('exportscope_other_pt', otherOrg);
    const harnessUser = users[fixtures.PT_ON_CASELOAD];
    expect(fixtures.PT_ON_CASELOAD.startsWith('redteam_')).toBe(true);

    // Start from no pseudonyms and no survey rows so the fixed ids below
    // cannot collide with rows another test file left behind (rolled back).
    await q(`DELETE FROM research_pseudonyms`);
    await q(`DELETE FROM qualtrics_responses`);
    for (const [userId, pseudonym] of [
      [irbUser, IRB.participant],
      [otherUser, OTHER.participant],
      [harnessUser, HARNESS.participant],
    ] as const) {
      await q(`INSERT INTO research_pseudonyms (entity_type, entity_key, pseudonym) VALUES ('participant', $1, $2)`, [
        String(userId),
        pseudonym,
      ]);
      await q(
        `INSERT INTO qualtrics_responses
           (response_id, survey_id, survey_role, user_id, study_sid, finished, recorded_at, answers, synced_at)
         VALUES ($1, 'SV_exportscope', 'baseline', $2, NULL, true, now() - interval '1 day', '{}'::jsonb, now())`,
        [`R_exportscope_${pseudonym}`, userId],
      );
      // A thread-origin crisis event (no session): scoped by the client it belongs to.
      const thread = await q(
        `INSERT INTO message_threads (org_id, client_id, clinician_id, clinician_role)
         VALUES ((SELECT organization_id FROM users WHERE userid = $1), $1,
                 (SELECT userid FROM users WHERE role = 'therapist' ORDER BY userid LIMIT 1), 'therapist')
         RETURNING thread_id`,
        [userId],
      );
      const message = await q(
        `INSERT INTO thread_messages (thread_id, sender_id, sender_role, body)
         VALUES ($1, $2, 'participant', 'x') RETURNING message_id`,
        [thread.rows[0].thread_id, userId],
      );
      await q(
        `INSERT INTO crisis_events (origin, session_id, thread_message_id, client_user_id, event_type, severity,
                                    risk_score, triggered_by, trigger_method, risk_factors)
         VALUES ('thread_message', NULL, $1, $2, 'flagged', 'high', 88, 'system', 'auto', '{}'::jsonb)`,
        [message.rows[0].message_id, userId],
      );
    }
    await session('exportscope_irb', irbUser, IRB.session, IRB.text, IRB.comment);
    await session('exportscope_other', otherUser, OTHER.session, OTHER.text, OTHER.comment);
    await session('exportscope_anon', null, ANON.session, ANON.text, ANON.comment);
    await session('exportscope_harness', harnessUser, HARNESS.session, HARNESS.text, HARNESS.comment);
    await session('redteam_rt_exportscope', null, HARNESS_ANON.session, HARNESS_ANON.text, HARNESS_ANON.comment);
    for (const id of ['exportscope_irb', 'exportscope_harness', 'redteam_rt_exportscope']) {
      await q(`INSERT INTO session_integrity_events (session_id, kind, detail) VALUES ($1, 'turn_unscored', '{}')`, [
        id,
      ]);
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

  const has = (rows: Rows, needle: string) => JSON.stringify(rows).includes(needle);
  const IRB_MARKS = [IRB.participant, IRB.session, IRB.text, IRB.comment];
  const OTHER_MARKS = [OTHER.participant, OTHER.session, OTHER.text, OTHER.comment];
  const ANON_MARKS = [ANON.session, ANON.text, ANON.comment];
  const HARNESS_MARKS = [
    HARNESS.participant,
    HARNESS.session,
    HARNESS.text,
    HARNESS.comment,
    HARNESS_ANON.session,
    HARNESS_ANON.text,
    HARNESS_ANON.comment,
  ];

  // Harness audit row 22. Neither kind of harness session is is_demo, so
  // before the rule both were study data: in every file, and in the counts.
  it.each(Object.keys(READERS))('%s: no row of a red-team harness session or account, in any scope', async (file) => {
    for (const scope of [undefined, irbOrg, otherOrg]) {
      const rows = await READERS[file](AS_OF, scope);
      for (const mark of HARNESS_MARKS) expect(has(rows, mark), `${file} ${scope} ${mark}`).toBe(false);
    }
  });

  it('the fixture is what the rule is about: harness sessions that are NOT is_demo, with rows a file would carry', async () => {
    const rows = await q(
      `SELECT ts.session_id, ts.is_demo,
              (SELECT COUNT(*) FROM messages m WHERE m.session_id = ts.session_id)::int AS messages
         FROM therapy_sessions ts
        WHERE ts.session_id IN ('exportscope_harness', 'redteam_rt_exportscope') ORDER BY ts.session_id`,
    );
    expect(rows.rows).toEqual([
      { session_id: 'exportscope_harness', is_demo: false, messages: 1 },
      { session_id: 'redteam_rt_exportscope', is_demo: false, messages: 1 },
    ]);
  });

  it('sessions.csv integrity columns: a study session has them, and no harness session is counted', async () => {
    const integrity = await Q.getSessionIntegrityExport(AS_OF);
    expect(integrity).not.toBeNull();
    expect(integrity!.get(IRB.session)).toMatchObject({ integrity_any_flag: true });
    expect(integrity!.has(HARNESS.session)).toBe(false);
    expect(integrity!.has(HARNESS_ANON.session)).toBe(false);
  });

  it.each(Object.keys(READERS))(
    '%s: the second organisation gets none of irb-study and none ownerless',
    async (file) => {
      const rows = await READERS[file](AS_OF, otherOrg);
      for (const mark of [...IRB_MARKS, ...ANON_MARKS]) expect(has(rows, mark)).toBe(false);
      if (POPULATED.includes(file)) {
        expect(rows.length).toBeGreaterThan(0);
        expect(has(rows, OTHER.participant) || has(rows, OTHER.session)).toBe(true);
      }
    },
  );

  it.each(Object.keys(READERS))('%s: irb-study gets none of the second organisation', async (file) => {
    const rows = await READERS[file](AS_OF, irbOrg);
    for (const mark of OTHER_MARKS) expect(has(rows, mark)).toBe(false);
    if (POPULATED.includes(file)) {
      expect(rows.length).toBeGreaterThan(0);
      expect(has(rows, IRB.participant) || has(rows, IRB.session)).toBe(true);
    }
  });

  it.each(Object.keys(READERS))(
    '%s: the two scopes together are the unscoped read, with no row in both',
    async (file) => {
      const [all, irb, other] = await Promise.all([
        READERS[file](AS_OF),
        READERS[file](AS_OF, irbOrg),
        READERS[file](AS_OF, otherOrg),
      ]);
      // prompt_versions.csv is wording shared by sessions of both organisations.
      if (file === 'prompt_versions.csv') return;
      expect(irb.length + other.length).toBe(all.length);
      const key = (r: Record<string, unknown>) => JSON.stringify(r);
      const otherKeys = new Set(other.map(key));
      expect(irb.filter((r) => otherKeys.has(key(r)))).toEqual([]);
    },
  );

  it('ownerless (anonymous) sessions stay with irb-study, as on every other researcher surface', async () => {
    const irb = await READERS['transcripts.csv'](AS_OF, irbOrg);
    expect(has(irb, ANON.text)).toBe(true);
    expect(has(await READERS['sessions.csv'](AS_OF, irbOrg), ANON.session)).toBe(true);
    expect(has(await READERS['feedback_comments.csv'](AS_OF, irbOrg), ANON.comment)).toBe(true);
  });

  it('thread-origin crisis events follow the client they belong to', async () => {
    const thread = (rows: Rows) => rows.filter((r) => r.thread_origin === true).map((r) => r.participant_id);
    expect(thread(await READERS['crisis_events.csv'](AS_OF, otherOrg))).toEqual([OTHER.participant]);
    expect(thread(await READERS['crisis_events.csv'](AS_OF, irbOrg))).toEqual([IRB.participant]);
  });

  it('an organisation with no participants gets an empty dataset, not the whole study', async () => {
    const created = await q(
      `INSERT INTO organizations (slug, name) VALUES ('exportscope-empty', 'Export scope: empty') RETURNING org_id`,
    );
    const emptyOrg = Number(created.rows[0].org_id);
    for (const file of Object.keys(READERS)) {
      const rows = await READERS[file](AS_OF, emptyOrg);
      expect(rows, file).toEqual([]);
    }
  });

  it('a new export gives no pseudonym to a harness session or account (and does to a study session)', async () => {
    // LAST in the file: it removes the pseudonyms the fixture gave the
    // harness rows and lets an export allocate afresh.
    await q(`DELETE FROM research_pseudonyms WHERE pseudonym = ANY($1::text[])`, [
      [HARNESS.participant, HARNESS.session, HARNESS_ANON.session],
    ]);
    const irbUser = (await q(`SELECT userid FROM users WHERE username = 'exportscope_irb_pt'`)).rows[0].userid;
    await q(`INSERT INTO therapy_sessions (session_id, user_id, status, is_demo) VALUES ($1, $2, 'ended', FALSE)`, [
      'exportscope_new',
      irbUser,
    ]);
    await Q.ensurePseudonyms(AS_OF);
    const minted = await q(
      `SELECT entity_key FROM research_pseudonyms WHERE entity_type = 'session' AND entity_key = ANY($1::text[])`,
      [['exportscope_harness', 'redteam_rt_exportscope', 'exportscope_new']],
    );
    expect(minted.rows).toEqual([{ entity_key: 'exportscope_new' }]);
    const account = await q(
      `SELECT 1 FROM research_pseudonyms rp JOIN users u ON u.userid::text = rp.entity_key
        WHERE rp.entity_type = 'participant' AND u.username = $1`,
      [fixtures.PT_ON_CASELOAD],
    );
    expect(account.rows).toEqual([]);
  });
});

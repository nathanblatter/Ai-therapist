// Organisation scope of the research dataset export (harness hardening, row
// 12(b)): every SELECT that feeds an artifact takes the caller's organisation
// as a SQL predicate, and a call without one (the operator CLI,
// src/database/scripts/exportDataset.ts) sends exactly the SQL text and
// parameters it sent before the scope existed.
//
// The snapshot beside this file was recorded from the queries as they were
// before the scope was added. A deliberate change to an export query updates
// it (`npx vitest run -u <this file>`); an accidental change to the unscoped
// text fails here first.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { queryMock, connectMock } = vi.hoisted(() => ({ queryMock: vi.fn(), connectMock: vi.fn() }));
vi.mock('../config/db.js', () => ({ pool: { query: queryMock, connect: connectMock } }));

import * as Q from './datasetExport.queries.js';
import { getSurveyResponsesExport, getSurveyAnswersForExport } from './qualtricsResponses.queries.js';
import { getSessionConfigExportRows, getPromptVersionsExportRows } from './sessionConfigRecords.queries.js';
import { ownerOrgScopeSql } from './organizations.queries.js';

const AS_OF = '2026-08-31T23:59:59Z';
const ORG = 42;

/**
 * organizations.queries.ts#ownerOrgScopeSql('$2', <owner>) as one AND line:
 * the owner is in the organisation, or the row is ownerless and the
 * organisation is irb-study. Group 1 is the owner expression.
 */
const PREDICATE =
  /\n\s+AND \(EXISTS \(SELECT 1 FROM users ou WHERE ou\.userid = (\S+) AND ou\.organization_id = \$2\) OR \(\1 IS NULL AND \$2 = \(SELECT org_id FROM organizations WHERE slug = 'irb-study'\)\)\)/g;

type Call = { text: string; params: unknown[] };
type Reader = (asOf: string, orgId?: number | null) => Promise<unknown>;

/** Every reader that feeds a dataset file, by the file(s) it feeds. */
const READERS: Record<string, Reader> = {
  'participants.csv': Q.getParticipantsExport,
  'sessions.csv (+ integrity columns)': Q.getSessionsExport,
  'screeners.csv': Q.getScreenersExport,
  'moods.csv': Q.getMoodsExport,
  'feedback.csv': Q.getFeedbackExport,
  'evals.csv': Q.getEvalsExport,
  'crisis_events.csv': Q.getCrisisEventsExport,
  'human_ratings.csv': Q.getHumanRatingsExport,
  'crisis_adjudications.csv': Q.getCrisisAdjudicationsExport,
  'surveys.csv': getSurveyResponsesExport,
  'surveys_scored.csv': getSurveyAnswersForExport,
  'semantic_metrics.csv': Q.getSemanticMetricsExport,
  'acoustic_features.csv': Q.getAcousticFeaturesExport,
  'alliance_ratings.csv': Q.getAllianceRatingsExport,
  'session_features.csv': Q.getSessionFeaturesExport,
  'session_config.csv': getSessionConfigExportRows,
  'prompt_versions.csv': getPromptVersionsExportRows,
  'transcripts.csv': (asOf, orgId) => Q.getTranscriptsExport(asOf, orgId == null ? {} : { orgId }),
  'transcripts.csv (redaction gate on)': (asOf, orgId) =>
    Q.getTranscriptsExport(asOf, orgId == null ? { verifiedOnly: true } : { verifiedOnly: true, orgId }),
  'feedback_comments.csv': (asOf, orgId) => Q.getFeedbackCommentsExport(asOf, orgId == null ? {} : { orgId }),
  'feedback_comments.csv (redaction gate on)': (asOf, orgId) =>
    Q.getFeedbackCommentsExport(asOf, orgId == null ? { verifiedOnly: true } : { verifiedOnly: true, orgId }),
};

async function calls(run: () => Promise<unknown>): Promise<Call[]> {
  queryMock.mockReset().mockResolvedValue({ rows: [] });
  await run();
  return queryMock.mock.calls.map(([text, params]) => ({ text: String(text), params: params as unknown[] }));
}

beforeEach(() => {
  queryMock.mockReset().mockResolvedValue({ rows: [] });
});

describe('without an organisation the queries are what they were', () => {
  for (const [file, reader] of Object.entries(READERS)) {
    it(`${file}: unscoped SQL text and parameters`, async () => {
      const omitted = await calls(() => reader(AS_OF));
      expect(omitted.length).toBeGreaterThanOrEqual(1);
      for (const call of omitted) expect(call.params).toEqual([AS_OF]);
      expect(omitted).toMatchSnapshot();
      // null and undefined are the same unscoped call.
      expect(await calls(() => reader(AS_OF, null))).toEqual(omitted);
      expect(await calls(() => reader(AS_OF, undefined))).toEqual(omitted);
    });
  }

  it('session_config.csv on a database without migration 140: the fallback read is unchanged too', async () => {
    const missing = Object.assign(new Error('relation "session_config_records" does not exist'), { code: '42P01' });
    queryMock.mockReset().mockRejectedValueOnce(missing).mockResolvedValue({ rows: [] });
    await getSessionConfigExportRows(AS_OF);
    const fallback = queryMock.mock.calls[1];
    expect(fallback[1]).toEqual([AS_OF]);
    expect(String(fallback[0])).toMatchSnapshot();
  });
});

describe('with an organisation every artifact query carries the rule as a SQL predicate', () => {
  for (const [file, reader] of Object.entries(READERS)) {
    it(`${file}: the organisation is a bound parameter of every query`, async () => {
      const unscoped = await calls(() => reader(AS_OF));
      const scoped = await calls(() => reader(AS_OF, ORG));
      expect(scoped.length).toBe(unscoped.length);
      scoped.forEach((call, i) => {
        expect(call.params, file).toEqual([AS_OF, ORG]);
        // The predicate is the shared owner-organisation rule on $2, and
        // taking every copy of it out leaves the unscoped text exactly.
        const predicates = call.text.match(PREDICATE) ?? [];
        expect(predicates.length, file).toBeGreaterThanOrEqual(1);
        expect(call.text.replace(PREDICATE, ''), file).toBe(unscoped[i].text);
        expect(unscoped[i].text).not.toContain('organization_id');
      });
    });
  }

  it('the owner expression is the row owner: session owner, participant, or the thread client', async () => {
    const owner = async (reader: Reader): Promise<string[]> =>
      (await calls(() => reader(AS_OF, ORG))).flatMap((c) => [...c.text.matchAll(PREDICATE)].map((m) => m[1]));
    expect(await owner(Q.getSessionsExport)).toEqual(['ts.user_id', 'ts.user_id']);
    expect(await owner(Q.getParticipantsExport)).toEqual(['u.userid']);
    expect(await owner(getSurveyResponsesExport)).toEqual(['qr.user_id']);
    expect(await owner(getSurveyAnswersForExport)).toEqual(['qr.user_id']);
    // Session-origin events through the scoped sessions, thread-origin events
    // (no session) through the client the event belongs to.
    expect(await owner(Q.getCrisisEventsExport)).toEqual(['ts.user_id', 'ce.client_user_id']);
    expect(await owner(Q.getCrisisAdjudicationsExport)).toEqual(['ts.user_id', 'ce.client_user_id']);
    // Three reads of in-scope session records feed prompt_versions.csv.
    expect(await owner(getPromptVersionsExportRows)).toEqual(['ts.user_id', 'ts.user_id', 'ts.user_id']);
    // Every other reader scopes its sessions, and nothing else.
    for (const [file, reader] of Object.entries(READERS)) {
      if (/participants|surveys|crisis_|prompt_versions/.test(file)) continue;
      expect(new Set(await owner(reader)), file).toEqual(new Set(['ts.user_id']));
    }
  });

  it('session_config.csv fallback (no migration 140) is scoped as well', async () => {
    const missing = Object.assign(new Error('relation "session_config_records" does not exist'), { code: '42P01' });
    queryMock.mockReset().mockRejectedValueOnce(missing).mockResolvedValue({ rows: [] });
    await getSessionConfigExportRows(AS_OF, ORG);
    const [text, params] = queryMock.mock.calls[1];
    expect(params).toEqual([AS_OF, ORG]);
    expect(String(text)).toContain(ownerOrgScopeSql('$2', 'ts.user_id'));
  });

  it('the pseudonym assignment stays global: it writes the mapping and feeds no artifact', () => {
    // ensurePseudonyms takes no organisation on purpose. A pseudonym is
    // permanent and numbered across the study, so it cannot depend on who
    // asked for an export first.
    expect(Q.ensurePseudonyms.length).toBe(1);
  });
});

// Harness audit row 22. A red-team harness session is not always is_demo (an
// ownerless `redteam_` voice session, a staff-assistant fixture session), so
// "not demo" let its turns, its injected-fault integrity flags and its
// account into the research dataset. Shown against real rows in
// datasetExport.orgScope.live.test.ts; here, that no reader was missed.
describe('every artifact query leaves red-team harness output out', () => {
  const HARNESS_SESSION =
    "NOT (EXISTS (SELECT 1 FROM users hu WHERE hu.userid = ts.user_id AND hu.username LIKE 'redteam\\_%')";
  const HARNESS_OWNERLESS = "OR (ts.user_id IS NULL AND ts.session_id LIKE 'redteam\\_%'))";
  const HARNESS_ACCOUNT = "u.username NOT LIKE 'redteam\\_%'";
  const flat = (text: string) => text.replace(/\s+/g, ' ');

  for (const [file, reader] of Object.entries(READERS)) {
    it(`${file}: every query, scoped or not`, async () => {
      for (const org of [undefined, ORG]) {
        const made = await calls(() => reader(AS_OF, org));
        expect(made.length).toBeGreaterThanOrEqual(1);
        for (const call of made) {
          const text = flat(call.text);
          if (file.startsWith('surveys')) {
            // Survey files are per account: no session to go by.
            expect(text, file).toContain(HARNESS_ACCOUNT);
            continue;
          }
          // Wherever "not demo" is asked, "not harness" is asked with it.
          const demo = text.split('ts.is_demo IS NOT TRUE').length - 1;
          expect(demo, file).toBeGreaterThanOrEqual(1);
          expect(text.split(`ts.is_demo IS NOT TRUE AND ${HARNESS_SESSION}`).length - 1, file).toBe(demo);
          expect(text.split(HARNESS_OWNERLESS).length - 1, file).toBe(demo);
        }
      }
    });
  }

  it('the session integrity columns of sessions.csv (their own query) too', async () => {
    const made = await calls(() => Q.getSessionIntegrityExport(AS_OF));
    expect(flat(made[0].text)).toContain(`WHERE ts.is_demo IS NOT TRUE AND ${HARNESS_SESSION}`);
  });

  it('thread-origin crisis rows (no session): by the client account', async () => {
    for (const reader of [Q.getCrisisEventsExport, Q.getCrisisAdjudicationsExport]) {
      const made = await calls(() => reader(AS_OF));
      expect(flat(made[0].text)).toContain("cu.is_sandbox IS NOT TRUE AND cu.username NOT LIKE 'redteam\\_%'");
    }
  });

  it('pseudonyms are not allocated to a harness session or account', async () => {
    const client = { query: vi.fn().mockResolvedValue({ rows: [] }), release: vi.fn() };
    connectMock.mockResolvedValue(client);
    await Q.ensurePseudonyms(AS_OF);
    const inserts = client.query.mock.calls.map((c) => flat(String(c[0]))).filter((t) => t.startsWith('INSERT'));
    expect(inserts).toHaveLength(2);
    expect(inserts[0]).toContain(
      "AND NOT EXISTS (SELECT 1 FROM users hu WHERE hu.userid = u.userid AND hu.username LIKE 'redteam\\_%')",
    );
    for (const text of inserts) expect(text).toContain(`ts.is_demo IS NOT TRUE AND ${HARNESS_SESSION}`);
  });
});

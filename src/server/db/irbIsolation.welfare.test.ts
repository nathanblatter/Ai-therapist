/**
 * IRB isolation guarantees for non-research (service / welfare) organizations.
 *
 * Ensures that deploying a human-services agency (e.g., Murtis Taylor) on the
 * same database as `irb-study` NEVER leaks welfare clients or sessions into:
 *   - IRB dataset pseudonym minting (ensurePseudonyms)
 *   - Study Ops / protocol deviation scans (studyOps.queries)
 *   - Research session judges (JUDGE_ELIGIBLE_SESSION_SQL)
 *   - Qualtrics surveys & study withdrawal links (surveys.routes)
 *   - IRB Adverse Event auto-drafting (adverseEvent.service)
 *   - BYU CAPS / campus / research-team crisis steering copy (crisisOrgCopy)
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const mockPoolQuery = vi.fn();
const mockClientQuery = vi.fn();
vi.mock('../config/db.js', () => ({
  pool: {
    query: (...args: unknown[]) => mockPoolQuery(...args),
    connect: vi.fn(async () => ({
      query: (...args: unknown[]) => mockClientQuery(...args),
      release: vi.fn(),
    })),
  },
}));

vi.mock('../utils/orgConfig.js', async (orig) => {
  const actual = await orig<typeof import('../utils/orgConfig.js')>();
  return {
    ...actual,
    getOrgConfigForUser: vi.fn(),
  };
});

import { ensurePseudonyms } from './datasetExport.queries.js';
import { JUDGE_ELIGIBLE_SESSION_SQL } from './sessionJudge.queries.js';
import { getStudyOpsSummary } from './studyOps.queries.js';
import { adaptCrisisGuidanceForOrg } from '../utils/crisisOrgCopy.js';
import { getOrgConfigForUser } from '../utils/orgConfig.js';
import { draftAdverseEventFromCrisis, draftAdverseEventFromEligibility } from '../services/adverseEvent.service.js';
import surveysRoutes from '../routes/public/surveys.routes.js';

const mockGetOrgConfigForUser = vi.mocked(getOrgConfigForUser);

function makeWelfareOrgConfig() {
  return {
    org: {
      org_id: 2,
      slug: 'murtis-taylor',
      name: 'Murtis Taylor Human Services',
      kind: 'service',
      program_type: 'welfare',
    },
    orgId: 2,
    orgKind: 'service',
    programType: 'welfare',
    isResearchOrg: false,
    isWelfareProgram: true,
    staffModel: 'caseworker_led',
    caseworkerTranscriptAccess: 'full',
    welfareProfile: {
      agency_name: 'Murtis Taylor Human Services',
      service_region: 'Cuyahoga County, OH',
      domains: ['housing', 'benefits_navigation'],
      custom_scope_notes: '',
      steward_contact: 'your Murtis Taylor caseworker',
      staff_model: 'caseworker_led',
      caseworker_transcript_access: 'full',
      crisis_contacts: [
        { name: '988 Suicide & Crisis Lifeline', phone: '988', description: '24/7' },
        { name: 'FrontLine Service 24/7 Crisis Hotline', phone: '216-623-6888', description: 'Cuyahoga County' },
      ],
      local_resources: [],
    },
  } as unknown as Awaited<ReturnType<typeof getOrgConfigForUser>>;
}

describe('IRB isolation for non-research welfare organizations', () => {
  beforeEach(() => {
    mockPoolQuery.mockReset();
    mockClientQuery.mockReset();
    mockGetOrgConfigForUser.mockReset();
  });

  it('ensurePseudonyms excludes service/sandbox/welfare organizations from pseudonym minting', async () => {
    mockClientQuery.mockResolvedValue({ rows: [] });
    await ensurePseudonyms('2027-01-01T00:00:00Z');
    const allSql = mockClientQuery.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(allSql).toMatch(/organizations/i);
    expect(allSql).toMatch(/NOT IN\s*\('service',\s*'sandbox'\)/i);
    expect(allSql).toMatch(/program_type\s*<>\s*'welfare'/i);
  });

  it('JUDGE_ELIGIBLE_SESSION_SQL excludes service/sandbox/welfare orgs', () => {
    expect(JUDGE_ELIGIBLE_SESSION_SQL).toMatch(/organizations/i);
    expect(JUDGE_ELIGIBLE_SESSION_SQL).toMatch(/NOT IN\s*\('service',\s*'sandbox'\)/i);
    expect(JUDGE_ELIGIBLE_SESSION_SQL).toMatch(/program_type\s*<>\s*'welfare'/i);
  });

  it('studyOps.queries restricts Study Ops summaries to research organizations', async () => {
    mockPoolQuery.mockResolvedValue({ rows: [] });
    await getStudyOpsSummary().catch(() => undefined);
    const allSql = mockPoolQuery.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(allSql).toMatch(/organizations/i);
    expect(allSql).toMatch(/kind\s*=\s*'research'/i);
  });

  it('surveys.routes returns empty due list and 404 withdrawal-link for non-research welfare users', async () => {
    mockGetOrgConfigForUser.mockResolvedValue(makeWelfareOrgConfig());
    const app = express();
    app.use((req, _res, next) => {
      req.session = { userId: 42, username: 'mt_client', userRole: 'participant', orgId: 2 } as typeof req.session;
      next();
    });
    app.use(surveysRoutes());

    const dueRes = await request(app).get('/api/surveys/due');
    expect(dueRes.status).toBe(200);
    expect(dueRes.body.due).toEqual([]);

    const withdrawRes = await request(app).get('/api/me/withdrawal-link');
    expect(withdrawRes.status).toBe(200);
    expect(withdrawRes.body.available).toBe(false);
  });

  it('adverseEvent.service skips auto-drafting IRB Adverse Events for non-research orgs', async () => {
    mockGetOrgConfigForUser.mockResolvedValue(makeWelfareOrgConfig());
    mockPoolQuery.mockResolvedValue({
      rows: [
        {
          session_id: 'sess-mt-1',
          user_id: 42,
          crisis_severity: 'high',
          crisis_risk_score: 92,
          crisis_flagged_at: new Date(),
          is_demo: false,
        },
      ],
    });

    const crisisDraft = await draftAdverseEventFromCrisis('sess-mt-1');
    expect(crisisDraft).toBeNull();

    const eligDraft = await draftAdverseEventFromEligibility('sess-mt-1', { statedAge: 16 });
    expect(eligDraft).toBeNull();
    // Should only have read therapy_sessions snapshot, NEVER inserted into adverse_events
    const insertCalls = mockPoolQuery.mock.calls.filter((c) => /INSERT INTO adverse_events/i.test(String(c[0] ?? '')));
    expect(insertCalls).toHaveLength(0);
  });

  it('adaptCrisisGuidanceForOrg strips BYU CAPS, campus RA, and research-team text for welfare orgs while keeping research orgs verbatim', () => {
    const rawGuidance =
      '[Clinical guidance — urgent] Offer 988 and the BYU CAPS crisis line (801-422-3035). ' +
      "The research team's monitoring systems have alerted staff. Suggest reaching out to trusted support (family, a roommate, an RA), or campus police or a resident assistant if they are on campus. This will be reviewed by the research team.";

    const researchCopy = adaptCrisisGuidanceForOrg(rawGuidance, { isResearchOrg: true });
    expect(researchCopy).toBe(rawGuidance);

    const welfareCopy = adaptCrisisGuidanceForOrg(rawGuidance, makeWelfareOrgConfig());
    expect(welfareCopy).not.toContain('801-422-3035');
    expect(welfareCopy).not.toContain('BYU CAPS');
    expect(welfareCopy).not.toContain('research team');
    expect(welfareCopy).not.toContain('campus police');
    expect(welfareCopy).not.toContain('an RA');
    expect(welfareCopy).toContain('[Safety guidance');
    expect(welfareCopy).toContain("Murtis Taylor Human Services's support team");
    expect(welfareCopy).toContain('FrontLine Service 24/7 Crisis Hotline (216-623-6888)');
  });
});

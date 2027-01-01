import { describe, it, expect } from 'vitest';
import { resolveOrgConfigFromRows } from './orgConfig.js';
import { buildWelfareSystemPrompt, buildWelfareOpeningPreamble } from './welfarePrompt.js';
import {
  adaptCrisisGuidanceForOrg,
  CHAT_SAFETY_PROTOCOL_GUIDANCE,
  THIRD_PARTY_GUIDANCE,
} from '../services/crisisIntervention.service.js';
import {
  getMinorEligibilityMessage,
  getRealtimeMinorGuidance,
  MINOR_ELIGIBILITY_MESSAGE,
} from '../services/minorSafeguard.service.js';
import type { OrganizationRow } from '../db/organizations.queries.js';

const WELFARE_ORG: OrganizationRow = {
  org_id: 7,
  slug: 'murtis-taylor',
  name: 'Murtis Taylor Human Services',
  kind: 'service',
  program_type: 'welfare',
  created_at: '2027-01-01T00:00:00Z',
};

describe('welfare prompts & non-research safety copy', () => {
  const orgCfg = resolveOrgConfigFromRows(WELFARE_ORG, {
    welfare_profile: {
      agency_name: 'Murtis Taylor Human Services',
      service_region: 'Cuyahoga County, Ohio',
      domains: ['housing', 'benefits_navigation', 'senior_services'],
      custom_scope_notes: 'Coordinate with Cuyahoga County JFS for SNAP renewals.',
      steward_contact: 'your Murtis Taylor caseworker',
      crisis_contacts: [
        {
          name: '988 Suicide & Crisis Lifeline',
          phone: '988',
          description: '24/7 crisis support',
        },
        {
          name: 'FrontLine Service 24/7 Crisis Hotline (Cuyahoga County)',
          phone: '216-623-6888',
          description: 'Local Cuyahoga County mental health & mobile crisis team',
        },
      ],
    },
  });

  it('builds a welfare prompt parameterized with agency, region, domains, and full safety boundaries', () => {
    const prompt = buildWelfareSystemPrompt(orgCfg, '988 or 911');
    expect(prompt).toContain('Murtis Taylor Human Services');
    expect(prompt).toContain('Cuyahoga County, Ohio');
    expect(prompt).toContain('Housing & Shelter Stability');
    expect(prompt).toContain('Public Benefits Navigation');
    expect(prompt).toContain('Senior & Older Adult Services');
    expect(prompt).toContain('Coordinate with Cuyahoga County JFS');
    expect(prompt).toContain('lookup_community_resources');
    expect(prompt).toContain('request_caseworker_followup');
    expect(prompt).toContain('FrontLine Service 24/7 Crisis Hotline');
    expect(prompt).toContain('adults 18 and older');
    expect(prompt).toContain('your Murtis Taylor caseworker');
    // Must not contain BYU or IRB research study leakage
    expect(prompt).not.toMatch(/BYU|SONA|PHQ-2|GAD-2|research study/i);
  });

  it('builds a non-clinical opening preamble for welfare orgs', () => {
    const preamble = buildWelfareOpeningPreamble(orgCfg, true);
    expect(preamble).toContain('Murtis Taylor Human Services');
    expect(preamble).toContain('AI case support assistant');
    expect(preamble).toContain('988');
    expect(preamble).not.toMatch(/mental health support assistant|research study/i);
  });

  it('strips BYU CAPS and research-team copy from crisis steers for non-research orgs while keeping 988 and safety steps', () => {
    const adaptedChat = adaptCrisisGuidanceForOrg(CHAT_SAFETY_PROTOCOL_GUIDANCE, orgCfg);
    expect(adaptedChat).toContain('988');
    expect(adaptedChat).toContain('741741');
    expect(adaptedChat).toContain('FrontLine Service 24/7 Crisis Hotline (Cuyahoga County) (216-623-6888)');
    expect(adaptedChat).toContain("Murtis Taylor Human Services's support team");
    expect(adaptedChat).not.toContain('BYU CAPS');
    expect(adaptedChat).not.toContain('801-422-3035');
    expect(adaptedChat).not.toContain('research team');

    const adaptedThirdParty = adaptCrisisGuidanceForOrg(THIRD_PARTY_GUIDANCE, orgCfg);
    expect(adaptedThirdParty).toContain('911');
    expect(adaptedThirdParty).toContain('988');
    expect(adaptedThirdParty).not.toContain('campus police');
    expect(adaptedThirdParty).not.toContain('an RA');
    expect(adaptedThirdParty).not.toContain('research team');

    // Research org stays verbatim
    expect(adaptCrisisGuidanceForOrg(CHAT_SAFETY_PROTOCOL_GUIDANCE, { isResearchOrg: true })).toBe(
      CHAT_SAFETY_PROTOCOL_GUIDANCE,
    );
  });

  it('keeps 18+ minor safeguard active with non-study wording for welfare agencies', () => {
    const msg = getMinorEligibilityMessage({ isResearchOrg: false, agencyName: 'Murtis Taylor Human Services' });
    expect(msg).toContain('18 or older');
    expect(msg).toContain('Murtis Taylor Human Services');
    expect(msg).toContain('988');
    expect(msg).toContain('211');
    expect(msg).not.toContain('research study');

    const rt = getRealtimeMinorGuidance({ isResearchOrg: false, agencyName: 'Murtis Taylor Human Services' });
    expect(rt).toContain('under 18');
    expect(rt).toContain('Murtis Taylor Human Services');
    expect(rt).not.toContain('This study');

    expect(getMinorEligibilityMessage({ isResearchOrg: true })).toBe(MINOR_ELIGIBILITY_MESSAGE);
  });
});

import { describe, it, expect } from 'vitest';
import { resolveOrgConfigFromRows, toProgramClientConfig } from './orgConfig.js';
import { DEFAULT_WELFARE_DISABLED_TOOLS } from '../../shared/programProfiles.js';
import type { OrganizationRow } from '../db/organizations.queries.js';

const IRB_ORG: OrganizationRow = {
  org_id: 1,
  slug: 'irb-study',
  name: 'IRB Research Study',
  kind: 'research',
  program_type: 'therapy',
  created_at: '2026-08-27T00:00:00Z',
};

const MURTIS_TAYLOR_ORG: OrganizationRow = {
  org_id: 42,
  slug: 'murtis-taylor',
  name: 'Murtis Taylor Human Services',
  kind: 'service',
  program_type: 'welfare',
  created_at: '2027-01-01T00:00:00Z',
};

describe('resolveOrgConfigFromRows', () => {
  it('preserves therapy / research defaults for irb-study', () => {
    const cfg = resolveOrgConfigFromRows(IRB_ORG, {});
    expect(cfg.programType).toBe('therapy');
    expect(cfg.isResearchOrg).toBe(true);
    expect(cfg.isWelfareProgram).toBe(false);
    expect(cfg.staffModel).toBe('clinical_two_tier');
    expect(cfg.caseworkerTranscriptAccess).toBe('summary');
    expect(cfg.ux.screenersEnabled).toBe(true);
    expect(cfg.ux.preSessionMoodEnabled).toBe(true);
    expect(cfg.quietHours.enabled).toBe(true);
    expect(cfg.disabledTools).toEqual([]);
  });

  it('resolves welfare / service defaults and custom overrides for a human-services agency', () => {
    const cfg = resolveOrgConfigFromRows(MURTIS_TAYLOR_ORG, {
      welfare_profile: {
        agency_name: 'Murtis Taylor Human Services System',
        service_region: 'Cuyahoga County / Cleveland, Ohio',
        domains: ['housing', 'food_assistance', 'senior_services', 'employment', 'invalid_domain_ignored'],
        custom_scope_notes: 'Direct walk-ins to the East 131st Street center during business hours.',
        steward_contact: 'Murtis Taylor Client Records Office',
        staff_model: 'caseworker_led',
        caseworker_transcript_access: 'full',
        local_resources: [
          {
            id: 'mt-food',
            name: 'Greater Cleveland Food Bank',
            domain: 'food_assistance',
            phone: '216-738-2265',
          },
        ],
      },
      crisis_alert: {
        enabled: true,
        phone: '+12165550199',
      },
      quiet_hours: {
        enabled: false,
        timezone: 'America/New_York',
      },
      enabled_tools: ['find_worksheet'],
    });

    expect(cfg.programType).toBe('welfare');
    expect(cfg.isResearchOrg).toBe(false);
    expect(cfg.isWelfareProgram).toBe(true);
    expect(cfg.staffModel).toBe('caseworker_led');
    expect(cfg.caseworkerTranscriptAccess).toBe('full');
    expect(cfg.ux.screenersEnabled).toBe(false);
    expect(cfg.ux.preSessionMoodEnabled).toBe(false);
    expect(cfg.quietHours.enabled).toBe(false);
    expect(cfg.quietHours.timezone).toBe('America/New_York');
    expect(cfg.crisisAlert.enabled).toBe(true);
    expect(cfg.crisisAlert.phone).toBe('+12165550199');
    expect(cfg.welfareProfile.domains).toEqual(['housing', 'food_assistance', 'senior_services', 'employment']);
    expect(cfg.welfareProfile.local_resources).toHaveLength(1);
    expect(cfg.welfareProfile.local_resources[0].name).toBe('Greater Cleveland Food Bank');

    // Therapy/research-only tools disabled by default unless explicitly re-enabled
    expect(cfg.disabledTools).toContain('start_thought_record');
    expect(cfg.disabledTools).toContain('administer_scale');
    expect(cfg.disabledTools).toContain('flag_notable_moment');
    expect(cfg.disabledTools).not.toContain('find_worksheet');
    expect(cfg.disabledTools.length).toBe(DEFAULT_WELFARE_DISABLED_TOOLS.length - 1);

    const clientCfg = toProgramClientConfig(cfg);
    expect(clientCfg.orgSlug).toBe('murtis-taylor');
    expect(clientCfg.isResearchOrg).toBe(false);
    expect(clientCfg.welfareDomains.map((d) => d.id)).toEqual([
      'housing',
      'food_assistance',
      'senior_services',
      'employment',
    ]);
    expect(clientCfg.branding.appName).toBe('Murtis Taylor Human Services Support Assistant');
  });
});

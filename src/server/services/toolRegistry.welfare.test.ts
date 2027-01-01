/**
 * Tests for welfare-mode tool gating, schema projection, and welfare-only tools
 * (lookup_community_resources, request_caseworker_followup, non-research
 * get_crisis_resources, and non-research forget_this).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockGetOrgConfig = vi.fn();
const mockGetOrgConfigForUser = vi.fn();
const mockGetSystemConfig = vi.fn();
const mockGetCaseworkerIdsForClient = vi.fn();
const mockGetOrgCareTeamIds = vi.fn();
const mockCreateEscalation = vi.fn();
const mockEnqueueWorkItem = vi.fn();
const mockSearchKnowledgeChunks = vi.fn();
const mockGetSession = vi.fn();

vi.mock('../utils/orgConfig.js', () => ({
  getOrgConfig: (...args: unknown[]) => mockGetOrgConfig(...args),
  getOrgConfigForUser: (...args: unknown[]) => mockGetOrgConfigForUser(...args),
  peekCachedOrgConfigForSession: vi.fn(() => null),
}));

vi.mock('../utils/sessionHelpers.js', async (orig) => {
  const actual = await orig<typeof import('../utils/sessionHelpers.js')>();
  return {
    ...actual,
    getSystemConfig: (...args: unknown[]) => mockGetSystemConfig(...args),
  };
});

vi.mock('../db/index.js', async (orig) => {
  const actual = await orig<typeof import('../db/index.js')>();
  return {
    ...actual,
    getCaseworkerIdsForClient: (...args: unknown[]) => mockGetCaseworkerIdsForClient(...args),
    getOrgCareTeamIds: (...args: unknown[]) => mockGetOrgCareTeamIds(...args),
    getOrganizationIdForUser: vi.fn(async () => 2),
    createEscalation: (...args: unknown[]) => mockCreateEscalation(...args),
    searchKnowledgeChunks: (...args: unknown[]) => mockSearchKnowledgeChunks(...args),
    getSession: (...args: unknown[]) => mockGetSession(...args),
    getSessionUser: vi.fn(async () => ({ user_id: 77, username: 'mt_client' })),
    getUserById: vi.fn(async () => ({ userid: 77, username: 'mt_client', organization_id: 2, is_sandbox: false })),
    insertEscalationEvent: vi.fn(async () => undefined),
    logToolInvocation: vi.fn(async () => undefined),
    recordConsent: vi.fn(async () => undefined),
  };
});

vi.mock('./workQueue.service.js', () => ({
  enqueueWorkItem: (...args: unknown[]) => mockEnqueueWorkItem(...args),
}));

vi.mock('./embeddings.service.js', () => ({
  embedText: vi.fn(async () => [0.1, 0.2, 0.3]),
}));

vi.mock('../utils/adminBroadcast.js', () => ({
  broadcastAdminEventForSession: vi.fn(async () => undefined),
  emitSummaryEvent: vi.fn(),
}));

import { toolRegistry } from './toolRegistry.service.js';
import { DEFAULT_WELFARE_DISABLED_TOOLS } from '../../shared/programProfiles.js';
import { THERAPY_PRACTICE_KINDS, WELFARE_PRACTICE_KINDS } from '../../shared/practice.js';

function welfareOrgConfig() {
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
    disabledTools: [...DEFAULT_WELFARE_DISABLED_TOOLS],
    enabledToolsOverride: [],
    welfareProfile: {
      agency_name: 'Murtis Taylor Human Services',
      service_region: 'Cuyahoga County, Ohio',
      domains: ['housing', 'benefits_navigation', 'food_assistance'],
      custom_scope_notes: '',
      steward_contact: 'your Murtis Taylor caseworker',
      staff_model: 'caseworker_led',
      caseworker_transcript_access: 'full',
      crisis_contacts: [
        { name: '988 Suicide & Crisis Lifeline', phone: '988', description: '24/7 free and confidential' },
        {
          name: 'FrontLine Service 24/7 Crisis Hotline',
          phone: '216-623-6888',
          description: 'Cuyahoga County mobile crisis',
        },
      ],
      local_resources: [
        {
          id: 'mt-foodbank',
          name: 'Greater Cleveland Food Bank Help Center',
          domain: 'food_assistance',
          phone: '216-738-2067',
          notes: 'Local food pantries and SNAP help',
        },
        {
          id: 'mt-chn',
          name: 'CHN Housing Partners',
          domain: 'housing',
          phone: '216-350-8008',
          notes: 'HEAP utility and rent stability assistance',
        },
      ],
    },
    branding: {
      appName: 'Murtis Taylor Support Assistant',
      adminPortalTitle: 'Murtis Taylor Staff Portal',
      assistantRoleLabel: 'AI Support Assistant',
      staffLabel: 'caseworker',
      participantLabel: 'client',
      tagline: '',
    },
    ux: {
      screenersEnabled: false,
      preSessionCheckInEnabled: true,
      preSessionMoodEnabled: false,
      postSessionRatingsEnabled: false,
      homeworkLabel: 'Action Plan',
      sessionNoun: 'support session',
    },
    quietHours: { enabled: false, startHour: 22, endHour: 6, timezone: 'America/New_York' },
    crisisAlert: { enabled: false, phone: null },
    notificationEmail: null,
    promptOverrides: {},
    overrides: {},
  };
}

describe('toolRegistry welfare program support', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSystemConfig.mockResolvedValue({ features: { disabled_tools: [] } });
    mockGetOrgConfig.mockResolvedValue(welfareOrgConfig());
    mockGetOrgConfigForUser.mockResolvedValue(welfareOrgConfig());
    mockSearchKnowledgeChunks.mockResolvedValue([]);
    mockGetSession.mockResolvedValue({ session_id: 'sess-w-1', user_id: 77, status: 'active' });
  });

  it('hides clinical/research tools and exposes welfare-only tools + welfare assign_practice kinds for welfare orgs', async () => {
    const welfareDefs = await toolRegistry.getEnabledToolDefinitions({ channel: 'chat', orgId: 2 });
    const names = new Set(welfareDefs.map((d) => d.name));

    // Welfare-only tools must be present
    expect(names.has('lookup_community_resources')).toBe(true);
    expect(names.has('request_caseworker_followup')).toBe(true);

    // Core safety + navigation tools remain enabled
    expect(names.has('get_crisis_resources')).toBe(true);
    expect(names.has('escalate_to_human')).toBe(true);
    expect(names.has('assign_practice')).toBe(true);
    expect(names.has('forget_this')).toBe(true);

    // Clinical/therapy-only tools must be excluded
    for (const disabled of DEFAULT_WELFARE_DISABLED_TOOLS) {
      expect(names.has(disabled)).toBe(false);
    }

    // assign_practice schema projects welfare kinds
    const assignDef = welfareDefs.find((d) => d.name === 'assign_practice');
    const props = assignDef?.parameters.properties as Record<string, { enum?: string[] }> | undefined;
    expect(props?.kind?.enum).toEqual([...WELFARE_PRACTICE_KINDS]);
  });

  it('keeps default therapy/IRB tool list untouched and hides welfare-only tools', async () => {
    mockGetOrgConfig.mockResolvedValue(null);
    const therapyDefs = await toolRegistry.getEnabledToolDefinitions({ channel: 'chat' });
    const names = new Set(therapyDefs.map((d) => d.name));

    expect(names.has('lookup_community_resources')).toBe(false);
    expect(names.has('request_caseworker_followup')).toBe(false);
    expect(names.has('administer_scale')).toBe(true);
    expect(names.has('retrieve_psychoeducation')).toBe(true);

    const assignDef = therapyDefs.find((d) => d.name === 'assign_practice');
    const props = assignDef?.parameters.properties as Record<string, { enum?: string[] }> | undefined;
    expect(props?.kind?.enum).toEqual([...THERAPY_PRACTICE_KINDS]);
  });

  it('lookup_community_resources matches org-configured local resources and falls back to 211 when unmatched', async () => {
    const offeredTools = new Set(['lookup_community_resources', 'request_caseworker_followup', 'get_crisis_resources']);
    const foodResult = (await toolRegistry.executeTool(
      'lookup_community_resources',
      { query: 'food pantry SNAP', domain: 'food_assistance' },
      { sessionId: 'sess-w-1', channel: 'chat', offeredTools },
    )) as {
      agency: string;
      resources: Array<{ name: string; phone?: string }>;
      fallback_referral: { name: string; phone: string };
    };

    expect(foodResult.agency).toContain('Murtis Taylor');
    expect(foodResult.resources.some((r) => r.name.includes('Greater Cleveland Food Bank'))).toBe(true);

    const fallbackResult = (await toolRegistry.executeTool(
      'lookup_community_resources',
      { query: 'immigration legal clinic' },
      { sessionId: 'sess-w-1', channel: 'chat', offeredTools },
    )) as {
      resources: Array<{ name: string }>;
      fallback_referral: { name: string; phone: string };
      instruction: string;
    };

    expect(fallbackResult.fallback_referral.phone).toBe('211');
    expect(fallbackResult.instruction).toContain('211');
  });

  it('request_caseworker_followup queues a work item for the assigned caseworker', async () => {
    mockGetCaseworkerIdsForClient.mockResolvedValue([501]);
    mockEnqueueWorkItem.mockResolvedValue(undefined);
    const offeredTools = new Set(['lookup_community_resources', 'request_caseworker_followup', 'get_crisis_resources']);

    const res = (await toolRegistry.executeTool(
      'request_caseworker_followup',
      { reason: 'Needs landlord W-9 verification for emergency rental grant', domain: 'housing', urgency: 'urgent' },
      { sessionId: 'sess-w-1', channel: 'chat', offeredTools },
    )) as { queued?: boolean; urgency?: string; domain?: string; message?: string };

    expect(res.queued).toBe(true);
    expect(res.urgency).toBe('urgent');
    expect(res.domain).toBe('housing');
    expect(mockEnqueueWorkItem).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: 2,
        clientId: 77,
        assigneeId: 501,
        assigneeRole: 'caseworker',
        itemType: 'escalation_inbound',
      }),
    );
  });

  it('get_crisis_resources returns org crisis contacts without BYU CAPS for non-research orgs', async () => {
    const offeredTools = new Set(['lookup_community_resources', 'request_caseworker_followup', 'get_crisis_resources']);
    const res = (await toolRegistry.executeTool(
      'get_crisis_resources',
      { severity: 'high' },
      { sessionId: 'sess-w-1', channel: 'chat', offeredTools },
    )) as { success?: boolean; resources?: unknown };

    const serialized = JSON.stringify(res);
    expect(serialized).toContain('216-623-6888');
    expect(serialized).not.toContain('801-422-3035');
    expect(serialized).not.toContain('BYU CAPS');
  });
});

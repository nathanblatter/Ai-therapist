// Three-tier organization configuration resolver:
//   Tier 1: global system_config (irb-study baseline & deployment defaults)
//   Tier 2: program_type preset (src/shared/programProfiles.ts)
//   Tier 3: sparse per-org overrides in organization_config (migration 164)
//
// Cached per orgId with a short TTL (60s) and explicitly invalidated on any
// org metadata or org-config write. Callers in hot paths (session start, tools,
// crisis routing, UI bootstrap) resolve org behavior without duplicating merges.

import {
  getOrganizationById,
  getOrganizationIdForUser,
  getOrgConfigRows,
  type OrganizationKind,
  type OrganizationRow,
} from '../db/index.js';
import {
  DEFAULT_THERAPY_BRANDING,
  DEFAULT_THERAPY_UX,
  DEFAULT_WELFARE_BRANDING,
  DEFAULT_WELFARE_DISABLED_TOOLS,
  DEFAULT_WELFARE_PROFILE,
  DEFAULT_WELFARE_UX,
  NATIONAL_CRISIS_CONTACTS,
  getWelfareDomainById,
  isWelfareDomain,
  type CaseworkerTranscriptAccess,
  type CrisisContactEntry,
  type LocalResourceEntry,
  type OrgBrandingConfig,
  type OrgCrisisAlertConfig,
  type OrgQuietHoursConfig,
  type OrgUxConfig,
  type ProgramClientConfig,
  type ProgramType,
  type StaffModel,
  type WelfareDomainDefinition,
  type WelfareOrgProfile,
} from '../../shared/programProfiles.js';
import { createLogger } from './logger.js';

const log = createLogger('orgConfig');

/** Allowed keys that can be stored in organization_config. */
export const ALLOWED_ORG_CONFIG_KEYS = new Set([
  'branding',
  'welfare_profile',
  'system_prompts',
  'disabled_tools',
  'enabled_tools',
  'crisis_alert',
  'crisis_contacts',
  'notification_email_recipients',
  'quiet_hours',
  'ux',
  'evals',
]);

export interface OrgPromptOverrides {
  realtime?: string;
  chat?: string;
  opening_preamble?: string;
}

export interface OrgNotificationEmailConfig {
  enabled: boolean;
  allowed_domains: string[];
}

export interface ResolvedOrgConfig {
  org: OrganizationRow;
  orgId: number;
  orgKind: OrganizationKind;
  programType: ProgramType;
  isResearchOrg: boolean;
  isWelfareProgram: boolean;
  staffModel: StaffModel;
  caseworkerTranscriptAccess: CaseworkerTranscriptAccess;
  branding: OrgBrandingConfig;
  welfareProfile: WelfareOrgProfile;
  ux: OrgUxConfig;
  quietHours: OrgQuietHoursConfig;
  crisisAlert: OrgCrisisAlertConfig;
  notificationEmail: OrgNotificationEmailConfig | null;
  promptOverrides: OrgPromptOverrides;
  /** Additional tools disabled for this org (merged on top of global disabled_tools). */
  disabledTools: string[];
  /** Tools explicitly re-enabled by this org (overrides program defaults, not global kill switches). */
  enabledToolsOverride: string[];
  /** Raw overrides map for admin editing screens. */
  overrides: Record<string, unknown>;
}

const CACHE_TTL_MS = 60_000;
const orgConfigCache = new Map<number, { value: ResolvedOrgConfig; expiresAt: number }>();
// Bounded in-memory sessionId -> orgId map populated at session start so hot
// crisis-steering and paging paths can resolve an org synchronously with 0ms
// DB latency and never hang on DB outages.
const sessionOrgMap = new Map<string, number>();
const SESSION_ORG_MAP_MAX = 4000;

export function rememberSessionOrg(sessionId: string, orgId: number | null | undefined): void {
  if (!sessionId || typeof orgId !== 'number' || !Number.isInteger(orgId)) return;
  if (sessionOrgMap.size >= SESSION_ORG_MAP_MAX) {
    const firstKey = sessionOrgMap.keys().next().value;
    if (firstKey) sessionOrgMap.delete(firstKey);
  }
  sessionOrgMap.set(sessionId, orgId);
}

export function peekCachedOrgIdForSession(sessionId: string): number | null {
  return sessionOrgMap.get(sessionId) ?? null;
}

export function peekCachedOrgConfig(orgId: number | null | undefined): ResolvedOrgConfig | null {
  if (typeof orgId !== 'number' || !Number.isInteger(orgId)) return null;
  return orgConfigCache.get(orgId)?.value ?? null;
}

export function peekCachedOrgConfigForSession(sessionId: string): ResolvedOrgConfig | null {
  const orgId = sessionOrgMap.get(sessionId);
  if (orgId === undefined) return null;
  return orgConfigCache.get(orgId)?.value ?? null;
}

/** Resolve orgId from session cookie or DB user row, failing safely to null
 *  when DB mocks omit getOrganizationIdForUser or a lookup fails. */
export async function resolveOrgIdSafely(
  sessionOrgId: unknown,
  userId: number | null | undefined,
): Promise<number | null> {
  if (typeof sessionOrgId === 'number' && Number.isInteger(sessionOrgId)) return sessionOrgId;
  if (typeof userId !== 'number' || !Number.isInteger(userId)) return null;
  try {
    if (typeof getOrganizationIdForUser !== 'function') return null;
    const id = await getOrganizationIdForUser(userId);
    return typeof id === 'number' && Number.isInteger(id) ? id : null;
  } catch {
    return null;
  }
}

export function invalidateOrgConfigCache(orgId?: number): void {
  if (typeof orgId === 'number') {
    orgConfigCache.delete(orgId);
  } else {
    orgConfigCache.clear();
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function asString(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : fallback;
}

function asStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

function parseCrisisContacts(raw: unknown, fallback: readonly CrisisContactEntry[]): CrisisContactEntry[] {
  if (!Array.isArray(raw)) return [...fallback];
  const valid = raw
    .map((entry): CrisisContactEntry | null => {
      const r = asRecord(entry);
      if (typeof r.name !== 'string' || !r.name.trim()) return null;
      return {
        name: r.name.trim(),
        ...(typeof r.phone === 'string' && r.phone.trim() ? { phone: r.phone.trim() } : {}),
        ...(typeof r.text === 'string' && r.text.trim() ? { text: r.text.trim() } : {}),
        ...(typeof r.url === 'string' && r.url.trim() ? { url: r.url.trim() } : {}),
        description: typeof r.description === 'string' ? r.description.trim() : '',
        ...(typeof r.availability === 'string' && r.availability.trim() ? { availability: r.availability.trim() } : {}),
        ...(typeof r.category === 'string' ? { category: r.category as CrisisContactEntry['category'] } : {}),
      };
    })
    .filter((entry): entry is CrisisContactEntry => entry !== null);
  return valid.length > 0 ? valid : [...fallback];
}

function parseLocalResources(raw: unknown): LocalResourceEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((entry, idx): LocalResourceEntry | null => {
      const r = asRecord(entry);
      if (typeof r.name !== 'string' || !r.name.trim()) return null;
      return {
        id: typeof r.id === 'string' && r.id.trim() ? r.id.trim() : `res-${idx + 1}`,
        name: r.name.trim(),
        domain: typeof r.domain === 'string' && r.domain.trim() ? r.domain.trim() : 'general',
        ...(typeof r.phone === 'string' && r.phone.trim() ? { phone: r.phone.trim() } : {}),
        ...(typeof r.address === 'string' && r.address.trim() ? { address: r.address.trim() } : {}),
        ...(typeof r.url === 'string' && r.url.trim() ? { url: r.url.trim() } : {}),
        ...(typeof r.eligibility === 'string' && r.eligibility.trim() ? { eligibility: r.eligibility.trim() } : {}),
        ...(typeof r.notes === 'string' && r.notes.trim() ? { notes: r.notes.trim() } : {}),
      };
    })
    .filter((entry): entry is LocalResourceEntry => entry !== null);
}

/** Pure merge helper exported for unit testing. */
export function resolveOrgConfigFromRows(org: OrganizationRow, overrides: Record<string, unknown>): ResolvedOrgConfig {
  const programType: ProgramType = org.program_type === 'welfare' ? 'welfare' : 'therapy';
  const isWelfare = programType === 'welfare';
  const isResearch = org.kind === 'research';

  const rawWelfare = asRecord(overrides.welfare_profile);
  const rawDomains = Array.isArray(rawWelfare.domains)
    ? rawWelfare.domains.filter((d): d is string => isWelfareDomain(d))
    : null;

  const staffModel: StaffModel =
    rawWelfare.staff_model === 'clinical_two_tier' || rawWelfare.staff_model === 'caseworker_led'
      ? rawWelfare.staff_model
      : isWelfare
        ? 'caseworker_led'
        : 'clinical_two_tier';

  const caseworkerTranscriptAccess: CaseworkerTranscriptAccess =
    rawWelfare.caseworker_transcript_access === 'full' || rawWelfare.caseworker_transcript_access === 'summary'
      ? rawWelfare.caseworker_transcript_access
      : staffModel === 'caseworker_led'
        ? 'full'
        : 'summary';

  const crisisContacts = parseCrisisContacts(
    overrides.crisis_contacts ?? rawWelfare.crisis_contacts,
    NATIONAL_CRISIS_CONTACTS,
  );

  const welfareProfile: WelfareOrgProfile = {
    agency_name: asString(rawWelfare.agency_name, org.name || DEFAULT_WELFARE_PROFILE.agency_name),
    service_region: typeof rawWelfare.service_region === 'string' ? rawWelfare.service_region.trim() : '',
    domains: rawDomains && rawDomains.length > 0 ? rawDomains : [...DEFAULT_WELFARE_PROFILE.domains],
    custom_scope_notes: typeof rawWelfare.custom_scope_notes === 'string' ? rawWelfare.custom_scope_notes.trim() : '',
    steward_contact: asString(
      rawWelfare.steward_contact,
      isResearch ? 'the research team (contact details on your consent form)' : DEFAULT_WELFARE_PROFILE.steward_contact,
    ),
    staff_model: staffModel,
    caseworker_transcript_access: caseworkerTranscriptAccess,
    crisis_contacts: crisisContacts,
    local_resources: parseLocalResources(rawWelfare.local_resources),
  };

  const baseBranding = isWelfare
    ? {
        ...DEFAULT_WELFARE_BRANDING,
        appName: org.name ? `${org.name} Support Assistant` : DEFAULT_WELFARE_BRANDING.appName,
        adminPortalTitle: org.name ? `${org.name} Case Support Portal` : DEFAULT_WELFARE_BRANDING.adminPortalTitle,
      }
    : { ...DEFAULT_THERAPY_BRANDING };
  const rawBranding = asRecord(overrides.branding);
  const branding: OrgBrandingConfig = {
    appName: asString(rawBranding.appName, baseBranding.appName),
    adminPortalTitle: asString(rawBranding.adminPortalTitle, baseBranding.adminPortalTitle),
    assistantRoleLabel: asString(rawBranding.assistantRoleLabel, baseBranding.assistantRoleLabel),
    staffLabel: asString(rawBranding.staffLabel, baseBranding.staffLabel),
    participantLabel: asString(rawBranding.participantLabel, baseBranding.participantLabel),
    tagline: asString(rawBranding.tagline, baseBranding.tagline),
  };

  const baseUx = isWelfare ? DEFAULT_WELFARE_UX : DEFAULT_THERAPY_UX;
  const rawUx = asRecord(overrides.ux);
  const ux: OrgUxConfig = {
    screenersEnabled: typeof rawUx.screenersEnabled === 'boolean' ? rawUx.screenersEnabled : baseUx.screenersEnabled,
    preSessionCheckInEnabled:
      typeof rawUx.preSessionCheckInEnabled === 'boolean'
        ? rawUx.preSessionCheckInEnabled
        : baseUx.preSessionCheckInEnabled,
    preSessionMoodEnabled:
      typeof rawUx.preSessionMoodEnabled === 'boolean' ? rawUx.preSessionMoodEnabled : baseUx.preSessionMoodEnabled,
    postSessionRatingsEnabled:
      typeof rawUx.postSessionRatingsEnabled === 'boolean'
        ? rawUx.postSessionRatingsEnabled
        : baseUx.postSessionRatingsEnabled,
    homeworkLabel: asString(rawUx.homeworkLabel, baseUx.homeworkLabel),
    sessionNoun: asString(rawUx.sessionNoun, baseUx.sessionNoun),
  };

  const rawQuiet = asRecord(overrides.quiet_hours);
  const quietHours: OrgQuietHoursConfig = {
    enabled: typeof rawQuiet.enabled === 'boolean' ? rawQuiet.enabled : isResearch,
    startHour: typeof rawQuiet.startHour === 'number' ? rawQuiet.startHour : 22,
    endHour: typeof rawQuiet.endHour === 'number' ? rawQuiet.endHour : 6,
    timezone: asString(rawQuiet.timezone, 'America/Denver'),
  };

  const rawCrisisAlert = asRecord(overrides.crisis_alert);
  const crisisAlert: OrgCrisisAlertConfig = {
    enabled: typeof rawCrisisAlert.enabled === 'boolean' ? rawCrisisAlert.enabled : false,
    phone: typeof rawCrisisAlert.phone === 'string' && rawCrisisAlert.phone.trim() ? rawCrisisAlert.phone.trim() : null,
    fallbackEmails: asStringList(rawCrisisAlert.fallbackEmails),
  };

  const rawEmail = asRecord(overrides.notification_email_recipients);
  const notificationEmail: OrgNotificationEmailConfig | null =
    Object.keys(rawEmail).length > 0
      ? {
          enabled: rawEmail.enabled === true,
          allowed_domains: asStringList(rawEmail.allowed_domains),
        }
      : null;

  const rawPrompts = asRecord(overrides.system_prompts);
  const promptOverrides: OrgPromptOverrides = {
    ...(typeof rawPrompts.realtime === 'string' && rawPrompts.realtime.trim() ? { realtime: rawPrompts.realtime } : {}),
    ...(typeof rawPrompts.chat === 'string' && rawPrompts.chat.trim() ? { chat: rawPrompts.chat } : {}),
    ...(typeof rawPrompts.opening_preamble === 'string' && rawPrompts.opening_preamble.trim()
      ? { opening_preamble: rawPrompts.opening_preamble }
      : {}),
  };

  const enabledToolsOverride = asStringList(overrides.enabled_tools);
  const explicitDisabled = asStringList(overrides.disabled_tools);
  const programDefaultDisabled = isWelfare
    ? DEFAULT_WELFARE_DISABLED_TOOLS.filter((name) => !enabledToolsOverride.includes(name))
    : [];
  const disabledTools = [...new Set([...programDefaultDisabled, ...explicitDisabled])];

  return {
    org,
    orgId: org.org_id,
    orgKind: org.kind,
    programType,
    isResearchOrg: isResearch,
    isWelfareProgram: isWelfare,
    staffModel,
    caseworkerTranscriptAccess,
    branding,
    welfareProfile,
    ux,
    quietHours,
    crisisAlert,
    notificationEmail,
    promptOverrides,
    disabledTools,
    enabledToolsOverride,
    overrides,
  };
}

/** Resolve cached organization configuration by orgId (null when org not found). */
export async function getOrgConfig(orgId: number | null | undefined): Promise<ResolvedOrgConfig | null> {
  if (typeof orgId !== 'number' || !Number.isInteger(orgId)) return null;
  const cached = orgConfigCache.get(orgId);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  try {
    const org = await getOrganizationById(orgId);
    if (!org) return null;
    const rows = await getOrgConfigRows(orgId);
    const overrides: Record<string, unknown> = {};
    for (const row of rows) {
      overrides[row.config_key] = row.config_value;
    }
    const resolved = resolveOrgConfigFromRows(org, overrides);
    orgConfigCache.set(orgId, { value: resolved, expiresAt: Date.now() + CACHE_TTL_MS });
    return resolved;
  } catch (err) {
    log.error({ err, orgId }, 'Failed to resolve org config');
    return null;
  }
}

/** Resolve organization config for a user id (null if user/org not found). */
export async function getOrgConfigForUser(userId: number | null | undefined): Promise<ResolvedOrgConfig | null> {
  if (typeof userId !== 'number' || !Number.isInteger(userId)) return null;
  const orgId = await getOrganizationIdForUser(userId);
  return getOrgConfig(orgId);
}

/** Project resolved org config to the safe browser-facing ProgramClientConfig. */
export function toProgramClientConfig(cfg: ResolvedOrgConfig): ProgramClientConfig {
  const welfareDomains = cfg.isWelfareProgram
    ? cfg.welfareProfile.domains
        .map((id) => getWelfareDomainById(id))
        .filter((d): d is WelfareDomainDefinition => Boolean(d))
    : [];
  return {
    orgId: cfg.orgId,
    orgSlug: cfg.org.slug,
    orgName: cfg.org.name,
    orgKind: cfg.orgKind,
    programType: cfg.programType,
    staffModel: cfg.staffModel,
    caseworkerTranscriptAccess: cfg.caseworkerTranscriptAccess,
    branding: cfg.branding,
    ux: cfg.ux,
    welfareDomains,
    serviceRegion: cfg.welfareProfile.service_region,
    stewardContact: cfg.welfareProfile.steward_contact,
    crisisContacts: cfg.welfareProfile.crisis_contacts,
    quietHours: cfg.quietHours,
    isResearchOrg: cfg.isResearchOrg,
  };
}

/** Helper: is this organization configured for caseworker-led workflows? */
export async function isCaseworkerLedOrg(orgId: number | null | undefined): Promise<boolean> {
  const cfg = await getOrgConfig(orgId);
  return cfg?.staffModel === 'caseworker_led';
}

/** Helper: may caseworkers in this org read full session transcripts? */
export async function caseworkerHasFullTranscriptAccess(orgId: number | null | undefined): Promise<boolean> {
  const cfg = await getOrgConfig(orgId);
  return cfg?.staffModel === 'caseworker_led' && cfg.caseworkerTranscriptAccess === 'full';
}

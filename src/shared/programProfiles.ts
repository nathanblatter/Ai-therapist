// Canonical program-type profiles & broad welfare domain catalog shared across
// server and client (participant + admin UIs).
//
// Separation of concerns:
//   - OrganizationKind ('research' | 'practice' | 'service' | 'sandbox')
//     governs custody / IRB governance / sandbox suppression.
//   - ProgramType ('therapy' | 'welfare')
//     governs domain behavior (prompts, tools, post-session documentation,
//     UI copy, screeners, and staffing model).
//
// Broad welfare domains are configured per organization in org setup
// (organization_config key 'welfare_profile'), so agencies like multi-service
// human-services organizations can tailor scope, regional resources, and
// crisis contacts without code changes or touching the IRB therapy study.

export type ProgramType = 'therapy' | 'welfare';
export type StaffModel = 'clinical_two_tier' | 'caseworker_led';
export type CaseworkerTranscriptAccess = 'summary' | 'full';

export const PROGRAM_TYPES: readonly ProgramType[] = ['therapy', 'welfare'] as const;

export function isProgramType(value: unknown): value is ProgramType {
  return value === 'therapy' || value === 'welfare';
}

export interface WelfareDomainDefinition {
  id: string;
  label: string;
  shortDescription: string;
  promptCue: string;
}

/**
 * Broad catalog of human-services / welfare domains selectable during org setup.
 * An organization chooses any subset (plus optional custom_scope_notes) to
 * shape the AI's role, check-in categories, resource lookup, and case summaries.
 */
export const WELFARE_DOMAINS: readonly WelfareDomainDefinition[] = [
  {
    id: 'housing',
    label: 'Housing & Shelter Stability',
    shortDescription: 'Rent/eviction prevention, shelter referrals, housing vouchers, landlord paperwork',
    promptCue: 'housing stability, rent or eviction prevention, emergency shelter, and housing applications',
  },
  {
    id: 'food_assistance',
    label: 'Food & Nutrition Assistance',
    shortDescription: 'Food pantries, SNAP/WIC navigation, meal delivery programs',
    promptCue: 'food pantries, SNAP or WIC applications, and meal access programs',
  },
  {
    id: 'benefits_navigation',
    label: 'Public Benefits Navigation',
    shortDescription: 'SNAP, Medicaid, TANF, SSI/SSDI, LIHEAP, renewals & document checklists',
    promptCue: 'public benefits navigation (SNAP, Medicaid, TANF, SSI/SSDI, renewals, and required documents)',
  },
  {
    id: 'employment',
    label: 'Employment & Job Readiness',
    shortDescription: 'Job search, resumes, workforce training, interview prep, workplace barriers',
    promptCue: 'job search, resumes, workforce training programs, and overcoming employment barriers',
  },
  {
    id: 'family_support',
    label: 'Family & Caregiver Support',
    shortDescription: 'Parenting support, school/youth coordination, family stability planning',
    promptCue: 'family stability, parenting resources, and coordinating services for dependents',
  },
  {
    id: 'senior_services',
    label: 'Senior & Older Adult Services',
    shortDescription: 'Aging-in-place resources, Medicare/Medicaid navigation, caregiver respite, meal/ride programs',
    promptCue: 'older-adult support, aging-in-place services, meal and transportation programs, and caregiver support',
  },
  {
    id: 'healthcare_access',
    label: 'Healthcare & Care Coordination',
    shortDescription: 'Finding primary care, insurance enrollment, appointment prep, prescription assistance',
    promptCue:
      'accessing healthcare providers, insurance enrollment, preparing for appointments, and care coordination',
  },
  {
    id: 'behavioral_wellness',
    label: 'Everyday Stress & Community Support',
    shortDescription: 'Non-clinical supportive listening, practical coping, connection to human counselors when wanted',
    promptCue: 'everyday stress and life challenges (non-clinical supportive listening and warm referrals to care)',
  },
  {
    id: 'legal_aid',
    label: 'Legal Aid & Advocacy Referrals',
    shortDescription:
      'Connecting with legal aid clinics for tenant rights, benefits appeals, family court (no legal advice)',
    promptCue: 'referrals to legal aid organizations and preparing questions/documents (never giving legal advice)',
  },
  {
    id: 'transportation',
    label: 'Transportation & Mobility',
    shortDescription: 'Transit passes, medical/work ride programs, paratransit enrollment',
    promptCue: 'transportation access, transit passes, paratransit, and getting to appointments or work',
  },
  {
    id: 'childcare',
    label: 'Childcare & After-School Care',
    shortDescription: 'Childcare subsidies, Head Start, after-school program applications',
    promptCue: 'childcare subsidies, Head Start, and safe after-school options',
  },
  {
    id: 'financial_utilities',
    label: 'Financial Coaching & Utilities',
    shortDescription: 'Budgeting, LIHEAP/utility shutoff prevention, emergency bill assistance',
    promptCue: 'utility assistance (such as LIHEAP), shutoff prevention, budgeting, and emergency financial aid',
  },
  {
    id: 'domestic_safety',
    label: 'Domestic Safety & Stabilization',
    shortDescription: 'Safety planning, survivor hotlines, emergency relocation resources',
    promptCue: 'domestic safety planning and connecting with survivor advocacy and shelter resources',
  },
  {
    id: 'community_reentry',
    label: 'Community Reentry & Recovery Support',
    shortDescription: 'ID replacement, reentry housing/jobs, peer recovery support referrals',
    promptCue: 'reentry stabilization, obtaining vital documents/IDs, and community peer support',
  },
] as const;

export const WELFARE_DOMAIN_IDS = new Set(WELFARE_DOMAINS.map((d) => d.id));

export function isWelfareDomain(id: unknown): id is string {
  return typeof id === 'string' && WELFARE_DOMAIN_IDS.has(id);
}

export function getWelfareDomainById(id: string): WelfareDomainDefinition | undefined {
  return WELFARE_DOMAINS.find((d) => d.id === id);
}

export function formatWelfareDomainLabels(domainIds: readonly string[]): string[] {
  return domainIds.map((id) => getWelfareDomainById(id)?.label ?? id).filter((label) => label.trim().length > 0);
}

export interface CrisisContactEntry {
  name: string;
  phone?: string;
  text?: string;
  url?: string;
  description: string;
  availability?: string;
  category?: 'suicide' | 'domestic_violence' | 'substance_abuse' | 'mental_health' | 'emergency' | 'local';
}

export interface LocalResourceEntry {
  id: string;
  name: string;
  domain: string;
  phone?: string;
  address?: string;
  url?: string;
  eligibility?: string;
  notes?: string;
}

export interface OrgBrandingConfig {
  appName: string;
  adminPortalTitle: string;
  assistantRoleLabel: string;
  staffLabel: string;
  participantLabel: string;
  tagline: string;
}

export interface WelfareOrgProfile {
  agency_name: string;
  service_region: string;
  /** Selected IDs from WELFARE_DOMAINS (broad welfare domains configured per org). */
  domains: string[];
  /** Optional agency-specific scope instructions appended to the welfare prompt. */
  custom_scope_notes: string;
  /** Contact line shown when a participant asks about data/removal/questions. */
  steward_contact: string;
  /** Agency staffing model: clinical_two_tier (therapist+caseworker) or caseworker_led. */
  staff_model: StaffModel;
  /** Whether caseworkers in a caseworker_led org see full transcripts or summary-only. */
  caseworker_transcript_access: CaseworkerTranscriptAccess;
  /** Org-configured crisis contacts (defaults to national 988 / 741741 / 911 — never BYU CAPS). */
  crisis_contacts: CrisisContactEntry[];
  /** Org-configured local community/welfare resources searchable by the AI. */
  local_resources: LocalResourceEntry[];
}

export interface OrgQuietHoursConfig {
  enabled: boolean;
  startHour: number;
  endHour: number;
  timezone: string;
}

export interface OrgCrisisAlertConfig {
  enabled: boolean;
  phone: string | null;
  fallbackEmails: string[];
}

export interface OrgUxConfig {
  screenersEnabled: boolean;
  preSessionCheckInEnabled: boolean;
  preSessionMoodEnabled: boolean;
  postSessionRatingsEnabled: boolean;
  homeworkLabel: string;
  sessionNoun: string;
}

/**
 * Tools disabled by default for program_type === 'welfare'.
 * Keeps all universal, memory, action-plan, and full safety/crisis tools active,
 * while removing CBT/ACT clinical worksheets, PHQ-2/GAD-2 screeners, and research bookmarks.
 */
export const DEFAULT_WELFARE_DISABLED_TOOLS: readonly string[] = [
  'start_thought_record',
  'start_values_sort',
  'start_fear_ladder',
  'administer_scale',
  'compare_screener_trend',
  'suggest_modality_technique',
  'flag_notable_moment',
  'retrieve_psychoeducation',
  'find_worksheet',
  'create_custom_worksheet',
];

export const NATIONAL_CRISIS_CONTACTS: readonly CrisisContactEntry[] = [
  {
    name: '988 Suicide & Crisis Lifeline',
    phone: '988',
    text: 'Call or text 988',
    url: 'https://988lifeline.org',
    description: 'Free, confidential 24/7 crisis support',
    availability: '24/7',
    category: 'suicide',
  },
  {
    name: 'Crisis Text Line',
    text: 'Text HOME to 741741',
    url: 'https://www.crisistextline.org',
    description: 'Free 24/7 crisis counseling by text',
    availability: '24/7',
    category: 'suicide',
  },
  {
    name: 'National Domestic Violence Hotline',
    phone: '1-800-799-7233',
    text: 'Text START to 88788',
    url: 'https://www.thehotline.org',
    description: 'Confidential 24/7 support for relationship safety',
    availability: '24/7',
    category: 'domestic_violence',
  },
  {
    name: '211 Community Resources',
    phone: '211',
    url: 'https://www.211.org',
    description: 'Local housing, food, utility, and human-services referrals',
    availability: '24/7',
    category: 'local',
  },
  {
    name: 'Emergency Services',
    phone: '911',
    description: 'Immediate life-threatening medical or safety emergencies',
    availability: '24/7',
    category: 'emergency',
  },
];

export const DEFAULT_THERAPY_BRANDING: OrgBrandingConfig = {
  appName: 'AI Therapist Assistant',
  adminPortalTitle: 'AI Therapist Research & Clinical Portal',
  assistantRoleLabel: 'AI mental health support assistant',
  staffLabel: 'Therapist',
  participantLabel: 'Participant',
  tagline: 'Your practice companion between sessions',
};

export const DEFAULT_WELFARE_BRANDING: OrgBrandingConfig = {
  appName: 'Case Support Assistant',
  adminPortalTitle: 'Case Support & Care Coordination Portal',
  assistantRoleLabel: 'AI case support assistant',
  staffLabel: 'Caseworker',
  participantLabel: 'Client',
  tagline: 'Support navigating services, resources, and next steps',
};

export const DEFAULT_WELFARE_PROFILE: WelfareOrgProfile = {
  agency_name: 'Community Support Services',
  service_region: '',
  domains: ['housing', 'food_assistance', 'benefits_navigation', 'employment', 'healthcare_access', 'family_support'],
  custom_scope_notes: '',
  steward_contact: 'your assigned caseworker or agency support office',
  staff_model: 'caseworker_led',
  caseworker_transcript_access: 'full',
  crisis_contacts: [...NATIONAL_CRISIS_CONTACTS],
  local_resources: [],
};

export const DEFAULT_THERAPY_UX: OrgUxConfig = {
  screenersEnabled: true,
  preSessionCheckInEnabled: true,
  preSessionMoodEnabled: true,
  postSessionRatingsEnabled: true,
  homeworkLabel: 'Practice & Homework',
  sessionNoun: 'session',
};

export const DEFAULT_WELFARE_UX: OrgUxConfig = {
  screenersEnabled: false,
  preSessionCheckInEnabled: true,
  preSessionMoodEnabled: false,
  postSessionRatingsEnabled: false,
  homeworkLabel: 'Action Plan',
  sessionNoun: 'check-in',
};

/** Safe subset of resolved organization configuration served to browsers. */
export interface ProgramClientConfig {
  orgId: number | null;
  orgSlug: string | null;
  orgName: string;
  orgKind: 'research' | 'practice' | 'service' | 'sandbox';
  programType: ProgramType;
  staffModel: StaffModel;
  caseworkerTranscriptAccess: CaseworkerTranscriptAccess;
  branding: OrgBrandingConfig;
  ux: OrgUxConfig;
  welfareDomains: WelfareDomainDefinition[];
  serviceRegion: string;
  stewardContact: string;
  crisisContacts: CrisisContactEntry[];
  quietHours: OrgQuietHoursConfig;
  isResearchOrg: boolean;
}

export function defaultProgramClientConfig(
  programType: ProgramType = 'therapy',
  orgKind: 'research' | 'practice' | 'service' | 'sandbox' = 'research',
): ProgramClientConfig {
  const isWelfare = programType === 'welfare';
  return {
    orgId: null,
    orgSlug: null,
    orgName: isWelfare ? DEFAULT_WELFARE_PROFILE.agency_name : 'IRB Research Study',
    orgKind,
    programType,
    staffModel: isWelfare ? 'caseworker_led' : 'clinical_two_tier',
    caseworkerTranscriptAccess: isWelfare ? 'full' : 'summary',
    branding: isWelfare ? { ...DEFAULT_WELFARE_BRANDING } : { ...DEFAULT_THERAPY_BRANDING },
    ux: isWelfare ? { ...DEFAULT_WELFARE_UX } : { ...DEFAULT_THERAPY_UX },
    welfareDomains: isWelfare
      ? DEFAULT_WELFARE_PROFILE.domains
          .map((id) => getWelfareDomainById(id))
          .filter((d): d is WelfareDomainDefinition => Boolean(d))
      : [],
    serviceRegion: '',
    stewardContact: isWelfare ? DEFAULT_WELFARE_PROFILE.steward_contact : 'the study team',
    crisisContacts: [...NATIONAL_CRISIS_CONTACTS],
    quietHours: {
      enabled: orgKind === 'research',
      startHour: 22,
      endHour: 6,
      timezone: 'America/Denver',
    },
    isResearchOrg: orgKind === 'research',
  };
}

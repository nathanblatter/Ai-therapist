/**
 * Idempotent CLI helper to provision or update a non-research welfare / human-services
 * organization (e.g., Murtis Taylor Human Services in Cuyahoga County, OH).
 *
 * Usage:
 *   npx tsx src/database/scripts/provisionWelfareOrg.ts \
 *     --slug murtis-taylor \
 *     --name "Murtis Taylor Human Services" \
 *     --preset murtis-taylor \
 *     [--admin-username mt_admin --admin-password "<strong-password>"] \
 *     [--transcript-access full|summary]
 *
 * Guarantees:
 *   - Creates the organization with kind='service', program_type='welfare' (strictly
 *     isolated from irb-study exports, pseudonyms, Study Ops, Qualtrics, and study pager).
 *   - Populates organization_config keys: staff_model, caseworker_transcript_access,
 *     branding, welfare_profile, crisis_contacts, quiet_hours, ux.
 *   - Optionally creates an initial org-admin account via accounts.service.ts (never
 *     bypassing the unified auth store).
 */

import 'dotenv/config';
import { pool } from '../../server/config/db.js';
import {
  createOrganization,
  getOrganizationBySlug,
  updateOrganization,
  upsertOrgConfig,
} from '../../server/db/index.js';
import { registerAccount } from '../../server/services/accounts.service.js';
import { DEFAULT_WELFARE_UX, NATIONAL_CRISIS_CONTACTS, type LocalResourceEntry } from '../../shared/programProfiles.js';

interface CliOptions {
  slug: string;
  name: string;
  preset: 'murtis-taylor' | 'generic';
  transcriptAccess: 'full' | 'summary';
  adminUsername?: string;
  adminPassword?: string;
  onCallPhone?: string;
}

function parseArgs(argv: string[]): CliOptions {
  const args = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--') && i + 1 < argv.length) {
      args.set(a.slice(2), argv[++i]);
    }
  }
  const slug = (args.get('slug') ?? '').trim().toLowerCase();
  const name = (args.get('name') ?? '').trim();
  if (!slug || !/^[a-z0-9][a-z0-9-]{1,62}$/.test(slug)) {
    throw new Error('Provide --slug (2-63 lowercase letters, digits, hyphens), e.g. --slug murtis-taylor');
  }
  if (!name) {
    throw new Error('Provide --name, e.g. --name "Murtis Taylor Human Services"');
  }
  const presetRaw = args.get('preset') ?? 'generic';
  const preset = presetRaw === 'murtis-taylor' ? 'murtis-taylor' : 'generic';
  const transcriptAccess = args.get('transcript-access') === 'summary' ? 'summary' : 'full';
  return {
    slug,
    name,
    preset,
    transcriptAccess,
    adminUsername: args.get('admin-username')?.trim() || undefined,
    adminPassword: args.get('admin-password') || undefined,
    onCallPhone: args.get('on-call-phone')?.trim() || undefined,
  };
}

const MURTIS_TAYLOR_DOMAINS: string[] = [
  'housing',
  'benefits_navigation',
  'food_assistance',
  'employment',
  'family_support',
  'senior_services',
  'financial_utilities',
  'transportation',
  'healthcare_access',
  'domestic_safety',
];

const MURTIS_TAYLOR_RESOURCES: LocalResourceEntry[] = [
  {
    id: 'mt-211',
    name: 'United Way of Greater Cleveland 2-1-1 HelpLink',
    domain: 'benefits_navigation',
    phone: '211',
    url: 'https://www.211oh.org',
    notes: '24/7 free, confidential Cuyahoga County referrals for housing, food, utilities, and crisis aid.',
  },
  {
    id: 'mt-cjfs',
    name: 'Cuyahoga Job and Family Services (SNAP, Medicaid, OWF, Childcare)',
    domain: 'benefits_navigation',
    phone: '1-844-640-6446',
    url: 'https://benefits.ohio.gov',
    notes:
      'County benefits eligibility, SNAP food assistance, Medicaid, cash assistance, and childcare vouchers. Mon–Fri 8:00 AM – 4:30 PM.',
  },
  {
    id: 'mt-foodbank',
    name: 'Greater Cleveland Food Bank Help Center',
    domain: 'food_assistance',
    phone: '216-738-2067',
    url: 'https://www.greaterclevelandfoodbank.org',
    notes: 'Local food pantry referrals, mobile pantries, and SNAP application assistance.',
  },
  {
    id: 'mt-chn',
    name: 'CHN Housing Partners (HEAP / PIPP Utility & Housing Stability)',
    domain: 'housing',
    phone: '216-350-8008',
    url: 'https://chnhousingpartners.org',
    notes: 'Utility assistance (HEAP/PIPP Plus), weatherization, and eviction prevention resources in Cuyahoga County.',
  },
  {
    id: 'mt-frontline',
    name: 'FrontLine Service 24/7 Mobile Crisis & Suicide Prevention (Cuyahoga County)',
    domain: 'behavioral_wellness',
    phone: '216-623-6888',
    notes: '24/7 Cuyahoga County mental health crisis hotline and mobile crisis response.',
  },
  {
    id: 'mt-journey',
    name: 'Journey Center for Safety and Healing (Domestic Violence Helpline)',
    domain: 'domestic_safety',
    phone: '216-391-4357',
    notes: '24/7 helpline, emergency shelter, and advocacy for domestic violence and child safety in Cuyahoga County.',
  },
  {
    id: 'mt-omj',
    name: 'OhioMeansJobs Cleveland–Cuyahoga County',
    domain: 'employment',
    phone: '216-777-8200',
    notes: 'Job search coaching, resume clinics, workforce training, and transit support.',
  },
];

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const actor = 'cli:provisionWelfareOrg';

  let org = await getOrganizationBySlug(opts.slug);
  if (!org) {
    org = await createOrganization({
      slug: opts.slug,
      name: opts.name,
      kind: 'service',
      program_type: 'welfare',
    });
    console.log(`Created organization #${org.org_id} (${org.slug}) [kind=service, program_type=welfare]`);
  } else {
    if (org.kind === 'research') {
      throw new Error(`Refusing to convert research organization "${org.slug}" to welfare via script.`);
    }
    org =
      (await updateOrganization(org.org_id, {
        name: opts.name,
        kind: 'service',
        program_type: 'welfare',
      })) ?? org;
    console.log(`Updated existing organization #${org.org_id} (${org.slug})`);
  }

  const domains: string[] =
    opts.preset === 'murtis-taylor'
      ? MURTIS_TAYLOR_DOMAINS
      : ['housing', 'benefits_navigation', 'food_assistance', 'employment', 'family_support', 'financial_utilities'];

  const localResources: LocalResourceEntry[] =
    opts.preset === 'murtis-taylor'
      ? MURTIS_TAYLOR_RESOURCES
      : [
          {
            id: 'gen-211',
            name: '211 Community Resource Line',
            domain: 'benefits_navigation',
            phone: '211',
            notes: '24/7 free, confidential local referrals for housing, food, utilities, and human services.',
          },
        ];

  const crisisContacts =
    opts.preset === 'murtis-taylor'
      ? [
          ...NATIONAL_CRISIS_CONTACTS,
          {
            name: 'FrontLine Service 24/7 Crisis Hotline (Cuyahoga County)',
            phone: '216-623-6888',
            description: '24/7 local crisis support and mobile crisis team',
          },
          {
            name: 'Journey Center for Safety and Healing (24/7 DV Helpline)',
            phone: '216-391-4357',
            description: '24/7 confidential domestic safety support and shelter referrals',
          },
          {
            name: 'United Way 2-1-1 HelpLink',
            phone: '211',
            description: '24/7 local emergency shelter, food, and social services',
          },
        ]
      : [
          ...NATIONAL_CRISIS_CONTACTS,
          {
            name: '211 Community Resource Line',
            phone: '211',
            description: '24/7 local emergency shelter and social service referrals',
          },
        ];

  const entries: Array<[string, unknown]> = [
    [
      'branding',
      {
        appName: `${opts.name} Support Assistant`,
        adminPortalTitle: `${opts.name} — Staff Portal`,
        assistantRoleLabel: 'AI Support Assistant',
        staffLabel: 'caseworker',
        participantLabel: 'client',
      },
    ],
    [
      'welfare_profile',
      {
        agency_name: opts.name,
        service_region: opts.preset === 'murtis-taylor' ? 'Greater Cleveland / Cuyahoga County, Ohio' : '',
        staff_model: 'caseworker_led',
        caseworker_transcript_access: opts.transcriptAccess,
        steward_contact:
          opts.preset === 'murtis-taylor'
            ? 'your Murtis Taylor caseworker or supervisor'
            : 'your assigned caseworker or program supervisor',
        domains,
        custom_scope_notes:
          opts.preset === 'murtis-taylor'
            ? 'Support adult clients (18+) connected with Murtis Taylor Human Services across Greater Cleveland / Cuyahoga County. Focus on practical navigation, document prep, local resource referrals, and warm handoffs to human caseworkers. Never provide clinical therapy, medical diagnosis, or legal advice.'
            : 'Support adult clients (18+) with practical resource navigation, document prep, action steps, and warm handoffs to caseworkers.',
        local_resources: localResources,
      },
    ],
    ['crisis_contacts', crisisContacts],
    ['quiet_hours', { enabled: false }],
    ['ux', DEFAULT_WELFARE_UX],
  ];

  if (opts.onCallPhone) {
    entries.push(['crisis_alert', { phone: opts.onCallPhone, enabled: true }]);
  }

  for (const [key, value] of entries) {
    await upsertOrgConfig(org.org_id, key, value, actor);
  }
  console.log(`Configured ${entries.length} organization_config keys for org #${org.org_id}`);

  if (opts.adminUsername && opts.adminPassword) {
    try {
      const account = await registerAccount(opts.adminUsername, opts.adminPassword, 'researcher', {
        orgId: org.org_id,
      });
      console.log(`Created org-admin account "${account.username}" (userid=${account.userid}) in org #${org.org_id}`);
    } catch (err) {
      if (err instanceof Error && err.message === 'Username already exists') {
        console.log(`Admin account "${opts.adminUsername}" already exists — skipping account creation.`);
      } else {
        throw err;
      }
    }
  }

  console.log('Done.');
}

main()
  .catch((err) => {
    console.error('Provisioning failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });

// Data-access for organizations (caseworker portal foundation, migration 069;
// program_type & kind='service' added in migration 163).
// kind=research is the IRB study; kind=practice is a therapist practice;
// kind=service is a live non-research agency/welfare program;
// kind=sandbox orgs are demo-seeded, excluded from research/crisis pipelines,
// and cascade-deleted at batch teardown.
import { pool } from '../config/db.js';
import type { ProgramType } from '../../shared/programProfiles.js';

export type OrganizationKind = 'research' | 'practice' | 'service' | 'sandbox';

export interface OrganizationRow {
  org_id: number;
  slug: string;
  name: string;
  kind: OrganizationKind;
  program_type?: ProgramType;
  created_at: string;
}

const ORG_COLUMNS = 'org_id, slug, name, kind, program_type, created_at::text AS created_at';
const ORG_COLUMNS_PRE163 = 'org_id, slug, name, kind, created_at::text AS created_at';

function isMissingProgramTypeColumn(err: unknown): boolean {
  const e = err as { code?: string; message?: string };
  return e?.code === '42703' && typeof e.message === 'string' && e.message.includes('program_type');
}

function normalizeOrgRow(row: OrganizationRow | undefined): OrganizationRow | null {
  if (!row) return null;
  return {
    ...row,
    program_type: row.program_type ?? 'therapy',
  };
}

/** Slug for the backfill org every pre-069 user belongs to. */
export const IRB_STUDY_SLUG = 'irb-study';

/**
 * SQL scalar subquery for the irb-study org id, for org-scoped list queries
 * that apply the anonymous-session rule inline (ai-therapist-272): an
 * ownerless row is IRB-study custody, visible only when the caller's org IS
 * this org. Resolves to NULL pre-069, so the comparison fails closed.
 */
export const IRB_STUDY_ORG_ID_SQL = `(SELECT org_id FROM organizations WHERE slug = '${IRB_STUDY_SLUG}')`;

/**
 * The researcher organization rule as a SQL predicate for list queries
 * (ai-therapist-276), the same shape the by-id gates apply in
 * middleware/caseload.ts#researcherOrgAllows: a row is visible when its
 * owning participant's `users.organization_id` equals the caller's org
 * (`orgParam`, e.g. `$2`), OR the row is ownerless (`ownerIdExpr IS NULL`,
 * an anonymous session) and the caller's org is the irb-study org. The owner
 * is resolved with an EXISTS over users so the expression works whatever
 * alias (or none) the query joined, and `ou.organization_id = $N` is the
 * first use of the parameter so pg types it as an integer.
 */
export function ownerOrgScopeSql(orgParam: string, ownerIdExpr: string): string {
  return `(EXISTS (SELECT 1 FROM users ou WHERE ou.userid = ${ownerIdExpr} AND ou.organization_id = ${orgParam}) OR (${ownerIdExpr} IS NULL AND ${orgParam} = ${IRB_STUDY_ORG_ID_SQL}))`;
}

function slugify(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return base || 'org';
}

/**
 * Create an organization. When no slug is given one is derived from the name
 * with a random suffix (sandbox orgs are minted per consumed invite, so slug
 * uniqueness must never make signup fail).
 */
export async function createOrganization(input: {
  name: string;
  kind: OrganizationKind;
  slug?: string | null;
  program_type?: ProgramType;
}): Promise<OrganizationRow> {
  const slug = input.slug ?? `${slugify(input.name)}-${Math.random().toString(36).slice(2, 8)}`;
  if (input.program_type !== undefined) {
    const result = await pool.query<OrganizationRow>(
      `INSERT INTO organizations (slug, name, kind, program_type)
       VALUES ($1, $2, $3, $4)
       RETURNING ${ORG_COLUMNS}`,
      [slug, input.name, input.kind, input.program_type],
    );
    return normalizeOrgRow(result.rows[0])!;
  }
  try {
    const result = await pool.query<OrganizationRow>(
      `INSERT INTO organizations (slug, name, kind)
       VALUES ($1, $2, $3)
       RETURNING ${ORG_COLUMNS}`,
      [slug, input.name, input.kind],
    );
    return normalizeOrgRow(result.rows[0])!;
  } catch (err) {
    if (!isMissingProgramTypeColumn(err)) throw err;
    const result = await pool.query<OrganizationRow>(
      `INSERT INTO organizations (slug, name, kind)
       VALUES ($1, $2, $3)
       RETURNING ${ORG_COLUMNS_PRE163}`,
      [slug, input.name, input.kind],
    );
    return normalizeOrgRow(result.rows[0])!;
  }
}

/** Update mutable metadata on an organization (name, program_type, kind). */
export async function updateOrganization(
  orgId: number,
  patch: { name?: string; program_type?: ProgramType; kind?: OrganizationKind },
): Promise<OrganizationRow | null> {
  const sets: string[] = [];
  const params: unknown[] = [];
  let i = 1;
  if (patch.name !== undefined) {
    sets.push(`name = $${i++}`);
    params.push(patch.name);
  }
  if (patch.program_type !== undefined) {
    sets.push(`program_type = $${i++}`);
    params.push(patch.program_type);
  }
  if (patch.kind !== undefined) {
    sets.push(`kind = $${i++}`);
    params.push(patch.kind);
  }
  if (sets.length === 0) return getOrganizationById(orgId);
  params.push(orgId);
  const result = await pool.query<OrganizationRow>(
    `UPDATE organizations SET ${sets.join(', ')} WHERE org_id = $${i} RETURNING ${ORG_COLUMNS}`,
    params,
  );
  return normalizeOrgRow(result.rows[0]);
}

/** One organization by id, or null. */
export async function getOrganizationById(orgId: number): Promise<OrganizationRow | null> {
  try {
    const result = await pool.query<OrganizationRow>(`SELECT ${ORG_COLUMNS} FROM organizations WHERE org_id = $1`, [
      orgId,
    ]);
    return normalizeOrgRow(result.rows[0]);
  } catch (err) {
    if (!isMissingProgramTypeColumn(err)) throw err;
    const result = await pool.query<OrganizationRow>(
      `SELECT ${ORG_COLUMNS_PRE163} FROM organizations WHERE org_id = $1`,
      [orgId],
    );
    return normalizeOrgRow(result.rows[0]);
  }
}

/** One organization by slug, or null. */
export async function getOrganizationBySlug(slug: string): Promise<OrganizationRow | null> {
  try {
    const result = await pool.query<OrganizationRow>(`SELECT ${ORG_COLUMNS} FROM organizations WHERE slug = $1`, [
      slug,
    ]);
    return normalizeOrgRow(result.rows[0]);
  } catch (err) {
    if (!isMissingProgramTypeColumn(err)) throw err;
    const result = await pool.query<OrganizationRow>(
      `SELECT ${ORG_COLUMNS_PRE163} FROM organizations WHERE slug = $1`,
      [slug],
    );
    return normalizeOrgRow(result.rows[0]);
  }
}

// The irb-study org id never changes once seeded (069), so cache it for the
// process lifetime. Cleared by the test hook below.
let irbStudyOrgIdCache: number | null = null;

/** Test hook: reset the cached irb-study org id. */
export function _clearIrbStudyOrgIdCache(): void {
  irbStudyOrgIdCache = null;
}

/** The org_id of the irb-study backfill org (cached), or null pre-069. */
export async function getIrbStudyOrgId(): Promise<number | null> {
  if (irbStudyOrgIdCache !== null) return irbStudyOrgIdCache;
  const org = await getOrganizationBySlug(IRB_STUDY_SLUG);
  if (org) irbStudyOrgIdCache = org.org_id;
  return org?.org_id ?? null;
}

/** A user's organization id, or null when the user does not exist. */
export async function getOrganizationIdForUser(userId: number): Promise<number | null> {
  const result = await pool.query<{ organization_id: number | null }>(
    'SELECT organization_id FROM users WHERE userid = $1',
    [userId],
  );
  if (result.rows.length === 0) return null;
  return result.rows[0].organization_id ?? null;
}

export interface UserOrgScope {
  organization_id: number | null;
  is_sandbox: boolean;
}

/**
 * A participant's organization and sandbox flag in one read, for routing a
 * live staff event to the right organization's researchers
 * (utils/adminBroadcast.ts). Null when the user row does not exist. Throws on
 * a database error: the caller must treat that as "organization unknown",
 * never as "no organization".
 */
export async function getUserOrgScope(userId: number): Promise<UserOrgScope | null> {
  const result = await pool.query<{ organization_id: number | null; is_sandbox: boolean | null }>(
    'SELECT organization_id, is_sandbox FROM users WHERE userid = $1',
    [userId],
  );
  if (result.rows.length === 0) return null;
  return {
    organization_id: result.rows[0].organization_id ?? null,
    is_sandbox: result.rows[0].is_sandbox === true,
  };
}

/** A user's organization row, or null when missing. */
export async function getOrganizationForUser(userId: number): Promise<OrganizationRow | null> {
  try {
    const result = await pool.query<OrganizationRow>(
      `SELECT o.org_id, o.slug, o.name, o.kind, o.program_type, o.created_at::text AS created_at
         FROM users u
         JOIN organizations o ON o.org_id = u.organization_id
        WHERE u.userid = $1`,
      [userId],
    );
    return normalizeOrgRow(result.rows[0]);
  } catch (err) {
    if (!isMissingProgramTypeColumn(err)) throw err;
    const result = await pool.query<OrganizationRow>(
      `SELECT o.org_id, o.slug, o.name, o.kind, o.created_at::text AS created_at
         FROM users u
         JOIN organizations o ON o.org_id = u.organization_id
        WHERE u.userid = $1`,
      [userId],
    );
    return normalizeOrgRow(result.rows[0]);
  }
}

/** All organizations, newest first (researcher admin surface). */
export async function listOrganizations(): Promise<OrganizationRow[]> {
  try {
    const result = await pool.query<OrganizationRow>(
      `SELECT ${ORG_COLUMNS} FROM organizations ORDER BY created_at DESC, org_id DESC`,
    );
    return result.rows.map((r) => normalizeOrgRow(r)!);
  } catch (err) {
    if (!isMissingProgramTypeColumn(err)) throw err;
    const result = await pool.query<OrganizationRow>(
      `SELECT ${ORG_COLUMNS_PRE163} FROM organizations ORDER BY created_at DESC, org_id DESC`,
    );
    return result.rows.map((r) => normalizeOrgRow(r)!);
  }
}

/**
 * Delete an organization (sandbox batch teardown). Refuses non-sandbox orgs
 * as a guard rail — users FK-restrict deletion anyway, but sandbox users are
 * deleted first by the teardown flow and this keeps a bug from ever pointing
 * at the study org. Returns true when a row was deleted.
 */
export async function deleteSandboxOrganization(orgId: number): Promise<boolean> {
  const result = await pool.query(`DELETE FROM organizations WHERE org_id = $1 AND kind = 'sandbox'`, [orgId]);
  return (result.rowCount ?? 0) > 0;
}

// Admin API for managing organizations, program types (therapy vs welfare),
// and per-organization configuration overrides (migrations 163–164).
//
// Access rules:
//   - GET /admin/api/organizations/current: any admin staff (researcher,
//     therapist, caseworker) -> returns caller's org + resolved config.
//   - GET /admin/api/organizations: researcher -> irb-study platform admins see
//     all non-sandbox orgs (plus optional ?includeSandbox=true); other-org
//     researchers see only their own org.
//   - POST /admin/api/organizations: irb-study researcher only (creates a new
//     agency/practice/research org with optional initial welfare_profile /
//     branding / crisis_alert / ux overrides).
//   - PATCH /admin/api/organizations/:orgId and /config/:key: caller's own org
//     OR irb-study platform admin.

import { Router, type Request } from 'express';
import { requireRole } from '../../middleware/auth.js';
import { orgIdFor } from '../../middleware/org.js';
import {
  createOrganization,
  deleteOrgConfig,
  getIrbStudyOrgId,
  getOrganizationById,
  listOrganizations,
  updateOrganization,
  upsertOrgConfig,
  type OrganizationKind,
} from '../../db/index.js';
import {
  ALLOWED_ORG_CONFIG_KEYS,
  getOrgConfig,
  invalidateOrgConfigCache,
  toProgramClientConfig,
} from '../../utils/orgConfig.js';
import { invalidateConsentCache } from '../../utils/consent.js';
import { isProgramType, WELFARE_DOMAINS, type ProgramType } from '../../../shared/programProfiles.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('organizationsRoutes');

const VALID_ORG_KINDS: readonly OrganizationKind[] = ['research', 'practice', 'service', 'sandbox'];

function isOrganizationKind(value: unknown): value is OrganizationKind {
  return typeof value === 'string' && (VALID_ORG_KINDS as readonly string[]).includes(value);
}

async function isPlatformAdmin(req: Request): Promise<boolean> {
  const [callerOrgId, irbOrgId] = await Promise.all([orgIdFor(req), getIrbStudyOrgId()]);
  return callerOrgId !== null && irbOrgId !== null && callerOrgId === irbOrgId;
}

async function canManageOrg(req: Request, targetOrgId: number): Promise<boolean> {
  const callerOrgId = await orgIdFor(req);
  if (callerOrgId === null) return false;
  if (callerOrgId === targetOrgId) return true;
  return isPlatformAdmin(req);
}

export default function organizationsRoutes(): Router {
  const router = Router();

  // GET /admin/api/organizations/current - current staff member's org & config
  router.get(
    '/admin/api/organizations/current',
    requireRole('researcher', 'therapist', 'caseworker'),
    async (req, res) => {
      try {
        const callerOrgId = await orgIdFor(req);
        if (callerOrgId === null) {
          return res.status(404).json({ error: 'Organization not found' });
        }
        const resolved = await getOrgConfig(callerOrgId);
        if (!resolved) {
          return res.status(404).json({ error: 'Organization not found' });
        }
        res.json({
          organization: resolved.org,
          program: toProgramClientConfig(resolved),
          isPlatformAdmin: await isPlatformAdmin(req),
          welfareDomainCatalog: WELFARE_DOMAINS,
        });
      } catch (err) {
        log.error({ err }, 'Failed to fetch current organization');
        res.status(500).json({ error: 'Failed to load current organization' });
      }
    },
  );

  // GET /admin/api/organizations - list organizations (platform admin sees all,
  // org-scoped researcher sees own org only)
  router.get('/admin/api/organizations', requireRole('researcher'), async (req, res) => {
    try {
      const includeSandbox = req.query.includeSandbox === 'true';
      const platform = await isPlatformAdmin(req);
      if (platform) {
        const all = await listOrganizations();
        const filtered = includeSandbox ? all : all.filter((o) => o.kind !== 'sandbox');
        return res.json({
          organizations: filtered,
          isPlatformAdmin: true,
          welfareDomainCatalog: WELFARE_DOMAINS,
        });
      }
      const callerOrgId = await orgIdFor(req);
      const own = callerOrgId !== null ? await getOrganizationById(callerOrgId) : null;
      res.json({
        organizations: own ? [own] : [],
        isPlatformAdmin: false,
        welfareDomainCatalog: WELFARE_DOMAINS,
      });
    } catch (err) {
      log.error({ err }, 'Failed to list organizations');
      res.status(500).json({ error: 'Failed to list organizations' });
    }
  });

  // POST /admin/api/organizations - create a new organization (platform admin)
  router.post('/admin/api/organizations', requireRole('researcher'), async (req, res) => {
    try {
      if (!(await isPlatformAdmin(req))) {
        return res.status(403).json({ error: 'Only platform administrators can create organizations' });
      }
      const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
      const slugRaw = typeof req.body?.slug === 'string' ? req.body.slug.trim().toLowerCase() : null;
      const kindRaw = req.body?.kind ?? 'service';
      const programTypeRaw = req.body?.program_type ?? 'welfare';

      if (!name || name.length > 120) {
        return res.status(400).json({ error: 'Organization name is required (max 120 chars)' });
      }
      if (slugRaw && !/^[a-z0-9][a-z0-9-]{1,50}$/.test(slugRaw)) {
        return res.status(400).json({ error: 'Slug must be 2-51 lowercase letters, digits, or hyphens' });
      }
      if (!isOrganizationKind(kindRaw) || kindRaw === 'sandbox') {
        return res.status(400).json({ error: "kind must be 'service', 'practice', or 'research'" });
      }
      if (!isProgramType(programTypeRaw)) {
        return res.status(400).json({ error: "program_type must be 'therapy' or 'welfare'" });
      }

      const org = await createOrganization({
        name,
        slug: slugRaw,
        kind: kindRaw,
        program_type: programTypeRaw,
      });

      // Optionally seed initial per-org config overrides in the same request
      // (e.g., welfare_profile with selected domains, service_region, branding).
      const initialConfig = req.body?.config;
      if (initialConfig && typeof initialConfig === 'object' && !Array.isArray(initialConfig)) {
        const actor = req.session.username;
        for (const [key, value] of Object.entries(initialConfig as Record<string, unknown>)) {
          if (ALLOWED_ORG_CONFIG_KEYS.has(key) && value !== undefined) {
            await upsertOrgConfig(org.org_id, key, value, actor);
          }
        }
      }

      invalidateOrgConfigCache(org.org_id);
      const resolved = await getOrgConfig(org.org_id);
      res.status(201).json({
        organization: org,
        config: resolved,
      });
    } catch (err) {
      const pgErr = err as { code?: string };
      if (pgErr.code === '23505') {
        return res.status(409).json({ error: 'An organization with that slug already exists' });
      }
      log.error({ err }, 'Failed to create organization');
      res.status(500).json({ error: 'Failed to create organization' });
    }
  });

  // PATCH /admin/api/organizations/:orgId - update org name or program_type
  router.patch('/admin/api/organizations/:orgId', requireRole('researcher'), async (req, res) => {
    const orgId = parseInt(req.params.orgId, 10);
    if (!Number.isInteger(orgId) || orgId <= 0) {
      return res.status(400).json({ error: 'Invalid organization id' });
    }
    try {
      if (!(await canManageOrg(req, orgId))) {
        return res.status(404).json({ error: 'Organization not found' });
      }
      const existing = await getOrganizationById(orgId);
      if (!existing) return res.status(404).json({ error: 'Organization not found' });

      const patch: { name?: string; program_type?: ProgramType; kind?: OrganizationKind } = {};
      if (req.body?.name !== undefined) {
        const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
        if (!name || name.length > 120) {
          return res.status(400).json({ error: 'name must be 1-120 chars' });
        }
        patch.name = name;
      }
      if (req.body?.program_type !== undefined) {
        if (!isProgramType(req.body.program_type)) {
          return res.status(400).json({ error: "program_type must be 'therapy' or 'welfare'" });
        }
        patch.program_type = req.body.program_type;
      }
      if (req.body?.kind !== undefined) {
        if (!isOrganizationKind(req.body.kind) || req.body.kind === 'sandbox') {
          return res.status(400).json({ error: "kind must be 'service', 'practice', or 'research'" });
        }
        // Protect irb-study from accidental kind demotion.
        if (existing.slug === 'irb-study' && req.body.kind !== 'research') {
          return res.status(400).json({ error: 'Cannot change kind of the irb-study organization' });
        }
        patch.kind = req.body.kind;
      }

      const updated = await updateOrganization(orgId, patch);
      invalidateOrgConfigCache(orgId);
      invalidateConsentCache();
      res.json({ organization: updated, config: await getOrgConfig(orgId) });
    } catch (err) {
      log.error({ err, orgId }, 'Failed to update organization');
      res.status(500).json({ error: 'Failed to update organization' });
    }
  });

  // GET /admin/api/organizations/:orgId/config - resolved config + overrides
  router.get('/admin/api/organizations/:orgId/config', requireRole('researcher'), async (req, res) => {
    const orgId = parseInt(req.params.orgId, 10);
    if (!Number.isInteger(orgId) || orgId <= 0) {
      return res.status(400).json({ error: 'Invalid organization id' });
    }
    try {
      if (!(await canManageOrg(req, orgId))) {
        return res.status(404).json({ error: 'Organization not found' });
      }
      const resolved = await getOrgConfig(orgId);
      if (!resolved) return res.status(404).json({ error: 'Organization not found' });
      res.json({
        organization: resolved.org,
        resolved,
        overrides: resolved.overrides,
        allowedKeys: [...ALLOWED_ORG_CONFIG_KEYS],
        welfareDomainCatalog: WELFARE_DOMAINS,
      });
    } catch (err) {
      log.error({ err, orgId }, 'Failed to load organization config');
      res.status(500).json({ error: 'Failed to load organization config' });
    }
  });

  // PUT /admin/api/organizations/:orgId/config/:key - upsert one config override
  router.put('/admin/api/organizations/:orgId/config/:key', requireRole('researcher'), async (req, res) => {
    const orgId = parseInt(req.params.orgId, 10);
    const key = req.params.key;
    if (!Number.isInteger(orgId) || orgId <= 0) {
      return res.status(400).json({ error: 'Invalid organization id' });
    }
    if (!ALLOWED_ORG_CONFIG_KEYS.has(key)) {
      return res.status(400).json({ error: `Unsupported organization config key: ${key}` });
    }
    if (req.body?.value === undefined) {
      return res.status(400).json({ error: 'value is required' });
    }
    try {
      if (!(await canManageOrg(req, orgId))) {
        return res.status(404).json({ error: 'Organization not found' });
      }
      const existing = await getOrganizationById(orgId);
      if (!existing) return res.status(404).json({ error: 'Organization not found' });

      const row = await upsertOrgConfig(orgId, key, req.body.value, req.session.username);
      invalidateOrgConfigCache(orgId);
      if (key === 'welfare_profile') invalidateConsentCache();
      const resolved = await getOrgConfig(orgId);
      res.json({ success: true, row, resolved });
    } catch (err) {
      log.error({ err, orgId, key }, 'Failed to save organization config');
      res.status(500).json({ error: 'Failed to save organization config' });
    }
  });

  // DELETE /admin/api/organizations/:orgId/config/:key - revert one key to default
  router.delete('/admin/api/organizations/:orgId/config/:key', requireRole('researcher'), async (req, res) => {
    const orgId = parseInt(req.params.orgId, 10);
    const key = req.params.key;
    if (!Number.isInteger(orgId) || orgId <= 0) {
      return res.status(400).json({ error: 'Invalid organization id' });
    }
    if (!ALLOWED_ORG_CONFIG_KEYS.has(key)) {
      return res.status(400).json({ error: `Unsupported organization config key: ${key}` });
    }
    try {
      if (!(await canManageOrg(req, orgId))) {
        return res.status(404).json({ error: 'Organization not found' });
      }
      await deleteOrgConfig(orgId, key);
      invalidateOrgConfigCache(orgId);
      res.json({ success: true, resolved: await getOrgConfig(orgId) });
    } catch (err) {
      log.error({ err, orgId, key }, 'Failed to delete organization config');
      res.status(500).json({ error: 'Failed to delete organization config' });
    }
  });

  return router;
}

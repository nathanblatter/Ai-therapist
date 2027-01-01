import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const mocks = vi.hoisted(() => ({
  orgIdFor: vi.fn(),
  getIrbStudyOrgId: vi.fn(),
  listOrganizations: vi.fn(),
  getOrganizationById: vi.fn(),
  createOrganization: vi.fn(),
  updateOrganization: vi.fn(),
  upsertOrgConfig: vi.fn(),
  deleteOrgConfig: vi.fn(),
  getOrgConfig: vi.fn(),
  invalidateOrgConfigCache: vi.fn(),
  invalidateConsentCache: vi.fn(),
}));

vi.mock('../../middleware/auth.js', () => ({
  requireRole:
    (...roles: string[]) =>
    (req: express.Request, res: express.Response, next: express.NextFunction) => {
      if (!req.session?.userRole || !roles.includes(req.session.userRole)) {
        res.status(403).json({ error: 'Forbidden' });
        return;
      }
      next();
    },
}));

vi.mock('../../middleware/org.js', () => ({
  orgIdFor: mocks.orgIdFor,
}));

vi.mock('../../db/index.js', () => ({
  getIrbStudyOrgId: mocks.getIrbStudyOrgId,
  listOrganizations: mocks.listOrganizations,
  getOrganizationById: mocks.getOrganizationById,
  createOrganization: mocks.createOrganization,
  updateOrganization: mocks.updateOrganization,
  upsertOrgConfig: mocks.upsertOrgConfig,
  deleteOrgConfig: mocks.deleteOrgConfig,
}));

vi.mock('../../utils/orgConfig.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/orgConfig.js')>();
  return {
    ...actual,
    getOrgConfig: mocks.getOrgConfig,
    invalidateOrgConfigCache: mocks.invalidateOrgConfigCache,
  };
});

vi.mock('../../utils/consent.js', () => ({
  invalidateConsentCache: mocks.invalidateConsentCache,
}));

import organizationsRoutes from './organizations.routes.js';
import { resolveOrgConfigFromRows } from '../../utils/orgConfig.js';

function makeApp(session: Record<string, unknown>) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: Record<string, unknown> }).session = session;
    next();
  });
  app.use(organizationsRoutes());
  return app;
}

const IRB_ORG = {
  org_id: 1,
  slug: 'irb-study',
  name: 'IRB Research Study',
  kind: 'research' as const,
  program_type: 'therapy' as const,
  created_at: '2026-08-27T00:00:00Z',
};

const MT_ORG = {
  org_id: 2,
  slug: 'murtis-taylor',
  name: 'Murtis Taylor Human Services',
  kind: 'service' as const,
  program_type: 'welfare' as const,
  created_at: '2027-01-01T00:00:00Z',
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getIrbStudyOrgId.mockResolvedValue(1);
});

describe('organizationsRoutes', () => {
  it('returns current org program config for caseworkers and researchers', async () => {
    mocks.orgIdFor.mockResolvedValue(2);
    mocks.getOrgConfig.mockResolvedValue(resolveOrgConfigFromRows(MT_ORG, {}));
    const app = makeApp({ userId: 10, userRole: 'caseworker', username: 'cw1' });

    const res = await request(app).get('/admin/api/organizations/current');
    expect(res.status).toBe(200);
    expect(res.body.organization.slug).toBe('murtis-taylor');
    expect(res.body.program.programType).toBe('welfare');
    expect(res.body.program.isResearchOrg).toBe(false);
    expect(res.body.isPlatformAdmin).toBe(false);
  });

  it('allows irb-study platform admin to create a welfare org with initial domains', async () => {
    mocks.orgIdFor.mockResolvedValue(1);
    mocks.createOrganization.mockResolvedValue(MT_ORG);
    mocks.upsertOrgConfig.mockResolvedValue({ org_id: 2, config_key: 'welfare_profile', config_value: {} });
    mocks.getOrgConfig.mockResolvedValue(resolveOrgConfigFromRows(MT_ORG, {}));

    const app = makeApp({ userId: 1, userRole: 'researcher', username: 'admin' });
    const res = await request(app)
      .post('/admin/api/organizations')
      .send({
        name: 'Murtis Taylor Human Services',
        slug: 'murtis-taylor',
        kind: 'service',
        program_type: 'welfare',
        config: {
          welfare_profile: {
            agency_name: 'Murtis Taylor Human Services',
            service_region: 'Cuyahoga County, Ohio',
            domains: ['housing', 'food_assistance', 'senior_services'],
          },
        },
      });

    expect(res.status).toBe(201);
    expect(mocks.createOrganization).toHaveBeenCalledWith({
      name: 'Murtis Taylor Human Services',
      slug: 'murtis-taylor',
      kind: 'service',
      program_type: 'welfare',
    });
    expect(mocks.upsertOrgConfig).toHaveBeenCalledWith(
      2,
      'welfare_profile',
      expect.objectContaining({ service_region: 'Cuyahoga County, Ohio' }),
      'admin',
    );
  });

  it('refuses org creation by a non-platform researcher (403)', async () => {
    mocks.orgIdFor.mockResolvedValue(2);
    const app = makeApp({ userId: 20, userRole: 'researcher', username: 'mt-admin' });

    const res = await request(app)
      .post('/admin/api/organizations')
      .send({ name: 'Another Org', kind: 'service', program_type: 'welfare' });
    expect(res.status).toBe(403);
  });

  it('refuses cross-org config writes with 404 (404-over-403)', async () => {
    mocks.orgIdFor.mockResolvedValue(2);
    const app = makeApp({ userId: 20, userRole: 'researcher', username: 'mt-admin' });

    const res = await request(app)
      .put('/admin/api/organizations/1/config/branding')
      .send({ value: { appName: 'Hijacked' } });
    expect(res.status).toBe(404);
  });

  it('refuses changing irb-study kind away from research', async () => {
    mocks.orgIdFor.mockResolvedValue(1);
    mocks.getOrganizationById.mockResolvedValue(IRB_ORG);
    const app = makeApp({ userId: 1, userRole: 'researcher', username: 'admin' });

    const res = await request(app).patch('/admin/api/organizations/1').send({ kind: 'service' });
    expect(res.status).toBe(400);
  });
});

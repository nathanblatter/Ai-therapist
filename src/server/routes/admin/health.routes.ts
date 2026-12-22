// Admin health strip API (PRD S3): the four harness components staff need to
// trust during a session (risk assessor, redaction, on-call paging, voice
// vendor), each ok / degraded / unknown with since when.
//
// Read-only, for every staff role that loads the admin app: the reading
// carries a component name, a status, a time and an error class, and nothing
// about any participant or session. The error class is served here only: the
// public deep health check carries component, status and since, no detail.
// Demo accounts are left out: their admin API is fixtures.
import { Router } from 'express';
import { requireRole } from '../../middleware/auth.js';
import { getHarnessHealth } from '../../services/harnessHealth.service.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('adminHealthRoutes');

export default function adminHealthRoutes(): Router {
  const router = Router();

  router.get('/admin/api/health', requireRole('therapist', 'researcher', 'caseworker'), async (_req, res) => {
    try {
      res.set('Cache-Control', 'no-store');
      res.json(await getHarnessHealth());
    } catch (err) {
      // getHarnessHealth does not throw; a failure here must still not read as
      // "all ok" on the strip, so it is an error the client shows as unknown.
      log.error({ err }, 'Failed to read harness health');
      res.status(500).json({ error: 'Failed to read harness health' });
    }
  });

  return router;
}

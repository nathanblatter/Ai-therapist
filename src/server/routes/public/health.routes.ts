// Health check — no auth, mounted before session/IP middleware.
import { Router } from 'express';
import { getDatabasePoolStats, pingDatabase } from '../../db/health.queries.js';
import { unhandledRejectionCount } from '../../utils/processPolicy.js';
import { redactionHealthSnapshot } from '../../services/redactionHealth.service.js';
import { getHarnessHealth, type HarnessHealthSnapshot } from '../../services/harnessHealth.service.js';

/** Longest the harness health block may hold the deep check back. The
 *  container healthcheck has its own timeout; a slow reading must not fail it. */
export const HEALTH_BLOCK_TIMEOUT_MS = 1500;

/** The health-strip block (PRD S3), bounded. A reading that did not arrive in
 *  time is reported as unknown, never as ok. Never throws. */
async function harnessHealthBlock(): Promise<HarnessHealthSnapshot> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      getHarnessHealth(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('health block timed out')), HEALTH_BLOCK_TIMEOUT_MS);
      }),
    ]);
  } catch {
    return { status: 'unknown', components: [], checkedAt: new Date().toISOString() };
  } finally {
    clearTimeout(timer);
  }
}

export default function healthRoutes(): Router {
  const router = Router();
  const startTime = Date.now();

  router.get('/health', (_req, res) => {
    res.status(200).json({
      status: 'ok',
      uptime: Math.floor((Date.now() - startTime) / 1000),
    });
  });

  // Deep check (ai-therapist-159): also proves the DB path. The container
  // healthcheck and the prod uptime monitor hit THIS route — the shallow /
  // and /health stay up when the DB is broken, which masked the 155 incident
  // (prod "healthy" for hours with all DB auth failing).
  //
  // Session redaction (ai-therapist-485) is reported in the body and turns
  // `status` to 'degraded', but never changes the HTTP code: a 503 here makes
  // the blue-green deploy roll back (deploy.yml, deploy-prod.yml wait for the
  // container healthcheck, which tests the code) and pages the on-call through
  // scripts/prod-uptime-check.sh. Redaction runs after a session, so its
  // outage must not take the app down, block the deploy that fixes it, or
  // page anyone by this route. Status, error class and since when only.
  //
  // `health` (PRD S3) is the same four-component block the admin health strip
  // shows: risk assessor, redaction, paging, vendor, each ok / degraded /
  // unknown with since when. It is a reading only: it changes neither the
  // HTTP code nor the top-level `status`, for the same reason.
  router.get('/health/deep', async (_req, res) => {
    const [db, health] = await Promise.all([pingDatabase(), harnessHealthBlock()]);
    const r = redactionHealthSnapshot();
    const redaction = {
      status: r.status,
      // No counts here: this route is public, and session volume is not its
      // business. Counts are on the researcher-only Data Retention endpoint.
      ...(r.status === 'degraded' ? { since: r.failingSince, error: r.lastError } : {}),
    };
    res.status(db ? 200 : 503).json({
      status: db && r.status === 'ok' ? 'ok' : 'degraded',
      db,
      redaction,
      health,
      // Pool in-use/waiting counts and timeouts since start (ai-therapist-366).
      pool: getDatabasePoolStats(),
      unhandledRejections: unhandledRejectionCount(),
      uptime: Math.floor((Date.now() - startTime) / 1000),
    });
  });

  return router;
}

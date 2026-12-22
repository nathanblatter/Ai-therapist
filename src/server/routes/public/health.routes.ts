// Health check — no auth, mounted before session/IP middleware.
import { Router } from 'express';
import { getDatabasePoolStats, pingDatabase } from '../../db/health.queries.js';
import { unhandledRejectionCount } from '../../utils/processPolicy.js';
import { redactionHealthSnapshot } from '../../services/redactionHealth.service.js';
import { getHarnessHealth, type HealthComponentName, type HealthStatus } from '../../services/harnessHealth.service.js';
import { safetySwitchReadiness } from '../../utils/safetySwitches.js';

/** What the public deep check says about the harness: which component, its
 *  status and since when. No `detail`, no `source`, no error class: this route
 *  has no auth, and "paging: no_channel_configured" would tell anyone that the
 *  on-call cannot be reached. The full reading is on GET /admin/api/health. */
export interface PublicHealthBlock {
  status: HealthStatus;
  components: Array<{ component: HealthComponentName; status: HealthStatus; since: string | null }>;
  checkedAt: string;
}

/** Longest the harness health block may hold the deep check back. The
 *  container healthcheck has its own timeout; a slow reading must not fail it. */
export const HEALTH_BLOCK_TIMEOUT_MS = 1500;

/** The health-strip block (PRD S3), bounded. A reading that did not arrive in
 *  time is reported as unknown, never as ok. Never throws. */
async function harnessHealthBlock(): Promise<PublicHealthBlock> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const snapshot = await Promise.race([
      getHarnessHealth(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('health block timed out')), HEALTH_BLOCK_TIMEOUT_MS);
      }),
    ]);
    // Built field by field, never spread: a field added to the admin reading
    // later must not appear here by default.
    return {
      status: snapshot.status,
      components: snapshot.components.map((c) => ({ component: c.component, status: c.status, since: c.since })),
      checkedAt: snapshot.checkedAt,
    };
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
  // `health` (PRD S3) is the components of the admin health strip: risk
  // assessor, redaction, paging, vendor, version record (PRD R1), safety
  // switches, safety records and safety jobs (harness wave 3), the output
  // guard screener (wave 4), each ok / degraded / unknown with
  // since when, and nothing else (no detail, no error class: see
  // PublicHealthBlock). It is a reading only: it changes neither the
  // HTTP code nor the top-level `status`, for the same reason.
  //
  // READINESS (third audit, "cold-read"). The one other thing that makes this
  // route answer 503 is a process that has NEVER read its safety switches and
  // has no last known good for them (utils/safetySwitches.ts
  // safetySwitchReadiness): every gate would answer with its default, off.
  // Both compose healthchecks call this route and fail on a 5xx, and the
  // blue-green step of deploy.yml / deploy-prod.yml waits for the NEW
  // container to be `healthy` before it stops the old one, so a deploy whose
  // new container cannot read the switches (and has no usable file on the
  // shared volume) is rolled back and the old container keeps serving.
  // Boot readiness only: it is latched in the process, so an instance that
  // was ready never answers 503 here because a later refresh failed, and a
  // not-ready one becomes ready by itself at the first read that succeeds
  // (retried every 5 s). The body says so in `readiness`.
  router.get('/health/deep', async (_req, res) => {
    const [db, health] = await Promise.all([pingDatabase(), harnessHealthBlock()]);
    // Built field by field: this route is public. `basis` (read from the
    // database, or restored from the file) stays out of it: "restored" says
    // the process booted without its database. Staff read it on the Safety
    // switches pill (GET /admin/api/health).
    let readiness: { ready: boolean; reason: string | null };
    try {
      const r = safetySwitchReadiness();
      readiness = { ready: r.ready, reason: r.reason };
    } catch {
      // The reading itself failed: not known to be ready.
      readiness = { ready: false, reason: 'readiness_check_failed' };
    }
    const r = redactionHealthSnapshot();
    const redaction = {
      status: r.status,
      // No counts here: this route is public, and session volume is not its
      // business. Counts are on the researcher-only Data Retention endpoint.
      ...(r.status === 'degraded' ? { since: r.failingSince, error: r.lastError } : {}),
    };
    res.status(db && readiness.ready ? 200 : 503).json({
      status: db && readiness.ready && r.status === 'ok' ? 'ok' : 'degraded',
      db,
      // Why a 503 that is not the database: `reason` names it.
      readiness,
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

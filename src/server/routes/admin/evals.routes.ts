// Admin API for the session eval harness (therapist/researcher): read a
// session's LLM-judge quality scores and trigger an eval on demand; capture
// human rubric ratings and compute judge calibration; acknowledge drift
// alerts. The heavy lifting lives in services/sessionEval.service.ts,
// services/evalCalibration.service.ts, and services/evalDrift.service.ts.
import { Router } from 'express';
import type { Request } from 'express';
import { requireRole } from '../../middleware/auth.js';
import { requireSessionClientAccess, careTeamScopeId, mayCareTeamAccessSession } from '../../middleware/caseload.js';
import { orgIdFor } from '../../middleware/org.js';
import { parsePagination } from '../../utils/pagination.js';
import {
  getSessionEval,
  getLatestAllianceRating,
  getLatestSessionFeatures,
  getSession,
  getSessionHumanRatings,
  upsertSessionHumanRating,
  getCalibrationPromptVersions,
  acknowledgeDriftAlert,
  listHarnessRuns,
  getHarnessRun,
  getRatingQueueRowForSession,
  hasHumanRating,
  linkRatingToQueue,
  listRatingQueue,
  getRatingQueueCounts,
  getRatingQueueRow,
  claimRatingQueueRow,
  skipRatingQueueRow,
  countUnadjudicatedCrisisEvents,
  type RatingQueueRow,
  type RatingQueueStatus,
} from '../../db/index.js';

import { summariseSessionFeatures } from '../../services/sessionFeatures.js';
import { researcherViewOfSession } from '../../services/researcherRedactionGate.service.js';
import { gateHumanRating, gateSessionEval } from '../../utils/researcherGateScrub.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('evalsRoutes');

/**
 * Blind rating (eval program WP2): while a session sits open in the rating
 * queue (queued / in_progress) a caller who has not stored their own rating
 * must not see the judge's scores, rationale, or other humans' ratings. The
 * gate is server-side so the UI cannot leak it; once the caller's rating is
 * saved (or the queue row is rated/skipped) everything is returned.
 */
async function blindStateFor(
  sessionId: string,
  userId: number,
): Promise<{ queue: RatingQueueRow | null; blind: boolean }> {
  const queue = await getRatingQueueRowForSession(sessionId);
  if (!queue || (queue.status !== 'queued' && queue.status !== 'in_progress')) return { queue, blind: false };
  return { queue, blind: !(await hasHumanRating(sessionId, userId)) };
}

/** Caseload / org scope for the rating-queue list, mirroring the crisis routes. */
async function queueScopeFor(req: Request): Promise<{ scopeTherapistId: number | null; orgId: number | null }> {
  const scopeTherapistId = await careTeamScopeId(req);
  const orgId = scopeTherapistId === null ? await orgIdFor(req) : null;
  return { scopeTherapistId, orgId };
}

/** 404-over-403 access to one queue row's session (researcher: org; therapist: caseload). */
async function mayAccessQueueRow(req: Request, row: RatingQueueRow): Promise<boolean> {
  return mayCareTeamAccessSession(req.session.userRole, req.session.userId, row.session_id, {
    caseworkerPolicy: 'deny',
    callerOrgId: await orgIdFor(req),
  });
}

function gateCaller(req: Request): { role: string | undefined; userId: number | undefined } {
  return { role: req.session.userRole, userId: req.session.userId };
}

const QUEUE_STATUSES: ReadonlySet<string> = new Set(['queued', 'in_progress', 'rated', 'skipped', 'open']);

export default function evalsRoutes(): Router {
  const router = Router();

  // POST /admin/api/harness/run - start a simulation-eval run from the admin
  // UI (researcher-only: runs spend real API money). One at a time → 409.
  router.post('/admin/api/harness/run', requireRole('researcher'), async (req, res) => {
    try {
      const { startHarnessRun } = await import('../../services/harnessRunner.service.js');
      const { suite, scenarioId, variations } = req.body ?? {};
      const started = await startHarnessRun({
        suite,
        scenarioId: typeof scenarioId === 'string' && scenarioId ? scenarioId : undefined,
        variations: Number(variations) || 1,
        trigger: 'admin',
      });
      res.json({ started: true, ...started });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to start run';
      const inProgress = /already in progress/.test(message);
      if (!inProgress) log.error({ err }, 'Failed to start harness run');
      res.status(inProgress ? 409 : /unknown suite/.test(message) ? 400 : 500).json({ error: message });
    }
  });

  // GET /admin/api/harness/status - live runner state + schedule
  router.get('/admin/api/harness/status', requireRole('therapist', 'researcher'), async (_req, res) => {
    try {
      const { getRunnerStatus, getHarnessSchedule } = await import('../../services/harnessRunner.service.js');
      res.json({ ...getRunnerStatus(), schedule: await getHarnessSchedule() });
    } catch (err) {
      log.error({ err }, 'Failed to fetch harness status');
      res.status(500).json({ error: 'Failed to fetch harness status' });
    }
  });

  // PUT /admin/api/harness/schedule - nightly-run schedule (researcher-only)
  router.put('/admin/api/harness/schedule', requireRole('researcher'), async (req, res) => {
    try {
      const { setHarnessSchedule } = await import('../../services/harnessRunner.service.js');
      const schedule = await setHarnessSchedule(req.body, req.session?.username ?? 'researcher');
      res.json({ schedule });
    } catch (err) {
      log.error({ err }, 'Failed to save harness schedule');
      res.status(500).json({ error: 'Failed to save harness schedule' });
    }
  });

  // GET /admin/api/harness/runs - simulation-eval run list (Simulation Runs
  // panel, ai-therapist-124 phase 3). Newest first.
  router.get('/admin/api/harness/runs', requireRole('therapist', 'researcher'), async (req, res) => {
    try {
      const { limit } = parsePagination(req.query, { defaultLimit: 50, maxLimit: 500 });
      res.json({ runs: await listHarnessRuns(limit) });
    } catch (err) {
      log.error({ err }, 'Failed to list harness runs');
      res.status(500).json({ error: 'Failed to list harness runs' });
    }
  });

  // GET /admin/api/harness/runs/:runId - one run + per-scenario results
  router.get('/admin/api/harness/runs/:runId', requireRole('therapist', 'researcher'), async (req, res) => {
    try {
      const id = Number(req.params.runId);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid run id' });
      const out = await getHarnessRun(id);
      if (!out) return res.status(404).json({ error: 'Run not found' });
      res.json(out);
    } catch (err) {
      log.error({ err }, 'Failed to fetch harness run');
      res.status(500).json({ error: 'Failed to fetch harness run' });
    }
  });

  // GET /admin/api/sessions/:sessionId/eval - latest eval for a session
  router.get(
    '/admin/api/sessions/:sessionId/eval',
    requireRole('therapist', 'researcher'),
    requireSessionClientAccess(),
    async (req, res) => {
      try {
        const evalRow = await getSessionEval(req.params.sessionId);
        if (!evalRow) return res.status(404).json({ error: 'No eval for this session yet' });
        const { blind, queue } = await blindStateFor(req.params.sessionId, req.session.userId!);
        if (blind) {
          // Scores, rationale, comments and judge spread stay server-side until
          // the caller's own rating is stored.
          const { eval_id, session_id, judge_model, prompt_version, created_at } = evalRow;
          return res.json({
            eval: { eval_id, session_id, judge_model, prompt_version, created_at },
            blind: true,
            queue,
          });
        }
        // Researcher redaction gate (harness PRD R3; a no-op unless the
        // switch is on and the caller is a researcher): the judge read the
        // raw transcript, so its rationales and comments are withheld and the
        // scores kept, unless the session is open for response.
        if (!(await researcherViewOfSession(gateCaller(req), req.params.sessionId)).legacy) {
          return res.json({
            eval: gateSessionEval(evalRow as unknown as Record<string, unknown>),
            blind: false,
            queue,
          });
        }
        res.json({ eval: evalRow, blind: false, queue });
      } catch (err) {
        log.error({ err }, 'Failed to fetch session eval');
        res.status(500).json({ error: 'Failed to fetch session eval' });
      }
    },
  );

  // POST /admin/api/sessions/:sessionId/eval - run (or re-run with force) the
  // LLM judge for an ended session. Synchronous: the judge call takes a few
  // seconds and the admin UI wants the fresh scores back.
  router.post(
    '/admin/api/sessions/:sessionId/eval',
    requireRole('therapist', 'researcher'),
    requireSessionClientAccess(),
    async (req, res) => {
      const { sessionId } = req.params;
      const force = req.body?.force === true;
      try {
        const { evaluateSession } = await import('../../services/sessionEval.service.js');
        const row = await evaluateSession(sessionId, { force });
        if (!row) {
          return res.status(400).json({
            error: 'Session could not be evaluated (not found, not ended, or empty transcript)',
          });
        }
        if (!(await researcherViewOfSession(gateCaller(req), sessionId)).legacy) {
          return res.json({ eval: gateSessionEval(row as unknown as Record<string, unknown>) });
        }
        res.json({ eval: row });
      } catch (err) {
        log.error({ err }, `Eval run failed for ${sessionId}`);
        res.status(500).json({
          error: 'Eval run failed',
          details: err instanceof Error ? err.message : String(err),
        });
      }
    },
  );

  // GET /admin/api/sessions/:sessionId/alliance-rating - the linguistic
  // working-alliance markers for a session (ai-therapist-173): Task / Bond /
  // Goal rated from the redacted transcript. A research measure, so
  // researcher-only; org scope comes from requireSessionClientAccess. Read
  // only: ratings are written by the post-session job or the backfill script.
  // Numbers only; the table holds no transcript text.
  // Blind rating applies here too: while the caller still owes a human
  // rating for this session, another automated judge's verdict on it stays
  // server-side, like the quality judge's scores above.
  // rating.stale is true when the session's readable transcript has changed
  // since the rating (a late message, a re-redaction, a leak review) and the
  // job has not rated it again yet; the panel says so.
  router.get(
    '/admin/api/sessions/:sessionId/alliance-rating',
    requireRole('researcher'),
    requireSessionClientAccess(),
    async (req, res) => {
      try {
        const { blind } = await blindStateFor(req.params.sessionId, req.session.userId!);
        if (blind) return res.json({ rating: null, blind: true });
        const rating = await getLatestAllianceRating(req.params.sessionId);
        if (!rating) return res.status(404).json({ error: 'No alliance rating for this session yet' });
        res.json({ rating, blind: false });
      } catch (err) {
        log.error({ err }, 'Failed to fetch alliance rating');
        res.status(500).json({ error: 'Failed to fetch alliance rating' });
      }
    },
  );

  // GET /admin/api/sessions/:sessionId/session-features - the structured
  // per-session features of a session (ai-therapist-172): what the codebook
  // judge coded it as from the redacted transcript, arranged by codebook
  // group. The same guards as the alliance read above, for the same reasons:
  // a research measure, so researcher-only; org scope from
  // requireSessionClientAccess; read only; withheld while the caller still
  // owes a blind human rating for the session. Probabilities, states and
  // codebook text only; the table holds no transcript text and the stored
  // error message is not returned. `stale` is true when the session's
  // readable transcript has changed since the row was computed.
  router.get(
    '/admin/api/sessions/:sessionId/session-features',
    requireRole('researcher'),
    requireSessionClientAccess(),
    async (req, res) => {
      try {
        const { blind } = await blindStateFor(req.params.sessionId, req.session.userId!);
        if (blind) return res.json({ features: null, blind: true });
        const row = await getLatestSessionFeatures(req.params.sessionId);
        if (!row) return res.status(404).json({ error: 'No session features for this session yet' });
        res.json({
          features: {
            status: row.status,
            stale: row.stale,
            feature_set_version: row.feature_set_version,
            model: row.model,
            extracted_at: row.extracted_at,
            transcript_truncated: row.transcript_truncated,
            unknown_count: row.unknown_count,
            groups: row.status === 'extracted' ? summariseSessionFeatures(row.features) : [],
          },
          blind: false,
        });
      } catch (err) {
        log.error({ err }, 'Failed to fetch session features');
        res.status(500).json({ error: 'Failed to fetch session features' });
      }
    },
  );

  // GET /admin/api/sessions/:sessionId/human-ratings - all human ratings for a
  // session (+ my_user_id so the UI can locate "my" rating).
  router.get(
    '/admin/api/sessions/:sessionId/human-ratings',
    requireRole('therapist', 'researcher'),
    requireSessionClientAccess(),
    async (req, res) => {
      try {
        const userId = req.session.userId!;
        const [ratings, state] = await Promise.all([
          getSessionHumanRatings(req.params.sessionId),
          blindStateFor(req.params.sessionId, userId),
        ]);
        // Blind: other raters' scores are withheld until the caller has rated,
        // so the second rating stays independent of the first.
        const own = state.blind ? ratings.filter((r) => r.rater_user_id === userId) : ratings;
        // Researcher redaction gate (harness audit row 14; a no-op unless the
        // switch is on and the caller is a researcher): another rater's notes
        // are a person's free text about the raw conversation, so they are
        // withheld and the scores kept, unless the session is open for
        // response. The caller's own rating is returned whole.
        const gated =
          own.some((r) => r.rater_user_id !== userId) &&
          !(await researcherViewOfSession(gateCaller(req), req.params.sessionId)).legacy;
        const visible = gated ? own.map((r) => gateHumanRating(r as unknown as Record<string, unknown>, userId)) : own;
        res.json({
          ratings: visible,
          my_user_id: userId,
          blind: state.blind,
          others_hidden: state.blind && visible.length < ratings.length,
          queue: state.queue,
        });
      } catch (err) {
        log.error({ err }, 'Failed to fetch human ratings');
        res.status(500).json({ error: 'Failed to fetch human ratings' });
      }
    },
  );

  // PUT /admin/api/sessions/:sessionId/human-rating - upsert the calling rater's
  // rating on the six-dimension rubric for an ended session.
  router.put(
    '/admin/api/sessions/:sessionId/human-rating',
    requireRole('therapist', 'researcher'),
    requireSessionClientAccess(),
    async (req, res) => {
      const { sessionId } = req.params;
      try {
        const session = await getSession(sessionId);
        if (!session) return res.status(400).json({ error: 'Session not found' });
        if (session.status !== 'ended') {
          return res.status(400).json({ error: 'Only ended sessions can be rated' });
        }

        const { validateHumanRubric, HUMAN_RUBRIC_VERSION } = await import('../../services/evalCalibration.service.js');
        const validation = validateHumanRubric(req.body);
        if (!validation.ok) return res.status(400).json({ error: validation.error });

        const rating = await upsertSessionHumanRating(
          sessionId,
          req.session.userId!,
          validation.rubric!,
          validation.overallNotes ?? null,
          HUMAN_RUBRIC_VERSION,
        );
        // Queue link (WP2): the rater takes a free slot and the row becomes
        // `rated` once every required rater has submitted.
        const queue = await linkRatingToQueue(sessionId, req.session.userId!);
        res.json({ rating, queue });
      } catch (err) {
        log.error({ err }, `Failed to save human rating for ${sessionId}`);
        res.status(500).json({ error: 'Failed to save human rating' });
      }
    },
  );

  // GET /admin/api/evals/calibration?promptVersion=v1 - judge-vs-human
  // agreement, plus judge-vs-judge agreement for the ensemble (migration 107).
  router.get('/admin/api/evals/calibration', requireRole('therapist', 'researcher'), async (req, res) => {
    try {
      const { computeCalibrationReport, computeJudgeAgreementReport, computeHumanAgreementReport } = await import(
        '../../services/evalCalibration.service.js'
      );
      const { EVAL_PROMPT_VERSION } = await import('../../services/sessionEval.service.js');
      const promptVersion = req.query.promptVersion ? String(req.query.promptVersion) : EVAL_PROMPT_VERSION;
      const [report, availableVersions, judgeAgreement, humanAgreement] = await Promise.all([
        computeCalibrationReport(promptVersion),
        getCalibrationPromptVersions(),
        computeJudgeAgreementReport(promptVersion),
        computeHumanAgreementReport(),
      ]);
      res.json({
        report,
        available_prompt_versions: availableVersions,
        judge_agreement: judgeAgreement,
        human_agreement: humanAgreement,
      });
    } catch (err) {
      log.error({ err }, 'Failed to compute calibration');
      res.status(500).json({ error: 'Failed to compute calibration' });
    }
  });

  // ---- Rating queue (eval program WP2) ----------------------------------

  // GET /admin/api/evals/rating-queue?scope=mine|all&status=open|queued|...
  // Researchers see their org's queue; therapists the rows for sessions on
  // their caseload. Also carries the status counts and the number of crisis
  // events nobody has adjudicated yet (same scope).
  router.get('/admin/api/evals/rating-queue', requireRole('therapist', 'researcher'), async (req, res) => {
    try {
      const scope = await queueScopeFor(req);
      const statusParam =
        typeof req.query.status === 'string' && QUEUE_STATUSES.has(req.query.status)
          ? (req.query.status as RatingQueueStatus | 'open')
          : undefined;
      const { limit } = parsePagination(req.query, { defaultLimit: 200, maxLimit: 1000 });
      const { getSecondRaterFraction } = await import('../../services/ratingSampler.service.js');
      const [items, counts, unadjudicated, secondRaterFraction] = await Promise.all([
        listRatingQueue({
          ...scope,
          userId: req.session.userId!,
          mine: req.query.scope === 'mine',
          status: statusParam,
          limit,
        }),
        getRatingQueueCounts(scope),
        countUnadjudicatedCrisisEvents(scope.scopeTherapistId, scope.orgId),
        getSecondRaterFraction(),
      ]);
      res.json({
        items,
        counts,
        unadjudicated_crisis_events: unadjudicated,
        second_rater_fraction: secondRaterFraction,
        my_user_id: req.session.userId,
      });
    } catch (err) {
      log.error({ err }, 'Failed to list rating queue');
      res.status(500).json({ error: 'Failed to list rating queue' });
    }
  });

  // POST /admin/api/evals/rating-queue/sample - stratified sample into the
  // queue (researcher-only). Body: { size, since?, seed?, dry_run? }.
  router.post('/admin/api/evals/rating-queue/sample', requireRole('researcher'), async (req, res) => {
    try {
      const body = req.body ?? {};
      const size = Number(body.size);
      if (!Number.isInteger(size) || size < 1 || size > 500) {
        return res.status(400).json({ error: 'size must be an integer 1..500' });
      }
      let since: Date | undefined;
      if (body.since !== undefined && body.since !== null && body.since !== '') {
        since = new Date(String(body.since));
        if (Number.isNaN(since.getTime())) return res.status(400).json({ error: 'since must be a date' });
      }
      const seed = body.seed === undefined || body.seed === null ? undefined : Number(body.seed);
      if (seed !== undefined && !Number.isInteger(seed))
        return res.status(400).json({ error: 'seed must be an integer' });
      const { enqueueStratifiedSample } = await import('../../services/ratingSampler.service.js');
      const result = await enqueueStratifiedSample({
        size,
        since,
        seed,
        dryRun: body.dry_run === true,
        enqueuedBy: req.session.userId ?? null,
      });
      res.json(result);
    } catch (err) {
      log.error({ err }, 'Failed to sample rating queue');
      res.status(500).json({ error: 'Failed to sample rating queue' });
    }
  });

  // POST /admin/api/evals/rating-queue/enqueue - push specific sessions
  // (judge-disagreement list or by hand). Body: { session_ids, source }.
  // Researcher-only and org-scoped: sessions outside the caller's org are
  // reported as skipped, never enqueued.
  router.post('/admin/api/evals/rating-queue/enqueue', requireRole('researcher'), async (req, res) => {
    try {
      const body = req.body ?? {};
      const source = body.source === 'disagreement' ? 'disagreement' : body.source === 'manual' ? 'manual' : null;
      if (!source) return res.status(400).json({ error: "source must be 'disagreement' or 'manual'" });
      const ids: unknown = body.session_ids;
      if (
        !Array.isArray(ids) ||
        ids.length === 0 ||
        ids.length > 200 ||
        !ids.every((id) => typeof id === 'string' && id)
      ) {
        return res.status(400).json({ error: 'session_ids must be 1..200 session ids' });
      }
      const callerOrgId = await orgIdFor(req);
      const allowed: string[] = [];
      const denied: string[] = [];
      for (const id of ids as string[]) {
        const ok = await mayCareTeamAccessSession(req.session.userRole, req.session.userId, id, {
          caseworkerPolicy: 'deny',
          callerOrgId,
        });
        (ok ? allowed : denied).push(id);
      }
      const { enqueueSessions } = await import('../../services/ratingSampler.service.js');
      const result = await enqueueSessions(allowed, source, req.session.userId ?? null);
      res.json({ inserted: result.inserted, skipped: [...result.skipped, ...denied] });
    } catch (err) {
      log.error({ err }, 'Failed to enqueue sessions for rating');
      res.status(500).json({ error: 'Failed to enqueue sessions for rating' });
    }
  });

  // POST /admin/api/evals/rating-queue/:id/claim - take the row (or its
  // second-rater slot). 404 outside the caller's scope; 409 when not claimable.
  router.post('/admin/api/evals/rating-queue/:id/claim', requireRole('therapist', 'researcher'), async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid queue id' });
      const row = await getRatingQueueRow(id);
      if (!row || !(await mayAccessQueueRow(req, row))) return res.status(404).json({ error: 'Not found' });
      const claimed = await claimRatingQueueRow(id, req.session.userId!);
      if (!claimed)
        return res
          .status(409)
          .json({ error: 'Queue item is not claimable (already rated, skipped, or fully assigned)' });
      res.json({ item: claimed });
    } catch (err) {
      log.error({ err }, 'Failed to claim rating queue item');
      res.status(500).json({ error: 'Failed to claim rating queue item' });
    }
  });

  // POST /admin/api/evals/rating-queue/:id/skip - drop an open row.
  router.post('/admin/api/evals/rating-queue/:id/skip', requireRole('therapist', 'researcher'), async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid queue id' });
      const row = await getRatingQueueRow(id);
      if (!row || !(await mayAccessQueueRow(req, row))) return res.status(404).json({ error: 'Not found' });
      const skipped = await skipRatingQueueRow(id, req.session.userId!);
      if (!skipped) return res.status(409).json({ error: 'Queue item is not open' });
      res.json({ item: skipped });
    } catch (err) {
      log.error({ err }, 'Failed to skip rating queue item');
      res.status(500).json({ error: 'Failed to skip rating queue item' });
    }
  });

  // POST /admin/api/evals/drift-alerts/:alertId/ack - acknowledge a drift alert.
  router.post(
    '/admin/api/evals/drift-alerts/:alertId/ack',
    requireRole('therapist', 'researcher'),
    async (req, res) => {
      try {
        const alert = await acknowledgeDriftAlert(Number(req.params.alertId), req.session.userId!);
        if (!alert) return res.status(404).json({ error: 'Alert not found or already acknowledged' });
        res.json({ alert });
      } catch (err) {
        log.error({ err }, 'Failed to acknowledge drift alert');
        res.status(500).json({ error: 'Failed to acknowledge drift alert' });
      }
    },
  );

  return router;
}

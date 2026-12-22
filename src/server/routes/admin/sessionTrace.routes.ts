// Admin session trace (harness PRD S1): ONE timeline for a session and the
// sessions that are the same story (a voice call, the typed chat it was
// handed to, a recovery call), with a header that answers "why did this
// session end this way?". Assembly: services/sessionTrace.service.ts.
import { Router } from 'express';
import { requireFullContent } from '../../middleware/auth.js';
import { requireSessionClientAccess } from '../../middleware/caseload.js';
import { getSessionTrace } from '../../services/sessionTrace.service.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('sessionTraceRoutes');

function wholeNumber(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^\d{1,7}$/.test(value)) return undefined;
  return Number(value);
}

export default function sessionTraceRoutes(): Router {
  const router = Router();

  // GET /admin/api/sessions/:sessionId/trace - the session trace.
  //
  // Same gates as the transcript (GET /admin/api/sessions/:sessionId): the
  // full-content tier only, and the caller's caseload (therapist) or
  // organisation (researcher) must cover the session; out of scope is a 404.
  // The other sessions of the story belong to the same participant, so the one
  // check covers them. Content is served per viewer exactly as the transcript
  // and crisis routes serve it (services/sessionTraceServing.ts).
  //
  // Query: `limit` (default 1500, at most 3000) and `offset` window a very
  // long story; `around=<event id>` returns the window holding that event (a
  // deep link). The header, the causal chain and the lane counts always cover
  // the whole story.
  router.get(
    '/admin/api/sessions/:sessionId/trace',
    requireFullContent,
    requireSessionClientAccess(),
    async (req, res) => {
      const { sessionId } = req.params;
      try {
        const around =
          typeof req.query.around === 'string' && req.query.around.length <= 200 ? req.query.around : undefined;
        const trace = await getSessionTrace(
          sessionId,
          { role: req.session.userRole, userId: req.session.userId },
          { offset: wholeNumber(req.query.offset), limit: wholeNumber(req.query.limit), around },
        );
        if (!trace) return res.status(404).json({ error: 'Session not found' });
        res.json(trace);
      } catch (err) {
        log.error({ err }, 'Failed to assemble the session trace');
        res.status(500).json({ error: 'Failed to assemble the session trace' });
      }
    },
  );

  return router;
}

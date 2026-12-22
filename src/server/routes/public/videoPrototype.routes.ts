// Video input prototype: STAGE ONLY, NOT PART OF THE STUDY
// (services/videoPrototype.service.ts holds the decision and the three locks).
//
//   POST /api/sessions/:sessionId/video-grant   { event, reason? }
//
// The browser that owns a voice call reports each step of a camera grant
// (offered, accepted, declined, started, stopped). The server answers whether
// the step may happen and records it. No picture ever reaches this route: the
// body is an event name and at most a reason from a fixed list.
//
// Outside the stage deployment the route answers 404, like a path that does
// not exist, before anything is read.
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { handleVideoGrantEvent, isStageDeployment } from '../../services/videoPrototype.service.js';
import { isVideoGrantEvent } from '../../../shared/videoPrototype.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('videoPrototypeRoutes');

export default function videoPrototypeRoutes(): Router {
  const router = Router();

  // A grant is a handful of requests; this is the backstop against a loop.
  const limiter = rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: true, legacyHeaders: false });

  router.post('/api/sessions/:sessionId/video-grant', limiter, async (req, res) => {
    if (!isStageDeployment()) return res.status(404).json({ error: 'Not found' });
    try {
      const { sessionId } = req.params;
      const body = (req.body ?? {}) as { event?: unknown; reason?: unknown };
      if (!isVideoGrantEvent(body.event)) return res.status(400).json({ error: 'Unknown event' });
      // Only the browser session that created the call (recorded at the mint).
      if (!req.session?.ownedSessions?.includes(sessionId)) {
        return res.status(403).json({ error: 'Access denied' });
      }
      res.json(
        await handleVideoGrantEvent({ session: req.session, sessionId, event: body.event, reason: body.reason }),
      );
    } catch (err) {
      // Fail closed: the browser treats anything but `allowed: true` as no.
      log.error({ err }, 'video grant event failed');
      res.status(500).json({ allowed: false, recorded: false });
    }
  });

  return router;
}

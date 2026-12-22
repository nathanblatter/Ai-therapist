// Crisis card delivery over plain HTTP (harness PRD wave 3, audit rows 1 and
// 2): the channel that does not depend on the participant's socket, which is
// known to fail on some network paths (client/main/lib/participantSocket.ts).
//
//   GET  /api/sessions/:sessionId/crisis-cards/pending   the unconfirmed card
//                                                        (read-only)
//   POST /api/sessions/:sessionId/crisis-cards/ack       "it is on my screen"
//
// Both are rate-limited per client address, as the neighbouring participant
// beacons are (clientEvents.routes.ts, engagementEvents.routes.ts). The limits
// are far above what one page sends (a poll every 5 s while its socket is
// down; a handful of confirmations per card) and leave room for several
// participants behind one campus address. A refused poll is read by the
// browser as "ask again"; a refused confirmation is retried by it later.
//
// Both are for the session's OWN participant only (isSessionOwner): the
// browser that created the session, or the logged-in user it belongs to.
// Staff never pass, whatever their organization: a member of staff must not
// be handed a participant's card as if it were theirs, and must not be able
// to record that a participant saw one. Anyone else gets a 404 for a session
// that does not exist and a 403 otherwise, with no card either way.
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { getSessionAccessInfo } from '../../db/index.js';
import { isSessionOwner } from '../../utils/sessionOwnership.js';
import { acknowledgeCards, pendingCardsForPoll } from '../../services/crisisCardDelivery.service.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('crisisCardsRoutes');

/** Requests per minute per client address. */
export const CARD_POLL_LIMIT_PER_MIN = 240;
export const CARD_ACK_LIMIT_PER_MIN = 120;

export default function crisisCardsRoutes(): Router {
  const router = Router();
  const pollLimiter = rateLimit({
    windowMs: 60_000,
    limit: CARD_POLL_LIMIT_PER_MIN,
    standardHeaders: true,
    legacyHeaders: false,
  });
  const ackLimiter = rateLimit({
    windowMs: 60_000,
    limit: CARD_ACK_LIMIT_PER_MIN,
    standardHeaders: true,
    legacyHeaders: false,
  });

  // GET .../crisis-cards/pending - the card the server is still waiting to
  // have confirmed for this session, if any. Asked by the browser while its
  // socket is not connected and when the tab becomes visible again. An error
  // answers 500, which the browser reads as "ask again", never as "none".
  router.get('/api/sessions/:sessionId/crisis-cards/pending', pollLimiter, async (req, res) => {
    const { sessionId } = req.params;
    try {
      const session = await getSessionAccessInfo(sessionId);
      if (!session) return res.status(404).json({ error: 'Session not found' });
      if (!isSessionOwner(req, session, sessionId)) return res.status(403).json({ error: 'Access denied' });
      res.set('Cache-Control', 'no-store');
      res.json(await pendingCardsForPoll(sessionId));
    } catch (err) {
      log.error({ err }, 'Failed to read pending crisis cards');
      res.status(500).json({ error: 'Failed to read pending crisis cards' });
    }
  });

  // POST .../crisis-cards/ack - the browser confirms that these cards are on
  // the participant's screen (body: { emitIds: string[], surface }). The same
  // confirmation the socket carries, for a browser without one. `surface:
  // 'closed_unseen'` says the card was closed while it was not on screen,
  // which is recorded and is not a confirmation.
  router.post('/api/sessions/:sessionId/crisis-cards/ack', ackLimiter, async (req, res) => {
    const { sessionId } = req.params;
    try {
      const session = await getSessionAccessInfo(sessionId);
      if (!session) return res.status(404).json({ error: 'Session not found' });
      if (!isSessionOwner(req, session, sessionId)) return res.status(403).json({ error: 'Access denied' });
      const body = (req.body ?? {}) as { emitIds?: unknown; surface?: unknown };
      const result = await acknowledgeCards({
        sessionId,
        emitIds: body.emitIds,
        surface: body.surface,
        channel: 'http',
      });
      if (!result.accepted) return res.status(400).json({ error: 'emitIds[] and a known surface are required' });
      res.json({ ok: true, recorded: result.recorded });
    } catch (err) {
      log.error({ err }, 'Failed to record a crisis card confirmation');
      res.status(500).json({ error: 'Failed to record the confirmation' });
    }
  });

  return router;
}

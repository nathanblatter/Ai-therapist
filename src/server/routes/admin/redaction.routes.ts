// Redaction-verification API (researcher only): review and correct the
// auto-redacted message content. Mounted before the /redact SSR catch-all.
// Organization scoping (ai-therapist-272): the queue and backlog count are
// scoped to the caller's org in SQL (anonymous sessions: irb-study org only);
// the by-id correct/approve writes go through requireMessageClientAccess,
// which 404s a message whose session owner is outside the caller's org.
import { Router, type Request } from 'express';
import { requireRole } from '../../middleware/auth.js';
import { requireMessageClientAccess } from '../../middleware/caseload.js';
import { orgIdFor } from '../../middleware/org.js';
import {
  getRandomRedactedMessages,
  countLeakCheckBacklog,
  updateRedactedContent,
  approveRedaction,
  logDataAccess,
} from '../../db/index.js';
import { loadGateContext } from '../../services/researcherRedactionGate.service.js';

import { createLogger } from '../../utils/logger.js';

const log = createLogger('redactionRoutes');

/** The caller's org; orgIdFor throws on lookup failure (-> 500). Null means
 *  unauthenticated, impossible past requireRole — fail closed, never unscoped. */
async function callerOrgId(req: Request): Promise<number> {
  const orgId = await orgIdFor(req);
  if (orgId === null) throw new Error('[redaction] unauthenticated caller reached a scoped read');
  return orgId;
}

/**
 * A correction or an approval changes what the working-alliance judge may
 * read of the session (ai-therapist-173): the corrected text, or a message
 * the leak check had withheld and the reviewer has now released. Tell the
 * rating job, fire-and-forget. It does nothing unless
 * system_config.alliance_markers is enabled, and it can never fail the
 * review request.
 */
function notifyAllianceRatingOfReview(messageId: string): void {
  import('../../services/allianceRating.service.js')
    .then((m) => m.maybeRateAllianceAfterLeakReview(messageId))
    .catch((err) => log.error({ err }, 'alliance rating after review could not start (non-fatal)'));
  // The session-features judge (ai-therapist-172) reads the same messages
  // under the same rule: same notification, behind its own switch
  // (system_config.session_features, default off).
  import('../../services/sessionFeatures.service.js')
    .then((m) => m.maybeExtractFeaturesAfterLeakReview(messageId))
    .catch((err) => log.error({ err }, 'session features after review could not start (non-fatal)'));
}

export default function redactionRoutes(): Router {
  const router = Router();

  // GET /redact/api/messages - review queue: leak-flagged messages first
  // (ai-therapist-262), then errored checks (ai-therapist-288), then a random
  // sample; plus the size of each backlog.
  router.get('/redact/api/messages', requireRole('researcher'), async (req, res) => {
    try {
      const orgId = await callerOrgId(req);
      // Researcher redaction gate (harness audit row 14). Redaction Review
      // exists to show a reviewer text nobody has verified yet, so it cannot
      // be gated like a transcript. With the switch on it is narrowed to what
      // the gate's own rule allows and put on record:
      //   - rows of a session that is still LIVE are shown only to a
      //     researcher on safety-monitoring duty (the live-content rule);
      //   - every read of the queue is a row in the data-access audit, naming
      //     the messages that were shown.
      // Switch off: the query, the response and the audit are what they were.
      const gate = await loadGateContext({ role: req.session.userRole, userId: req.session.userId });
      const [messages, backlog] = await Promise.all([
        gate.applies && !gate.onDuty
          ? getRandomRedactedMessages(orgId, { excludeActiveSessions: true })
          : getRandomRedactedMessages(orgId),
        countLeakCheckBacklog(orgId),
      ]);
      if (gate.applies) {
        void logDataAccess({
          accessedBy: req.session.userId ?? null,
          role: req.session.userRole ?? null,
          action: 'redaction_review_view',
          detail: {
            gate: gate.onDuty ? 'on_duty' : 'review_queue',
            live_sessions_excluded: !gate.onDuty,
            message_ids: messages.map((m) => String(m.message_id)),
          },
        });
      }
      res.json({
        messages,
        flagged_unreviewed: backlog.flaggedUnreviewed,
        errored_unreviewed: backlog.erroredUnreviewed,
      });
    } catch (err) {
      log.error({ err }, 'Failed to fetch redacted messages');
      res.status(500).json({ error: 'Failed to fetch messages' });
    }
  });

  // PUT /redact/api/messages/:id - save corrected redacted content
  router.put(
    '/redact/api/messages/:id',
    requireRole('researcher'),
    requireMessageClientAccess('id'),
    async (req, res) => {
      const { id } = req.params;
      const { content_redacted } = req.body;

      if (content_redacted === undefined) {
        return res.status(400).json({ error: 'content_redacted field is required' });
      }

      try {
        // Accountability (091): the correction and its redaction_review_log row
        // are written together, stamped with the reviewing researcher.
        const updated = await updateRedactedContent(id, content_redacted, req.session.userId ?? null);
        if (!updated) {
          return res.status(404).json({ error: 'Message not found' });
        }
        res.json({ success: true });
        notifyAllianceRatingOfReview(id);
      } catch (err) {
        log.error({ err }, 'Failed to update redacted content');
        res.status(500).json({ error: 'Failed to update message' });
      }
    },
  );

  // POST /redact/api/messages/:id/approve - record a no-change sign-off
  // (reviewer inspected the sampled message and the auto-redaction stands).
  router.post(
    '/redact/api/messages/:id/approve',
    requireRole('researcher'),
    requireMessageClientAccess('id'),
    async (req, res) => {
      const { id } = req.params;
      // The approval is of the text the reviewer was shown: the queue sends
      // redacted_sha256 with each row and the approval sends it back.
      const shown: unknown = (req.body as { redacted_sha256?: unknown } | undefined)?.redacted_sha256;
      if (typeof shown !== 'string' || !/^[0-9a-f]{64}$/.test(shown)) {
        return res.status(400).json({
          error: 'redacted_sha256 (from the review queue row) is required: an approval is of the text that was shown',
        });
      }
      try {
        const outcome = await approveRedaction(id, req.session.userId ?? null, shown);
        if (outcome === 'not_found') {
          return res.status(404).json({ error: 'Message not found' });
        }
        if (outcome === 'not_redacted') {
          return res.status(409).json({ error: 'This message has no redacted text to approve', code: outcome });
        }
        if (outcome === 'text_changed') {
          return res.status(409).json({
            error: 'The redacted text changed after it was shown to you. Reload and review the current text.',
            code: outcome,
          });
        }
        res.json({ success: true });
        notifyAllianceRatingOfReview(id);
      } catch (err) {
        log.error({ err }, 'Failed to record redaction approval');
        res.status(500).json({ error: 'Failed to record approval' });
      }
    },
  );

  return router;
}

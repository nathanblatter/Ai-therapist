// Participant-experience endpoints (harness PRD P1, P2, P3).
//
//   GET  /api/config/participant-experience   the three switches, for the browser
//   GET  /api/opening-contract/status         P1: has this participant acknowledged?
//   POST /api/opening-contract/acknowledge    P1: record the acknowledgement
//   GET  /api/sessions/:sessionId/ending      P3: how the session ended, server-decided
//   POST /api/sessions/:sessionId/ending/screen   P3: what the browser showed
//
// Every switch answer is fail-safe (services/participantExperience.service):
// an error here answers "off", never a 500 the browser has to interpret.
import { Router } from 'express';
import { getSessionAccessInfo } from '../../db/index.js';
import { isSessionOwner, mayAccessSession } from '../../utils/sessionOwnership.js';
import { getParticipantExperienceFlags, openingContractEnabled } from '../../services/participantExperience.service.js';
import { acknowledgeOpeningContract, getOpeningContractStatus } from '../../services/openingContract.service.js';
import { getSessionEndingView, recordEndScreen } from '../../services/sessionEnding.service.js';
import { PARTICIPANT_EXPERIENCE_OFF } from '../../../shared/participantExperience.js';
import { isStageDeployment, videoPrototypeOpen } from '../../services/videoPrototype.service.js';
import { VIDEO_PROTOTYPE_HINT_KEY } from '../../../shared/videoPrototype.js';
import { OPENING_CONTRACT_VERSION } from '../../../shared/participantWording.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('participantExperienceRoutes');

export default function participantExperienceRoutes(): Router {
  const router = Router();

  // GET /api/config/participant-experience - the three switches. Public, like
  // /api/config/features. Any failure answers all-off.
  //
  // Video input prototype (stage only, not part of the study): when, and only
  // when, every lock holds for this browser session, the answer carries one
  // more key. With any lock closed the body is exactly the three switches, as
  // it was; outside stage nothing more is even read.
  router.get('/api/config/participant-experience', async (req, res) => {
    try {
      const flags = await getParticipantExperienceFlags();
      if (isStageDeployment() && (await videoPrototypeOpen(req.session))) {
        return res.json({ ...flags, [VIDEO_PROTOTYPE_HINT_KEY]: true });
      }
      res.json(flags);
    } catch (err) {
      log.error({ err }, 'Failed to read the participant-experience switches; answering off');
      res.json({ ...PARTICIPANT_EXPERIENCE_OFF });
    }
  });

  // GET /api/opening-contract/status - is the contract on, and has this
  // participant acknowledged the current wording? With the switch off the
  // answer is `enabled: false` and nothing is looked up.
  router.get('/api/opening-contract/status', async (req, res) => {
    try {
      if (!(await openingContractEnabled()) || !req.session) {
        return res.json({
          enabled: false,
          version: OPENING_CONTRACT_VERSION,
          acknowledged: false,
          acknowledgedAt: null,
        });
      }
      const status = await getOpeningContractStatus(req.session);
      res.json({ enabled: true, ...status });
    } catch (err) {
      log.error({ err }, 'Failed to read the opening contract status; answering off');
      res.json({ enabled: false, version: OPENING_CONTRACT_VERSION, acknowledged: false, acknowledgedAt: null });
    }
  });

  // POST /api/opening-contract/acknowledge - record that the participant
  // acknowledged wording `version`. Refused while the switch is off, so the
  // record only ever holds acknowledgements of a screen that was shown.
  router.post('/api/opening-contract/acknowledge', async (req, res) => {
    try {
      if (!(await openingContractEnabled())) {
        return res.status(409).json({ error: 'opening_contract_off' });
      }
      if (!req.session) {
        return res.status(500).json({ error: 'No session available to record the acknowledgement' });
      }
      const result = await acknowledgeOpeningContract(
        req.session,
        (req.body as { version?: unknown } | undefined)?.version,
      );
      if (!result.ok) {
        // The browser is showing an older wording: it re-fetches and shows the current one.
        return res.status(409).json({ error: 'stale_contract_version', currentVersion: result.currentVersion });
      }
      res.json({
        success: true,
        version: result.version,
        acknowledgedAt: result.acknowledgedAt,
        recorded: result.recorded,
      });
    } catch (err) {
      log.error({ err }, 'Failed to record the opening contract acknowledgement');
      res.status(500).json({ error: 'Failed to record the acknowledgement' });
    }
  });

  // GET /api/sessions/:sessionId/ending - how this session ended, as the
  // server classifies it, with the facts the end screen may state (the owner,
  // and staff under the organization / caseload rule). Internal data, not behind the honest_endings switch: with the
  // switch off the browser simply does not ask.
  router.get('/api/sessions/:sessionId/ending', async (req, res) => {
    try {
      const { sessionId } = req.params;
      const session = await getSessionAccessInfo(sessionId);
      if (!session) return res.status(404).json({ error: 'Session not found' });
      if (!(await mayAccessSession(req, session, sessionId))) return res.status(403).json({ error: 'Access denied' });
      const view = await getSessionEndingView(sessionId);
      if (!view) return res.status(404).json({ error: 'Session not found' });
      res.json(view);
    } catch (err) {
      log.error({ err }, 'Failed to read how a session ended');
      res.status(500).json({ error: 'Failed to read how the session ended' });
    }
  });

  // POST /api/sessions/:sessionId/ending/screen - the browser reports what it
  // showed when the session ended (owner only). With honest_endings off this
  // is how "ended on a generic message" is counted.
  router.post('/api/sessions/:sessionId/ending/screen', async (req, res) => {
    try {
      const { sessionId } = req.params;
      const session = await getSessionAccessInfo(sessionId);
      if (!session) return res.status(404).json({ error: 'Session not found' });
      // Owner only, staff included: this row says what the participant saw.
      if (!isSessionOwner(req, session, sessionId)) return res.status(403).json({ error: 'Access denied' });
      const recorded = await recordEndScreen(sessionId, (req.body as { screen?: unknown } | undefined)?.screen);
      res.json({ recorded });
    } catch (err) {
      log.error({ err }, 'Failed to record the end screen');
      res.status(500).json({ error: 'Failed to record the end screen' });
    }
  });

  return router;
}

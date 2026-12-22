// Admin content-retention / data-wipe endpoints (researcher only).
import { Router } from 'express';
import { requireRole } from '../../middleware/auth.js';
import { staffReadScope } from '../../middleware/caseload.js';
import { parsePagination } from '../../utils/pagination.js';
import {
  updateRetentionSettings,
  executeContentWipe,
  getWipeStats,
  getSchedulerStatus,
} from '../../services/contentWipe.service.js';
import {
  getContentWipeLog,
  getDataDeletionLog,
  getRedactionBacklog,
  getUnverifiedSessionBreakdown,
} from '../../db/index.js';
import { researcherRedactionGateEnabled } from '../../services/researcherRedactionGate.service.js';
import { redactionHealthSnapshot } from '../../services/redactionHealth.service.js';
import {
  getDataRetentionSettings,
  updateDataRetentionSettings,
  enforceRetention,
  getSchedulerStatus as getRetentionSchedulerStatus,
  type DataRetentionSettings,
} from '../../services/dataRetention.service.js';

import { createLogger } from '../../utils/logger.js';

const log = createLogger('contentRetentionRoutes');

export default function contentRetentionRoutes(): Router {
  const router = Router();

  // GET /admin/api/content-retention - settings + stats
  router.get('/admin/api/content-retention', requireRole('researcher'), async (_req, res) => {
    try {
      const stats = await getWipeStats();
      const schedulerStatus = getSchedulerStatus();
      // Redaction health (ai-therapist-485): whether the end-of-session job is
      // failing in this process, and how many ended sessions still lack a
      // redacted transcript. Best-effort: a failed count must not hide the
      // rest of the page.
      let backlog = null;
      try {
        backlog = await getRedactionBacklog();
      } catch (err) {
        log.error({ err }, 'Failed to count the redaction backlog');
      }
      // Redaction verified before research use (harness PRD R3): how many
      // ended sessions hold content a researcher would not be served under
      // the redaction gate, by reason, so "0 or explained" can be answered
      // from this page. Counted whether or not the gate is on. Best-effort,
      // and null (never 0) when the count could not be made.
      let unverified = null;
      try {
        unverified = await getUnverifiedSessionBreakdown();
      } catch (err) {
        log.error({ err }, 'Failed to count unverified sessions');
      }
      res.json({
        ...stats,
        scheduler: schedulerStatus,
        redaction_health: { job: redactionHealthSnapshot(), backlog },
        redaction_verification: { gate_enabled: await researcherRedactionGateEnabled(), unverified },
      });
    } catch (err) {
      log.error({ err }, 'Failed to fetch content retention stats');
      res.status(500).json({ error: 'Failed to fetch content retention stats' });
    }
  });

  // PUT /admin/api/content-retention - update settings
  router.put('/admin/api/content-retention', requireRole('researcher'), async (req, res) => {
    const { settings } = req.body;

    if (!settings) {
      return res.status(400).json({ error: 'Settings are required' });
    }
    if (typeof settings.enabled !== 'boolean') {
      return res.status(400).json({ error: 'enabled must be a boolean' });
    }
    if (
      typeof settings.retention_hours !== 'number' ||
      settings.retention_hours < 1 ||
      settings.retention_hours > 8760
    ) {
      return res.status(400).json({ error: 'retention_hours must be between 1 and 8760 (1 year)' });
    }
    const timeRegex = /^([0-1]?[0-9]|2[0-3]):[0-5][0-9]$/;
    if (!timeRegex.test(settings.wipe_time)) {
      return res.status(400).json({ error: 'wipe_time must be in HH:MM format' });
    }
    if (typeof settings.require_redaction_complete !== 'boolean') {
      return res.status(400).json({ error: 'require_redaction_complete must be a boolean' });
    }

    try {
      const updatedSettings = await updateRetentionSettings(settings, req.session.username!);
      res.json({ success: true, settings: updatedSettings });
    } catch (err) {
      log.error({ err }, 'Failed to update content retention settings');
      res.status(500).json({ error: 'Failed to update content retention settings' });
    }
  });

  // POST /admin/api/content-retention/wipe - trigger a manual wipe
  router.post('/admin/api/content-retention/wipe', requireRole('researcher'), async (req, res) => {
    try {
      const result = await executeContentWipe('manual', req.session.username);
      if (result.success) {
        res.json({
          success: true,
          wipeId: result.wipeId,
          messagesWiped: result.messagesWiped,
          messagesSkipped: result.messagesSkipped,
        });
      } else {
        res.status(500).json({ success: false, error: result.error });
      }
    } catch (err) {
      log.error({ err }, 'Failed to execute content wipe');
      res.status(500).json({ error: 'Failed to execute content wipe' });
    }
  });

  // GET /admin/api/content-retention/log - wipe history
  router.get('/admin/api/content-retention/log', requireRole('researcher'), async (req, res) => {
    const { limit, offset } = parsePagination(req.query, { defaultLimit: 50, maxLimit: 500 });

    try {
      const { wipes, total } = await getContentWipeLog(limit, offset);
      res.json({ wipes, total, limit, offset });
    } catch (err) {
      log.error({ err }, 'Failed to fetch content wipe log');
      res.status(500).json({ error: 'Failed to fetch content wipe log' });
    }
  });

  // ---- Data retention (ai-therapist-97): recordings age-out + wiped-user grace ----

  // GET /admin/api/data-retention - settings + scheduler status
  router.get('/admin/api/data-retention', requireRole('researcher'), async (_req, res) => {
    try {
      const settings = await getDataRetentionSettings();
      res.json({ settings, scheduler: getRetentionSchedulerStatus() });
    } catch (err) {
      log.error({ err }, 'Failed to fetch data retention settings');
      res.status(500).json({ error: 'Failed to fetch data retention settings' });
    }
  });

  // PUT /admin/api/data-retention - update settings (restarts scheduler)
  router.put('/admin/api/data-retention', requireRole('researcher'), async (req, res) => {
    const { settings } = req.body as { settings?: DataRetentionSettings };
    if (!settings) return res.status(400).json({ error: 'Settings are required' });
    if (typeof settings.enabled !== 'boolean') return res.status(400).json({ error: 'enabled must be a boolean' });
    if (
      typeof settings.recordings_retention_days !== 'number' ||
      settings.recordings_retention_days < 1 ||
      settings.recordings_retention_days > 3650
    ) {
      return res.status(400).json({ error: 'recordings_retention_days must be between 1 and 3650' });
    }
    if (
      typeof settings.wiped_user_grace_days !== 'number' ||
      settings.wiped_user_grace_days < 0 ||
      settings.wiped_user_grace_days > 3650
    ) {
      return res.status(400).json({ error: 'wiped_user_grace_days must be between 0 and 3650' });
    }
    if (!/^([0-1]?[0-9]|2[0-3]):[0-5][0-9]$/.test(settings.run_time)) {
      return res.status(400).json({ error: 'run_time must be in HH:MM format' });
    }
    try {
      const updated = await updateDataRetentionSettings(settings, req.session.username!);
      res.json({ success: true, settings: updated });
    } catch (err) {
      log.error({ err }, 'Failed to update data retention settings');
      res.status(500).json({ error: 'Failed to update data retention settings' });
    }
  });

  // POST /admin/api/data-retention/run - manual enforcement pass
  router.post('/admin/api/data-retention/run', requireRole('researcher'), async (req, res) => {
    try {
      const result = await enforceRetention('manual', req.session.username);
      res.json({ success: true, ...result });
    } catch (err) {
      log.error({ err }, 'Failed to run data retention');
      res.status(500).json({ error: 'Failed to run data retention' });
    }
  });

  // GET /admin/api/data-retention/log - data_deletion_log page
  router.get('/admin/api/data-retention/log', requireRole('researcher'), async (req, res) => {
    const { limit, offset } = parsePagination(req.query, { defaultLimit: 50, maxLimit: 500 });
    try {
      // Entries name a participant and a session: only those the caller may
      // read (db/staffScope.ts).
      const { entries, total } = await getDataDeletionLog(limit, offset, await staffReadScope(req));
      res.json({ entries, total, limit, offset });
    } catch (err) {
      log.error({ err }, 'Failed to fetch data deletion log');
      res.status(500).json({ error: 'Failed to fetch data deletion log' });
    }
  });

  return router;
}

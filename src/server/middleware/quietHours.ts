// Blocks NEW participant sessions during quiet hours (10:00 PM - 6:00 AM
// America/Denver, per the Phase 2 IRB application and consent form). Only
// participants are gated: researcher/therapist/caseworker accounts must be
// able to work overnight (crisis review), demo accounts are not study
// participants, and sandbox users are internal testers. Sessions already in
// progress are never cut off — this middleware sits only on session-start
// routes (/api/chat/start, /api/live/session, /api/grok/session).
import type { Request, Response, NextFunction } from 'express';
import { getQuietHoursStatus, getQuietHoursStatusForOrgConfig } from '../utils/quietHours.js';
import { getOrgConfig } from '../utils/orgConfig.js';

import { createLogger } from '../utils/logger.js';

const log = createLogger('quietHoursMiddleware');

/**
 * Whether this request resumes a session that OpenAI's content filter
 * terminated, rather than starting a new one.
 *
 * `recovery` is the voice path; `continued_from` is the text fallback. Both mean
 * the participant was already mid-conversation — and in the observed 2026-09-11
 * incident had just disclosed suicidal intent when the platform cut them off.
 * Gates that exist to stop someone STARTING a session must not strand them
 * there.
 */
export function isCrisisContinuation(req: Request): boolean {
  return req.body?.recovery === true || typeof req.body?.continued_from === 'string';
}

export function requireOutsideQuietHours(req: Request, res: Response, next: NextFunction): void {
  const role = req.session?.userRole ?? 'participant';
  if (role !== 'participant' || req.session?.isSandbox) {
    next();
    return;
  }
  // Quiet hours block NEW sessions. Resuming after a content-filter termination
  // is not a new session — and 10pm-6am is precisely when a participant in
  // crisis is most likely to be alone. Blocking the assistant's return here
  // would make the overnight window the one where we hang up and stay hung up.
  if (isCrisisContinuation(req)) {
    log.warn('Bypassed for a crisis continuation — resuming a terminated session.');
    next();
    return;
  }

  // Non-research orgs (e.g., service/welfare agencies) use their org-configured
  // quiet hours (default off) rather than the IRB study's global Mountain Time
  // overnight block. When req.session.orgId is absent (anonymous / tests), keep
  // the synchronous global check unchanged.
  const orgId = req.session?.orgId;
  if (typeof orgId === 'number') {
    void getOrgConfig(orgId)
      .then((orgCfg) => {
        const status =
          orgCfg && !orgCfg.isResearchOrg ? getQuietHoursStatusForOrgConfig(orgCfg.quietHours) : getQuietHoursStatus();
        if (!status.active) {
          next();
          return;
        }
        res.status(403).json({
          error: 'quiet_hours',
          message:
            orgCfg && !orgCfg.isResearchOrg
              ? 'This service is currently outside its scheduled support hours. If you need immediate help, please use the crisis resources shown.'
              : 'The app is closed overnight (10:00 PM to 6:00 AM Mountain Time). ' +
                'If you need support right now, please use the crisis resources shown.',
          quietHours: status,
        });
      })
      .catch(() => next());
    return;
  }

  const status = getQuietHoursStatus();
  if (!status.active) {
    next();
    return;
  }
  res.status(403).json({
    error: 'quiet_hours',
    message:
      'The app is closed overnight (10:00 PM to 6:00 AM Mountain Time). ' +
      'If you need support right now, please use the crisis resources shown.',
    quietHours: status,
  });
}

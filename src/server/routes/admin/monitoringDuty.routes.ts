// Safety-monitoring duty (harness PRD R3, ai-therapist-491): a researcher's
// own declaration that they are monitoring live sessions for safety.
//
// The consent wording says "researchers on safety-monitoring duty may view any
// live conversation". Until the researcher redaction gate, nothing recorded
// who that was: any researcher read raw content while a session was active.
// With the gate on (system_config.researcher_redaction_gate), raw content of
// an active session goes to a researcher only while a declaration made here
// is in force (services/researcherRedactionGate.service.ts). With the gate
// off a declaration is still recorded and changes nothing.
//
// There is no roster in the application (the on-call is a phone number, not
// an account), so the declaration is self-made, explicit, and audit-logged:
// each start and end is a row in the data-access audit (data_access_log),
// which is also where the state is read from. It lapses after
// MONITORING_DUTY_HOURS and must be declared again.
//
// Ending duty also takes the researcher's sockets out of the live rooms of
// sessions that are not crisis-flagged, so the raw stream stops with the
// declaration.
import { Router } from 'express';
import { requireRole } from '../../middleware/auth.js';
import {
  endMonitoringDuty,
  getMonitoringDutyState,
  researcherRedactionGateEnabled,
  startMonitoringDuty,
} from '../../services/researcherRedactionGate.service.js';
import { getSessionGateStates } from '../../db/index.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('monitoringDutyRoutes');

interface RoomSocket {
  rooms: Set<string>;
  leave: (room: string) => unknown;
}

/**
 * After duty ends, with the gate on: leave every session room whose session
 * does not carry a crisis flag (those stay open for response). Best-effort; a
 * failure is logged and the next join is still gated.
 */
export async function leaveLiveRoomsAfterDuty(userId: number): Promise<void> {
  try {
    if (!global.io || !(await researcherRedactionGateEnabled())) return;
    const sockets = (await global.io.in(`user:${userId}`).fetchSockets()) as unknown as RoomSocket[];
    const sessionIds = new Set<string>();
    for (const socket of sockets) {
      for (const room of socket.rooms) {
        if (room.startsWith('session:')) sessionIds.add(room.slice('session:'.length));
      }
    }
    if (sessionIds.size === 0) return;
    const states = await getSessionGateStates([...sessionIds]);
    for (const socket of sockets) {
      for (const room of [...socket.rooms]) {
        if (!room.startsWith('session:')) continue;
        if (states.get(room.slice('session:'.length))?.crisisFlagged === true) continue;
        socket.leave(room);
      }
    }
  } catch (err) {
    log.error({ err }, 'could not remove live session rooms after safety-monitoring duty ended');
  }
}

export default function monitoringDutyRoutes(): Router {
  const router = Router();

  // GET /admin/api/monitoring-duty - the caller's own duty state.
  router.get('/admin/api/monitoring-duty', requireRole('researcher'), async (req, res) => {
    try {
      res.json(await getMonitoringDutyState(req.session.userId!));
    } catch (err) {
      log.error({ err }, 'Failed to read safety-monitoring duty');
      res.status(500).json({ error: 'Failed to read safety-monitoring duty' });
    }
  });

  // POST /admin/api/monitoring-duty - declare (or renew) duty. The body must
  // carry { declared: true }: the declaration is the researcher's own act,
  // never a side effect of opening a page.
  router.post('/admin/api/monitoring-duty', requireRole('researcher'), async (req, res) => {
    if (req.body?.declared !== true) {
      return res.status(400).json({ error: 'declared: true is required' });
    }
    try {
      res.json(await startMonitoringDuty(req.session.userId!, req.session.userRole ?? null));
    } catch (err) {
      log.error({ err }, 'Failed to record safety-monitoring duty');
      res.status(500).json({ error: 'Safety-monitoring duty was NOT recorded' });
    }
  });

  // DELETE /admin/api/monitoring-duty - end duty.
  router.delete('/admin/api/monitoring-duty', requireRole('researcher'), async (req, res) => {
    try {
      const state = await endMonitoringDuty(req.session.userId!, req.session.userRole ?? null);
      await leaveLiveRoomsAfterDuty(req.session.userId!);
      res.json(state);
    } catch (err) {
      log.error({ err }, 'Failed to end safety-monitoring duty');
      res.status(500).json({ error: 'Failed to end safety-monitoring duty' });
    }
  });

  return router;
}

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
// sessions that are not crisis-flagged, and out of the duty rooms of the staff
// live feed (utils/staffFeedGate.ts), so the raw stream stops with the
// declaration. The duty rooms are left BEFORE the end is recorded and again
// after it. A declaration that lapses needs no request: each socket leaves on
// its own timer.
import { Router, type Request } from 'express';
import { requireRole } from '../../middleware/auth.js';
import {
  endMonitoringDuty,
  getMonitoringDutyState,
  researcherRedactionGateEnabled,
  startMonitoringDuty,
} from '../../services/researcherRedactionGate.service.js';
import { getSessionGateStates } from '../../db/index.js';
import { orgIdFor } from '../../middleware/org.js';
import { researcherRoomForOrg } from '../../utils/adminBroadcast.js';
import { endDutyMemberships, refreshDutyMemberships } from '../../utils/staffFeedGate.js';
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

/** The caller's organization room, for naming its duty rooms in other server
 *  processes. Empty when it cannot be resolved: this process's own sockets
 *  are still removed, and every socket re-checks its duty within seconds. */
async function callerOrgRooms(req: Request): Promise<string[]> {
  try {
    const orgId = await orgIdFor(req);
    return typeof orgId === 'number' ? [await researcherRoomForOrg(orgId)] : [];
  } catch (err) {
    log.error({ err }, 'could not resolve the organization room while ending safety-monitoring duty');
    return [];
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
      const state = await startMonitoringDuty(req.session.userId!, req.session.userRole ?? null);
      // The account's sockets in this process join the duty rooms now; those
      // in another process at their next re-check. Never fails the request.
      await refreshDutyMemberships(req.session.userId!).catch((err: unknown) =>
        log.error({ err }, 'could not apply the duty declaration to live sockets'),
      );
      res.json(state);
    } catch (err) {
      log.error({ err }, 'Failed to record safety-monitoring duty');
      res.status(500).json({ error: 'Safety-monitoring duty was NOT recorded' });
    }
  });

  // DELETE /admin/api/monitoring-duty - end duty.
  router.delete('/admin/api/monitoring-duty', requireRole('researcher'), async (req, res) => {
    try {
      const userId = req.session.userId!;
      // Out of the duty rooms first, so nothing is streamed to this account
      // after the end is on record; then the record; then once more, for a
      // socket whose re-check read "on duty" while the end was being written.
      // If the record is not written the researcher is still on duty and
      // their sockets rejoin at the next re-check.
      // With the gate off the duty rooms are not in use and this route is
      // what it was.
      const gateOn = await researcherRedactionGateEnabled();
      const orgRooms = gateOn ? await callerOrgRooms(req) : [];
      if (gateOn) await endDutyMemberships(global.io, userId, orgRooms);
      const state = await endMonitoringDuty(userId, req.session.userRole ?? null);
      if (gateOn) await endDutyMemberships(global.io, userId, orgRooms);
      await leaveLiveRoomsAfterDuty(userId);
      res.json(state);
    } catch (err) {
      log.error({ err }, 'Failed to end safety-monitoring duty');
      res.status(500).json({ error: 'Failed to end safety-monitoring duty' });
    }
  });

  return router;
}

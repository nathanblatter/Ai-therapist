// The one place the harness-state staff notice is sent from
// (shared/harnessStateNotice.ts): an unmonitored voice call and what became
// of it, a safety steer that never reached the model, a required risk ladder
// left incomplete. Its own event, never `session:page-decision`: the paging
// notice on the dashboards is a single sticky line and must not be replaced
// by one of these.
import { broadcastAdminEventForSession } from '../utils/adminBroadcast.js';
import {
  HARNESS_STATE_EVENT,
  type HarnessStateNoticePayload,
  type HarnessStateStatus,
} from '../../shared/harnessStateNotice.js';

/** Tell the staff dashboards. In the background; never throws. */
export function emitHarnessStateNotice(
  sessionId: string,
  status: HarnessStateStatus,
  message: string,
  opts: { riskScore?: number | null } = {},
): void {
  try {
    if (!global.io) return;
    const payload: HarnessStateNoticePayload = {
      sessionId,
      status,
      message,
      riskScore: opts.riskScore ?? null,
      at: new Date().toISOString(),
    };
    void broadcastAdminEventForSession(global.io, HARNESS_STATE_EVENT, payload, sessionId).catch((err: unknown) =>
      console.error(`[harness-state] staff notice '${status}' could not be sent:`, err),
    );
  } catch (err) {
    console.error(`[harness-state] staff notice '${status}' could not be sent:`, err);
  }
}

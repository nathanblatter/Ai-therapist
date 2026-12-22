// The one staff alert a harness component raises when it turns degraded, and
// the one notice when it recovers (PRD S3, principle 5: failures are loud and
// specific).
//
// This is the alert path the risk assessor and session redaction already use
// (riskAssessorHealth.service, redactionHealth.service): an error-level log
// line and a `system:*` event to the researcher room. It is not a new alerting
// service and it never pages or texts anyone: whether an outage of paging or
// of the voice vendor should reach the on-call phone is an owner decision.
//
// Used by the components that had no alert of their own (on-call paging, the
// voice vendor connection, the safety switches, the background safety records
// and the background safety jobs). The assessor and redaction keep theirs, so they
// are not alerted twice.
//
// Deduplication: one alert per component per incident, per process. A second
// raise while the incident is open does nothing; the recovery notice is sent
// only for an incident that was raised. A restart forgets an open incident and
// the new process raises it once more, which is the safe direction.
//
// Alerts carry the component, since when, and a short error class. Never
// transcript text, never a session id, never a provider's error message.
import { createLogger } from '../utils/logger.js';
import { broadcastSystemAlert } from '../utils/researcherRooms.js';

const log = createLogger('healthAlert');

export type AlertingComponent =
  | 'paging'
  | 'vendor'
  | 'gap_watch'
  | 'safety_switches'
  | 'safety_writes'
  | 'safety_jobs'
  | 'output_guard';

const LABEL: Record<AlertingComponent, string> = {
  paging: 'On-call paging',
  vendor: 'Voice vendor connection',
  gap_watch: 'Monitoring gap watch',
  safety_switches: 'Safety switches',
  safety_writes: 'Background safety records',
  safety_jobs: 'Background safety jobs',
  output_guard: 'Output content guard',
};

const open = new Map<AlertingComponent, { since: string }>();

/** Test hook: forget all open incidents. */
export function _resetHealthAlertsForTests(): void {
  open.clear();
}

/** Is an incident currently raised for this component (in this process)? */
export function componentAlertOpen(component: AlertingComponent): boolean {
  return open.has(component);
}

/**
 * The component turned degraded. Raises the alert once; returns true when this
 * call raised it. `alreadyAnnounced` marks the incident open without sending
 * anything, for a failure another alert has just reported (a page no channel
 * accepted is announced by crisisAlert's `system:on-call-paging-failed`).
 * Never throws.
 */
export function raiseComponentDegraded(
  component: AlertingComponent,
  input: { since: string; detail: string | null; message: string; alreadyAnnounced?: boolean },
): boolean {
  try {
    if (open.has(component)) return false;
    open.set(component, { since: input.since });
    if (input.alreadyAnnounced) return false;
    log.error(
      { component, since: input.since, detail: input.detail },
      `[health] ${LABEL[component].toUpperCase()} DEGRADED: ${input.message}`,
    );
    if (global.io) {
      broadcastSystemAlert(global.io, 'system:health-degraded', {
        component,
        since: input.since,
        detail: input.detail,
        message: `${LABEL[component]} degraded: ${input.message}`,
      });
    }
    return true;
  } catch (err) {
    log.error({ err }, `[health] failed to raise the ${component} alert`);
    return false;
  }
}

/**
 * The reading an open incident was raised on is no longer known, which is
 * not "recovered": forget the incident without telling anybody it is over, so
 * that the next failure of the component is announced. Never throws.
 */
export function dropComponentIncident(component: AlertingComponent): void {
  open.delete(component);
}

/** The component recovered. Sends one notice if an incident was open; returns
 *  true when it did. Never throws. */
export function clearComponentDegraded(component: AlertingComponent): boolean {
  try {
    const incident = open.get(component);
    if (!incident) return false;
    open.delete(component);
    log.warn({ component, since: incident.since }, `[health] ${LABEL[component]} restored`);
    if (global.io) {
      broadcastSystemAlert(global.io, 'system:health-restored', {
        component,
        since: incident.since,
        restoredAt: new Date().toISOString(),
        message: `${LABEL[component]} restored`,
      });
    }
    return true;
  } catch (err) {
    log.error({ err }, `[health] failed to clear the ${component} alert`);
    return false;
  }
}

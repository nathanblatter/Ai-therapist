// The "routine risk checks" notice on Live Monitoring (shared/
// routineChecksNotice.ts). Its own list, one entry per server process
// (normally one), so it cannot take the place of any other notice.
//
// A notice stays on screen after the moment it was sent, so its words are
// about a stated period, never "now".
import type { RoutineChecksPayload } from '../../../shared/routineChecksNotice';

const isTime = (v: unknown): v is string => typeof v === 'string' && !Number.isNaN(new Date(v).getTime());

/** A well-formed server notice, or null. */
export function readRoutineChecks(data: unknown): RoutineChecksPayload | null {
  const d = (data ?? {}) as Record<string, unknown>;
  if (typeof d.server !== 'string' || d.server === '') return null;
  if (d.state !== 'failing' && d.state !== 'recovered') return null;
  if (typeof d.sessions !== 'number' || !(d.sessions > 0)) return null;
  if (!isTime(d.since) || !isTime(d.lastFailureAt)) return null;
  const recoveredAt = isTime(d.recoveredAt) ? d.recoveredAt : null;
  if (d.state === 'recovered' && recoveredAt === null) return null;
  return {
    server: d.server,
    state: d.state,
    sessions: d.sessions,
    since: d.since,
    lastFailureAt: d.lastFailureAt,
    recoveredAt,
  };
}

/** The list after a notice arrives. It takes the place of the one from the
 *  same server. News that checks work again only updates a notice that is on
 *  screen: it does not bring back one that staff dismissed. */
export function addRoutineChecks(
  list: readonly RoutineChecksPayload[],
  notice: RoutineChecksPayload,
): RoutineChecksPayload[] {
  const known = list.some((n) => n.server === notice.server);
  if (known) return list.map((n) => (n.server === notice.server ? notice : n));
  return notice.state === 'recovered' ? [...list] : [notice, ...list];
}

export function dismissRoutineChecks(list: readonly RoutineChecksPayload[], server: string): RoutineChecksPayload[] {
  return list.filter((n) => n.server !== server);
}

const clock = (iso: string): string =>
  new Date(iso).toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });

export function routineChecksText(n: RoutineChecksPayload): string {
  const where = `in ${n.sessions} ${n.sessions === 1 ? 'session' : 'sessions'}`;
  const period = `between ${clock(n.since)} and ${clock(n.lastFailureAt)}`;
  if (n.state === 'recovered' && n.recoveredAt) {
    return `Routine risk checks: the AI risk assessor completed an assessment again at ${clock(n.recoveredAt)}. Routine checks had failed ${where} ${period}.`;
  }
  return `ROUTINE RISK CHECKS FAILED ${where}. No AI risk assessment of a participant's turn completed on this server ${period}. A turn the other screens did not catch got no live safety response. This is not a finding about any participant, and this notice does not page the on-call. Review the sessions with unscored turns.`;
}

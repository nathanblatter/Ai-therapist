// The staff notice that routine risk checks are failing (audit row 16;
// server/services/riskAssessorHealth.service.ts noteRoutineCheckFailed). ONE
// notice per server for the whole outage, updated in place: never one per
// session, and never in the per-session harness-state list, where it could
// push out a notice that matters more.
//
// It goes to every researcher whatever their organization, so it carries a
// count and times only: no session id, nothing about a participant.
export const ROUTINE_CHECKS_EVENT = 'system:routine-checks';

export interface RoutineChecksPayload {
  /** The server process it is about: its next notice replaces this one. */
  server: string;
  state: 'failing' | 'recovered';
  /** Sessions whose routine check failed in this outage. */
  sessions: number;
  /** The first and the latest of the failed assessments (ISO). */
  since: string;
  lastFailureAt: string;
  /** When an assessment completed again (ISO); null while none has. */
  recoveredAt: string | null;
}

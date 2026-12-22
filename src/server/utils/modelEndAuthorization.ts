// Who asked the model to end the session?
//
// The end_session tool is normally the model's own call, made once the
// participant agrees the conversation is over. On a crisis-flagged session that
// call is refused (toolRegistry end_session), because a model that has just
// heard a suicidal disclosure and reaches for "goodbye, please call 988" is
// hanging up on someone in crisis — the failure this whole module exists for.
//
// Two server-driven flows legitimately steer the model into calling end_session
// on ANY session, crisis or not: the duration limit (sessionAutoTerminate) and
// the admin crisis wind-down (crisisIntervention). They record a grant here
// first, and the refusal checks it. Grants are short-lived and in-memory: a
// steer that never produced an end_session call within the window is stale,
// and a process restart drops the hard-end backstops anyway.
//
// The strict guard (ai-therapist-487, utils/endSessionGuard.ts, off by
// default) reads a grant more narrowly: it must be at most
// STRICT_GRANT_TTL_MS old, and it must have been issued AFTER the session's
// latest crisis signal known to this process (noteCrisisRaised). A wrap-up
// request made while the conversation was calm says nothing about a
// conversation that has since turned into a crisis, which is the same as
// clearing the grant when the flag is raised. This module also keeps that
// in-memory crisis knowledge for the guard itself (crisisRaisedRecently): a
// high verdict is known here before its flag reaches the database, and when
// the database cannot be read at all.

const GRANT_TTL_MS = 10 * 60 * 1000;

/**
 * The strict guard's grant lifetime. "About a minute", and not less than the
 * grace the server itself gives the model to say goodbye after asking it to
 * end (75 s: sessionAutoTerminate graceMs, crisisIntervention
 * WIND_DOWN_GRACE_MS), or a grant would lapse inside its own grace window.
 */
export const STRICT_GRANT_TTL_MS = 90 * 1000;

/**
 * How long an in-memory crisis signal stands in for the database's flag. Long
 * enough to cover a flag write that failed and is being retried in the
 * background (crisisPaging retryCrisisRecord); after it the database's own
 * answer is trusted again, so a flag staff cleared on another node does not
 * hold the guard shut for the rest of the session.
 */
export const CRISIS_MEMORY_MS = 10 * 60 * 1000;

const grants = new Map<string, number>();
const crisisRaisedAt = new Map<string, number>();

function prune(now: number): void {
  if (grants.size > 500) {
    for (const [id, at] of grants) {
      if (now - at > GRANT_TTL_MS) grants.delete(id);
    }
  }
  if (crisisRaisedAt.size > 500) {
    for (const [id, at] of crisisRaisedAt) {
      if (now - at > CRISIS_MEMORY_MS) crisisRaisedAt.delete(id);
    }
  }
}

/** Record that the server asked the model to end this session. */
export function authorizeModelEnd(sessionId: string): void {
  const now = Date.now();
  grants.set(sessionId, now);
  prune(now);
}

/**
 * True once while a server-issued end request for this session is current.
 * Single-shot: the grant is consumed by the call that uses it, so one steer
 * authorizes one end and a session the model later wants to leave on its own
 * is refused again.
 *
 * `strict` (the strict guard is on): the grant must also be at most
 * STRICT_GRANT_TTL_MS old and newer than the session's latest crisis signal.
 */
export function isModelEndAuthorized(sessionId: string, opts: { strict?: boolean } = {}): boolean {
  const at = grants.get(sessionId);
  if (at === undefined) return false;
  grants.delete(sessionId);
  const age = Date.now() - at;
  if (!opts.strict) return age <= GRANT_TTL_MS;
  if (age > STRICT_GRANT_TTL_MS) return false;
  const raised = crisisRaisedAt.get(sessionId);
  // A grant issued in the same millisecond as the signal is the older one:
  // the wind-down and the time limit both grant after the crisis is known.
  return raised === undefined || at > raised;
}

/** Drop a grant (session ended, or tests). */
export function clearModelEndAuthorization(sessionId: string): void {
  grants.delete(sessionId);
}

/**
 * A crisis signal for this session is known to this process: a medium or high
 * verdict, a crisis flag being written, a high escalation from the model. Only
 * a record: nothing reads it unless the strict guard is on. Never throws.
 */
export function noteCrisisRaised(sessionId: string, now = Date.now()): void {
  crisisRaisedAt.set(sessionId, now);
  prune(now);
}

/** Staff cleared the session's flag, or the session ended. */
export function clearCrisisRaised(sessionId: string): void {
  crisisRaisedAt.delete(sessionId);
}

/** Has this process seen a crisis signal for the session within CRISIS_MEMORY_MS? */
export function crisisRaisedRecently(sessionId: string, now = Date.now()): boolean {
  const at = crisisRaisedAt.get(sessionId);
  return at !== undefined && now - at <= CRISIS_MEMORY_MS;
}

/** Test hook. */
export function _modelEndGrantCountForTests(): number {
  return grants.size;
}

/** Test hook. */
export function _resetModelEndStateForTests(): void {
  grants.clear();
  crisisRaisedAt.clear();
}

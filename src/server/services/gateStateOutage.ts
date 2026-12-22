// The researcher redaction gate's `state_unknown` exception, bounded.
//
// THE RULE. With the gate on, a researcher who is not on safety-monitoring
// duty is served the view from before the gate ("as a responder") of an
// ACTIVE session when its crisis state cannot be read
// (services/researcherRedactionGate.service.ts, rule 4). That exception is
// kept, because a gate that blinds a crisis response whenever a read fails is
// worse, and it is narrowed here to exactly this:
//
//   1. It applies only while the session-state read is failing. A read that
//      succeeds decides the view; nothing remembered from an outage does.
//   2. It applies for at most STATE_UNKNOWN_MAX_MINUTES, counted from the
//      first such view, per researcher per session (and per session for the
//      live feed, which is not per researcher). After that the view is the
//      gated one until STATE_UNKNOWN_FORGET_MS has passed, however long the
//      read keeps failing, and whether or not it recovered in between: a
//      database that fails, recovers and fails again does not restart the
//      allowance.
//   3. Every such view is already a row in the data-access audit with
//      `gate: state_unknown`. In addition each outage raises ONE integrity
//      event per session that was served this way (`gate_state_unknown_view`,
//      shown on the session's integrity list and its trace), written when the
//      state read next succeeds (while it is failing the database is, as a
//      rule, the thing that is down), with how many views there were and how
//      long the outage lasted. An error-level log line is written at once.
//
// The allowance is held in this process's memory. A restart forgets it, which
// restarts the allowance (the widening direction, bounded by one more
// STATE_UNKNOWN_MAX_MINUTES), and loses the integrity rows of an outage that
// was still open (the log line and the audit rows remain).
import { createLogger } from '../utils/logger.js';
import { noteIntegrityEvent } from './sessionIntegrity.service.js';

const log = createLogger('gateStateOutage');

/** How long one researcher is served one session under `state_unknown`. */
export const STATE_UNKNOWN_MAX_MINUTES = 15;
/** How long after its first view an allowance is remembered (and so cannot
 *  start again). */
export const STATE_UNKNOWN_FORGET_MS = 6 * 60 * 60_000;
const WINDOWS_MAX = 5_000;

/** The live feed's allowance is per session, not per researcher. */
export const FEED_VIEWER = 'feed';

interface Outage {
  since: number;
  /** Sessions served under state_unknown in this outage, and how often. */
  served: Map<string, number>;
}

let outage: Outage | null = null;
/** `${viewer}|${sessionId}` -> when that viewer was first served it. */
const windows = new Map<string, number>();

/** Test hook: forget everything. */
export function _resetGateStateOutageForTests(): void {
  outage = null;
  windows.clear();
}

/** Is a session-state outage open in this process? */
export function gateStateOutageOpen(): boolean {
  return outage !== null;
}

/** A session-state read failed (threw or timed out). Never throws. */
export function noteGateStateReadFailed(): void {
  if (outage) return;
  outage = { since: Date.now(), served: new Map() };
  log.error(
    'Researcher redaction gate: the session-state read is FAILING. Researchers not on duty are served active ' +
      `sessions as responders (state_unknown) for at most ${STATE_UNKNOWN_MAX_MINUTES} minutes each.`,
  );
}

/** A session-state read succeeded: the outage, if one was open, is over. */
export function noteGateStateReadOk(): void {
  const closed = outage;
  if (!closed) return;
  outage = null;
  const outageMs = Date.now() - closed.since;
  log.warn(
    `Researcher redaction gate: the session-state read recovered after ${Math.round(outageMs / 1000)} s; ` +
      `${closed.served.size} session(s) were served under state_unknown.`,
  );
  for (const [sessionId, views] of closed.served) {
    noteIntegrityEvent({
      sessionId,
      kind: 'gate_state_unknown_view',
      reason: 'state_read_failed',
      detail: { views, outage_ms: outageMs, max_minutes: STATE_UNKNOWN_MAX_MINUTES },
    });
  }
}

/**
 * May this viewer be served this session under `state_unknown` now? True only
 * inside an open outage and inside the viewer's allowance for the session.
 * Counts the view. `viewer` is a researcher's user id, or FEED_VIEWER.
 */
export function allowStateUnknownView(viewer: number | typeof FEED_VIEWER, sessionId: string): boolean {
  // Rule 1. The caller reached state_unknown because a read failed, so an
  // outage is open; if it is not (a caller that did not report the failure),
  // open it now rather than serve a widening nothing records.
  if (!outage) noteGateStateReadFailed();
  const now = Date.now();
  const key = `${viewer}|${sessionId}`;
  let first = windows.get(key);
  if (first !== undefined && now - first > STATE_UNKNOWN_FORGET_MS) {
    windows.delete(key);
    first = undefined;
  }
  if (first === undefined) {
    if (windows.size >= WINDOWS_MAX) {
      // Full: drop the entries that have been forgotten anyway; if none have,
      // refuse a new allowance (the gated view) rather than lose track.
      for (const [k, at] of windows) if (now - at > STATE_UNKNOWN_FORGET_MS) windows.delete(k);
      if (windows.size >= WINDOWS_MAX) return false;
    }
    first = now;
    windows.set(key, first);
  }
  if (now - first > STATE_UNKNOWN_MAX_MINUTES * 60_000) return false;
  if (outage) {
    const views = outage.served.get(sessionId) ?? 0;
    if (views === 0) {
      log.error(
        `Researcher redaction gate: session ${sessionId.substring(0, 12)}... served under state_unknown ` +
          '(crisis state unreadable); an integrity event is written when the read recovers.',
      );
    }
    outage.served.set(sessionId, views + 1);
  }
  return true;
}

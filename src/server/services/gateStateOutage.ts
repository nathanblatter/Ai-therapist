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
//   3. Every such view by a route is already a row in the data-access audit
//      with `gate: state_unknown`. In addition the integrity record of the
//      session (`gate_state_unknown_view`, shown on its integrity list and its
//      trace) gets:
//        - one event AT THE FIRST SUCH VIEW of the session in an outage, per
//          surface and recipient class (detail.phase first_view; surface
//          route or feed; recipient_class off_duty), not only when the read
//          recovers: an outage that outlives the process used to leave no
//          row at all;
//        - one event when the state read next succeeds, with how many views
//          there were and how long the outage lasted (detail.phase recovery).
//      Both are written through services/heldIntegrityEvents.ts: while the
//      state read is failing the database is, as a rule, the thing that is
//      down, so a refused write is counted as a lost safety write at once,
//      held in memory and written when the database answers. An error-level
//      log line is written at once.
//   4. The live feed serves a second class under an unreadable read: a
//      researcher socket kept in the content room on its LAST duty reading
//      while the duty read fails (utils/staffFeedGate.ts). The first delivery
//      of a session's content that way is an event of the same kind
//      (reason duty_read_failed, recipient_class on_duty_unconfirmed), once
//      per session per UNCONFIRMED_DUTY_NOTE_EVERY_MS.
//
// The allowance is held in this process's memory. A restart forgets it, which
// restarts the allowance (the widening direction, bounded by one more
// STATE_UNKNOWN_MAX_MINUTES). The first-view row is attempted at once, so a
// restart no longer loses the record of an outage that was still open unless
// the database refused it for the whole of the process's remaining life.
import { createLogger } from '../utils/logger.js';
import { flushHeldIntegrityEvents, noteIntegrityEventHeld } from './heldIntegrityEvents.js';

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
  /** `${sessionId}|${surface}`: a first-view event was written for it. */
  firstViews: Set<string>;
}

/** How often one session's delivery to unconfirmed-duty sockets is recorded. */
export const UNCONFIRMED_DUTY_NOTE_EVERY_MS = 15 * 60_000;
/** sessionId -> when its unconfirmed-duty delivery was last recorded. */
const unconfirmedDutyNoted = new Map<string, number>();

let outage: Outage | null = null;
/** `${viewer}|${sessionId}` -> when that viewer was first served it. */
const windows = new Map<string, number>();

/** Test hook: forget everything. */
export function _resetGateStateOutageForTests(): void {
  outage = null;
  windows.clear();
  unconfirmedDutyNoted.clear();
}

/** Is a session-state outage open in this process? */
export function gateStateOutageOpen(): boolean {
  return outage !== null;
}

/** A session-state read failed (threw or timed out). Never throws. */
export function noteGateStateReadFailed(): void {
  if (outage) return;
  outage = { since: Date.now(), served: new Map(), firstViews: new Set() };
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
    void noteIntegrityEventHeld({
      sessionId,
      kind: 'gate_state_unknown_view',
      reason: 'state_read_failed',
      detail: { phase: 'recovery', views, outage_ms: outageMs, max_minutes: STATE_UNKNOWN_MAX_MINUTES },
    });
  }
  // The database answers again: the first-view rows it refused can be written.
  void flushHeldIntegrityEvents();
}

/**
 * Content of this session was delivered on the live feed to researcher
 * sockets kept in the content room on a duty reading that could not be
 * confirmed (the duty read is failing). Recorded once per session per
 * UNCONFIRMED_DUTY_NOTE_EVERY_MS. Never throws.
 */
export function noteUnconfirmedDutyDelivery(sessionId: string, sockets: number, oldestReadingAgeMs: number): void {
  const now = Date.now();
  if (now - (unconfirmedDutyNoted.get(sessionId) ?? 0) < UNCONFIRMED_DUTY_NOTE_EVERY_MS) return;
  if (unconfirmedDutyNoted.size >= WINDOWS_MAX) unconfirmedDutyNoted.clear();
  unconfirmedDutyNoted.set(sessionId, now);
  log.error(
    `Researcher redaction gate: live content of session ${sessionId.substring(0, 12)}... went to ${sockets} ` +
      'researcher socket(s) on duty by their LAST reading; the duty read is failing.',
  );
  void noteIntegrityEventHeld({
    sessionId,
    kind: 'gate_state_unknown_view',
    reason: 'duty_read_failed',
    detail: {
      phase: 'first_view',
      surface: 'feed',
      recipient_class: 'on_duty_unconfirmed',
      sockets_this_process: sockets,
      oldest_duty_reading_age_s: Math.round(oldestReadingAgeMs / 1000),
    },
  });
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
    const surface = viewer === FEED_VIEWER ? 'feed' : 'route';
    const firstKey = `${sessionId}|${surface}`;
    if (!outage.firstViews.has(firstKey)) {
      outage.firstViews.add(firstKey);
      log.error(
        `Researcher redaction gate: session ${sessionId.substring(0, 12)}... served under state_unknown ` +
          `(crisis state unreadable; ${surface}); recorded now, and again when the read recovers.`,
      );
      // At the first view, not on recovery only (harness audit row 14).
      void noteIntegrityEventHeld({
        sessionId,
        kind: 'gate_state_unknown_view',
        reason: 'state_read_failed',
        detail: {
          phase: 'first_view',
          surface,
          // The feed: every researcher of the organization read as not on
          // duty (a socket whose duty is unknown is not sent the content).
          recipient_class: 'off_duty',
          max_minutes: STATE_UNKNOWN_MAX_MINUTES,
        },
      });
    }
    outage.served.set(sessionId, views + 1);
  }
  return true;
}

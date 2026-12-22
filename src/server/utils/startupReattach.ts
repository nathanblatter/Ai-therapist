// The start-up re-attach (startup/backgroundJobs.ts) and the record of calm
// monitoring gaps (services/sidebandGapWatch.service) meet here. After a host
// restart the app can be up before Postgres: until the re-attach has asked
// the vendor about the calls that were live, "nobody is attached" says
// nothing about whether a call is still running, and a gap must not be put on
// a session's record on that. Only the RECORD of gaps on sessions with no
// risk waits for it; a session with risk on record is declared as always.

/** After the re-attach ran, its attaches get this long to open and beat. */
export const REATTACH_SETTLE_MS = 30_000;
/** A re-attach that never succeeds does not hold the record back for longer than this. */
export const REATTACH_HOLD_MAX_MS = 15 * 60 * 1000;

let pendingSince: number | null = null;
let doneAt: number | null = null;

export function startupReattachPending(now: number = Date.now()): void {
  pendingSince = now;
  doneAt = null;
}

export function startupReattachDone(now: number = Date.now()): void {
  doneAt = now;
}

/** False in a process that has no start-up re-attach (a test, a script). */
export function calmGapRecordHeld(now: number = Date.now()): boolean {
  if (pendingSince === null) return false;
  if (doneAt !== null) return now - doneAt < REATTACH_SETTLE_MS;
  return now - pendingSince < REATTACH_HOLD_MAX_MS;
}

/** Test hook. */
export function _resetStartupReattachForTests(): void {
  pendingSince = null;
  doneAt = null;
}

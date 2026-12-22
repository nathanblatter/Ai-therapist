// The one way services record an integrity event (harness PRD S2 and R2):
// something the app could not establish about a turn or a session. See
// src/shared/sessionIntegrity.ts for the vocabulary and
// db/sessionIntegrity.queries.ts for the storage.
//
// Fire and forget, on purpose. Every caller is on a path where a participant
// may be waiting on a safety response (a score, a page, a hand-off), often on
// the failure branch of it, and the database may be the thing that is failing.
// The write is therefore never awaited by the caller and can never throw into
// it. It is logged loudly when it is lost, and counted for the health strip
// (utils/safetyWriteLoss.ts).
import { trackBackground } from '../utils/backgroundWork.js';
import { noteSafetyWriteLost } from '../utils/safetyWriteLoss.js';
import type { IntegrityEventInput } from '../db/sessionIntegrity.queries.js';

export type { IntegrityEventInput };

// Unit tests only. Most suites that reach a caller of this leave the database
// pool unmocked, and a background write would then attempt a real connection
// from inside an unrelated test. So inside a Vitest run nothing is written
// unless the test asked for it; tests of the recorder do. Keyed on VITEST
// (which only the test runner sets), NOT on NODE_ENV, as unknownTurnFloor.ts
// is: the red-team harness runs the real app in process with NODE_ENV=test,
// and there the events must be recorded, or a regression in integrity
// recording is invisible to every suite. No effect outside a Vitest run:
// there is no switch that turns recording off.
let recordInTests = false;

/** Test hook: let events through to the (mocked) pool in this test file. */
export function _recordIntegrityEventsInTests(on: boolean): void {
  recordInTests = on;
}

/** Record an integrity event in the background. Never throws, never blocks. */
export function noteIntegrityEvent(input: IntegrityEventInput): void {
  if (process.env.VITEST && !recordInTests) return;
  try {
    trackBackground(
      import('../db/sessionIntegrity.queries.js')
        .then((m) => m.insertIntegrityEvent(input))
        // insertIntegrityEvent does not throw: false is "not written" (the
        // insert failed, or the table is not on this database), which it has
        // already logged. Counted here for the health strip.
        .then((written) => {
          if (written === false) noteSafetyWriteLost('integrity_event');
        })
        .catch((err: unknown) => {
          noteSafetyWriteLost('integrity_event');
          console.error(
            `[integrity] FAILED to record '${input.kind}' for session ${String(input.sessionId).substring(0, 12)}...:`,
            err,
          );
        }),
    );
  } catch (err) {
    noteSafetyWriteLost('integrity_event');
    console.error(`[integrity] FAILED to start recording '${input.kind}':`, err);
  }
}

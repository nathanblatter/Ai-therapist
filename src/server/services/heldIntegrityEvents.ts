// Integrity events that must not be lost to the outage they record.
//
// services/sessionIntegrity.service.ts noteIntegrityEvent is fire-and-forget:
// one attempt, and a write the database refuses is logged, counted for the
// health strip and gone. That is right for a per-turn event on a path a
// participant is waiting on. It is wrong for the few events whose SUBJECT is
// a database outage, because the database is then, as a rule, the thing that
// is failing: the record that the study team received another organisation's
// safety event in full (`org_unknown_broadcast`, outcome irb_study_fallback),
// that a care team was not notified (`care_team_not_notified`), that a
// researcher not on duty was served content while a session's state was
// unreadable (`gate_state_unknown_view`). For those:
//
//   - the write is attempted at once, in the background, whatever else is
//     held;
//   - when it is not written, it is COUNTED as a lost safety write at once
//     (utils/safetyWriteLoss.ts: the health strip reads degraded, with the
//     count). What happens next depends on why (IntegrityInsertOutcome):
//       rejected        this database refuses this row every time (a kind its
//                       CHECK does not list because a migration is not
//                       applied yet): dropped, logged at error level;
//       parent_missing  the session row is not there. It may be about to land
//                       (its insert is deferred to POST /logs/batch), so the
//                       event is held for PARENT_MISSING_MAX_ATTEMPTS attempts,
//                       HOLD_RETRY_MS apart, then given up;
//       unavailable     the database did not answer: HELD in memory;
//   - held events are written again on a slow timer, and at once when anything
//     reports that the database answers again (flushHeldIntegrityEvents, the
//     pattern services/gateStateOutage.ts uses for its recovery row);
//   - an unavailable database ends a pass (so an outage does not cost one
//     connection timeout per held event), and the event it ended on goes to
//     the back: no event can keep the others from being tried;
//   - an event is given up only when it is refused as above, has been held for
//     HOLD_MAX_MS, or the hold is full (the oldest goes): logged at error
//     level, already counted.
//
// ORDER is not kept, and nothing needs it: each row stands alone (its detail
// says which event, alert or phase it is about) and the readers list or count
// rows, they never pair them by position.
//
// A row written late carries `held_ms` and `recorded_late: true` in its detail
// so its `occurred_at` (the insert time) is not read as the time of the event.
//
// Process memory: a restart loses what is held. The log line and the health
// count of the first failed attempt remain.
import { trackBackground } from '../utils/backgroundWork.js';
import { createLogger } from '../utils/logger.js';
import { noteSafetyWriteLost } from '../utils/safetyWriteLoss.js';
import type { IntegrityEventInput, IntegrityInsertOutcome } from '../db/sessionIntegrity.queries.js';

const log = createLogger('heldIntegrityEvents');

/** Longest an unwritten event is kept. */
export const HOLD_MAX_MS = 6 * 60 * 60_000;
/** Most events held at once. */
export const HOLD_MAX_EVENTS = 500;
/** Pause between attempts while anything is held. */
export const HOLD_RETRY_MS = 30_000;
/** Attempts at an event whose session row is not there, the first included. */
export const PARENT_MISSING_MAX_ATTEMPTS = 10;

interface Held {
  input: IntegrityEventInput;
  since: number;
  /** Attempts answered `parent_missing`, and when the last one was. */
  parentMisses: number;
  lastParentMissAt: number;
}

let held: Held[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;
let flushing: Promise<void> | null = null;

// Same rule as noteIntegrityEvent: inside a Vitest run nothing is written
// unless the test asked for it (most suites leave the pool unmocked). Keyed
// on VITEST, not NODE_ENV: the red-team harness records.
let recordInTests = false;
/** A stand-in answers with an outcome, or a boolean (false: `unavailable`). */
type Writer = (input: IntegrityEventInput) => Promise<boolean | IntegrityInsertOutcome>;
let writerForTest: Writer | null = null;

/** Test hook: let events through, optionally to a stand-in writer. */
export function _holdIntegrityEventsInTests(on: boolean, writer: Writer | null = null): void {
  recordInTests = on;
  writerForTest = writer;
}

/** Test hook: forget everything held. */
export function _resetHeldIntegrityEventsForTests(): void {
  held = [];
  if (timer) clearTimeout(timer);
  timer = null;
  flushing = null;
}

/** How many events are waiting to be written. */
export function heldIntegrityEventCount(): number {
  return held.length;
}

async function write(input: IntegrityEventInput): Promise<IntegrityInsertOutcome> {
  try {
    if (writerForTest) {
      const answer = await writerForTest(input);
      return typeof answer === 'string' ? answer : answer ? 'written' : 'unavailable';
    }
    const { insertIntegrityEventOutcome } = await import('../db/sessionIntegrity.queries.js');
    return await insertIntegrityEventOutcome(input);
  } catch (err) {
    log.error({ err }, `integrity event '${input.kind}' could not be written`);
    return 'unavailable';
  }
}

function schedule(): void {
  if (timer || held.length === 0) return;
  timer = setTimeout(() => {
    timer = null;
    void flushHeldIntegrityEvents();
  }, HOLD_RETRY_MS);
  timer.unref?.();
}

function hold(item: Held): void {
  if (held.length >= HOLD_MAX_EVENTS) {
    const dropped = held.shift();
    if (dropped) {
      log.error(
        `integrity event '${dropped.input.kind}' for session ${dropped.input.sessionId.substring(0, 12)}... ` +
          'was given up: too many unwritten events are held. It is LOST (already counted on the health strip).',
      );
    }
  }
  held.push(item);
  schedule();
}

/**
 * Write every held event that can be written now. Called on the retry timer
 * and by anything that has just seen the database answer. Never throws; one
 * pass at a time.
 */
export function flushHeldIntegrityEvents(): Promise<void> {
  if (flushing) return flushing;
  if (held.length === 0) return Promise.resolve();
  const pass = (async (): Promise<void> => {
    const batch = held;
    held = [];
    let unavailable = false;
    // The event an unavailable database ended this pass on: back of the queue.
    let endedOn: Held | null = null;
    for (const item of batch) {
      const now = Date.now();
      const name = `integrity event '${item.input.kind}' for session ${item.input.sessionId.substring(0, 12)}...`;
      if (now - item.since > HOLD_MAX_MS) {
        log.error(
          `${name} could not be written for ${Math.round(HOLD_MAX_MS / 3_600_000)} h and is LOST (already counted).`,
        );
        continue;
      }
      // A flush can be asked for at any moment; the attempts at a missing
      // session row are spaced all the same, or a burst would use them up.
      const waitingForParent = item.parentMisses > 0 && now - item.lastParentMissAt < HOLD_RETRY_MS;
      if (unavailable || waitingForParent) {
        held.push(item);
        continue;
      }
      const outcome = await write({
        ...item.input,
        detail: { ...(item.input.detail ?? {}), recorded_late: true, held_ms: now - item.since },
      });
      if (outcome === 'written') {
        log.warn(`${name} written ${Math.round((now - item.since) / 1000)} s late (it was held in memory)`);
      } else if (outcome === 'rejected') {
        log.error(`${name} is refused by this database and is LOST (already counted).`);
      } else if (outcome === 'parent_missing') {
        item.parentMisses += 1;
        item.lastParentMissAt = now;
        if (item.parentMisses >= PARENT_MISSING_MAX_ATTEMPTS) {
          log.error(
            `${name} is LOST (already counted): its session row was not there in ${item.parentMisses} attempts.`,
          );
        } else {
          held.push(item);
        }
      } else {
        unavailable = true;
        endedOn = item;
      }
    }
    if (endedOn) held.push(endedOn);
  })()
    .catch((err: unknown) => log.error({ err }, 'could not write the held integrity events'))
    .finally(() => {
      flushing = null;
      schedule();
    });
  flushing = pass;
  return pass;
}

/**
 * Record an integrity event that must survive a database outage (see the file
 * header). Never throws, never blocks: the first attempt runs in the
 * background. Resolves (for tests and callers that want to know) with whether
 * the row was written at the first attempt.
 */
export function noteIntegrityEventHeld(input: IntegrityEventInput): Promise<boolean> {
  if (process.env.VITEST && !recordInTests) return Promise.resolve(false);
  const since = Date.now();
  const attempt = (async (): Promise<boolean> => {
    // Attempted whatever is held: an event that waits (for a session row, for
    // the next pass) must not keep this one from being written.
    const outcome = await write(input);
    if (outcome === 'written') return true;
    noteSafetyWriteLost('integrity_event');
    const name =
      `integrity event '${input.kind}'${input.reason ? ` (${input.reason})` : ''} for session ` +
      `${input.sessionId.substring(0, 12)}...`;
    if (outcome === 'rejected') {
      log.error(`${name} is refused by this database (is a migration not applied?) and is LOST; counted.`);
      return false;
    }
    const parentMissing = outcome === 'parent_missing';
    log.error(
      `${name} was NOT written; it is held in memory and ` +
        (parentMissing ? 'tried again: its session row is not there yet' : 'written when the database answers'),
    );
    hold({ input, since, parentMisses: parentMissing ? 1 : 0, lastParentMissAt: parentMissing ? Date.now() : 0 });
    return false;
  })().catch((err: unknown) => {
    log.error({ err }, `could not record integrity event '${input.kind}'`);
    return false;
  });
  try {
    trackBackground(attempt);
  } catch {
    // Tracking is for a clean shutdown only; the attempt runs regardless.
  }
  return attempt;
}

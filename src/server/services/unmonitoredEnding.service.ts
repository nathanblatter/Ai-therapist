// What became of an attempt to end a voice session as unmonitored (harness
// PRD row 18, audit 484 recount 3, path 5).
//
// A live voice session with no monitoring connection is ended and the on-call
// is paged (sidebandManager failClosedUnmonitored). Until now that ending
// returned nothing and swallowed its own failures: the gap watch wrote
// `enforced: true` and told staff "it is being ended, the on-call is paged"
// BEFORE it ran, and when the status read, the page or the ending itself
// failed, the call went on unmonitored with a record that said it had been
// ended, and nothing tried again.
//
// Now the ending returns an outcome (UnmonitoredEndOutcome) and this module
// is the one place that acts on it:
//
//   ended       recorded as ended (integrity event `sideband_gap` /
//               `unmonitored_ended`), and staff are told it WAS ended and
//               whether the page was delivered. Said after the fact, never
//               before.
//   not_active  the session had already ended: nothing was ended, nobody was
//               paged, nothing is claimed.
//   failed      NOT recorded as ended. An integrity event (`sideband_gap` /
//               `unmonitored_end_failed`), a staff notice that says the call
//               may still be running, a correction page when the first page
//               (which says "was ended automatically") had been delivered,
//               and a retry with a backoff. The gap watch re-queues the
//               declared gap in the database (any app instance retries it);
//               the sideband's own callers retry in this process.
//
// Nothing here runs when the ending works the first time for the sideband's
// own callers; for the gap watch only the moment and the tense of the record
// and of the notice change. The retry of a page that was delivered is never a
// second page.
import { emitHarnessStateNotice } from './harnessStateNotice.js';
import { noteIntegrityEvent } from './sessionIntegrity.service.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('unmonitoredEnding');

export interface UnmonitoredEndOutcome {
  /**
   *   ended       this call ended the session (or its ending got as far as
   *               the status change)
   *   not_active  the session was not active: nothing to end, nobody paged
   *   failed      it could not be ended, or what became of it is not known:
   *               the call may still be running
   */
  result: 'ended' | 'not_active' | 'failed';
  /** The on-call page of THIS attempt. */
  page: 'delivered' | 'not_delivered' | 'not_attempted';
  /** Why it failed: a code, never free text. */
  failure?: 'status_unreadable' | 'end_failed';
}

/** An outcome the caller did not get (an older sideband, a mock): not known, so not ended. */
export function readUnmonitoredEndOutcome(value: unknown): UnmonitoredEndOutcome {
  const v = value as Partial<UnmonitoredEndOutcome> | null | undefined;
  if (v && (v.result === 'ended' || v.result === 'not_active' || v.result === 'failed')) {
    return {
      result: v.result,
      page: v.page === 'delivered' || v.page === 'not_delivered' ? v.page : 'not_attempted',
      ...(v.failure ? { failure: v.failure } : {}),
    };
  }
  return { result: 'failed', page: 'not_attempted', failure: 'end_failed' };
}

/** The retry of a failed ending waits 10 s, 20 s, 40 s ... at most 5 minutes. */
export const UNMONITORED_END_RETRY_BASE_MS = 10_000;
export const UNMONITORED_END_RETRY_MAX_MS = 5 * 60 * 1000;
/** The sideband's own callers give up after this many attempts (about 10 minutes). */
export const UNMONITORED_END_MAX_ATTEMPTS = 7;

export function unmonitoredEndBackoffMs(attempts: number): number {
  return Math.min(UNMONITORED_END_RETRY_MAX_MS, UNMONITORED_END_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1));
}

interface EndingMemory {
  /** Attempts made by this process. */
  attempts: number;
  /** Not to be tried again by this process before this time. */
  nextAt: number;
  /** A page for this ending was delivered by this process. */
  paged: boolean;
  /** The correction page was sent. */
  corrected: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}
const endings = new Map<string, EndingMemory>();

function memoryOf(sessionId: string): EndingMemory {
  let m = endings.get(sessionId);
  if (!m) {
    m = { attempts: 0, nextAt: 0, paged: false, corrected: false, timer: null };
    endings.set(sessionId, m);
    if (endings.size > 2000) {
      for (const [id, old] of endings) {
        if (endings.size <= 1000) break;
        if (id !== sessionId && !old.timer) endings.delete(id);
      }
    }
  }
  return m;
}

/** May this process try the ending now (its own backoff)? True when it never tried. */
export function unmonitoredEndDue(sessionId: string, now: number = Date.now()): boolean {
  const m = endings.get(sessionId);
  return !m || now >= m.nextAt;
}

/** This process already delivered a page for this ending: the retry does not page again. */
export function unmonitoredEndPaged(sessionId: string): boolean {
  return endings.get(sessionId)?.paged === true;
}

/** Monitoring came back, or the call finished: what this process remembers of
 *  a failed ending (its backoff, its page) is about a gap that is over. */
export function forgetUnmonitoredEnd(sessionId: string): void {
  const m = endings.get(sessionId);
  if (!m) return;
  if (m.timer) clearTimeout(m.timer);
  endings.delete(sessionId);
}

/** Test hook. */
export function _resetUnmonitoredEndingsForTests(): void {
  for (const m of endings.values()) if (m.timer) clearTimeout(m.timer);
  endings.clear();
}

export interface UnmonitoredEndSettled {
  outcome: UnmonitoredEndOutcome;
  /** Attempts this process has made, this one included. */
  attempts: number;
  /** A page for this ending is known to have been delivered. */
  paged: boolean;
  /** Failed: how long this process waits before it tries again. */
  retryInMs: number | null;
}

/**
 * Put the outcome of one attempt on record and tell staff, in words that
 * follow from it. `what` is the sentence that says what happened to the
 * monitoring connection (composed by code from numbers and enums). `final`:
 * the caller will not try again. Never throws.
 */
export function settleUnmonitoredEnd(input: {
  sessionId: string;
  outcome: unknown;
  what: string;
  /** Recorded with the event: numbers and enums only. */
  detail?: Record<string, string | number | boolean | null>;
  source: 'gap_watch' | 'sideband';
  final?: boolean;
}): UnmonitoredEndSettled {
  const outcome = readUnmonitoredEndOutcome(input.outcome);
  const { sessionId } = input;
  const short = sessionId.substring(0, 12);
  const m = memoryOf(sessionId);
  m.attempts += 1;
  if (outcome.page === 'delivered') m.paged = true;
  const settled: UnmonitoredEndSettled = { outcome, attempts: m.attempts, paged: m.paged, retryInMs: null };
  try {
    if (outcome.result === 'not_active') {
      // Nothing was ended and nobody was paged: nothing to claim.
      log.warn(`[unmonitored] ${short}... was no longer active when the server went to end it as unmonitored`);
      endings.delete(sessionId);
      return settled;
    }
    if (outcome.result === 'ended') {
      noteIntegrityEvent({
        sessionId,
        kind: 'sideband_gap',
        reason: 'unmonitored_ended',
        detail: {
          ...input.detail,
          source: input.source,
          attempts: m.attempts,
          page: m.paged ? 'delivered' : outcome.page,
        },
      });
      // The sideband's own callers said nothing here when the ending worked
      // the first time, and still do not.
      if (input.source === 'gap_watch' || m.attempts > 1) {
        const after = m.attempts > 1 ? ` (on attempt ${m.attempts})` : '';
        if (m.paged) {
          emitHarnessStateNotice(
            sessionId,
            'unmonitored_ended',
            `Unmonitored session: ${input.what} It was ended as an unmonitored session${after} and the on-call was paged.`,
          );
        } else {
          emitHarnessStateNotice(
            sessionId,
            'unmonitored_ended_not_paged',
            `Unmonitored session: ${input.what} It was ended as an unmonitored session${after}. ` +
              'The on-call page was NOT delivered. Review the session.',
          );
        }
      }
      if (m.timer) clearTimeout(m.timer);
      endings.delete(sessionId);
      return settled;
    }

    // FAILED: the call may still be running.
    const retryInMs = input.final ? null : unmonitoredEndBackoffMs(m.attempts);
    settled.retryInMs = retryInMs;
    m.nextAt = Date.now() + (retryInMs ?? 0);
    noteIntegrityEvent({
      sessionId,
      kind: 'sideband_gap',
      reason: 'unmonitored_end_failed',
      detail: {
        ...input.detail,
        source: input.source,
        attempts: m.attempts,
        failure: outcome.failure ?? 'end_failed',
        page: m.paged ? 'delivered' : outcome.page,
        retry_in_s: retryInMs === null ? null : Math.round(retryInMs / 1000),
      },
    });
    log.error(
      `[unmonitored] ENDING FAILED for ${short}... (${outcome.failure ?? 'end_failed'}, attempt ${m.attempts}): ` +
        'the call may still be running with no crisis detection. ' +
        (retryInMs === null ? 'NOT tried again.' : `Tried again in ${Math.round(retryInMs / 1000)} s.`),
    );
    emitHarnessStateNotice(
      sessionId,
      'unmonitored_end_failed',
      `Unmonitored session: ${input.what} Ending it FAILED (attempt ${m.attempts}): the call may still be running with no crisis detection. ` +
        (m.paged ? 'The on-call was paged. ' : 'The on-call page was NOT delivered. ') +
        (retryInMs === null
          ? 'The server has stopped trying. End the session from Live Monitoring.'
          : `The server tries again in ${Math.round(retryInMs / 1000)} s. End the session from Live Monitoring.`),
    );
    // The page that went out says the session "was ended automatically".
    if (m.paged && !m.corrected) {
      m.corrected = true;
      void sendCorrectionPage(sessionId);
    }
    if (input.final) endings.delete(sessionId);
  } catch (err) {
    log.error({ err }, `[unmonitored] could not record the outcome of ending ${short}...`);
  }
  return settled;
}

/** The first page said the session was ended; it was not. Never throws. */
async function sendCorrectionPage(sessionId: string): Promise<void> {
  try {
    const { sendCrisisAlert } = await import('./crisisAlert.service.js');
    await sendCrisisAlert(
      `AI-Therapist: CORRECTION for voice session ${sessionId.substring(0, 12)}...: it lost its monitoring connection ` +
        'and could NOT be ended automatically. It may still be running with no crisis detection. ' +
        'The server keeps trying; end it from Live Monitoring and review the transcript.',
    );
  } catch (err) {
    log.error({ err }, '[unmonitored] could not send the correction page');
  }
}

/**
 * The sideband's own ending failed (an attach the vendor rejected, a
 * reconnect that ran out): record it, tell staff, and try again in this
 * process with a backoff, up to UNMONITORED_END_MAX_ATTEMPTS. `end(skipPage)`
 * makes one attempt. Never throws.
 */
export function retryUnmonitoredEnd(
  input: { sessionId: string; reason: string; first: UnmonitoredEndOutcome | undefined },
  end: (skipPage: boolean) => Promise<UnmonitoredEndOutcome>,
): void {
  const { sessionId } = input;
  try {
    // One retry loop per session: a second failed caller adds nothing.
    if (endings.get(sessionId)?.timer) return;
    const what = `this live voice session lost its monitoring connection (${input.reason}).`;
    const settle = (outcome: unknown): UnmonitoredEndSettled => {
      const attemptsSoFar = endings.get(sessionId)?.attempts ?? 0;
      return settleUnmonitoredEnd({
        sessionId,
        outcome,
        what,
        source: 'sideband',
        final: attemptsSoFar + 1 >= UNMONITORED_END_MAX_ATTEMPTS,
      });
    };
    const schedule = (settled: UnmonitoredEndSettled): void => {
      if (settled.outcome.result !== 'failed' || settled.retryInMs === null) return;
      const m = memoryOf(sessionId);
      m.timer = setTimeout(() => {
        m.timer = null;
        void end(m.paged)
          .catch((err: unknown) => {
            log.error({ err }, '[unmonitored] the retry of the ending threw');
            return undefined;
          })
          .then((outcome) => schedule(settle(outcome)));
      }, settled.retryInMs);
      m.timer.unref?.();
    };
    schedule(settle(input.first));
  } catch (err) {
    log.error({ err }, `[unmonitored] could not start retrying the ending of ${sessionId.substring(0, 12)}...`);
  }
}

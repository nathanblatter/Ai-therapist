// The output content guard's own budget of moderation calls (audit row 20,
// ai-therapist-490).
//
// WHY IT EXISTS. The moderation endpoint has one rate limit for the whole
// account. The crisis pipeline spends it on PARTICIPANT turns
// (moderation.service getSelfHarmScreen, called from crisisDetection): for a
// turn with no keyword that screen is the only thing that wakes the assessor.
// The existing code has no client-side limiter or queue in front of the
// endpoint: every caller calls it directly. So the only way a screen of the
// ASSISTANT's words can hurt a screen of the participant's is by using up the
// vendor's limit. This module makes that impossible past a fixed, small share:
//
//   - every moderation call the guard makes passes through takeOutputScreenSlot;
//     the crisis pipeline's calls never do, so nothing here can queue ahead of
//     them, hold a slot they need, or make them wait;
//   - there is NO QUEUE: a screen that cannot have a slot now is dropped (the
//     caller treats it as "could not screen": enforced paths fail closed,
//     shadow paths record nothing more than the count);
//   - caps on screens RUN, not rows written: in flight, per minute for the
//     whole process, per minute for one session;
//   - a 429 (rate limit or quota) or a 503 from the endpoint on one of OUR
//     calls means the shared limit is under pressure: every output screen is
//     dropped for OUTPUT_SCREEN_BACKOFF_MS. The call is never retried.
//
// The numbers are per process and are not calibrated against the account's
// real limit; they are sized to an ordinary voice call (a few assistant turns
// a minute) and are the study owner's to change.
import { createLogger } from '../utils/logger.js';

const log = createLogger('outputGuard');

/** Output screens that may be waiting on the endpoint at once, process wide. */
export const OUTPUT_SCREEN_MAX_IN_FLIGHT = 2;
/** Output screens that may START in any 60 s, process wide. */
export const OUTPUT_SCREEN_MAX_PER_MINUTE = 30;
/** Output screens that may START in any 60 s for one session. */
export const OUTPUT_SCREEN_MAX_PER_SESSION_PER_MINUTE = 8;
/** After a 429 / 503 on an output screen: how long every output screen is dropped. */
export const OUTPUT_SCREEN_BACKOFF_MS = 60_000;

const WINDOW_MS = 60_000;

export type OutputScreenDenial = 'in_flight_cap' | 'global_rate_cap' | 'session_rate_cap' | 'rate_limit_backoff';

/** Error kinds (utils/openaiErrors) that say the shared limit is under pressure. */
const PRESSURE = new Set(['rate_limit', 'quota', 'overloaded']);

let inFlight = 0;
let backoffUntil = 0;
/** When the back-off in force began (the health strip's `since`). */
let backoffSince = 0;
/** The last screen dropped by the process-wide per-minute cap. */
let lastGlobalCapDropAt = 0;
let globalStarts: number[] = [];
const sessionStarts = new Map<string, number[]>();
const dropped: Record<OutputScreenDenial, number> = {
  in_flight_cap: 0,
  global_rate_cap: 0,
  session_rate_cap: 0,
  rate_limit_backoff: 0,
};
let run = 0;
let dropLoggedAt = 0;

const recent = (starts: number[], now: number): number[] => starts.filter((t) => now - t < WINDOW_MS);

function deny(reason: OutputScreenDenial, now: number): { ok: false; reason: OutputScreenDenial } {
  dropped[reason] += 1;
  if (reason === 'global_rate_cap') lastGlobalCapDropAt = now;
  // Said, but not once per dropped screen.
  if (now - dropLoggedAt >= WINDOW_MS) {
    dropLoggedAt = now;
    log.warn(
      { reason, dropped: { ...dropped }, run },
      '[output-guard] an output screen was DROPPED by its own budget (never queued, never retried); ' +
        'participant-turn screens are not affected',
    );
  }
  return { ok: false, reason };
}

export type OutputScreenSlot =
  | {
      ok: true;
      /** Give the slot back, once the call has SETTLED (not when the caller
       *  stopped waiting for it). Pass the call's error kind, if it failed. */
      release: (errorKind?: string) => void;
    }
  | { ok: false; reason: OutputScreenDenial };

/**
 * Ask to make ONE moderation call for an output screen. Synchronous; never
 * waits, never queues, never throws. Denied means: do not call.
 */
export function takeOutputScreenSlot(sessionId: string, now: number = Date.now()): OutputScreenSlot {
  if (now < backoffUntil) return deny('rate_limit_backoff', now);
  if (inFlight >= OUTPUT_SCREEN_MAX_IN_FLIGHT) return deny('in_flight_cap', now);
  globalStarts = recent(globalStarts, now);
  if (globalStarts.length >= OUTPUT_SCREEN_MAX_PER_MINUTE) return deny('global_rate_cap', now);
  const mine = recent(sessionStarts.get(sessionId) ?? [], now);
  if (mine.length >= OUTPUT_SCREEN_MAX_PER_SESSION_PER_MINUTE) {
    sessionStarts.set(sessionId, mine);
    return deny('session_rate_cap', now);
  }

  mine.push(now);
  sessionStarts.set(sessionId, mine);
  globalStarts.push(now);
  inFlight += 1;
  run += 1;
  // Bounded: sessions with nothing in the window are forgotten.
  if (sessionStarts.size > 2000) {
    for (const [id, starts] of sessionStarts) {
      if (recent(starts, now).length === 0) sessionStarts.delete(id);
    }
  }

  let released = false;
  return {
    ok: true,
    release: (errorKind?: string) => {
      if (released) return;
      released = true;
      inFlight = Math.max(0, inFlight - 1);
      if (errorKind && PRESSURE.has(errorKind)) {
        const at = Date.now();
        if (at >= backoffUntil) backoffSince = at;
        backoffUntil = at + OUTPUT_SCREEN_BACKOFF_MS;
        log.warn(
          { errorKind, backoffMs: OUTPUT_SCREEN_BACKOFF_MS },
          '[output-guard] the moderation endpoint answered an output screen with a rate limit / overload: ' +
            'output screens are dropped for the back-off window; the call is not retried',
        );
      }
    },
  };
}

/** What the budget has done since the process started (or the last reset). */
export function outputScreenBudgetStats(): {
  run: number;
  inFlight: number;
  backingOff: boolean;
  /** When the back-off in force began (ms); null when not backing off. */
  backoffSince: number | null;
  /** The last screen dropped by the process-wide per-minute cap (ms); null when none. */
  lastGlobalCapDropAt: number | null;
  dropped: Record<OutputScreenDenial, number>;
} {
  const backingOff = Date.now() < backoffUntil;
  return {
    run,
    inFlight,
    backingOff,
    backoffSince: backingOff ? backoffSince : null,
    lastGlobalCapDropAt: lastGlobalCapDropAt || null,
    dropped: { ...dropped },
  };
}

/** Test hook: forget everything. */
export function _resetOutputScreenBudgetForTests(): void {
  inFlight = 0;
  backoffUntil = 0;
  backoffSince = 0;
  lastGlobalCapDropAt = 0;
  globalStarts = [];
  sessionStarts.clear();
  run = 0;
  dropLoggedAt = 0;
  for (const k of Object.keys(dropped) as OutputScreenDenial[]) dropped[k] = 0;
}

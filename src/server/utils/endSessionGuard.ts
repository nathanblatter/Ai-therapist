// The strict end_session crisis guard's switch (ai-therapist-487). OFF BY
// DEFAULT.
//
// system_config.end_session_crisis_guard_strict = {"enabled": true}. Only a
// literal true turns it on; an absent row, a malformed value, or a read that
// fails or is slow is off, which is the guard exactly as it was before
// ai-therapist-487 (one exception, for a process that has already read it as
// on: see endSessionGuardStrict). Read uncached on each end_session call (the
// model calls it at most a few times a session), so a change applies to the
// next call.
//
// What it changes is in toolRegistry.service.ts refuseCrisisEnd and
// docs/crisis.md ("The model cannot end a crisis session"). It follows the
// screening floor's switch (services/screeningFloor.ts).
import { createLogger } from './logger.js';
import { getSystemConfigByKey } from '../db/config.queries.js';

const log = createLogger('endSessionGuard');

export const END_SESSION_GUARD_STRICT_KEY = 'end_session_crisis_guard_strict';

/** Longest the switch read may take. It runs on every end_session call,
 *  switch on or off; slower is off. */
export const END_SESSION_GUARD_SWITCH_TIMEOUT_MS = 1_000;

/** What the last read that succeeded in this process said; null before one. */
let lastRead: boolean | null = null;

/**
 * Is the strict guard switched on in this environment? Never throws.
 *
 * A read that fails or is slow is OFF, with one exception: when the last read
 * that succeeded in this process said ON, a failing read keeps it on. The
 * first thing the strict guard closes is "the database cannot be read, so the
 * model's end goes ahead"; a switch that turned itself off whenever the
 * database could not be read would reopen exactly that. A process that has
 * never read the row as on (the default everywhere) is unaffected: unreadable
 * is off.
 */
export async function endSessionGuardStrict(): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const row = await Promise.race([
      getSystemConfigByKey(END_SESSION_GUARD_STRICT_KEY),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`switch read timed out after ${END_SESSION_GUARD_SWITCH_TIMEOUT_MS} ms`)),
          END_SESSION_GUARD_SWITCH_TIMEOUT_MS,
        );
      }),
    ]);
    let enabled = false;
    try {
      const value = row?.config_value;
      const parsed = typeof value === 'string' ? (JSON.parse(value) as unknown) : value;
      enabled = (parsed as { enabled?: unknown } | null | undefined)?.enabled === true;
    } catch {
      // A row that was read but does not parse is off, and is remembered as off.
      enabled = false;
    }
    lastRead = enabled;
    return enabled;
  } catch (err) {
    if (lastRead === true) {
      log.warn({ err }, `could not read ${END_SESSION_GUARD_STRICT_KEY}; it was on at the last read, keeping it on`);
      return true;
    }
    log.warn({ err }, `could not read ${END_SESSION_GUARD_STRICT_KEY}; treating the strict end_session guard as off`);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Test hook. */
export function _resetEndSessionGuardForTests(): void {
  lastRead = null;
}

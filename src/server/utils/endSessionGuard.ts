// The strict end_session crisis guard's switch (ai-therapist-487). OFF BY
// DEFAULT.
//
// system_config.end_session_crisis_guard_strict = {"enabled": true}. Only a
// literal true turns it on; an absent row or a malformed value is off, which
// is the guard exactly as it was before ai-therapist-487.
//
// It is answered from memory (utils/safetySwitches.ts), so an end_session
// call does not wait on a switch read, and a database that cannot be read
// leaves the switch as it was last read, in this process OR before a restart
// (last known good). The first thing the strict guard closes is "the database
// cannot be read, so the model's end goes ahead"; a switch that turned itself
// off whenever the database could not be read, or on a fresh process during
// an outage, would reopen exactly that. A change applies within
// SAFETY_SWITCH_REFRESH_MS.
//
// What it changes is in toolRegistry.service.ts refuseCrisisEnd and
// docs/crisis.md ("The model cannot end a crisis session").
import {
  SAFETY_SWITCH_TIMEOUT_MS,
  _restartSafetySwitchesForTests,
  safetySwitchOn,
  safetySwitchOnAsync,
} from './safetySwitches.js';

export const END_SESSION_GUARD_STRICT_KEY = 'end_session_crisis_guard_strict';

/** Kept for importers: the bound on the substrate's background read. */
export const END_SESSION_GUARD_SWITCH_TIMEOUT_MS = SAFETY_SWITCH_TIMEOUT_MS;

/** Is the strict guard on, as it is in force? Synchronous, from memory. */
export function endSessionGuardStrictOn(): boolean {
  return safetySwitchOn(END_SESSION_GUARD_STRICT_KEY);
}

/**
 * Is the strict guard switched on in this environment? Never throws. Kept
 * asynchronous for its caller; it answers from memory and does not read the
 * database or wait.
 */
export function endSessionGuardStrict(): Promise<boolean> {
  return safetySwitchOnAsync(END_SESSION_GUARD_STRICT_KEY);
}

/** Test hook: forget what was read. */
export function _resetEndSessionGuardForTests(): void {
  _restartSafetySwitchesForTests();
}

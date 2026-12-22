// The output content guard's switch (system_config.output_content_guard,
// migration 155, OFF by default) and the list of tools it concerns. See
// services/outputContentGuard.service.ts for what the guard does.
//
// Kept apart from the guard, and small on purpose: the chat route, the tool
// executor and the voice managers import THIS module statically and ask
// `outputContentGuardOn()`; they load the guard itself, and wait for it, only
// when the answer is on. With the switch off no participant path awaits an
// import, a read or a screen because of the guard.
//
// Read the way the safety switches are (services/unknownTurnFloor.ts):
// `outputContentGuardOn()` is synchronous and answers from memory, a
// background refresh keeps the value current, an absent, malformed or
// unreadable row is off, and a row that stops being readable keeps the last
// value read. A process that has never read the row answers off.
import { createLogger } from './logger.js';
import { getSystemConfigByKey } from '../db/config.queries.js';

const log = createLogger('outputGuard');

export const OUTPUT_CONTENT_GUARD_CONFIG_KEY = 'output_content_guard';

/** Longest a switch read may take; slower is "not read this time". */
export const OUTPUT_GUARD_SWITCH_TIMEOUT_MS = 1_000;
/** How often the background refresh reads the switch row. */
export const OUTPUT_GUARD_SWITCH_REFRESH_MS = 15_000;

// Unit tests only (the arrangement of unknownTurnFloor.ts): inside a Vitest
// run the switch is off and nothing is read or scheduled, unless the test
// asked for the reader (with db/config.queries mocked) or set the value.
let readInTests = false;
let forcedForTests: boolean | null = null;

let switchValue: boolean | null = null;
let refreshInFlight: Promise<void> | null = null;
let refreshTimer: ReturnType<typeof setInterval> | null = null;
let refreshStarted = false;
let unreadableLoggedAt = 0;

/** Test hook: let the switch read through to the (mocked) config query.
 *  Turning it on or off also forgets the value and stops the refresh. */
export function _readOutputGuardSwitchInTests(on: boolean): void {
  readInTests = on;
  forcedForTests = null;
  switchValue = null;
  refreshInFlight = null;
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = null;
  refreshStarted = false;
  unreadableLoggedAt = 0;
}

/** Test hook: the switch is this value (null: back to the default, off). */
export function _setOutputGuardForTests(on: boolean | null): void {
  forcedForTests = on;
}

function readsDisabled(): boolean {
  return Boolean(process.env.VITEST) && !readInTests;
}

async function readSwitch(): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const row = await Promise.race([
      getSystemConfigByKey(OUTPUT_CONTENT_GUARD_CONFIG_KEY),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`switch read timed out after ${OUTPUT_GUARD_SWITCH_TIMEOUT_MS} ms`)),
          OUTPUT_GUARD_SWITCH_TIMEOUT_MS,
        );
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);
    const value = row?.config_value;
    let parsed: unknown = value;
    if (typeof value === 'string') {
      try {
        parsed = JSON.parse(value) as unknown;
      } catch {
        parsed = null;
      }
    }
    return (parsed as { enabled?: unknown } | null | undefined)?.enabled === true;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Read the switch now and remember it. One read in flight at a time. A read
 * that fails keeps the value it had (off if it never had one). Never throws.
 * Nothing on a participant's path awaits this.
 */
export function refreshOutputGuardSwitch(): Promise<void> {
  if (readsDisabled()) return Promise.resolve();
  if (refreshInFlight) return refreshInFlight;
  const flight = (async () => {
    try {
      const on = await readSwitch();
      if (switchValue !== on && (on || switchValue !== null)) {
        log.warn(`safety switch ${OUTPUT_CONTENT_GUARD_CONFIG_KEY} is now ${on ? 'ON' : 'off'}`);
      }
      switchValue = on;
      unreadableLoggedAt = 0;
    } catch (err) {
      const now = Date.now();
      if (now - unreadableLoggedAt >= 10 * 60 * 1000) {
        unreadableLoggedAt = now;
        log.warn(
          { err },
          `could not read ${OUTPUT_CONTENT_GUARD_CONFIG_KEY}; keeping it ` +
            `${switchValue === true ? 'ON (last value read)' : 'off'}`,
        );
      }
    }
  })().finally(() => {
    if (refreshInFlight === flight) refreshInFlight = null;
  });
  refreshInFlight = flight;
  return flight;
}

/** Start the background refresh: one read now, then one every
 *  OUTPUT_GUARD_SWITCH_REFRESH_MS. Idempotent; never keeps the process alive.
 *  Called at boot and by the first question a process asks. */
export function startOutputGuardSwitchRefresh(): void {
  if (readsDisabled() || refreshStarted) return;
  refreshStarted = true;
  refreshTimer = setInterval(() => void refreshOutputGuardSwitch(), OUTPUT_GUARD_SWITCH_REFRESH_MS);
  if (typeof refreshTimer.unref === 'function') refreshTimer.unref();
  void refreshOutputGuardSwitch();
}

/** Is the guard on, as last read? Synchronous: from memory, no database
 *  read, never waits, never throws. */
export function outputContentGuardOn(): boolean {
  if (forcedForTests !== null) return forcedForTests;
  if (readsDisabled()) return false;
  if (!refreshStarted) startOutputGuardSwitchRefresh();
  return switchValue === true;
}

/**
 * The tools whose arguments are text the MODEL wrote and the participant
 * reads, now (an overlay) or later (a stored row), and whether a call the
 * screen flags (or cannot screen) is HELD (true) or only recorded (false).
 * The guard's own table (ARTEFACT_TOOLS in the service) says which arguments
 * carry the text; a test keeps the two in step. The safety tools
 * (services/toolSafety.ts) are never listed.
 *
 * create_safety_plan is never held, on purpose: a safety plan held back on a
 * false positive, or during a moderation outage, takes a crisis tool away
 * from someone who needs it. It is screened and recorded.
 */
export const ARTEFACT_TOOL_BLOCKS: ReadonlyMap<string, boolean> = new Map([
  ['create_custom_worksheet', true],
  ['assign_practice', true],
  ['show_journaling_prompt', true],
  ['display_session_recap', true],
  ['create_safety_plan', false],
]);

export const ARTEFACT_TOOL_NAMES: ReadonlySet<string> = new Set(ARTEFACT_TOOL_BLOCKS.keys());

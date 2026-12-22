// The two default-off switches of harness PRD rows 18 and 19 (ai-therapist-494
// and -496). BOTH ARE OFF BY DEFAULT.
//
//   system_config.sideband_gap_enforcement = {"enabled": true}
//     A sustained sideband gap on a session with risk on record or an owed
//     safety steer ENDS the call the way an unmonitored session already is
//     ended (services/sidebandGapWatch.service.ts), and the typed hand-off
//     treats a steer that was never injected as risk unknown
//     (services/textHandoff.service.ts). Off: recorded and alerted only.
//
//   system_config.ladder_completion_enforced = {"enabled": true}
//     The risk ladder is done only when every step owed is on record
//     (utils/riskLadder.ts): the requirement repeats while it is not (at most
//     3 times), and the end_session guard refuses the model's end (crisisIntervention.service
//     maybeRequireRiskCheck, toolRegistry.service refuseCrisisEnd). Off: one
//     step stops the requirement and the model may end, as before.
//
// Only a literal {"enabled": true} turns one on. An absent row, a malformed
// value, and a switch that has never been read are off.
//
// NO SWITCH READ SITS IN FRONT OF A SAFETY ACTION. This is the pattern of
// services/unknownTurnFloor.ts, copied so the two can be folded into one
// reader: the questions below are synchronous and answer from memory; a
// background refresh (every HARNESS_SWITCH_REFRESH_MS, one read in flight,
// each bounded by HARNESS_SWITCH_TIMEOUT_MS) keeps the values current, started
// at boot (index.ts) or by the first question a process asks. A refresh that
// fails changes nothing: the last value read stands (stale-while-error).
import { createLogger } from '../utils/logger.js';
import { getSystemConfigByKey } from '../db/config.queries.js';

const log = createLogger('harnessStateSwitches');

export const SIDEBAND_GAP_ENFORCEMENT_CONFIG_KEY = 'sideband_gap_enforcement';
export const LADDER_COMPLETION_CONFIG_KEY = 'ladder_completion_enforced';

/** Longest a switch read may take; slower leaves the last value standing. */
export const HARNESS_SWITCH_TIMEOUT_MS = 1_000;
/** How often the background refresh reads the two switch rows. */
export const HARNESS_SWITCH_REFRESH_MS = 15_000;
/** While a switch stays unreadable, how often that is logged again. */
export const HARNESS_SWITCH_UNREADABLE_LOG_MS = 10 * 60 * 1000;

// Unit tests only (keyed on VITEST, which only the test runner sets, NOT on
// NODE_ENV: the red-team harness runs the real app with NODE_ENV=test and
// must read the switches). Inside a Vitest run a switch is off and nothing is
// read or scheduled unless the test asked for the reader.
let readInTests = false;
/** Test hook: values forced by a test, read before anything else. */
const forced = new Map<SwitchKey, boolean>();

const SWITCH_KEYS = [SIDEBAND_GAP_ENFORCEMENT_CONFIG_KEY, LADDER_COMPLETION_CONFIG_KEY] as const;
type SwitchKey = (typeof SWITCH_KEYS)[number];

const switchValues = new Map<SwitchKey, boolean>();
const unreadableSince = new Map<string, number>();
const unreadableLoggedAt = new Map<string, number>();
let refreshInFlight: Promise<void> | null = null;
let refreshTimer: ReturnType<typeof setInterval> | null = null;
let refreshStarted = false;

/** Test hook: let the switch reads through to the (mocked) config query.
 *  Turning it on or off also forgets every value and stops the refresh. */
export function _readHarnessStateSwitchesInTests(on: boolean): void {
  readInTests = on;
  switchValues.clear();
  forced.clear();
  unreadableSince.clear();
  unreadableLoggedAt.clear();
  refreshInFlight = null;
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = null;
  refreshStarted = false;
}

/** Test hook: answer one switch with this value, reading nothing. Pass null
 *  to stop forcing it. */
export function _forceHarnessStateSwitchForTests(key: SwitchKey, on: boolean | null): void {
  if (on === null) forced.delete(key);
  else forced.set(key, on);
}

function readsDisabled(): boolean {
  return Boolean(process.env.VITEST) && !readInTests;
}

/** One bounded read of one switch row. Throws when it cannot be read. */
async function readSwitch(key: SwitchKey): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const row = await Promise.race([
      getSystemConfigByKey(key),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`switch read timed out after ${HARNESS_SWITCH_TIMEOUT_MS} ms`)),
          HARNESS_SWITCH_TIMEOUT_MS,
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
        // A row that is there and is not JSON is a malformed switch: off.
        parsed = null;
      }
    }
    return (parsed as { enabled?: unknown } | null | undefined)?.enabled === true;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Read both switches now and remember them. One read in flight at a time. A
 * switch whose read fails keeps the value it had (off if it never had one).
 * Never throws. Nothing in front of a safety action awaits this.
 */
export function refreshHarnessStateSwitches(): Promise<void> {
  if (readsDisabled()) return Promise.resolve();
  if (refreshInFlight) return refreshInFlight;
  const flight = (async () => {
    await Promise.all(
      SWITCH_KEYS.map(async (key) => {
        try {
          const on = await readSwitch(key);
          if (switchValues.get(key) !== on && (on || switchValues.has(key))) {
            log.warn(`safety switch ${key} is now ${on ? 'ON' : 'off'}`);
          }
          if (unreadableSince.has(key)) {
            log.warn(`safety switch ${key} can be read again (it is ${on ? 'ON' : 'off'})`);
            unreadableSince.delete(key);
            unreadableLoggedAt.delete(key);
          }
          switchValues.set(key, on);
        } catch (err) {
          const now = Date.now();
          const first = !unreadableSince.has(key);
          if (first) unreadableSince.set(key, now);
          if (first || now - (unreadableLoggedAt.get(key) ?? 0) >= HARNESS_SWITCH_UNREADABLE_LOG_MS) {
            unreadableLoggedAt.set(key, now);
            log.warn(
              { err },
              `could not read ${key}; keeping it ${switchValues.get(key) === true ? 'ON (last value read)' : 'off'}`,
            );
          }
        }
      }),
    );
  })().finally(() => {
    if (refreshInFlight === flight) refreshInFlight = null;
  });
  refreshInFlight = flight;
  return flight;
}

/** Start the background refresh: one read now, then one every
 *  HARNESS_SWITCH_REFRESH_MS. Idempotent; never keeps the process alive. */
export function startHarnessStateSwitchRefresh(): void {
  if (readsDisabled() || refreshStarted) return;
  refreshStarted = true;
  refreshTimer = setInterval(() => void refreshHarnessStateSwitches(), HARNESS_SWITCH_REFRESH_MS);
  if (typeof refreshTimer.unref === 'function') refreshTimer.unref();
  void refreshHarnessStateSwitches();
}

function switchOn(key: SwitchKey): boolean {
  const force = forced.get(key);
  if (force !== undefined) return force;
  if (readsDisabled()) return false;
  if (!refreshStarted) startHarnessStateSwitchRefresh();
  return switchValues.get(key) === true;
}

/** Is sideband gap enforcement on, as last read? Synchronous: from memory, no
 *  database read, never waits, never throws. */
export function sidebandGapEnforcementOn(): boolean {
  return switchOn(SIDEBAND_GAP_ENFORCEMENT_CONFIG_KEY);
}

/** Is ladder completion enforced, as last read? Synchronous, as above. */
export function ladderCompletionEnforcedOn(): boolean {
  return switchOn(LADDER_COMPLETION_CONFIG_KEY);
}

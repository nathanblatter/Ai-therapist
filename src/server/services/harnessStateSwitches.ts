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
// Only a literal {"enabled": true} turns one on. An absent row and a malformed
// value are off; a switch that cannot be read keeps the last value read
// (through a restart too), and is off only when nothing was ever read.
//
// NO SWITCH READ SITS IN FRONT OF A SAFETY ACTION. The questions below are
// synchronous and answer from the one safety switch substrate
// (utils/safetySwitches.ts, harness wave 3): read before the server accepts
// traffic, refreshed in the background, the last value read standing through
// a failed read and through a restart (last known good). This module used to
// carry its own copy of that reader; the exported names are kept.
import {
  SAFETY_SWITCH_REFRESH_MS,
  SAFETY_SWITCH_TIMEOUT_MS,
  SAFETY_SWITCH_UNREADABLE_LOG_MS,
  _readSafetySwitchesInTests,
  refreshSafetySwitches,
  safetySwitchOn,
  startSafetySwitchRefresh,
} from '../utils/safetySwitches.js';

export const SIDEBAND_GAP_ENFORCEMENT_CONFIG_KEY = 'sideband_gap_enforcement';
export const LADDER_COMPLETION_CONFIG_KEY = 'ladder_completion_enforced';

/** Longest a switch read may take; slower leaves the last value standing. */
export const HARNESS_SWITCH_TIMEOUT_MS = SAFETY_SWITCH_TIMEOUT_MS;
/** How often the background refresh reads the switch rows. */
export const HARNESS_SWITCH_REFRESH_MS = SAFETY_SWITCH_REFRESH_MS;
/** While a switch stays unreadable, how often that is logged again. */
export const HARNESS_SWITCH_UNREADABLE_LOG_MS = SAFETY_SWITCH_UNREADABLE_LOG_MS;

type SwitchKey = typeof SIDEBAND_GAP_ENFORCEMENT_CONFIG_KEY | typeof LADDER_COMPLETION_CONFIG_KEY;

/** Test hook: values forced by a test, read before anything else. */
const forced = new Map<SwitchKey, boolean>();

/** Test hook: let the switch reads through to the (mocked) config query.
 *  Turning it on or off also forgets every value and stops the refresh. */
export function _readHarnessStateSwitchesInTests(on: boolean): void {
  forced.clear();
  _readSafetySwitchesInTests(on);
}

/** Test hook: answer one switch with this value, reading nothing. Pass null
 *  to stop forcing it. */
export function _forceHarnessStateSwitchForTests(key: SwitchKey, on: boolean | null): void {
  if (on === null) forced.delete(key);
  else forced.set(key, on);
}

/**
 * Read the safety switches now and remember them. One read in flight at a
 * time; a failed read keeps every value. Never throws. Nothing in front of a
 * safety action awaits this.
 */
export function refreshHarnessStateSwitches(): Promise<void> {
  return refreshSafetySwitches().then(() => undefined);
}

/** Start the background refresh (the substrate's; index.ts boots it). Idempotent. */
export function startHarnessStateSwitchRefresh(): void {
  startSafetySwitchRefresh();
}

function switchOn(key: SwitchKey): boolean {
  const force = forced.get(key);
  if (force !== undefined) return force;
  return safetySwitchOn(key);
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

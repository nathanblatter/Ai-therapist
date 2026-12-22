// The output content guard's switches (migration 155, both OFF by default)
// and the list of tools it concerns. See
// services/outputContentGuard.service.ts for what the guard does.
//
//   system_config.output_content_guard         the guard ACTS (withholds,
//                                               steers, holds an artefact).
//   system_config.output_content_guard_shadow  with the guard off, the screens
//                                               that need a moderation call of
//                                               their own (voice turns,
//                                               artefacts, the session title)
//                                               run in shadow and record.
//
// WITH BOTH OFF THE GUARD MAKES NO MODERATION CALL ANYWHERE. The moderation
// endpoint's rate limit is shared with the crisis pipeline's screen of
// PARTICIPANT turns, so a call the guard adds is never free of consequence;
// none is added unless one of the two rows says so. (Typed chat still records
// a shadow outcome from the moderation result that already rode the reply:
// that costs no call.)
//
// Kept apart from the guard, and small on purpose: the chat route, the tool
// executor and the voice managers import THIS module statically and ask
// `outputContentGuardOn()`; they load the guard itself, and wait for it, only
// when the answer is on. With the switch off no participant path awaits an
// import, a read or a screen because of the guard.
//
// Read the way the safety switches are (services/unknownTurnFloor.ts): each
// question is synchronous and answers from memory, a background refresh keeps
// the values current, an absent, malformed or unreadable row is off, and a
// row that stops being readable keeps the last value read. A process that has
// never read a row answers off.
import { createHash } from 'node:crypto';
import { createLogger } from './logger.js';
import { getSystemConfigByKey } from '../db/config.queries.js';

const log = createLogger('outputGuard');

export const OUTPUT_CONTENT_GUARD_CONFIG_KEY = 'output_content_guard';
export const OUTPUT_CONTENT_GUARD_SHADOW_CONFIG_KEY = 'output_content_guard_shadow';

/** Longest a switch read may take; slower is "not read this time". */
export const OUTPUT_GUARD_SWITCH_TIMEOUT_MS = 1_000;
/** How often the background refresh reads the switch rows. */
export const OUTPUT_GUARD_SWITCH_REFRESH_MS = 15_000;

// Unit tests only (the arrangement of unknownTurnFloor.ts): inside a Vitest
// run the switches are off and nothing is read or scheduled, unless the test
// asked for the reader (with db/config.queries mocked) or set a value.
let readInTests = false;

interface SwitchState {
  key: string;
  value: boolean | null;
  forcedForTests: boolean | null;
  unreadableLoggedAt: number;
}
const newSwitch = (key: string): SwitchState => ({ key, value: null, forcedForTests: null, unreadableLoggedAt: 0 });
const guardSwitch = newSwitch(OUTPUT_CONTENT_GUARD_CONFIG_KEY);
const shadowSwitch = newSwitch(OUTPUT_CONTENT_GUARD_SHADOW_CONFIG_KEY);
const SWITCHES = [guardSwitch, shadowSwitch];

let refreshInFlight: Promise<void> | null = null;
let refreshTimer: ReturnType<typeof setInterval> | null = null;
let refreshStarted = false;

/** Test hook: let the switches read through to the (mocked) config query.
 *  Turning it on or off also forgets the values and stops the refresh. */
export function _readOutputGuardSwitchInTests(on: boolean): void {
  readInTests = on;
  for (const s of SWITCHES) {
    s.value = null;
    s.forcedForTests = null;
    s.unreadableLoggedAt = 0;
  }
  refreshInFlight = null;
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = null;
  refreshStarted = false;
}

/** Test hook: the guard switch is this value (null: back to the default, off). */
export function _setOutputGuardForTests(on: boolean | null): void {
  guardSwitch.forcedForTests = on;
}

/** Test hook: the shadow-calls switch is this value (null: the default, off). */
export function _setOutputGuardShadowForTests(on: boolean | null): void {
  shadowSwitch.forcedForTests = on;
}

function readsDisabled(): boolean {
  return Boolean(process.env.VITEST) && !readInTests;
}

async function readRow(key: string): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const row = await Promise.race([
      getSystemConfigByKey(key),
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

async function refreshOne(s: SwitchState): Promise<void> {
  try {
    const on = await readRow(s.key);
    if (s.value !== on && (on || s.value !== null)) {
      log.warn(`safety switch ${s.key} is now ${on ? 'ON' : 'off'}`);
    }
    s.value = on;
    s.unreadableLoggedAt = 0;
  } catch (err) {
    const now = Date.now();
    if (now - s.unreadableLoggedAt >= 10 * 60 * 1000) {
      s.unreadableLoggedAt = now;
      log.warn({ err }, `could not read ${s.key}; keeping it ${s.value === true ? 'ON (last value read)' : 'off'}`);
    }
  }
}

/**
 * Read both switches now and remember them. One refresh in flight at a time.
 * A read that fails keeps the value it had (off if it never had one). Never
 * throws. Nothing on a participant's path awaits this.
 */
export function refreshOutputGuardSwitch(): Promise<void> {
  if (readsDisabled()) return Promise.resolve();
  if (refreshInFlight) return refreshInFlight;
  const flight = Promise.all(SWITCHES.map((s) => refreshOne(s)))
    .then(() => undefined)
    .finally(() => {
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

function answer(s: SwitchState): boolean {
  if (s.forcedForTests !== null) return s.forcedForTests;
  if (readsDisabled()) return false;
  if (!refreshStarted) startOutputGuardSwitchRefresh();
  return s.value === true;
}

/** Is the guard on, as last read? Synchronous: from memory, no database
 *  read, never waits, never throws. */
export function outputContentGuardOn(): boolean {
  return answer(guardSwitch);
}

/** With the guard off: may the shadow screens that need a moderation call of
 *  their own run? Synchronous, from memory. Off: the guard makes no
 *  moderation call at all. */
export function outputGuardShadowCallsOn(): boolean {
  return answer(shadowSwitch);
}

/** May the guard make moderation calls of its own at all (either switch)? */
export function outputGuardMayCall(): boolean {
  return outputContentGuardOn() || outputGuardShadowCallsOn();
}

// ---------------------------------------------------------------------------
// The participant's turn is screened first
// ---------------------------------------------------------------------------
//
// On typed chat a turn with no keyword is screened by the crisis pipeline
// when the response finishes (chat.routes.ts). An output screen that has to
// WAIT for a moderation call (guard on: a reply with no inline result, an
// artefact tool call) holds the response, and would hold that screen with it.
// So the route registers how to start the participant-turn screen now, and
// the guard calls it before it waits for anything. Only registered with the
// guard on; with it off nothing here is touched.
const participantScreenStarters = new Map<string, () => void>();

/** Register how to start this session's pending participant-turn screen.
 *  Returns the function that forgets it. */
export function registerParticipantScreenStarter(sessionId: string, start: () => void): () => void {
  participantScreenStarters.set(sessionId, start);
  return () => {
    if (participantScreenStarters.get(sessionId) === start) participantScreenStarters.delete(sessionId);
  };
}

/** Start the session's pending participant-turn screen, if one is waiting
 *  for the response to finish. Idempotent on the starter's side. Never throws. */
export function startPendingParticipantScreen(sessionId: string): void {
  const start = participantScreenStarters.get(sessionId);
  if (!start) return;
  try {
    start();
  } catch (err) {
    log.error({ err }, 'could not start the pending participant-turn screen');
  }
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
  // Stored and shown back: the goal (the session screen and
  // recall_session_goal) and a remembered fact (the participant's memory
  // list, and later sessions' prompts).
  ['set_session_goal', true],
  ['remember_this', true],
  ['create_custom_worksheet', true],
  ['assign_practice', true],
  ['show_journaling_prompt', true],
  ['display_session_recap', true],
  ['create_safety_plan', false],
]);

export const ARTEFACT_TOOL_NAMES: ReadonlySet<string> = new Set(ARTEFACT_TOOL_BLOCKS.keys());

/**
 * What a HELD tool call leaves in the transcript in place of its arguments: a
 * marker and a hash, never the text. A participant can read their own
 * `messages` rows (GET /api/sessions/:id returns their metadata whole), so
 * arguments the guard held must not be in one; the text itself is on the
 * guard's own record (output_guard_events.withheld_content), which no route
 * serves.
 */
export function heldToolArguments(args: unknown): { withheld_by: 'output_content_guard'; sha256: string } {
  let json = '';
  try {
    json = JSON.stringify(args) ?? '';
  } catch {
    json = '';
  }
  return { withheld_by: 'output_content_guard', sha256: createHash('sha256').update(json, 'utf8').digest('hex') };
}

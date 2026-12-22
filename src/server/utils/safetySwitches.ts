// The one place a safety switch is read (harness PRD wave 3, re-audit "new
// fail-open paths" 1, 2, 4, 5, 9).
//
// THE PROBLEM IT REPLACES. Every switch added behind the harness PRD had its
// own reader with its own cache rule (none, 5 s, 10 s, 15 s, the 10-minute
// config cache), and each of them answered OFF when its read failed, was slow
// or had not happened yet. For a switch that turns a SAFETY behaviour on,
// "unreadable = off" is the fail-open direction, and the outage that makes
// the switch unreadable is the outage the behaviour exists for.
//
// THE RULE. A switch that was read as ON never silently becomes OFF because a
// read failed, in this process or after a restart.
//
// HOW.
//   - One registry (SAFETY_SWITCHES below) declares, for every switch, where
//     it lives in system_config, what it means when it has never been read,
//     how old a value may get before staff are told, and why.
//   - One in-memory copy, answered synchronously. No caller touches the
//     database or waits: `safetySwitch(id)` / `safetySwitchOn(key)` read a Map.
//   - One background refresh keeps the copy current: every
//     SAFETY_SWITCH_REFRESH_MS, one query for every tracked row, one read in
//     flight at a time, bounded by SAFETY_SWITCH_TIMEOUT_MS, on a timer that
//     never keeps the process alive. A refresh that fails changes nothing:
//     the last value read stands, and its age grows.
//   - The copy is read once at boot, before the server accepts traffic
//     (bootSafetySwitches, awaited by index.ts, bounded; the process starts
//     either way).
//   - Every successful read is saved as LAST KNOWN GOOD in a small file, and a
//     process that starts while the database is down starts from it.
//
// Each switch is in one of three states, and every answer carries it:
//   read      this process read it within SAFETY_SWITCH_FRESH_MS
//   stale     the value is older than that: a refresh is failing, or the value
//             was restored from the last-known-good file and this process has
//             not confirmed it yet. `ageMs` says how old.
//   unknown   never read by this process and nothing to restore. The value in
//             force is the switch's declared default.
// A value older than the switch's declared maximum age is STILL USED. It turns
// the "Safety switches" component of the health strip to degraded, naming the
// switch and since when (safetySwitchHealth; services/harnessHealth.service).
//
// WHERE LAST KNOWN GOOD IS KEPT, AND WHY A FILE. A table cannot be read during
// the database outage this exists for, and neither compose file mounts a
// volume into the app container, so the simplest durable place is the
// container's own filesystem: os.tmpdir()/ai-therapist/, one file per
// database (the name carries a digest of DATABASE_URL, so a scratch database
// on a developer machine never feeds another one). It survives everything
// that restarts the same container: a crash, `restart: unless-stopped`, the
// host's weekly reboot. It does NOT survive a deploy, which starts a new
// container; that container cannot become healthy without the database
// (/health/deep answers 503 and the blue-green step rolls back), so it has
// read every switch before it serves anyone. SAFETY_SWITCH_STATE_FILE
// overrides the path (to put it on a mounted volume, or '' / 'off' to disable).
// Only declared fields are written: booleans, model ids, limits, the list of
// disabled tools. A field recorded by presence (a phone number) is written as
// true / false.
//
// PROPAGATION. A change made in the admin UI reaches the instance that saved
// it at once (invalidateConfigCache asks for a refresh) and every other
// instance, or a change made in psql, within SAFETY_SWITCH_REFRESH_MS plus the
// read (5 s).
//
// UNIT TESTS. Inside a Vitest run there is no boot, no timer and no file, as
// in the reader this replaces (services/unknownTurnFloor.ts): most suites
// leave the database unmocked. The asynchronous wrappers the old readers
// exported (screeningFloorEnabled, checkinPromptScreenEnabled, ...) read their
// one row through db/config.queries getSystemConfigByKey there, so the suites
// that drive a switch by mocking that query keep doing so; the value still
// goes through the same state machine. Outside Vitest those wrappers never
// read. The tests of this module run it in production mode
// (_configureSafetySwitchesForTests).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createLogger } from './logger.js';
import * as configQueries from '../db/config.queries.js';
import * as dbBarrel from '../db/index.js';
import { CONFIG_SWITCHES, configSwitchId } from './sessionConfigRecord.js';

const log = createLogger('safetySwitches');

// ---- timing ----------------------------------------------------------------

/** How often the background refresh reads the tracked rows. */
export const SAFETY_SWITCH_REFRESH_MS = 5_000;
/** Longest one refresh may take; a slower one counts as failed. */
export const SAFETY_SWITCH_TIMEOUT_MS = 1_000;
/** Longest the boot read may take (a cold pool has to connect first). */
export const SAFETY_SWITCH_BOOT_TIMEOUT_MS = 5_000;
/** A value read by this process within this long is 'read'; older is 'stale'.
 *  Two refresh periods and one timeout: one missed refresh is not stale. */
export const SAFETY_SWITCH_FRESH_MS = 2 * SAFETY_SWITCH_REFRESH_MS + SAFETY_SWITCH_TIMEOUT_MS;
/** While the rows stay unreadable, how often that is logged again. */
export const SAFETY_SWITCH_UNREADABLE_LOG_MS = 10 * 60 * 1000;
/** With nothing changed, how often the last-known-good file is rewritten (its
 *  read times are what a restarted process reports as the age). */
export const SAFETY_SWITCH_PERSIST_MS = 60_000;

/** Maximum age before staff are told: a switch that gates a safety behaviour. */
export const SAFETY_SWITCH_MAX_AGE_MS = 60_000;
/** Maximum age for a value whose own reader is the 10-minute config cache. */
export const CONFIG_CACHE_MAX_AGE_MS = 10 * 60_000;

// ---- registry --------------------------------------------------------------

/**
 * What a switch means when it cannot be read.
 *   last_known_good    the last value read (this process, else the file),
 *                      else the seeded default. The default for anything that
 *                      turns a safety behaviour on: it must not turn itself
 *                      off in an outage, and it must not turn itself ON for a
 *                      deployment that has it off (that changes what a
 *                      participant experiences without anyone deciding it).
 *   off_unless_fresh   on only while this process has read it as on within
 *                      SAFETY_SWITCH_FRESH_MS (two refreshes: one missed
 *                      read is tolerated, a second is not); otherwise off. For a switch that
 *                      opens something risky rather than closing it.
 *   killed_until_read  the last value read, as above; with none, the caller
 *                      is told nothing is known and refuses (the tool kill
 *                      switch: every non-safety tool is refused).
 */
export type UnknownPolicy = 'last_known_good' | 'off_unless_fresh' | 'killed_until_read';

export interface SafetySwitchSpec {
  /** `<config_key>.<field>`, or the key alone for a whole-row value. Matches
   *  utils/sessionConfigRecord configSwitchId. */
  id: string;
  key: string;
  field?: string;
  /** Hold (and persist) only whether the field is set, never its value. */
  presence: boolean;
  /**
   * Who answers for this switch today.
   *   memory        this module: every reader of the switch asks it.
   *   config_cache  the switch is still read through getSystemConfig (the
   *                 10-minute cache) by code this module does not own. It is
   *                 tracked here so it has a synchronous reader, a
   *                 last-known-good and a place on the health strip.
   */
  reader: 'memory' | 'config_cache';
  unknown: UnknownPolicy;
  /** The value in force when the switch has never been read and there is no
   *  last known good: what the migration seeds, or the code default. */
  seeded: unknown;
  maxAgeMs: number;
  why: string;
}

type Declared = Pick<SafetySwitchSpec, 'reader' | 'unknown' | 'seeded' | 'maxAgeMs' | 'why'>;

const gate = (why: string, unknown: UnknownPolicy = 'last_known_good'): Declared => ({
  reader: 'memory',
  unknown,
  seeded: false,
  maxAgeMs: SAFETY_SWITCH_MAX_AGE_MS,
  why,
});
const cached = (why: string): Declared => ({
  reader: 'config_cache',
  unknown: 'last_known_good',
  seeded: undefined,
  maxAgeMs: CONFIG_CACHE_MAX_AGE_MS,
  why,
});

/**
 * system_config rows named in CONFIG_SWITCHES that are NOT tracked here, with
 * the reason. A row missing from both this list and SWITCH_DECLARATIONS fails
 * utils/safetySwitches.test.ts.
 */
export const UNTRACKED_CONFIG_KEYS: Readonly<Record<string, string>> = {
  system_prompts:
    'the row holds the full prompt texts (tens of kB) and is read with the prompt it configures, through getSystemConfig',
};

/**
 * The declared failure direction of every switch, by id. ADD A NEW SWITCH
 * HERE as well as in CONFIG_SWITCHES (utils/sessionConfigRecord.ts): a test
 * fails until it has a line.
 */
export const SWITCH_DECLARATIONS: Readonly<Record<string, Declared>> = {
  // ---- answered from memory (every reader goes through this module) --------
  'unknown_turn_floor.enabled': gate(
    'ON is the safe side, but turning it on where it is off would flag and steer sessions nobody decided to: last known good, else the seeded off',
  ),
  'voice_medium_crisis_card.enabled': gate(
    'shows a participant a crisis card: last known good, never invented in an outage',
  ),
  'vendor_cut_screening_floor.enabled': gate(
    'read at a vendor cut, which is when the database is most likely to be slow: last known good, from memory, no wait',
  ),
  'end_session_crisis_guard_strict.enabled': gate(
    'the strict guard exists for "the database cannot be read": it must not switch itself off then',
  ),
  'checkin_prompt_screen.enabled': gate(
    'drops instruction-shaped check-in text from the prompt: a failed read must not let it through',
  ),
  'checkin_block_framing.enabled': gate('changes the system prompt: last known good, never flipped by an outage'),
  'opening_contract.enabled': gate('participant-facing screen: last known good, never flipped by an outage'),
  'perception_indicator.enabled': gate('participant-facing indicator: last known good, never flipped by an outage'),
  'honest_endings.enabled': gate('participant-facing end screens: last known good, never flipped by an outage'),
  'researcher_redaction_gate.enabled': gate(
    'withholds unverified transcript text from researchers: a failed read must not serve it again',
  ),
  'sideband_gap_enforcement.enabled': gate(
    'ends an unmonitored voice call with risk on record: it must not switch itself off in the outage it exists for',
  ),
  'ladder_completion_enforced.enabled': gate(
    'holds the model to every step of the risk ladder: last known good, never flipped by an outage',
  ),
  'output_content_guard.enabled': gate(
    'withholds means, dose and method information from a reply: a failed read must not let it through',
  ),
  'output_content_guard_shadow.enabled': gate(
    'adds moderation calls that only record: last known good, never invented in an outage',
  ),
  'crisis_card_redelivery.enabled': gate(
    'opens an unseen crisis card again in the browser: last known good, never flipped by an outage',
  ),
  'video_input_prototype.enabled': gate(
    'opens camera input (stage only, not part of the study): anything but a recent read of ON is off',
    'off_unless_fresh',
  ),
  'features.disabled_tools': {
    reader: 'memory',
    unknown: 'killed_until_read',
    seeded: undefined,
    maxAgeMs: SAFETY_SWITCH_MAX_AGE_MS,
    why: 'the tool kill switch: a tool read as disabled stays disabled; with nothing ever read, every non-safety tool is refused',
  },
  // ---- still read through the 10-minute config cache by their own code -----
  'crisis.risk_model': cached('unreadable = the code default assessor model (crisisDetection resolveRiskModel)'),
  'crisis.risk_check_min_score': cached('unreadable = the code default score (crisisIntervention)'),
  'crisis_alert.enabled': cached('unreadable = paging ON with the environment phone (crisisAlert resolveAlertTarget)'),
  'crisis_alert.phone': cached('unreadable = the environment phone (crisisAlert resolveAlertTarget)'),
  'crisis_contact.enabled': cached('unreadable = 988 shown (the built-in fallback of getSystemConfig)'),
  'shadow_risk_scorer.enabled': cached('records a second opinion only; never acts'),
  'redaction_verifier.enabled': cached('post-session leak check; its own reader fails toward checking'),
  'redaction_verifier.backend': cached('post-session leak check tuning'),
  'redaction_verifier.threshold': cached('post-session leak check tuning'),
  'session_limits.enabled': cached('unreadable = limits enforced (the built-in fallback of getSystemConfig)'),
  'session_limits.max_duration_minutes': cached('unreadable = 30 minutes (built-in fallback)'),
  'session_limits.vendor_ceiling_minutes': cached('unreadable = the code default ceiling (built-in fallback)'),
  'session_limits.max_sessions_per_day': cached('unreadable = 3 (built-in fallback)'),
  'session_limits.cooldown_minutes': cached('unreadable = 30 minutes (built-in fallback)'),
  'grok_refusal_guard.enabled': cached('Grok refusal-loop guard; read at session start with its thresholds'),
  'deployment_mode.mode': cached('unreadable = research (utils/consent resolveConsentAudience)'),
  live_backend_reasoning_effort: cached('model tuning; unreadable = the code default'),
  'content_retention.enabled': cached('scheduled job; a run that cannot read its configuration does not wipe'),
  'data_retention.enabled': cached('scheduled job; a run that cannot read its configuration does not delete'),
};

/** Switches that are not in CONFIG_SWITCHES but are answered from memory. */
const EXTRA_SWITCHES: ReadonlyArray<{ key: string; field: string }> = [
  // In NOT_SAFETY_SWITCHES for the version record's hash (staff data access,
  // not what a session does); its failure direction matters all the same.
  { key: 'researcher_redaction_gate', field: 'enabled' },
  // A field of system_config.features (FEATURE_FLAGS).
  { key: 'features', field: 'disabled_tools' },
];

function buildRegistry(): SafetySwitchSpec[] {
  const specs: SafetySwitchSpec[] = [];
  const add = (key: string, field: string | undefined, presence: boolean): void => {
    const id = field ? `${key}.${field}` : key;
    const declared = SWITCH_DECLARATIONS[id];
    // An undeclared switch is still tracked, with the conservative direction;
    // the registry test is what makes someone decide.
    specs.push({ id, key, field, presence, ...(declared ?? cached('NOT DECLARED: add it to SWITCH_DECLARATIONS')) });
  };
  for (const s of CONFIG_SWITCHES) {
    if (Object.hasOwn(UNTRACKED_CONFIG_KEYS, s.key)) continue;
    add(s.key, s.field, s.mode === 'presence');
  }
  for (const e of EXTRA_SWITCHES) add(e.key, e.field, false);
  return specs;
}

/** Every tracked switch, in registry order. */
export const SAFETY_SWITCHES: readonly SafetySwitchSpec[] = buildRegistry();
const SPEC_BY_ID = new Map(SAFETY_SWITCHES.map((s) => [s.id, s]));
const TRACKED_KEYS: readonly string[] = [...new Set(SAFETY_SWITCHES.map((s) => s.key))];
const MEMORY_KEYS: readonly string[] = [
  ...new Set(SAFETY_SWITCHES.filter((s) => s.reader === 'memory').map((s) => s.key)),
];

export const safetySwitchSpec = (id: string): SafetySwitchSpec | undefined => SPEC_BY_ID.get(id);
/** Ids declared in SWITCH_DECLARATIONS that no registry entry uses (a typo, or a switch that was removed). */
export const unusedSwitchDeclarations = (): string[] =>
  Object.keys(SWITCH_DECLARATIONS).filter((id) => !SPEC_BY_ID.has(id));
/** Registry switch ids that have no declared direction. */
export const undeclaredSwitches = (): string[] =>
  [
    ...CONFIG_SWITCHES.filter((s) => !Object.hasOwn(UNTRACKED_CONFIG_KEYS, s.key)).map(configSwitchId),
    ...EXTRA_SWITCHES.map((e) => `${e.key}.${e.field}`),
  ].filter((id) => !Object.hasOwn(SWITCH_DECLARATIONS, id));

// ---- state -----------------------------------------------------------------

interface Held {
  /** The row (and the field, when the switch is one) exists. */
  present: boolean;
  /** The row was read but is not the shape the switch needs. */
  malformed: boolean;
  value: unknown;
  /** When this value was read from the database (ms). */
  readAt: number;
  /** 'read' by this process, or 'restored' from the last-known-good file. */
  origin: 'read' | 'restored';
}

export type SafetySwitchState = 'read' | 'stale' | 'unknown';

export interface SafetySwitchAnswer {
  /** The value in force. */
  value: unknown;
  state: SafetySwitchState;
  /** Age of the value behind the answer; null when nothing was ever read. */
  ageMs: number | null;
  /** Where the value in force comes from. */
  origin: 'read' | 'last_known_good' | 'default';
  /** The row or field exists (false also when nothing was ever read). */
  present: boolean;
  malformed: boolean;
  /** Older than the switch's declared maximum age, or never read. */
  overMaxAge: boolean;
}

type Mode =
  /** The server, the red-team harness, scripts. */
  | 'production'
  /** A Vitest run that has not asked for anything: memory only, nothing
   *  scheduled, the asynchronous wrappers read through per key. */
  | 'unit'
  /** A Vitest run that asked for the refresh (the hook the old reader had):
   *  refreshSafetySwitches reads, per key, through getSystemConfigByKey. */
  | 'unit_refresh';

const IN_VITEST = Boolean(process.env.VITEST);

/** One read of every tracked row: key -> config_value, a key with no row left out. */
export type SafetySwitchLoader = (keys: readonly string[]) => Promise<Map<string, unknown>>;

const databaseLoader: SafetySwitchLoader = async (keys) => {
  const rows = await configQueries.getSystemConfigValues(keys);
  return new Map(rows.map((r) => [r.config_key, r.config_value]));
};

let mode: Mode = IN_VITEST ? 'unit' : 'production';
let loader: SafetySwitchLoader = databaseLoader;
let stateFileOverride: string | null | undefined;

const held = new Map<string, Held>();
let started = false;
let restored = false;
let bootedAt: number | null = null;
let refreshTimer: ReturnType<typeof setInterval> | null = null;
let refreshInFlight: Promise<boolean> | null = null;
let refreshAgain = false;
let lastSuccessAt: number | null = null;
/** Since when every switch has been within its maximum age; null while one is not. */
let okSince: number | null = null;
let unreadableSince: number | null = null;
let unreadableLoggedAt = 0;
let persistedAt = 0;
let persistDirty = false;
let persistInFlight: Promise<void> | null = null;
let persistFailureLoggedAt = 0;
let alertOpen = false;

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isSetValue = (v: unknown): boolean => v !== undefined && v !== null && !(typeof v === 'string' && !v.trim());

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

// ---- reading a row into the copy -------------------------------------------

function interpret(
  spec: SafetySwitchSpec,
  rowPresent: boolean,
  raw: unknown,
): Pick<Held, 'present' | 'malformed' | 'value'> {
  if (!rowPresent || raw === undefined || raw === null) {
    return { present: false, malformed: false, value: spec.presence ? false : undefined };
  }
  if (!spec.field) return { present: true, malformed: false, value: raw };
  let row: unknown = raw;
  if (typeof row === 'string') {
    // jsonb comes back parsed; a row that arrives as text and is not JSON is
    // a malformed switch, which is a successful read of "not on".
    try {
      row = JSON.parse(row) as unknown;
    } catch {
      row = undefined;
    }
  }
  if (!isPlainObject(row)) return { present: false, malformed: true, value: spec.presence ? false : undefined };
  const value = row[spec.field];
  if (spec.presence) return { present: true, malformed: false, value: isSetValue(value) };
  return { present: value !== undefined, malformed: false, value };
}

/** A row was read (or found absent): remember what each of its switches says. */
function applyRow(key: string, rowPresent: boolean, raw: unknown, now: number): boolean {
  let changed = false;
  for (const spec of SAFETY_SWITCHES) {
    if (spec.key !== key) continue;
    const next = interpret(spec, rowPresent, raw);
    const before = held.get(spec.id);
    const valueChanged = !before || !sameValue(before.value, next.value) || before.present !== next.present;
    if (valueChanged) {
      changed = true;
      // The lines the old readers wrote: a gate turning on, or changing after
      // it was first read. A first read of "off" says nothing.
      if (spec.reader === 'memory' && spec.field === 'enabled' && (before || next.value === true)) {
        log.warn(`safety switch ${spec.key} is now ${next.value === true ? 'ON' : 'off'}`);
      }
    }
    held.set(spec.id, { ...next, readAt: now, origin: 'read' });
  }
  return changed;
}

function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
      if (typeof timer.unref === 'function') timer.unref();
    }),
  ]).finally(() => clearTimeout(timer));
}

function heldOn(): string[] {
  return SAFETY_SWITCHES.filter((s) => s.field === 'enabled' && held.get(s.id)?.value === true).map((s) => s.key);
}

function noteUnreadable(err: unknown, what: string, now: number): void {
  const first = unreadableSince === null;
  if (first) unreadableSince = now;
  // One line when the rows stop being readable, then at most one every
  // SAFETY_SWITCH_UNREADABLE_LOG_MS (the refresh runs every few seconds).
  if (first || now - unreadableLoggedAt >= SAFETY_SWITCH_UNREADABLE_LOG_MS) {
    unreadableLoggedAt = now;
    const on = heldOn();
    log.warn(
      { err },
      `could not read ${what}` +
        (first ? '' : ` (unreadable for ${Math.round((now - (unreadableSince ?? now)) / 60_000)} min)`) +
        `; every switch keeps the last value read` +
        (on.length ? ` (ON: ${on.join(', ')})` : ' (none is on)'),
    );
  }
}

function noteReadable(now: number): void {
  lastSuccessAt = now;
  if (unreadableSince !== null) {
    log.warn(
      `safety switches can be read again after ${Math.round((now - unreadableSince) / 1000)} s` +
        ` (ON: ${heldOn().join(', ') || 'none'})`,
    );
    unreadableSince = null;
    unreadableLoggedAt = 0;
  }
}

/** One bounded read of every tracked row. True when it was read. Never throws. */
async function readAll(timeoutMs: number): Promise<boolean> {
  const now = () => Date.now();
  if (mode !== 'production') {
    // Unit tests: per key, through the query the suites already mock, and
    // only the rows answered from memory (what the old readers read). One
    // row failing does not hold the others.
    const results = await Promise.all(MEMORY_KEYS.map((key) => readThroughKey(key, timeoutMs, true)));
    const failed = results.find((r) => !r.ok);
    if (failed) noteUnreadable(failed.err, 'one or more safety switches', now());
    else noteReadable(now());
    return !failed;
  }
  try {
    const rows = await withTimeout(loader(TRACKED_KEYS), timeoutMs, 'safety switch read');
    const at = now();
    let changed = false;
    for (const key of TRACKED_KEYS) changed = applyRow(key, rows.has(key), rows.get(key), at) || changed;
    noteReadable(at);
    schedulePersist(changed);
    return true;
  } catch (err) {
    noteUnreadable(err, 'the safety switches (system_config)', now());
    return false;
  }
}

/**
 * Unit tests only: the row, through the query the suite mocks. Suites mock
 * either the db barrel (db/index.js) or db/config.queries, which the barrel
 * re-exports; a barrel mock that does not define the query throws when it is
 * asked for it, and the query module is used then. The query is CALLED
 * synchronously, as the readers this replaces called it, so a suite that
 * counts reads sees this one where it expects it.
 */
function unitTestRow(key: string): Promise<{ config_value: unknown } | null> {
  let read = configQueries.getSystemConfigByKey;
  try {
    const viaBarrel = dbBarrel.getSystemConfigByKey;
    if (typeof viaBarrel === 'function') read = viaBarrel;
  } catch {
    // a barrel mock without the query
  }
  return new Promise((resolve) => resolve(read(key)));
}

/** Unit tests only: read ONE row through getSystemConfigByKey. Never throws. */
async function readThroughKey(
  key: string,
  timeoutMs: number = SAFETY_SWITCH_TIMEOUT_MS,
  quiet = false,
): Promise<{ ok: boolean; err?: unknown }> {
  try {
    const row = await withTimeout(unitTestRow(key), timeoutMs, 'switch read');
    applyRow(key, row !== null && row !== undefined, row?.config_value, Date.now());
    return { ok: true };
  } catch (err) {
    if (!quiet) log.warn({ err }, `could not read ${key}; keeping the last value read`);
    return { ok: false, err };
  }
}

// ---- last known good -------------------------------------------------------

const STATE_FILE_VERSION = 1;

function databaseFingerprint(): string {
  const url = process.env.DATABASE_URL ?? `${process.env.PGHOST ?? ''}/${process.env.PGDATABASE ?? ''}`;
  return createHash('sha256').update(url).digest('hex').slice(0, 16);
}

/** Where last known good is kept; null when it is disabled. */
export function safetySwitchStateFile(): string | null {
  if (stateFileOverride !== undefined) return stateFileOverride;
  if (mode !== 'production') return null;
  const env = process.env.SAFETY_SWITCH_STATE_FILE;
  if (env !== undefined) return env === '' || env === 'off' ? null : env;
  return path.join(os.tmpdir(), 'ai-therapist', `safety-switches-${databaseFingerprint()}.json`);
}

interface StateFile {
  version: number;
  database: string;
  savedAt: string;
  switches: Record<string, { present: boolean; malformed: boolean; value?: unknown; readAt: number }>;
}

/** Read the last-known-good file into the copy, once, for switches this
 *  process has not read. Synchronous: a few hundred bytes, at start. */
function restoreLastKnownGood(): number {
  if (restored) return 0;
  restored = true;
  const file = safetySwitchStateFile();
  if (!file) return 0;
  let parsed: StateFile;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as StateFile;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      log.error({ err }, `could not read the last-known-good safety switches (${file}); starting without them`);
    }
    return 0;
  }
  if (
    !isPlainObject(parsed) ||
    parsed.version !== STATE_FILE_VERSION ||
    parsed.database !== databaseFingerprint() ||
    !isPlainObject(parsed.switches)
  ) {
    log.error(`the last-known-good safety switches (${file}) are for another database or version; ignoring them`);
    return 0;
  }
  let count = 0;
  const now = Date.now();
  for (const spec of SAFETY_SWITCHES) {
    const saved = parsed.switches[spec.id];
    if (!isPlainObject(saved) || typeof saved.readAt !== 'number' || held.has(spec.id)) continue;
    held.set(spec.id, {
      present: saved.present === true,
      malformed: saved.malformed === true,
      value: saved.value,
      // A clock that went backwards must not make a restored value look fresh.
      readAt: Math.min(saved.readAt, now),
      origin: 'restored',
    });
    count += 1;
  }
  if (count > 0) {
    log.warn(
      `restored ${count} safety switches from last known good (saved ${parsed.savedAt}); ON: ${heldOn().join(', ') || 'none'}`,
    );
  }
  return count;
}

async function writeStateFile(file: string): Promise<void> {
  const switches: StateFile['switches'] = {};
  for (const spec of SAFETY_SWITCHES) {
    const h = held.get(spec.id);
    // Only what THIS process read is saved: a restored value is not re-dated.
    if (!h || h.origin !== 'read') continue;
    switches[spec.id] = { present: h.present, malformed: h.malformed, value: h.value, readAt: h.readAt };
  }
  const body: StateFile = {
    version: STATE_FILE_VERSION,
    database: databaseFingerprint(),
    savedAt: new Date().toISOString(),
    switches,
  };
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  // Written beside the file and renamed over it: a reader (the other
  // container of a blue-green pair shares nothing, but a crash mid-write must
  // not leave half a file) sees the old one or the new one.
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify(body), { mode: 0o600 });
  await fs.promises.rename(tmp, file);
}

function schedulePersist(changed: boolean): void {
  const file = safetySwitchStateFile();
  if (!file) return;
  const now = Date.now();
  if (changed) persistDirty = true;
  if (!persistDirty && now - persistedAt < SAFETY_SWITCH_PERSIST_MS) return;
  if (persistInFlight) return;
  persistDirty = false;
  persistedAt = now;
  const flight = writeStateFile(file)
    .catch((err: unknown) => {
      persistDirty = true;
      if (Date.now() - persistFailureLoggedAt >= SAFETY_SWITCH_UNREADABLE_LOG_MS) {
        persistFailureLoggedAt = Date.now();
        log.error(
          { err },
          `could not save the last-known-good safety switches (${file}): a restart during a database outage would start from defaults`,
        );
      }
    })
    .finally(() => {
      if (persistInFlight === flight) persistInFlight = null;
    });
  persistInFlight = flight;
}

// ---- refresh ---------------------------------------------------------------

/**
 * Read every tracked row now and remember it. One read in flight at a time: a
 * second caller gets the same promise, and when `afterChange` is set (the
 * caller has just changed a row) one more read follows the one in flight.
 * Never throws, never rejects. Nothing in front of a safety action awaits
 * this; background code that may wait (a sweep, a boot step) can.
 */
export function refreshSafetySwitches(options: { afterChange?: boolean; timeoutMs?: number } = {}): Promise<boolean> {
  if (mode === 'unit') return Promise.resolve(false);
  if (refreshInFlight) {
    if (options.afterChange) refreshAgain = true;
    return refreshInFlight;
  }
  const flight: Promise<boolean> = (async () => {
    let ok = await readAll(options.timeoutMs ?? SAFETY_SWITCH_TIMEOUT_MS);
    while (refreshAgain) {
      refreshAgain = false;
      ok = await readAll(SAFETY_SWITCH_TIMEOUT_MS);
    }
    return ok;
  })()
    .catch((err: unknown) => {
      // readAll does not throw; this is the last line of defence against an
      // unhandled rejection on a timer.
      log.error({ err }, 'safety switch refresh crashed');
      return false;
    })
    .finally(() => {
      if (refreshInFlight === flight) refreshInFlight = null;
      evaluateAlert();
    });
  refreshInFlight = flight;
  return flight;
}

function startTimer(): void {
  if (refreshTimer) return;
  refreshTimer = setInterval(() => void refreshSafetySwitches(), SAFETY_SWITCH_REFRESH_MS);
  if (typeof refreshTimer.unref === 'function') refreshTimer.unref();
}

/**
 * Start the background refresh without waiting for it: restore last known
 * good, one read now, then one every SAFETY_SWITCH_REFRESH_MS. Idempotent.
 * This is what a process that never ran bootSafetySwitches gets, on the first
 * question it asks (which is answered from memory).
 */
export function startSafetySwitchRefresh(): void {
  if (mode === 'unit' || started) return;
  started = true;
  bootedAt ??= Date.now();
  restoreLastKnownGood();
  startTimer();
  void refreshSafetySwitches();
}

export interface SafetySwitchBoot {
  /** The boot read succeeded. */
  read: boolean;
  /** How many switches were restored from last known good. */
  restored: number;
}

/**
 * The boot step: restore last known good, read every switch once (bounded by
 * SAFETY_SWITCH_BOOT_TIMEOUT_MS), start the background refresh. index.ts
 * awaits it BEFORE the server listens. Never throws: when the read fails the
 * process starts from last known good, or from the declared defaults, and the
 * health strip says which.
 */
export async function bootSafetySwitches(): Promise<SafetySwitchBoot> {
  if (mode === 'unit') return { read: false, restored: 0 };
  const already = started;
  started = true;
  bootedAt ??= Date.now();
  const restoredCount = restoreLastKnownGood();
  const read = await refreshSafetySwitches({ timeoutMs: SAFETY_SWITCH_BOOT_TIMEOUT_MS });
  startTimer();
  if (!read && !already) {
    const never = SAFETY_SWITCHES.filter((s) => !held.has(s.id)).length;
    log.error(
      `SAFETY SWITCHES NOT READ AT START: the database did not answer within ${SAFETY_SWITCH_BOOT_TIMEOUT_MS} ms. ` +
        (restoredCount > 0
          ? `Running on last known good for ${restoredCount} switches (ON: ${heldOn().join(', ') || 'none'})`
          : 'There is no last known good') +
        (never > 0 ? `; ${never} switches have never been read and run on their declared defaults.` : '.'),
    );
  }
  return { read, restored: restoredCount };
}

function ensureStarted(): void {
  if (!started && mode !== 'unit') startSafetySwitchRefresh();
}

// ---- answers ---------------------------------------------------------------

/**
 * The value in force for a switch, with its state. Synchronous: from memory,
 * no database read, never waits, never throws. An id the registry does not
 * know answers `undefined` / unknown.
 */
export function safetySwitch(id: string, now: number = Date.now()): SafetySwitchAnswer {
  ensureStarted();
  const spec = SPEC_BY_ID.get(id);
  const h = spec ? held.get(id) : undefined;
  if (!spec || !h) {
    return {
      value: spec?.seeded,
      state: 'unknown',
      ageMs: null,
      origin: 'default',
      present: false,
      malformed: false,
      overMaxAge: true,
    };
  }
  const ageMs = Math.max(0, now - h.readAt);
  const fresh = h.origin === 'read' && ageMs <= SAFETY_SWITCH_FRESH_MS;
  const overMaxAge = ageMs > spec.maxAgeMs;
  const state: SafetySwitchState = fresh ? 'read' : 'stale';
  // Not "within the maximum age": a refresh that has just failed is already
  // unknown for a switch that opens something.
  if (spec.unknown === 'off_unless_fresh' && !fresh) {
    return {
      value: spec.seeded,
      state,
      ageMs,
      origin: 'default',
      present: h.present,
      malformed: h.malformed,
      overMaxAge,
    };
  }
  return {
    value: h.value,
    state,
    ageMs,
    origin: h.origin === 'read' ? 'read' : 'last_known_good',
    present: h.present,
    malformed: h.malformed,
    overMaxAge,
  };
}

/** Is this `{"enabled": true}` switch on, as it is in force? Only a literal
 *  true is on. Synchronous, from memory. */
export function safetySwitchOn(key: string): boolean {
  return safetySwitch(`${key}.enabled`).value === true;
}

/**
 * The asynchronous form the old per-switch readers exported, kept so their
 * callers do not change. It answers from memory: outside a unit test it never
 * reads the database and never waits, except once in a process that has not
 * started the substrate (not the server: a harness or a script), where the
 * first question waits for the bounded boot read so that it is answered with
 * the value the database holds.
 */
export async function safetySwitchOnAsync(key: string): Promise<boolean> {
  if (mode === 'unit') await readThroughKey(key);
  else if (!started) await bootSafetySwitches();
  return safetySwitchOn(key);
}

/** Has anything been read (or restored) for this switch? */
export function safetySwitchKnown(id: string): boolean {
  ensureStarted();
  return held.has(id);
}

/** Is the substrate running in this process (booted, or started by a first question)? */
export function safetySwitchesStarted(): boolean {
  return started;
}

export interface SwitchInForce {
  /** The value the code acted on at this moment. */
  value: unknown;
  /** read / stale / never_read. */
  state: 'read' | 'stale' | 'never_read';
  /** Seconds since the value was read from the database; null when never. */
  age_s: number | null;
}

/**
 * Every switch answered from memory, as it is in force now, for the
 * per-session version record. Null when the substrate has not been started in
 * this process (a unit test): there is then nothing in force to report.
 */
export function safetySwitchesInForce(now: number = Date.now()): Record<string, SwitchInForce> | null {
  if (!started) return null;
  const out: Record<string, SwitchInForce> = {};
  for (const spec of SAFETY_SWITCHES) {
    if (spec.reader !== 'memory') continue;
    const a = safetySwitch(spec.id, now);
    out[spec.id] = {
      value: a.value === undefined ? null : a.value,
      state: a.state === 'unknown' ? 'never_read' : a.state,
      age_s: a.ageMs === null ? null : Math.round(a.ageMs / 1000),
    };
  }
  return out;
}

/**
 * What the last successful read said about a tracked row's switch, for the
 * version record's `switches` map: 'unknown' when it was never read, 'absent'
 * when the row or field does not exist. State (read or stale) deliberately
 * does not appear here: it must not change config_hash.
 */
export function safetySwitchLastRead(
  id: string,
): { known: false } | { known: true; present: boolean; malformed: boolean; value: unknown } {
  const h = held.get(id);
  if (!h) return { known: false };
  return { known: true, present: h.present, malformed: h.malformed, value: h.value };
}

// ---- health ----------------------------------------------------------------

export interface SafetySwitchHealth {
  status: 'ok' | 'degraded' | 'unknown';
  /** When the current status began (ISO), as far as is known. */
  since: string | null;
  /** A short class and the switches concerned; null when ok. */
  detail: string | null;
  /** The switches that are never read or over their maximum age. */
  problems: Array<{ id: string; state: 'never_read' | 'stale'; since: string | null }>;
}

const MAX_NAMED = 6;
const nameSome = (ids: string[]): string =>
  ids.length <= MAX_NAMED ? ids.join(', ') : `${ids.slice(0, MAX_NAMED).join(', ')} and ${ids.length - MAX_NAMED} more`;

/**
 * The health-strip reading:
 *   ok        every switch was read within its maximum age
 *   degraded  one or more switches were never read or are older than their
 *             maximum age: named, with since when. Their values are still in
 *             force (last known good, or the declared default).
 *   unknown   the substrate has not been started in this process.
 */
function problemsAt(now: number): SafetySwitchHealth['problems'] {
  const problems: SafetySwitchHealth['problems'] = [];
  for (const spec of SAFETY_SWITCHES) {
    const h = held.get(spec.id);
    if (!h) {
      problems.push({ id: spec.id, state: 'never_read', since: bootedAt ? new Date(bootedAt).toISOString() : null });
    } else if (now - h.readAt > spec.maxAgeMs) {
      problems.push({ id: spec.id, state: 'stale', since: new Date(h.readAt).toISOString() });
    }
  }
  return problems;
}

export function safetySwitchHealth(now: number = Date.now()): SafetySwitchHealth {
  if (!started) return { status: 'unknown', since: null, detail: 'not_started', problems: [] };
  const problems = problemsAt(now);
  if (problems.length === 0) {
    okSince ??= lastSuccessAt ?? now;
    return { status: 'ok', since: new Date(okSince).toISOString(), detail: null, problems };
  }
  okSince = null;
  // The switches that are ON come first and say so: those are the ones
  // running a safety behaviour on a value nobody can currently confirm.
  const isOn = (id: string): boolean => held.get(id)?.value === true;
  const label = (list: SafetySwitchHealth['problems']): string[] =>
    [...list.filter((p) => isOn(p.id)), ...list.filter((p) => !isOn(p.id))].map((p) =>
      isOn(p.id) ? `${p.id} (on)` : p.id,
    );
  const never = label(problems.filter((p) => p.state === 'never_read'));
  const stale = label(problems.filter((p) => p.state === 'stale'));
  const parts: string[] = [];
  if (never.length) parts.push(`never_read: ${nameSome(never)}`);
  if (stale.length) parts.push(`stale: ${nameSome(stale)}`);
  const since = problems
    .map((p) => p.since)
    .filter((s): s is string => s !== null)
    .sort()[0];
  return { status: 'degraded', since: since ?? null, detail: parts.join('; '), problems };
}

/** Raise or clear the staff alert when the reading changes. The existing
 *  sustained-outage path (healthAlert.service): an error log line and one
 *  admin event per incident. It never pages. */
function evaluateAlert(): void {
  if (mode !== 'production' || !started) return;
  let health: SafetySwitchHealth;
  try {
    health = safetySwitchHealth();
  } catch {
    return;
  }
  if (health.status === 'degraded' && !alertOpen) {
    alertOpen = true;
    void import('../services/healthAlert.service.js')
      .then((m) =>
        m.raiseComponentDegraded('safety_switches', {
          since: health.since ?? new Date().toISOString(),
          detail: health.detail,
          message:
            'safety switches cannot be read from the database; each keeps its last known value ' +
            `(${health.detail ?? 'unreadable'})`,
        }),
      )
      .catch((err: unknown) => log.error({ err }, 'could not raise the safety switch alert'));
  } else if (health.status === 'ok' && alertOpen) {
    alertOpen = false;
    void import('../services/healthAlert.service.js')
      .then((m) => m.clearComponentDegraded('safety_switches'))
      .catch((err: unknown) => log.error({ err }, 'could not clear the safety switch alert'));
  }
}

// ---- test hooks ------------------------------------------------------------

function forgetEverything(): void {
  held.clear();
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = null;
  refreshInFlight = null;
  refreshAgain = false;
  started = false;
  restored = false;
  bootedAt = null;
  lastSuccessAt = null;
  okSince = null;
  unreadableSince = null;
  unreadableLoggedAt = 0;
  persistedAt = 0;
  persistDirty = false;
  persistInFlight = null;
  persistFailureLoggedAt = 0;
  alertOpen = false;
}

/** Test hook: forget every value and stop the refresh (a new process). The
 *  mode, the loader and the state file stay as configured. */
export function _restartSafetySwitchesForTests(): void {
  forgetEverything();
}

/** Test hook: back to what a Vitest run starts with. */
export function _resetSafetySwitchesForTests(): void {
  forgetEverything();
  mode = IN_VITEST ? 'unit' : 'production';
  loader = databaseLoader;
  stateFileOverride = undefined;
}

/**
 * Test hook: run the substrate as the server does (timers, one batch read,
 * the last-known-good file), with the given loader and state file. Forgets
 * every value first.
 */
export function _configureSafetySwitchesForTests(options: {
  loader?: SafetySwitchLoader;
  /** null disables last known good. */
  stateFile?: string | null;
}): void {
  forgetEverything();
  mode = 'production';
  loader = options.loader ?? databaseLoader;
  stateFileOverride = options.stateFile === undefined ? null : options.stateFile;
}

/** Test hook (the one the old reader had): let refreshSafetySwitches read,
 *  per key, through the mocked getSystemConfigByKey. Turning it on or off
 *  forgets every value and stops the refresh. */
export function _readSafetySwitchesInTests(on: boolean): void {
  forgetEverything();
  mode = on ? 'unit_refresh' : IN_VITEST ? 'unit' : 'production';
}

/** Test hook: keep the values read so far and read nothing more on its own
 *  (no timer, no first read when a question is asked). A test that then finds
 *  a configuration read knows the code under test made it. */
export function _holdSafetySwitchesForTests(): void {
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = null;
  started = true;
  restored = true;
  bootedAt ??= Date.now();
}

/** Test hook: put a row into the copy as if it had just been read. */
export function _setSafetySwitchRowForTests(key: string, value: unknown, now: number = Date.now()): void {
  applyRow(key, value !== undefined, value, now);
}

/** Test hook: resolves when a last-known-good write in flight has finished. */
export async function _settleSafetySwitchPersistForTests(): Promise<void> {
  while (persistInFlight) await persistInFlight;
}

// Unit tests only: every test starts as a new process would, with nothing
// read (src/server/testing/freshSafetySwitches.ts calls this before each
// test). Without it a switch one test read as on would be the last known good
// of the next test in the file. Registered on globalThis so the setup file
// does not have to import this module (and the database pool behind it) into
// every suite.
if (IN_VITEST) {
  (globalThis as { __safetySwitchesNewTest?: () => void }).__safetySwitchesNewTest = _restartSafetySwitchesForTests;
}

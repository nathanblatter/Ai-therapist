// The safety switch substrate (harness PRD wave 3): the registry, the state
// machine (boot, refresh, last known good, maximum age, recovery), each
// switch's declared failure direction, and the proof that no wrapper reads the
// database in front of its caller.
//
// Run in production mode (_configureSafetySwitchesForTests): one batch loader,
// real timers faked by Vitest, and a real last-known-good file in a temporary
// directory. "A restart" is _restartSafetySwitchesForTests: every value and
// timer forgotten, the file left where it is.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const logged = vi.hoisted(() => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }));
const db = vi.hoisted(() => ({ getSystemConfigByKey: vi.fn(), getSystemConfigValues: vi.fn() }));
vi.mock('./logger.js', () => ({ createLogger: () => logged }));
vi.mock('../db/config.queries.js', () => db);
vi.mock('../db/index.js', () => ({ getSystemConfigByKey: db.getSystemConfigByKey }));
vi.mock('../services/healthAlert.service.js', () => ({
  raiseComponentDegraded: vi.fn(() => true),
  clearComponentDegraded: vi.fn(() => true),
}));

import {
  CONFIG_CACHE_MAX_AGE_MS,
  SAFETY_SWITCHES,
  SAFETY_SWITCH_BOOT_TIMEOUT_MS,
  SAFETY_SWITCH_FRESH_MS,
  SAFETY_SWITCH_MAX_AGE_MS,
  SAFETY_SWITCH_REFRESH_MS,
  SAFETY_SWITCH_RESTORE_MAX_AGE_MS,
  SAFETY_SWITCH_TIMEOUT_MS,
  TOOL_KILL_LIST_MAX_AGE_MS,
  safetySwitchReadiness,
  toolKillListExpired,
  SAFETY_SWITCH_UNREADABLE_LOG_MS,
  SWITCH_DECLARATIONS,
  UNTRACKED_CONFIG_KEYS,
  bootSafetySwitches,
  refreshSafetySwitches,
  safetySwitch,
  safetySwitchHealth,
  safetySwitchKnown,
  safetySwitchLastRead,
  safetySwitchOn,
  safetySwitchOnAsync,
  safetySwitchStateFile,
  safetySwitchesInForce,
  safetySwitchesStarted,
  startSafetySwitchRefresh,
  undeclaredSwitches,
  unusedSwitchDeclarations,
  _configureSafetySwitchesForTests,
  _resetSafetySwitchesForTests,
  _restartSafetySwitchesForTests,
  _settleSafetySwitchPersistForTests,
  type SafetySwitchLoader,
} from './safetySwitches.js';
import { CONFIG_SWITCHES, NOT_SAFETY_SWITCHES, configSwitchId } from './sessionConfigRecord.js';
import { clearComponentDegraded, raiseComponentDegraded } from '../services/healthAlert.service.js';

/** The `{"enabled": ...}` switches answered from memory, by config key. */
const GATES = SAFETY_SWITCHES.filter((s) => s.reader === 'memory' && s.field === 'enabled');
const GATE_KEYS = GATES.map((s) => s.key);
/** The gates whose direction is "last known good" (all but the camera prototype). */
const LKG_GATE_KEYS = GATES.filter((s) => s.unknown === 'last_known_good').map((s) => s.key);

let dir: string;
let file: string;

/** A database the test controls: `rows` is what a read returns, `fail` makes it reject, `hang` never answers. */
function database(initial: Record<string, unknown> = {}) {
  const state = { rows: { ...initial } as Record<string, unknown>, fail: false, hang: false };
  const loader = vi.fn<SafetySwitchLoader>(async (keys) => {
    if (state.hang) return new Promise(() => undefined);
    if (state.fail) throw new Error('db down');
    return new Map(keys.filter((k) => k in state.rows).map((k) => [k, state.rows[k]]));
  });
  return { state, loader };
}

const allOn = (): Record<string, unknown> => Object.fromEntries(GATE_KEYS.map((k) => [k, { enabled: true }]));

/** Wait for a last-known-good write (real file I/O; the clock stays faked). */
const persisted = (): Promise<void> => _settleSafetySwitchPersistForTests();

/** Boot the configured substrate. A read that answers or fails resolves on
 *  its own; one that never answers runs out the boot bound. */
async function boot() {
  const pending = bootSafetySwitches();
  let done = false;
  void pending.then(() => (done = true));
  await vi.advanceTimersByTimeAsync(0);
  if (!done) await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_BOOT_TIMEOUT_MS + 1);
  const result = await pending;
  await persisted();
  return result;
}

beforeEach(() => {
  vi.clearAllMocks();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'safety-switches-test-'));
  file = path.join(dir, 'lkg.json');
  vi.useFakeTimers({ now: new Date('2026-12-22T10:00:00.000Z') });
});
afterEach(async () => {
  vi.useRealTimers();
  // A last-known-good write in flight would land in the directory while it
  // is being removed.
  await _settleSafetySwitchPersistForTests();
  _resetSafetySwitchesForTests();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

// ---- registry ---------------------------------------------------------------

describe('the registry', () => {
  it('every switch in CONFIG_SWITCHES has a declared failure direction, or a stated reason for not being tracked', () => {
    expect(undeclaredSwitches()).toEqual([]);
    expect(unusedSwitchDeclarations()).toEqual([]);
    for (const s of CONFIG_SWITCHES) {
      const tracked = SAFETY_SWITCHES.some((x) => x.id === configSwitchId(s));
      expect(tracked || Object.hasOwn(UNTRACKED_CONFIG_KEYS, s.key), configSwitchId(s)).toBe(true);
    }
    for (const reason of Object.values(UNTRACKED_CONFIG_KEYS)) expect(reason.length).toBeGreaterThan(20);
    for (const d of Object.values(SWITCH_DECLARATIONS)) expect(d.why.length).toBeGreaterThan(10);
  });

  it('the gates the harness PRD added are all answered from memory, seeded off', () => {
    expect([...GATE_KEYS].sort()).toEqual(
      [
        'checkin_block_framing',
        'checkin_prompt_screen',
        'crisis_card_redelivery',
        'end_session_crisis_guard_strict',
        'honest_endings',
        'ladder_completion_enforced',
        'opening_contract',
        'output_content_guard',
        'output_content_guard_shadow',
        'perception_indicator',
        'researcher_redaction_gate',
        'sideband_gap_enforcement',
        'unknown_turn_floor',
        'vendor_cut_screening_floor',
        'video_input_prototype',
        'voice_medium_crisis_card',
      ].sort(),
    );
    for (const s of GATES) {
      expect(s.seeded, s.id).toBe(false);
      expect(s.maxAgeMs, s.id).toBe(SAFETY_SWITCH_MAX_AGE_MS);
    }
    // The redaction gate is outside the version record's hash and inside this registry.
    expect(Object.hasOwn(NOT_SAFETY_SWITCHES, 'researcher_redaction_gate')).toBe(true);
  });

  it('declared directions: last known good everywhere, except the camera prototype (off unless fresh) and the tool kill switch (killed until read)', () => {
    const direction = Object.fromEntries(SAFETY_SWITCHES.map((s) => [s.id, s.unknown]));
    expect(direction['video_input_prototype.enabled']).toBe('off_unless_fresh');
    expect(direction['features.disabled_tools']).toBe('killed_until_read');
    for (const [id, d] of Object.entries(direction)) {
      if (id === 'video_input_prototype.enabled' || id === 'features.disabled_tools') continue;
      expect(d, id).toBe('last_known_good');
    }
  });

  it('a change reaches each instance within the refresh interval, which is 15 s or less', () => {
    expect(SAFETY_SWITCH_REFRESH_MS).toBeLessThanOrEqual(15_000);
    expect(SAFETY_SWITCH_TIMEOUT_MS).toBeLessThan(SAFETY_SWITCH_REFRESH_MS);
    expect(SAFETY_SWITCH_FRESH_MS).toBeLessThan(SAFETY_SWITCH_MAX_AGE_MS);
  });
});

// ---- the state machine -------------------------------------------------------

describe('boot', () => {
  it('ok: one read, before anything is asked; every switch is "read" and answered from memory', async () => {
    const { loader } = database({
      unknown_turn_floor: { enabled: true },
      features: { disabled_tools: ['show_resource_card'] },
    });
    _configureSafetySwitchesForTests({ loader, stateFile: file });
    expect(safetySwitchesStarted()).toBe(false);
    expect(await boot()).toEqual({ read: true, restored: 0 });
    expect(loader).toHaveBeenCalledTimes(1);
    // One query names every tracked row.
    expect(loader.mock.calls[0][0]).toEqual(expect.arrayContaining(['unknown_turn_floor', 'features', 'crisis_alert']));
    expect(loader.mock.calls[0][0]).not.toContain('system_prompts');

    expect(safetySwitch('unknown_turn_floor.enabled')).toMatchObject({ value: true, state: 'read', origin: 'read' });
    expect(safetySwitchOn('unknown_turn_floor')).toBe(true);
    // A row that is not there is a successful read of "absent": off, and known.
    expect(safetySwitch('voice_medium_crisis_card.enabled')).toMatchObject({
      value: undefined,
      state: 'read',
      present: false,
    });
    expect(safetySwitchOn('voice_medium_crisis_card')).toBe(false);
    expect(safetySwitch('features.disabled_tools').value).toEqual(['show_resource_card']);
    for (let i = 0; i < 1000; i++) safetySwitchOn('unknown_turn_floor');
    expect(loader).toHaveBeenCalledTimes(1);
    expect(safetySwitchHealth()).toMatchObject({ status: 'ok', detail: null, problems: [] });
  });

  it('failed, with no last known good: the process still starts, within the bound; every switch is unknown and on its declared default; health says never read', async () => {
    const { loader, state } = database(allOn());
    state.hang = true;
    _configureSafetySwitchesForTests({ loader, stateFile: file });
    const started = Date.now();
    expect(await boot()).toEqual({ read: false, restored: 0 });
    expect(Date.now() - started).toBeLessThanOrEqual(SAFETY_SWITCH_BOOT_TIMEOUT_MS + 50);
    expect(safetySwitchesStarted()).toBe(true);
    for (const key of GATE_KEYS) {
      expect(safetySwitch(`${key}.enabled`), key).toMatchObject({ value: false, state: 'unknown', origin: 'default' });
      expect(safetySwitchOn(key), key).toBe(false);
    }
    // The tool kill switch: nothing known, so its caller refuses non-safety tools.
    expect(safetySwitchKnown('features.disabled_tools')).toBe(false);
    const health = safetySwitchHealth();
    expect(health.status).toBe('degraded');
    expect(health.detail).toMatch(/^never_read: /);
    expect(health.problems.every((p) => p.state === 'never_read' && p.since !== null)).toBe(true);
    expect(logged.error.mock.calls.some((c) => /SAFETY SWITCHES NOT READ AT START/.test(String(c[0])))).toBe(true);
  });

  it('failed, with a last known good: starts from the values that were actually read, marked stale', async () => {
    const first = database({ ...allOn(), features: { disabled_tools: ['a_tool'] } });
    _configureSafetySwitchesForTests({ loader: first.loader, stateFile: file });
    await boot();
    expect(fs.existsSync(file)).toBe(true);

    // The process dies; the database is down when it comes back.
    _restartSafetySwitchesForTests();
    first.state.fail = true;
    await vi.advanceTimersByTimeAsync(20_000);
    const result = await boot();
    expect(result.read).toBe(false);
    expect(result.restored).toBe(SAFETY_SWITCHES.length);
    for (const key of LKG_GATE_KEYS) {
      expect(safetySwitch(`${key}.enabled`), key).toMatchObject({
        value: true,
        state: 'stale',
        origin: 'last_known_good',
      });
      expect(safetySwitchOn(key), key).toBe(true);
    }
    expect(safetySwitchKnown('features.disabled_tools')).toBe(true);
    expect(safetySwitch('features.disabled_tools').value).toEqual(['a_tool']);
    // Its age is counted from when the database last said so, not from the restart.
    expect(safetySwitch('unknown_turn_floor.enabled').ageMs).toBeGreaterThanOrEqual(20_000);
  });
});

describe('THE RULE: a switch read as ON never silently becomes OFF because a read failed', () => {
  it.each(LKG_GATE_KEYS)('%s: on, then the database goes down, then a restart, then another: still on', async (key) => {
    const { loader, state } = database({ [key]: { enabled: true } });
    _configureSafetySwitchesForTests({ loader, stateFile: file });
    await boot();
    expect(safetySwitchOn(key)).toBe(true);

    state.fail = true;
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(safetySwitchOn(key)).toBe(true);
    expect(safetySwitch(`${key}.enabled`).state).toBe('stale');

    for (let restart = 0; restart < 2; restart++) {
      _restartSafetySwitchesForTests();
      await boot();
      expect(safetySwitchOn(key)).toBe(true);
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(safetySwitchOn(key)).toBe(true);
    }
    // And it follows the database again the moment it answers.
    state.fail = false;
    state.rows[key] = { enabled: false };
    await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_REFRESH_MS + 1);
    expect(safetySwitchOn(key)).toBe(false);
    expect(safetySwitch(`${key}.enabled`).state).toBe('read');
  });

  it.each(LKG_GATE_KEYS)(
    '%s: read as OFF stays off through the same outage and restart (nothing is invented)',
    async (key) => {
      const { loader, state } = database({ [key]: { enabled: false } });
      _configureSafetySwitchesForTests({ loader, stateFile: file });
      await boot();
      state.fail = true;
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(safetySwitchOn(key)).toBe(false);
      _restartSafetySwitchesForTests();
      await boot();
      expect(safetySwitchOn(key)).toBe(false);
      expect(safetySwitch(`${key}.enabled`)).toMatchObject({ value: false, origin: 'last_known_good' });
    },
  );

  it('a malformed value is a successful read of "not on", not a failed read that keeps an old on', async () => {
    const { loader, state } = database({ unknown_turn_floor: { enabled: true } });
    _configureSafetySwitchesForTests({ loader, stateFile: file });
    await boot();
    for (const bad of ['not json', [true], 7, { enabled: 'true' }, { enabled: 1 }]) {
      state.rows.unknown_turn_floor = { enabled: true };
      await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_REFRESH_MS);
      expect(safetySwitchOn('unknown_turn_floor')).toBe(true);
      state.rows.unknown_turn_floor = bad;
      await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_REFRESH_MS);
      expect(safetySwitchOn('unknown_turn_floor'), JSON.stringify(bad)).toBe(false);
    }
    // A row deleted is a read of absent: off.
    state.rows.unknown_turn_floor = { enabled: true };
    await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_REFRESH_MS);
    delete state.rows.unknown_turn_floor;
    await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_REFRESH_MS);
    expect(safetySwitchOn('unknown_turn_floor')).toBe(false);
  });
});

describe('declared direction of the two switches that are not "last known good"', () => {
  it('video_input_prototype: on only while this process has read it as on within the last two refreshes; never from last known good', async () => {
    const { loader, state } = database({ video_input_prototype: { enabled: true } });
    _configureSafetySwitchesForTests({ loader, stateFile: file });
    await boot();
    expect(safetySwitchOn('video_input_prototype')).toBe(true);
    state.fail = true;
    // One missed refresh is tolerated; no longer than SAFETY_SWITCH_FRESH_MS.
    await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_REFRESH_MS + 1);
    expect(safetySwitchOn('video_input_prototype')).toBe(true);
    await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_FRESH_MS - SAFETY_SWITCH_REFRESH_MS);
    expect(safetySwitch('video_input_prototype.enabled')).toMatchObject({
      value: false,
      state: 'stale',
      origin: 'default',
    });
    // Recovery: on again.
    state.fail = false;
    await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_REFRESH_MS);
    expect(safetySwitchOn('video_input_prototype')).toBe(true);
    // A restart with the database down: off, whatever the file says.
    state.fail = true;
    _restartSafetySwitchesForTests();
    await boot();
    expect(safetySwitchKnown('video_input_prototype.enabled')).toBe(true);
    expect(safetySwitchOn('video_input_prototype')).toBe(false);
  });

  it('the tool kill switch: a tool read as disabled stays disabled through an outage and a restart; never read anywhere = not known', async () => {
    const { loader, state } = database({ features: { disabled_tools: ['guided_breathing'], voice_enabled: true } });
    _configureSafetySwitchesForTests({ loader, stateFile: file });
    await boot();
    state.fail = true;
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(safetySwitch('features.disabled_tools')).toMatchObject({ value: ['guided_breathing'], state: 'stale' });
    _restartSafetySwitchesForTests();
    await boot();
    expect(safetySwitch('features.disabled_tools')).toMatchObject({
      value: ['guided_breathing'],
      origin: 'last_known_good',
    });
    // A features row with no disabled_tools is a known "nothing disabled".
    state.fail = false;
    state.rows.features = { voice_enabled: true };
    await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_REFRESH_MS + 1);
    expect(safetySwitchKnown('features.disabled_tools')).toBe(true);
    expect(safetySwitch('features.disabled_tools')).toMatchObject({ value: undefined, present: false, state: 'read' });
  });
});

describe('maximum age and health', () => {
  it('stale is still used; past the declared maximum age the component is degraded, names the switch and since when, and alerts once; recovery clears it', async () => {
    const { loader, state } = database({ end_session_crisis_guard_strict: { enabled: true } });
    _configureSafetySwitchesForTests({ loader, stateFile: file });
    await boot();
    const readAt = new Date().toISOString();
    expect(safetySwitchHealth().status).toBe('ok');

    state.fail = true;
    // One missed refresh is not stale.
    await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_REFRESH_MS + 1);
    expect(safetySwitch('end_session_crisis_guard_strict.enabled').state).toBe('read');
    await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_FRESH_MS);
    expect(safetySwitch('end_session_crisis_guard_strict.enabled')).toMatchObject({
      value: true,
      state: 'stale',
      overMaxAge: false,
    });
    expect(safetySwitchHealth().status).toBe('ok');
    expect(raiseComponentDegraded).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_MAX_AGE_MS);
    const health = safetySwitchHealth();
    expect(health.status).toBe('degraded');
    expect(health.since).toBe(readAt);
    expect(health.detail).toMatch(/^stale: end_session_crisis_guard_strict\.enabled \(on\)/);
    // Still in force.
    expect(safetySwitch('end_session_crisis_guard_strict.enabled')).toMatchObject({ value: true, overMaxAge: true });
    // The values behind the 10-minute config cache get 10 minutes.
    expect(health.problems.map((p) => p.id)).not.toContain('crisis.risk_model');
    await vi.advanceTimersByTimeAsync(CONFIG_CACHE_MAX_AGE_MS);
    expect(safetySwitchHealth().problems.map((p) => p.id)).toContain('crisis.risk_model');
    await vi.advanceTimersByTimeAsync(0);
    expect(raiseComponentDegraded).toHaveBeenCalledTimes(1);
    expect(vi.mocked(raiseComponentDegraded).mock.calls[0][0]).toBe('safety_switches');

    state.fail = false;
    await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_REFRESH_MS + 1);
    expect(safetySwitchHealth()).toMatchObject({ status: 'ok', detail: null });
    expect(safetySwitch('end_session_crisis_guard_strict.enabled').state).toBe('read');
    await vi.advanceTimersByTimeAsync(0);
    expect(clearComponentDegraded).toHaveBeenCalledTimes(1);
  });

  it('a process that has not started the substrate reads unknown, never ok', () => {
    _configureSafetySwitchesForTests({ loader: database().loader, stateFile: file });
    expect(safetySwitchHealth()).toMatchObject({ status: 'unknown', detail: 'not_started' });
  });
});

describe('the background refresh', () => {
  it('a change in the database is in force within one refresh interval, with no question asked in between', async () => {
    const { loader, state } = database({ vendor_cut_screening_floor: { enabled: false } });
    _configureSafetySwitchesForTests({ loader, stateFile: file });
    await boot();
    state.rows.vendor_cut_screening_floor = { enabled: true };
    await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_REFRESH_MS);
    expect(safetySwitchOn('vendor_cut_screening_floor')).toBe(true);
    expect(logged.warn.mock.calls.some((c) => /vendor_cut_screening_floor is now ON/.test(String(c[0])))).toBe(true);
  });

  it('single flight, bounded: a read that never answers is abandoned at the bound, and the next one is not stacked on it', async () => {
    const { loader, state } = database({ unknown_turn_floor: { enabled: true } });
    _configureSafetySwitchesForTests({ loader, stateFile: file });
    await boot();
    loader.mockClear();
    state.hang = true;
    const a = refreshSafetySwitches();
    const b = refreshSafetySwitches();
    expect(b).toBe(a);
    expect(loader).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_TIMEOUT_MS + 1);
    expect(await a).toBe(false);
    // A minute of a database that never answers: one read per interval, never more than one in flight.
    loader.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(loader.mock.calls.length).toBeLessThanOrEqual(60_000 / SAFETY_SWITCH_REFRESH_MS);
    expect(safetySwitchOn('unknown_turn_floor')).toBe(true);
  });

  // A database that steadily takes `ms` to answer; says how many reads ran at once.
  const slowDatabase = (ms: number) => {
    const seen = { ms, running: 0, most: 0 };
    const loader = vi.fn<SafetySwitchLoader>(async () => {
      seen.most = Math.max(seen.most, ++seen.running);
      await new Promise((r) => setTimeout(r, seen.ms));
      seen.running -= 1;
      return new Map<string, unknown>([['unknown_turn_floor', { enabled: true }]]);
    });
    return { seen, loader };
  };

  it('until the first good read a refresh gets the boot limit, one read at a time; after it, the short one', async () => {
    const { seen, loader } = slowDatabase(SAFETY_SWITCH_BOOT_TIMEOUT_MS + 1_000);
    _configureSafetySwitchesForTests({ loader, stateFile: null });
    expect((await boot()).read).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000); // the abandoned boot query ends
    expect(safetySwitchReadiness().ready).toBe(false);

    // Steadily slower than the short limit, faster than the boot limit.
    seen.ms = 3_000;
    seen.most = 0;
    await vi.advanceTimersByTimeAsync(2 * SAFETY_SWITCH_REFRESH_MS);
    expect(safetySwitchReadiness()).toMatchObject({ ready: true, basis: 'read' });
    expect(safetySwitchOn('unknown_turn_floor')).toBe(true);
    expect(seen.most).toBe(1);

    // From here the limit is the short one again: a 3 s read is a failed one.
    await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_REFRESH_MS);
    const pending = refreshSafetySwitches();
    await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_TIMEOUT_MS + 1);
    expect(await pending).toBe(false);
    expect(safetySwitchReadiness().ready).toBe(true);
  });

  it('before the first good read nobody who asks waits longer than before: the read goes on without them', async () => {
    const { loader } = slowDatabase(3_000);
    _configureSafetySwitchesForTests({ loader, stateFile: null });
    const answered: string[] = [];
    const note = (name: string, p: Promise<unknown>) => void p.then((v) => answered.push(`${name}:${String(v)}`));
    note('first', refreshSafetySwitches());
    note('joined', refreshSafetySwitches());
    note('afterChange', refreshSafetySwitches({ afterChange: true }));
    expect(loader).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_TIMEOUT_MS + 1);
    expect(answered).toEqual(['first:false', 'joined:false']);
    await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_TIMEOUT_MS);
    expect(answered).toContain('afterChange:false');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(safetySwitchOn('unknown_turn_floor')).toBe(true);
  });

  it('a switch question asked while the first read is slow is answered at once once the reader has started', async () => {
    const { loader } = slowDatabase(3_000);
    _configureSafetySwitchesForTests({ loader, stateFile: null });
    startSafetySwitchRefresh();
    let answer: boolean | undefined;
    void safetySwitchOnAsync('unknown_turn_floor').then((v) => (answer = v));
    await vi.advanceTimersByTimeAsync(0);
    expect(answer).toBe(false);
  });

  it('never rejects, whatever the loader does', async () => {
    const loader = vi.fn<SafetySwitchLoader>(() => {
      throw new Error('synchronous throw');
    });
    _configureSafetySwitchesForTests({ loader, stateFile: file });
    await expect(boot()).resolves.toMatchObject({ read: false });
    await expect(refreshSafetySwitches()).resolves.toBe(false);
  });

  it('a refresh asked for after a change runs once more behind a read already in flight', async () => {
    const { loader, state } = database({ honest_endings: { enabled: false } });
    _configureSafetySwitchesForTests({ loader, stateFile: file });
    await boot();
    loader.mockClear();
    let release: () => void = () => undefined;
    loader.mockImplementationOnce(
      () => new Promise((resolve) => (release = () => resolve(new Map([['honest_endings', { enabled: false }]])))),
    );
    const inFlight = refreshSafetySwitches();
    // The row changes while that read is in flight; the admin save asks for a refresh.
    state.rows.honest_endings = { enabled: true };
    const afterChange = refreshSafetySwitches({ afterChange: true });
    release();
    await Promise.all([inFlight, afterChange]);
    expect(loader).toHaveBeenCalledTimes(2);
    expect(safetySwitchOn('honest_endings')).toBe(true);
  });

  it('an unreadable database is logged once, then at most once per 10 minutes, and once when it answers again', async () => {
    const { loader, state } = database({ unknown_turn_floor: { enabled: true } });
    _configureSafetySwitchesForTests({ loader, stateFile: file });
    await boot();
    logged.warn.mockClear();
    state.fail = true;
    const unreadable = () => logged.warn.mock.calls.filter((c) => /could not read/.test(String(c[1])));
    await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_UNREADABLE_LOG_MS - SAFETY_SWITCH_REFRESH_MS);
    expect(unreadable()).toHaveLength(1);
    expect(String(unreadable()[0][1])).toMatch(/keeps the last value read \(ON: unknown_turn_floor\)/);
    await vi.advanceTimersByTimeAsync(2 * SAFETY_SWITCH_REFRESH_MS);
    expect(unreadable()).toHaveLength(2);
    expect(String(unreadable()[1][1])).toMatch(/unreadable for 10 min/);
    state.fail = false;
    await vi.advanceTimersByTimeAsync(3 * SAFETY_SWITCH_REFRESH_MS);
    expect(logged.warn.mock.calls.filter((c) => /can be read again/.test(String(c[0])))).toHaveLength(1);
  });

  it('a process that never ran the boot step starts the refresh at its first question, which is answered from memory', async () => {
    const { loader } = database({ unknown_turn_floor: { enabled: true } });
    _configureSafetySwitchesForTests({ loader, stateFile: file });
    expect(safetySwitchOn('unknown_turn_floor')).toBe(false);
    expect(safetySwitchesStarted()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(safetySwitchOn('unknown_turn_floor')).toBe(true);
    startSafetySwitchRefresh();
    startSafetySwitchRefresh();
    loader.mockClear();
    await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_REFRESH_MS);
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it('the asynchronous form waits for the boot read once in a process that never booted, and never again', async () => {
    const { loader } = database({ checkin_prompt_screen: { enabled: true } });
    _configureSafetySwitchesForTests({ loader, stateFile: file });
    expect(await safetySwitchOnAsync('checkin_prompt_screen')).toBe(true);
    expect(loader).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 20; i++) expect(await safetySwitchOnAsync('checkin_prompt_screen')).toBe(true);
    expect(loader).toHaveBeenCalledTimes(1);
  });
});

describe('last known good file', () => {
  it('holds only declared fields: never the rest of a row, and a field recorded by presence as true / false', async () => {
    const { loader } = database({
      crisis_alert: { enabled: true, phone: '+18015550100', note: 'private note' },
      features: { disabled_tools: ['x'], voice_enabled: true },
      unknown_turn_floor: { enabled: true, comment: 'not a declared field' },
    });
    _configureSafetySwitchesForTests({ loader, stateFile: file });
    await boot();
    const text = fs.readFileSync(file, 'utf8');
    expect(text).not.toContain('8015550100');
    expect(text).not.toContain('private note');
    expect(text).not.toContain('not a declared field');
    const saved = JSON.parse(text) as { switches: Record<string, { value: unknown }> };
    expect(saved.switches['crisis_alert.phone'].value).toBe(true);
    expect(saved.switches['unknown_turn_floor.enabled'].value).toBe(true);
    expect(saved.switches['features.disabled_tools'].value).toEqual(['x']);
    expect(fs.statSync(file).mode & 0o077).toBe(0);
  });

  it('a file for another database, of another version, or that is not JSON is ignored: defaults, and an error line', async () => {
    const good = database(allOn());
    _configureSafetySwitchesForTests({ loader: good.loader, stateFile: file });
    await boot();
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    for (const body of [
      JSON.stringify({ ...saved, database: 'another-database' }),
      JSON.stringify({ ...saved, version: 99 }),
      '{ not json',
    ]) {
      fs.writeFileSync(file, body);
      _restartSafetySwitchesForTests();
      good.state.fail = true;
      logged.error.mockClear();
      expect((await boot()).restored).toBe(0);
      expect(safetySwitchOn('unknown_turn_floor')).toBe(false);
      expect(logged.error).toHaveBeenCalled();
    }
  });

  it('is rewritten when a value changes, so a restart never resurrects a switch that was turned off', async () => {
    const { loader, state } = database({ unknown_turn_floor: { enabled: true } });
    _configureSafetySwitchesForTests({ loader, stateFile: file });
    await boot();
    state.rows.unknown_turn_floor = { enabled: false };
    await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_REFRESH_MS);
    await persisted();
    state.fail = true;
    _restartSafetySwitchesForTests();
    await boot();
    expect(safetySwitchOn('unknown_turn_floor')).toBe(false);
    expect(safetySwitch('unknown_turn_floor.enabled').origin).toBe('last_known_good');
  });

  it('a directory that cannot be written costs the last known good, not the switches: logged as an error, values still read', async () => {
    const { loader } = database({ unknown_turn_floor: { enabled: true } });
    fs.writeFileSync(path.join(dir, 'blocker'), 'a file where a directory is needed');
    _configureSafetySwitchesForTests({ loader, stateFile: path.join(dir, 'blocker', 'lkg.json') });
    await boot();
    expect(safetySwitchOn('unknown_turn_floor')).toBe(true);
    expect(logged.error.mock.calls.some((c) => /could not save the last-known-good/.test(String(c[1])))).toBe(true);
  });

  it('is off inside a unit test unless the test names a file, and SAFETY_SWITCH_STATE_FILE=off disables it in a server', () => {
    _resetSafetySwitchesForTests();
    expect(safetySwitchStateFile()).toBeNull();
    _configureSafetySwitchesForTests({ loader: database().loader });
    expect(safetySwitchStateFile()).toBeNull();
  });
});

describe('what the version record is given', () => {
  it('null before the substrate has started; then the value in force and its state for every switch answered from memory', async () => {
    const { loader, state } = database({ unknown_turn_floor: { enabled: true } });
    _configureSafetySwitchesForTests({ loader, stateFile: file });
    expect(safetySwitchesInForce()).toBeNull();
    await boot();
    const read = safetySwitchesInForce() as NonNullable<ReturnType<typeof safetySwitchesInForce>>;
    expect(Object.keys(read).sort()).toEqual(
      SAFETY_SWITCHES.filter((s) => s.reader === 'memory')
        .map((s) => s.id)
        .sort(),
    );
    expect(read['unknown_turn_floor.enabled']).toEqual({ value: true, state: 'read', age_s: 0 });
    expect(safetySwitchLastRead('unknown_turn_floor.enabled')).toEqual({
      known: true,
      present: true,
      malformed: false,
      value: true,
    });
    expect(safetySwitchLastRead('voice_medium_crisis_card.enabled')).toMatchObject({ known: true, present: false });

    state.fail = true;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(safetySwitchesInForce()?.['unknown_turn_floor.enabled']).toMatchObject({ value: true, state: 'stale' });
    expect(safetySwitchesInForce()?.['unknown_turn_floor.enabled'].age_s).toBeGreaterThanOrEqual(120);
  });

  it('never read: the default is in force and says never_read', async () => {
    const { loader, state } = database();
    state.fail = true;
    _configureSafetySwitchesForTests({ loader, stateFile: file });
    await boot();
    expect(safetySwitchesInForce()?.['unknown_turn_floor.enabled']).toEqual({
      value: false,
      state: 'never_read',
      age_s: null,
    });
    expect(safetySwitchLastRead('unknown_turn_floor.enabled')).toEqual({ known: false });
  });
});

// ---- the unit-test mode the rest of the suite runs in --------------------------

describe('inside a unit test that asked for nothing', () => {
  beforeEach(() => {
    _resetSafetySwitchesForTests();
    vi.useRealTimers();
  });

  it('nothing is read or scheduled by a synchronous question, and the answer is the declared default', async () => {
    db.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: true } });
    for (const key of GATE_KEYS) expect(safetySwitchOn(key)).toBe(false);
    await refreshSafetySwitches();
    await bootSafetySwitches();
    startSafetySwitchRefresh();
    expect(db.getSystemConfigByKey).not.toHaveBeenCalled();
    expect(db.getSystemConfigValues).not.toHaveBeenCalled();
    expect(safetySwitchesStarted()).toBe(false);
  });

  it('the asynchronous form reads its one row through the query the suites mock, and the value goes through the same state machine', async () => {
    db.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: true } });
    expect(await safetySwitchOnAsync('opening_contract')).toBe(true);
    expect(db.getSystemConfigByKey).toHaveBeenCalledWith('opening_contract');
    db.getSystemConfigByKey.mockRejectedValue(new Error('db down'));
    // Read as on, then unreadable: stays on.
    expect(await safetySwitchOnAsync('opening_contract')).toBe(true);
    // Never read, and unreadable: the seeded off.
    expect(await safetySwitchOnAsync('honest_endings')).toBe(false);
  });
});

// ---- wave 4, package X0: a never-read gate cannot serve ----------------------

describe('readiness (third audit, cold-read): not ready until read or restored', () => {
  it('inside a unit test there is no substrate: not applicable, ready', () => {
    _resetSafetySwitchesForTests();
    expect(safetySwitchReadiness()).toEqual({ ready: true, reason: null, basis: 'not_applicable' });
  });

  it('database unreachable at boot and no file: NOT ready, and it names the reason', async () => {
    const { loader, state } = database(allOn());
    state.fail = true;
    _configureSafetySwitchesForTests({ loader, stateFile: file });
    expect(await boot()).toEqual({ read: false, restored: 0 });
    expect(safetySwitchReadiness()).toEqual({ ready: false, reason: 'safety_switches_not_read', basis: null });
  });

  it('not ready is not for ever: the first refresh that succeeds makes it ready', async () => {
    const { loader, state } = database(allOn());
    state.fail = true;
    _configureSafetySwitchesForTests({ loader, stateFile: file });
    await boot();
    expect(safetySwitchReadiness().ready).toBe(false);
    state.fail = false;
    await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_REFRESH_MS + 10);
    expect(safetySwitchReadiness()).toEqual({ ready: true, reason: null, basis: 'read' });
  });

  it('database unreachable at boot WITH a file: ready, restored, every gate on its last value', async () => {
    const first = database(allOn());
    _configureSafetySwitchesForTests({ loader: first.loader, stateFile: file });
    await boot();
    _restartSafetySwitchesForTests();
    first.state.fail = true;
    expect((await boot()).restored).toBe(SAFETY_SWITCHES.length);
    expect(safetySwitchReadiness()).toEqual({ ready: true, reason: null, basis: 'last_known_good' });
    for (const key of LKG_GATE_KEYS) expect(safetySwitchOn(key), key).toBe(true);
  });

  it('LATCHED: a ready process stays ready through any number of failed refreshes', async () => {
    const { loader, state } = database(allOn());
    _configureSafetySwitchesForTests({ loader, stateFile: file });
    await boot();
    expect(safetySwitchReadiness()).toMatchObject({ ready: true, basis: 'read' });
    state.fail = true;
    await vi.advanceTimersByTimeAsync(3 * 24 * 60 * 60_000);
    expect(safetySwitchHealth().status).toBe('degraded');
    expect(safetySwitchReadiness()).toEqual({ ready: true, reason: null, basis: 'read' });
  });

  it('a file that does not hold every gate (an older image wrote it) does not make a process ready', async () => {
    const first = database(allOn());
    _configureSafetySwitchesForTests({ loader: first.loader, stateFile: file });
    await boot();
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as { switches: Record<string, unknown> };
    delete saved.switches['end_session_crisis_guard_strict.enabled'];
    fs.writeFileSync(file, JSON.stringify(saved));
    _restartSafetySwitchesForTests();
    first.state.fail = true;
    expect((await boot()).restored).toBe(SAFETY_SWITCHES.length - 1);
    expect(safetySwitchReadiness().ready).toBe(false);
    expect(safetySwitchKnown('end_session_crisis_guard_strict.enabled')).toBe(false);
  });
});

describe('last known good: maximum age on restore (24 hours)', () => {
  it('the limit is 24 hours', () => {
    expect(SAFETY_SWITCH_RESTORE_MAX_AGE_MS).toBe(24 * 60 * 60_000);
  });

  it('a file just inside the limit is restored', async () => {
    const first = database(allOn());
    _configureSafetySwitchesForTests({ loader: first.loader, stateFile: file });
    await boot();
    _restartSafetySwitchesForTests();
    first.state.fail = true;
    await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_RESTORE_MAX_AGE_MS - 60_000);
    expect((await boot()).restored).toBe(SAFETY_SWITCHES.length);
    expect(safetySwitchOn('unknown_turn_floor')).toBe(true);
  });

  it('a file older than the limit is NOT restored: never read, not ready, declared defaults, and the strip says why', async () => {
    const first = database({ ...allOn(), features: { disabled_tools: ['a_tool'] } });
    _configureSafetySwitchesForTests({ loader: first.loader, stateFile: file });
    await boot();
    _restartSafetySwitchesForTests();
    first.state.fail = true;
    await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_RESTORE_MAX_AGE_MS + 60_000);
    expect(await boot()).toEqual({ read: false, restored: 0 });
    for (const key of GATE_KEYS) {
      expect(safetySwitch(`${key}.enabled`), key).toMatchObject({ value: false, state: 'unknown', origin: 'default' });
    }
    // The kill list is never read too: its caller refuses non-safety tools.
    expect(safetySwitchKnown('features.disabled_tools')).toBe(false);
    expect(safetySwitchReadiness().ready).toBe(false);
    const health = safetySwitchHealth();
    expect(health.status).toBe('degraded');
    expect(health.detail).toMatch(/never_read: /);
    expect(health.detail).toMatch(/last_known_good_too_old/);
    expect(health.notes.map((n) => n.kind)).toContain('last_known_good_too_old');
    expect(logged.error.mock.calls.some((c) => /older than 24 h/.test(String(c[0])))).toBe(true);

    // The database answers: the old file is moot, and the note goes.
    first.state.fail = false;
    await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_REFRESH_MS + 10);
    expect(safetySwitchHealth()).toMatchObject({ status: 'ok', notes: [] });
    expect(safetySwitchReadiness().ready).toBe(true);
  });

  it('video_input_prototype is never restored as on, whatever the file says and however fresh it is', async () => {
    const first = database({ video_input_prototype: { enabled: true } });
    _configureSafetySwitchesForTests({ loader: first.loader, stateFile: file });
    await boot();
    expect(safetySwitchOn('video_input_prototype')).toBe(true);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      switches: Record<string, { value?: unknown }>;
    };
    expect(saved.switches['video_input_prototype.enabled'].value).toBe(true);
    _restartSafetySwitchesForTests();
    first.state.fail = true;
    await boot();
    expect(safetySwitch('video_input_prototype.enabled')).toMatchObject({ value: false, origin: 'default' });
    expect(safetySwitchOn('video_input_prototype')).toBe(false);
  });
});

describe('last known good on a shared volume: two writers (blue and green)', () => {
  it('the temporary file is named for its writer (host and pid), so two containers with the same pid never share one', async () => {
    const writes: string[] = [];
    const realWrite = fs.promises.writeFile;
    const spy = vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (target, ...rest) => {
      writes.push(String(target));
      return (realWrite as (...a: unknown[]) => Promise<void>)(target, ...rest);
    });
    const { loader } = database(allOn());
    _configureSafetySwitchesForTests({ loader, stateFile: file });
    await boot();
    spy.mockRestore();
    expect(writes).toHaveLength(1);
    const host = os
      .hostname()
      .replace(/[^A-Za-z0-9_-]/g, '_')
      .slice(0, 64);
    expect(writes[0]).toBe(`${file}.${host}.${process.pid}.tmp`);
    // Renamed over: nothing is left beside the file.
    expect(fs.readdirSync(dir)).toEqual([path.basename(file)]);
  });

  it('many interleaved whole-file writes from two writers: the file is always one complete, valid state', async () => {
    // The same sequence the substrate uses (write beside, rename over), from
    // two "containers" with the same pid and different host names.
    const body = (who: string, n: number) =>
      JSON.stringify({ version: 1, database: 'x', savedAt: `${who}-${n}`, switches: { who, pad: 'x'.repeat(4096) } });
    const writer = async (who: string) => {
      for (let n = 0; n < 60; n++) {
        const tmp = `${file}.${who}.19.tmp`;
        await fs.promises.writeFile(tmp, body(who, n), { mode: 0o600 });
        await fs.promises.rename(tmp, file);
      }
    };
    let reads = 0;
    let stop = false;
    const reader = (async () => {
      while (!stop) {
        try {
          const parsed = JSON.parse(await fs.promises.readFile(file, 'utf8')) as { switches: { who: string } };
          expect(['blue', 'green']).toContain(parsed.switches.who);
          reads += 1;
        } catch (err) {
          // Before the first rename the file does not exist; nothing else may fail.
          expect((err as NodeJS.ErrnoException).code).toBe('ENOENT');
        }
      }
    })();
    vi.useRealTimers();
    await Promise.all([writer('blue'), writer('green')]);
    stop = true;
    await reader;
    expect(reads).toBeGreaterThan(0);
    expect(fs.readdirSync(dir)).toEqual([path.basename(file)]);
  });

  it('a process on another database ignores the shared file', async () => {
    const first = database(allOn());
    _configureSafetySwitchesForTests({ loader: first.loader, stateFile: file });
    await boot();
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as { database: string };
    fs.writeFileSync(file, JSON.stringify({ ...saved, database: 'another-database' }));
    _restartSafetySwitchesForTests();
    first.state.fail = true;
    expect((await boot()).restored).toBe(0);
    expect(safetySwitchReadiness().ready).toBe(false);
  });
});

describe('the strip: a malformed or deleted switch row, and a file that cannot be saved', () => {
  it('a malformed row is a successful read of off, and is REPORTED (it used to be one warn line)', async () => {
    const { loader, state } = database({ unknown_turn_floor: { enabled: true } });
    _configureSafetySwitchesForTests({ loader, stateFile: file });
    await boot();
    expect(safetySwitchHealth().status).toBe('ok');
    state.rows.unknown_turn_floor = 'not json at all';
    await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_REFRESH_MS + 10);
    expect(safetySwitchOn('unknown_turn_floor')).toBe(false);
    const health = safetySwitchHealth();
    expect(health.status).toBe('degraded');
    expect(health.detail).toBe('malformed: unknown_turn_floor.enabled');
    expect(health.notes).toEqual([
      { kind: 'malformed', ids: ['unknown_turn_floor.enabled'], since: expect.any(String) },
    ]);
    expect(health.problems).toEqual([]);
    // Fixed in the database: the reading clears on the next refresh.
    state.rows.unknown_turn_floor = { enabled: true };
    await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_REFRESH_MS + 10);
    expect(safetySwitchHealth()).toMatchObject({ status: 'ok', notes: [] });
  });

  it.each([
    ['"true"', { enabled: 'true' }],
    ['1', { enabled: 1 }],
    ['null', { enabled: null }],
  ])('an `enabled` that is %s (not a boolean) is read as off and reported as malformed', async (_name, row) => {
    const { loader } = database({ output_content_guard: row });
    _configureSafetySwitchesForTests({ loader, stateFile: file });
    await boot();
    expect(safetySwitchOn('output_content_guard')).toBe(false);
    expect(safetySwitchHealth().detail).toBe('malformed: output_content_guard.enabled');
  });

  it('a tool kill list that is not a list disables nothing, as before, and is reported as malformed', async () => {
    const { loader, state } = database({ features: { disabled_tools: 'log_mood' } });
    _configureSafetySwitchesForTests({ loader, stateFile: file });
    await boot();
    expect(safetySwitchKnown('features.disabled_tools')).toBe(true);
    expect(safetySwitchHealth()).toMatchObject({ status: 'degraded', detail: 'malformed: features.disabled_tools' });
    // No list at all is ordinary (nothing was ever disabled).
    state.rows.features = { voice_enabled: true };
    await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_REFRESH_MS + 10);
    expect(safetySwitchHealth()).toMatchObject({ status: 'ok', notes: [] });
  });

  it('a switch that was ON and whose row is deleted is reported until the row is back', async () => {
    const { loader, state } = database({ sideband_gap_enforcement: { enabled: true } });
    _configureSafetySwitchesForTests({ loader, stateFile: file });
    await boot();
    delete state.rows.sideband_gap_enforcement;
    await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_REFRESH_MS + 10);
    expect(safetySwitchOn('sideband_gap_enforcement')).toBe(false);
    expect(safetySwitchHealth()).toMatchObject({
      status: 'degraded',
      detail: 'row_missing: sideband_gap_enforcement.enabled',
    });
    // Still gone an hour later: still reported.
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(safetySwitchHealth().detail).toBe('row_missing: sideband_gap_enforcement.enabled');
    // Written back as off, on purpose: no longer a fault.
    state.rows.sideband_gap_enforcement = { enabled: false };
    await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_REFRESH_MS + 10);
    expect(safetySwitchHealth()).toMatchObject({ status: 'ok', notes: [] });
  });

  it('a row that was never there (a migration not applied yet) is not a fault', async () => {
    const { loader } = database({});
    _configureSafetySwitchesForTests({ loader, stateFile: file });
    await boot();
    expect(safetySwitchHealth()).toMatchObject({ status: 'ok', notes: [] });
  });

  it('a switch that was ON in last known good and whose row is gone at the first read is reported too', async () => {
    const first = database({ honest_endings: { enabled: true } });
    _configureSafetySwitchesForTests({ loader: first.loader, stateFile: file });
    await boot();
    _restartSafetySwitchesForTests();
    delete first.state.rows.honest_endings;
    await boot();
    expect(safetySwitchHealth().detail).toBe('row_missing: honest_endings.enabled');
  });

  it('"state file could not be saved" is on the strip while it lasts, and clears when a write lands', async () => {
    const { loader } = database(allOn());
    // A directory where the file should be: every write fails.
    const blocked = path.join(dir, 'blocked');
    fs.mkdirSync(path.join(blocked, 'lkg.json'), { recursive: true });
    _configureSafetySwitchesForTests({ loader, stateFile: path.join(blocked, 'lkg.json') });
    await boot();
    const health = safetySwitchHealth();
    expect(health.status).toBe('degraded');
    expect(health.detail).toBe('last_known_good_not_saved');
    expect(health.notes).toEqual([{ kind: 'last_known_good_not_saved', ids: [], since: expect.any(String) }]);
    // Nothing is left behind by the failed write.
    expect(fs.readdirSync(blocked)).toEqual(['lkg.json']);

    fs.rmdirSync(path.join(blocked, 'lkg.json'));
    await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_REFRESH_MS + 10);
    await persisted();
    expect(safetySwitchHealth()).toMatchObject({ status: 'ok', notes: [] });
  });

  it('the kill list past its limit is on the strip: tool_kill_list_expired', async () => {
    const { loader, state } = database({ features: { disabled_tools: [] } });
    _configureSafetySwitchesForTests({ loader, stateFile: file });
    await boot();
    expect(toolKillListExpired()).toBe(false);
    state.fail = true;
    await vi.advanceTimersByTimeAsync(TOOL_KILL_LIST_MAX_AGE_MS - 30_000);
    expect(toolKillListExpired()).toBe(false);
    expect(safetySwitchHealth().detail).not.toMatch(/tool_kill_list_expired/);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(toolKillListExpired()).toBe(true);
    expect(safetySwitchHealth().detail).toMatch(/tool_kill_list_expired: features\.disabled_tools/);
    state.fail = false;
    await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_REFRESH_MS + 10);
    expect(toolKillListExpired()).toBe(false);
  });

  it('a kill list that was never read is not "expired": that case is the caller\'s own', async () => {
    const { loader, state } = database({});
    state.fail = true;
    _configureSafetySwitchesForTests({ loader, stateFile: file });
    await boot();
    expect(toolKillListExpired()).toBe(false);
    expect(safetySwitchKnown('features.disabled_tools')).toBe(false);
  });
});

describe('the refresh reports its own liveness (utils/sweepLiveness.ts)', () => {
  it('a refresh that cannot read is a failed pass of switch_refresh; one that reads is a good one', async () => {
    const live = await import('./sweepLiveness.js');
    live._resetSweepLivenessForTests();
    const { loader, state } = database(allOn());
    _configureSafetySwitchesForTests({ loader, stateFile: file });
    await boot();
    expect(live.sweepReading('switch_refresh')).toMatchObject({
      started: true,
      intervalMs: SAFETY_SWITCH_REFRESH_MS,
      problem: null,
      consecutiveFailures: 0,
    });
    state.fail = true;
    await vi.advanceTimersByTimeAsync(3 * SAFETY_SWITCH_REFRESH_MS + 10);
    expect(live.sweepReading('switch_refresh')).toMatchObject({ problem: 'failing', consecutiveFailures: 3 });
    state.fail = false;
    await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_REFRESH_MS + 10);
    expect(live.sweepReading('switch_refresh')).toMatchObject({ problem: null, consecutiveFailures: 0 });
    live._resetSweepLivenessForTests();
  });
});

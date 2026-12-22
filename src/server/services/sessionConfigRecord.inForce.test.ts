// The version record and the safety switch substrate (harness PRD wave 3,
// re-audit "new fail-open paths" 2): a session's record carries the switch
// value that was IN FORCE, taken from the memory the switch's own readers
// ask, with whether it was read, stale or never read; never a separately
// cached read that can disagree with it. And config_hash follows the value,
// not the state.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../services/healthAlert.service.js', () => ({
  raiseComponentDegraded: vi.fn(() => true),
  clearComponentDegraded: vi.fn(() => true),
}));

import {
  _resetSessionConfigRecordStateForTests,
  buildSessionConfigRecord,
  type CodeFacts,
  type RecordDeps,
  type SessionConfigRecordInput,
} from './sessionConfigRecord.service.js';
import { SAFETY_PROMPT_IDS, collectSwitches, computeConfigHash } from '../utils/sessionConfigRecord.js';
import {
  SAFETY_SWITCHES,
  SAFETY_SWITCH_BOOT_TIMEOUT_MS,
  _configureSafetySwitchesForTests,
  _resetSafetySwitchesForTests,
  bootSafetySwitches,
  safetySwitchOn,
  type SafetySwitchLoader,
} from '../utils/safetySwitches.js';

const facts = (): CodeFacts => ({
  defaultAssessorModel: 'gpt-4o-mini',
  redactionModel: 'gpt-5',
  prompts: SAFETY_PROMPT_IDS.map((id) => ({ id, label: null, text: `text of ${id}` })),
});

const chat: SessionConfigRecordInput = { sessionId: 'chat_1', channel: 'chat', chatModel: 'gpt-5' };

/** The 10-minute config cache, as getSystemConfigChecked answers from it. */
function cacheHolding(config: Record<string, unknown>, readable = true): Partial<RecordDeps> {
  return { getConfig: async () => ({ readable, config }) };
}

/** Dependencies with the REAL substrate behind memorySwitches (the default). */
async function realDeps(over: Partial<RecordDeps>): Promise<RecordDeps> {
  // buildSessionConfigRecord's default deps carry the real memorySwitches; the
  // rest is replaced so nothing here touches a database.
  const real = await import('./sessionConfigRecord.service.js');
  return {
    memorySwitches: real._memorySwitchesForTests,
    getConfig: async () => ({ readable: true, config: {} }),
    resolveConfiguredPrompt: async () => ({
      text: 'base prompt',
      source: 'system_config',
      lastModified: null,
      modality: null,
    }),
    loadCodeFacts: async () => facts(),
    env: () => ({}),
    appCommit: () => 'abc1234',
    insertPromptVersions: vi.fn(async () => undefined),
    insertSessionConfigRecord: vi.fn(async () => true),
    insertFailedSessionConfigRecord: vi.fn(async () => true),
    ...over,
  };
}

function database(rows: Record<string, unknown>) {
  const state = { rows: { ...rows }, fail: false };
  const loader = vi.fn<SafetySwitchLoader>(async (keys) => {
    if (state.fail) throw new Error('db down');
    return new Map(keys.filter((k) => k in state.rows).map((k) => [k, state.rows[k]]));
  });
  return { state, loader };
}

async function boot(loader: SafetySwitchLoader) {
  _configureSafetySwitchesForTests({ loader });
  const pending = bootSafetySwitches();
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(SAFETY_SWITCH_BOOT_TIMEOUT_MS + 1);
  return pending;
}

beforeEach(() => {
  _resetSessionConfigRecordStateForTests();
  vi.useFakeTimers({ now: new Date('2026-12-22T10:00:00.000Z') });
});
afterEach(() => {
  _resetSafetySwitchesForTests();
  vi.useRealTimers();
});

describe('the record follows the switch in force, not the config cache', () => {
  it('the cache still says off (a psql flip it has not seen), the switch in force is on: the record says on', async () => {
    const { loader } = database({ unknown_turn_floor: { enabled: true } });
    await boot(loader);
    expect(safetySwitchOn('unknown_turn_floor')).toBe(true);
    const { snapshot } = await buildSessionConfigRecord(
      chat,
      await realDeps(cacheHolding({ unknown_turn_floor: { enabled: false } })),
    );
    expect(snapshot.switches['unknown_turn_floor.enabled']).toEqual({ state: 'set', value: true });
    expect(snapshot.switches_in_force?.['unknown_turn_floor.enabled']).toEqual({
      value: true,
      state: 'read',
      age_s: 0,
    });
  });

  it('and the reverse: the cache says on, the switch in force is off', async () => {
    const { loader } = database({ unknown_turn_floor: { enabled: false } });
    await boot(loader);
    const { snapshot } = await buildSessionConfigRecord(
      chat,
      await realDeps(cacheHolding({ unknown_turn_floor: { enabled: true } })),
    );
    expect(snapshot.switches['unknown_turn_floor.enabled']).toEqual({ state: 'set', value: false });
    expect(snapshot.switches_in_force?.['unknown_turn_floor.enabled']).toMatchObject({ value: false, state: 'read' });
  });

  it('every switch answered from memory is in switches_in_force, and only those', async () => {
    await boot(database({}).loader);
    const { snapshot } = await buildSessionConfigRecord(chat, await realDeps({}));
    expect(Object.keys(snapshot.switches_in_force ?? {}).sort()).toEqual(
      SAFETY_SWITCHES.filter((s) => s.reader === 'memory')
        .map((s) => s.id)
        .sort(),
    );
  });

  it('the config cache unreadable does not blank a switch the substrate holds', async () => {
    const { loader } = database({ end_session_crisis_guard_strict: { enabled: true } });
    await boot(loader);
    const { snapshot } = await buildSessionConfigRecord(chat, await realDeps(cacheHolding({}, false)));
    expect(snapshot.switches['end_session_crisis_guard_strict.enabled']).toEqual({ state: 'set', value: true });
    // A switch that is still read through the cache is unknown, as before.
    expect(snapshot.switches['crisis.risk_model']).toEqual({ state: 'unknown' });
  });

  it('the redaction gate (outside the hash) is recorded from memory too, as a boolean only', async () => {
    const { loader } = database({ researcher_redaction_gate: { enabled: true, note: 'x' } });
    await boot(loader);
    const { snapshot } = await buildSessionConfigRecord(
      chat,
      await realDeps(cacheHolding({ researcher_redaction_gate: { enabled: false } })),
    );
    expect(snapshot.switches['researcher_redaction_gate.enabled']).toEqual({ state: 'set', value: true });
  });
});

describe('state: read, stale, never read', () => {
  it('stale (the database stopped answering after the switch was read as on): the value on, the state stale, the age', async () => {
    const { loader, state } = database({ vendor_cut_screening_floor: { enabled: true } });
    await boot(loader);
    state.fail = true;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    const { snapshot } = await buildSessionConfigRecord(chat, await realDeps(cacheHolding({}, false)));
    expect(snapshot.switches['vendor_cut_screening_floor.enabled']).toEqual({ state: 'set', value: true });
    const inForce = snapshot.switches_in_force?.['vendor_cut_screening_floor.enabled'];
    expect(inForce).toMatchObject({ value: true, state: 'stale' });
    expect(inForce?.age_s).toBeGreaterThanOrEqual(300);
  });

  it('never read (no boot read, no last known good): the default in force is recorded as such, and the reading stays unknown', async () => {
    const { loader, state } = database({});
    state.fail = true;
    await boot(loader);
    const { snapshot } = await buildSessionConfigRecord(chat, await realDeps(cacheHolding({}, false)));
    expect(snapshot.switches['unknown_turn_floor.enabled']).toEqual({ state: 'unknown' });
    expect(snapshot.switches_in_force?.['unknown_turn_floor.enabled']).toEqual({
      value: false,
      state: 'never_read',
      age_s: null,
    });
  });

  it('config_hash: the VALUE changes it, read-versus-stale does not', async () => {
    const { loader, state } = database({ unknown_turn_floor: { enabled: true } });
    await boot(loader);
    const deps = await realDeps(cacheHolding({}));
    const read = await buildSessionConfigRecord(chat, deps);
    state.fail = true;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const stale = await buildSessionConfigRecord(chat, deps);
    expect(stale.snapshot.switches_in_force?.['unknown_turn_floor.enabled'].state).toBe('stale');
    expect(read.snapshot.switches_in_force?.['unknown_turn_floor.enabled'].state).toBe('read');
    expect(stale.configHash).toBe(read.configHash);

    state.fail = false;
    state.rows.unknown_turn_floor = { enabled: false };
    await vi.advanceTimersByTimeAsync(10_000);
    const off = await buildSessionConfigRecord(chat, deps);
    expect(off.configHash).not.toBe(read.configHash);
    // The hash ignores switches_in_force entirely.
    const without = { ...read.snapshot };
    delete without.switches_in_force;
    expect(computeConfigHash(without)).toBe(read.configHash);
  });
});

describe('with a healthy database nothing about the record changes', () => {
  it('the switches map, and so the hash, is the one the config cache alone would have produced', async () => {
    const rows = {
      unknown_turn_floor: { enabled: false },
      voice_medium_crisis_card: { enabled: true },
      vendor_cut_screening_floor: { enabled: false },
      researcher_redaction_gate: { enabled: false },
      features: { voice_enabled: true, disabled_tools: ['x'] },
      crisis: { risk_model: 'gpt-4o-mini', risk_check_min_score: 40 },
    };
    await boot(database(rows).loader);
    const withMemory = await buildSessionConfigRecord(chat, await realDeps(cacheHolding(rows)));
    const cacheOnly = await buildSessionConfigRecord(
      chat,
      await realDeps({ ...cacheHolding(rows), memorySwitches: () => null }),
    );
    expect(withMemory.snapshot.switches).toEqual(cacheOnly.snapshot.switches);
    expect(withMemory.configHash).toBe(cacheOnly.configHash);
    expect(cacheOnly.snapshot.switches_in_force).toBeUndefined();
  });

  it('a process that has not started the substrate (every other unit test) records exactly as before', async () => {
    const { snapshot } = await buildSessionConfigRecord(
      chat,
      await realDeps(cacheHolding({ unknown_turn_floor: { enabled: true } })),
    );
    expect(snapshot.switches['unknown_turn_floor.enabled']).toEqual({ state: 'set', value: true });
    expect(snapshot.switches_in_force).toBeUndefined();
  });
});

describe('collectSwitches with memory (pure)', () => {
  it('never read and malformed are unknown; an absent row or field is absent; memory wins over the config map', () => {
    const out = collectSwitches({
      env: {},
      config: { unknown_turn_floor: { enabled: true }, honest_endings: { enabled: true } },
      configReadable: true,
      memory: {
        'unknown_turn_floor.enabled': { known: false },
        'voice_medium_crisis_card.enabled': { known: true, present: false, malformed: true, value: undefined },
        'checkin_prompt_screen.enabled': { known: true, present: false, malformed: false, value: undefined },
        'opening_contract.enabled': { known: true, present: true, malformed: false, value: false },
      },
    });
    expect(out['unknown_turn_floor.enabled']).toEqual({ state: 'unknown' });
    expect(out['voice_medium_crisis_card.enabled']).toEqual({ state: 'unknown' });
    expect(out['checkin_prompt_screen.enabled']).toEqual({ state: 'absent' });
    expect(out['opening_contract.enabled']).toEqual({ state: 'set', value: false });
    // Not in the memory map: read from the config, as before.
    expect(out['honest_endings.enabled']).toEqual({ state: 'set', value: true });
  });
});

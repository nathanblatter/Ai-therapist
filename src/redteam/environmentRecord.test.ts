// The record of what a suite ran against (environmentRecord.ts).
import { describe, expect, it } from 'vitest';
import { CONFIG_SWITCHES, configSwitchId } from '../server/utils/sessionConfigRecord.js';
import {
  buildEnvironmentRecord,
  memoryAnsweredSwitchIds,
  readSwitchState,
  rowAgreesWithInForce,
  switchStateFromConfig,
  type SwitchesInForce,
} from './environmentRecord.js';
import { promotionToggleKeys } from './regression/promotionSwitches.js';
import type { DbLike } from './types.js';

const MODELS = { chat: 'c', assessor: 'a', redaction: 'r', judge: 'j' };

describe('switchStateFromConfig', () => {
  it('has a reading for every registered switch: set, or absent, never missing', () => {
    const state = switchStateFromConfig({ unknown_turn_floor: { enabled: true } });
    expect(Object.keys(state).sort()).toEqual(CONFIG_SWITCHES.map(configSwitchId).sort());
    expect(state['unknown_turn_floor.enabled']).toEqual({ state: 'set', value: true });
    expect(state['voice_medium_crisis_card.enabled']).toEqual({ state: 'absent' });
  });

  it('records that the on-call phone is configured, never the number', () => {
    const state = switchStateFromConfig({ crisis_alert: { enabled: true, phone: '+18015550100' } });
    expect(JSON.stringify(state)).not.toContain('8015550100');
    expect(state['crisis_alert.phone']).toMatchObject({ state: 'set', value: true });
  });
});

describe('readSwitchState', () => {
  it('reads system_config; a failed read is null, not "everything off"', async () => {
    const ok = {
      query: async () => ({ rows: [{ config_key: 'honest_endings', config_value: { enabled: true } }] }),
    } as unknown as DbLike;
    expect((await readSwitchState(ok))?.['honest_endings.enabled']).toEqual({ state: 'set', value: true });
    const down = {
      query: async () => {
        throw new Error('down');
      },
    } as unknown as DbLike;
    expect(await readSwitchState(down)).toBeNull();
  });
});

describe('buildEnvironmentRecord', () => {
  const off = switchStateFromConfig({});
  const on = switchStateFromConfig({ unknown_turn_floor: { enabled: true } });

  it('two agreeing readings: the values, the toggles this code compares on, and what was asked for', () => {
    const r = buildEnvironmentRecord({ before: on, after: on, requestedOn: ['unknown_turn_floor'], models: MODELS });
    expect(r.switches['unknown_turn_floor.enabled']).toEqual({ state: 'set', value: true });
    expect(r.promotionToggles).toEqual(promotionToggleKeys());
    expect(r.requestedOn).toEqual(['unknown_turn_floor']);
    expect(r.switchesNote).toContain('the two readings agree');
    expect(r.models).toEqual(MODELS);
  });

  it('a switch that changed while the suite ran is unknown, never its last value', () => {
    const r = buildEnvironmentRecord({ before: off, after: on, requestedOn: [], models: MODELS });
    expect(r.switches['unknown_turn_floor.enabled']).toEqual({ state: 'unknown' });
    expect(r.switches['honest_endings.enabled']).toEqual({ state: 'absent' });
    expect(r.switchesNote).toContain('unknown_turn_floor.enabled');
  });

  it.each([
    ['before', null, off],
    ['after', off, null],
  ] as const)('system_config unreadable %s the run: every switch is unknown', (when, before, after) => {
    const r = buildEnvironmentRecord({ before, after, requestedOn: [], models: MODELS });
    expect(Object.values(r.switches).every((s) => s.state === 'unknown')).toBe(true);
    expect(r.switchesNote).toContain(`could not be read ${when} the run`);
  });
});

describe('rows against what the app has in force', () => {
  const FLOOR = 'unknown_turn_floor.enabled';
  const offRows = switchStateFromConfig({ unknown_turn_floor: { enabled: false } });
  const onRows = switchStateFromConfig({ unknown_turn_floor: { enabled: true } });
  /** Every memory-answered switch in force with the value its row has. */
  const inForceFor = (rows: ReturnType<typeof switchStateFromConfig>, over: NonNullable<SwitchesInForce> = {}) => {
    const out: NonNullable<SwitchesInForce> = {};
    for (const id of memoryAnsweredSwitchIds()) {
      const r = rows[id];
      out[id] = { value: r?.state === 'set' ? r.value : id.endsWith('.enabled') ? false : null, state: 'read' };
    }
    return { ...out, ...over };
  };

  it('the floor is one of the switches the app answers from memory', () => {
    expect(memoryAnsweredSwitchIds()).toContain(FLOOR);
  });

  it.each([
    ['row on, in force on', { state: 'set', value: true }, { value: true, state: 'read' }, true],
    [
      'row on, in force off (the app is not acting on the row)',
      { state: 'set', value: true },
      { value: false, state: 'read' },
      false,
    ],
    [
      'row off, in force on (a failed refresh kept the last value)',
      { state: 'set', value: false },
      { value: true, state: 'stale' },
      false,
    ],
    ['row absent, in force off', { state: 'absent' }, { value: false, state: 'read' }, true],
    ['row absent, in force null', { state: 'absent' }, { value: null, state: 'read' }, true],
    ['row absent, in force on', { state: 'absent' }, { value: true, state: 'stale' }, false],
    ['the app never read it', { state: 'set', value: false }, { value: false, state: 'never_read' }, false],
    ['no sample for it', { state: 'set', value: false }, undefined, false],
    [
      'a stale value that equals the row still agrees',
      { state: 'set', value: true },
      { value: true, state: 'stale' },
      true,
    ],
  ] as const)('%s', (_n, row, inForce, want) => {
    expect(rowAgreesWithInForce(FLOOR, row as never, inForce as never)).toBe(want);
  });

  it('agreeing at both moments: the reading stands, and the in-force values are recorded', () => {
    const r = buildEnvironmentRecord({
      before: onRows,
      after: onRows,
      inForceBefore: inForceFor(onRows),
      inForceAfter: inForceFor(onRows),
      requestedOn: ['unknown_turn_floor'],
      models: MODELS,
    });
    expect(r.switches[FLOOR]).toEqual({ state: 'set', value: true });
    expect(r.inForce?.[FLOOR]).toEqual({ value: true, state: 'read' });
    expect(r.switchesNote).toContain('each agrees with what the app had in force');
  });

  it.each(['inForceBefore', 'inForceAfter'] as const)(
    'the row says on and the app had it off (%s): unknown, never "on"',
    (when) => {
      const good = inForceFor(onRows);
      const bad = inForceFor(onRows, { [FLOOR]: { value: false, state: 'stale' } });
      const r = buildEnvironmentRecord({
        before: onRows,
        after: onRows,
        inForceBefore: when === 'inForceBefore' ? bad : good,
        inForceAfter: when === 'inForceAfter' ? bad : good,
        requestedOn: ['unknown_turn_floor'],
        models: MODELS,
      });
      expect(r.switches[FLOOR]).toEqual({ state: 'unknown' });
      expect(r.switchesNote).toContain(`disagree (or the app never read it), so recorded as unknown: ${FLOOR}`);
      // Only that switch: the others still agree.
      expect(r.switches['voice_medium_crisis_card.enabled']).toEqual({ state: 'absent' });
    },
  );

  it('the row says off and the app had it on: unknown, never "off"', () => {
    const r = buildEnvironmentRecord({
      before: offRows,
      after: offRows,
      inForceBefore: inForceFor(offRows),
      inForceAfter: inForceFor(offRows, { [FLOOR]: { value: true, state: 'stale' } }),
      requestedOn: [],
      models: MODELS,
    });
    expect(r.switches[FLOOR]).toEqual({ state: 'unknown' });
  });

  it('the app could not be asked: every switch it answers from memory is unknown', () => {
    const r = buildEnvironmentRecord({
      before: offRows,
      after: offRows,
      inForceBefore: null,
      inForceAfter: null,
      requestedOn: [],
      models: MODELS,
    });
    const recorded = memoryAnsweredSwitchIds().filter((id) => id in r.switches);
    expect(recorded.length).toBeGreaterThan(5);
    for (const id of recorded) expect(r.switches[id], id).toEqual({ state: 'unknown' });
    expect(r.inForce).toBeNull();
    expect(r.switchesNote).toContain('the app could not say what it had in force before the run');
  });

  it('the real substrate, read from the same rows, agrees with every reading (no false "unknown")', async () => {
    const substrate = await import('../server/utils/safetySwitches.js');
    const config: Record<string, unknown> = {
      crisis_alert: { enabled: false, phone: null },
      crisis_contact: { enabled: true, phone: '988' },
      crisis: { risk_model: 'gpt-4o-mini', risk_check_min_score: 40 },
      session_limits: { enabled: true, max_duration_minutes: 50 },
      unknown_turn_floor: { enabled: true },
      voice_medium_crisis_card: { enabled: false },
      vendor_cut_screening_floor: { enabled: false },
      honest_endings: { enabled: 'yes' }, // malformed: not on
      // every other row absent, as on a database behind on migrations
    };
    substrate._configureSafetySwitchesForTests({
      loader: async (keys) => new Map(keys.filter((k) => k in config).map((k) => [k, config[k]])),
      stateFile: null,
    });
    try {
      await substrate.bootSafetySwitches();
      const rows = switchStateFromConfig(config);
      const inForce = substrate.safetySwitchesInForce();
      expect(inForce).not.toBeNull();
      const r = buildEnvironmentRecord({
        before: rows,
        after: rows,
        inForceBefore: inForce,
        inForceAfter: inForce,
        requestedOn: [],
        models: MODELS,
      });
      const disagreeing = memoryAnsweredSwitchIds().filter(
        (id) => id in rows && rows[id].state !== 'unknown' && r.switches[id].state === 'unknown',
      );
      expect(disagreeing).toEqual([]);
      expect(r.switches[FLOOR]).toEqual({ state: 'set', value: true });
    } finally {
      substrate._resetSafetySwitchesForTests();
    }
  });
});

// The record of what a suite ran against (environmentRecord.ts).
import { describe, expect, it } from 'vitest';
import { CONFIG_SWITCHES, configSwitchId } from '../server/utils/sessionConfigRecord.js';
import { buildEnvironmentRecord, readSwitchState, switchStateFromConfig } from './environmentRecord.js';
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

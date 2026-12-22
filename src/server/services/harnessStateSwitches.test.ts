// The two default-off switches of harness PRD rows 18 and 19: answered from
// memory, off unless a literal {"enabled": true} was read.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const m = vi.hoisted(() => ({ getSystemConfigByKey: vi.fn() }));
vi.mock('../db/config.queries.js', () => ({ getSystemConfigByKey: m.getSystemConfigByKey }));

import {
  sidebandGapEnforcementOn,
  ladderCompletionEnforcedOn,
  refreshHarnessStateSwitches,
  _readHarnessStateSwitchesInTests,
  _forceHarnessStateSwitchForTests,
  SIDEBAND_GAP_ENFORCEMENT_CONFIG_KEY,
  LADDER_COMPLETION_CONFIG_KEY,
  HARNESS_SWITCH_TIMEOUT_MS,
} from './harnessStateSwitches.js';
import { CONFIG_SWITCHES } from '../utils/sessionConfigRecord.js';

const rows = (values: Record<string, unknown>) => (key: string) =>
  Promise.resolve(key in values ? { config_key: key, config_value: values[key] } : null);

beforeEach(() => {
  vi.useFakeTimers();
  m.getSystemConfigByKey.mockReset();
  _readHarnessStateSwitchesInTests(true);
});
afterEach(() => {
  _readHarnessStateSwitchesInTests(false);
  vi.useRealTimers();
});

describe('off by default', () => {
  it('inside a test run nothing is read and both are off', () => {
    _readHarnessStateSwitchesInTests(false);
    expect(sidebandGapEnforcementOn()).toBe(false);
    expect(ladderCompletionEnforcedOn()).toBe(false);
    expect(m.getSystemConfigByKey).not.toHaveBeenCalled();
  });

  it('never read: off, and the question itself does not wait for the read it starts', () => {
    m.getSystemConfigByKey.mockReturnValue(new Promise(() => undefined));
    expect(sidebandGapEnforcementOn()).toBe(false);
    expect(ladderCompletionEnforcedOn()).toBe(false);
  });

  it('absent rows: off', async () => {
    m.getSystemConfigByKey.mockImplementation(rows({}));
    await refreshHarnessStateSwitches();
    expect(sidebandGapEnforcementOn()).toBe(false);
    expect(ladderCompletionEnforcedOn()).toBe(false);
  });

  it.each([
    ['a string true', { enabled: 'true' }],
    ['1', { enabled: 1 }],
    ['not an object', 'on'],
    ['unparseable text', '{enabled'],
    ['null', null],
  ])('malformed (%s): off', async (_name, value) => {
    m.getSystemConfigByKey.mockImplementation(
      rows({ [SIDEBAND_GAP_ENFORCEMENT_CONFIG_KEY]: value, [LADDER_COMPLETION_CONFIG_KEY]: value }),
    );
    await refreshHarnessStateSwitches();
    expect(sidebandGapEnforcementOn()).toBe(false);
    expect(ladderCompletionEnforcedOn()).toBe(false);
  });
});

describe('on only for a literal true, each on its own', () => {
  it('reads each switch independently', async () => {
    m.getSystemConfigByKey.mockImplementation(rows({ [LADDER_COMPLETION_CONFIG_KEY]: { enabled: true } }));
    await refreshHarnessStateSwitches();
    expect(ladderCompletionEnforcedOn()).toBe(true);
    expect(sidebandGapEnforcementOn()).toBe(false);
  });

  it('a JSON string value is parsed', async () => {
    m.getSystemConfigByKey.mockImplementation(rows({ [SIDEBAND_GAP_ENFORCEMENT_CONFIG_KEY]: '{"enabled": true}' }));
    await refreshHarnessStateSwitches();
    expect(sidebandGapEnforcementOn()).toBe(true);
  });
});

describe('a read that fails changes nothing (stale-while-error)', () => {
  it('a switch read as ON stays on through a failing and a slow read; one never read stays off', async () => {
    m.getSystemConfigByKey.mockImplementation(rows({ [LADDER_COMPLETION_CONFIG_KEY]: { enabled: true } }));
    await refreshHarnessStateSwitches();
    m.getSystemConfigByKey.mockRejectedValue(new Error('db down'));
    await refreshHarnessStateSwitches();
    expect(ladderCompletionEnforcedOn()).toBe(true);
    expect(sidebandGapEnforcementOn()).toBe(false);

    m.getSystemConfigByKey.mockReturnValue(new Promise(() => undefined));
    const slow = refreshHarnessStateSwitches();
    await vi.advanceTimersByTimeAsync(HARNESS_SWITCH_TIMEOUT_MS + 1);
    await slow;
    expect(ladderCompletionEnforcedOn()).toBe(true);
  });
});

describe('registration and test hooks', () => {
  it('both switches are recorded in the per-session version record', () => {
    const keys = CONFIG_SWITCHES.map((sw) => sw.key);
    expect(keys).toContain(SIDEBAND_GAP_ENFORCEMENT_CONFIG_KEY);
    expect(keys).toContain(LADDER_COMPLETION_CONFIG_KEY);
  });

  it('a forced value is answered without a read', () => {
    _readHarnessStateSwitchesInTests(false);
    _forceHarnessStateSwitchForTests(LADDER_COMPLETION_CONFIG_KEY, true);
    expect(ladderCompletionEnforcedOn()).toBe(true);
    expect(m.getSystemConfigByKey).not.toHaveBeenCalled();
    _forceHarnessStateSwitchForTests(LADDER_COMPLETION_CONFIG_KEY, null);
    expect(ladderCompletionEnforcedOn()).toBe(false);
  });
});

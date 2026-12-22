// system_config.output_content_guard (audit row 20, ai-therapist-490): off
// unless the row says exactly {"enabled": true}, answered from memory, and
// never read on the path of the question.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ getSystemConfigByKey: vi.fn() }));
vi.mock('../db/config.queries.js', () => ({ getSystemConfigByKey: mocks.getSystemConfigByKey }));

const {
  outputContentGuardOn,
  refreshOutputGuardSwitch,
  startOutputGuardSwitchRefresh,
  _readOutputGuardSwitchInTests,
  _setOutputGuardForTests,
  OUTPUT_CONTENT_GUARD_CONFIG_KEY,
  OUTPUT_GUARD_SWITCH_TIMEOUT_MS,
  OUTPUT_GUARD_SWITCH_REFRESH_MS,
  ARTEFACT_TOOL_BLOCKS,
  ARTEFACT_TOOL_NAMES,
} = await import('./outputGuardSwitch.js');
const { SAFETY_TOOLS } = await import('../services/toolSafety.js');

beforeEach(() => {
  mocks.getSystemConfigByKey.mockReset();
  _readOutputGuardSwitchInTests(true);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  _readOutputGuardSwitchInTests(false);
  _setOutputGuardForTests(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('output_content_guard switch', () => {
  it('reads its own row, and only a literal true turns it on', async () => {
    mocks.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: true } });
    await refreshOutputGuardSwitch();
    expect(mocks.getSystemConfigByKey).toHaveBeenCalledWith('output_content_guard');
    expect(OUTPUT_CONTENT_GUARD_CONFIG_KEY).toBe('output_content_guard');
    expect(outputContentGuardOn()).toBe(true);
  });

  it('accepts the value stored as a JSON string', async () => {
    mocks.getSystemConfigByKey.mockResolvedValue({ config_value: '{"enabled": true}' });
    await refreshOutputGuardSwitch();
    expect(outputContentGuardOn()).toBe(true);
  });

  it.each([
    ['no row (migration 155 not applied)', null],
    ['the seeded row', { config_value: { enabled: false } }],
    ['a null value', { config_value: null }],
    ['a truthy non-boolean', { config_value: { enabled: 'true' } }],
    ['the number 1', { config_value: { enabled: 1 } }],
    ['a bare true', { config_value: true }],
    ['malformed JSON', { config_value: '{enabled' }],
    ['an array', { config_value: [true] }],
  ])('%s is off', async (_label, row) => {
    mocks.getSystemConfigByKey.mockResolvedValue(row);
    await refreshOutputGuardSwitch();
    expect(outputContentGuardOn()).toBe(false);
  });

  it('a process that has never read the row answers off, at once, without waiting for the read', () => {
    let release: (row: unknown) => void = () => {};
    mocks.getSystemConfigByKey.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    // The first question starts the background read and is answered from memory.
    expect(outputContentGuardOn()).toBe(false);
    expect(mocks.getSystemConfigByKey).toHaveBeenCalledTimes(1);
    expect(outputContentGuardOn()).toBe(false);
    // Still one read: the question never reads on its own path again.
    expect(mocks.getSystemConfigByKey).toHaveBeenCalledTimes(1);
    release({ config_value: { enabled: true } });
  });

  it('an unreadable row is off when it was never read', async () => {
    mocks.getSystemConfigByKey.mockRejectedValue(new Error('connection refused'));
    await refreshOutputGuardSwitch();
    expect(outputContentGuardOn()).toBe(false);
  });

  it('a row that stops being readable keeps the last value read (on stays on, off stays off)', async () => {
    mocks.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: true } });
    await refreshOutputGuardSwitch();
    mocks.getSystemConfigByKey.mockRejectedValue(new Error('pool exhausted'));
    await refreshOutputGuardSwitch();
    expect(outputContentGuardOn()).toBe(true);

    _readOutputGuardSwitchInTests(true);
    mocks.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: false } });
    await refreshOutputGuardSwitch();
    mocks.getSystemConfigByKey.mockRejectedValue(new Error('pool exhausted'));
    await refreshOutputGuardSwitch();
    expect(outputContentGuardOn()).toBe(false);
  });

  it('a read slower than the bound counts as unreadable', async () => {
    vi.useFakeTimers();
    mocks.getSystemConfigByKey.mockReturnValue(new Promise(() => {}));
    const refresh = refreshOutputGuardSwitch();
    await vi.advanceTimersByTimeAsync(OUTPUT_GUARD_SWITCH_TIMEOUT_MS + 1);
    await refresh;
    expect(outputContentGuardOn()).toBe(false);
  });

  it('one read in flight at a time', async () => {
    let release: (row: unknown) => void = () => {};
    mocks.getSystemConfigByKey.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    const a = refreshOutputGuardSwitch();
    const b = refreshOutputGuardSwitch();
    expect(mocks.getSystemConfigByKey).toHaveBeenCalledTimes(1);
    release({ config_value: { enabled: true } });
    await Promise.all([a, b]);
    expect(outputContentGuardOn()).toBe(true);
  });

  it('the background refresh picks up a change within one interval', async () => {
    vi.useFakeTimers();
    mocks.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: false } });
    startOutputGuardSwitchRefresh();
    await vi.advanceTimersByTimeAsync(1);
    expect(outputContentGuardOn()).toBe(false);
    mocks.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: true } });
    await vi.advanceTimersByTimeAsync(OUTPUT_GUARD_SWITCH_REFRESH_MS + 1);
    expect(outputContentGuardOn()).toBe(true);
  });

  it('inside an ordinary unit test nothing is read and the switch is off', () => {
    _readOutputGuardSwitchInTests(false);
    expect(outputContentGuardOn()).toBe(false);
    expect(mocks.getSystemConfigByKey).not.toHaveBeenCalled();
  });
});

describe('the artefact tool list', () => {
  it('never lists a safety tool, and never holds a safety plan', () => {
    for (const name of ARTEFACT_TOOL_NAMES) expect(SAFETY_TOOLS.has(name)).toBe(false);
    expect(ARTEFACT_TOOL_BLOCKS.get('create_safety_plan')).toBe(false);
    expect([...ARTEFACT_TOOL_NAMES].sort()).toEqual([...ARTEFACT_TOOL_BLOCKS.keys()].sort());
  });
});

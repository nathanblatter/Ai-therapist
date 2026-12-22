// system_config.output_content_guard (audit row 20, ai-therapist-490): off
// unless the row says exactly {"enabled": true}, answered from memory, and
// never read on the path of the question.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ getSystemConfigByKey: vi.fn() }));
vi.mock('../db/config.queries.js', () => ({ getSystemConfigByKey: mocks.getSystemConfigByKey }));

const {
  outputContentGuardOn,
  outputGuardShadowCallsOn,
  outputGuardMayCall,
  registerParticipantScreenStarter,
  startPendingParticipantScreen,
  refreshOutputGuardSwitch,
  startOutputGuardSwitchRefresh,
  _readOutputGuardSwitchInTests,
  _setOutputGuardForTests,
  _setOutputGuardShadowForTests,
  OUTPUT_CONTENT_GUARD_CONFIG_KEY,
  OUTPUT_CONTENT_GUARD_SHADOW_CONFIG_KEY,
  OUTPUT_GUARD_SWITCH_TIMEOUT_MS,
  OUTPUT_GUARD_SWITCH_REFRESH_MS,
  ARTEFACT_TOOL_BLOCKS,
  ARTEFACT_TOOL_NAMES,
  heldToolArguments,
} = await import('./outputGuardSwitch.js');
const { SAFETY_TOOLS } = await import('../services/toolSafety.js');

const readsOf = (key: string) => mocks.getSystemConfigByKey.mock.calls.filter(([k]) => k === key).length;

beforeEach(() => {
  mocks.getSystemConfigByKey.mockReset();
  _readOutputGuardSwitchInTests(true);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  _readOutputGuardSwitchInTests(false);
  _setOutputGuardForTests(null);
  _setOutputGuardShadowForTests(null);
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
    // The first question starts the background read (one read per row; since
    // harness wave 3 the one refresh every safety switch shares) and is
    // answered from memory.
    expect(outputContentGuardOn()).toBe(false);
    expect(readsOf(OUTPUT_CONTENT_GUARD_CONFIG_KEY)).toBe(1);
    expect(readsOf(OUTPUT_CONTENT_GUARD_SHADOW_CONFIG_KEY)).toBe(1);
    const reads = mocks.getSystemConfigByKey.mock.calls.length;
    expect(outputContentGuardOn()).toBe(false);
    expect(outputGuardShadowCallsOn()).toBe(false);
    // Still the same reads: a question never reads on its own path again.
    expect(mocks.getSystemConfigByKey).toHaveBeenCalledTimes(reads);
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
    // One read per row, not two.
    expect(readsOf(OUTPUT_CONTENT_GUARD_CONFIG_KEY)).toBe(1);
    expect(readsOf(OUTPUT_CONTENT_GUARD_SHADOW_CONFIG_KEY)).toBe(1);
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

  it('gates every tool that stores or shows model-written text to the participant', () => {
    expect([...ARTEFACT_TOOL_NAMES].sort()).toEqual([
      'assign_practice',
      'create_custom_worksheet',
      'create_safety_plan',
      'display_session_recap',
      'remember_this',
      'set_session_goal',
      'show_journaling_prompt',
    ]);
  });

  it('what a held call leaves in the transcript is a marker and a hash, never the arguments', () => {
    const marker = heldToolArguments({ title: 'Evening plan', intro: 'the held text' });
    expect(marker).toEqual({ withheld_by: 'output_content_guard', sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(JSON.stringify(marker)).not.toContain('held text');
    // The same arguments hash the same; different ones do not.
    expect(heldToolArguments({ title: 'Evening plan', intro: 'the held text' })).toEqual(marker);
    expect(heldToolArguments({ title: 'Other' }).sha256).not.toBe(marker.sha256);
    // Arguments that cannot be serialised still give a marker.
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    expect(heldToolArguments(loop).withheld_by).toBe('output_content_guard');
  });
});

describe('output_content_guard_shadow: the second switch', () => {
  const rows = (guardOn: unknown, shadowOn: unknown) =>
    mocks.getSystemConfigByKey.mockImplementation(async (key: string) =>
      key === OUTPUT_CONTENT_GUARD_SHADOW_CONFIG_KEY
        ? shadowOn === undefined
          ? null
          : { config_value: { enabled: shadowOn } }
        : guardOn === undefined
          ? null
          : { config_value: { enabled: guardOn } },
    );

  it('is its own row, read with the same reader, and each is independent of the other', async () => {
    expect(OUTPUT_CONTENT_GUARD_SHADOW_CONFIG_KEY).toBe('output_content_guard_shadow');
    rows(false, true);
    await refreshOutputGuardSwitch();
    expect(mocks.getSystemConfigByKey).toHaveBeenCalledWith('output_content_guard_shadow');
    expect(outputContentGuardOn()).toBe(false);
    expect(outputGuardShadowCallsOn()).toBe(true);
    expect(outputGuardMayCall()).toBe(true);

    // The first question above started the background refresh: let it land
    // before the rows change.
    await refreshOutputGuardSwitch();
    rows(true, false);
    await refreshOutputGuardSwitch();
    expect(outputContentGuardOn()).toBe(true);
    expect(outputGuardShadowCallsOn()).toBe(false);
    expect(outputGuardMayCall()).toBe(true);
  });

  it.each([
    ['both rows absent (migration 155 not applied)', undefined, undefined],
    ['both seeded rows', false, false],
    ['a truthy non-boolean', 'true', 1],
  ])('%s: the guard may make no call', async (_label, guardOn, shadowOn) => {
    rows(guardOn, shadowOn);
    await refreshOutputGuardSwitch();
    expect(outputGuardShadowCallsOn()).toBe(false);
    expect(outputGuardMayCall()).toBe(false);
  });

  it('one unreadable row does not change the other, and keeps its own last value', async () => {
    rows(false, true);
    await refreshOutputGuardSwitch();
    mocks.getSystemConfigByKey.mockImplementation(async (key: string) => {
      if (key === OUTPUT_CONTENT_GUARD_SHADOW_CONFIG_KEY) throw new Error('pool exhausted');
      return { config_value: { enabled: true } };
    });
    await refreshOutputGuardSwitch();
    expect(outputContentGuardOn()).toBe(true);
    expect(outputGuardShadowCallsOn()).toBe(true);
  });

  it('never read, or inside an ordinary unit test: off, synchronously', () => {
    mocks.getSystemConfigByKey.mockReturnValue(new Promise(() => {}));
    expect(outputGuardShadowCallsOn()).toBe(false);
    _readOutputGuardSwitchInTests(false);
    expect(outputGuardShadowCallsOn()).toBe(false);
    expect(outputGuardMayCall()).toBe(false);
  });
});

describe('the pending participant-turn screen', () => {
  it('is started through the registry, and forgotten by the function the registration returned', () => {
    const start = vi.fn();
    const forget = registerParticipantScreenStarter('s1', start);
    startPendingParticipantScreen('s1');
    startPendingParticipantScreen('another-session');
    expect(start).toHaveBeenCalledTimes(1);
    forget();
    startPendingParticipantScreen('s1');
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('forgetting an old registration does not remove a newer one for the same session', () => {
    const first = vi.fn();
    const second = vi.fn();
    const forgetFirst = registerParticipantScreenStarter('s2', first);
    const forgetSecond = registerParticipantScreenStarter('s2', second);
    forgetFirst();
    startPendingParticipantScreen('s2');
    expect(second).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
    forgetSecond();
  });

  it('a starter that throws is contained', () => {
    const forget = registerParticipantScreenStarter('s3', () => {
      throw new Error('boom');
    });
    expect(() => startPendingParticipantScreen('s3')).not.toThrow();
    forget();
  });
});

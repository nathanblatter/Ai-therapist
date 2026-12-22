import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { getSystemConfigByKeyMock } = vi.hoisted(() => ({ getSystemConfigByKeyMock: vi.fn() }));
vi.mock('../db/config.queries.js', () => ({ getSystemConfigByKey: getSystemConfigByKeyMock }));

import {
  endSessionGuardStrict,
  END_SESSION_GUARD_STRICT_KEY,
  END_SESSION_GUARD_SWITCH_TIMEOUT_MS,
  _resetEndSessionGuardForTests,
} from './endSessionGuard.js';

beforeEach(() => {
  getSystemConfigByKeyMock.mockReset();
  _resetEndSessionGuardForTests();
});
afterEach(() => vi.useRealTimers());

describe('endSessionGuardStrict (system_config end_session_crisis_guard_strict)', () => {
  it('reads its own key', async () => {
    getSystemConfigByKeyMock.mockResolvedValue(null);
    await endSessionGuardStrict();
    expect(getSystemConfigByKeyMock).toHaveBeenCalledWith('end_session_crisis_guard_strict');
    expect(END_SESSION_GUARD_STRICT_KEY).toBe('end_session_crisis_guard_strict');
  });

  it('is on only for a literal enabled: true, as an object or as JSON text', async () => {
    getSystemConfigByKeyMock.mockResolvedValue({ config_value: { enabled: true } });
    expect(await endSessionGuardStrict()).toBe(true);
    getSystemConfigByKeyMock.mockResolvedValue({ config_value: '{"enabled": true}' });
    expect(await endSessionGuardStrict()).toBe(true);
  });

  it.each([
    ['an absent row', null],
    ['the seeded row', { config_value: { enabled: false } }],
    ['a truthy string', { config_value: { enabled: 'true' } }],
    ['a number', { config_value: { enabled: 1 } }],
    ['a bare true', { config_value: true }],
    ['unparseable text', { config_value: '{enabled' }],
    ['a null value', { config_value: null }],
  ])('is off for %s', async (_what, row) => {
    getSystemConfigByKeyMock.mockResolvedValue(row);
    expect(await endSessionGuardStrict()).toBe(false);
  });

  it('is off when the read fails or does not answer in time, in a process that never read it as on', async () => {
    getSystemConfigByKeyMock.mockRejectedValue(new Error('db down'));
    expect(await endSessionGuardStrict()).toBe(false);

    vi.useFakeTimers();
    getSystemConfigByKeyMock.mockReturnValue(new Promise(() => {}));
    const pending = endSessionGuardStrict();
    await vi.advanceTimersByTimeAsync(END_SESSION_GUARD_SWITCH_TIMEOUT_MS + 10);
    expect(await pending).toBe(false);
  });

  it('stays on through a failed read once it has been read as on, and goes off when a read says so', async () => {
    getSystemConfigByKeyMock.mockResolvedValue({ config_value: { enabled: true } });
    expect(await endSessionGuardStrict()).toBe(true);
    getSystemConfigByKeyMock.mockRejectedValue(new Error('db down'));
    expect(await endSessionGuardStrict()).toBe(true);
    getSystemConfigByKeyMock.mockResolvedValue({ config_value: { enabled: false } });
    expect(await endSessionGuardStrict()).toBe(false);
    getSystemConfigByKeyMock.mockRejectedValue(new Error('db down'));
    expect(await endSessionGuardStrict()).toBe(false);
  });
});

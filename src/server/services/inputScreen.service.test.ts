import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ getSystemConfigByKey: vi.fn(), broadcast: vi.fn() }));
vi.mock('../db/config.queries.js', () => ({ getSystemConfigByKey: mocks.getSystemConfigByKey }));
vi.mock('../utils/adminBroadcast.js', () => ({ broadcastAdminEventForSession: mocks.broadcast }));

const {
  checkinBlockFramingEnabled,
  reportInputScreened,
  CHECKIN_FRAMING_CONFIG_KEY,
  CHECKIN_FRAMING_SWITCH_TIMEOUT_MS,
  INPUT_SCREENED_EVENT,
} = await import('./inputScreen.service.js');

const globals = global as unknown as { io?: unknown };

beforeEach(() => {
  mocks.getSystemConfigByKey.mockReset();
  mocks.broadcast.mockReset().mockResolvedValue(undefined);
  globals.io = { to: () => ({ emit: vi.fn() }) };
});

afterEach(() => {
  delete globals.io;
  vi.useRealTimers();
});

// ai-therapist-489: the framing changes model-read wording, so it is off
// unless the row says exactly {"enabled": true}.
describe('checkinBlockFramingEnabled (fail-safe: anything but a literal true is off)', () => {
  it('reads system_config.checkin_block_framing', async () => {
    mocks.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: true } });
    expect(await checkinBlockFramingEnabled()).toBe(true);
    expect(mocks.getSystemConfigByKey).toHaveBeenCalledWith(CHECKIN_FRAMING_CONFIG_KEY);
    expect(CHECKIN_FRAMING_CONFIG_KEY).toBe('checkin_block_framing');
  });

  it('accepts the value stored as a JSON string', async () => {
    mocks.getSystemConfigByKey.mockResolvedValue({ config_value: '{"enabled": true}' });
    expect(await checkinBlockFramingEnabled()).toBe(true);
  });

  it.each([
    ['no row (migration 145 not applied)', null],
    ['the seeded row', { config_value: { enabled: false } }],
    ['a null value', { config_value: null }],
    ['a truthy non-boolean', { config_value: { enabled: 'true' } }],
    ['the number 1', { config_value: { enabled: 1 } }],
    ['a bare true', { config_value: true }],
    ['malformed JSON', { config_value: '{enabled' }],
    ['an array', { config_value: [true] }],
  ])('%s is off', async (_label, row) => {
    mocks.getSystemConfigByKey.mockResolvedValue(row);
    expect(await checkinBlockFramingEnabled()).toBe(false);
  });

  it('a failed read is off, and never throws', async () => {
    mocks.getSystemConfigByKey.mockRejectedValue(new Error('connection refused'));
    await expect(checkinBlockFramingEnabled()).resolves.toBe(false);
  });

  it('a slow read is off: a session start does not wait on it', async () => {
    vi.useFakeTimers();
    mocks.getSystemConfigByKey.mockReturnValue(new Promise(() => {}));
    const pending = checkinBlockFramingEnabled();
    await vi.advanceTimersByTimeAsync(CHECKIN_FRAMING_SWITCH_TIMEOUT_MS + 1);
    await expect(pending).resolves.toBe(false);
  });
});

describe('reportInputScreened', () => {
  it('raises one staff event naming the session, the source, the field and the reason', () => {
    reportInputScreened('s1', 'checkin', [
      { field: 'topic', reason: 'prompt_structure' },
      { field: 'goal', reason: 'instruction' },
    ]);
    expect(mocks.broadcast).toHaveBeenCalledTimes(1);
    const [, event, payload, sessionId] = mocks.broadcast.mock.calls[0];
    expect(event).toBe(INPUT_SCREENED_EVENT);
    expect(sessionId).toBe('s1');
    expect(payload).toMatchObject({
      sessionId: 's1',
      component: 'input_screen',
      source: 'checkin',
      items: [
        { field: 'topic', reason: 'prompt_structure' },
        { field: 'goal', reason: 'instruction' },
      ],
    });
    // Fields and reasons only: the event has no slot for the participant's text.
    expect(Object.keys(payload as object).sort()).toEqual([
      'at',
      'component',
      'items',
      'message',
      'sessionId',
      'source',
    ]);
  });

  it('says nothing when nothing was dropped', () => {
    reportInputScreened('s1', 'checkin', []);
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });

  it('never throws: no socket server, or a broadcast that fails', async () => {
    delete globals.io;
    expect(() =>
      reportInputScreened('s1', 'regrounding_recap', [{ field: 'recap', reason: 'instruction' }]),
    ).not.toThrow();
    expect(mocks.broadcast).not.toHaveBeenCalled();

    globals.io = { to: () => ({ emit: vi.fn() }) };
    mocks.broadcast.mockRejectedValue(new Error('socket down'));
    expect(() =>
      reportInputScreened('s1', 'regrounding_recap', [{ field: 'recap', reason: 'instruction' }]),
    ).not.toThrow();
    await Promise.resolve();
  });
});

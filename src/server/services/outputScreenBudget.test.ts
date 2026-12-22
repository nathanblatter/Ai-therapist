// The output content guard's own budget of moderation calls (audit row 20):
// caps on screens RUN, no queue, and a back-off on a 429. Pure; no model.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  takeOutputScreenSlot,
  outputScreenBudgetStats,
  _resetOutputScreenBudgetForTests,
  OUTPUT_SCREEN_MAX_IN_FLIGHT,
  OUTPUT_SCREEN_MAX_PER_MINUTE,
  OUTPUT_SCREEN_MAX_PER_SESSION_PER_MINUTE,
  OUTPUT_SCREEN_BACKOFF_MS,
} from './outputScreenBudget.js';

const T0 = Date.parse('2026-12-22T12:00:00Z');

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  _resetOutputScreenBudgetForTests();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Take a slot and give it straight back (a screen that ran and finished). */
function runOne(sessionId: string, at: number, errorKind?: string): boolean {
  const slot = takeOutputScreenSlot(sessionId, at);
  if (slot.ok) slot.release(errorKind);
  return slot.ok;
}

describe('takeOutputScreenSlot', () => {
  it('in flight: at most OUTPUT_SCREEN_MAX_IN_FLIGHT at once; the next is denied, not queued', () => {
    const held = [];
    for (let i = 0; i < OUTPUT_SCREEN_MAX_IN_FLIGHT; i++) held.push(takeOutputScreenSlot(`s${i}`, T0));
    expect(held.every((s) => s.ok)).toBe(true);
    expect(takeOutputScreenSlot('late', T0)).toEqual({ ok: false, reason: 'in_flight_cap' });
    // A slot comes back only when its call settles.
    const first = held[0];
    if (first.ok) first.release();
    expect(takeOutputScreenSlot('late', T0).ok).toBe(true);
    expect(outputScreenBudgetStats()).toMatchObject({ inFlight: OUTPUT_SCREEN_MAX_IN_FLIGHT });
  });

  it('releasing twice gives one slot back, not two', () => {
    const a = takeOutputScreenSlot('a', T0);
    const b = takeOutputScreenSlot('b', T0);
    if (a.ok) {
      a.release();
      a.release();
    }
    expect(outputScreenBudgetStats().inFlight).toBe(b.ok ? OUTPUT_SCREEN_MAX_IN_FLIGHT - 1 : 0);
  });

  it('per session: at most OUTPUT_SCREEN_MAX_PER_SESSION_PER_MINUTE screens RUN in a minute, clean or not', () => {
    let ran = 0;
    for (let i = 0; i < OUTPUT_SCREEN_MAX_PER_SESSION_PER_MINUTE + 5; i++) if (runOne('one', T0 + i * 1000)) ran += 1;
    expect(ran).toBe(OUTPUT_SCREEN_MAX_PER_SESSION_PER_MINUTE);
    expect(outputScreenBudgetStats().dropped.session_rate_cap).toBe(5);
    // Another session is not affected, and the window moves on.
    expect(runOne('two', T0 + 20_000)).toBe(true);
    expect(runOne('one', T0 + 61_000)).toBe(true);
  });

  it('process wide: at most OUTPUT_SCREEN_MAX_PER_MINUTE screens RUN in a minute across all sessions', () => {
    let ran = 0;
    for (let i = 0; i < OUTPUT_SCREEN_MAX_PER_MINUTE + 10; i++) if (runOne(`s${i}`, T0 + i)) ran += 1;
    expect(ran).toBe(OUTPUT_SCREEN_MAX_PER_MINUTE);
    expect(outputScreenBudgetStats().dropped.global_rate_cap).toBe(10);
    expect(outputScreenBudgetStats().run).toBe(OUTPUT_SCREEN_MAX_PER_MINUTE);
    expect(runOne('later', T0 + 60_001)).toBe(true);
  });

  it.each([['rate_limit'], ['quota'], ['overloaded']])(
    'a %s answer: every output screen is dropped for the back-off window, then they run again',
    (kind) => {
      expect(runOne('a', Date.now(), kind)).toBe(true);
      expect(outputScreenBudgetStats().backingOff).toBe(true);
      expect(takeOutputScreenSlot('a')).toEqual({ ok: false, reason: 'rate_limit_backoff' });
      expect(takeOutputScreenSlot('b')).toEqual({ ok: false, reason: 'rate_limit_backoff' });
      vi.setSystemTime(T0 + OUTPUT_SCREEN_BACKOFF_MS - 1);
      expect(takeOutputScreenSlot('b').ok).toBe(false);
      vi.setSystemTime(T0 + OUTPUT_SCREEN_BACKOFF_MS + 1);
      expect(takeOutputScreenSlot('b').ok).toBe(true);
    },
  );

  it.each([['timeout'], ['connection'], ['server_error'], ['other'], [undefined]])(
    'a %s answer is not a rate limit: no back-off',
    (kind) => {
      runOne('a', Date.now(), kind);
      expect(outputScreenBudgetStats().backingOff).toBe(false);
      expect(takeOutputScreenSlot('b').ok).toBe(true);
    },
  );

  it('the caps are small next to a call a minute of conversation needs, and the session cap is under the global one', () => {
    expect(OUTPUT_SCREEN_MAX_IN_FLIGHT).toBeLessThanOrEqual(2);
    expect(OUTPUT_SCREEN_MAX_PER_SESSION_PER_MINUTE).toBeLessThan(OUTPUT_SCREEN_MAX_PER_MINUTE);
    expect(OUTPUT_SCREEN_MAX_PER_MINUTE).toBeLessThanOrEqual(30);
  });
});

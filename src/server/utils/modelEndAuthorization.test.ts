import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  authorizeModelEnd,
  isModelEndAuthorized,
  clearModelEndAuthorization,
  _modelEndGrantCountForTests,
  _resetModelEndStateForTests,
  noteCrisisRaised,
  clearCrisisRaised,
  crisisRaisedRecently,
  STRICT_GRANT_TTL_MS,
  CRISIS_MEMORY_MS,
} from './modelEndAuthorization.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('modelEndAuthorization', () => {
  it('is unauthorized by default', () => {
    expect(isModelEndAuthorized('s-none')).toBe(false);
  });

  it('a grant authorizes exactly one end', () => {
    authorizeModelEnd('s-1');
    expect(isModelEndAuthorized('s-1')).toBe(true);
    expect(isModelEndAuthorized('s-1')).toBe(false);
  });

  it('a grant can be cleared before it is used', () => {
    authorizeModelEnd('s-1b');
    clearModelEndAuthorization('s-1b');
    expect(isModelEndAuthorized('s-1b')).toBe(false);
  });

  it('a grant expires after ten minutes', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-01T10:00:00Z'));
    authorizeModelEnd('s-2');
    vi.setSystemTime(new Date('2026-11-01T10:11:00Z'));
    expect(isModelEndAuthorized('s-2')).toBe(false);
    // Expired entries are dropped on read, not retained.
    expect(_modelEndGrantCountForTests()).toBe(0);
    authorizeModelEnd('s-3');
    vi.setSystemTime(new Date('2026-11-01T10:20:00Z'));
    expect(isModelEndAuthorized('s-3')).toBe(true);
  });
});

// ai-therapist-487: what the strict end_session guard reads.
describe('strict grants and in-memory crisis knowledge', () => {
  afterEach(() => _resetModelEndStateForTests());

  it('a strict grant lasts about a minute, and covers the 75 s grace the server gives the model', () => {
    expect(STRICT_GRANT_TTL_MS).toBeGreaterThanOrEqual(75_000);
    expect(STRICT_GRANT_TTL_MS).toBeLessThanOrEqual(120_000);
    vi.useFakeTimers();
    authorizeModelEnd('g-1');
    vi.advanceTimersByTime(80_000);
    expect(isModelEndAuthorized('g-1', { strict: true })).toBe(true);
    authorizeModelEnd('g-2');
    vi.advanceTimersByTime(STRICT_GRANT_TTL_MS + 1);
    expect(isModelEndAuthorized('g-2', { strict: true })).toBe(false);
  });

  it('the same old grant is still good when not strict, exactly as before', () => {
    vi.useFakeTimers();
    authorizeModelEnd('g-3');
    noteCrisisRaised('g-3');
    vi.advanceTimersByTime(9 * 60 * 1000);
    expect(isModelEndAuthorized('g-3')).toBe(true);
  });

  it('strict: a crisis signal after the grant voids it; a grant after the signal stands', () => {
    vi.useFakeTimers();
    authorizeModelEnd('g-4');
    vi.advanceTimersByTime(1_000);
    noteCrisisRaised('g-4');
    expect(isModelEndAuthorized('g-4', { strict: true })).toBe(false);

    noteCrisisRaised('g-5');
    vi.advanceTimersByTime(1_000);
    authorizeModelEnd('g-5');
    expect(isModelEndAuthorized('g-5', { strict: true })).toBe(true);
  });

  it('strict: a refused grant is consumed like any other', () => {
    vi.useFakeTimers();
    authorizeModelEnd('g-6');
    noteCrisisRaised('g-6', Date.now() + 5);
    expect(isModelEndAuthorized('g-6', { strict: true })).toBe(false);
    expect(isModelEndAuthorized('g-6')).toBe(false);
  });

  it('remembers a crisis signal for a bounded time, per session, until cleared', () => {
    vi.useFakeTimers();
    expect(crisisRaisedRecently('c-1')).toBe(false);
    noteCrisisRaised('c-1');
    expect(crisisRaisedRecently('c-1')).toBe(true);
    expect(crisisRaisedRecently('c-other')).toBe(false);
    vi.advanceTimersByTime(CRISIS_MEMORY_MS + 1);
    expect(crisisRaisedRecently('c-1')).toBe(false);
    noteCrisisRaised('c-2');
    clearCrisisRaised('c-2');
    expect(crisisRaisedRecently('c-2')).toBe(false);
  });
});

// Integrity events whose subject is a database outage are not lost to it
// (harness audit row 12 (iv), row 14 (v)): a refused write is counted at
// once, held in memory, and written when the database answers.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const logMock = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('../utils/logger.js', () => ({ createLogger: () => logMock }));
const loss = vi.hoisted(() => ({ noteSafetyWriteLost: vi.fn() }));
vi.mock('../utils/safetyWriteLoss.js', () => loss);

import {
  HOLD_MAX_EVENTS,
  HOLD_MAX_MS,
  HOLD_RETRY_MS,
  _holdIntegrityEventsInTests,
  _resetHeldIntegrityEventsForTests,
  flushHeldIntegrityEvents,
  heldIntegrityEventCount,
  noteIntegrityEventHeld,
} from './heldIntegrityEvents.js';
import type { IntegrityEventInput } from '../db/sessionIntegrity.queries.js';

const event = (sessionId: string, extra: Record<string, unknown> = {}): IntegrityEventInput => ({
  sessionId,
  kind: 'org_unknown_broadcast',
  reason: 'session_owner_unresolved',
  detail: { event: 'session:crisis-detected', outcome: 'irb_study_fallback', ...extra },
});

let dbUp = true;
const written: IntegrityEventInput[] = [];
const writer = vi.fn(async (input: IntegrityEventInput) => {
  if (!dbUp) return false;
  written.push(input);
  return true;
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  dbUp = true;
  written.length = 0;
  _resetHeldIntegrityEventsForTests();
  _holdIntegrityEventsInTests(true, writer);
});
afterEach(() => {
  _holdIntegrityEventsInTests(false);
  _resetHeldIntegrityEventsForTests();
  vi.useRealTimers();
});

describe('noteIntegrityEventHeld', () => {
  it('a healthy database: written once, at once, as given; nothing held, nothing counted', async () => {
    expect(await noteIntegrityEventHeld(event('s1'))).toBe(true);
    expect(written).toEqual([event('s1')]);
    expect(heldIntegrityEventCount()).toBe(0);
    expect(loss.noteSafetyWriteLost).not.toHaveBeenCalled();
    expect(logMock.error).not.toHaveBeenCalled();
  });

  it('a refused write is counted as a lost safety write AT ONCE and held, not dropped', async () => {
    dbUp = false;
    expect(await noteIntegrityEventHeld(event('s1'))).toBe(false);
    expect(loss.noteSafetyWriteLost).toHaveBeenCalledTimes(1);
    expect(loss.noteSafetyWriteLost).toHaveBeenCalledWith('integrity_event');
    expect(heldIntegrityEventCount()).toBe(1);
    expect(logMock.error).toHaveBeenCalledTimes(1);
    expect(written).toEqual([]);
  });

  it('a writer that throws is a refused write', async () => {
    writer.mockRejectedValueOnce(new Error('connection terminated'));
    expect(await noteIntegrityEventHeld(event('s1'))).toBe(false);
    expect(heldIntegrityEventCount()).toBe(1);
  });

  it('the held event is written when the database recovers, marked late with how long it waited', async () => {
    dbUp = false;
    await noteIntegrityEventHeld(event('s1'));
    // Still refusing at the first retry: kept.
    await vi.advanceTimersByTimeAsync(HOLD_RETRY_MS);
    expect(heldIntegrityEventCount()).toBe(1);
    expect(written).toEqual([]);

    dbUp = true;
    await vi.advanceTimersByTimeAsync(HOLD_RETRY_MS);
    expect(heldIntegrityEventCount()).toBe(0);
    expect(written).toEqual([event('s1', { recorded_late: true, held_ms: 2 * HOLD_RETRY_MS })]);
    // Counted once, at the first failure, not again per retry.
    expect(loss.noteSafetyWriteLost).toHaveBeenCalledTimes(1);
  });

  it('anything that sees the database answer can flush without waiting for the timer', async () => {
    dbUp = false;
    await noteIntegrityEventHeld(event('s1'));
    await noteIntegrityEventHeld(event('s2'));
    dbUp = true;
    await flushHeldIntegrityEvents();
    expect(written.map((w) => w.sessionId)).toEqual(['s1', 's2']);
    expect(heldIntegrityEventCount()).toBe(0);
  });

  it('order is kept: a new event goes behind what is already waiting, and one failure stops the pass', async () => {
    dbUp = false;
    await noteIntegrityEventHeld(event('s1'));
    dbUp = true;
    // The database is back but s1 is still held: s2 must not overtake it.
    await noteIntegrityEventHeld(event('s2'));
    expect(written).toEqual([]);
    expect(heldIntegrityEventCount()).toBe(2);
    writer.mockClear();
    dbUp = false;
    await flushHeldIntegrityEvents();
    expect(writer).toHaveBeenCalledTimes(1);
    expect(heldIntegrityEventCount()).toBe(2);
    dbUp = true;
    await flushHeldIntegrityEvents();
    expect(written.map((w) => w.sessionId)).toEqual(['s1', 's2']);
  });

  it('an event is given up only after HOLD_MAX_MS, loudly', async () => {
    dbUp = false;
    await noteIntegrityEventHeld(event('s1'));
    logMock.error.mockClear();
    vi.setSystemTime(Date.now() + HOLD_MAX_MS + 1);
    dbUp = true;
    await flushHeldIntegrityEvents();
    expect(written).toEqual([]);
    expect(heldIntegrityEventCount()).toBe(0);
    expect(logMock.error).toHaveBeenCalledWith(expect.stringContaining('is LOST'));
  });

  it('the hold is bounded: the oldest goes, loudly, when it is full', async () => {
    dbUp = false;
    for (let i = 0; i < HOLD_MAX_EVENTS + 1; i++) await noteIntegrityEventHeld(event(`s${i}`));
    expect(heldIntegrityEventCount()).toBe(HOLD_MAX_EVENTS);
    expect(logMock.error).toHaveBeenCalledWith(expect.stringContaining('too many unwritten events'));
    dbUp = true;
    await flushHeldIntegrityEvents();
    expect(written[0].sessionId).toBe('s1');
  });

  it('inside a test run nothing is written unless the test asks (like noteIntegrityEvent)', async () => {
    _holdIntegrityEventsInTests(false);
    expect(await noteIntegrityEventHeld(event('s1'))).toBe(false);
    expect(writer).not.toHaveBeenCalled();
    expect(heldIntegrityEventCount()).toBe(0);
    expect(loss.noteSafetyWriteLost).not.toHaveBeenCalled();
  });
});

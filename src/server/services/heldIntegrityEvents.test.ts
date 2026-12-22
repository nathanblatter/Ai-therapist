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
  PARENT_MISSING_MAX_ATTEMPTS,
  _holdIntegrityEventsInTests,
  _resetHeldIntegrityEventsForTests,
  flushHeldIntegrityEvents,
  heldIntegrityEventCount,
  noteIntegrityEventHeld,
} from './heldIntegrityEvents.js';
import type { IntegrityEventInput, IntegrityInsertOutcome } from '../db/sessionIntegrity.queries.js';

const event = (sessionId: string, extra: Record<string, unknown> = {}): IntegrityEventInput => ({
  sessionId,
  kind: 'org_unknown_broadcast',
  reason: 'session_owner_unresolved',
  detail: { event: 'session:crisis-detected', outcome: 'irb_study_fallback', ...extra },
});

let dbUp = true;
const written: IntegrityEventInput[] = [];
/** Sessions the database answers this about, while it is up. */
const refusals = new Map<string, IntegrityInsertOutcome>();
const writer = vi.fn(async (input: IntegrityEventInput): Promise<boolean | IntegrityInsertOutcome> => {
  if (!dbUp) return 'unavailable';
  const refusal = refusals.get(input.sessionId);
  if (refusal) return refusal;
  written.push(input);
  return true;
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  dbUp = true;
  written.length = 0;
  refusals.clear();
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

  const ids = () => written.map((w) => w.sessionId);
  const attempts = (sessionId: string) => writer.mock.calls.filter(([e]) => e.sessionId === sessionId).length;

  it('a new event is always attempted, whatever is held', async () => {
    dbUp = false;
    await noteIntegrityEventHeld(event('s1'));
    dbUp = true;
    expect(await noteIntegrityEventHeld(event('s2'))).toBe(true);
    expect(ids()).toEqual(['s2']);
    expect(heldIntegrityEventCount()).toBe(1);
    await flushHeldIntegrityEvents();
    expect(ids()).toEqual(['s2', 's1']);
  });

  it('transient outage: one attempt a pass, everything kept, everything written on recovery', async () => {
    dbUp = false;
    for (const id of ['s1', 's2', 's3']) await noteIntegrityEventHeld(event(id));
    writer.mockClear();
    await flushHeldIntegrityEvents();
    expect(writer).toHaveBeenCalledTimes(1);
    expect(heldIntegrityEventCount()).toBe(3);
    dbUp = true;
    await flushHeldIntegrityEvents();
    expect(ids().sort()).toEqual(['s1', 's2', 's3']);
    expect(heldIntegrityEventCount()).toBe(0);
    expect(loss.noteSafetyWriteLost).toHaveBeenCalledTimes(3);
  });

  it('an event that keeps failing as if the database were down does not keep the others from being written', async () => {
    dbUp = false;
    await noteIntegrityEventHeld(event('stuck'));
    await noteIntegrityEventHeld(event('s2'));
    dbUp = true;
    refusals.set('stuck', 'unavailable');
    await flushHeldIntegrityEvents(); // ends on 'stuck', which goes to the back
    await flushHeldIntegrityEvents();
    expect(ids()).toEqual(['s2']);
    expect(heldIntegrityEventCount()).toBe(1);
  });

  it('a permanent rejection (kind CHECK before its migration) is counted once, logged and NOT held', async () => {
    refusals.set('s1', 'rejected');
    expect(await noteIntegrityEventHeld(event('s1'))).toBe(false);
    expect(heldIntegrityEventCount()).toBe(0);
    expect(loss.noteSafetyWriteLost).toHaveBeenCalledTimes(1);
    expect(logMock.error).toHaveBeenCalledWith(expect.stringContaining('is refused by this database'));
    await vi.advanceTimersByTimeAsync(10 * HOLD_RETRY_MS);
    expect(attempts('s1')).toBe(1);
  });

  it('a missing session row is tried a bounded number of times, HOLD_RETRY_MS apart, then given up', async () => {
    refusals.set('gone', 'parent_missing');
    await noteIntegrityEventHeld(event('gone'));
    expect(heldIntegrityEventCount()).toBe(1);
    // A burst of flushes does not use the attempts up.
    for (let i = 0; i < 20; i++) await flushHeldIntegrityEvents();
    expect(attempts('gone')).toBe(1);
    // Other events are written meanwhile.
    expect(await noteIntegrityEventHeld(event('s2'))).toBe(true);
    logMock.error.mockClear();
    await vi.advanceTimersByTimeAsync((PARENT_MISSING_MAX_ATTEMPTS - 2) * HOLD_RETRY_MS);
    expect(heldIntegrityEventCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(5 * HOLD_RETRY_MS);
    expect(attempts('gone')).toBe(PARENT_MISSING_MAX_ATTEMPTS);
    expect(heldIntegrityEventCount()).toBe(0);
    expect(logMock.error).toHaveBeenCalledWith(expect.stringContaining('session row was not there'));
    expect(loss.noteSafetyWriteLost).toHaveBeenCalledTimes(1);
  });

  it('a session row that lands shortly: the event is written late', async () => {
    refusals.set('s1', 'parent_missing');
    await noteIntegrityEventHeld(event('s1'));
    refusals.clear();
    await vi.advanceTimersByTimeAsync(HOLD_RETRY_MS);
    expect(written).toEqual([event('s1', { recorded_late: true, held_ms: HOLD_RETRY_MS })]);
  });

  it('mixed queue: one pass drops the refused, keeps the parentless and writes the rest behind them', async () => {
    dbUp = false;
    for (const id of ['refused', 'gone', 's1', 's2']) await noteIntegrityEventHeld(event(id));
    dbUp = true;
    refusals.set('refused', 'rejected').set('gone', 'parent_missing');
    logMock.error.mockClear();
    await flushHeldIntegrityEvents();
    expect(ids()).toEqual(['s1', 's2']);
    expect(heldIntegrityEventCount()).toBe(1);
    expect(logMock.error).toHaveBeenCalledTimes(1);
    expect(logMock.error).toHaveBeenCalledWith(expect.stringMatching(/refused.*is LOST/));
    // Counted at the first attempt of each; not again when one is dropped.
    expect(loss.noteSafetyWriteLost).toHaveBeenCalledTimes(4);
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

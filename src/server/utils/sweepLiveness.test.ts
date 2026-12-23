// Liveness of the background safety sweeps (third audit 4(c), part E N8).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  SWEEPS,
  SWEEP_FAILING_AFTER_TICKS,
  SWEEP_STALLED_AFTER_INTERVALS,
  SWEEP_STALL_FLOOR_MS,
  SWEEP_START_GRACE_MS,
  beginSweepTick,
  requireSweeps,
  sweepLivenessSnapshot,
  sweepProblems,
  sweepReading,
  sweepStarted,
  sweepStopped,
  _resetSweepLivenessForTests,
} from './sweepLiveness.js';

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-22T10:00:00.000Z') });
  _resetSweepLivenessForTests();
});
afterEach(() => {
  vi.useRealTimers();
  _resetSweepLivenessForTests();
});

const pass = (name: (typeof SWEEPS)[number], failed = false): void => {
  const tick = beginSweepTick(name);
  if (failed) tick.fail();
  tick.end();
};

describe('sweep liveness', () => {
  it('covers every sweep the task names, and the limits are 3 intervals and 3 failed passes', () => {
    expect([...SWEEPS].sort()).toEqual(
      [
        'adverse_event_draft_sweep',
        'card_delivery_sweep',
        'message_safety_scan',
        'owed_response_backstop',
        'owed_steer_sweep',
        'page_retry',
        'sideband_gap_watch',
        'switch_refresh',
        'unknown_turn_rescore',
      ].sort(),
    );
    expect(SWEEP_STALLED_AFTER_INTERVALS).toBe(3);
    expect(SWEEP_FAILING_AFTER_TICKS).toBe(3);
  });

  it('a process that neither requires nor starts a sweep says nothing about it (a unit test, a harness child)', () => {
    pass('page_retry', true);
    pass('page_retry', true);
    pass('page_retry', true);
    pass('page_retry', true);
    vi.advanceTimersByTime(24 * 60 * 60_000);
    expect(sweepProblems()).toEqual([]);
    expect(sweepLivenessSnapshot()).toHaveLength(SWEEPS.length);
  });

  it('a sweep that ticks and succeeds is fine, with its last tick and last success on record', () => {
    sweepStarted('page_retry', 180_000);
    vi.advanceTimersByTime(15_000);
    pass('page_retry');
    const r = sweepReading('page_retry');
    expect(r).toMatchObject({ started: true, problem: null, consecutiveFailures: 0, intervalMs: 180_000 });
    expect(r.lastTickAt).toBe('2026-12-22T10:00:15.000Z');
    expect(r.lastOkAt).toBe('2026-12-22T10:00:15.000Z');
  });

  it('STALLED: no pass finished within three intervals, counted from the start for a sweep that never ran', () => {
    sweepStarted('sideband_gap_watch', 10_000);
    vi.advanceTimersByTime(SWEEP_STALL_FLOOR_MS);
    expect(sweepReading('sideband_gap_watch').problem).toBeNull();
    vi.advanceTimersByTime(1);
    expect(sweepReading('sideband_gap_watch')).toMatchObject({
      problem: 'stalled',
      since: '2026-12-22T10:00:00.000Z',
    });
    expect(sweepProblems().map((r) => r.name)).toEqual(['sideband_gap_watch']);
  });

  it('STALLED: a pass that began and never finished (a hang) is not alive, however often the timer fires', () => {
    sweepStarted('message_safety_scan', 180_000);
    pass('message_safety_scan');
    vi.advanceTimersByTime(180_000);
    beginSweepTick('message_safety_scan'); // hangs: end() is never called
    vi.advanceTimersByTime(180_000);
    beginSweepTick('message_safety_scan'); // the timer fired again
    expect(sweepReading('message_safety_scan').problem).toBeNull();
    vi.advanceTimersByTime(180_001);
    const r = sweepReading('message_safety_scan');
    expect(r.problem).toBe('stalled');
    // Since the last pass that finished.
    expect(r.since).toBe('2026-12-22T10:00:00.000Z');
  });

  it('a short interval is not stalled before the floor (a 5 s sweep is not dead after 15 s)', () => {
    sweepStarted('switch_refresh', 5_000);
    vi.advanceTimersByTime(3 * 5_000 + 1);
    expect(sweepReading('switch_refresh').problem).toBeNull();
    vi.advanceTimersByTime(SWEEP_STALL_FLOOR_MS);
    expect(sweepReading('switch_refresh').problem).toBe('stalled');
  });

  it('FAILING: three failed passes in a row, since the first of them; one good pass clears it', () => {
    sweepStarted('unknown_turn_rescore', 180_000);
    pass('unknown_turn_rescore', true);
    vi.advanceTimersByTime(1_000);
    pass('unknown_turn_rescore', true);
    expect(sweepReading('unknown_turn_rescore').problem).toBeNull();
    vi.advanceTimersByTime(1_000);
    pass('unknown_turn_rescore', true);
    expect(sweepReading('unknown_turn_rescore')).toMatchObject({
      problem: 'failing',
      consecutiveFailures: 3,
      since: '2026-12-22T10:00:00.000Z',
    });
    pass('unknown_turn_rescore');
    expect(sweepReading('unknown_turn_rescore')).toMatchObject({ problem: null, consecutiveFailures: 0 });
  });

  it('NOT STARTED: required by the server and never started, after the grace', () => {
    requireSweeps(['sideband_gap_watch', 'owed_steer_sweep']);
    vi.advanceTimersByTime(SWEEP_START_GRACE_MS);
    expect(sweepProblems()).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(sweepProblems().map((r) => [r.name, r.problem])).toEqual([
      ['sideband_gap_watch', 'not_started'],
      ['owed_steer_sweep', 'not_started'],
    ]);
    // Started late: no longer "not started", and judged from its start.
    sweepStarted('sideband_gap_watch', 10_000);
    expect(sweepReading('sideband_gap_watch').problem).toBeNull();
  });

  it('a sweep stopped on purpose is not reported as stalled', () => {
    sweepStarted('sideband_gap_watch', 10_000);
    sweepStopped('sideband_gap_watch');
    vi.advanceTimersByTime(60 * 60_000);
    expect(sweepReading('sideband_gap_watch').problem).toBeNull();
  });

  it('end() counts once', () => {
    sweepStarted('page_retry', 1_000);
    const tick = beginSweepTick('page_retry');
    tick.fail();
    tick.end();
    tick.end();
    tick.end();
    expect(sweepReading('page_retry').consecutiveFailures).toBe(1);
  });
});

// Audit 484 recount 3, row 18 residual 3: "no gap is treated as an unknown
// turn by paging or the unknown-turn code". With sideband_gap_enforcement on,
// a monitoring gap longer than the vendor's replay joins the existing
// unknown-turn read (hasUnresolvedUnknownTurn), which the paging peak and the
// typed hand-off already act on behind unknown_turn_floor. With it off the
// read is exactly what it was: one query, the same arguments, the same answer.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const m = vi.hoisted(() => ({
  hasFlooredUnknownTurn: vi.fn(),
  hasMonitoringGapOnRecord: vi.fn(),
  enforcementOn: vi.fn(() => false),
}));
const logged = vi.hoisted(() => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }));
vi.mock('../utils/logger.js', () => ({ createLogger: () => logged }));
vi.mock('../db/unknownTurns.queries.js', () => ({ hasFlooredUnknownTurn: m.hasFlooredUnknownTurn }));
vi.mock('../db/harnessState.queries.js', () => ({ hasMonitoringGapOnRecord: m.hasMonitoringGapOnRecord }));
vi.mock('./harnessStateSwitches.js', () => ({ sidebandGapEnforcementOn: m.enforcementOn }));

import { hasUnresolvedUnknownTurn, UNKNOWN_TURN_READ_TIMEOUT_MS } from './unknownTurnFloor.js';

const since = new Date('2026-12-22T10:00:00Z');

beforeEach(() => {
  vi.clearAllMocks();
  m.hasFlooredUnknownTurn.mockResolvedValue(false);
  m.hasMonitoringGapOnRecord.mockResolvedValue(false);
  m.enforcementOn.mockReturnValue(false);
});
afterEach(() => vi.useRealTimers());

describe('sideband_gap_enforcement OFF: identical to before', () => {
  it.each([true, false])(
    'the answer is the unknown-turn read alone (%s), and the gap is never read',
    async (floored) => {
      m.hasFlooredUnknownTurn.mockResolvedValue(floored);
      m.hasMonitoringGapOnRecord.mockResolvedValue(true);
      expect(await hasUnresolvedUnknownTurn(['a', 'b'], 7, since)).toBe(floored);
      expect(m.hasFlooredUnknownTurn.mock.calls).toEqual([[['a', 'b'], 7, since]]);
      expect(m.hasMonitoringGapOnRecord).not.toHaveBeenCalled();
    },
  );
});

describe('sideband_gap_enforcement ON: a monitoring gap is an unknown turn nothing can re-score', () => {
  beforeEach(() => m.enforcementOn.mockReturnValue(true));

  it('a gap on record, no unknown turn: unresolved', async () => {
    m.hasMonitoringGapOnRecord.mockResolvedValue(true);
    expect(await hasUnresolvedUnknownTurn(['a'], 7, since)).toBe(true);
    // The same reach as the unknown-turn read: these sessions, or the participant's since then.
    expect(m.hasMonitoringGapOnRecord.mock.calls).toEqual([[['a'], 7, since]]);
  });

  it('a hand-off: unknown turns of the whole chain, gaps of the call handed off only', async () => {
    await hasUnresolvedUnknownTurn(['first', 'call'], null, null, ['call']);
    expect(m.hasFlooredUnknownTurn.mock.calls).toEqual([[['first', 'call'], null, null]]);
    expect(m.hasMonitoringGapOnRecord.mock.calls).toEqual([[['call'], null, null]]);
  });

  it('no gap and no unknown turn: resolved', async () => {
    expect(await hasUnresolvedUnknownTurn(['a'])).toBe(false);
    expect(m.hasMonitoringGapOnRecord.mock.calls).toEqual([[['a'], null, null]]);
  });

  it('an unknown turn alone still answers true', async () => {
    m.hasFlooredUnknownTurn.mockResolvedValue(true);
    expect(await hasUnresolvedUnknownTurn(['a'])).toBe(true);
  });

  it('the gap read fails: unknown, which is unresolved (never "no gap")', async () => {
    m.hasMonitoringGapOnRecord.mockRejectedValue(new Error('db down'));
    expect(await hasUnresolvedUnknownTurn(['a'])).toBe(true);
    expect(logged.error).toHaveBeenCalled();
  });

  it('the gap read never answers: unresolved after the same bound, not later', async () => {
    vi.useFakeTimers();
    m.hasMonitoringGapOnRecord.mockReturnValue(new Promise(() => undefined));
    let answer: boolean | undefined;
    void hasUnresolvedUnknownTurn(['a'], 7, since).then((v) => (answer = v));
    await vi.advanceTimersByTimeAsync(UNKNOWN_TURN_READ_TIMEOUT_MS - 50);
    expect(answer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(100);
    expect(answer).toBe(true);
  });
});

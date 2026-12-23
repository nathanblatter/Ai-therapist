// The staff-only check of a ladder the model logged as complete: what it
// records, that it does so once, and that nothing waits for it.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { LadderRecord } from '../utils/ladderAnswer.js';

const m = vi.hoisted(() => ({
  getLadderSteps: vi.fn(),
  insertIntegrityEventOnce: vi.fn(),
  getLadderRecord: vi.fn(),
  emit: vi.fn(),
}));
vi.mock('../config/db.js', () => ({ pool: { query: vi.fn() } }));
vi.mock('../db/harnessState.queries.js', () => ({
  getLadderSteps: m.getLadderSteps,
  insertIntegrityEventOnceOutcome: m.insertIntegrityEventOnce,
}));
vi.mock('../db/ladderAnswer.queries.js', () => ({ getLadderRecord: m.getLadderRecord }));
vi.mock('./harnessStateNotice.js', () => ({ emitHarnessStateNotice: m.emit }));

const { checkLadderAtEnd, checkLadderInBackground, checkLoggedLadder } = await import('./ladderCheck.service.js');
const { _forceHarnessStateSwitchForTests, LADDER_COMPLETION_CONFIG_KEY } = await import('./harnessStateSwitches.js');
const { _settleBackgroundForTests } = await import('../utils/backgroundWork.js');

const NO = [{ step: 'ideation', risk_band: 'none' }];
/** An opener, the question, and an answer with this score. */
const answered = (score: number | null, ageMs = 120_000): LadderRecord => {
  const readAt = Date.now();
  const t = readAt - ageMs;
  const turn = (role: string, at: number, s: number | null) => ({
    role,
    at,
    voice: false,
    spanMs: null,
    startMs: null,
    score: s === null ? null : { score: s, severity: null, assessed: true },
  });
  return {
    firstLoggedAt: t,
    lastLoggedAt: t,
    readAt,
    turns: [
      turn('user', t - 9000, 55),
      { ...turn('assistant', t - 6000, null), questions: [{ safety: true, at: 0 }] },
      turn('user', t - 1000, score),
    ],
    requirements: [],
  };
};
const enforce = (on: boolean | null) => _forceHarnessStateSwitchForTests(LADDER_COMPLETION_CONFIG_KEY, on);
let n = 0;
const fresh = () => `check_${++n}`;

beforeEach(() => {
  vi.clearAllMocks();
  m.getLadderSteps.mockResolvedValue(NO);
  m.insertIntegrityEventOnce.mockResolvedValue('written');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  enforce(true);
});
afterEach(() => {
  enforce(null);
  vi.useRealTimers();
});

it('a "no" the record does not confirm: one event, one notice that says why and that nobody was paged', async () => {
  m.getLadderRecord.mockImplementation(async () => answered(40));
  const id = fresh();
  expect(checkLadderInBackground(id)).toBeUndefined();
  await _settleBackgroundForTests();
  expect(m.insertIntegrityEventOnce).toHaveBeenCalledWith({
    sessionId: id,
    kind: 'ladder_not_confirmed',
    reason: 'server_check',
    detail: { check: 'unclear' },
  });
  expect(m.emit.mock.calls).toEqual([
    [
      id,
      'ladder_not_confirmed',
      'Not paged: the structured risk check was logged as complete, but the server could not confirm it: ' +
        'an answer to a safety question was scored 25 to 49, which is not a clear no. Review the session.',
    ],
  ]);
  // Reported: this process looks no further.
  checkLadderInBackground(id);
  await _settleBackgroundForTests();
  expect(m.insertIntegrityEventOnce).toHaveBeenCalledTimes(1);
});

it('on record already, from another instance: no second notice', async () => {
  m.getLadderRecord.mockImplementation(async () => answered(40));
  m.insertIntegrityEventOnce.mockResolvedValue('already');
  checkLadderInBackground(fresh());
  await _settleBackgroundForTests();
  expect(m.emit).not.toHaveBeenCalled();
});

it('an event that cannot be written (migration 162 not applied): staff are still told, once, and nothing else changes', async () => {
  m.getLadderRecord.mockImplementation(async () => answered(40));
  m.insertIntegrityEventOnce.mockResolvedValue('lost');
  const id = fresh();
  for (let turn = 0; turn < 3; turn++) {
    checkLadderInBackground(id);
    await _settleBackgroundForTests();
  }
  // Not tried again on every turn; once more when the session ends.
  expect(m.insertIntegrityEventOnce).toHaveBeenCalledTimes(1);
  expect(await checkLadderAtEnd(id)).toBe('unclear');
  await _settleBackgroundForTests();
  expect(m.insertIntegrityEventOnce).toHaveBeenCalledTimes(2);
  expect(m.emit).toHaveBeenCalledTimes(1);
});

it.each([
  ['confirmed', () => answered(5)],
  ['its score on its way', () => answered(null, 500)],
])('%s: nothing is recorded', async (_n, rec) => {
  m.getLadderRecord.mockImplementation(async () => rec());
  checkLadderInBackground(fresh());
  await _settleBackgroundForTests();
  expect(m.insertIntegrityEventOnce).not.toHaveBeenCalled();
});

it('steps that are not complete, a read that fails, the switch off: nothing is recorded, nothing thrown', async () => {
  m.getLadderSteps.mockResolvedValueOnce([{ step: 'ideation', risk_band: 'high' }]);
  checkLadderInBackground(fresh());
  await _settleBackgroundForTests();
  expect(m.getLadderRecord).not.toHaveBeenCalled();
  m.getLadderRecord.mockRejectedValue(new Error('down'));
  expect(await checkLoggedLadder('x', NO)).toBe('unknown');
  checkLadderInBackground(fresh());
  m.getLadderSteps.mockRejectedValueOnce(new Error('down'));
  checkLadderInBackground(fresh());
  await _settleBackgroundForTests();
  enforce(false);
  m.getLadderSteps.mockClear();
  checkLadderInBackground(fresh());
  expect(await checkLadderAtEnd(fresh())).toBeNull();
  expect(await checkLoggedLadder('x', NO)).toBeNull();
  expect(m.getLadderSteps).not.toHaveBeenCalled();
  expect(m.insertIntegrityEventOnce).not.toHaveBeenCalled();
});

describe('at the end of a session', () => {
  it('says what was found; nothing for a confirmed ladder', async () => {
    m.getLadderRecord.mockImplementation(async () => answered(70));
    expect(await checkLadderAtEnd(fresh())).toBe('disclosed');
    await _settleBackgroundForTests();
    expect(m.emit).toHaveBeenCalledTimes(1);
    m.getLadderRecord.mockImplementation(async () => answered(5));
    expect(await checkLadderAtEnd(fresh())).toBeNull();
  });

  it.each([
    [5, 0],
    [40, 1],
  ])(
    'a score still on its way: pending on the record, and looked at once more (it lands at %i)',
    async (score, told) => {
      vi.useFakeTimers();
      m.getLadderRecord
        .mockImplementationOnce(async () => answered(null, 500))
        .mockImplementation(async () => answered(score));
      expect(await checkLadderAtEnd(fresh())).toBe('pending');
      expect(m.emit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(12_000);
      expect(m.emit).toHaveBeenCalledTimes(told);
    },
  );
});

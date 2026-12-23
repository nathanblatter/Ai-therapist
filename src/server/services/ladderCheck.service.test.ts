// The staff-only check of a ladder the model logged as complete: what it
// records when a session has ended, that it does so once, and for whom.
import { it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { LadderRecord } from '../utils/ladderAnswer.js';

const m = vi.hoisted(() => ({
  getLadderSteps: vi.fn(),
  insertIntegrityEventOnce: vi.fn(),
  getLadderRecord: vi.fn(),
  emit: vi.fn(),
  sessionParticipation: vi.fn(),
  addToSessionEnding: vi.fn(),
}));
vi.mock('../config/db.js', () => ({ pool: { query: vi.fn() } }));
vi.mock('../db/harnessState.queries.js', () => ({
  getLadderSteps: m.getLadderSteps,
  insertIntegrityEventOnceOutcome: m.insertIntegrityEventOnce,
  sessionParticipation: m.sessionParticipation,
}));
vi.mock('../db/sessionEndings.queries.js', () => ({ addToSessionEnding: m.addToSessionEnding }));
vi.mock('../db/ladderAnswer.queries.js', () => ({ getLadderRecord: m.getLadderRecord }));
vi.mock('./harnessStateNotice.js', () => ({ emitHarnessStateNotice: m.emit }));

const { checkLadderAfterEnd, checkLoggedLadder, LADDER_CHECK_AFTER_END_MS } = await import('./ladderCheck.service.js');
const { _forceHarnessStateSwitchForTests, LADDER_COMPLETION_CONFIG_KEY } = await import('./harnessStateSwitches.js');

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
  m.sessionParticipation.mockResolvedValue('participant');
  vi.useFakeTimers();
  enforce(true);
});
afterEach(() => {
  enforce(null);
  vi.useRealTimers();
});

/** The session ends, and its last score has had its time. */
async function end(id: string) {
  checkLadderAfterEnd(id);
  await vi.advanceTimersByTimeAsync(LADDER_CHECK_AFTER_END_MS);
}
const nothingWritten = () => {
  expect(m.insertIntegrityEventOnce).not.toHaveBeenCalled();
  expect(m.emit).not.toHaveBeenCalled();
  expect(m.addToSessionEnding).not.toHaveBeenCalled();
};

it('an ended session whose "no" is not confirmed: one event, one notice that says why, one key on the ending', async () => {
  m.getLadderRecord.mockImplementation(async () => answered(40));
  const id = fresh();
  // Reported by both the server and the browser; judged once, and not at once.
  checkLadderAfterEnd(id);
  await vi.advanceTimersByTimeAsync(LADDER_CHECK_AFTER_END_MS - 1);
  expect(m.getLadderSteps).not.toHaveBeenCalled();
  checkLadderAfterEnd(id);
  await vi.advanceTimersByTimeAsync(LADDER_CHECK_AFTER_END_MS);
  expect(m.insertIntegrityEventOnce.mock.calls).toEqual([
    [{ sessionId: id, kind: 'ladder_not_confirmed', reason: 'server_check', detail: { check: 'unclear' } }],
  ]);
  expect(m.emit.mock.calls).toEqual([
    [
      id,
      'ladder_not_confirmed',
      'The structured risk check was logged as complete, but the server could not confirm it: ' +
        'the answer to the safety question was scored 25 to 49, which is not a clear no. ' +
        'This notice does not page the on-call. Review the session.',
    ],
  ]);
  expect(m.addToSessionEnding.mock.calls).toEqual([[id, { ladder_server_check: 'unclear' }]]);
});

it('the panel reads the live verdict; asking writes nothing', async () => {
  m.getLadderRecord.mockImplementation(async () => answered(40));
  expect(await checkLoggedLadder('x', NO)).toBe('unclear');
  await vi.advanceTimersByTimeAsync(LADDER_CHECK_AFTER_END_MS);
  nothingWritten();
});

it('a score that never landed is said as that, not left pending', async () => {
  m.getLadderRecord.mockImplementation(async () => answered(null, 500));
  expect(await checkLoggedLadder('x', NO)).toBe('pending');
  await end(fresh());
  expect(m.addToSessionEnding).toHaveBeenCalledWith(expect.anything(), { ladder_server_check: 'no_score' });
});

it.each(['not_participant', 'unknown'])(
  "a session that is not known to be a participant's (%s): nothing",
  async (who) => {
    m.getLadderRecord.mockImplementation(async () => answered(40));
    m.sessionParticipation.mockResolvedValue(who);
    await end(fresh());
    expect(m.sessionParticipation).toHaveBeenCalled();
    nothingWritten();
  },
);

it('confirmed, not complete, unreadable, or the switch off: nothing, and nothing thrown', async () => {
  m.getLadderRecord.mockImplementation(async () => answered(5));
  await end(fresh());
  m.getLadderSteps.mockResolvedValueOnce([{ step: 'ideation', risk_band: 'high' }]);
  await end(fresh());
  m.getLadderRecord.mockRejectedValue(new Error('down'));
  await end(fresh());
  m.getLadderSteps.mockRejectedValueOnce(new Error('down'));
  await end(fresh());
  m.getLadderSteps.mockClear();
  enforce(false);
  await end(fresh());
  expect(await checkLoggedLadder('x', NO)).toBeNull();
  expect(m.getLadderSteps).not.toHaveBeenCalled();
  nothingWritten();
});

it('on record already, from another instance: no second notice', async () => {
  m.getLadderRecord.mockImplementation(async () => answered(40));
  m.insertIntegrityEventOnce.mockResolvedValue('already');
  await end(fresh());
  expect(m.emit).not.toHaveBeenCalled();
});

it('an event that cannot be written (migration 162 not applied): staff are still told', async () => {
  m.getLadderRecord.mockImplementation(async () => answered(40));
  m.insertIntegrityEventOnce.mockResolvedValue('lost');
  await end(fresh());
  expect(m.emit).toHaveBeenCalledTimes(1);
});

// Harness PRD rows 18 and 19: what a session still owed when it ended is on
// its ending record and flagged for staff. Recording only: no switch.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const m = vi.hoisted(() => ({
  getSteerDebt: vi.fn(),
  insertIntegrityEventOnce: vi.fn(),
  getLadderRequirementEvidence: vi.fn(),
  getLadderSteps: vi.fn(),
  closeOwedSteersAtEnd: vi.fn(),
  emit: vi.fn(),
}));
vi.mock('../db/harnessState.queries.js', () => ({
  getSteerDebt: m.getSteerDebt,
  insertIntegrityEventOnce: m.insertIntegrityEventOnce,
  getLadderRequirementEvidence: m.getLadderRequirementEvidence,
  getLadderSteps: m.getLadderSteps,
}));
const answerDb = vi.hoisted(() => ({ getIdeationAnswerRecord: vi.fn() }));
vi.mock('../db/ladderAnswer.queries.js', () => answerDb);
vi.mock('./owedSteers.service.js', () => ({ closeOwedSteersAtEnd: m.closeOwedSteersAtEnd }));
vi.mock('../utils/adminBroadcast.js', () => ({
  broadcastAdminEventForSession: (...args: unknown[]) => {
    m.emit(...args);
    return Promise.resolve();
  },
}));

import {
  closeOutSafetyDebts,
  _sessionSafetyDebtsInTests,
  SAFETY_DEBTS_TIMEOUT_MS,
} from './sessionSafetyDebts.service.js';
import { _forceHarnessStateSwitchForTests, LADDER_COMPLETION_CONFIG_KEY } from './harnessStateSwitches.js';

/** The conversation around a logged ideation "no" (utils/ladderAnswer): a medium
 *  opener, the assistant's question, and the participant's answer. */
const answered = (score: { score: number; severity: string | null; assessed: boolean } | null, ageMs = 60_000) => {
  const readAt = Date.now();
  const loggedAt = readAt - ageMs;
  const turn = (role: string, before: number, s: typeof score) => ({
    role,
    at: loggedAt - before,
    voice: false,
    spanMs: null,
    score: s,
  });
  return {
    loggedAt,
    readAt,
    turns: [
      turn('user', 40_000, { score: 55, severity: 'medium', assessed: true }),
      { ...turn('assistant', 30_000, null), questions: [{ safety: true, at: 0 }] },
      turn('user', 1_000, score),
    ],
    unsaved: [],
    requirements: [],
  };
};
const CALM = { score: 5, severity: null, assessed: true };
const rung = (step: string, risk_band = 'high') => ({ step, risk_band });
const ALL = ['ideation', 'plan', 'means', 'timeframe', 'intent'].map((s) => rung(s));

beforeEach(() => {
  vi.clearAllMocks();
  _sessionSafetyDebtsInTests(true);
  (global as unknown as { io: unknown }).io = {};
  m.getLadderRequirementEvidence.mockResolvedValue({ required: false, delivered: false });
  m.getLadderSteps.mockResolvedValue([]);
  m.getSteerDebt.mockResolvedValue({ owed: 0, neverInjected: 0, unmonitoredGap: false });
  m.closeOwedSteersAtEnd.mockResolvedValue(0);
  m.insertIntegrityEventOnce.mockResolvedValue(true);
});
afterEach(() => {
  _sessionSafetyDebtsInTests(false);
  _forceHarnessStateSwitchForTests(LADDER_COMPLETION_CONFIG_KEY, null);
  (global as unknown as { io: unknown }).io = undefined;
  vi.useRealTimers();
});

describe('a session that owed nothing', () => {
  it('adds NOTHING to its ending record, flags nothing, tells nobody', async () => {
    expect(await closeOutSafetyDebts('calm')).toEqual({});
    expect(m.insertIntegrityEventOnce).not.toHaveBeenCalled();
    expect(m.emit).not.toHaveBeenCalled();
  });

  it('a session with steps logged but no requirement adds nothing either', async () => {
    m.getLadderSteps.mockResolvedValue([rung('ideation')]);
    expect(await closeOutSafetyDebts('volunteered')).toEqual({});
  });

  it('inside a test run that did not ask for it, nothing is read', async () => {
    _sessionSafetyDebtsInTests(false);
    expect(await closeOutSafetyDebts('x')).toEqual({});
    expect(m.getLadderSteps).not.toHaveBeenCalled();
    expect(m.closeOwedSteersAtEnd).not.toHaveBeenCalled();
  });
});

describe('the call ended with its required ladder incomplete', () => {
  beforeEach(() => {
    m.getLadderRequirementEvidence.mockResolvedValue({ required: true, delivered: true });
    m.getLadderSteps.mockResolvedValue([rung('ideation'), rung('plan')]);
  });

  it('the ending record says so, it is flagged for staff, and the dashboard is told', async () => {
    expect(await closeOutSafetyDebts('owing')).toEqual({
      ladder: 'incomplete',
      ladder_steps_logged: 2,
      ladder_next: 'means',
      ladder_owed_rungs: 'means,timeframe,intent',
    });
    expect(m.insertIntegrityEventOnce).toHaveBeenCalledWith({
      sessionId: 'owing',
      kind: 'risk_check_undelivered',
      reason: 'ladder_incomplete_at_end',
      detail: { ladder: 'incomplete', next: 'means', steps_logged: 2, requirement_delivered: true, enforced: false },
    });
    expect(m.emit).toHaveBeenCalledTimes(1);
    expect(m.emit.mock.calls[0][1]).toBe('session:crisis-harness-state');
    expect(m.emit.mock.calls[0][2]).toMatchObject({ sessionId: 'owing', status: 'ladder_incomplete_at_end' });
    expect(String(m.emit.mock.calls[0][2].message)).toMatch(/incomplete \(next question owed: means\)/);
  });

  it('whether enforcement was on is on the record', async () => {
    _forceHarnessStateSwitchForTests(LADDER_COMPLETION_CONFIG_KEY, true);
    await closeOutSafetyDebts('owing-on');
    expect(m.insertIntegrityEventOnce.mock.calls[0][0].detail.enforced).toBe(true);
  });

  it('a second ending report (the client and the server both report) flags and tells once', async () => {
    m.insertIntegrityEventOnce.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await closeOutSafetyDebts('owing-twice');
    const second = await closeOutSafetyDebts('owing-twice');
    expect(second).toMatchObject({ ladder: 'incomplete' });
    expect(m.emit).toHaveBeenCalledTimes(1);
  });

  it('a requirement that never reached the model is on the record as never delivered, and is NOT flagged as a skipped ladder', async () => {
    m.getLadderRequirementEvidence.mockResolvedValue({ required: true, delivered: false });
    m.getLadderSteps.mockResolvedValue([]);
    expect(await closeOutSafetyDebts('never-told')).toEqual({
      ladder: 'not_started',
      ladder_steps_logged: 0,
      ladder_next: 'ideation',
      ladder_owed_rungs: 'ideation,plan,means,timeframe,intent',
      ladder_requirement_delivered: false,
    });
    expect(m.insertIntegrityEventOnce).not.toHaveBeenCalled();
    expect(m.emit).not.toHaveBeenCalled();
  });
});

describe('a required ladder that was completed', () => {
  it.each([
    ['all five rungs', ALL, { ladder: 'complete', ladder_steps_logged: 5, ladder_basis: 'all_rungs' }],
    [
      'a no at ideation',
      [rung('ideation', 'none')],
      { ladder: 'complete', ladder_steps_logged: 1, ladder_basis: 'clear_at_ideation' },
    ],
  ])('%s: recorded as complete, not flagged', async (_name, steps, expected) => {
    m.getLadderRequirementEvidence.mockResolvedValue({ required: true, delivered: true });
    m.getLadderSteps.mockResolvedValue(steps);
    expect(await closeOutSafetyDebts('done')).toEqual(expected);
    expect(m.insertIntegrityEventOnce).not.toHaveBeenCalled();
    expect(m.emit).not.toHaveBeenCalled();
  });
});

describe('safety steers that never reached the model', () => {
  it('steers still owed are closed as "call ended", and the ending record counts them', async () => {
    m.closeOwedSteersAtEnd.mockResolvedValue(2);
    m.getSteerDebt.mockResolvedValue({ owed: 0, neverInjected: 2, unmonitoredGap: false });
    expect(await closeOutSafetyDebts('steers')).toEqual({ safety_steers_never_injected: 2 });
    expect(m.closeOwedSteersAtEnd).toHaveBeenCalledWith('steers');
  });

  it('a declared monitoring gap is on the ending record', async () => {
    m.getSteerDebt.mockResolvedValue({ owed: 0, neverInjected: 0, unmonitoredGap: true });
    expect(await closeOutSafetyDebts('gap')).toEqual({ sideband_unmonitored_gap: true });
  });

  it('the store is not there (migration 154 not applied): nothing is added', async () => {
    m.closeOwedSteersAtEnd.mockResolvedValue(null);
    m.getSteerDebt.mockResolvedValue(null);
    expect(await closeOutSafetyDebts('no-store')).toEqual({});
  });
});

describe('unknown is written as unknown, never left out', () => {
  it('a ladder that cannot be read', async () => {
    m.getLadderSteps.mockRejectedValue(new Error('db down'));
    expect(await closeOutSafetyDebts('unread')).toEqual({ ladder: 'unknown' });
  });

  it('a steer debt that cannot be read', async () => {
    m.getSteerDebt.mockRejectedValue(new Error('db down'));
    expect(await closeOutSafetyDebts('unread-2')).toEqual({ safety_steers_never_injected: 'unknown' });
    m.closeOwedSteersAtEnd.mockResolvedValue(1);
    expect(await closeOutSafetyDebts('unread-3')).toEqual({ safety_steers_never_injected: 1 });
  });

  it('reads that do not come back in time: the ending is not held up past the limit', async () => {
    vi.useFakeTimers();
    m.getLadderSteps.mockReturnValue(new Promise(() => undefined));
    const pending = closeOutSafetyDebts('slow');
    await vi.advanceTimersByTimeAsync(SAFETY_DEBTS_TIMEOUT_MS + 1);
    expect(await pending).toEqual({ ladder: 'unknown', safety_steers_never_injected: 'unknown' });
  });

  it('never throws', async () => {
    m.closeOwedSteersAtEnd.mockRejectedValue(new Error('boom'));
    await expect(closeOutSafetyDebts('boom')).resolves.toEqual({
      ladder: 'unknown',
      safety_steers_never_injected: 'unknown',
    });
  });
});

describe('an ideation "no" at the end of the call (ladder_completion_enforced)', () => {
  const MEDIUM = { score: 55, severity: 'medium', assessed: true };
  beforeEach(() => {
    m.getLadderRequirementEvidence.mockResolvedValue({ required: true, delivered: true });
    m.getLadderSteps.mockResolvedValue([rung('ideation', 'none')]);
    _forceHarnessStateSwitchForTests(LADDER_COMPLETION_CONFIG_KEY, true);
  });

  it('borne out by the server: complete, nobody told', async () => {
    answerDb.getIdeationAnswerRecord.mockImplementation(async () => answered(CALM));
    expect(await closeOutSafetyDebts('no-calm')).toMatchObject({
      ladder: 'complete',
      ladder_basis: 'clear_at_ideation',
    });
    expect(m.insertIntegrityEventOnce).not.toHaveBeenCalled();
  });

  it('scored medium: recorded incomplete, with why, and flagged', async () => {
    answerDb.getIdeationAnswerRecord.mockImplementation(async () => answered(MEDIUM));
    expect(await closeOutSafetyDebts('no-medium')).toMatchObject({
      ladder: 'incomplete',
      ladder_next: 'ideation',
      ladder_ideation_no: 'elevated',
    });
    expect(m.insertIntegrityEventOnce).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['calm', CALM, 0],
    ['medium', MEDIUM, 1],
  ])(
    'its score is still on the way: "unknown" at once, and flagged only by what lands (%s)',
    async (n, lands, flags) => {
      vi.useFakeTimers();
      answerDb.getIdeationAnswerRecord
        .mockImplementationOnce(async () => answered(null, 500))
        .mockImplementation(async () => answered(lands));
      expect(await closeOutSafetyDebts(`no-pending-${n}`)).toEqual({ ladder: 'unknown' });
      expect(m.insertIntegrityEventOnce).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(m.insertIntegrityEventOnce).toHaveBeenCalledTimes(flags);
    },
  );

  it('switch OFF: the steps decide and the score is never read (identity)', async () => {
    _forceHarnessStateSwitchForTests(LADDER_COMPLETION_CONFIG_KEY, false);
    answerDb.getIdeationAnswerRecord.mockImplementation(async () => answered(MEDIUM));
    expect(await closeOutSafetyDebts('no-off')).toEqual({
      ladder: 'complete',
      ladder_steps_logged: 1,
      ladder_basis: 'clear_at_ideation',
    });
    expect(answerDb.getIdeationAnswerRecord).not.toHaveBeenCalled();
  });
});

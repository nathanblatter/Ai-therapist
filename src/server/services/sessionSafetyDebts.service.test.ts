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
  insertIntegrityEventOnceOutcome: async (e: unknown) =>
    (await m.insertIntegrityEventOnce(e)) ? 'written' : 'already',
  getLadderRequirementEvidence: m.getLadderRequirementEvidence,
  getLadderSteps: m.getLadderSteps,
}));
const recordDb = vi.hoisted(() => ({ getLadderRecord: vi.fn() }));
vi.mock('../db/ladderAnswer.queries.js', () => recordDb);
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

describe('a ladder logged as complete that the server cannot confirm (ladder_completion_enforced)', () => {
  const NO_ANSWER = { firstLoggedAt: 0, lastLoggedAt: 0, readAt: 90_000, turns: [], requirements: [] };
  beforeEach(() => {
    m.getLadderRequirementEvidence.mockResolvedValue({ required: true, delivered: true });
    m.getLadderSteps.mockResolvedValue([rung('ideation', 'none')]);
    recordDb.getLadderRecord.mockReset().mockResolvedValue(NO_ANSWER);
  });
  const COMPLETE = { ladder: 'complete', ladder_steps_logged: 1, ladder_basis: 'clear_at_ideation' };

  it('on: the ladder reads complete as before, and the ending record adds what the check found', async () => {
    _forceHarnessStateSwitchForTests(LADDER_COMPLETION_CONFIG_KEY, true);
    expect(await closeOutSafetyDebts('unconfirmed-on')).toEqual({ ...COMPLETE, ladder_server_check: 'no_answer' });
    expect(m.insertIntegrityEventOnce.mock.calls.map((c) => c[0].kind)).toEqual(['ladder_not_confirmed']);
  });

  it('off: the ending record is what it was', async () => {
    _forceHarnessStateSwitchForTests(LADDER_COMPLETION_CONFIG_KEY, false);
    expect(await closeOutSafetyDebts('unconfirmed-off')).toEqual(COMPLETE);
    expect(recordDb.getLadderRecord).not.toHaveBeenCalled();
    expect(m.insertIntegrityEventOnce).not.toHaveBeenCalled();
  });

  it('a record that never answers holds the ending no longer than before', async () => {
    vi.useFakeTimers();
    _forceHarnessStateSwitchForTests(LADDER_COMPLETION_CONFIG_KEY, true);
    recordDb.getLadderRecord.mockReturnValue(new Promise(() => undefined));
    const facts = closeOutSafetyDebts('unconfirmed-slow');
    await vi.advanceTimersByTimeAsync(700);
    expect(await facts).toEqual({ ...COMPLETE, ladder_server_check: 'unknown' });
  });
});

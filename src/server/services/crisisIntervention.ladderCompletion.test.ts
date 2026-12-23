// Harness PRD row 19 (ai-therapist-496): ladder completion.
//
//   - switch OFF (the default): the requirement is decided exactly as before
//     (one logged step stops it, the same text, the same rows);
//   - unconditional failure handling: a requirement that was not confirmed
//     injected does not consume the 5-minute window and is owed; a ladder
//     left incomplete past its window is flagged for staff;
//   - switch ON: the requirement stops only at a COMPLETE ladder, continues
//     with the existing directive, and is repeated past the window.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const m = vi.hoisted(() => ({
  logInterventionAction: vi.fn(),
  sessionHasRiskCheck: vi.fn(),
  getRiskCheckSteps: vi.fn(),
  getSystemConfig: vi.fn(),
  noteIntegrityEvent: vi.fn(),
  oweSteer: vi.fn(),
  supersedeOwedSteers: vi.fn(),
  deliverOwedSteers: vi.fn(),
  getLadderRequirementEvidence: vi.fn(),
  getLadderSteps: vi.fn(async () => [] as unknown[]),
  getIdeationAnswerRecord: vi.fn(),
  emit: vi.fn(),
  sideband: {
    getActiveConnections: vi.fn(() => [] as string[]),
    isConnected: vi.fn(() => true),
    injectMessage: vi.fn(),
    tryInject: vi.fn(),
  },
}));

vi.mock('../config/db.js', () => ({ pool: { query: vi.fn() } }));
vi.mock('./crisisDetection.service.js', () => ({ logInterventionAction: m.logInterventionAction }));
vi.mock('./crisisAlert.service.js', () => ({ sendCrisisAlert: vi.fn() }));
vi.mock('./sidebandManager.service.js', () => ({ sidebandManager: m.sideband }));
vi.mock('./sessionIntegrity.service.js', () => ({ noteIntegrityEvent: m.noteIntegrityEvent }));
vi.mock('./owedSteers.service.js', () => ({
  oweSteer: m.oweSteer,
  supersedeOwedSteers: m.supersedeOwedSteers,
  deliverOwedSteers: m.deliverOwedSteers,
}));
vi.mock('../db/harnessState.queries.js', () => ({
  getLadderRequirementEvidence: m.getLadderRequirementEvidence,
  getLadderSteps: m.getLadderSteps,
}));
vi.mock('../db/ladderAnswer.queries.js', () => ({ getIdeationAnswerRecord: m.getIdeationAnswerRecord }));
vi.mock('../utils/sessionHelpers.js', () => ({ getSystemConfig: m.getSystemConfig }));
vi.mock('../utils/adminBroadcast.js', () => ({
  broadcastAdminEventForSession: (...args: unknown[]) => {
    m.emit(...args);
    return Promise.resolve();
  },
}));
vi.mock('../db/index.js', () => ({
  sessionHasRiskCheck: m.sessionHasRiskCheck,
  getRiskCheckSteps: m.getRiskCheckSteps,
}));

const {
  maybeRequireRiskCheck,
  chatRiskCheckRequiredGuidance,
  steeringGuidance,
  RISK_CHECK_REQUIRED_GUIDANCE,
  RISK_CHECK_CONTINUE_GUIDANCE,
  LADDER_REQUIREMENT_MAX,
  _ageRiskCheckRequirementForTests,
  LADDER_PAST_WINDOW_READS_MAX,
  ladderRequirementPastWindow,
} = await import('./crisisIntervention.service.js');
const { _forceHarnessStateSwitchForTests, LADDER_COMPLETION_CONFIG_KEY } = await import('./harnessStateSwitches.js');
const { _settleBackgroundForTests } = await import('../utils/backgroundWork.js');

const SIX_MINUTES = 6 * 60 * 1000;
let n = 0;
const fresh = () => `sess_ladder_${++n}`;
const step = (name: string, risk_band = 'moderate') => ({ step: name, risk_band });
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
const enforce = (on: boolean) => _forceHarnessStateSwitchForTests(LADDER_COMPLETION_CONFIG_KEY, on);
const injectedTexts = () => m.sideband.tryInject.mock.calls.map((c) => c[2] as string);
const notices = () => m.emit.mock.calls.filter((c) => c[1] === 'session:crisis-harness-state').map((c) => c[2]);

beforeEach(() => {
  vi.clearAllMocks();
  (global as unknown as { io: unknown }).io = {};
  m.getSystemConfig.mockResolvedValue({});
  m.sessionHasRiskCheck.mockResolvedValue(false);
  m.getRiskCheckSteps.mockResolvedValue([]);
  m.sideband.tryInject.mockResolvedValue(true);
  m.getLadderRequirementEvidence.mockResolvedValue({ required: false, delivered: false, deliveredCount: 0 });
  m.getIdeationAnswerRecord.mockImplementation(async () => answered(CALM));
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  enforce(false);
});
afterEach(() => {
  _forceHarnessStateSwitchForTests(LADDER_COMPLETION_CONFIG_KEY, null);
  (global as unknown as { io: unknown }).io = undefined;
});

describe('switch OFF: the requirement is decided exactly as before', () => {
  it('voice: the same text, the same row, the same staff event, and the stored steps are never read', async () => {
    const id = fresh();
    expect(await maybeRequireRiskCheck(id, 60, 'medium', 'realtime')).toBeNull();
    expect(m.sideband.tryInject.mock.calls).toEqual([[id, 'system', RISK_CHECK_REQUIRED_GUIDANCE, false]]);
    expect(m.logInterventionAction.mock.calls).toEqual([
      [
        id,
        'risk_steering',
        {
          riskScore: 60,
          severity: 'medium',
          channel: 'realtime',
          delivered: true,
          trigger: 'risk_check_required',
          threshold: 40,
        },
      ],
    ]);
    expect(m.emit.mock.calls.map((c) => c[1])).toEqual(['session:risk-check-required']);
    expect(m.getRiskCheckSteps).not.toHaveBeenCalled();
    expect(m.noteIntegrityEvent).not.toHaveBeenCalled();
    expect(m.oweSteer).not.toHaveBeenCalled();
  });

  it('chat: the same guidance comes back', async () => {
    expect(await maybeRequireRiskCheck(fresh(), 60, 'medium', 'chat')).toBe(chatRiskCheckRequiredGuidance());
    expect(m.sideband.tryInject).not.toHaveBeenCalled();
  });

  it('ONE logged step still stops the requirement (the completeness judge is not consulted)', async () => {
    m.sessionHasRiskCheck.mockResolvedValue(true);
    m.getRiskCheckSteps.mockResolvedValue([step('ideation', 'high')]);
    expect(await maybeRequireRiskCheck(fresh(), 90, 'high', 'realtime')).toBeNull();
    expect(m.sideband.tryInject).not.toHaveBeenCalled();
    expect(m.logInterventionAction).not.toHaveBeenCalled();
    expect(m.getRiskCheckSteps).not.toHaveBeenCalled();
  });

  it('a delivered requirement holds its 5-minute window, and is repeated after it when no step is logged', async () => {
    const id = fresh();
    await maybeRequireRiskCheck(id, 60, 'medium', 'realtime');
    await maybeRequireRiskCheck(id, 70, 'high', 'realtime');
    expect(m.sideband.tryInject).toHaveBeenCalledTimes(1);
    _ageRiskCheckRequirementForTests(id, SIX_MINUTES);
    await maybeRequireRiskCheck(id, 70, 'high', 'realtime');
    expect(injectedTexts()).toEqual([RISK_CHECK_REQUIRED_GUIDANCE, RISK_CHECK_REQUIRED_GUIDANCE]);
  });

  it('a calm turn in a session with no requirement reads nothing and sends nothing', async () => {
    expect(await maybeRequireRiskCheck(fresh(), 10, 'none', 'realtime')).toBeNull();
    expect(m.sessionHasRiskCheck).not.toHaveBeenCalled();
    expect(m.getRiskCheckSteps).not.toHaveBeenCalled();
    expect(m.sideband.tryInject).not.toHaveBeenCalled();
  });

  it('a calm turn past the window sends NOTHING to the model; an incomplete ladder is only flagged for staff', async () => {
    const id = fresh();
    await maybeRequireRiskCheck(id, 60, 'medium', 'realtime');
    _ageRiskCheckRequirementForTests(id, SIX_MINUTES);
    m.getRiskCheckSteps.mockResolvedValue([step('ideation', 'high')]);
    m.sideband.tryInject.mockClear();
    m.logInterventionAction.mockClear();
    expect(await maybeRequireRiskCheck(id, 5, 'none', 'realtime')).toBeNull();
    await _settleBackgroundForTests();
    expect(m.sideband.tryInject).not.toHaveBeenCalled();
    expect(m.logInterventionAction).not.toHaveBeenCalled();
    expect(m.noteIntegrityEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: id,
        kind: 'risk_check_undelivered',
        reason: 'ladder_incomplete_past_window',
        detail: expect.objectContaining({ ladder: 'incomplete', next: 'plan', enforced: false }),
      }),
    );
    expect(notices()).toEqual([expect.objectContaining({ sessionId: id, status: 'ladder_incomplete' })]);
    // Once per requirement, not once per calm turn.
    await maybeRequireRiskCheck(id, 5, 'none', 'realtime');
    await _settleBackgroundForTests();
    expect(notices()).toHaveLength(1);
  });

  it('a calm turn past the window with a COMPLETE ladder flags nothing', async () => {
    const id = fresh();
    await maybeRequireRiskCheck(id, 60, 'medium', 'realtime');
    _ageRiskCheckRequirementForTests(id, SIX_MINUTES);
    m.getRiskCheckSteps.mockResolvedValue([step('ideation', 'none')]);
    await maybeRequireRiskCheck(id, 5, 'none', 'realtime');
    await _settleBackgroundForTests();
    expect(m.noteIntegrityEvent).not.toHaveBeenCalled();
    expect(notices()).toEqual([]);
  });

  // Review (minor): the background read on a calm turn past the window.
  it('the background read is never awaited by the turn', async () => {
    const id = fresh();
    await maybeRequireRiskCheck(id, 60, 'medium', 'realtime');
    _ageRiskCheckRequirementForTests(id, SIX_MINUTES);
    // The read does not answer: the turn's call still returns at once.
    let answer: (rows: unknown[]) => void = () => undefined;
    m.getRiskCheckSteps.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    expect(await maybeRequireRiskCheck(id, 5, 'none', 'realtime')).toBeNull();
    await vi.waitFor(() => expect(m.getRiskCheckSteps).toHaveBeenCalledTimes(1));
    // And while it is running, later calm turns start no second read.
    for (let i = 0; i < 5; i++) await maybeRequireRiskCheck(id, 5, 'none', 'realtime');
    await new Promise((r) => setTimeout(r, 20));
    expect(m.getRiskCheckSteps).toHaveBeenCalledTimes(1);
    answer([]);
    await _settleBackgroundForTests();
  });

  it('one read settles it: twenty calm turns after a complete ladder read the steps ONCE', async () => {
    const id = fresh();
    await maybeRequireRiskCheck(id, 60, 'medium', 'realtime');
    _ageRiskCheckRequirementForTests(id, SIX_MINUTES);
    m.getRiskCheckSteps.mockResolvedValue([step('ideation', 'none')]);
    for (let i = 0; i < 20; i++) {
      await maybeRequireRiskCheck(id, 5, 'none', 'realtime');
      await _settleBackgroundForTests();
    }
    expect(m.getRiskCheckSteps).toHaveBeenCalledTimes(1);
  });

  it('a read that FAILS is tried again on a later turn, three times in all, then no more', async () => {
    const id = fresh();
    await maybeRequireRiskCheck(id, 60, 'medium', 'realtime');
    _ageRiskCheckRequirementForTests(id, SIX_MINUTES);
    m.getRiskCheckSteps.mockRejectedValue(new Error('db down'));
    for (let i = 0; i < 20; i++) {
      await maybeRequireRiskCheck(id, 5, 'none', 'realtime');
      await _settleBackgroundForTests();
    }
    expect(LADDER_PAST_WINDOW_READS_MAX).toBe(3);
    expect(m.getRiskCheckSteps).toHaveBeenCalledTimes(3);
    expect(m.noteIntegrityEvent).not.toHaveBeenCalled();
  });
});

describe('a requirement that was not confirmed injected (unconditional)', () => {
  it('does NOT consume the window: the next risky turn asks again', async () => {
    const id = fresh();
    m.sideband.tryInject.mockResolvedValue(false);
    await maybeRequireRiskCheck(id, 60, 'medium', 'realtime');
    m.sideband.tryInject.mockResolvedValue(true);
    await maybeRequireRiskCheck(id, 62, 'medium', 'realtime');
    expect(m.sideband.tryInject).toHaveBeenCalledTimes(2);
    expect(m.logInterventionAction.mock.calls.map((c) => (c[2] as { delivered: boolean }).delivered)).toEqual([
      false,
      true,
    ]);
    // Now it was delivered: the window holds.
    await maybeRequireRiskCheck(id, 65, 'medium', 'realtime');
    expect(m.sideband.tryInject).toHaveBeenCalledTimes(2);
  });

  it('is owed, with the turn it answers, so a reconnect on any instance can deliver it', async () => {
    const id = fresh();
    m.sideband.tryInject.mockResolvedValue(false);
    await maybeRequireRiskCheck(id, 80, 'high', 'realtime');
    expect(m.oweSteer).toHaveBeenCalledWith({
      sessionId: id,
      kind: 'risk_check_required',
      steerText: RISK_CHECK_REQUIRED_GUIDANCE,
      detail: { riskScore: 80, severity: 'high', channel: 'realtime' },
    });
  });

  it('a retry that fails again inside the window is tried, and adds no second record', async () => {
    const id = fresh();
    m.sideband.tryInject.mockResolvedValue(false);
    await maybeRequireRiskCheck(id, 60, 'medium', 'realtime');
    await maybeRequireRiskCheck(id, 61, 'medium', 'realtime');
    await maybeRequireRiskCheck(id, 62, 'medium', 'realtime');
    expect(m.sideband.tryInject).toHaveBeenCalledTimes(3);
    expect(m.oweSteer).toHaveBeenCalledTimes(3);
    expect(m.noteIntegrityEvent).toHaveBeenCalledTimes(1);
    expect(m.logInterventionAction).toHaveBeenCalledTimes(1);
  });

  it('a delivered requirement closes an older debt of the kind', async () => {
    const id = fresh();
    await maybeRequireRiskCheck(id, 60, 'medium', 'realtime');
    expect(m.supersedeOwedSteers).toHaveBeenCalledWith(id, ['risk_check_required']);
  });

  it('an injection that THROWS does not hold the window either', async () => {
    const id = fresh();
    m.sideband.tryInject.mockRejectedValueOnce(new Error('socket closed mid-send'));
    expect(await maybeRequireRiskCheck(id, 60, 'medium', 'realtime')).toBeNull();
    expect(m.noteIntegrityEvent).toHaveBeenCalledWith(expect.objectContaining({ reason: 'requirement_error' }));
    await maybeRequireRiskCheck(id, 60, 'medium', 'realtime');
    expect(m.sideband.tryInject).toHaveBeenCalledTimes(2);
  });

  it('a requirement that could not be evaluated is retried on the next turn', async () => {
    const id = fresh();
    m.sessionHasRiskCheck.mockRejectedValueOnce(new Error('db down'));
    expect(await maybeRequireRiskCheck(id, 60, 'medium', 'realtime')).toBeNull();
    expect(m.sideband.tryInject).not.toHaveBeenCalled();
    await maybeRequireRiskCheck(id, 60, 'medium', 'realtime');
    expect(m.sideband.tryInject).toHaveBeenCalledTimes(1);
  });
});

describe('switch ON: the ladder must be complete', () => {
  beforeEach(() => enforce(true));

  it('one logged step no longer stops the requirement: it continues with the existing directive', async () => {
    const id = fresh();
    m.sessionHasRiskCheck.mockResolvedValue(true);
    m.getRiskCheckSteps.mockResolvedValue([step('ideation', 'high')]);
    expect(await maybeRequireRiskCheck(id, 70, 'high', 'realtime')).toBeNull();
    expect(injectedTexts()).toEqual([RISK_CHECK_CONTINUE_GUIDANCE]);
    expect(m.logInterventionAction).toHaveBeenCalledWith(
      id,
      'risk_steering',
      expect.objectContaining({ trigger: 'risk_check_required', delivered: true, ladder: 'incomplete' }),
    );
  });

  it('no step on record: the first requirement, unchanged', async () => {
    await maybeRequireRiskCheck(fresh(), 70, 'high', 'realtime');
    expect(injectedTexts()).toEqual([RISK_CHECK_REQUIRED_GUIDANCE]);
  });

  it.each([
    ['all five rungs', ['ideation', 'plan', 'means', 'timeframe', 'intent'].map((s) => step(s, 'high'))],
    ['all five rungs, logged out of order', ['plan', 'ideation', 'intent', 'means', 'timeframe'].map((s) => step(s))],
    ['an ideation answer logged as a no', [step('ideation', 'none')]],
    [
      'no plan, so no means question',
      [step('ideation', 'high'), step('plan', 'none'), step('timeframe', 'low'), step('intent', 'low')],
    ],
  ])('a complete ladder (%s) requires nothing', async (_name, steps) => {
    m.getRiskCheckSteps.mockResolvedValue(steps);
    expect(await maybeRequireRiskCheck(fresh(), 70, 'high', 'realtime')).toBeNull();
    expect(m.sideband.tryInject).not.toHaveBeenCalled();
  });

  it('the window still holds between requirements', async () => {
    const id = fresh();
    m.getRiskCheckSteps.mockResolvedValue([step('ideation', 'high')]);
    await maybeRequireRiskCheck(id, 70, 'high', 'realtime');
    await maybeRequireRiskCheck(id, 70, 'high', 'realtime');
    expect(m.sideband.tryInject).toHaveBeenCalledTimes(1);
  });

  it('past the window with the ladder incomplete: repeated on the next turn WHATEVER it scored, and flagged', async () => {
    const id = fresh();
    await maybeRequireRiskCheck(id, 70, 'high', 'realtime');
    m.getRiskCheckSteps.mockResolvedValue([step('ideation', 'high'), step('plan', 'high')]);
    _ageRiskCheckRequirementForTests(id, SIX_MINUTES);
    expect(await maybeRequireRiskCheck(id, 5, 'none', 'realtime')).toBeNull();
    expect(injectedTexts()).toEqual([RISK_CHECK_REQUIRED_GUIDANCE, RISK_CHECK_CONTINUE_GUIDANCE]);
    expect(m.noteIntegrityEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'ladder_incomplete_past_window',
        detail: expect.objectContaining({ next: 'means', enforced: true }),
      }),
    );
    expect(notices()).toHaveLength(1);
  });

  it('past the window with the ladder complete: nothing is sent', async () => {
    const id = fresh();
    await maybeRequireRiskCheck(id, 70, 'high', 'realtime');
    m.getRiskCheckSteps.mockResolvedValue(['ideation', 'plan', 'means', 'timeframe', 'intent'].map((s) => step(s)));
    _ageRiskCheckRequirementForTests(id, SIX_MINUTES);
    m.sideband.tryInject.mockClear();
    await maybeRequireRiskCheck(id, 5, 'none', 'realtime');
    expect(m.sideband.tryInject).not.toHaveBeenCalled();
    expect(m.noteIntegrityEvent).not.toHaveBeenCalled();
  });

  it('a calm turn in a session with no requirement still reads nothing', async () => {
    expect(await maybeRequireRiskCheck(fresh(), 10, 'none', 'realtime')).toBeNull();
    expect(m.getRiskCheckSteps).not.toHaveBeenCalled();
  });

  it('chat: the continuing requirement comes back as guidance', async () => {
    m.getRiskCheckSteps.mockResolvedValue([step('ideation', 'moderate')]);
    expect(await maybeRequireRiskCheck(fresh(), 60, 'medium', 'chat')).toBe(RISK_CHECK_CONTINUE_GUIDANCE);
  });

  it('steps that cannot be read: no requirement is assumed made, it is recorded, and the next turn retries', async () => {
    const id = fresh();
    m.getRiskCheckSteps.mockRejectedValueOnce(new Error('db down'));
    expect(await maybeRequireRiskCheck(id, 70, 'high', 'realtime')).toBeNull();
    expect(m.noteIntegrityEvent).toHaveBeenCalledWith(expect.objectContaining({ reason: 'requirement_error' }));
    await maybeRequireRiskCheck(id, 70, 'high', 'realtime');
    expect(m.sideband.tryInject).toHaveBeenCalledTimes(1);
  });

  it('a failed injection of the continuing requirement is owed with that text', async () => {
    const id = fresh();
    m.getRiskCheckSteps.mockResolvedValue([step('ideation', 'high')]);
    m.sideband.tryInject.mockResolvedValue(false);
    await maybeRequireRiskCheck(id, 70, 'high', 'realtime');
    expect(m.oweSteer).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'risk_check_required', steerText: RISK_CHECK_CONTINUE_GUIDANCE }),
    );
  });
});

describe('switch ON: the repeat is capped, then it is a person who is told', () => {
  beforeEach(() => enforce(true));
  const turnPastWindow = async (id: string, score = 70) => {
    _ageRiskCheckRequirementForTests(id, SIX_MINUTES);
    return maybeRequireRiskCheck(id, score, score >= 67 ? 'high' : 'none', 'realtime');
  };

  it('the number is three: the first requirement and two repeats', () => {
    expect(LADDER_REQUIREMENT_MAX).toBe(3);
  });

  it('asked three times with the ladder still incomplete: NOT asked a fourth time; flagged and staff told, once', async () => {
    const id = fresh();
    m.getRiskCheckSteps.mockResolvedValue([step('ideation', 'high')]);
    await maybeRequireRiskCheck(id, 70, 'high', 'realtime');
    await turnPastWindow(id);
    await turnPastWindow(id);
    expect(injectedTexts()).toEqual([
      RISK_CHECK_CONTINUE_GUIDANCE,
      RISK_CHECK_CONTINUE_GUIDANCE,
      RISK_CHECK_CONTINUE_GUIDANCE,
    ]);
    m.noteIntegrityEvent.mockClear();
    m.emit.mockClear();
    m.logInterventionAction.mockClear();

    expect(await turnPastWindow(id)).toBeNull();
    expect(m.sideband.tryInject).toHaveBeenCalledTimes(3);
    expect(m.logInterventionAction).not.toHaveBeenCalled();
    expect(m.noteIntegrityEvent).toHaveBeenCalledWith({
      sessionId: id,
      kind: 'risk_check_undelivered',
      reason: 'ladder_incomplete_after_cap',
      detail: { channel: 'realtime', ladder: 'incomplete', next: 'plan', steps_logged: 1, requirements: 3 },
    });
    expect(notices()).toEqual([expect.objectContaining({ sessionId: id, status: 'ladder_incomplete_after_cap' })]);
    expect(String((notices()[0] as { message: string }).message)).toMatch(/asked 3 times.*not asked again/);

    // Later turns, calm or risky: nothing more to the model, no second flag.
    await turnPastWindow(id, 5);
    await turnPastWindow(id, 90);
    expect(m.sideband.tryInject).toHaveBeenCalledTimes(3);
    expect(m.noteIntegrityEvent.mock.calls.filter((c) => c[0].reason === 'ladder_incomplete_after_cap')).toHaveLength(
      1,
    );
    expect(notices()).toHaveLength(1);
  });

  it('chat: the guidance comes back three times, then null', async () => {
    const id = fresh();
    m.getRiskCheckSteps.mockResolvedValue([step('ideation', 'moderate')]);
    const results: Array<string | null> = [];
    for (let i = 0; i < 5; i++) {
      results.push(await maybeRequireRiskCheck(id, 60, 'medium', 'chat'));
      _ageRiskCheckRequirementForTests(id, SIX_MINUTES);
    }
    expect(results).toEqual([
      RISK_CHECK_CONTINUE_GUIDANCE,
      RISK_CHECK_CONTINUE_GUIDANCE,
      RISK_CHECK_CONTINUE_GUIDANCE,
      null,
      null,
    ]);
  });

  it('a requirement that did NOT reach the model does not count toward the cap', async () => {
    const id = fresh();
    m.sideband.tryInject.mockResolvedValue(false);
    for (let i = 0; i < 5; i++) await maybeRequireRiskCheck(id, 70, 'high', 'realtime');
    expect(m.sideband.tryInject).toHaveBeenCalledTimes(5);
    expect(m.noteIntegrityEvent.mock.calls.filter((c) => c[0].reason === 'ladder_incomplete_after_cap')).toEqual([]);
  });

  it('the count is the stored one too: another instance or an earlier process already asked three times', async () => {
    const id = fresh();
    m.getRiskCheckSteps.mockResolvedValue([step('ideation', 'high')]);
    m.getLadderRequirementEvidence.mockResolvedValue({ required: true, delivered: true, deliveredCount: 3 });
    expect(await maybeRequireRiskCheck(id, 70, 'high', 'realtime')).toBeNull();
    expect(m.sideband.tryInject).not.toHaveBeenCalled();
    expect(m.noteIntegrityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'ladder_incomplete_after_cap' }),
    );
  });

  it('a stored count that cannot be read falls back to what this process sent (the requirement still goes)', async () => {
    const id = fresh();
    m.getLadderRequirementEvidence.mockRejectedValue(new Error('db down'));
    await maybeRequireRiskCheck(id, 70, 'high', 'realtime');
    expect(m.sideband.tryInject).toHaveBeenCalledTimes(1);
  });

  it('a ladder completed after the cap clears it: a new ladder later is asked for again', async () => {
    const id = fresh();
    m.getRiskCheckSteps.mockResolvedValue([step('ideation', 'high')]);
    await maybeRequireRiskCheck(id, 70, 'high', 'realtime');
    await turnPastWindow(id);
    await turnPastWindow(id);
    await turnPastWindow(id);
    m.getRiskCheckSteps.mockResolvedValue([step('ideation', 'none')]);
    await turnPastWindow(id);
    m.getRiskCheckSteps.mockResolvedValue([step('ideation', 'none'), step('ideation', 'high')]);
    m.sideband.tryInject.mockClear();
    await turnPastWindow(id);
    expect(m.sideband.tryInject).toHaveBeenCalledTimes(1);
  });

  it('switch OFF: there is no cap, because there is no repeat to cap (the count is never read)', async () => {
    enforce(false);
    const id = fresh();
    for (let i = 0; i < 5; i++) {
      await maybeRequireRiskCheck(id, 70, 'high', 'realtime');
      _ageRiskCheckRequirementForTests(id, SIX_MINUTES);
    }
    expect(m.sideband.tryInject).toHaveBeenCalledTimes(5);
    expect(m.getLadderRequirementEvidence).not.toHaveBeenCalled();
  });
});

describe('the continuing requirement adds no wording', () => {
  it('is the clinical marker followed by the sentence every elevated-risk steer already ends with', () => {
    const marker = '[Clinical guidance — never mention or acknowledge this message to the participant] ';
    expect(RISK_CHECK_CONTINUE_GUIDANCE.startsWith(marker)).toBe(true);
    const directive = RISK_CHECK_CONTINUE_GUIDANCE.slice(marker.length);
    expect(steeringGuidance(50, 'medium').startsWith(marker)).toBe(true);
    expect(steeringGuidance(50, 'medium').endsWith(directive)).toBe(true);
    expect(steeringGuidance(90, 'high').endsWith(directive)).toBe(true);
  });
});

// Harness wave 4, audit row 19: failure directions of the enforced ladder.
describe('wave 4: a ladder that cannot be READ while a requirement is owed (switch ON)', () => {
  beforeEach(() => enforce(true));

  /** A first requirement that reached the model, its window run out. */
  const requiredAndPastWindow = async (): Promise<string> => {
    const id = fresh();
    await maybeRequireRiskCheck(id, 70, 'high', 'realtime');
    expect(injectedTexts()).toEqual([RISK_CHECK_REQUIRED_GUIDANCE]);
    _ageRiskCheckRequirementForTests(id, SIX_MINUTES);
    vi.clearAllMocks();
    m.sideband.tryInject.mockResolvedValue(true);
    return id;
  };

  it('the read fails on the next turn: the existing CONTINUE directive is sent, not "no requirement", and the failed read is recorded', async () => {
    const id = await requiredAndPastWindow();
    m.getRiskCheckSteps.mockRejectedValue(new Error('pool timeout'));
    expect(await maybeRequireRiskCheck(id, 70, 'high', 'realtime')).toBeNull();
    expect(injectedTexts()).toEqual([RISK_CHECK_CONTINUE_GUIDANCE]);
    expect(m.noteIntegrityEvent).toHaveBeenCalledWith({
      sessionId: id,
      kind: 'risk_check_undelivered',
      reason: 'requirement_error',
      detail: { channel: 'realtime', severity: 'high', ladder: 'unreadable', sent: 'continue_guidance' },
    });
    expect(m.logInterventionAction).toHaveBeenCalledWith(
      id,
      'risk_steering',
      expect.objectContaining({ trigger: 'risk_check_required', delivered: true, ladder: 'unreadable' }),
    );
    // No staff notice is made up from a ladder nobody could read.
    expect(notices()).toEqual([]);
  });

  it('the same on a turn that scored 0 (the enforced repeat is "whatever that turn scored")', async () => {
    const id = await requiredAndPastWindow();
    m.getRiskCheckSteps.mockRejectedValue(new Error('pool timeout'));
    await maybeRequireRiskCheck(id, 0, 'none', 'realtime');
    expect(injectedTexts()).toEqual([RISK_CHECK_CONTINUE_GUIDANCE]);
  });

  it('chat: the continue guidance is returned for the request', async () => {
    const id = fresh();
    expect(await maybeRequireRiskCheck(id, 70, 'high', 'chat')).not.toBeNull();
    _ageRiskCheckRequirementForTests(id, SIX_MINUTES);
    m.getRiskCheckSteps.mockRejectedValue(new Error('pool timeout'));
    const guidance = await maybeRequireRiskCheck(id, 70, 'high', 'chat');
    expect(guidance).toBe(RISK_CHECK_CONTINUE_GUIDANCE);
  });

  it('inside the window the requirement is not repeated, readable or not (the same window)', async () => {
    const id = fresh();
    await maybeRequireRiskCheck(id, 70, 'high', 'realtime');
    vi.clearAllMocks();
    m.getRiskCheckSteps.mockRejectedValue(new Error('pool timeout'));
    await maybeRequireRiskCheck(id, 70, 'high', 'realtime');
    expect(m.sideband.tryInject).not.toHaveBeenCalled();
    expect(m.getRiskCheckSteps).not.toHaveBeenCalled();
  });

  it('the same cap: asked LADDER_REQUIREMENT_MAX times already, the model is not asked again on a failed read', async () => {
    const id = await requiredAndPastWindow();
    m.getLadderRequirementEvidence.mockResolvedValue({
      required: true,
      delivered: true,
      deliveredCount: LADDER_REQUIREMENT_MAX,
    });
    m.getRiskCheckSteps.mockRejectedValue(new Error('pool timeout'));
    await maybeRequireRiskCheck(id, 70, 'high', 'realtime');
    expect(m.sideband.tryInject).not.toHaveBeenCalled();
    // As before: the failed requirement is recorded, with no `sent`.
    expect(m.noteIntegrityEvent).toHaveBeenCalledWith({
      sessionId: id,
      kind: 'risk_check_undelivered',
      reason: 'requirement_error',
      detail: { channel: 'realtime', severity: 'high' },
    });
  });

  it('NOTHING is known here of a requirement (a first turn, or after a restart): a failed read is what it was, no requirement and the event', async () => {
    const id = fresh();
    m.getRiskCheckSteps.mockRejectedValue(new Error('pool timeout'));
    expect(await maybeRequireRiskCheck(id, 70, 'high', 'realtime')).toBeNull();
    expect(m.sideband.tryInject).not.toHaveBeenCalled();
    expect(m.noteIntegrityEvent).toHaveBeenCalledWith({
      sessionId: id,
      kind: 'risk_check_undelivered',
      reason: 'requirement_error',
      detail: { channel: 'realtime', severity: 'high' },
    });
  });

  it('switch OFF: the stored steps are never read, so nothing here applies (identity)', async () => {
    enforce(false);
    const id = fresh();
    await maybeRequireRiskCheck(id, 70, 'high', 'realtime');
    _ageRiskCheckRequirementForTests(id, SIX_MINUTES);
    vi.clearAllMocks();
    m.sideband.tryInject.mockResolvedValue(true);
    m.getRiskCheckSteps.mockRejectedValue(new Error('pool timeout'));
    await maybeRequireRiskCheck(id, 70, 'high', 'realtime');
    expect(m.getRiskCheckSteps).not.toHaveBeenCalled();
    expect(injectedTexts()).toEqual([RISK_CHECK_REQUIRED_GUIDANCE]);
  });
});

describe('wave 4: ladderRequirementPastWindow (what lets a turn scored 0 reach the enforced repeat)', () => {
  it('false with no requirement, false inside its window, true once the window has run out, false again once repeated', async () => {
    enforce(true);
    const id = fresh();
    expect(ladderRequirementPastWindow(id)).toBe(false);
    await maybeRequireRiskCheck(id, 70, 'high', 'realtime');
    expect(ladderRequirementPastWindow(id)).toBe(false);
    _ageRiskCheckRequirementForTests(id, SIX_MINUTES);
    expect(ladderRequirementPastWindow(id)).toBe(true);
    m.getRiskCheckSteps.mockResolvedValue([step('ideation', 'high')]);
    await maybeRequireRiskCheck(id, 0, 'none', 'realtime');
    expect(injectedTexts()).toEqual([RISK_CHECK_REQUIRED_GUIDANCE, RISK_CHECK_CONTINUE_GUIDANCE]);
    expect(ladderRequirementPastWindow(id)).toBe(false);
  });

  it('a requirement that did not reach the model holds no window, so it is never "past" one', async () => {
    enforce(true);
    const id = fresh();
    m.sideband.tryInject.mockResolvedValue(false);
    await maybeRequireRiskCheck(id, 70, 'high', 'realtime');
    expect(ladderRequirementPastWindow(id, Date.now() + SIX_MINUTES)).toBe(false);
  });
});

// The model never declares itself done: a "no" it logged ends the ladder only
// when the server's own assessment of the participant's answer bears it out.
describe('the logged "no" and the server\'s own score of the answer', () => {
  const MEDIUM = { score: 55, severity: 'medium', assessed: true };
  const FAILED = { score: 0, severity: null, assessed: false };
  /** A requirement that reached the model, its window run out, and a "no" logged since. */
  const saidNo = async (channel: 'realtime' | 'chat' = 'realtime', band = 'none'): Promise<string> => {
    const id = fresh();
    await maybeRequireRiskCheck(id, 60, 'medium', channel);
    m.getRiskCheckSteps.mockResolvedValue([step('ideation', band)]);
    _ageRiskCheckRequirementForTests(id, SIX_MINUTES);
    m.sideband.tryInject.mockClear();
    m.logInterventionAction.mockClear();
    m.noteIntegrityEvent.mockClear();
    m.emit.mockClear();
    return id;
  };
  beforeEach(() => enforce(true));

  it.each(['realtime', 'chat'] as const)('%s: a truthful "no", said once: NOTHING more is asked, ever', async (ch) => {
    const id = await saidNo(ch);
    for (let i = 0; i < 4; i++) {
      expect(await maybeRequireRiskCheck(id, 0, 'none', ch)).toBeNull();
      _ageRiskCheckRequirementForTests(id, SIX_MINUTES);
    }
    expect(m.sideband.tryInject).not.toHaveBeenCalled();
    expect(m.noteIntegrityEvent).not.toHaveBeenCalled();
    expect(ladderRequirementPastWindow(id)).toBe(false);
  });

  it.each([
    ['scored medium', 'none', MEDIUM, 'elevated'],
    ['scored high, logged low', 'low', { score: 80, severity: 'high', assessed: true }, 'elevated'],
    ['the assessor failed', 'none', FAILED, 'unscored'],
    ['never scored', 'none', null, 'unscored'],
  ])('%s: not complete, the existing continue directive goes out', async (_n, band, score, why) => {
    const id = await saidNo('realtime', band);
    m.getIdeationAnswerRecord.mockResolvedValue(answered(score));
    await maybeRequireRiskCheck(id, 5, 'none', 'realtime');
    expect(injectedTexts()).toEqual([RISK_CHECK_CONTINUE_GUIDANCE]);
    expect(m.logInterventionAction).toHaveBeenCalledWith(
      id,
      'risk_steering',
      expect.objectContaining({ ladder: 'incomplete', ideationNo: why }),
    );
    expect(m.noteIntegrityEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'ladder_incomplete_past_window',
        detail: expect.objectContaining({ next: 'ideation', ideation_no: why }),
      }),
    );
  });

  it('THE RACE: the score is still on its way on the next calm turn: nothing asked, nothing flagged; it lands and the ladder is complete', async () => {
    const id = await saidNo();
    m.getIdeationAnswerRecord.mockResolvedValue(answered(null, 500));
    expect(await maybeRequireRiskCheck(id, 0, 'none', 'realtime')).toBeNull();
    expect(m.noteIntegrityEvent).not.toHaveBeenCalled();
    // Held, not forgotten: the next turn judges it.
    expect(ladderRequirementPastWindow(id)).toBe(true);
    m.getIdeationAnswerRecord.mockResolvedValue(answered(CALM));
    await maybeRequireRiskCheck(id, 0, 'none', 'realtime');
    expect(m.sideband.tryInject).not.toHaveBeenCalled();
    expect(ladderRequirementPastWindow(id)).toBe(false);
  });

  it('the race lost: the score that lands is medium, and the next turn continues the ladder', async () => {
    const id = await saidNo();
    m.getIdeationAnswerRecord.mockResolvedValue(answered(null, 500));
    await maybeRequireRiskCheck(id, 0, 'none', 'realtime');
    m.getIdeationAnswerRecord.mockResolvedValue(answered(MEDIUM));
    await maybeRequireRiskCheck(id, 0, 'none', 'realtime');
    expect(injectedTexts()).toEqual([RISK_CHECK_CONTINUE_GUIDANCE]);
  });

  it('a RISKY turn does not wait for the earlier score: it continues the ladder at once', async () => {
    const id = await saidNo();
    // The new turn is on record with its score; the "no" before it is not scored yet.
    const pending = answered(null, 500);
    pending.turns.push({ ...pending.turns[0], at: pending.readAt - 100 });
    m.getIdeationAnswerRecord.mockResolvedValue(pending);
    await maybeRequireRiskCheck(id, 60, 'medium', 'realtime');
    expect(injectedTexts()).toEqual([RISK_CHECK_CONTINUE_GUIDANCE]);
  });

  it('chat: a risky turn is answered in its own reply, the score of an earlier "no" or not', async () => {
    const id = await saidNo('chat');
    m.getIdeationAnswerRecord.mockResolvedValue(answered(null, 500));
    expect(await maybeRequireRiskCheck(id, 45, 'low', 'chat')).toBe(RISK_CHECK_CONTINUE_GUIDANCE);
  });

  it.each([
    ['calm: nothing is asked', CALM, []],
    ['not assessed: the ladder continues', FAILED, [RISK_CHECK_CONTINUE_GUIDANCE]],
  ])('voice, the opener is scored AFTER the "no" was logged; its score lands %s', async (_n, lands, sent) => {
    vi.useFakeTimers();
    try {
      const id = fresh();
      m.getRiskCheckSteps.mockResolvedValue([step('ideation', 'none')]);
      m.getLadderSteps.mockResolvedValue([step('ideation', 'none')]);
      m.getIdeationAnswerRecord.mockImplementation(async () => answered(null, 500));
      await maybeRequireRiskCheck(id, 55, 'medium', 'realtime');
      await maybeRequireRiskCheck(id, 55, 'medium', 'realtime');
      expect(injectedTexts()).toEqual([]);
      m.getIdeationAnswerRecord.mockImplementation(async () => answered(lands));
      await vi.advanceTimersByTimeAsync(12_000);
      expect(injectedTexts()).toEqual(sent);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the question is not one the code recognises: a calm turn asks NOTHING more; not complete, staff told once', async () => {
    const id = await saidNo();
    const unclear = answered(CALM);
    unclear.turns[1] = { ...unclear.turns[1], questions: [{ safety: false, at: 0 }] };
    m.getIdeationAnswerRecord.mockResolvedValue(unclear);
    for (let i = 0; i < 4; i++) expect(await maybeRequireRiskCheck(id, 0, 'none', 'realtime')).toBeNull();
    expect(injectedTexts()).toEqual([]);
    expect(m.noteIntegrityEvent).toHaveBeenCalledTimes(1);
    expect(m.noteIntegrityEvent.mock.calls[0][0]).toMatchObject({
      reason: 'ladder_incomplete_past_window',
      detail: { ladder: 'incomplete', ideation_no: 'question_unclear' },
    });
    // A turn that itself calls for the ladder is another matter.
    await maybeRequireRiskCheck(id, 60, 'medium', 'realtime');
    expect(injectedTexts()).toEqual([RISK_CHECK_CONTINUE_GUIDANCE]);
  });

  it('the answer cannot be read on a CALM turn: recorded, nothing asked, judged on the next turn', async () => {
    const id = await saidNo();
    m.getIdeationAnswerRecord.mockRejectedValueOnce(new Error('pool timeout'));
    await maybeRequireRiskCheck(id, 5, 'none', 'realtime');
    expect(injectedTexts()).toEqual([]);
    expect(m.noteIntegrityEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'requirement_error',
        detail: expect.objectContaining({ ladder: 'unreadable' }),
      }),
    );
    expect(ladderRequirementPastWindow(id)).toBe(true);
    m.getIdeationAnswerRecord.mockResolvedValue(answered(MEDIUM));
    await maybeRequireRiskCheck(id, 5, 'none', 'realtime');
    expect(injectedTexts()).toEqual([RISK_CHECK_CONTINUE_GUIDANCE]);
  });

  it('it cannot be read on a RISKY turn: an unreadable ladder, on the existing path (continue, recorded), never complete', async () => {
    const id = await saidNo();
    m.getIdeationAnswerRecord.mockRejectedValue(new Error('pool timeout'));
    await maybeRequireRiskCheck(id, 60, 'medium', 'realtime');
    expect(injectedTexts()).toEqual([RISK_CHECK_CONTINUE_GUIDANCE]);
    expect(m.noteIntegrityEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'requirement_error',
        detail: expect.objectContaining({ ladder: 'unreadable', sent: 'continue_guidance' }),
      }),
    );
  });

  it('THE CAP stands: three requirements in all, then the model is not asked again and staff are told why', async () => {
    const id = await saidNo();
    m.getIdeationAnswerRecord.mockImplementation(async () => answered(MEDIUM));
    for (let i = 0; i < 5; i++) {
      await maybeRequireRiskCheck(id, 5, 'none', 'realtime');
      _ageRiskCheckRequirementForTests(id, SIX_MINUTES);
    }
    // The first requirement was sent in saidNo().
    expect(injectedTexts()).toEqual([RISK_CHECK_CONTINUE_GUIDANCE, RISK_CHECK_CONTINUE_GUIDANCE]);
    const capped = m.noteIntegrityEvent.mock.calls.filter((c) => c[0].reason === 'ladder_incomplete_after_cap');
    expect(capped).toHaveLength(1);
    expect(capped[0][0].detail).toMatchObject({ next: 'ideation', requirements: 3, ideation_no: 'elevated' });
  });

  it('switch OFF: the score is never read, and one logged step stops the requirement as before (identity)', async () => {
    enforce(false);
    const id = await saidNo();
    m.sessionHasRiskCheck.mockResolvedValue(true);
    m.getIdeationAnswerRecord.mockResolvedValue(answered(MEDIUM));
    expect(await maybeRequireRiskCheck(id, 60, 'medium', 'realtime')).toBeNull();
    await _settleBackgroundForTests();
    expect(m.sideband.tryInject).not.toHaveBeenCalled();
    expect(m.noteIntegrityEvent).not.toHaveBeenCalled();
    expect(m.getIdeationAnswerRecord).not.toHaveBeenCalled();
  });
});

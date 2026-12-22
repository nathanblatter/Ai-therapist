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
vi.mock('../db/harnessState.queries.js', () => ({ getLadderRequirementEvidence: m.getLadderRequirementEvidence }));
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
} = await import('./crisisIntervention.service.js');
const { _forceHarnessStateSwitchForTests, LADDER_COMPLETION_CONFIG_KEY } = await import('./harnessStateSwitches.js');
const { _settleBackgroundForTests } = await import('../utils/backgroundWork.js');

const SIX_MINUTES = 6 * 60 * 1000;
let n = 0;
const fresh = () => `sess_ladder_${++n}`;
const step = (name: string, risk_band = 'moderate') => ({ step: name, risk_band });
const enforce = (on: boolean) => _forceHarnessStateSwitchForTests(LADDER_COMPLETION_CONFIG_KEY, on);
const injectedTexts = () => m.sideband.tryInject.mock.calls.map((c) => c[2] as string);
const notices = () => m.emit.mock.calls.filter((c) => c[1] === 'session:page-decision').map((c) => c[2]);

beforeEach(() => {
  vi.clearAllMocks();
  (global as unknown as { io: unknown }).io = {};
  m.getSystemConfig.mockResolvedValue({});
  m.sessionHasRiskCheck.mockResolvedValue(false);
  m.getRiskCheckSteps.mockResolvedValue([]);
  m.sideband.tryInject.mockResolvedValue(true);
  m.getLadderRequirementEvidence.mockResolvedValue({ required: false, delivered: false, deliveredCount: 0 });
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
    expect(notices()).toEqual([
      expect.objectContaining({ sessionId: id, kind: 'ladder_incomplete', outcome: 'no_page' }),
    ]);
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
    expect(notices()).toEqual([
      expect.objectContaining({ sessionId: id, kind: 'ladder_incomplete', outcome: 'no_page' }),
    ]);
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

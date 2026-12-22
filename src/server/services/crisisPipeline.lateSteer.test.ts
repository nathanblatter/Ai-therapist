// Review of PR #196, F1 to F4: what a RESUMED response may say to the model,
// end to end. The pipeline, the high-risk response, the risk steer, the held
// steers and the service that resumes a response are all REAL here; only the
// database, the scorer, the sideband and the pager are replaced.
//
// The one rule: a resumed pass never ORIGINATES a steer more than 60 s after
// its turn. A steer asked for in time and not injected is the owed-steer
// mechanism's to deliver; nothing else steers late.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const m = vi.hoisted(() => ({
  pagerBlanked: false,
  analyzeMessageRisk: vi.fn(),
  flagSessionCrisis: vi.fn(),
  logInterventionAction: vi.fn(),
  poolQuery: vi.fn(async (..._args: unknown[]) => ({ rows: [], rowCount: 1 })),
  broadcast: vi.fn(async (..._args: unknown[]) => undefined),
  pageHighRisk: vi.fn(async (..._args: unknown[]) => ({ outcome: 'paged' })),
  reportUnrecordedCrisisRecord: vi.fn(),
  enqueueWorkItem: vi.fn(async (..._args: unknown[]) => null),
  emitHarnessStateNotice: vi.fn(),
  writeIntegrityEvent: vi.fn(async (..._args: unknown[]): Promise<string> => 'written'),
  getSteerDebtSince: vi.fn(),
  db: {
    touchResponseAct: vi.fn(async () => true),
    claimResponseActFor: vi.fn(async (..._args: unknown[]): Promise<unknown> => null),
    claimResponseActs: vi.fn(async (..._args: unknown[]): Promise<unknown[]> => []),
    claimResponseAbandons: vi.fn(async (..._args: unknown[]): Promise<unknown[]> => []),
    finishResponseAct: vi.fn(async (..._args: unknown[]) => true),
    finishResponseActWithoutSteer: vi.fn(async (..._args: unknown[]) => true),
    withdrawResponseAct: vi.fn(async (..._args: unknown[]) => true),
    getResponseRecord: vi.fn(),
    sessionUnflaggedSince: vi.fn(async (..._args: unknown[]) => false),
    turnAlertedBeforeUnflag: vi.fn(async (..._args: unknown[]) => false),
    protocolNeverInjectedEventOnRecord: vi.fn(async (..._args: unknown[]) => false),
    getTurnForRescore: vi.fn(),
  },
  sideband: {
    getActiveConnections: vi.fn((): string[] => []),
    isConnected: vi.fn((..._args: unknown[]) => true),
    injectMessage: vi.fn(async (..._args: unknown[]) => undefined),
    tryInject: vi.fn(async (..._args: unknown[]) => true),
    headsUpEligible: vi.fn(() => false),
    participantLastSpokeAt: vi.fn(() => null),
  },
}));

vi.mock('../config/db.js', () => ({ pool: { query: m.poolQuery } }));
vi.mock('./crisisDetection.service.js', () => ({
  analyzeMessageRisk: m.analyzeMessageRisk,
  flagSessionCrisis: m.flagSessionCrisis,
  logInterventionAction: m.logInterventionAction,
}));
vi.mock('./sidebandManager.service.js', () => ({ sidebandManager: m.sideband }));
vi.mock('../utils/adminBroadcast.js', () => ({
  broadcastAdminEventForSession: m.broadcast,
  therapistRoom: (id: number) => `therapist:${id}`,
  caseworkerRoom: (id: number) => `caseworker:${id}`,
  researcherRoomForOrg: async (id: number) => `org:${id}`,
}));
vi.mock('../utils/sessionAutoTerminate.js', () => ({
  liftLimitForCrisis: vi.fn(() => ({ lifted: false, previousLimitMinutes: null, ceilingMinutes: 60 })),
}));
vi.mock('../utils/sessionHelpers.js', () => ({
  getSystemConfig: vi.fn(async () => ({})),
  resolveVendorCeilingMinutes: vi.fn(async () => 60),
}));
vi.mock('../db/index.js', () => ({
  getRecentSessionMessages: vi.fn(async () => []),
  getSessionCrisisState: vi.fn(async () => ({ crisis_flagged: false, crisis_severity: null, crisis_risk_score: null })),
  getSessionHighFlagSubjects: vi.fn(async () => []),
  getSessionFlagEscalations: vi.fn(async () => []),
  isDemoAccountSession: vi.fn(async () => false),
  isSandboxAccountSession: vi.fn(async () => false),
  getSessionAccessInfo: vi.fn(async () => ({ status: 'active', user_id: 42, session_type: 'voice' })),
  getSessionCheckin: vi.fn(async () => null),
  sessionHasRiskCheck: vi.fn(async () => true),
  getRiskCheckSteps: vi.fn(async () => []),
  recordRecoveryDisclosure: vi.fn(async () => ({ recorded: false, eventId: null, stampedScore: null })),
  incidentHasCrisisAdverseEvent: vi.fn(async () => false),
  getTherapistIdsForClient: vi.fn(async () => []),
  getCaseworkerIdsForClient: vi.fn(async () => []),
}));
vi.mock('../db/unknownTurns.queries.js', () => m.db);
vi.mock('../db/harnessState.queries.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db/harnessState.queries.js')>()),
  getSteerDebtSince: m.getSteerDebtSince,
}));
vi.mock('../db/sessionIntegrity.queries.js', () => ({
  insertIntegrityEventOutcome: m.writeIntegrityEvent,
  insertIntegrityEvent: async (e: unknown) => (await m.writeIntegrityEvent(e)) === 'written',
}));
vi.mock('./harnessStateNotice.js', () => ({ emitHarnessStateNotice: m.emitHarnessStateNotice }));
vi.mock('./workQueue.service.js', () => ({ enqueueWorkItem: m.enqueueWorkItem }));
vi.mock('./crisisPaging.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./crisisPaging.service.js')>()),
  pageHighRisk: m.pageHighRisk,
  retryCrisisRecord: vi.fn(),
  reportUnrecordedCrisisRecord: m.reportUnrecordedCrisisRecord,
}));
vi.mock('./adverseEvent.service.js', () => ({ draftAdverseEventFromCrisis: vi.fn(async () => 1) }));
vi.mock('../utils/pagerBlankedProcess.js', () => ({ isPagerBlankedHarnessProcess: () => m.pagerBlanked }));
vi.mock('./shadowRiskScorer.service.js', () => ({ shadowScoreTurn: vi.fn() }));

const { runCrisisPipeline, RESUMED_STEER_MAX_AGE_S, _resetEarlyPageStateForTests, _trackResponsesInTests } =
  await import('./crisisPipeline.service.js');
const { SAFETY_PROTOCOL_GUIDANCE, clearSteeringState, deliverPendingSteer } = await import(
  './crisisIntervention.service.js'
);
const {
  completeOwedResponses,
  completeResponseNow,
  PROTOCOL_CALL_ENDED_NOTICE,
  PROTOCOL_TOO_LATE_NOTICE,
  STEER_TOO_LATE_NOTICE,
  _resetRescoreStateForTests,
  _scheduleRescoresInTests,
} = await import('./unknownTurnRescore.service.js');
const { _resetHighRiskResponseMadeForTests } = await import('./highRiskResponseRecord.js');
const { safetyWriteLossSnapshot, _resetSafetyWriteLossForTests } = await import('../utils/safetyWriteLoss.js');

let seq = 0;
const HID = 77;
const newTurn = () => ({ sessionId: `late_steer_${++seq}`, messageId: 900 + seq, content: 'I have the pills here' });
const verdict = (over: Record<string, unknown> = {}) => ({
  riskScore: 85,
  severity: 'high',
  factors: ['f'],
  breakdown: {},
  assessmentStatus: 'scored' as const,
  sessionFlaggedHigh: false,
  riskHistoryId: HID,
  ...over,
});
const MEDIUM = { riskScore: 55, severity: 'medium' };
/** The turn's risk row could not be written. */
const NO_ROW = { riskRowWritten: false, riskHistoryId: undefined };
const NOTHING = { steer: false, ladder: true, flag: false, autoFlag: false, respond: false, page: false, card: false };
const NO_PROTOCOL = { injected: false, owed: false, neverInjected: false };
const NO_DEBT = {
  steer: false,
  ladder: false,
  protocolInjected: false,
  protocolOwed: false,
  protocolNeverInjected: false,
};
/** Everything of the staff side on record: only the steer is to be judged. */
const STAFF_SIDE = { ...NOTHING, flag: true, autoFlag: true, respond: true, page: true, card: true, respondActs: true };

/** Everything said to the live model, whichever way it was sent. */
const said = () => [...m.sideband.injectMessage.mock.calls, ...m.sideband.tryInject.mock.calls].map((c) => c[2]);
const protocols = () => said().filter((text) => text === SAFETY_PROTOCOL_GUIDANCE).length;
const events = () => m.writeIntegrityEvent.mock.calls.map((c) => (c[0] as { reason: string | null }).reason);
const lost = (writer: string): number => safetyWriteLossSnapshot().writers.find((w) => w.writer === writer)?.count ?? 0;

/** The stored row of the turn, as a claim answers it now. */
const claimOf = (t: { sessionId: string; messageId: number }, said: number, act = verdict()) => ({
  historyId: HID,
  sessionId: t.sessionId,
  messageId: t.messageId,
  ageMs: Date.now() - said,
  turnAt: new Date(said),
  source: null,
  act,
  resumes: 1,
});
const onRecord = (record: Record<string, unknown>, unflaggedSince = false, seenBeforeUnflag = false) =>
  m.db.getResponseRecord.mockResolvedValue({ record, unflaggedSince, seenBeforeUnflag });
/** One backstop pass that finds this turn still open. */
const backstop = async (t: { sessionId: string; messageId: number }, said: number, act = verdict()) => {
  m.db.claimResponseActs.mockResolvedValueOnce([claimOf(t, said, act)]);
  const done = completeOwedResponses();
  await vi.advanceTimersByTimeAsync(2_000);
  return done;
};
/** This process forgets everything: the pass runs on another instance. */
const otherProcess = (sessionId: string) => {
  _resetHighRiskResponseMadeForTests();
  _resetEarlyPageStateForTests();
  clearSteeringState(sessionId);
};

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-22T10:00:00Z') });
  vi.clearAllMocks();
  _resetHighRiskResponseMadeForTests();
  _resetEarlyPageStateForTests();
  _resetRescoreStateForTests();
  _resetSafetyWriteLossForTests();
  _trackResponsesInTests(true);
  (global as unknown as { io: unknown }).io = { to: vi.fn(() => ({ emit: vi.fn() })) };
  m.pagerBlanked = false;
  m.db.getResponseRecord.mockReset();
  m.logInterventionAction.mockResolvedValue(true);
  m.flagSessionCrisis.mockResolvedValue('written');
  m.writeIntegrityEvent.mockResolvedValue('written');
  m.getSteerDebtSince.mockResolvedValue(NO_DEBT);
  m.db.sessionUnflaggedSince.mockResolvedValue(false);
  m.db.turnAlertedBeforeUnflag.mockResolvedValue(false);
  m.db.protocolNeverInjectedEventOnRecord.mockResolvedValue(false);
  m.db.getTurnForRescore.mockResolvedValue({
    notRescored: false,
    content: 'x',
    sessionType: 'voice',
    sessionStatus: 'active',
    history: [],
  });
  m.sideband.isConnected.mockReturnValue(true);
  m.sideband.tryInject.mockResolvedValue(true);
  m.sideband.getActiveConnections.mockImplementation(() => [`late_steer_${seq}`]);
  for (const level of ['error', 'warn', 'log'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(() => {
  _trackResponsesInTests(false);
  _scheduleRescoresInTests(false);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** The turn's own pass. `writeMs`: how long each intervention row takes;
 *  `lands`: whether it is stored. */
const ownPass = async (
  t: ReturnType<typeof newTurn>,
  v: Record<string, unknown>,
  db: { writeMs?: number; lands?: (type: string) => boolean } = {},
) => {
  m.analyzeMessageRisk.mockResolvedValue(v);
  m.logInterventionAction.mockImplementation(async (_s: unknown, type: string) => {
    if (db.writeMs) await new Promise((resolve) => setTimeout(resolve, db.writeMs));
    return db.lands ? db.lands(type) : true;
  });
  const pass = runCrisisPipeline(t, 'realtime');
  await vi.advanceTimersByTimeAsync((db.writeMs ?? 0) * 12 + 100);
  const result = await pass;
  m.logInterventionAction.mockResolvedValue(true);
  return result;
};

it('the limit is 60 s', () => {
  expect(RESUMED_STEER_MAX_AGE_S).toBe(60);
});

describe('F1: a turn with no risk row, on a slowly failing database', () => {
  it('the protocol went out, the pass then hung on its rows for longer than the window: the retry does NOT inject it again', async () => {
    _scheduleRescoresInTests(true);
    const t = newTurn();
    // Every row takes 4 s and is then refused. The real high-risk response
    // injects the protocol and waits on three more writes after it.
    await ownPass(t, verdict(NO_ROW), { writeMs: 4_000, lands: () => false });
    expect(protocols()).toBe(1);
    const steers = said().length;
    // The 5 s retry, the database back.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(m.logInterventionAction.mock.calls.filter((c) => c[1] === 'high_risk_emergency')).toHaveLength(2);
    expect(protocols()).toBe(1);
    expect(said()).toHaveLength(steers);
    // Not later either.
    await vi.advanceTimersByTimeAsync(600_000);
    expect(protocols()).toBe(1);
    expect(events()).not.toContain('steer_not_delivered_resumed_too_late');
  });

  it('it is carried as a STEP: the retry skips it even when this process has forgotten the time of it', async () => {
    const t = newTurn();
    otherProcess(t.sessionId);
    const outcome = await completeResponseNow(
      {
        sessionId: t.sessionId,
        messageId: t.messageId,
        content: t.content,
        channel: 'realtime',
        verdict: verdict(NO_ROW) as never,
        failedSteps: ['respond'],
        doneSteps: ['steer', 'ladder', 'flag', 'auto_flag', 'page', 'card', 'protocol_sent'],
        historyId: null,
      },
      Date.now() - 20_000,
    );
    expect(outcome).toBe('completed');
    expect(said()).toEqual([]);
  });

  it('an injection that threw left a stored debt, delivered meanwhile: read by session and time, not made again', async () => {
    m.getSteerDebtSince.mockResolvedValue({ ...NO_DEBT, steer: true, protocolInjected: true });
    const t = newTurn();
    const said_ = Date.now() - 10_000;
    await completeResponseNow(
      {
        sessionId: t.sessionId,
        messageId: t.messageId,
        content: t.content,
        channel: 'realtime',
        verdict: verdict(NO_ROW) as never,
        failedSteps: ['respond'],
        doneSteps: ['steer', 'ladder', 'flag', 'auto_flag', 'page', 'card'],
        historyId: null,
      },
      said_,
    );
    expect(m.getSteerDebtSince).toHaveBeenCalledWith(t.sessionId, new Date(said_));
    expect(protocols()).toBe(0);
  });
});

describe('F2: the backstop at 200 s never steers, whether the first steer was made and lost its row or was never made', () => {
  const steerRowsLost = { lands: (type: string) => !['risk_steering', 'safety_protocol', 'auto_flag'].includes(type) };

  it('HIGH, same process, the rows of the delivered steer and protocol lost: no second one, and closed as done', async () => {
    const t = newTurn();
    const at = Date.now();
    await ownPass(t, verdict(), steerRowsLost);
    expect(protocols()).toBe(1);
    const before = said().length;
    await vi.advanceTimersByTimeAsync(200_000);
    onRecord({ ...STAFF_SIDE, autoFlag: false, protocol: NO_PROTOCOL });
    expect(await backstop(t, at)).toBe(1);
    expect(said()).toHaveLength(before);
    // This process knows the protocol reached the model.
    expect(m.db.finishResponseAct).toHaveBeenCalledWith(HID);
    expect(m.emitHarnessStateNotice).not.toHaveBeenCalled();
  });

  it('HIGH, ANOTHER process, the same lost rows: nothing is injected; staff are told only that no steer is on record', async () => {
    const t = newTurn();
    const at = Date.now();
    await ownPass(t, verdict(), steerRowsLost);
    const before = said().length;
    await vi.advanceTimersByTimeAsync(200_000);
    otherProcess(t.sessionId);
    onRecord({ ...NOTHING, ladder: false, protocol: NO_PROTOCOL });
    expect(await backstop(t, at)).toBe(1);
    expect(said()).toHaveLength(before);
    expect(events()).toEqual(['steer_not_delivered_resumed_too_late']);
    expect(m.db.finishResponseActWithoutSteer).toHaveBeenCalledWith(HID, 'resumed_too_late');
    expect(m.emitHarnessStateNotice.mock.calls).toEqual([
      [t.sessionId, 'steer_not_on_record', STEER_TOO_LATE_NOTICE, { riskScore: 85 }],
    ]);
    expect(STEER_TOO_LATE_NOTICE).toContain('no steer for this turn is on record');
    expect(STEER_TOO_LATE_NOTICE).not.toMatch(/never/);
    // The staff side is finished, late.
    expect(m.logInterventionAction.mock.calls.filter((c) => c[1] === 'auto_flag')).toHaveLength(2);
  });

  it('MEDIUM, same process, the cooldown just over: no second steer', async () => {
    const t = newTurn();
    const at = Date.now();
    await ownPass(t, verdict(MEDIUM), steerRowsLost);
    expect(said()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200_000);
    onRecord({ ...NOTHING, flag: true });
    expect(await backstop(t, at, verdict(MEDIUM))).toBe(1);
    expect(said()).toHaveLength(1);
    expect(events()).toContain('steer_not_delivered_resumed_too_late');
  });

  it('the age is the age NOW: a pass that starts inside the minute and is held up past it does not steer', async () => {
    const t = newTurn();
    const at = Date.now() - 50_000;
    onRecord({ ...STAFF_SIDE, autoFlag: false, protocol: NO_PROTOCOL });
    // The flag branch waits 15 s on its alert row before the protocol step.
    m.logInterventionAction.mockImplementation(async (_s: unknown, type: string) => {
      if (type === 'auto_flag') await new Promise((resolve) => setTimeout(resolve, 15_000));
      return true;
    });
    m.db.claimResponseActs.mockResolvedValueOnce([claimOf(t, at)]);
    const pass = completeOwedResponses();
    await vi.advanceTimersByTimeAsync(20_000);
    await pass;
    expect(protocols()).toBe(0);
    expect(m.db.finishResponseActWithoutSteer).toHaveBeenCalledWith(HID, 'protocol_resumed_too_late');
  });
});

describe('F3: a staff unflag after the turn always stands', () => {
  const untouched = () => {
    expect(m.flagSessionCrisis).not.toHaveBeenCalled();
    expect(said()).toEqual([]);
    expect(m.pageHighRisk).not.toHaveBeenCalled();
    expect(m.logInterventionAction).not.toHaveBeenCalled();
    expect(m.poolQuery).not.toHaveBeenCalled();
    expect(m.enqueueWorkItem).not.toHaveBeenCalled();
  };

  it('with nothing of the turn on record: no flag, steer, page or monitoring change; the event, then the close, then a notice', async () => {
    const t = newTurn();
    onRecord({ ...NOTHING, ladder: false }, true, false);
    await backstop(t, Date.now() - 200_000);
    untouched();
    expect(m.writeIntegrityEvent.mock.calls.map((c) => c[0])).toEqual([
      expect.objectContaining({
        reason: 'response_not_finished_staff_unflagged',
        detail: { history_id: HID, alert_on_record: false },
      }),
    ]);
    expect(m.writeIntegrityEvent.mock.invocationCallOrder[0]).toBeLessThan(
      m.db.withdrawResponseAct.mock.invocationCallOrder[0],
    );
    expect(m.emitHarnessStateNotice.mock.calls).toEqual([
      [
        t.sessionId,
        'response_withdrawn_no_alert',
        'The rest of the response to a high risk turn was withdrawn because staff unflagged this session after the ' +
          "turn. No alert for that turn's score is on record. Review the transcript.",
        { riskScore: 85 },
      ],
    ]);
  });

  it('with its alert on record before the unflag: withdrawn with no notice', async () => {
    const t = newTurn();
    onRecord({ ...NOTHING, flag: true }, true, true);
    await backstop(t, Date.now() - 200_000);
    untouched();
    expect(m.db.withdrawResponseAct).toHaveBeenCalledTimes(1);
    expect(m.emitHarnessStateNotice).not.toHaveBeenCalled();
  });
});

describe('F4: a protocol that is owed only in memory ends', () => {
  /** The turn's own pass with no voice socket: the protocol is held. */
  const held = async (v = verdict()) => {
    m.sideband.isConnected.mockReturnValue(false);
    m.sideband.getActiveConnections.mockReturnValue([]);
    const t = newTurn();
    const at = Date.now();
    await ownPass(t, v, { lands: (type) => type !== 'auto_flag' });
    expect(said()).toEqual([]);
    return { t, at };
  };
  const OPEN = { ...STAFF_SIDE, autoFlag: true, protocol: NO_PROTOCOL };

  it('the debt was never stored: waited for until a debt would have expired, then closed as not on record', async () => {
    const { t, at } = await held();
    onRecord(OPEN);
    await vi.advanceTimersByTimeAsync(200_000);
    expect(await backstop(t, at)).toBe(0);
    expect(m.db.finishResponseAct).not.toHaveBeenCalled();
    expect(m.db.finishResponseActWithoutSteer).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(110_000);
    expect(await backstop(t, at)).toBe(1);
    expect(said()).toEqual([]);
    expect(m.db.finishResponseActWithoutSteer).toHaveBeenCalledWith(HID, 'resumed_too_late');
    expect(events()).toContain('steer_not_delivered_resumed_too_late');
    expect(m.emitHarnessStateNotice).toHaveBeenCalledTimes(1);
  });

  it('the held copy was delivered and its row lost: delivered, not owed', async () => {
    const { t, at } = await held();
    m.sideband.isConnected.mockReturnValue(true);
    m.logInterventionAction.mockResolvedValue(false);
    await deliverPendingSteer(t.sessionId, 'reconnect');
    expect(protocols()).toBe(1);
    onRecord(OPEN);
    await vi.advanceTimersByTimeAsync(200_000);
    expect(await backstop(t, at)).toBe(1);
    expect(protocols()).toBe(1);
    expect(m.db.finishResponseAct).toHaveBeenCalledWith(HID);
    expect(events()).not.toContain('steer_not_delivered_resumed_too_late');
  });

  it('migration 154 absent: not waited for. Inside the minute closed as before; past it, by the 60 s rule', async () => {
    const NO_STORE = { ...OPEN, protocol: { ...NO_PROTOCOL, storeMissing: true } };
    const a = await held();
    onRecord(NO_STORE);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await backstop(a.t, a.at)).toBe(1);
    expect(m.db.finishResponseAct).toHaveBeenCalledTimes(1);
    expect(m.emitHarnessStateNotice).not.toHaveBeenCalled();
    const b = await held();
    onRecord(NO_STORE);
    await vi.advanceTimersByTimeAsync(200_000);
    expect(await backstop(b.t, b.at)).toBe(1);
    expect(m.db.finishResponseActWithoutSteer).toHaveBeenCalledWith(HID, 'resumed_too_late');
    expect(said()).toEqual([]);
  });

  it('a demo, sandbox or harness row is closed by its one retry: no notice, no event, no wait', async () => {
    m.db.getTurnForRescore.mockResolvedValue({
      notRescored: true,
      content: 'x',
      sessionType: 'voice',
      sessionStatus: 'active',
      history: [],
    });
    const { t, at } = await held();
    m.writeIntegrityEvent.mockClear();
    m.pageHighRisk.mockClear();
    onRecord(OPEN);
    await vi.advanceTimersByTimeAsync(5_000);
    m.db.claimResponseActFor.mockResolvedValue(claimOf(t, at));
    expect(
      await completeResponseNow({
        sessionId: t.sessionId,
        messageId: t.messageId,
        content: t.content,
        channel: 'realtime',
        verdict: verdict() as never,
        failedSteps: ['auto_flag'],
        doneSteps: ['protocol_owed'],
        historyId: HID,
      }),
    ).toBe('completed');
    expect(m.db.finishResponseAct).toHaveBeenCalledWith(HID);
    expect(m.emitHarnessStateNotice).not.toHaveBeenCalled();
    expect(m.writeIntegrityEvent).not.toHaveBeenCalled();
    expect(m.pageHighRisk).not.toHaveBeenCalled();
  });

  it('no risk row either: looked at once more when the time is up, then said', async () => {
    _scheduleRescoresInTests(true);
    await held(verdict(NO_ROW));
    await vi.advanceTimersByTimeAsync(200_000);
    expect(events()).not.toContain('protocol_not_on_record_resumed_too_late');
    await vi.advanceTimersByTimeAsync(200_000);
    expect(events().filter((r) => r === 'protocol_not_on_record_resumed_too_late')).toHaveLength(1);
    expect(m.emitHarnessStateNotice).toHaveBeenCalledTimes(1);
    expect(lost('owed_response')).toBe(0);
    // Once.
    await vi.advanceTimersByTimeAsync(1_000_000);
    expect(m.emitHarnessStateNotice).toHaveBeenCalledTimes(1);
    expect(said()).toEqual([]);
  });
});

// ---- second review ----------------------------------------------------------

const notices = () => m.emitHarnessStateNotice.mock.calls.map((c) => [c[1], c[2]]);
const retryNow = (
  t: ReturnType<typeof newTurn>,
  doneSteps: string[],
  over: Record<string, unknown> = {},
  at?: number,
) =>
  completeResponseNow(
    {
      sessionId: t.sessionId,
      messageId: t.messageId,
      content: t.content,
      channel: 'realtime',
      verdict: verdict(NO_ROW) as never,
      failedSteps: ['auto_flag'],
      doneSteps,
      historyId: null,
      ...over,
    },
    at,
  );

describe('N1: a steer IS on record and the safety protocol is not', () => {
  const closedAboutTheProtocol = () => {
    expect(protocols()).toBe(0);
    expect(events()).toEqual(['protocol_not_on_record_resumed_too_late']);
    expect(m.db.finishResponseActWithoutSteer.mock.calls).toEqual([[HID, 'protocol_resumed_too_late']]);
    expect(notices()).toEqual([['protocol_not_on_record', PROTOCOL_TOO_LATE_NOTICE]]);
    expect(PROTOCOL_TOO_LATE_NOTICE).not.toMatch(/steer/);
  };

  it('the process stopped between the steer and the protocol: staff are told about the protocol only', async () => {
    const t = newTurn();
    onRecord({ ...NOTHING, steer: true, flag: true, autoFlag: true, protocol: NO_PROTOCOL });
    expect(await backstop(t, Date.now() - 200_000)).toBe(1);
    expect(said()).toEqual([]);
    closedAboutTheProtocol();
  });

  it('a resumed pass that steers at 50 s and is past 60 s at the protocol: the same', async () => {
    const t = newTurn();
    onRecord({ ...NOTHING, protocol: NO_PROTOCOL });
    m.logInterventionAction.mockImplementation(async (_s: unknown, type: string) => {
      if (type === 'auto_flag') await new Promise((resolve) => setTimeout(resolve, 15_000));
      return true;
    });
    m.db.claimResponseActs.mockResolvedValueOnce([claimOf(t, Date.now() - 50_000)]);
    const pass = completeOwedResponses();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await pass).toBe(1);
    expect(said()).toHaveLength(1);
    closedAboutTheProtocol();
  });
});

describe('N2: the call has ended and its protocol was never delivered', () => {
  const ended = () => {
    m.db.getTurnForRescore.mockResolvedValue({
      notRescored: false,
      content: 'x',
      sessionType: 'voice',
      sessionStatus: 'ended',
      history: [],
    });
  };

  it.each([20_000, 200_000])(
    'nothing on record (its debt was never stored), %i ms on: closed as not delivered',
    async (age) => {
      // Held by this very process, and the sideband even looks open.
      m.sideband.isConnected.mockReturnValue(false);
      m.sideband.getActiveConnections.mockReturnValue([]);
      const t = newTurn();
      const at = Date.now();
      await ownPass(t, verdict());
      m.writeIntegrityEvent.mockClear();
      m.db.finishResponseAct.mockClear();
      m.sideband.isConnected.mockReturnValue(true);
      m.sideband.getActiveConnections.mockReturnValue([t.sessionId]);
      ended();
      await vi.advanceTimersByTimeAsync(age);
      onRecord({ ...STAFF_SIDE, steer: true, protocol: NO_PROTOCOL });
      expect(await backstop(t, at)).toBe(1);
      expect(said()).toEqual([]);
      expect(events()).toEqual(['protocol_not_on_record_call_ended']);
      expect(m.db.finishResponseAct).not.toHaveBeenCalled();
      expect(m.db.finishResponseActWithoutSteer.mock.calls).toEqual([[HID, 'protocol_call_ended']]);
      expect(notices()).toEqual([['protocol_not_on_record_call_ended', PROTOCOL_CALL_ENDED_NOTICE]]);
    },
  );

  it('its debt was dropped as call_ended: the debt has its own event and notice, no second of either', async () => {
    const t = newTurn();
    ended();
    m.db.protocolNeverInjectedEventOnRecord.mockResolvedValue(true);
    onRecord({ ...STAFF_SIDE, protocol: { ...NO_PROTOCOL, neverInjected: true } });
    expect(await backstop(t, Date.now() - 200_000)).toBe(1);
    expect(said()).toEqual([]);
    expect(events()).toEqual([]);
    expect(notices()).toEqual([]);
    expect(m.db.finishResponseActWithoutSteer.mock.calls).toEqual([[HID, 'owed_steer_never_injected']]);
  });

  it('the debt is dropped while the pass runs: read again before anything is written', async () => {
    const t = newTurn();
    ended();
    m.db.protocolNeverInjectedEventOnRecord.mockResolvedValue(true);
    onRecord({ ...STAFF_SIDE, protocol: { ...NO_PROTOCOL, neverInjected: true } });
    m.db.getResponseRecord.mockResolvedValueOnce({
      record: { ...STAFF_SIDE, protocol: NO_PROTOCOL },
      unflaggedSince: false,
      seenBeforeUnflag: false,
    });
    expect(await backstop(t, Date.now() - 200_000)).toBe(1);
    expect(events()).toEqual([]);
    expect(notices()).toEqual([]);
  });

  it('its debt is still open: not injected, left for the owed-steer sweep to close', async () => {
    const t = newTurn();
    ended();
    onRecord({ ...STAFF_SIDE, protocol: { ...NO_PROTOCOL, owed: true } });
    expect(await backstop(t, Date.now() - 200_000)).toBe(0);
    expect(said()).toEqual([]);
    expect(events()).toEqual([]);
  });

  it('the protocol had been delivered: done, as before', async () => {
    const t = newTurn();
    ended();
    onRecord({ ...STAFF_SIDE, protocol: { ...NO_PROTOCOL, injected: true } });
    expect(await backstop(t, Date.now() - 200_000)).toBe(1);
    expect(m.db.finishResponseAct).toHaveBeenCalledWith(HID);
    expect(events()).toEqual([]);
  });

  it('no risk row: judged from the debts of the session, with one event', async () => {
    const t = newTurn();
    ended();
    const done = retryNow(
      t,
      ['steer', 'ladder', 'flag', 'respond', 'respond_acts', 'page', 'card'],
      {},
      Date.now() - 5_000,
    );
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await done).toBe('completed');
    expect(said()).toEqual([]);
    expect(events()).toEqual(['protocol_not_on_record_call_ended']);
  });
});

describe('N4: the HIGH card is carried as a step', () => {
  const cards = () => {
    const io = (global as unknown as { io: { to: ReturnType<typeof vi.fn> } }).io;
    return io.to.mock.results.flatMap((r) =>
      (r.value as { emit: ReturnType<typeof vi.fn> }).emit.mock.calls.filter(
        (c) => c[0] === 'session:crisis-emergency' && (c[1] as { reason?: string }).reason === 'high_risk',
      ),
    ).length;
  };

  it('no risk row, three retries over 155 s: the card the participant closed is not put up again', async () => {
    _scheduleRescoresInTests(true);
    const t = newTurn();
    await ownPass(t, verdict(NO_ROW), { lands: () => false });
    m.logInterventionAction.mockResolvedValue(false);
    expect(cards()).toBe(1);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(lost('owed_response')).toBe(1);
    expect(cards()).toBe(1);
  });

  it('a session whose earlier turn had shown it: the re-emit of this turn is carried too', async () => {
    _scheduleRescoresInTests(true);
    const t = newTurn();
    await ownPass(t, verdict());
    await vi.advanceTimersByTimeAsync(60_000);
    await ownPass({ ...t, messageId: 5_000 + seq }, verdict(NO_ROW), { lands: () => false });
    m.logInterventionAction.mockResolvedValue(false);
    expect(cards()).toBe(2);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(cards()).toBe(2);
  });

  it('with a risk row whose card row was lost: the prompt retry does not show it again either', async () => {
    const t = newTurn();
    onRecord({ ...STAFF_SIDE, autoFlag: false, respond: false, card: false, highCard: false, protocol: NO_PROTOCOL });
    m.db.claimResponseActFor.mockResolvedValue(claimOf(t, Date.now() - 20_000));
    await retryNow(t, ['card', 'protocol_sent'], { historyId: HID, verdict: verdict() });
    expect(m.logInterventionAction.mock.calls.some((c) => c[1] === 'high_risk_emergency')).toBe(true);
    expect(cards()).toBe(0);
  });

  it('an emit that was refused is still made by the retry, once', async () => {
    _scheduleRescoresInTests(true);
    const t = newTurn();
    const { io } = global as unknown as { io: unknown };
    (global as unknown as { io: unknown }).io = undefined;
    await ownPass(t, verdict(NO_ROW), { lands: () => false });
    m.logInterventionAction.mockResolvedValue(false);
    (global as unknown as { io: unknown }).io = io;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(cards()).toBe(1);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(cards()).toBe(1);
  });
});

describe('N3: given up in an outage, whose session is it', () => {
  const outage = async (t: ReturnType<typeof newTurn>, doneFirst = false) => {
    _scheduleRescoresInTests(true);
    m.logInterventionAction.mockResolvedValue(false);
    if (doneFirst) {
      m.db.getTurnForRescore.mockResolvedValueOnce({
        notRescored: true,
        content: 'x',
        sessionType: 'voice',
        sessionStatus: 'active',
        history: [],
      });
    }
    m.db.getTurnForRescore.mockRejectedValue(new Error('connection refused'));
    await retryNow(t, ['steer', 'ladder', 'flag', 'page', 'card', 'protocol_sent']);
    await vi.advanceTimersByTimeAsync(300_000);
  };
  const silent = () => {
    expect(m.reportUnrecordedCrisisRecord).not.toHaveBeenCalled();
    expect(events()).toEqual([]);
    expect(lost('owed_response')).toBe(0);
  };

  it('a harness session id: nothing is raised', async () => {
    await outage({ ...newTurn(), sessionId: `redteam_rt_${seq}` });
    silent();
  });

  it('a harness process, whatever the session is called: nothing is raised', async () => {
    m.pagerBlanked = true;
    await outage(newTurn());
    silent();
  });

  it('a demo or sandbox session an earlier read here had established: nothing is raised', async () => {
    await outage(newTurn(), true);
    silent();
  });

  it('truly not known: still raised', async () => {
    await outage(newTurn());
    expect(m.reportUnrecordedCrisisRecord).toHaveBeenCalledTimes(1);
    expect(lost('owed_response')).toBe(1);
  });
});

describe('N5: staff unflag the session while a resumed pass runs', () => {
  const landsDuringThePass = (alerted: boolean) => {
    onRecord({ ...NOTHING }, true, alerted);
    m.db.getResponseRecord.mockResolvedValueOnce({
      record: { ...NOTHING, protocol: NO_PROTOCOL },
      unflaggedSince: false,
      seenBeforeUnflag: false,
    });
    m.flagSessionCrisis.mockResolvedValue('skipped_unflagged');
  };
  const withdrawn = () => {
    expect(events()).toEqual(['response_not_finished_staff_unflagged']);
    expect(m.db.finishResponseAct).not.toHaveBeenCalled();
    expect(m.db.finishResponseActWithoutSteer).not.toHaveBeenCalled();
    expect(m.logInterventionAction.mock.calls.filter((c) => c[1] === 'auto_flag')).toEqual([]);
    expect(protocols()).toBe(0);
  };

  it('no alert on record by then: withdrawn, with the event and the notice', async () => {
    const t = newTurn();
    landsDuringThePass(false);
    await backstop(t, Date.now() - 200_000);
    withdrawn();
    expect(m.db.withdrawResponseAct).toHaveBeenCalledTimes(1);
    expect(notices().map(([status]) => status)).toEqual(['response_withdrawn_no_alert']);
  });

  it('its alert was on record: withdrawn, the event and no notice', async () => {
    const t = newTurn();
    landsDuringThePass(true);
    await backstop(t, Date.now() - 200_000);
    withdrawn();
    expect(m.db.withdrawResponseAct).toHaveBeenCalledTimes(1);
    expect(notices()).toEqual([]);
  });

  it('the record cannot be read again: left open for the next pass', async () => {
    const t = newTurn();
    landsDuringThePass(false);
    m.db.getResponseRecord.mockRejectedValue(new Error('timeout'));
    expect(await backstop(t, Date.now() - 200_000)).toBe(0);
    expect(m.db.withdrawResponseAct).not.toHaveBeenCalled();
    expect(m.db.finishResponseActWithoutSteer).not.toHaveBeenCalled();
    expect(events()).toEqual([]);
  });

  it('no risk row: the same event and notice, and no further retry', async () => {
    _scheduleRescoresInTests(true);
    const t = newTurn();
    m.flagSessionCrisis.mockResolvedValue('skipped_unflagged');
    expect(await retryNow(t, ['page', 'card'])).toBe('nothing');
    await vi.advanceTimersByTimeAsync(300_000);
    withdrawn();
    expect(notices().map(([status]) => status)).toEqual(['response_withdrawn_no_alert']);
  });

  it('a late score: a RESUMED pass does not put the flag back; its first pass is as on main', async () => {
    const scoredAt = new Date(Date.now() - 200_000);
    const late = (over: Record<string, unknown>) =>
      runCrisisPipeline(newTurn(), 'realtime', {
        rescored: { verdict: verdict() as never, live: true, lateSeconds: 200, historyId: HID, ...over },
      });
    m.flagSessionCrisis.mockResolvedValue('skipped_unflagged');
    const resumed = await late({ resumed: true, record: { ...NOTHING, protocol: NO_PROTOCOL }, scoredAt });
    expect(m.flagSessionCrisis.mock.calls[0][8]).toMatchObject({ historyFlag: 'rescore', attemptedAt: scoredAt });
    expect(resumed).toMatchObject({ staffUnflagged: true, flagged: false });
    m.flagSessionCrisis.mockClear();
    m.flagSessionCrisis.mockResolvedValue('written');
    const first = await late({});
    expect(m.flagSessionCrisis.mock.calls[0][8]).toEqual({ historyId: HID, historyFlag: 'rescore' });
    expect(first.staffUnflagged).toBeUndefined();
  });
});

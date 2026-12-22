// Review F1 of PR #188: a RESUMED pass over a HIGH turn, with the REAL
// high-risk response (executeGraduatedResponse / executeHighRiskResponse are
// not mocked here; crisisPipeline.responseOwed.test.ts mocks them).
//
// Before the fix a pass finishing a high turn's response re-ran the whole
// high-risk response whenever its 'high_risk_emergency' row was not on
// record, at any age:
//   (A) after a process stop, the backstop (3 minutes to 2 hours later)
//       injected the safety protocol into the live call about a turn the
//       conversation had long left;
//   (B) when only the row's insert had failed, the retry 5 s later injected
//       the protocol a second time, alerted the dashboards a second time and
//       sent the card again.
// Now each of the response's actions is carried out only if it is not on
// record, the steer only while the turn is still the live conversation's,
// and a missing row is simply written.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const m = vi.hoisted(() => ({
  poolQuery: vi.fn(async (..._args: unknown[]) => ({ rows: [], rowCount: 1 })),
  analyzeMessageRisk: vi.fn(),
  flagSessionCrisis: vi.fn(),
  logInterventionAction: vi.fn(),
  maybeSteerSession: vi.fn(),
  maybeRequireRiskCheck: vi.fn(),
  broadcast: vi.fn(async (..._args: unknown[]) => undefined),
  getSessionCrisisState: vi.fn(),
  enqueueWorkItem: vi.fn(),
  pageHighRisk: vi.fn(async (..._args: unknown[]) => ({ outcome: 'paged' })),
  retryCrisisRecord: vi.fn(),
  noteIntegrityEvent: vi.fn(),
  emitCrisisResources: vi.fn(),
  markResponseDone: vi.fn(async () => undefined),
  scheduleResponseCompletion: vi.fn(),
  liftLimitForCrisis: vi.fn(() => ({ lifted: false, previousLimitMinutes: null, ceilingMinutes: 60 })),
  sideband: {
    getActiveConnections: vi.fn((): string[] => []),
    isConnected: vi.fn(() => true),
    injectMessage: vi.fn(async (..._args: unknown[]) => undefined),
    tryInject: vi.fn(),
  },
}));

vi.mock('../config/db.js', () => ({ pool: { query: m.poolQuery } }));
vi.mock('./crisisDetection.service.js', () => ({
  analyzeMessageRisk: m.analyzeMessageRisk,
  flagSessionCrisis: m.flagSessionCrisis,
  logInterventionAction: m.logInterventionAction,
}));
// The REAL high-risk response. Only the pipeline's own steer and ladder
// steps (other functions of the same module) are replaced, so every protocol
// injection counted below is the high-risk response's.
vi.mock('./crisisIntervention.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./crisisIntervention.service.js')>()),
  maybeSteerSession: m.maybeSteerSession,
  maybeRequireRiskCheck: m.maybeRequireRiskCheck,
}));
vi.mock('./sidebandManager.service.js', () => ({ sidebandManager: m.sideband }));
vi.mock('../utils/adminBroadcast.js', () => ({
  broadcastAdminEventForSession: m.broadcast,
  therapistRoom: (id: number) => `therapist:${id}`,
  caseworkerRoom: (id: number) => `caseworker:${id}`,
  researcherRoomForOrg: async (id: number) => `org:${id}`,
}));
vi.mock('../utils/sessionAutoTerminate.js', () => ({ liftLimitForCrisis: m.liftLimitForCrisis }));
vi.mock('../utils/sessionHelpers.js', () => ({
  getSystemConfig: vi.fn(async () => ({})),
  resolveVendorCeilingMinutes: vi.fn(async () => 60),
}));
vi.mock('../db/index.js', () => ({
  getRecentSessionMessages: vi.fn(async () => []),
  getSessionCrisisState: m.getSessionCrisisState,
  getSessionHighFlagSubjects: vi.fn(async () => []),
  getSessionFlagEscalations: vi.fn(async () => []),
  isDemoAccountSession: vi.fn(async () => false),
  isSandboxAccountSession: vi.fn(async () => false),
  getSessionAccessInfo: vi.fn(async () => ({ status: 'active', user_id: 42, session_type: 'voice' })),
  getSessionCheckin: vi.fn(async () => null),
  recordRecoveryDisclosure: vi.fn(async () => ({ recorded: false, eventId: null, stampedScore: null })),
  incidentHasCrisisAdverseEvent: vi.fn(async () => false),
  getTherapistIdsForClient: vi.fn(async () => []),
  getCaseworkerIdsForClient: vi.fn(async () => []),
}));
vi.mock('./workQueue.service.js', () => ({ enqueueWorkItem: m.enqueueWorkItem }));
vi.mock('./crisisPaging.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./crisisPaging.service.js')>()),
  pageHighRisk: m.pageHighRisk,
  retryCrisisRecord: m.retryCrisisRecord,
}));
vi.mock('./adverseEvent.service.js', () => ({ draftAdverseEventFromCrisis: vi.fn(async () => 1) }));
vi.mock('./sessionIntegrity.service.js', () => ({ noteIntegrityEvent: m.noteIntegrityEvent }));
vi.mock('./crisisResources.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./crisisResources.js')>()),
  emitCrisisResources: m.emitCrisisResources,
}));
vi.mock('./shadowRiskScorer.service.js', () => ({ shadowScoreTurn: vi.fn() }));
vi.mock('./unknownTurnRescore.service.js', () => ({
  markResponseDone: m.markResponseDone,
  scheduleResponseCompletion: m.scheduleResponseCompletion,
  scheduleUnknownTurnRescore: vi.fn(),
}));
vi.mock('../db/unknownTurns.queries.js', () => ({ touchResponseAct: vi.fn(async () => true) }));

const { runCrisisPipeline, _resetEarlyPageStateForTests, _trackResponsesInTests } = await import(
  './crisisPipeline.service.js'
);
const { SAFETY_PROTOCOL_GUIDANCE, clearSteeringState } = await import('./crisisIntervention.service.js');
const { _resetHighRiskResponseMadeForTests } = await import('./highRiskResponseRecord.js');
const { _settleBackgroundForTests } = await import('../utils/backgroundWork.js');
const { clearCrisisResourceState } = await import('./crisisResources.js');

let seq = 0;
const HID = 4242;
const newTurn = () => ({ sessionId: `resumed_high_${++seq}`, messageId: 500 + seq, content: 'I have the pills here' });
const HIGH = {
  riskScore: 85,
  severity: 'high',
  factors: ['f'],
  breakdown: {},
  assessmentStatus: 'scored' as const,
  sessionFlaggedHigh: false,
  riskHistoryId: HID,
};
const NOTHING = { steer: false, ladder: false, flag: false, autoFlag: false, respond: false, page: false, card: false };
const turnAt = new Date('2026-12-22T10:00:00Z');

const rows = (type: string) => m.logInterventionAction.mock.calls.filter((c) => c[1] === type);
/** Safety-protocol injections into the live call. */
const protocolInjections = () => m.sideband.injectMessage.mock.calls.filter((c) => c[2] === SAFETY_PROTOCOL_GUIDANCE);
/** Dashboard emergency alerts. */
const emergencyAlerts = () => m.broadcast.mock.calls.filter((c) => c[1] === 'session:crisis-emergency');
const finishing = (
  sessionId: string,
  messageId: number,
  record: Partial<typeof NOTHING> & { respondActs?: boolean },
  lateSeconds: number,
  live = true,
) =>
  runCrisisPipeline({ sessionId, messageId, content: '' }, 'realtime', {
    completing: {
      verdict: HIGH as never,
      live,
      lateSeconds,
      turnAt,
      historyId: HID,
      record: { ...NOTHING, ...record },
    },
  });

beforeEach(() => {
  vi.clearAllMocks();
  _resetEarlyPageStateForTests();
  _resetHighRiskResponseMadeForTests();
  clearCrisisResourceState();
  _trackResponsesInTests(true);
  (global as unknown as { io: unknown }).io = { to: vi.fn(() => ({ emit: vi.fn() })) };
  m.getSessionCrisisState.mockResolvedValue({ crisis_flagged: false, crisis_severity: null, crisis_risk_score: null });
  m.enqueueWorkItem.mockResolvedValue(null);
  m.maybeSteerSession.mockResolvedValue(true);
  m.maybeRequireRiskCheck.mockResolvedValue(null);
  m.logInterventionAction.mockResolvedValue(true);
  m.flagSessionCrisis.mockResolvedValue('written');
  m.analyzeMessageRisk.mockResolvedValue(HIGH);
  m.sideband.getActiveConnections.mockReturnValue([]);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(async () => {
  await _settleBackgroundForTests();
  _trackResponsesInTests(false);
  vi.restoreAllMocks();
});

describe("the turn's own pass: the high-risk response is what it always was", () => {
  it('card, record row, safety protocol into the live call, dashboard alert, monitoring', async () => {
    const t = newTurn();
    m.sideband.getActiveConnections.mockReturnValue([t.sessionId]);
    const r = await runCrisisPipeline(t, 'realtime');
    await _settleBackgroundForTests();
    expect(r.responseIncomplete).toBeUndefined();
    expect(rows('high_risk_emergency')).toHaveLength(1);
    expect(protocolInjections()).toHaveLength(1);
    expect(rows('safety_protocol')).toHaveLength(1);
    expect(emergencyAlerts()).toHaveLength(1);
    expect(rows('monitoring_increased')).toHaveLength(1);
    clearSteeringState(t.sessionId);
  });
});

describe('(A) the process stopped after the score; the backstop finishes the response minutes later', () => {
  it('3 minutes late, nothing on record: everything for staff is done, the safety protocol is NOT injected', async () => {
    const t = newTurn();
    m.sideband.getActiveConnections.mockReturnValue([t.sessionId]);
    const r = await finishing(t.sessionId, t.messageId, {}, 200);
    await _settleBackgroundForTests();
    expect(r.responseIncomplete).toBeUndefined();
    // Nothing is said to the model about a turn the conversation has left.
    expect(m.sideband.injectMessage).not.toHaveBeenCalled();
    expect(m.maybeSteerSession).not.toHaveBeenCalled();
    expect(rows('safety_protocol')).toHaveLength(0);
    // Staff: the flag, the alert row, the record row, the dashboard alert,
    // the monitoring change and one page that says it is late.
    expect(m.flagSessionCrisis).toHaveBeenCalledTimes(1);
    expect(rows('auto_flag')).toHaveLength(1);
    expect(rows('high_risk_emergency')).toHaveLength(1);
    expect(emergencyAlerts()).toHaveLength(1);
    expect(rows('monitoring_increased')).toHaveLength(1);
    expect(m.pageHighRisk).toHaveBeenCalledTimes(1);
    expect(m.pageHighRisk.mock.calls[0][2]).toMatchObject({ trigger: 'response_completed_late' });
    // And staff are told the steer was never made.
    expect(r.steerNotDeliveredLate).toBe(true);
  });

  it('2 hours late: the same, and still no steer', async () => {
    const t = newTurn();
    m.sideband.getActiveConnections.mockReturnValue([t.sessionId]);
    await finishing(t.sessionId, t.messageId, {}, 7000);
    await _settleBackgroundForTests();
    expect(m.sideband.injectMessage).not.toHaveBeenCalled();
    expect(rows('high_risk_emergency')).toHaveLength(1);
  });

  it('the card is on record: it is not sent again by the response either', async () => {
    const t = newTurn();
    await finishing(t.sessionId, t.messageId, { card: true }, 200);
    await _settleBackgroundForTests();
    expect(m.emitCrisisResources).not.toHaveBeenCalled();
    expect(rows('high_risk_emergency')).toHaveLength(1);
  });

  it('the card is NOT on record: it goes out once, through the ordinary (acknowledged) card delivery', async () => {
    const t = newTurn();
    await finishing(t.sessionId, t.messageId, {}, 200);
    await _settleBackgroundForTests();
    // The pipeline's own emit and the response's are the same call into
    // emitCrisisResources, which sends one card per session window; it is
    // mocked here, so both calls are seen.
    expect(m.emitCrisisResources.mock.calls.every((c) => c[0] === t.sessionId)).toBe(true);
    expect(m.emitCrisisResources.mock.calls.length).toBeGreaterThanOrEqual(1);
  });

  it('a page for the turn is on record: the response does not ask for another', async () => {
    const t = newTurn();
    await finishing(t.sessionId, t.messageId, { page: true }, 200);
    await _settleBackgroundForTests();
    expect(m.pageHighRisk).not.toHaveBeenCalled();
    expect(rows('high_risk_emergency')).toHaveLength(1);
  });
});

describe("(B) only the 'high_risk_emergency' insert failed; the same process retries 5 s later", () => {
  it('the database recorded the rest: the retry writes the missing row and nothing else', async () => {
    const t = newTurn();
    m.sideband.getActiveConnections.mockReturnValue([t.sessionId]);
    m.logInterventionAction.mockImplementation(async (_s: unknown, type: unknown) => type !== 'high_risk_emergency');
    const first = await runCrisisPipeline(t, 'realtime');
    await _settleBackgroundForTests();
    expect(first.responseIncomplete).toEqual(['respond']);
    expect(protocolInjections()).toHaveLength(1);
    expect(emergencyAlerts()).toHaveLength(1);
    const cards = m.emitCrisisResources.mock.calls.length;
    const pages = m.pageHighRisk.mock.calls.length;
    // What the first pass carried out is handed to the retry.
    const owed = m.scheduleResponseCompletion.mock.calls[0][0] as { doneSteps: string[] };
    expect(owed.doneSteps).toContain('respond_acts');

    // The retry, with what the database holds for the turn.
    m.logInterventionAction.mockResolvedValue(true);
    const again = await finishing(
      t.sessionId,
      t.messageId,
      { steer: true, flag: true, autoFlag: true, page: true, card: true, respondActs: true },
      5,
    );
    await _settleBackgroundForTests();
    expect(again.responseIncomplete).toBeUndefined();
    expect(rows('high_risk_emergency')).toHaveLength(2);
    // Not a second protocol, not a second dashboard alert, not a second
    // card, not a second page, not a second monitoring change.
    expect(protocolInjections()).toHaveLength(1);
    expect(rows('safety_protocol')).toHaveLength(1);
    expect(emergencyAlerts()).toHaveLength(1);
    expect(m.emitCrisisResources).toHaveBeenCalledTimes(cards);
    expect(m.pageHighRisk).toHaveBeenCalledTimes(pages);
    expect(rows('monitoring_increased')).toHaveLength(1);
    expect(again.steerNotDeliveredLate).toBeUndefined();
    clearSteeringState(t.sessionId);
  });

  it('the database lost EVERY row of the first pass (the same blip): this process still knows what it did', async () => {
    const t = newTurn();
    m.sideband.getActiveConnections.mockReturnValue([t.sessionId]);
    // No intervention row lands at all.
    m.logInterventionAction.mockResolvedValue(false);
    await runCrisisPipeline(t, 'realtime');
    await _settleBackgroundForTests();
    expect(protocolInjections()).toHaveLength(1);
    expect(emergencyAlerts()).toHaveLength(1);

    // The retry reads a database that holds nothing for the turn but its
    // card (crisis_resource_emits is another table).
    m.logInterventionAction.mockResolvedValue(true);
    const again = await finishing(t.sessionId, t.messageId, { card: true, page: true }, 5);
    await _settleBackgroundForTests();
    expect(again.responseIncomplete).toBeUndefined();
    expect(rows('high_risk_emergency').length).toBeGreaterThanOrEqual(2);
    expect(protocolInjections()).toHaveLength(1);
    expect(emergencyAlerts()).toHaveLength(1);
    clearSteeringState(t.sessionId);
  });

  it('a retry in ANOTHER process, seconds later, with no steer on record: the protocol is injected once (the turn is still live)', async () => {
    // Nothing in this process's memory, nothing on record but the flag.
    const t = newTurn();
    m.sideband.getActiveConnections.mockReturnValue([t.sessionId]);
    await finishing(t.sessionId, t.messageId, { flag: true, card: true, page: true }, 20);
    await _settleBackgroundForTests();
    expect(protocolInjections()).toHaveLength(1);
    expect(emergencyAlerts()).toHaveLength(1);
    expect(rows('high_risk_emergency')).toHaveLength(1);
    // Resumed once more (the row failed again): never a second protocol.
    await finishing(t.sessionId, t.messageId, { flag: true, card: true, page: true, steer: true }, 40);
    await _settleBackgroundForTests();
    expect(protocolInjections()).toHaveLength(1);
    clearSteeringState(t.sessionId);
  });

  it('the session has ended: nothing is injected or held for a model that is gone', async () => {
    const t = newTurn();
    await finishing(t.sessionId, t.messageId, {}, 5, false);
    await _settleBackgroundForTests();
    expect(m.sideband.injectMessage).not.toHaveBeenCalled();
    expect(rows('high_risk_emergency')).toHaveLength(1);
    expect(emergencyAlerts()).toHaveLength(1);
  });
});

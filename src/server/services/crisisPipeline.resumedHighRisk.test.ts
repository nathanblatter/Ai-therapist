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
const { SAFETY_PROTOCOL_GUIDANCE, clearSteeringState, deliverPendingSteer, _pendingSteerCountForTests } = await import(
  './crisisIntervention.service.js'
);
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
type Protocol = { injected: boolean; owed: boolean; neverInjected: boolean };
const NO_PROTOCOL: Protocol = { injected: false, owed: false, neverInjected: false };
const finishing = (
  sessionId: string,
  messageId: number,
  record: Partial<typeof NOTHING> & { respondActs?: boolean; protocol?: Protocol; highCard?: boolean },
  lateSeconds: number,
  live = true,
  extra: { turnAt?: Date; unflagStands?: boolean } = {},
) =>
  runCrisisPipeline({ sessionId, messageId, content: '' }, 'realtime', {
    completing: {
      verdict: HIGH as never,
      live,
      lateSeconds,
      turnAt: extra.turnAt ?? turnAt,
      historyId: HID,
      record: { ...NOTHING, ...record },
      ...(extra.unflagStands === undefined ? {} : { unflagStands: extra.unflagStands }),
    },
  });
/** Everything the staff side of a high response leaves on record. */
const STAFF_SIDE = { flag: true, autoFlag: true, respond: true, page: true, card: true, respondActs: true };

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
  m.sideband.isConnected.mockReturnValue(true);
  m.sideband.tryInject.mockResolvedValue(true);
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
  it('past the one limit (5 minutes), nothing on record: everything for staff is done, the safety protocol is NOT injected', async () => {
    const t = newTurn();
    m.sideband.getActiveConnections.mockReturnValue([t.sessionId]);
    const r = await finishing(t.sessionId, t.messageId, {}, 301);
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
    expect(r.steerPending).toBeUndefined();
  });

  // Wave 4: the 60 s resumed-steer limit and the 5 minute owed-steer limit
  // were two rules for one thing. A backstop pass 3 minutes on is inside the
  // one limit, as an owed steer of the same age would be.
  it('3 minutes late, nothing on record, call live: the safety protocol is injected ONCE, inside the one limit', async () => {
    const t = newTurn();
    m.sideband.getActiveConnections.mockReturnValue([t.sessionId]);
    const r = await finishing(t.sessionId, t.messageId, {}, 200);
    await _settleBackgroundForTests();
    expect(protocolInjections()).toHaveLength(1);
    expect(rows('safety_protocol')).toHaveLength(1);
    expect(rows('high_risk_emergency')).toHaveLength(1);
    expect(r.steerNotDeliveredLate).toBeUndefined();
    expect(r.steerPending).toBeUndefined();
    clearSteeringState(t.sessionId);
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

// ---- harness wave 4, audit row 16: a resumed response is only done when it
// ---- was really made --------------------------------------------------------

describe('IDENTITY: the on-time pass of a high turn does what it did before wave 4, in the same order', () => {
  /** Every side effect of the pass, in order, as short tokens. */
  const trace = (sessionId: string): string[] => {
    const events: Array<{ order: number; token: string }> = [];
    const add = (
      mock: { mock: { calls: unknown[][]; invocationCallOrder: number[] } },
      name: (c: unknown[]) => string | null,
    ) =>
      mock.mock.calls.forEach((c, i) => {
        const token = name(c);
        if (token) events.push({ order: mock.mock.invocationCallOrder[i], token });
      });
    add(m.emitCrisisResources, (c) => `card:${(c[1] as { reason: string }).reason}`);
    add(m.pageHighRisk, () => 'page');
    add(m.logInterventionAction, (c) => {
      const d = (c[2] ?? {}) as Record<string, unknown>;
      return `row:${String(c[1])}${d.delivered === false ? `:undelivered:${String(d.reason)}` : ''}`;
    });
    add(m.sideband.injectMessage, (c) => (c[2] === SAFETY_PROTOCOL_GUIDANCE ? 'inject:protocol' : 'inject:other'));
    add(m.sideband.tryInject, () => 'tryInject');
    add(m.broadcast, (c) => `emit:${String(c[1])}`);
    add(m.flagSessionCrisis, () => 'flag');
    add(m.maybeSteerSession, (c) => `steer:${c.length}`);
    add(m.maybeRequireRiskCheck, () => 'ladder');
    add(m.enqueueWorkItem, () => 'work_item');
    add(m.markResponseDone, (c) => `done:${String(c[0] === sessionId)}`);
    add(m.scheduleResponseCompletion, () => 'schedule_completion');
    return events.sort((a, b) => a.order - b.order).map((e) => e.token);
  };

  // These two lists were produced by running THIS test against origin/main
  // 535a714d (the source files of this package reverted): the on-time pass
  // is unchanged, call for call and in order.
  it('sideband connected: card, page, record row, protocol into the live call, alert, monitoring, done', async () => {
    const t = newTurn();
    m.sideband.getActiveConnections.mockReturnValue([t.sessionId]);
    const r = await runCrisisPipeline(t, 'realtime');
    await _settleBackgroundForTests();
    expect(r).toEqual({
      riskScore: 85,
      severity: 'high',
      factors: ['f'],
      flagged: true,
      steeringGuidance: null,
      assessmentStatus: 'scored',
    });
    expect(trace(t.sessionId)).toEqual(ON_TIME_CONNECTED);
    // The high-risk response is called as it always was: no `resumed`.
    expect(m.maybeSteerSession.mock.calls[0]).toHaveLength(4);
    clearSteeringState(t.sessionId);
  });

  it('no sideband yet: the protocol is held (and owed), the response is still marked done at once', async () => {
    const t = newTurn();
    const r = await runCrisisPipeline(t, 'realtime');
    await _settleBackgroundForTests();
    expect(r).toEqual({
      riskScore: 85,
      severity: 'high',
      factors: ['f'],
      flagged: true,
      steeringGuidance: null,
      assessmentStatus: 'scored',
    });
    expect(trace(t.sessionId)).toEqual(ON_TIME_HELD);
    // Held for this session: it is delivered when its socket opens.
    expect(await deliverPendingSteer(t.sessionId, 'reconnect')).toBe(true);
    clearSteeringState(t.sessionId);
  });
});

const ON_TIME_CONNECTED: string[] = [
  'card:high_risk',
  'page',
  'emit:session:risk-score-updated',
  'steer:4',
  'ladder',
  'flag',
  'row:auto_flag',
  'emit:session:crisis-detected',
  'emit:session:crisis-event-created',
  'card:high_risk',
  'row:high_risk_emergency',
  'inject:protocol',
  'row:safety_protocol',
  'emit:session:crisis-emergency',
  'row:monitoring_increased',
  'work_item',
  'done:true',
];
const ON_TIME_HELD: string[] = [
  'card:high_risk',
  'page',
  'emit:session:risk-score-updated',
  'steer:4',
  'ladder',
  'flag',
  'row:auto_flag',
  'emit:session:crisis-detected',
  'emit:session:crisis-event-created',
  'card:high_risk',
  'row:high_risk_emergency',
  'emit:session:crisis-emergency',
  'row:monitoring_increased',
  'work_item',
  'done:true',
];

describe('(i) "steer on record" for a HIGH verdict means the safety protocol REACHED THE MODEL', () => {
  it('the protocol is only OWED: no second copy is injected, and the response is NOT done (steerPending)', async () => {
    const t = newTurn();
    m.sideband.getActiveConnections.mockReturnValue([t.sessionId]);
    const r = await finishing(
      t.sessionId,
      t.messageId,
      { ...STAFF_SIDE, steer: true, protocol: { ...NO_PROTOCOL, owed: true } },
      20,
    );
    await _settleBackgroundForTests();
    expect(r.steerPending).toBe(true);
    expect(r.steerNeverDelivered).toBeUndefined();
    expect(r.steerNotDeliveredLate).toBeUndefined();
    // Never a direct injection beside the debt.
    expect(protocolInjections()).toHaveLength(0);
    expect(rows('high_risk_emergency')).toHaveLength(0);
    clearSteeringState(t.sessionId);
  });

  it('owed, and this process holds the copy and the sideband: the OWED-STEER mechanism delivers it, once', async () => {
    const heldBefore = _pendingSteerCountForTests();
    const t = newTurn();
    // The on-time pass: no sideband, so the protocol is held.
    await runCrisisPipeline(t, 'realtime');
    await _settleBackgroundForTests();
    expect(_pendingSteerCountForTests()).toBe(heldBefore + 1);
    expect(m.sideband.tryInject).not.toHaveBeenCalled();
    // The resumed pass, the sideband now open here.
    m.sideband.getActiveConnections.mockReturnValue([t.sessionId]);
    m.sideband.isConnected.mockReturnValue(true);
    const r = await finishing(
      t.sessionId,
      t.messageId,
      { ...STAFF_SIDE, steer: true, protocol: { ...NO_PROTOCOL, owed: true } },
      20,
    );
    await _settleBackgroundForTests();
    // Through deliverPendingSteer (tryInject), never injectMessage: one copy.
    const sent = m.sideband.tryInject.mock.calls.filter((c) => c[2] === SAFETY_PROTOCOL_GUIDANCE);
    expect(sent).toHaveLength(1);
    expect(protocolInjections()).toHaveLength(0);
    expect(_pendingSteerCountForTests()).toBe(heldBefore);
    // The pipeline does not call that "done" itself: the caller reads the
    // record again (unknownTurnRescore settleSteer).
    expect(r.steerPending).toBe(true);
    clearSteeringState(t.sessionId);
  });

  it('owed, and this instance does NOT hold the sideband: nothing is tried here (the held copy is kept), still pending', async () => {
    const heldBefore = _pendingSteerCountForTests();
    const t = newTurn();
    await runCrisisPipeline(t, 'realtime');
    await _settleBackgroundForTests();
    m.sideband.isConnected.mockReturnValue(false);
    const r = await finishing(
      t.sessionId,
      t.messageId,
      { ...STAFF_SIDE, steer: true, protocol: { ...NO_PROTOCOL, owed: true } },
      20,
    );
    await _settleBackgroundForTests();
    expect(m.sideband.tryInject).not.toHaveBeenCalled();
    expect(_pendingSteerCountForTests()).toBe(heldBefore + 1);
    expect(r.steerPending).toBe(true);
    clearSteeringState(t.sessionId);
  });

  it('held by THIS process and nothing on record (the debt write was lost): owed, not delivered', async () => {
    const heldBefore = _pendingSteerCountForTests();
    const t = newTurn();
    await runCrisisPipeline(t, 'realtime');
    await _settleBackgroundForTests();
    m.sideband.isConnected.mockReturnValue(false);
    const r = await finishing(t.sessionId, t.messageId, { ...STAFF_SIDE, protocol: NO_PROTOCOL }, 5);
    await _settleBackgroundForTests();
    expect(r.steerPending).toBe(true);
    // Not held a second time, not injected.
    expect(_pendingSteerCountForTests()).toBe(heldBefore + 1);
    expect(protocolInjections()).toHaveLength(0);
    clearSteeringState(t.sessionId);
  });

  it('the debt was closed as NEVER INJECTED: the response is reported as steer-never-delivered, nothing is injected', async () => {
    const t = newTurn();
    m.sideband.getActiveConnections.mockReturnValue([t.sessionId]);
    const r = await finishing(
      t.sessionId,
      t.messageId,
      { ...STAFF_SIDE, protocol: { ...NO_PROTOCOL, neverInjected: true } },
      200,
    );
    await _settleBackgroundForTests();
    expect(r.steerNeverDelivered).toBe('owed_steer_never_injected');
    expect(r.steerPending).toBeUndefined();
    expect(protocolInjections()).toHaveLength(0);
    expect(m.sideband.tryInject).not.toHaveBeenCalled();
  });

  it('a later delivery beats an earlier never-injected debt: delivered', async () => {
    const t = newTurn();
    const r = await finishing(
      t.sessionId,
      t.messageId,
      { ...STAFF_SIDE, protocol: { injected: true, owed: false, neverInjected: true } },
      200,
    );
    await _settleBackgroundForTests();
    expect(r.steerNeverDelivered).toBeUndefined();
    expect(r.steerPending).toBeUndefined();
    expect(r.steerNotDeliveredLate).toBeUndefined();
  });

  it('a MEDIUM risk steer on record (delivered or owed) never stands in for the safety protocol', async () => {
    const t = newTurn();
    m.sideband.getActiveConnections.mockReturnValue([t.sessionId]);
    // `steer`: a risk_steering row, or debt, since the turn. No protocol.
    const r = await finishing(t.sessionId, t.messageId, { ...STAFF_SIDE, steer: true, protocol: NO_PROTOCOL }, 20);
    await _settleBackgroundForTests();
    expect(protocolInjections()).toHaveLength(1);
    expect(rows('safety_protocol')).toHaveLength(1);
    // The staff side was on record: only the steer is made. No second
    // record row, card, page or dashboard alert.
    expect(rows('high_risk_emergency')).toHaveLength(0);
    expect(emergencyAlerts()).toHaveLength(0);
    expect(m.emitCrisisResources).not.toHaveBeenCalled();
    expect(m.pageHighRisk).not.toHaveBeenCalled();
    expect(r.steerPending).toBeUndefined();
    clearSteeringState(t.sessionId);
  });

  it('nothing of the protocol on record and no sideband: held, DATED AT THE TURN, and the response stays open', async () => {
    const heldBefore = _pendingSteerCountForTests();
    const t = newTurn();
    // The turn was scored 200 s ago.
    const scoredAt = new Date(Date.now() - 200_000);
    const r = await finishing(t.sessionId, t.messageId, { ...STAFF_SIDE, protocol: NO_PROTOCOL }, 200, true, {
      turnAt: scoredAt,
    });
    await _settleBackgroundForTests();
    expect(r.steerPending).toBe(true);
    expect(_pendingSteerCountForTests()).toBe(heldBefore + 1);
    // Inside 5 minutes of the TURN the held copy is delivered when a socket opens...
    m.sideband.isConnected.mockReturnValue(true);
    expect(await deliverPendingSteer(t.sessionId, 'reconnect')).toBe(true);
    clearSteeringState(t.sessionId);
  });

  it('...and a copy held for a turn older than the limit is never sent: the limit runs from the turn, not from the late request', async () => {
    const t = newTurn();
    // The pass believes the turn is 200 s old, but its row is 6 minutes old:
    // the copy is dated at the row.
    const scoredAt = new Date(Date.now() - 6 * 60_000);
    await finishing(t.sessionId, t.messageId, { ...STAFF_SIDE, protocol: NO_PROTOCOL }, 200, true, {
      turnAt: scoredAt,
    });
    await _settleBackgroundForTests();
    m.sideband.isConnected.mockReturnValue(true);
    expect(await deliverPendingSteer(t.sessionId, 'reconnect')).toBe(false);
    expect(m.sideband.tryInject).not.toHaveBeenCalled();
    clearSteeringState(t.sessionId);
  });

  it('chat is unchanged: its protocol rides in the request, nothing is pending and no voice step runs', async () => {
    const t = newTurn();
    const r = await runCrisisPipeline({ sessionId: t.sessionId, messageId: t.messageId, content: '' }, 'chat', {
      completing: {
        verdict: HIGH as never,
        live: true,
        lateSeconds: 5,
        turnAt,
        historyId: HID,
        record: { ...NOTHING, ...STAFF_SIDE, respond: false, protocol: { ...NO_PROTOCOL, owed: true } },
      },
    });
    await _settleBackgroundForTests();
    expect(r.steerPending).toBeUndefined();
    expect(r.steerNeverDelivered).toBeUndefined();
    expect(m.sideband.tryInject).not.toHaveBeenCalled();
    clearSteeringState(t.sessionId);
  });
});

describe('(v) "card on record" for a resumed HIGH response is THIS turn\'s high card', () => {
  it('a medium, vendor-stop or replay row (card true, highCard false) does not satisfy it: the high card is sent', async () => {
    const t = newTurn();
    await finishing(t.sessionId, t.messageId, { card: true, highCard: false }, 200);
    await _settleBackgroundForTests();
    expect(m.emitCrisisResources).toHaveBeenCalled();
    expect(m.emitCrisisResources.mock.calls.every((c) => (c[1] as { reason: string }).reason === 'high_risk')).toBe(
      true,
    );
  });

  it('the high card itself is on record: not sent again', async () => {
    const t = newTurn();
    await finishing(t.sessionId, t.messageId, { card: true, highCard: true }, 200);
    await _settleBackgroundForTests();
    expect(m.emitCrisisResources).not.toHaveBeenCalled();
  });
});

describe('(iii) a staff unflag that was not about this turn does not stop its flag', () => {
  it("by default (the unflag stands) the flag is guarded by the turn's time; with unflagStands false it is not", async () => {
    const a = newTurn();
    await finishing(a.sessionId, a.messageId, {}, 20);
    const b = newTurn();
    await finishing(b.sessionId, b.messageId, {}, 20, true, { unflagStands: false });
    await _settleBackgroundForTests();
    const optionsOf = (i: number) => m.flagSessionCrisis.mock.calls[i][8] as Record<string, unknown>;
    expect(optionsOf(0)).toMatchObject({ retry: true, attemptedAt: turnAt, historyId: HID });
    expect(optionsOf(1)).toMatchObject({ retry: true, historyId: HID });
    expect(optionsOf(1)).not.toHaveProperty('attemptedAt');
  });
});

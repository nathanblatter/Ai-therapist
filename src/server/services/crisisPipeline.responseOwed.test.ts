// Audit row 16, path (a): the pipeline fails AFTER a turn scored medium or
// high. Before this, whatever came after the failing step did not happen and
// one integrity event was all that was left. Now:
//   1. each step after the score is guarded on its own: one that throws is
//      named, and every other step still runs;
//   2. the response stays owed (the scorer is asked to store the verdict with
//      the score; the pipeline marks it done only when every step ran) and is
//      handed to the backstop when a step failed;
//   3. finishing it (`completing`) does nothing twice: what is on record for
//      the turn is not repeated.
// Every collaborator is mocked (the harness of crisisPipeline.unknowns.test.ts).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const m = vi.hoisted(() => ({
  analyzeMessageRisk: vi.fn(),
  flagSessionCrisis: vi.fn(),
  logInterventionAction: vi.fn(),
  maybeSteerSession: vi.fn(),
  shouldSteer: vi.fn(),
  buildChatSteeringGuidance: vi.fn(),
  maybeRequireRiskCheck: vi.fn(),
  executeGraduatedResponse: vi.fn(),
  getRecentSessionMessages: vi.fn(),
  getSessionCrisisState: vi.fn(),
  isDemoAccountSession: vi.fn(),
  getSessionAccessInfo: vi.fn(),
  enqueueWorkItem: vi.fn(),
  pageHighRisk: vi.fn(async (..._args: unknown[]) => ({ outcome: 'paged' })),
  retryCrisisRecord: vi.fn(),
  recordRecoveryDisclosure: vi.fn(),
  incidentHasCrisisAdverseEvent: vi.fn(),
  noteIntegrityEvent: vi.fn(),
  emitCrisisResources: vi.fn(),
  markResponseDone: vi.fn(async () => undefined),
  scheduleResponseCompletion: vi.fn(),
}));

vi.mock('./crisisDetection.service.js', () => ({
  analyzeMessageRisk: m.analyzeMessageRisk,
  flagSessionCrisis: m.flagSessionCrisis,
  logInterventionAction: m.logInterventionAction,
}));
vi.mock('./crisisIntervention.service.js', () => ({
  maybeSteerSession: m.maybeSteerSession,
  shouldSteer: m.shouldSteer,
  buildChatSteeringGuidance: m.buildChatSteeringGuidance,
  maybeRequireRiskCheck: m.maybeRequireRiskCheck,
  executeGraduatedResponse: m.executeGraduatedResponse,
  CHAT_SAFETY_PROTOCOL_GUIDANCE: 'CHAT_HIGH_GUIDANCE',
  subjectGuidance: () => null,
  subjectLabel: () => null,
}));
vi.mock('../db/index.js', () => ({
  getRecentSessionMessages: m.getRecentSessionMessages,
  getSessionCrisisState: m.getSessionCrisisState,
  getSessionHighFlagSubjects: vi.fn(async () => []),
  getSessionFlagEscalations: vi.fn(async () => []),
  isDemoAccountSession: m.isDemoAccountSession,
  getSessionAccessInfo: m.getSessionAccessInfo,
  getSessionCheckin: vi.fn(async () => null),
  recordRecoveryDisclosure: m.recordRecoveryDisclosure,
  incidentHasCrisisAdverseEvent: m.incidentHasCrisisAdverseEvent,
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

const { runCrisisPipeline, _resetEarlyPageStateForTests, _trackResponsesInTests, LATE_RESPONSE_NOTE } = await import(
  './crisisPipeline.service.js'
);
const { _settleBackgroundForTests } = await import('../utils/backgroundWork.js');
const { clearCrisisResourceState } = await import('./crisisResources.js');

let seq = 0;
const turn = () => ({ sessionId: `owed_${++seq}`, messageId: 900 + seq, content: 'yes' });
const verdict = (riskScore: number, severity: string, extra: Record<string, unknown> = {}) => ({
  riskScore,
  severity,
  factors: ['f'],
  breakdown: {},
  assessmentStatus: 'scored' as const,
  sessionFlaggedHigh: false,
  ...extra,
});
const NOTHING = { steer: false, ladder: false, flag: false, autoFlag: false, respond: false, page: false, card: false };
const actions = (type: string) => m.logInterventionAction.mock.calls.filter((c) => c[1] === type);

beforeEach(() => {
  vi.clearAllMocks();
  _resetEarlyPageStateForTests();
  clearCrisisResourceState();
  _trackResponsesInTests(true);
  (global as unknown as { io: unknown }).io = { to: vi.fn(() => ({ emit: vi.fn() })) };
  m.isDemoAccountSession.mockResolvedValue(false);
  m.getRecentSessionMessages.mockResolvedValue([]);
  m.getSessionCrisisState.mockResolvedValue({ crisis_flagged: false, crisis_severity: null, crisis_risk_score: null });
  m.getSessionAccessInfo.mockResolvedValue({ status: 'active', user_id: 42, session_type: 'voice' });
  m.enqueueWorkItem.mockResolvedValue(null);
  m.buildChatSteeringGuidance.mockImplementation((s: number) => `CHAT_STEER_${s}`);
  m.shouldSteer.mockReturnValue(true);
  m.maybeSteerSession.mockResolvedValue(true);
  m.maybeRequireRiskCheck.mockResolvedValue(null);
  m.executeGraduatedResponse.mockResolvedValue(undefined);
  m.logInterventionAction.mockResolvedValue(undefined);
  m.recordRecoveryDisclosure.mockResolvedValue({ recorded: false, eventId: null, stampedScore: null });
  m.incidentHasCrisisAdverseEvent.mockResolvedValue(false);
  m.flagSessionCrisis.mockResolvedValue('written');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(async () => {
  await _settleBackgroundForTests();
  _trackResponsesInTests(false);
  vi.restoreAllMocks();
});

describe('nothing is broken: the turn is exactly what it was, and its debt is closed', () => {
  it.each(['medium', 'high'] as const)('a %s turn: every step once, then marked done', async (severity) => {
    m.analyzeMessageRisk.mockResolvedValue(verdict(severity === 'high' ? 85 : 55, severity));
    const t = turn();
    const r = await runCrisisPipeline(t, 'realtime');
    await _settleBackgroundForTests();
    expect(r.responseIncomplete).toBeUndefined();
    expect(r.flagged).toBe(true);
    expect(m.flagSessionCrisis).toHaveBeenCalledTimes(1);
    // The call it always made: eight arguments, no retry option.
    expect(m.flagSessionCrisis.mock.calls[0]).toHaveLength(8);
    expect(m.maybeSteerSession).toHaveBeenCalledTimes(1);
    expect(m.executeGraduatedResponse).toHaveBeenCalledTimes(1);
    expect(actions('auto_flag')).toHaveLength(1);
    expect(m.pageHighRisk).toHaveBeenCalledTimes(severity === 'high' ? 1 : 0);
    expect(m.noteIntegrityEvent).not.toHaveBeenCalled();
    // The scorer was asked to store the verdict with the score...
    expect(m.analyzeMessageRisk.mock.calls[0][0]).toMatchObject({ track_response: true });
    // ...and the response is marked done, not handed to the backstop.
    expect(m.markResponseDone).toHaveBeenCalledTimes(1);
    expect(m.markResponseDone).toHaveBeenCalledWith(t.sessionId, t.messageId);
    expect(m.scheduleResponseCompletion).not.toHaveBeenCalled();
  });

  it('a calm or low turn owes nothing: no mark is settled', async () => {
    m.analyzeMessageRisk.mockResolvedValue(verdict(30, 'low'));
    await runCrisisPipeline(turn(), 'chat');
    await _settleBackgroundForTests();
    expect(m.markResponseDone).not.toHaveBeenCalled();
    expect(m.scheduleResponseCompletion).not.toHaveBeenCalled();
  });

  it('outside a test that asks, nothing is tracked (no database write from unrelated suites)', async () => {
    _trackResponsesInTests(false);
    m.analyzeMessageRisk.mockResolvedValue(verdict(85, 'high'));
    await runCrisisPipeline(turn(), 'chat');
    await _settleBackgroundForTests();
    expect(m.analyzeMessageRisk.mock.calls[0][0]).not.toHaveProperty('track_response');
    expect(m.markResponseDone).not.toHaveBeenCalled();
  });
});

describe('one step throws after the score: the others still run, and the response stays owed', () => {
  it('voice, the steer throws: the ladder, the flag, the graduated response and the page all still happen', async () => {
    m.analyzeMessageRisk.mockResolvedValue(verdict(85, 'high'));
    m.maybeSteerSession.mockRejectedValue(new Error('sideband exploded'));
    const t = turn();
    const r = await runCrisisPipeline(t, 'realtime');
    await _settleBackgroundForTests();
    expect(r.responseIncomplete).toEqual(['steer']);
    expect(r.severity).toBe('high');
    expect(r.flagged).toBe(true);
    expect(m.maybeRequireRiskCheck).toHaveBeenCalledTimes(1);
    expect(m.flagSessionCrisis).toHaveBeenCalledTimes(1);
    expect(actions('auto_flag')).toHaveLength(1);
    expect(m.executeGraduatedResponse).toHaveBeenCalledTimes(1);
    expect(m.pageHighRisk).toHaveBeenCalledTimes(1);
    expect(m.emitCrisisResources).toHaveBeenCalledTimes(1);
    expect(m.noteIntegrityEvent).toHaveBeenCalledWith({
      sessionId: t.sessionId,
      messageId: t.messageId,
      kind: 'pipeline_error_after_scoring',
      reason: null,
      detail: { channel: 'realtime', assessment_status: 'scored', steps: 'steer', response_owed: true },
    });
    // Not marked done: handed to the backstop with the verdict.
    expect(m.markResponseDone).not.toHaveBeenCalled();
    expect(m.scheduleResponseCompletion).toHaveBeenCalledTimes(1);
    expect(m.scheduleResponseCompletion.mock.calls[0][0]).toMatchObject({
      sessionId: t.sessionId,
      messageId: t.messageId,
      channel: 'realtime',
      failedSteps: ['steer'],
      hasRow: true,
      verdict: { riskScore: 85, severity: 'high' },
    });
  });

  it('chat, the steer log throws: the guidance is still returned, and the flag still happens', async () => {
    m.analyzeMessageRisk.mockResolvedValue(verdict(55, 'medium'));
    m.logInterventionAction.mockImplementation(async (_s: string, type: string) => {
      if (type === 'risk_steering') throw new Error('insert failed');
    });
    const r = await runCrisisPipeline(turn(), 'chat');
    await _settleBackgroundForTests();
    expect(r.steeringGuidance).toBe('CHAT_STEER_55');
    expect(r.flagged).toBe(true);
    expect(r.responseIncomplete).toEqual(['steer']);
    expect(m.flagSessionCrisis).toHaveBeenCalledTimes(1);
    expect(m.scheduleResponseCompletion).toHaveBeenCalledTimes(1);
  });

  it('the ladder, the flag rule, the auto_flag row and the work item each fail alone without stopping the rest', async () => {
    m.getSessionCrisisState.mockResolvedValue({ crisis_flagged: false, crisis_severity: null, crisis_risk_score: 0 });
    m.analyzeMessageRisk.mockResolvedValue(verdict(85, 'high'));
    m.maybeRequireRiskCheck.mockRejectedValue(new Error('ladder'));
    m.logInterventionAction.mockImplementation(async (_s: string, type: string) => {
      if (type === 'auto_flag') throw new Error('auto_flag');
    });
    m.getSessionAccessInfo.mockRejectedValue(new Error('work item'));
    const r = await runCrisisPipeline(turn(), 'realtime');
    await _settleBackgroundForTests();
    expect(r.responseIncomplete).toEqual(['ladder', 'auto_flag']);
    expect(m.maybeSteerSession).toHaveBeenCalledTimes(1);
    expect(m.flagSessionCrisis).toHaveBeenCalledTimes(1);
    expect(m.executeGraduatedResponse).toHaveBeenCalledTimes(1);
    expect(m.pageHighRisk).toHaveBeenCalledTimes(1);
    expect(r.flagged).toBe(true);
  });

  it('a MEDIUM flag write that fails used to be a log line: now the response stays owed', async () => {
    m.analyzeMessageRisk.mockResolvedValue(verdict(55, 'medium'));
    m.flagSessionCrisis.mockRejectedValue(new Error('pool timeout'));
    const r = await runCrisisPipeline(turn(), 'chat');
    await _settleBackgroundForTests();
    expect(r.responseIncomplete).toEqual(['flag']);
    expect(m.retryCrisisRecord).not.toHaveBeenCalled();
    expect(m.scheduleResponseCompletion).toHaveBeenCalledTimes(1);
  });

  it('a HIGH flag write that fails keeps its own retry (one writer, not two)', async () => {
    m.analyzeMessageRisk.mockResolvedValue(verdict(85, 'high'));
    m.flagSessionCrisis.mockRejectedValue(new Error('pool timeout'));
    const r = await runCrisisPipeline(turn(), 'chat');
    await _settleBackgroundForTests();
    expect(r.responseIncomplete).toBeUndefined();
    expect(m.retryCrisisRecord).toHaveBeenCalledTimes(1);
    expect(m.markResponseDone).toHaveBeenCalledTimes(1);
  });

  it('the risk row could not be written: the backstop is told there is no stored debt', async () => {
    m.analyzeMessageRisk.mockResolvedValue(verdict(85, 'high', { riskRowWritten: false }));
    m.maybeSteerSession.mockRejectedValue(new Error('x'));
    await runCrisisPipeline(turn(), 'realtime');
    await _settleBackgroundForTests();
    expect(m.scheduleResponseCompletion.mock.calls[0][0]).toMatchObject({ hasRow: false });
  });
});

describe('finishing an owed response (options.completing): nothing twice', () => {
  const completing = (v: ReturnType<typeof verdict>, record: Partial<typeof NOTHING>, live = true) => ({
    completing: {
      verdict: v as never,
      live,
      lateSeconds: 200,
      turnAt: new Date('2026-12-22T10:00:00Z'),
      historyId: 77,
      record: { ...NOTHING, ...record },
    },
  });

  it('everything is on record (only the "done" mark was lost): nothing is done again', async () => {
    // The session as the first pass left it: flagged high at this score.
    m.getSessionCrisisState.mockResolvedValue({
      crisis_flagged: true,
      crisis_severity: 'high',
      crisis_risk_score: 85,
    });
    const r = await runCrisisPipeline(
      turn(),
      'realtime',
      completing(verdict(85, 'high'), {
        steer: true,
        ladder: true,
        flag: true,
        autoFlag: true,
        respond: true,
        page: true,
        card: true,
      }),
    );
    await _settleBackgroundForTests();
    expect(r.responseIncomplete).toBeUndefined();
    expect(m.analyzeMessageRisk).not.toHaveBeenCalled();
    expect(m.emitCrisisResources).not.toHaveBeenCalled();
    expect(m.maybeSteerSession).not.toHaveBeenCalled();
    expect(m.maybeRequireRiskCheck).not.toHaveBeenCalled();
    expect(m.flagSessionCrisis).not.toHaveBeenCalled();
    expect(actions('auto_flag')).toHaveLength(0);
    expect(m.executeGraduatedResponse).not.toHaveBeenCalled();
    expect(m.pageHighRisk).not.toHaveBeenCalled();
    // The caller owns the mark of a response it is finishing.
    expect(m.markResponseDone).not.toHaveBeenCalled();
    expect(m.scheduleResponseCompletion).not.toHaveBeenCalled();
  });

  it('nothing is on record (the process stopped right after the score): the whole response is made, once, and says it is late', async () => {
    const t = turn();
    const r = await runCrisisPipeline(t, 'realtime', completing(verdict(85, 'high'), {}));
    await _settleBackgroundForTests();
    expect(r.flagged).toBe(true);
    expect(m.emitCrisisResources).toHaveBeenCalledTimes(1);
    expect(m.maybeSteerSession).toHaveBeenCalledTimes(1);
    expect(m.flagSessionCrisis).toHaveBeenCalledTimes(1);
    // Guarded against a second flag event for the same message, and against
    // undoing a staff unflag made after the turn.
    expect(m.flagSessionCrisis.mock.calls[0][8]).toEqual({
      retry: true,
      attemptedAt: new Date('2026-12-22T10:00:00Z'),
    });
    expect(String(m.flagSessionCrisis.mock.calls[0][7])).toContain(LATE_RESPONSE_NOTE);
    expect(actions('auto_flag')[0][2]).toMatchObject({ trigger: 'response_completed_late', lateSeconds: 200 });
    expect(m.executeGraduatedResponse).toHaveBeenCalledTimes(1);
    expect(m.pageHighRisk).toHaveBeenCalledTimes(1);
    expect(m.pageHighRisk.mock.calls[0][2]).toMatchObject({
      trigger: 'response_completed_late',
      lateResponseSeconds: 200,
      responseHistoryId: 77,
    });
    // The graduated response is told the page was already asked for.
    expect(m.executeGraduatedResponse.mock.calls[0][3]).toMatchObject({ pageAlreadyRequested: true });
  });

  it('the flag landed and what follows it did not: no second flag event, but the response and the alert row are made', async () => {
    m.getSessionCrisisState.mockResolvedValue({
      crisis_flagged: true,
      crisis_severity: 'high',
      crisis_risk_score: 85,
    });
    const r = await runCrisisPipeline(
      turn(),
      'realtime',
      completing(verdict(85, 'high'), { flag: true, steer: true, card: true, page: true }),
    );
    await _settleBackgroundForTests();
    expect(m.flagSessionCrisis).not.toHaveBeenCalled();
    expect(actions('auto_flag')).toHaveLength(1);
    expect(m.executeGraduatedResponse).toHaveBeenCalledTimes(1);
    expect(m.executeGraduatedResponse.mock.calls[0][3]).toMatchObject({ pageAlreadyRequested: true });
    expect(m.pageHighRisk).not.toHaveBeenCalled();
    expect(m.maybeSteerSession).not.toHaveBeenCalled();
    expect(r.flagged).toBe(true);
  });

  it('staff unflagged the session after the turn: the flag is not put back and nothing that follows a flag runs', async () => {
    m.flagSessionCrisis.mockResolvedValue('skipped_unflagged');
    await runCrisisPipeline(turn(), 'realtime', completing(verdict(55, 'medium'), { steer: true, ladder: true }));
    await _settleBackgroundForTests();
    expect(m.flagSessionCrisis).toHaveBeenCalledTimes(1);
    expect(actions('auto_flag')).toHaveLength(0);
    expect(m.executeGraduatedResponse).not.toHaveBeenCalled();
    expect(m.enqueueWorkItem).not.toHaveBeenCalled();
  });

  it('the session has ended: flagged and paged, nothing steered', async () => {
    await runCrisisPipeline(turn(), 'realtime', completing(verdict(85, 'high'), {}, false));
    await _settleBackgroundForTests();
    expect(m.maybeSteerSession).not.toHaveBeenCalled();
    expect(m.maybeRequireRiskCheck).not.toHaveBeenCalled();
    expect(m.flagSessionCrisis).toHaveBeenCalledTimes(1);
    expect(m.pageHighRisk).toHaveBeenCalledTimes(1);
  });

  it('a step fails again: the result says so, so the caller keeps the response owed', async () => {
    m.maybeSteerSession.mockRejectedValue(new Error('still down'));
    const r = await runCrisisPipeline(turn(), 'realtime', completing(verdict(55, 'medium'), {}));
    await _settleBackgroundForTests();
    expect(r.responseIncomplete).toEqual(['steer']);
    // The pass that is finishing does not schedule itself again.
    expect(m.scheduleResponseCompletion).not.toHaveBeenCalled();
  });
});

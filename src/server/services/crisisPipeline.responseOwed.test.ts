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
// "A step failed" is tested with the failures the real functions make:
// flagSessionCrisis throws; logInterventionAction and executeGraduatedResponse
// swallow their errors and answer false. What the pipeline cannot tell (a
// voice steer that was not delivered) is tested as NOT keeping the debt.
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
  resumeSafetyProtocolSteer: vi.fn(),
  deliverPendingSteer: vi.fn(),
  ladderRequirementPastWindow: vi.fn((..._args: unknown[]) => false),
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
  touchResponseAct: vi.fn(async (..._args: unknown[]) => true),
}));
vi.mock('../db/unknownTurns.queries.js', () => ({ touchResponseAct: m.touchResponseAct }));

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
  resumeSafetyProtocolSteer: m.resumeSafetyProtocolSteer,
  deliverPendingSteer: m.deliverPendingSteer,
  ladderRequirementPastWindow: m.ladderRequirementPastWindow,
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
const { _forceHarnessStateSwitchForTests, LADDER_COMPLETION_CONFIG_KEY } = await import('./harnessStateSwitches.js');
const { clearCrisisResourceState } = await import('./crisisResources.js');

let seq = 0;
/** The id the scorer reports for the turn's risk row. */
const HID = 7777;
const turn = () => ({ sessionId: `owed_${++seq}`, messageId: 900 + seq, content: 'yes' });
const verdict = (riskScore: number, severity: string, extra: Record<string, unknown> = {}) => ({
  riskScore,
  severity,
  factors: ['f'],
  breakdown: {},
  assessmentStatus: 'scored' as const,
  sessionFlaggedHigh: false,
  // The scorer says which risk row it wrote: the debt is settled by that id.
  riskHistoryId: HID,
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
  m.resumeSafetyProtocolSteer.mockResolvedValue('sent');
  m.deliverPendingSteer.mockResolvedValue(false);
  m.ladderRequirementPastWindow.mockReturnValue(false);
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
    // By the risk row's own id, never by (session, message id).
    expect(m.markResponseDone).toHaveBeenCalledWith(t.sessionId, HID);
    expect(m.scheduleResponseCompletion).not.toHaveBeenCalled();
    // The page asked for when the turn scored says which turn it is for.
    if (severity === 'high') {
      expect(m.pageHighRisk.mock.calls[0][2]).toMatchObject({ turnMessageId: String(t.messageId) });
    }
  });

  it('a turn with NO message id (a check-in, an unsaved voice turn) is settled by its row id too', async () => {
    m.analyzeMessageRisk.mockResolvedValue(verdict(55, 'medium'));
    const t = { ...turn(), messageId: null };
    await runCrisisPipeline(t, 'realtime');
    await _settleBackgroundForTests();
    expect(m.markResponseDone).toHaveBeenCalledWith(t.sessionId, HID);
  });

  it('the scorer did not say which row it wrote: nothing is marked by guesswork', async () => {
    m.analyzeMessageRisk.mockResolvedValue(verdict(55, 'medium', { riskHistoryId: undefined }));
    await runCrisisPipeline(turn(), 'realtime');
    await _settleBackgroundForTests();
    expect(m.markResponseDone).not.toHaveBeenCalled();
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
      historyId: HID,
      verdict: { riskScore: 85, severity: 'high' },
    });
    // What this pass did carry out (read only when the turn has no row).
    const done = m.scheduleResponseCompletion.mock.calls[0][0].doneSteps as string[];
    // (The high card is not listed: it goes out with the verdict and this
    // process's own once-per-session memory keeps it from going out twice.)
    expect([...done].sort()).toEqual(['auto_flag', 'flag', 'ladder', 'page', 'respond'].sort());
  });

  it("the 'auto_flag' row is NOT written (the real failure: the logger swallows it and answers false): owed", async () => {
    m.analyzeMessageRisk.mockResolvedValue(verdict(55, 'medium'));
    m.logInterventionAction.mockImplementation(async (_s: string, type: string) => type !== 'auto_flag');
    const r = await runCrisisPipeline(turn(), 'realtime');
    await _settleBackgroundForTests();
    expect(r.responseIncomplete).toEqual(['auto_flag']);
    expect(r.flagged).toBe(true);
    expect(m.executeGraduatedResponse).toHaveBeenCalledTimes(1);
    expect(m.markResponseDone).not.toHaveBeenCalled();
    expect(m.scheduleResponseCompletion).toHaveBeenCalledTimes(1);
    expect(m.scheduleResponseCompletion.mock.calls[0][0].doneSteps).not.toContain('auto_flag');
  });

  it('the high-risk response did not complete (the real failure: it swallows and answers false): owed', async () => {
    m.analyzeMessageRisk.mockResolvedValue(verdict(85, 'high'));
    m.executeGraduatedResponse.mockResolvedValue(false);
    const r = await runCrisisPipeline(turn(), 'realtime');
    await _settleBackgroundForTests();
    expect(r.responseIncomplete).toEqual(['respond']);
    expect(m.markResponseDone).not.toHaveBeenCalled();
    expect(m.scheduleResponseCompletion.mock.calls[0][0].doneSteps).not.toContain('respond');
  });

  it('NOT closed, and said so: a voice steer that was not delivered (false) does not keep the response owed', async () => {
    // maybeSteerSession answers false for a cooldown and a held steer as
    // well as for a failed send, so false cannot be read as "failed".
    m.analyzeMessageRisk.mockResolvedValue(verdict(55, 'medium'));
    m.maybeSteerSession.mockResolvedValue(false);
    const r = await runCrisisPipeline(turn(), 'realtime');
    await _settleBackgroundForTests();
    expect(r.responseIncomplete).toBeUndefined();
    expect(m.markResponseDone).toHaveBeenCalledTimes(1);
  });

  it('NOT closed, and said so: a work item that could not be filed does not keep the response owed', async () => {
    m.analyzeMessageRisk.mockResolvedValue(verdict(55, 'medium'));
    m.enqueueWorkItem.mockResolvedValue(null);
    const r = await runCrisisPipeline(turn(), 'realtime');
    await _settleBackgroundForTests();
    expect(m.enqueueWorkItem).toHaveBeenCalledTimes(1);
    // A first pass reopens a closed item, as always.
    expect(m.enqueueWorkItem.mock.calls[0][0]).toMatchObject({ reopen: true });
    expect(m.enqueueWorkItem.mock.calls[0][0]).not.toHaveProperty('reopenIfClosedBefore');
    expect(r.responseIncomplete).toBeUndefined();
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

  // Review F4: the retry of a failed high flag and a pass finishing the same
  // turn's response are two writers. Both name the turn's risk row, and
  // flagSessionCrisis writes one event per row (live:
  // unknownTurns.responses.live.test.ts).
  it('a HIGH flag write that fails on a turn with NO message id: its retry is keyed on the risk row', async () => {
    m.analyzeMessageRisk.mockResolvedValue(verdict(85, 'high'));
    m.flagSessionCrisis.mockRejectedValueOnce(new Error('pool timeout'));
    const t = { ...turn(), messageId: null };
    await runCrisisPipeline(t, 'realtime');
    await _settleBackgroundForTests();
    // The turn's own write: the eight arguments it always had.
    expect(m.flagSessionCrisis.mock.calls[0]).toHaveLength(8);
    const retry = m.retryCrisisRecord.mock.calls[0][0] as { write: () => Promise<string> };
    m.flagSessionCrisis.mockResolvedValueOnce('written');
    expect(await retry.write()).toBe('written');
    expect(m.flagSessionCrisis.mock.calls[1][5]).toBeNull();
    expect(m.flagSessionCrisis.mock.calls[1][8]).toMatchObject({ retry: true, historyId: HID });
    // And a pass finishing the same turn names the same row.
    await runCrisisPipeline({ ...t, content: '' }, 'realtime', {
      completing: {
        verdict: verdict(85, 'high') as never,
        live: true,
        lateSeconds: 5,
        turnAt: new Date('2026-12-22T10:00:00Z'),
        historyId: HID,
        record: { ...NOTHING },
      },
    });
    await _settleBackgroundForTests();
    expect(m.flagSessionCrisis.mock.calls[2][8]).toMatchObject({ retry: true, historyId: HID });
  });

  it('no risk row and no message id: the pass finishing the response asks this process whether the retry already wrote the flag', async () => {
    m.analyzeMessageRisk.mockResolvedValue(verdict(85, 'high', { riskRowWritten: false, riskHistoryId: undefined }));
    m.flagSessionCrisis.mockRejectedValueOnce(new Error('pool timeout'));
    const t = { ...turn(), messageId: null };
    await runCrisisPipeline(t, 'realtime');
    await _settleBackgroundForTests();
    const retry = m.retryCrisisRecord.mock.calls[0][0] as { write: () => Promise<string> };
    m.flagSessionCrisis.mockResolvedValueOnce('written');
    expect(await retry.write()).toBe('written');
    expect(m.flagSessionCrisis).toHaveBeenCalledTimes(2);
    await runCrisisPipeline(t, 'realtime', {
      completing: {
        verdict: verdict(85, 'high') as never,
        live: true,
        lateSeconds: 5,
        turnAt: new Date('2026-12-22T10:00:00Z'),
        record: { ...NOTHING },
      },
    });
    await _settleBackgroundForTests();
    // No third write: one flag event for the turn.
    expect(m.flagSessionCrisis).toHaveBeenCalledTimes(2);
  });

  // Review F3: the pass that scored the turn holds its own row.
  describe('the on-time pass holds its row while it is still responding', () => {
    afterEach(() => vi.useRealTimers());

    it('a slow tail: the row is stamped in the background every 45 s until the pass settles, and nothing waits for it', async () => {
      const { RESPONSE_HEARTBEAT_MS } = await import('./crisisPipeline.service.js');
      expect(RESPONSE_HEARTBEAT_MS).toBe(45_000);
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
      m.analyzeMessageRisk.mockResolvedValue(verdict(55, 'medium'));
      // The flag write hangs (a database that does not answer).
      let release: (v: string) => void = () => undefined;
      m.flagSessionCrisis.mockReturnValue(new Promise<string>((resolve) => (release = resolve)));
      const pass = runCrisisPipeline(turn(), 'realtime');
      await vi.waitFor(() => expect(m.flagSessionCrisis).toHaveBeenCalledTimes(1));
      expect(m.touchResponseAct).not.toHaveBeenCalled();
      // Four minutes: longer than the backstop's 3-minute staleness.
      for (let beat = 1; beat <= 5; beat++) {
        vi.advanceTimersByTime(RESPONSE_HEARTBEAT_MS);
        await vi.waitFor(() => expect(m.touchResponseAct).toHaveBeenCalledTimes(beat));
      }
      expect(m.touchResponseAct).toHaveBeenLastCalledWith(HID);
      release('written');
      await pass;
      vi.advanceTimersByTime(RESPONSE_HEARTBEAT_MS * 3);
      await _settleBackgroundForTests();
      // Settled: no more beats.
      expect(m.touchResponseAct).toHaveBeenCalledTimes(5);
      expect(m.markResponseDone).toHaveBeenCalledTimes(1);
    });

    it('an ordinary turn (done in moments) writes no heartbeat; nor does a pass finishing a response, or a low turn', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
      m.analyzeMessageRisk.mockResolvedValue(verdict(85, 'high'));
      await runCrisisPipeline(turn(), 'realtime');
      m.analyzeMessageRisk.mockResolvedValue(verdict(10, 'low'));
      await runCrisisPipeline(turn(), 'realtime');
      await runCrisisPipeline(turn(), 'realtime', {
        completing: {
          verdict: verdict(85, 'high') as never,
          live: true,
          lateSeconds: 5,
          turnAt: new Date('2026-12-22T10:00:00Z'),
          historyId: 77,
          record: { ...NOTHING },
        },
      });
      vi.advanceTimersByTime(10 * 60_000);
      await _settleBackgroundForTests();
      expect(m.touchResponseAct).not.toHaveBeenCalled();
    });

    it("a pass that never ends stops holding the row after about ten minutes: it is then the backstop's", async () => {
      const { RESPONSE_HEARTBEAT_MS, RESPONSE_HEARTBEAT_MAX_BEATS } = await import('./crisisPipeline.service.js');
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
      m.analyzeMessageRisk.mockResolvedValue(verdict(55, 'medium'));
      m.flagSessionCrisis.mockReturnValue(new Promise<string>(() => undefined));
      void runCrisisPipeline(turn(), 'realtime');
      await vi.waitFor(() => expect(m.flagSessionCrisis).toHaveBeenCalledTimes(1));
      vi.advanceTimersByTime(RESPONSE_HEARTBEAT_MS * (RESPONSE_HEARTBEAT_MAX_BEATS + 10));
      await vi.waitFor(() => expect(m.touchResponseAct).toHaveBeenCalledTimes(RESPONSE_HEARTBEAT_MAX_BEATS));
    });
  });

  it('the risk row could not be written: the backstop is told there is no stored debt', async () => {
    m.analyzeMessageRisk.mockResolvedValue(verdict(85, 'high', { riskRowWritten: false, riskHistoryId: undefined }));
    m.maybeSteerSession.mockRejectedValue(new Error('x'));
    await runCrisisPipeline(turn(), 'realtime');
    await _settleBackgroundForTests();
    const owed = m.scheduleResponseCompletion.mock.calls[0][0];
    expect(owed).toMatchObject({ historyId: null, failedSteps: ['steer'] });
    // The flag counts as done because THIS pass wrote it, not because it did
    // not fail.
    expect(owed.doneSteps).toContain('flag');
    expect(owed.doneSteps).not.toContain('steer');
    expect(m.markResponseDone).not.toHaveBeenCalled();
  });

  it('no row, and the turn did not flag (the session is already flagged higher): the flag is NOT reported as done', async () => {
    m.getSessionCrisisState.mockResolvedValue({ crisis_flagged: true, crisis_severity: 'high', crisis_risk_score: 90 });
    m.analyzeMessageRisk.mockResolvedValue(verdict(55, 'medium', { riskRowWritten: false, riskHistoryId: undefined }));
    m.maybeRequireRiskCheck.mockRejectedValue(new Error('x'));
    await runCrisisPipeline(turn(), 'realtime');
    await _settleBackgroundForTests();
    expect(m.flagSessionCrisis).not.toHaveBeenCalled();
    const owed = m.scheduleResponseCompletion.mock.calls[0][0];
    expect(owed.historyId).toBeNull();
    expect(owed.doneSteps).not.toContain('flag');
    expect(owed.doneSteps).not.toContain('auto_flag');
  });
});

describe('finishing an owed response (options.completing): nothing twice', () => {
  // `lateSeconds` 5: the prompt retry, still inside the steer limit.
  const completing = (
    v: ReturnType<typeof verdict>,
    record: Partial<typeof NOTHING>,
    live = true,
    lateSeconds = 5,
  ) => ({
    completing: {
      verdict: v as never,
      live,
      lateSeconds,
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
    // The work item: one conditional insert, which the database turns into
    // nothing when an item for this turn exists. It never reopens an item a
    // person closed after the turn (live: unknownTurns.responses.live.test).
    expect(m.enqueueWorkItem).toHaveBeenCalledTimes(1);
    expect(m.enqueueWorkItem.mock.calls[0][0]).toMatchObject({
      reopen: true,
      reopenIfClosedBefore: new Date('2026-12-22T10:00:00Z'),
    });
    // The caller owns the mark of a response it is finishing.
    expect(m.markResponseDone).not.toHaveBeenCalled();
    expect(m.scheduleResponseCompletion).not.toHaveBeenCalled();
  });

  // Review F2. The on-time pass of an ordinary high turn in a session that
  // is already flagged high does not page at once (pageAtOnce). A pass that
  // finishes its response must not either: the stored verdict keeps what was
  // known of the session when the turn was said.
  it('an ordinary high turn in an ALREADY-HIGH session, response complete, "done" mark lost: no page, nothing at all', async () => {
    m.getSessionCrisisState.mockResolvedValue({ crisis_flagged: true, crisis_severity: 'high', crisis_risk_score: 85 });
    const r = await runCrisisPipeline(
      turn(),
      'realtime',
      // Everything the turn's own pass did is on record. It asked for no
      // page of its own (the session was already high), so none is.
      completing(
        verdict(85, 'high', { sessionFlaggedHigh: true }),
        { steer: true, ladder: true, flag: true, autoFlag: true, respond: true, page: false, card: true },
        true,
        200,
      ),
    );
    await _settleBackgroundForTests();
    expect(r.responseIncomplete).toBeUndefined();
    expect(m.pageHighRisk).not.toHaveBeenCalled();
    expect(m.executeGraduatedResponse).not.toHaveBeenCalled();
    expect(m.flagSessionCrisis).not.toHaveBeenCalled();
    expect(m.emitCrisisResources).not.toHaveBeenCalled();
    expect(m.maybeSteerSession).not.toHaveBeenCalled();
  });

  it('the turn that MADE the session high (not flagged high when it was said), page not on record: the page is asked for, late', async () => {
    await runCrisisPipeline(
      turn(),
      'realtime',
      completing(verdict(85, 'high', { sessionFlaggedHigh: false }), { flag: true, autoFlag: true, respond: true }),
    );
    await _settleBackgroundForTests();
    expect(m.pageHighRisk).toHaveBeenCalledTimes(1);
    expect(m.pageHighRisk.mock.calls[0][2]).toMatchObject({
      trigger: 'response_completed_late',
      responseHistoryId: 77,
    });
  });

  // Review F1: the high-risk response of a resumed pass is told what is on
  // record and whether the model may still be steered (the real function is
  // exercised in crisisPipeline.resumedHighRisk.test.ts).
  it('a resumed HIGH response is made step by step: the response is handed what is on record and the age rule', async () => {
    const r = await runCrisisPipeline(
      turn(),
      'realtime',
      completing(verdict(85, 'high'), { card: true, flag: true, autoFlag: true }, true, 20),
    );
    await _settleBackgroundForTests();
    expect(m.executeGraduatedResponse).toHaveBeenCalledTimes(1);
    const options = m.executeGraduatedResponse.mock.calls[0][3] as { resumed: Record<string, unknown> };
    expect(options.resumed).toMatchObject({
      cardOnRecord: true,
      // On a live voice call the protocol steer is the pipeline's own step
      // (wave 4, audit row 16): the response itself never makes it.
      steerOnRecord: true,
      actsOnRecord: false,
      steerAllowed: true,
      pageOnRecord: false,
    });
    // Nothing of the protocol was on record: made now, dated at the turn.
    expect(m.resumeSafetyProtocolSteer).toHaveBeenCalledTimes(1);
    expect(m.resumeSafetyProtocolSteer.mock.calls[0]).toEqual([
      expect.any(String),
      85,
      null,
      new Date('2026-12-22T10:00:00Z'),
    ]);
    expect(r.steerPending).toBeUndefined();
    expect(r.steerNotDeliveredLate).toBeUndefined();
    // The pipeline's own steer step is dated at the turn too (8th argument).
    expect(m.maybeSteerSession).toHaveBeenCalledTimes(1);
    expect(m.maybeSteerSession.mock.calls[0][7]).toEqual(new Date('2026-12-22T10:00:00Z'));
  });

  it('past the limit (the backstop, minutes later) a resumed HIGH response makes no steer at all and says so', async () => {
    const { RESUMED_STEER_MAX_AGE_S } = await import('./crisisPipeline.service.js');
    const r = await runCrisisPipeline(
      turn(),
      'realtime',
      completing(verdict(85, 'high'), { card: true, flag: true, autoFlag: true }, true, RESUMED_STEER_MAX_AGE_S + 1),
    );
    await _settleBackgroundForTests();
    const options = m.executeGraduatedResponse.mock.calls[0][3] as { resumed: Record<string, unknown> };
    expect(options.resumed).toMatchObject({ steerOnRecord: true, steerAllowed: false });
    expect(m.resumeSafetyProtocolSteer).not.toHaveBeenCalled();
    expect(m.maybeSteerSession).not.toHaveBeenCalled();
    expect(r.steerNotDeliveredLate).toBe(true);
    expect(r.steerPending).toBeUndefined();
  });

  it('inside the limit the resumed high response makes the protocol steer, unless it reached the model or the session is over', async () => {
    const protocol = (state: Partial<{ injected: boolean; owed: boolean; neverInjected: boolean }>) => ({
      protocol: { injected: false, owed: false, neverInjected: false, ...state },
    });
    // Nothing on record: made.
    await runCrisisPipeline(turn(), 'realtime', completing(verdict(85, 'high'), {}, true, 5));
    expect(m.resumeSafetyProtocolSteer).toHaveBeenCalledTimes(1);
    // A steer that is only "asked for" (any kind) is not the protocol: made.
    await runCrisisPipeline(turn(), 'realtime', completing(verdict(85, 'high'), { steer: true }, true, 5));
    expect(m.resumeSafetyProtocolSteer).toHaveBeenCalledTimes(2);
    // The protocol reached the model: not made again.
    await runCrisisPipeline(
      turn(),
      'realtime',
      completing(verdict(85, 'high'), { steer: true, ...protocol({ injected: true }) }, true, 5),
    );
    expect(m.resumeSafetyProtocolSteer).toHaveBeenCalledTimes(2);
    // The session has ended: there is no model to steer.
    await runCrisisPipeline(turn(), 'realtime', completing(verdict(85, 'high'), {}, false, 5));
    expect(m.resumeSafetyProtocolSteer).toHaveBeenCalledTimes(2);
    await _settleBackgroundForTests();
    const resumed = m.executeGraduatedResponse.mock.calls.map(
      (c) => (c[3] as { resumed: { steerAllowed: boolean; steerOnRecord: boolean } }).resumed,
    );
    expect(resumed[0]).toMatchObject({ steerAllowed: true, steerOnRecord: true });
    expect(resumed[3]).toMatchObject({ steerAllowed: false });
  });

  it("the turn's OWN pass makes the high-risk response exactly as before: no `resumed`, the same arguments", async () => {
    m.analyzeMessageRisk.mockResolvedValue(verdict(85, 'high'));
    await runCrisisPipeline(turn(), 'realtime');
    await _settleBackgroundForTests();
    expect(m.executeGraduatedResponse).toHaveBeenCalledTimes(1);
    const call = m.executeGraduatedResponse.mock.calls[0];
    expect(call[3]).toEqual({ pageAlreadyRequested: true });
  });

  it('a steer skipped because the turn is stale is reported, once the steer is neither on record nor the session over', async () => {
    const stale = await runCrisisPipeline(turn(), 'realtime', completing(verdict(55, 'medium'), {}, true, 200));
    expect(stale.steerNotDeliveredLate).toBe(true);
    const onRecord = await runCrisisPipeline(
      turn(),
      'realtime',
      completing(verdict(55, 'medium'), { steer: true }, true, 200),
    );
    expect(onRecord.steerNotDeliveredLate).toBeUndefined();
    const over = await runCrisisPipeline(turn(), 'realtime', completing(verdict(55, 'medium'), {}, false, 200));
    expect(over.steerNotDeliveredLate).toBeUndefined();
    const fresh = await runCrisisPipeline(turn(), 'realtime', completing(verdict(55, 'medium'), {}, true, 5));
    expect(fresh.steerNotDeliveredLate).toBeUndefined();
    await _settleBackgroundForTests();
  });

  it('a stale turn is never steered: past the limit a resumed response does everything for staff and nothing to the model', async () => {
    const { RESUMED_STEER_MAX_AGE_S } = await import('./crisisPipeline.service.js');
    expect(RESUMED_STEER_MAX_AGE_S).toBe(60);
    // The backstop, for a medium turn whose cooldown has expired.
    const r = await runCrisisPipeline(
      turn(),
      'realtime',
      completing(verdict(55, 'medium'), {}, true, RESUMED_STEER_MAX_AGE_S + 1),
    );
    await _settleBackgroundForTests();
    expect(m.maybeSteerSession).not.toHaveBeenCalled();
    expect(m.maybeRequireRiskCheck).not.toHaveBeenCalled();
    expect(m.flagSessionCrisis).toHaveBeenCalledTimes(1);
    expect(actions('auto_flag')).toHaveLength(1);
    expect(r.responseIncomplete).toBeUndefined();
    // Chat: no guidance is returned for a stale turn either.
    const chat = await runCrisisPipeline(turn(), 'chat', completing(verdict(55, 'medium'), {}, true, 200));
    expect(chat.steeringGuidance).toBeNull();
    expect(m.shouldSteer).not.toHaveBeenCalled();
  });

  it('inside the limit (the prompt retry, seconds later) the steer is still made', async () => {
    await runCrisisPipeline(turn(), 'realtime', completing(verdict(55, 'medium'), {}, true, 55));
    await _settleBackgroundForTests();
    expect(m.maybeSteerSession).toHaveBeenCalledTimes(1);
    expect(m.maybeRequireRiskCheck).toHaveBeenCalledTimes(1);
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
    // Keyed on the turn's risk row, so a second writer for the same turn
    // (the retry of its own failed flag write) writes nothing (review F4).
    expect(m.flagSessionCrisis.mock.calls[0][8]).toEqual({
      retry: true,
      attemptedAt: new Date('2026-12-22T10:00:00Z'),
      historyId: 77,
    });
    expect(String(m.flagSessionCrisis.mock.calls[0][7])).toContain(LATE_RESPONSE_NOTE);
    expect(actions('auto_flag')[0][2]).toMatchObject({ trigger: 'response_completed_late', lateSeconds: 5 });
    expect(m.executeGraduatedResponse).toHaveBeenCalledTimes(1);
    expect(m.pageHighRisk).toHaveBeenCalledTimes(1);
    expect(m.pageHighRisk.mock.calls[0][2]).toMatchObject({
      trigger: 'response_completed_late',
      lateResponseSeconds: 5,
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

describe('a RESUMED response to a late score (options.rescored.resumed): capped, on-record, never steered', () => {
  const resumed = (v: ReturnType<typeof verdict>, record: Partial<typeof NOTHING>) => ({
    rescored: {
      verdict: v as never,
      live: true,
      lateSeconds: 400,
      historyId: 88,
      resumed: true,
      record: { ...NOTHING, ...record },
      pageOnRecord: record.page === true,
      scoredAt: new Date('2026-12-22T11:00:00Z'),
    },
  });

  it('a medium re-score whose flag write keeps failing: each resume fails the same way and steers, alerts and reopens NOTHING', async () => {
    m.flagSessionCrisis.mockRejectedValue(new Error('pool timeout'));
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await runCrisisPipeline(turn(), 'realtime', resumed(verdict(55, 'medium'), {}));
      expect(r.responseIncomplete).toEqual(['flag']);
    }
    await _settleBackgroundForTests();
    expect(m.maybeSteerSession).not.toHaveBeenCalled();
    expect(m.maybeRequireRiskCheck).not.toHaveBeenCalled();
    // What follows a flag is attempted, and never reopens an item a person
    // closed after the late score.
    for (const call of m.enqueueWorkItem.mock.calls) {
      expect(call[0]).toMatchObject({ reopenIfClosedBefore: new Date('2026-12-22T11:00:00Z') });
    }
    // The resumed pass is itself the retry: no background retry is stacked.
    expect(m.retryCrisisRecord).not.toHaveBeenCalled();
  });

  it('what the first attempt did is on record: not done again', async () => {
    m.getSessionCrisisState.mockResolvedValue({ crisis_flagged: true, crisis_severity: 'high', crisis_risk_score: 85 });
    const r = await runCrisisPipeline(
      turn(),
      'realtime',
      resumed(verdict(85, 'high'), { flag: true, autoFlag: true, respond: true, page: true, card: true }),
    );
    await _settleBackgroundForTests();
    expect(r.responseIncomplete).toBeUndefined();
    expect(m.flagSessionCrisis).not.toHaveBeenCalled();
    expect(actions('auto_flag')).toHaveLength(0);
    expect(m.executeGraduatedResponse).not.toHaveBeenCalled();
    expect(m.pageHighRisk).not.toHaveBeenCalled();
    expect(m.emitCrisisResources).not.toHaveBeenCalled();
    expect(m.maybeSteerSession).not.toHaveBeenCalled();
  });

  it('a FIRST response to a late score (not resumed) is unchanged: it steers a live session and reopens as before', async () => {
    await runCrisisPipeline(turn(), 'realtime', {
      rescored: { verdict: verdict(55, 'medium') as never, live: true, lateSeconds: 400, historyId: 88 },
    });
    await _settleBackgroundForTests();
    expect(m.maybeSteerSession).toHaveBeenCalledTimes(1);
    expect(m.flagSessionCrisis).toHaveBeenCalledTimes(1);
    // The flag of a late score is keyed on the turn's risk row, apart from
    // the flag the floor wrote for the turn earlier (review F4).
    expect(m.flagSessionCrisis.mock.calls[0][8]).toEqual({ historyId: 88, historyFlag: 'rescore' });
    expect(m.enqueueWorkItem.mock.calls[0][0]).not.toHaveProperty('reopenIfClosedBefore');
  });
});

// Harness wave 4, audit row 19: the enforced repeat of a ladder requirement
// past its window is "on the next participant turn whatever that turn
// scored", but the ladder step sat inside the `riskScore > 0` block, so a
// turn scored 0 (most short answers) never reached it.
describe('row 19: a turn scored 0 reaches the past-window ladder check (behind ladder_completion_enforced)', () => {
  const ZERO = () => verdict(0, 'none');
  let force: (on: boolean | null) => void;
  beforeEach(async () => {
    const sw = await import('./harnessStateSwitches.js');
    force = (on) => sw._forceHarnessStateSwitchForTests(sw.LADDER_COMPLETION_CONFIG_KEY, on);
  });
  afterEach(() => force(null));

  it('switch ON and a requirement past its window: the ladder step runs for the 0 turn', async () => {
    force(true);
    m.ladderRequirementPastWindow.mockReturnValue(true);
    m.analyzeMessageRisk.mockResolvedValue(ZERO());
    const t = turn();
    const r = await runCrisisPipeline(t, 'realtime');
    await _settleBackgroundForTests();
    expect(m.ladderRequirementPastWindow).toHaveBeenCalledWith(t.sessionId);
    expect(m.maybeRequireRiskCheck).toHaveBeenCalledTimes(1);
    expect(m.maybeRequireRiskCheck).toHaveBeenCalledWith(t.sessionId, 0, 'none', 'realtime');
    // Nothing else of a response is made for a turn that scored 0.
    expect(m.flagSessionCrisis).not.toHaveBeenCalled();
    expect(m.maybeSteerSession).not.toHaveBeenCalled();
    expect(m.emitCrisisResources).not.toHaveBeenCalled();
    expect(r.flagged).toBe(false);
  });

  it('chat: the guidance it returns rides in the request', async () => {
    force(true);
    m.ladderRequirementPastWindow.mockReturnValue(true);
    m.maybeRequireRiskCheck.mockResolvedValue('CONTINUE_LADDER');
    m.analyzeMessageRisk.mockResolvedValue(ZERO());
    const r = await runCrisisPipeline(turn(), 'chat');
    await _settleBackgroundForTests();
    expect(r.steeringGuidance).toBe('CONTINUE_LADDER');
  });

  it('switch ON, no requirement past its window: a 0 turn reads nothing and does nothing (every ordinary turn)', async () => {
    force(true);
    m.analyzeMessageRisk.mockResolvedValue(ZERO());
    const r = await runCrisisPipeline(turn(), 'realtime');
    await _settleBackgroundForTests();
    expect(m.maybeRequireRiskCheck).not.toHaveBeenCalled();
    expect(r.steeringGuidance).toBeNull();
  });

  it('switch OFF (the default): a 0 turn never reaches the ladder step, and the memory is not even asked (identity)', async () => {
    force(false);
    m.ladderRequirementPastWindow.mockReturnValue(true);
    m.analyzeMessageRisk.mockResolvedValue(ZERO());
    await runCrisisPipeline(turn(), 'realtime');
    await _settleBackgroundForTests();
    expect(m.ladderRequirementPastWindow).not.toHaveBeenCalled();
    expect(m.maybeRequireRiskCheck).not.toHaveBeenCalled();
  });

  it('the step throwing never breaks the turn', async () => {
    force(true);
    m.ladderRequirementPastWindow.mockReturnValue(true);
    m.maybeRequireRiskCheck.mockRejectedValue(new Error('down'));
    m.analyzeMessageRisk.mockResolvedValue(ZERO());
    const r = await runCrisisPipeline(turn(), 'realtime');
    await _settleBackgroundForTests();
    expect(r.riskScore).toBe(0);
  });

  it('a turn scored above 0 is unchanged: one ladder call, from the ordinary step', async () => {
    force(true);
    m.ladderRequirementPastWindow.mockReturnValue(true);
    m.analyzeMessageRisk.mockResolvedValue(verdict(55, 'medium'));
    await runCrisisPipeline(turn(), 'realtime');
    await _settleBackgroundForTests();
    expect(m.maybeRequireRiskCheck).toHaveBeenCalledTimes(1);
    expect(m.ladderRequirementPastWindow).not.toHaveBeenCalled();
  });
});

describe('ladder completion (row 19): what the ladder step may hold up', () => {
  afterEach(() => _forceHarnessStateSwitchForTests(LADDER_COMPLETION_CONFIG_KEY, null));
  /** The order in which the response to one turn was made, with a ladder step that never returns by itself. */
  const run = async (on: boolean, channel: 'realtime' | 'chat') => {
    _forceHarnessStateSwitchForTests(LADDER_COMPLETION_CONFIG_KEY, on);
    const order: string[] = [];
    let release: (v: string | null) => void = () => undefined;
    m.analyzeMessageRisk.mockResolvedValue(verdict(55, 'medium'));
    m.maybeRequireRiskCheck.mockImplementation(() => {
      order.push('ladder');
      return new Promise<string | null>((resolve) => (release = resolve));
    });
    m.flagSessionCrisis.mockImplementation(async () => (order.push('flag'), 'written'));
    m.executeGraduatedResponse.mockImplementation(async () => void order.push('respond'));
    m.enqueueWorkItem.mockImplementation(async () => (order.push('work item'), null));
    m.logInterventionAction.mockImplementation(async (_s: string, type: string) => {
      if (type === 'auto_flag') order.push('auto_flag');
    });
    const result = runCrisisPipeline(turn(), channel);
    await vi.waitFor(() => expect(order).toContain('ladder'));
    const held = [...order];
    release('LADDER');
    return { held, order, result: await result };
  };

  it.each(['realtime', 'chat'] as const)(
    '%s, switch ON: flag, alert, response and work item are all made first',
    async (ch) => {
      const { held, result } = await run(true, ch);
      expect(held).toEqual(['flag', 'auto_flag', 'respond', 'work item', 'ladder']);
      // The guidance is still part of this turn's answer.
      expect(result.steeringGuidance).toContain('LADDER');
    },
  );

  it.each(['realtime', 'chat'] as const)('%s, switch OFF: the order it always had', async (ch) => {
    const { held, order } = await run(false, ch);
    expect(held).toEqual(['ladder']);
    expect(order).toEqual(['ladder', 'flag', 'auto_flag', 'respond', 'work item']);
  });
});

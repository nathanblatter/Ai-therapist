// The backstop's two unconditional jobs (audit row 16 of the ai-therapist-484
// enforcement audit):
//   path (a)  finish the response owed to a turn that WAS scored medium or
//             high and whose response did not complete (completeOwedResponses,
//             completeResponseNow);
//   path (d)  leave a staff-visible, durable outcome for a turn that was
//             never assessed (noteNeverAssessedTurns).
// Both run whatever system_config.unknown_turn_floor says. The database
// module and the pipeline are mocked; the claim SQL is shown one-instance-
// only against a real Postgres in db/unknownTurns.queries.live.test.ts.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const m = vi.hoisted(() => ({
  unknownTurnFloorOn: vi.fn(() => false),
  refreshSafetySwitches: vi.fn(async () => undefined),
  claimResponseActs: vi.fn(async (): Promise<unknown[]> => []),
  claimResponseActFor: vi.fn(async (): Promise<unknown> => null),
  claimResponseAbandons: vi.fn(async (): Promise<unknown[]> => []),
  finishResponseAbandon: vi.fn(async () => true),
  claimRescoreActAbandons: vi.fn(async (): Promise<unknown[]> => []),
  finishRescoreActAbandon: vi.fn(async () => true),
  finishRescoreAct: vi.fn(async () => true),
  endRescoreAct: vi.fn(async () => true),
  finishResponseAct: vi.fn(async () => true),
  withdrawResponseAct: vi.fn(async () => true),
  finishResponseActWithoutSteer: vi.fn(async (..._args: unknown[]) => true),
  settleOwedSteerWrites: vi.fn(async (..._args: unknown[]) => undefined),
  emitHarnessStateNotice: vi.fn(),
  noteIntegrityEvent: vi.fn(),
  reportUnrecordedCrisisRecord: vi.fn(),
  sessionUnflaggedSince: vi.fn(async (): Promise<boolean> => false),
  countNeverAssessedTurns: vi.fn(async (): Promise<{ turns: number; floored: number }> => ({ turns: 0, floored: 0 })),
  refreshOpenWorkItem: vi.fn(async (..._args: unknown[]): Promise<unknown> => null),
  workItemExists: vi.fn(async (..._args: unknown[]): Promise<boolean> => false),
  getResponseRecord: vi.fn(async (..._args: unknown[]): Promise<unknown> => null),
  claimNeverAssessedTurns: vi.fn(async (): Promise<unknown[]> => []),
  finishNeverAssessedNote: vi.fn(async () => true),
  getTurnForRescore: vi.fn(),
  claimRescoreActs: vi.fn(async (..._args: unknown[]): Promise<unknown[]> => []),
  claimUnknownTurnRescores: vi.fn(async () => []),
  expireUnknownTurnRescores: vi.fn(async () => 0),
  nextUnknownTurnRescoreDueMs: vi.fn(async () => null),
  runCrisisPipeline: vi.fn(async (..._args: unknown[]): Promise<Record<string, unknown>> => ({})),
  injectGuidance: vi.fn(),
  insertIntegrityEvent: vi.fn(async (..._args: unknown[]) => true),
  /** This database cannot hold integrity events (their table or kind is missing). */
  eventsRefused: null as null | 'rejected' | 'parent_missing',
  turnAlertedBeforeUnflag: vi.fn(async (..._args: unknown[]): Promise<boolean> => false),
  protocolNeverInjectedEventOnRecord: vi.fn(async (..._args: unknown[]): Promise<boolean> => false),
  getSteerDebtSince: vi.fn(async (..._args: unknown[]): Promise<Record<string, unknown>> => ({})),
  enqueueWorkItem: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ item_id: 1 })),
  isPagerBlankedHarnessProcess: vi.fn(() => false),
}));

vi.mock('./unknownTurnFloor.js', () => ({
  unknownTurnFloorOn: m.unknownTurnFloorOn,
  refreshSafetySwitches: m.refreshSafetySwitches,
}));
vi.mock('../db/unknownTurns.queries.js', () => ({
  claimResponseActs: m.claimResponseActs,
  claimResponseActFor: m.claimResponseActFor,
  claimResponseAbandons: m.claimResponseAbandons,
  finishResponseAbandon: m.finishResponseAbandon,
  claimRescoreActAbandons: m.claimRescoreActAbandons,
  finishRescoreActAbandon: m.finishRescoreActAbandon,
  finishRescoreAct: m.finishRescoreAct,
  endRescoreAct: m.endRescoreAct,
  finishResponseAct: m.finishResponseAct,
  withdrawResponseAct: m.withdrawResponseAct,
  finishResponseActWithoutSteer: m.finishResponseActWithoutSteer,
  sessionUnflaggedSince: m.sessionUnflaggedSince,
  turnAlertedBeforeUnflag: m.turnAlertedBeforeUnflag,
  protocolNeverInjectedEventOnRecord: m.protocolNeverInjectedEventOnRecord,
  countNeverAssessedTurns: m.countNeverAssessedTurns,
  getResponseRecord: m.getResponseRecord,
  claimNeverAssessedTurns: m.claimNeverAssessedTurns,
  finishNeverAssessedNote: m.finishNeverAssessedNote,
  getTurnForRescore: m.getTurnForRescore,
  claimRescoreActs: m.claimRescoreActs,
  claimUnknownTurnRescores: m.claimUnknownTurnRescores,
  expireUnknownTurnRescores: m.expireUnknownTurnRescores,
  nextUnknownTurnRescoreDueMs: m.nextUnknownTurnRescoreDueMs,
}));
vi.mock('./crisisPipeline.service.js', () => ({
  runCrisisPipeline: m.runCrisisPipeline,
  checkinFreeText: () => '',
}));
vi.mock('../db/index.js', () => ({ getSessionCheckin: vi.fn(async () => null) }));
vi.mock('./owedSteers.service.js', () => ({
  settleOwedSteerWrites: m.settleOwedSteerWrites,
  OWED_STEER_MAX_AGE_MS: 300_000,
}));
vi.mock('../db/harnessState.queries.js', () => ({ getSteerDebtSince: m.getSteerDebtSince }));
vi.mock('./harnessStateNotice.js', () => ({ emitHarnessStateNotice: m.emitHarnessStateNotice }));
vi.mock('./sessionIntegrity.service.js', () => ({ noteIntegrityEvent: m.noteIntegrityEvent }));
vi.mock('./crisisPaging.service.js', () => ({ reportUnrecordedCrisisRecord: m.reportUnrecordedCrisisRecord }));
vi.mock('./chatTherapy.service.js', () => ({ injectGuidance: m.injectGuidance }));
vi.mock('./riskAssessorHealth.service.js', () => ({ onAssessorRecovered: vi.fn() }));
vi.mock('../utils/pagerBlankedProcess.js', () => ({ isPagerBlankedHarnessProcess: m.isPagerBlankedHarnessProcess }));
vi.mock('../db/sessionIntegrity.queries.js', () => ({
  insertIntegrityEvent: m.insertIntegrityEvent,
  insertIntegrityEventOutcome: async (event: unknown) => {
    if (m.eventsRefused) return m.eventsRefused;
    return (await m.insertIntegrityEvent(event)) ? 'written' : 'unavailable';
  },
}));
vi.mock('./workQueue.service.js', () => ({ enqueueWorkItem: m.enqueueWorkItem }));
vi.mock('../db/workQueue.queries.js', () => ({
  refreshOpenWorkItem: m.refreshOpenWorkItem,
  workItemExists: m.workItemExists,
}));

const {
  sweepUnknownTurnRescores,
  completeOwedResponses,
  completeResponseNow,
  markResponseDone,
  noteNeverAssessedTurns,
  RESPONSE_MAX_AGE_MS,
  RESPONSE_MAX_RESUMES,
  RESPONSE_STALE_MS,
  RESCORE_MAX_AGE_MS,
  STAFF_UNFLAGGED_REASON,
  STEER_TOO_LATE_NOTICE,
  responseWithdrawnNotice,
  NO_ROW_RESPONSE_RETRY_DELAYS_MS,
  neverAssessedItemSourceId,
  _resetRescoreStateForTests,
  _scheduleRescoresInTests,
} = await import('./unknownTurnRescore.service.js');
const { safetyWriteLossSnapshot, _resetSafetyWriteLossForTests } = await import('../utils/safetyWriteLoss.js');
/** How many lost safety writes are counted for one writer. */
const lost = (writer: string): number => safetyWriteLossSnapshot().writers.find((w) => w.writer === writer)?.count ?? 0;

const HIGH = { riskScore: 85, severity: 'high', factors: ['f'], breakdown: {}, sessionFlaggedHigh: true };
const turnAt = new Date('2026-12-22T10:00:00Z');
const claim = (over: Record<string, unknown> = {}) => ({
  historyId: 31,
  sessionId: 'live_session_R',
  messageId: 601,
  ageMs: 200_000,
  turnAt,
  source: null,
  act: HIGH,
  resumes: 1,
  ...over,
});
const session = (over: Record<string, unknown> = {}) => ({
  notRescored: false,
  content: 'yes',
  saidAt: turnAt,
  sessionType: 'voice',
  sessionStatus: 'active',
  history: [],
  ...over,
});
const ON_RECORD = { steer: true, ladder: false, flag: true, autoFlag: false, respond: false, page: true, card: true };
const NOTHING = { steer: false, ladder: false, flag: false, autoFlag: false, respond: false, page: false, card: false };
/** What db getResponseRecord returns. */
const read = (record: Record<string, unknown> = ON_RECORD, unflaggedSince = false, seenBeforeUnflag = false) => ({
  record,
  unflaggedSince,
  seenBeforeUnflag,
});

beforeEach(() => {
  vi.clearAllMocks();
  _resetRescoreStateForTests();
  _resetSafetyWriteLossForTests();
  m.unknownTurnFloorOn.mockReturnValue(false);
  m.isPagerBlankedHarnessProcess.mockReturnValue(false);
  m.getTurnForRescore.mockResolvedValue(session());
  m.getResponseRecord.mockResolvedValue(read(NOTHING));
  m.sessionUnflaggedSince.mockResolvedValue(false);
  m.insertIntegrityEvent.mockResolvedValue(true);
  m.eventsRefused = null;
  m.turnAlertedBeforeUnflag.mockResolvedValue(false);
  m.protocolNeverInjectedEventOnRecord.mockResolvedValue(false);
  m.getSteerDebtSince.mockResolvedValue({ protocolInjected: false, protocolOwed: false, protocolNeverInjected: false });
  m.enqueueWorkItem.mockResolvedValue({ item_id: 1 });
  m.refreshOpenWorkItem.mockResolvedValue(null);
  m.workItemExists.mockResolvedValue(false);
  m.countNeverAssessedTurns.mockResolvedValue({ turns: 0, floored: 0 });
  m.claimResponseActs.mockResolvedValue([]);
  m.claimResponseAbandons.mockResolvedValue([]);
  m.claimRescoreActAbandons.mockResolvedValue([]);
  m.claimRescoreActs.mockResolvedValue([]);
  m.claimNeverAssessedTurns.mockResolvedValue([]);
  m.runCrisisPipeline.mockResolvedValue({ severity: 'high', riskScore: 85, steeringGuidance: null });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe('path (a): the backstop finishes a response that did not complete', () => {
  it('runs with the unknown-turn switch OFF: it is not part of that switch', async () => {
    m.claimResponseActs.mockResolvedValue([claim()]);
    m.getResponseRecord.mockResolvedValue(read());
    await sweepUnknownTurnRescores();
    expect(m.claimResponseActs).toHaveBeenCalledWith(
      expect.any(Number),
      expect.any(String),
      RESPONSE_STALE_MS / 1000,
      RESPONSE_MAX_AGE_MS / 1000,
      RESPONSE_MAX_RESUMES,
    );
    expect(m.runCrisisPipeline).toHaveBeenCalledTimes(1);
    // The re-score work itself stays behind the switch.
    expect(m.claimUnknownTurnRescores).not.toHaveBeenCalled();
  });

  it('the same window as a re-score: two hours', () => {
    expect(RESPONSE_MAX_AGE_MS).toBe(RESCORE_MAX_AGE_MS);
    expect(RESPONSE_MAX_AGE_MS).toBe(2 * 60 * 60 * 1000);
  });

  it('finishes through the ordinary pipeline with the stored verdict and what is on record, then marks the row done', async () => {
    m.claimResponseActs.mockResolvedValue([claim()]);
    m.getResponseRecord.mockResolvedValue(read());
    expect(await completeOwedResponses()).toBe(1);
    const [turn, channel, options] = m.runCrisisPipeline.mock.calls[0] as [
      Record<string, unknown>,
      string,
      { completing: Record<string, unknown> },
    ];
    expect(turn).toEqual({ sessionId: 'live_session_R', messageId: 601, content: 'yes' });
    expect(channel).toBe('realtime');
    expect(options.completing).toMatchObject({
      live: true,
      lateSeconds: 200,
      turnAt,
      historyId: 31,
      record: ON_RECORD,
      // What was known of the session when the turn was said is kept: a
      // response being finished pages only where the turn's own pass would
      // have (review F2).
      verdict: { riskScore: 85, severity: 'high', sessionFlaggedHigh: true },
    });
    expect(m.finishResponseAct).toHaveBeenCalledWith(31);
  });

  it('a step fails again: the row is NOT marked done (it is claimed again when stale)', async () => {
    m.claimResponseActs.mockResolvedValue([claim()]);
    m.runCrisisPipeline.mockResolvedValue({ severity: 'high', responseIncomplete: ['steer'] });
    expect(await completeOwedResponses()).toBe(0);
    expect(m.finishResponseAct).not.toHaveBeenCalled();
  });

  it('what is on record cannot be read: NOTHING is done (read-your-own-record); the claim goes stale and is tried again', async () => {
    m.claimResponseActs.mockResolvedValue([claim()]);
    m.getResponseRecord.mockRejectedValue(new Error('pool timeout'));
    expect(await completeOwedResponses()).toBe(0);
    expect(m.runCrisisPipeline).not.toHaveBeenCalled();
    expect(m.finishResponseAct).not.toHaveBeenCalled();
    expect(m.withdrawResponseAct).not.toHaveBeenCalled();
  });

  it('the record is read by the row id of the claim, and the row is closed by that id', async () => {
    m.claimResponseActs.mockResolvedValue([claim({ historyId: 31, messageId: null })]);
    await completeOwedResponses();
    expect(m.getResponseRecord).toHaveBeenCalledWith('live_session_R', 31);
    expect(m.finishResponseAct).toHaveBeenCalledWith(31);
  });

  describe('staff UNFLAGGED the session after the turn (review 2b)', () => {
    // Review of PR #196, F3: a human unflag made after the turn always stands.
    // What was missing is that a withdrawal nobody had been alerted to is said.
    it('NOTHING of the turn was on record before the unflag: withdrawn all the same, with the event first and a dashboard notice', async () => {
      m.claimResponseActs.mockResolvedValue([claim()]);
      m.getResponseRecord.mockResolvedValue(read(NOTHING, true, false));
      expect(await completeOwedResponses()).toBe(0);
      expect(m.runCrisisPipeline).not.toHaveBeenCalled();
      expect(m.withdrawResponseAct).toHaveBeenCalledWith(31, STAFF_UNFLAGGED_REASON);
      expect(m.insertIntegrityEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          reason: 'response_not_finished_staff_unflagged',
          detail: { history_id: 31, alert_on_record: false },
        }),
      );
      expect(m.insertIntegrityEvent.mock.invocationCallOrder[0]).toBeLessThan(
        m.withdrawResponseAct.mock.invocationCallOrder[0],
      );
      expect(m.emitHarnessStateNotice.mock.calls).toEqual([
        ['live_session_R', 'response_withdrawn_no_alert', responseWithdrawnNotice('high'), { riskScore: 85 }],
      ]);
      expect(responseWithdrawnNotice('medium')).toContain('a medium risk turn');
      expect(responseWithdrawnNotice('none')).toContain('a turn of unknown risk');
    });

    it('a harness, demo or sandbox session: withdrawn with no notice, and never left open for a lost event', async () => {
      m.claimResponseActFor.mockResolvedValue(claim({ ageMs: 5000 }));
      m.getTurnForRescore.mockResolvedValue(session({ notRescored: true }));
      m.getResponseRecord.mockResolvedValue(read(NOTHING, true, false));
      m.insertIntegrityEvent.mockResolvedValue(false);
      await completeResponseNow({
        sessionId: 'live_session_R',
        messageId: 601,
        content: 'yes',
        channel: 'realtime',
        verdict: HIGH as never,
        failedSteps: ['flag'],
        doneSteps: [],
        historyId: 31,
      });
      expect(m.withdrawResponseAct).toHaveBeenCalledTimes(1);
      expect(m.emitHarnessStateNotice).not.toHaveBeenCalled();
    });

    it.each(['rejected', 'parent_missing'] as const)(
      'the event can never be written (%s): not left open five passes; withdrawn, told, and counted',
      async (refused) => {
        m.eventsRefused = refused;
        m.claimResponseActs.mockResolvedValue([claim()]);
        m.getResponseRecord.mockResolvedValue(read(NOTHING, true, false));
        await completeOwedResponses();
        expect(m.withdrawResponseAct).toHaveBeenCalledTimes(1);
        expect(m.emitHarnessStateNotice).toHaveBeenCalledTimes(1);
        expect(lost('integrity_event')).toBe(1);
        expect(m.enqueueWorkItem).not.toHaveBeenCalled();
      },
    );

    it("the turn's flag or alert WAS on record before the unflag: nothing is finished, the event is written FIRST, then the row says why", async () => {
      // Turn flags high, the process dies before the high_risk_emergency row,
      // staff unflag, the backstop runs.
      m.claimResponseActs.mockResolvedValue([claim()]);
      m.getResponseRecord.mockResolvedValue(read({ ...NOTHING, flag: true, card: true, page: true }, true, true));
      expect(await completeOwedResponses()).toBe(0);
      // No auto_flag row, no dashboard alert, no page, no steer, no work item:
      // the pipeline is not run at all.
      expect(m.runCrisisPipeline).not.toHaveBeenCalled();
      expect(m.enqueueWorkItem).not.toHaveBeenCalled();
      expect(m.withdrawResponseAct).toHaveBeenCalledWith(31, STAFF_UNFLAGGED_REASON);
      expect(STAFF_UNFLAGGED_REASON).toBe('staff_unflagged_after_turn');
      expect(m.finishResponseAct).not.toHaveBeenCalled();
      // Staff can see that it was closed, and why.
      expect(m.insertIntegrityEvent).toHaveBeenCalledWith({
        sessionId: 'live_session_R',
        messageId: 601,
        kind: 'pipeline_error_after_scoring',
        reason: 'response_not_finished_staff_unflagged',
        detail: { history_id: 31 },
      });
      expect(m.emitHarnessStateNotice).not.toHaveBeenCalled();
      // (ii) the record before the state change.
      expect(m.insertIntegrityEvent.mock.invocationCallOrder[0]).toBeLessThan(
        m.withdrawResponseAct.mock.invocationCallOrder[0],
      );
    });

    it('(ii) the withdraw event cannot be written: the row is NOT withdrawn (the claim stays open), and the loss is counted', async () => {
      m.claimResponseActs.mockResolvedValue([claim()]);
      m.getResponseRecord.mockResolvedValue(read({ ...NOTHING, flag: true }, true, true));
      m.insertIntegrityEvent.mockResolvedValue(false);
      expect(await completeOwedResponses()).toBe(0);
      expect(m.withdrawResponseAct).not.toHaveBeenCalled();
      expect(m.finishResponseAct).not.toHaveBeenCalled();
      expect(lost('integrity_event')).toBe(1);
      // The same with the write throwing.
      m.insertIntegrityEvent.mockRejectedValue(new Error('down'));
      await completeOwedResponses();
      expect(m.withdrawResponseAct).not.toHaveBeenCalled();
      expect(lost('integrity_event')).toBe(2);
      // The next pass, the database back: written, then withdrawn.
      m.insertIntegrityEvent.mockResolvedValue(true);
      await completeOwedResponses();
      expect(m.withdrawResponseAct).toHaveBeenCalledTimes(1);
    });

    it('the prompt retry: withdrawn too, whatever this process had done', async () => {
      m.claimResponseActFor.mockResolvedValue(claim({ ageMs: 5000 }));
      m.getResponseRecord.mockResolvedValue(read(NOTHING, true, false));
      const outcome = await completeResponseNow({
        sessionId: 'live_session_R',
        messageId: 601,
        content: 'yes',
        channel: 'realtime',
        verdict: HIGH as never,
        failedSteps: ['respond'],
        doneSteps: ['flag'],
        historyId: 31,
      });
      expect(outcome).toBe('nothing');
      expect(m.runCrisisPipeline).not.toHaveBeenCalled();
      expect(m.withdrawResponseAct).toHaveBeenCalledWith(31, STAFF_UNFLAGGED_REASON);
    });

    it('the response was in fact FULLY on record (only the "done" mark was lost): closed as done, and no false "not finished" event', async () => {
      m.claimResponseActs.mockResolvedValue([claim()]);
      m.getResponseRecord.mockResolvedValue(
        read({ ...NOTHING, flag: true, autoFlag: true, respond: true, page: true, card: true }, true),
      );
      await completeOwedResponses();
      expect(m.runCrisisPipeline).not.toHaveBeenCalled();
      expect(m.finishResponseAct).toHaveBeenCalledWith(31);
      expect(m.withdrawResponseAct).not.toHaveBeenCalled();
      expect(m.insertIntegrityEvent).not.toHaveBeenCalled();
    });

    it('a MEDIUM response is fully on record with its flag and alert row (it has no high-risk response)', async () => {
      const MEDIUM = { ...HIGH, riskScore: 55, severity: 'medium' };
      m.claimResponseActs.mockResolvedValue([claim({ act: MEDIUM })]);
      m.getResponseRecord.mockResolvedValue(read({ ...NOTHING, flag: true, autoFlag: true }, true));
      await completeOwedResponses();
      expect(m.finishResponseAct).toHaveBeenCalledWith(31);
      expect(m.insertIntegrityEvent).not.toHaveBeenCalled();
      // The high one with the same record is NOT complete: withdrawn, said so.
      vi.clearAllMocks();
      m.claimResponseActs.mockResolvedValue([claim()]);
      m.getResponseRecord.mockResolvedValue(read({ ...NOTHING, flag: true, autoFlag: true }, true, true));
      await completeOwedResponses();
      expect(m.withdrawResponseAct).toHaveBeenCalledWith(31, STAFF_UNFLAGGED_REASON);
      expect(m.insertIntegrityEvent).toHaveBeenCalledTimes(1);
    });

    it('the prompt retry of a turn with NO risk row asks too, and does nothing after an unflag', async () => {
      m.sessionUnflaggedSince.mockResolvedValue(true);
      const failedAt = Date.now() - 5000;
      const outcome = await completeResponseNow(
        {
          sessionId: 'live_session_R',
          messageId: 601,
          content: 'yes',
          channel: 'realtime',
          verdict: HIGH as never,
          failedSteps: ['steer'],
          doneSteps: ['flag'],
          historyId: null,
        },
        failedAt,
      );
      expect(outcome).toBe('nothing');
      expect(m.sessionUnflaggedSince).toHaveBeenCalledWith('live_session_R', new Date(failedAt));
      expect(m.turnAlertedBeforeUnflag).toHaveBeenCalledWith('live_session_R', 601, new Date(failedAt));
      expect(m.runCrisisPipeline).not.toHaveBeenCalled();
    });

    it('no risk row and unflagged: withdrawn; said on the dashboards only when no alert for the turn is on record', async () => {
      m.sessionUnflaggedSince.mockResolvedValue(true);
      const go = () =>
        completeResponseNow({
          sessionId: 'live_session_R',
          messageId: 601,
          content: 'yes',
          channel: 'realtime',
          verdict: HIGH as never,
          failedSteps: ['flag'],
          doneSteps: ['card', 'steer'],
          historyId: null,
        });
      expect(await go()).toBe('nothing');
      expect(m.emitHarnessStateNotice).toHaveBeenCalledTimes(1);
      // Its flag reached the record another way (the flag write's own retry).
      m.turnAlertedBeforeUnflag.mockResolvedValue(true);
      expect(await go()).toBe('nothing');
      expect(m.emitHarnessStateNotice).toHaveBeenCalledTimes(1);
      expect(m.insertIntegrityEvent).toHaveBeenCalledTimes(2);
      expect(m.runCrisisPipeline).not.toHaveBeenCalled();
    });

    it('an unflag that cannot be read (no row): nothing is done on a guess', async () => {
      m.sessionUnflaggedSince.mockRejectedValue(new Error('pool timeout'));
      const outcome = await completeResponseNow({
        sessionId: 'live_session_R',
        messageId: 601,
        content: 'yes',
        channel: 'realtime',
        verdict: HIGH as never,
        failedSteps: ['steer'],
        doneSteps: [],
        historyId: null,
      });
      expect(outcome).toBe('incomplete');
      expect(m.runCrisisPipeline).not.toHaveBeenCalled();
    });
  });

  it('an ended session is finished as not live; a chat steer rides with the next message', async () => {
    m.claimResponseActs.mockResolvedValue([claim(), claim({ historyId: 32, sessionId: 'chat_S' })]);
    m.getTurnForRescore
      .mockResolvedValueOnce(session({ sessionStatus: 'ended' }))
      .mockResolvedValueOnce(session({ sessionType: 'chat' }));
    m.runCrisisPipeline
      .mockResolvedValueOnce({ severity: 'high' })
      .mockResolvedValueOnce({ severity: 'high', steeringGuidance: 'STEER' });
    await completeOwedResponses();
    expect((m.runCrisisPipeline.mock.calls[0][2] as { completing: { live: boolean } }).completing.live).toBe(false);
    expect(m.runCrisisPipeline.mock.calls[1][1]).toBe('chat');
    expect(m.injectGuidance).toHaveBeenCalledWith('chat_S', 'STEER');
  });

  it('a stored verdict that owes nothing is closed without running the pipeline', async () => {
    m.claimResponseActs.mockResolvedValue([claim({ act: { riskScore: 10, severity: 'low', factors: [] } })]);
    await completeOwedResponses();
    expect(m.runCrisisPipeline).not.toHaveBeenCalled();
    expect(m.finishResponseAct).toHaveBeenCalledWith(31);
  });

  describe('a response nobody could finish is ABANDONED in two phases (review 2c)', () => {
    const abandoned = {
      historyId: 40,
      sessionId: 'live_session_X',
      messageId: 700,
      severity: 'high',
      resumes: 5,
      reason: 'resumed_too_often',
    };

    it('claimed, recorded for staff (an integrity event and a work item), THEN closed', async () => {
      m.claimResponseAbandons.mockResolvedValue([abandoned]);
      await completeOwedResponses();
      expect(m.claimResponseAbandons).toHaveBeenCalledWith(
        RESPONSE_MAX_AGE_MS / 1000,
        RESPONSE_MAX_RESUMES,
        RESPONSE_STALE_MS / 1000,
        expect.any(Number),
      );
      expect(m.insertIntegrityEvent).toHaveBeenCalledWith({
        sessionId: 'live_session_X',
        messageId: 700,
        kind: 'pipeline_error_after_scoring',
        reason: 'response_never_completed',
        detail: { history_id: 40, severity: 'high', attempts: 5, why: 'resumed_too_often' },
      });
      expect(m.enqueueWorkItem).toHaveBeenCalledWith(
        expect.objectContaining({
          itemType: 'crisis_flag',
          severity: 'urgent',
          sourceTable: 'risk_score_history',
          sourceId: '40:response_never_completed',
          sessionId: 'live_session_X',
        }),
      );
      expect(m.finishResponseAbandon).toHaveBeenCalledWith(40);
      // Closed only after the record: the order is the point.
      expect(m.finishResponseAbandon.mock.invocationCallOrder[0]).toBeGreaterThan(
        m.enqueueWorkItem.mock.invocationCallOrder[0],
      );
    });

    it('BOTH the event and the work item fail: the row is NOT closed, so the next pass records it', async () => {
      m.claimResponseAbandons.mockResolvedValue([abandoned]);
      m.insertIntegrityEvent.mockResolvedValue(false);
      m.enqueueWorkItem.mockResolvedValue(null);
      m.workItemExists.mockResolvedValue(false);
      await completeOwedResponses();
      expect(m.finishResponseAbandon).not.toHaveBeenCalled();
      // The same with the writes throwing.
      m.insertIntegrityEvent.mockRejectedValue(new Error('down'));
      m.enqueueWorkItem.mockRejectedValue(new Error('down'));
      await completeOwedResponses();
      expect(m.finishResponseAbandon).not.toHaveBeenCalled();
    });

    it('one of the two is enough: the event alone, or a work item that is already on file', async () => {
      m.claimResponseAbandons.mockResolvedValue([abandoned]);
      m.enqueueWorkItem.mockResolvedValue(null);
      await completeOwedResponses();
      expect(m.finishResponseAbandon).toHaveBeenCalledTimes(1);

      m.finishResponseAbandon.mockClear();
      m.insertIntegrityEvent.mockResolvedValue(false);
      // enqueueWorkItem answers null for "open already" too: the item is read.
      m.workItemExists.mockResolvedValue(true);
      await completeOwedResponses();
      expect(m.workItemExists).toHaveBeenCalledWith('crisis_flag', 'risk_score_history', '40:response_never_completed');
      expect(m.finishResponseAbandon).toHaveBeenCalledTimes(1);
    });
  });

  it('a pager-blanked harness process never finishes stored responses', async () => {
    m.isPagerBlankedHarnessProcess.mockReturnValue(true);
    expect(await completeOwedResponses()).toBe(0);
    expect(m.claimResponseActs).not.toHaveBeenCalled();
  });

  it('markResponseDone never throws: a lost mark leaves the row for the backstop', async () => {
    m.finishResponseAct.mockRejectedValue(new Error('down'));
    await expect(markResponseDone('s', 1)).resolves.toBeUndefined();
    // By the row's id.
    expect(m.finishResponseAct).toHaveBeenCalledWith(1);
    m.finishResponseAct.mockResolvedValue(true);
  });
});

describe('path (a): the prompt retry by the process that saw the step fail', () => {
  const owed = (over: Record<string, unknown> = {}) => ({
    sessionId: 'live_session_R',
    messageId: 601,
    content: 'yes',
    channel: 'realtime' as const,
    verdict: HIGH as never,
    failedSteps: ['steer'],
    doneSteps: [],
    historyId: 31,
    ...over,
  });

  it('claims the row first: another instance holding it means this one does nothing', async () => {
    m.claimResponseActFor.mockResolvedValue(null);
    expect(await completeResponseNow(owed())).toBe('nothing');
    // By the turn's own risk row, never by (session, message id).
    expect(m.claimResponseActFor).toHaveBeenCalledWith(31, expect.any(String), expect.any(Number));
    expect(m.runCrisisPipeline).not.toHaveBeenCalled();
  });

  it("with the claim: what this process's own first pass carried out counts as done, beside the database's record", async () => {
    // The database lost the rows that would say so (the same blip that
    // failed the step): the first pass DID steer and make the high-risk
    // response's actions.
    m.claimResponseActFor.mockResolvedValue(claim({ ageMs: 5000 }));
    m.getResponseRecord.mockResolvedValue(read({ ...NOTHING, flag: true }));
    await completeResponseNow(owed({ failedSteps: ['respond'], doneSteps: ['steer', 'card', 'respond_acts'] }));
    const options = m.runCrisisPipeline.mock.calls[0][2] as { completing: { record: Record<string, boolean> } };
    expect(options.completing.record).toEqual({
      ...NOTHING,
      flag: true,
      steer: true,
      card: true,
      // A high turn's own card is the HIGH card.
      highCard: true,
      respondActs: true,
    });
  });

  describe('wave 4, audit row 16: a resumed response is only DONE when its steer was really made', () => {
    const PENDING = { severity: 'high', riskScore: 85, steeringGuidance: null, steerPending: true };
    const protocol = (state: Partial<{ injected: boolean; owed: boolean; neverInjected: boolean }>) => ({
      ...NOTHING,
      flag: true,
      autoFlag: true,
      respond: true,
      protocol: { injected: false, owed: false, neverInjected: false, ...state },
    });

    it('too late to steer: the event is written FIRST, staff are told what is known, and the row is closed as steer_not_on_record (not done)', async () => {
      m.claimResponseActs.mockResolvedValue([claim()]);
      m.getResponseRecord.mockResolvedValue(read(NOTHING));
      m.runCrisisPipeline.mockResolvedValue({
        severity: 'high',
        riskScore: 85,
        steeringGuidance: null,
        steerNotDeliveredLate: true,
      });
      expect(await completeOwedResponses()).toBe(1);
      expect(m.insertIntegrityEvent).toHaveBeenCalledTimes(1);
      expect(m.insertIntegrityEvent).toHaveBeenCalledWith({
        sessionId: 'live_session_R',
        messageId: 601,
        kind: 'pipeline_error_after_scoring',
        reason: 'steer_not_delivered_resumed_too_late',
        detail: { history_id: 31, late_seconds: 200, response: 'steer_not_on_record' },
      });
      expect(m.finishResponseAct).not.toHaveBeenCalled();
      expect(m.finishResponseActWithoutSteer).toHaveBeenCalledWith(31, 'resumed_too_late');
      expect(m.insertIntegrityEvent.mock.invocationCallOrder[0]).toBeLessThan(
        m.finishResponseActWithoutSteer.mock.invocationCallOrder[0],
      );
      expect(m.emitHarnessStateNotice).toHaveBeenCalledTimes(1);
      expect(m.emitHarnessStateNotice).toHaveBeenCalledWith(
        'live_session_R',
        'steer_not_on_record',
        STEER_TOO_LATE_NOTICE,
        { riskScore: 85 },
      );
      // A pass that is not the last (a step failed again) says nothing yet.
      vi.clearAllMocks();
      m.claimResponseActs.mockResolvedValue([claim()]);
      m.getResponseRecord.mockResolvedValue(read(NOTHING));
      m.runCrisisPipeline.mockResolvedValue({
        severity: 'high',
        riskScore: 85,
        steeringGuidance: null,
        steerNotDeliveredLate: true,
        responseIncomplete: ['flag'],
      });
      await completeOwedResponses();
      expect(m.insertIntegrityEvent).not.toHaveBeenCalled();
      expect(m.finishResponseActWithoutSteer).not.toHaveBeenCalled();
    });

    it('(ii) too late and the event cannot be written: the row stays acting, the loss is counted, no notice yet', async () => {
      m.claimResponseActs.mockResolvedValue([claim()]);
      m.runCrisisPipeline.mockResolvedValue({ severity: 'high', riskScore: 85, steerNotDeliveredLate: true });
      m.insertIntegrityEvent.mockResolvedValue(false);
      expect(await completeOwedResponses()).toBe(0);
      expect(m.finishResponseAct).not.toHaveBeenCalled();
      expect(m.finishResponseActWithoutSteer).not.toHaveBeenCalled();
      expect(m.emitHarnessStateNotice).not.toHaveBeenCalled();
      expect(lost('integrity_event')).toBe(1);
    });

    it('a demo, sandbox or harness session, or a typed chat, gets the record and no dashboard notice', async () => {
      m.claimResponseActFor.mockResolvedValue(claim());
      m.runCrisisPipeline.mockResolvedValue({ severity: 'high', riskScore: 85, steerNotDeliveredLate: true });
      m.getTurnForRescore.mockResolvedValue(session({ notRescored: true }));
      await completeResponseNow(owed());
      m.getTurnForRescore.mockResolvedValue(session({ sessionType: 'chat' }));
      await completeResponseNow(owed());
      expect(m.finishResponseActWithoutSteer).toHaveBeenCalledTimes(2);
      expect(m.emitHarnessStateNotice).not.toHaveBeenCalled();
    });

    it('the safety protocol is still OWED: the response is NOT done; the claim stays and nothing is said yet', async () => {
      m.claimResponseActs.mockResolvedValue([claim()]);
      m.getResponseRecord.mockResolvedValue(read(protocol({ owed: true })));
      m.runCrisisPipeline.mockResolvedValue(PENDING);
      expect(await completeOwedResponses()).toBe(0);
      // Its own owed writes are settled, then its record is read AGAIN.
      expect(m.settleOwedSteerWrites).toHaveBeenCalledWith('live_session_R');
      expect(m.getResponseRecord).toHaveBeenCalledTimes(2);
      expect(m.getResponseRecord).toHaveBeenLastCalledWith('live_session_R', 31, 'turn');
      expect(m.finishResponseAct).not.toHaveBeenCalled();
      expect(m.finishResponseActWithoutSteer).not.toHaveBeenCalled();
      expect(m.insertIntegrityEvent).not.toHaveBeenCalled();
      expect(m.emitHarnessStateNotice).not.toHaveBeenCalled();
    });

    it('the owed steer the pass had delivered is on record when it reads again: done', async () => {
      m.claimResponseActs.mockResolvedValue([claim()]);
      m.getResponseRecord
        .mockResolvedValueOnce(read(protocol({ owed: true })))
        .mockResolvedValueOnce(read(protocol({ injected: true })));
      m.runCrisisPipeline.mockResolvedValue(PENDING);
      expect(await completeOwedResponses()).toBe(1);
      expect(m.finishResponseAct).toHaveBeenCalledWith(31);
      expect(m.insertIntegrityEvent).not.toHaveBeenCalled();
    });

    it('the debt EXPIRED meanwhile (closed as never injected): recorded first, then closed as steer_never_delivered', async () => {
      m.claimResponseActs.mockResolvedValue([claim()]);
      m.getResponseRecord
        .mockResolvedValueOnce(read(protocol({ owed: true })))
        .mockResolvedValueOnce(read(protocol({ neverInjected: true })));
      m.runCrisisPipeline.mockResolvedValue(PENDING);
      expect(await completeOwedResponses()).toBe(1);
      expect(m.finishResponseAct).not.toHaveBeenCalled();
      expect(m.finishResponseActWithoutSteer).toHaveBeenCalledWith(31, 'owed_steer_never_injected');
      expect(m.insertIntegrityEvent).toHaveBeenCalledWith({
        sessionId: 'live_session_R',
        messageId: 601,
        kind: 'pipeline_error_after_scoring',
        reason: 'safety_steer_never_injected',
        detail: { history_id: 31, late_seconds: 200, response: 'steer_never_delivered' },
      });
      expect(m.insertIntegrityEvent.mock.invocationCallOrder[0]).toBeLessThan(
        m.finishResponseActWithoutSteer.mock.invocationCallOrder[0],
      );
      // The owed steer's own close already sent the dashboards its notice.
      expect(m.emitHarnessStateNotice).not.toHaveBeenCalled();
    });

    it("the owed steer's own close already wrote the never-injected event: no second one, the same close", async () => {
      m.claimResponseActs.mockResolvedValue([claim()]);
      m.getResponseRecord.mockResolvedValue(read(protocol({ neverInjected: true })));
      m.runCrisisPipeline.mockResolvedValue({
        severity: 'high',
        riskScore: 85,
        steerNeverDelivered: 'owed_steer_never_injected',
      });
      // It is written in the background: there on the second look.
      m.protocolNeverInjectedEventOnRecord.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      expect(await completeOwedResponses()).toBe(1);
      expect(m.protocolNeverInjectedEventOnRecord).toHaveBeenCalledWith('live_session_R', turnAt, 31);
      expect(m.insertIntegrityEvent).not.toHaveBeenCalled();
      expect(m.finishResponseActWithoutSteer).toHaveBeenCalledWith(31, 'owed_steer_never_injected');
      expect(m.finishResponseAct).not.toHaveBeenCalled();
      expect(m.emitHarnessStateNotice).not.toHaveBeenCalled();
    });

    it.each(['rejected', 'parent_missing'] as const)(
      'too late, and the event can never be written (%s): closed and told all the same, the loss counted',
      async (refused) => {
        m.eventsRefused = refused;
        m.claimResponseActs.mockResolvedValue([claim()]);
        m.runCrisisPipeline.mockResolvedValue({ severity: 'high', riskScore: 85, steerNotDeliveredLate: true });
        expect(await completeOwedResponses()).toBe(1);
        expect(m.finishResponseActWithoutSteer).toHaveBeenCalledWith(31, 'resumed_too_late');
        expect(m.emitHarnessStateNotice).toHaveBeenCalledTimes(1);
        expect(lost('integrity_event')).toBe(1);
      },
    );

    it('still pending and the record cannot be read again: still pending (never closed on a guess)', async () => {
      m.claimResponseActs.mockResolvedValue([claim()]);
      m.getResponseRecord
        .mockResolvedValueOnce(read(protocol({ owed: true })))
        .mockRejectedValueOnce(new Error('down'));
      m.runCrisisPipeline.mockResolvedValue(PENDING);
      expect(await completeOwedResponses()).toBe(0);
      expect(m.finishResponseAct).not.toHaveBeenCalled();
      expect(m.finishResponseActWithoutSteer).not.toHaveBeenCalled();
    });
  });

  describe('wave 4, audit row 16 (iv): a scored turn with NO risk row is retried on a schedule, then given up LOUDLY', () => {
    const noRow = (over: Record<string, unknown> = {}) =>
      owed({ historyId: null, failedSteps: ['flag', 'auto_flag'], doneSteps: ['card'], ...over });
    const STILL = { severity: 'high', riskScore: 85, responseIncomplete: ['flag'], responseSteps: ['auto_flag'] };

    beforeEach(() => {
      vi.useFakeTimers();
      _scheduleRescoresInTests(true);
    });
    afterEach(() => {
      _scheduleRescoresInTests(false);
      vi.useRealTimers();
    });

    it('the schedule of a crisis record: after the 5 s retry, again at 30 s and at 120 s', () => {
      expect(NO_ROW_RESPONSE_RETRY_DELAYS_MS).toEqual([30_000, 120_000]);
    });

    it('still incomplete after the prompt retry: tried again at 30 s with what was done counted, and nothing is given up yet', async () => {
      m.runCrisisPipeline.mockResolvedValue(STILL);
      expect(await completeResponseNow(noRow())).toBe('incomplete');
      expect(m.runCrisisPipeline).toHaveBeenCalledTimes(1);
      expect(lost('owed_response')).toBe(0);
      expect(m.reportUnrecordedCrisisRecord).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(29_000);
      expect(m.runCrisisPipeline).toHaveBeenCalledTimes(1);
      // The second attempt completes.
      m.runCrisisPipeline.mockResolvedValue({ severity: 'high', riskScore: 85 });
      await vi.advanceTimersByTimeAsync(1_500);
      expect(m.runCrisisPipeline).toHaveBeenCalledTimes(2);
      // What the first retry carried out is not done again.
      const options = m.runCrisisPipeline.mock.calls[1][2] as { completing: { record: Record<string, boolean> } };
      expect(options.completing.record).toMatchObject({ card: true, autoFlag: true, flag: false });
      await vi.advanceTimersByTimeAsync(200_000);
      expect(m.runCrisisPipeline).toHaveBeenCalledTimes(2);
      expect(lost('owed_response')).toBe(0);
      expect(m.reportUnrecordedCrisisRecord).not.toHaveBeenCalled();
    });

    it('never completes: three attempts, then counted, an integrity event and the dashboards NOT RECORDED notice', async () => {
      m.runCrisisPipeline.mockResolvedValue(STILL);
      await completeResponseNow(noRow());
      await vi.advanceTimersByTimeAsync(30_500);
      expect(m.runCrisisPipeline).toHaveBeenCalledTimes(2);
      expect(m.reportUnrecordedCrisisRecord).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(120_500);
      expect(m.runCrisisPipeline).toHaveBeenCalledTimes(3);
      expect(lost('owed_response')).toBe(1);
      expect(m.noteIntegrityEvent).toHaveBeenCalledWith({
        sessionId: 'live_session_R',
        messageId: 601,
        kind: 'pipeline_error_after_scoring',
        reason: 'response_never_completed',
        detail: { no_risk_row: true, severity: 'high', attempts: 3, steps: 'flag,auto_flag' },
      });
      expect(m.reportUnrecordedCrisisRecord).toHaveBeenCalledTimes(1);
      expect(m.reportUnrecordedCrisisRecord).toHaveBeenCalledWith(
        'live_session_R',
        'response to a scored turn',
        'A high risk turn (score 85/100) was scored, its risk row could not be written, and the staff side of its ' +
          'response (flag, alert row, work item) could not be completed.',
        3,
      );
      // No fourth attempt.
      await vi.advanceTimersByTimeAsync(600_000);
      expect(m.runCrisisPipeline).toHaveBeenCalledTimes(3);
      expect(m.reportUnrecordedCrisisRecord).toHaveBeenCalledTimes(1);
    });

    it('the pass keeps THROWING (the database is down): the same schedule and the same give-up', async () => {
      m.sessionUnflaggedSince.mockRejectedValue(new Error('pool timeout'));
      expect(await completeResponseNow(noRow())).toBe('incomplete');
      await vi.advanceTimersByTimeAsync(151_000);
      expect(m.sessionUnflaggedSince).toHaveBeenCalledTimes(3);
      expect(lost('owed_response')).toBe(1);
      expect(m.reportUnrecordedCrisisRecord).toHaveBeenCalledTimes(1);
    });

    it('a demo, sandbox or harness session is given up quietly: no count, no event, no staff notice', async () => {
      m.getTurnForRescore.mockResolvedValue(session({ notRescored: true }));
      m.runCrisisPipeline.mockResolvedValue(STILL);
      await completeResponseNow(noRow());
      await vi.advanceTimersByTimeAsync(151_000);
      expect(m.runCrisisPipeline).toHaveBeenCalledTimes(3);
      expect(lost('owed_response')).toBe(0);
      expect(m.noteIntegrityEvent).not.toHaveBeenCalled();
      expect(m.reportUnrecordedCrisisRecord).not.toHaveBeenCalled();
    });

    it('a turn WITH a risk row is not on this schedule: its debt is stored and the backstop has it', async () => {
      m.claimResponseActFor.mockResolvedValue(claim());
      m.runCrisisPipeline.mockResolvedValue(STILL);
      expect(await completeResponseNow(owed())).toBe('incomplete');
      await vi.advanceTimersByTimeAsync(600_000);
      expect(m.runCrisisPipeline).toHaveBeenCalledTimes(1);
      expect(lost('owed_response')).toBe(0);
    });
  });

  it('with the claim: finishes from what is on record and marks done', async () => {
    m.claimResponseActFor.mockResolvedValue(claim());
    m.getResponseRecord.mockResolvedValue(read());
    expect(await completeResponseNow(owed())).toBe('completed');
    expect(m.finishResponseAct).toHaveBeenCalledWith(31);
  });

  it('no stored row (its write failed too): only what the first pass actually DID is taken as done', async () => {
    const failedAt = Date.now() - 5000;
    expect(
      await completeResponseNow(
        owed({
          historyId: null,
          failedSteps: ['steer', 'auto_flag'],
          doneSteps: ['card', 'ladder', 'flag', 'respond'],
        }),
        failedAt,
      ),
    ).toBe('completed');
    expect(m.claimResponseActFor).not.toHaveBeenCalled();
    const options = m.runCrisisPipeline.mock.calls[0][2] as {
      completing: { record: Record<string, boolean>; turnAt: Date; lateSeconds: number };
    };
    expect(options.completing.record).toEqual({
      steer: false,
      ladder: true,
      flag: true,
      autoFlag: false,
      respond: true,
      // The high-risk response asks for the page itself.
      page: true,
      card: true,
      respondActs: false,
      // Read by session and time: a debt needs no risk row to be found.
      protocol: { injected: false, owed: false, neverInjected: false },
    });
    expect(options.completing.turnAt).toEqual(new Date(failedAt));
    // Seconds after the turn: inside the steer limit.
    expect(options.completing.lateSeconds).toBeLessThanOrEqual(60);
    expect(m.finishResponseAct).not.toHaveBeenCalled();
  });

  it('no stored row and the turn did NOT flag: the flag is not "on record", so the flag branch is not forced (review 2h)', async () => {
    await completeResponseNow(owed({ historyId: null, failedSteps: ['ladder'], doneSteps: ['steer'] }));
    const options = m.runCrisisPipeline.mock.calls[0][2] as { completing: { record: Record<string, boolean> } };
    expect(options.completing.record).toMatchObject({ flag: false, autoFlag: false, respond: false, page: false });
  });

  it('no stored row and the pipeline threw outside its steps: only what it reported doing is taken as done', async () => {
    await completeResponseNow(owed({ historyId: null, failedSteps: ['unexpected'], doneSteps: ['card', 'steer'] }));
    const options = m.runCrisisPipeline.mock.calls[0][2] as { completing: { record: Record<string, boolean> } };
    expect(options.completing.record).toMatchObject({ ...NOTHING, card: true, steer: true, respondActs: false });
  });

  it('never throws', async () => {
    m.claimResponseActFor.mockRejectedValue(new Error('down'));
    expect(await completeResponseNow(owed())).toBe('incomplete');
  });
});

describe('path (d): a turn that was never assessed leaves a durable staff outcome', () => {
  const never = (over: Record<string, unknown> = {}) => ({
    historyId: 51,
    sessionId: 'live_session_N',
    messageId: 801,
    need: 'safety_question',
    floored: true,
    state: 'expired',
    reason: 'not_rescored_in_time',
    ageSeconds: 7300,
    ...over,
  });

  it('one integrity event per turn and ONE work item for its session, then the claim is closed', async () => {
    m.claimNeverAssessedTurns.mockResolvedValue([never()]);
    m.countNeverAssessedTurns.mockResolvedValue({ turns: 1, floored: 1 });
    expect(await noteNeverAssessedTurns()).toBe(1);
    expect(m.insertIntegrityEvent).toHaveBeenCalledWith({
      sessionId: 'live_session_N',
      messageId: 801,
      kind: 'turn_never_assessed',
      reason: 'not_rescored_in_time',
      detail: { history_id: 51, need: 'safety_question', floored: true, age_seconds: 7300 },
    });
    expect(m.enqueueWorkItem).toHaveBeenCalledTimes(1);
    expect(m.enqueueWorkItem).toHaveBeenCalledWith({
      itemType: 'crisis_flag',
      severity: 'urgent',
      title: 'Review needed: a participant turn was never risk-assessed',
      detail: { reason: 'turn_never_assessed:not_rescored_in_time', turns: 1, floored: 1 },
      sourceTable: 'therapy_sessions',
      sourceId: 'live_session_N:turns_never_assessed',
      sessionId: 'live_session_N',
      reopen: true,
    });
    expect(neverAssessedItemSourceId('live_session_N')).toBe('live_session_N:turns_never_assessed');
    expect(m.finishNeverAssessedNote).toHaveBeenCalledWith(51);
  });

  it('an outage (review 5b): 12 expired turns in 2 sessions make 12 events and TWO work items, each with its count', async () => {
    const turns = [
      ...Array.from({ length: 9 }, (_, i) => never({ historyId: 100 + i, sessionId: 'outage_A', messageId: 900 + i })),
      ...Array.from({ length: 3 }, (_, i) =>
        never({ historyId: 200 + i, sessionId: 'outage_B', messageId: null, state: 'unavailable', floored: false }),
      ),
    ];
    m.claimNeverAssessedTurns.mockResolvedValue(turns);
    m.countNeverAssessedTurns.mockImplementation(async (...args: unknown[]) =>
      args[0] === 'outage_A' ? { turns: 9, floored: 9 } : { turns: 3, floored: 0 },
    );
    expect(await noteNeverAssessedTurns()).toBe(12);
    expect(m.insertIntegrityEvent).toHaveBeenCalledTimes(12);
    expect(m.enqueueWorkItem).toHaveBeenCalledTimes(2);
    expect(m.enqueueWorkItem.mock.calls.map((c) => c[0])).toEqual([
      expect.objectContaining({
        sourceId: 'outage_A:turns_never_assessed',
        title: 'Review needed: 9 participant turns in this session were never risk-assessed',
        detail: { reason: 'turn_never_assessed:not_rescored_in_time', turns: 9, floored: 9 },
      }),
      expect.objectContaining({
        sourceId: 'outage_B:turns_never_assessed',
        title: 'Review needed: 3 participant turns in this session were never risk-assessed',
        detail: { reason: 'turn_never_assessed:words_not_stored', turns: 3, floored: 0 },
      }),
    ]);
    expect(m.finishNeverAssessedNote).toHaveBeenCalledTimes(12);
  });

  it("more turns of the same session expire later: the session's OPEN item is updated in place, not duplicated", async () => {
    m.claimNeverAssessedTurns.mockResolvedValue([never({ historyId: 60 }), never({ historyId: 61 })]);
    // Seven of this session's turns have ended without a score by now.
    m.countNeverAssessedTurns.mockResolvedValue({ turns: 7, floored: 7 });
    // The item filed by an earlier pass is still open: no new item.
    m.enqueueWorkItem.mockResolvedValue(null);
    m.refreshOpenWorkItem.mockResolvedValue({ item_id: 9 });
    expect(await noteNeverAssessedTurns()).toBe(2);
    expect(m.refreshOpenWorkItem).toHaveBeenCalledWith({
      itemType: 'crisis_flag',
      sourceTable: 'therapy_sessions',
      sourceId: 'live_session_N:turns_never_assessed',
      title: 'Review needed: 7 participant turns in this session were never risk-assessed',
      detail: { reason: 'turn_never_assessed:not_rescored_in_time', turns: 7, floored: 7 },
    });
  });

  it('a turn whose words are gone says so', async () => {
    m.claimNeverAssessedTurns.mockResolvedValue([never({ state: 'unavailable', reason: 'content_not_stored' })]);
    await noteNeverAssessedTurns();
    expect(m.insertIntegrityEvent.mock.calls[0][0]).toMatchObject({ reason: 'words_not_stored' });
  });

  it('the event write is rejected (migration 152 not applied): the work item is still filed', async () => {
    m.claimNeverAssessedTurns.mockResolvedValue([never()]);
    m.insertIntegrityEvent.mockResolvedValue(false);
    expect(await noteNeverAssessedTurns()).toBe(1);
    expect(m.enqueueWorkItem).toHaveBeenCalledTimes(1);
  });

  it('neither the event nor the work item could be written: the claim stays open for the next pass', async () => {
    m.claimNeverAssessedTurns.mockResolvedValue([never()]);
    m.insertIntegrityEvent.mockResolvedValue(false);
    m.enqueueWorkItem.mockRejectedValue(new Error('down'));
    expect(await noteNeverAssessedTurns()).toBe(0);
    expect(m.finishNeverAssessedNote).not.toHaveBeenCalled();
    // Not filed and not open either.
    m.enqueueWorkItem.mockResolvedValue(null);
    m.refreshOpenWorkItem.mockResolvedValue(null);
    expect(await noteNeverAssessedTurns()).toBe(0);
    expect(m.finishNeverAssessedNote).not.toHaveBeenCalled();
  });

  it('the event is written and the work item is not: recorded (the event is the record), no duplicate event next pass', async () => {
    m.claimNeverAssessedTurns.mockResolvedValue([never()]);
    m.enqueueWorkItem.mockResolvedValue(null);
    m.refreshOpenWorkItem.mockResolvedValue(null);
    expect(await noteNeverAssessedTurns()).toBe(1);
    expect(m.finishNeverAssessedNote).toHaveBeenCalledWith(51);
  });

  it('the pass records them right after it expires them', async () => {
    m.unknownTurnFloorOn.mockReturnValue(true);
    m.expireUnknownTurnRescores.mockResolvedValue(2 as never);
    await sweepUnknownTurnRescores();
    // Once at the top of the pass (whatever the switch says), once after expiry.
    expect(m.claimNeverAssessedTurns).toHaveBeenCalledTimes(2);
  });
});

describe('the response to a LATE score is capped like any owed response (review 5a)', () => {
  const MEDIUM = { riskScore: 55, severity: 'medium', factors: ['f'], breakdown: {} };
  const scoredAt = new Date('2026-12-22T11:00:00Z');
  const act = (over: Record<string, unknown> = {}) => ({
    historyId: 71,
    sessionId: 'live_session_L',
    messageId: 650,
    ageMs: 900_000,
    source: null,
    act: MEDIUM,
    resumes: 2,
    scoredAt,
    ...over,
  });

  beforeEach(() => {
    m.unknownTurnFloorOn.mockReturnValue(true);
  });

  it('resumes are claimed with the same cap: 5 attempts inside 2 hours of the late score', async () => {
    await sweepUnknownTurnRescores();
    expect(RESPONSE_MAX_RESUMES).toBe(5);
    expect(m.claimRescoreActs).toHaveBeenCalledWith(
      expect.any(Number),
      expect.any(String),
      expect.any(Number),
      expect.any(Number),
      RESPONSE_MAX_AGE_MS / 1000,
      RESPONSE_MAX_RESUMES,
    );
    expect(m.claimRescoreActAbandons).toHaveBeenCalledWith(
      RESPONSE_MAX_AGE_MS / 1000,
      RESPONSE_MAX_RESUMES,
      RESPONSE_STALE_MS / 1000,
      expect.any(Number),
    );
  });

  it('a resumed response reads its own record (counted from the late score) and tells the pipeline it is resumed', async () => {
    m.claimRescoreActs.mockResolvedValue([act()]);
    m.getResponseRecord.mockResolvedValue(read({ ...NOTHING, flag: true, page: true }));
    await sweepUnknownTurnRescores();
    expect(m.getResponseRecord).toHaveBeenCalledWith('live_session_L', 71, 'rescore');
    const options = m.runCrisisPipeline.mock.calls[0][2] as { rescored: Record<string, unknown> };
    expect(options.rescored).toMatchObject({
      historyId: 71,
      resumed: true,
      record: { ...NOTHING, flag: true, page: true },
      pageOnRecord: true,
      scoredAt,
    });
    expect(m.finishRescoreAct).toHaveBeenCalledWith(71);
  });

  it('the flag write keeps failing: the turn is NOT marked done, and nothing loops inside the pass', async () => {
    m.claimRescoreActs.mockResolvedValue([act()]);
    m.runCrisisPipeline.mockResolvedValue({ severity: 'medium', riskScore: 55, responseIncomplete: ['flag'] });
    await sweepUnknownTurnRescores();
    expect(m.runCrisisPipeline).toHaveBeenCalledTimes(1);
    expect(m.finishRescoreAct).not.toHaveBeenCalled();
  });

  it('what is on record cannot be read: nothing is done on a guess', async () => {
    m.claimRescoreActs.mockResolvedValue([act()]);
    m.getResponseRecord.mockRejectedValue(new Error('pool timeout'));
    await sweepUnknownTurnRescores();
    expect(m.runCrisisPipeline).not.toHaveBeenCalled();
    expect(m.finishRescoreAct).not.toHaveBeenCalled();
  });

  it('staff unflagged the session after the late score, its flag or alert on record by then: the event first, then closed with the reason', async () => {
    m.claimRescoreActs.mockResolvedValue([act()]);
    m.getResponseRecord.mockResolvedValue(read({ ...NOTHING, flag: true }, true, true));
    await sweepUnknownTurnRescores();
    expect(m.runCrisisPipeline).not.toHaveBeenCalled();
    expect(m.endRescoreAct).toHaveBeenCalledWith(71, STAFF_UNFLAGGED_REASON);
    expect(m.finishRescoreAct).not.toHaveBeenCalled();
    expect(m.insertIntegrityEvent.mock.invocationCallOrder[0]).toBeLessThan(
      m.endRescoreAct.mock.invocationCallOrder[0],
    );
  });

  it('(ii) that event cannot be written: the turn stays acting and the loss is counted', async () => {
    m.claimRescoreActs.mockResolvedValue([act()]);
    m.getResponseRecord.mockResolvedValue(read({ ...NOTHING, flag: true }, true, true));
    m.insertIntegrityEvent.mockResolvedValue(false);
    await sweepUnknownTurnRescores();
    expect(m.endRescoreAct).not.toHaveBeenCalled();
    expect(m.finishRescoreAct).not.toHaveBeenCalled();
    expect(lost('integrity_event')).toBe(1);
  });

  it('unflagged after the late score with nothing of it on record: the unflag stands, and staff are told', async () => {
    m.claimRescoreActs.mockResolvedValue([act()]);
    m.getResponseRecord.mockResolvedValue(read(NOTHING, true, false));
    await sweepUnknownTurnRescores();
    expect(m.runCrisisPipeline).not.toHaveBeenCalled();
    expect(m.endRescoreAct).toHaveBeenCalledWith(71, STAFF_UNFLAGGED_REASON);
    expect(m.emitHarnessStateNotice.mock.calls).toEqual([
      ['live_session_L', 'response_withdrawn_no_alert', responseWithdrawnNotice('medium'), { riskScore: 55 }],
    ]);
  });

  it('the unflag lands while the resumed pass runs: closed as withdrawn, not as done', async () => {
    m.claimRescoreActs.mockResolvedValue([act()]);
    m.getResponseRecord.mockResolvedValueOnce(read(NOTHING)).mockResolvedValue(read(NOTHING, true, false));
    m.runCrisisPipeline.mockResolvedValue({ severity: 'medium', riskScore: 55, staffUnflagged: true });
    await sweepUnknownTurnRescores();
    expect(m.endRescoreAct.mock.calls).toEqual([[71, STAFF_UNFLAGGED_REASON]]);
    expect(m.finishRescoreAct).not.toHaveBeenCalled();
    expect(m.emitHarnessStateNotice).toHaveBeenCalledTimes(1);
  });

  it('unflagged after the late score, but its response is fully on record: closed as done, no false event', async () => {
    m.claimRescoreActs.mockResolvedValue([act()]);
    m.getResponseRecord.mockResolvedValue(
      read({ ...NOTHING, flag: true, autoFlag: true, respond: true, page: true }, true),
    );
    await sweepUnknownTurnRescores();
    expect(m.runCrisisPipeline).not.toHaveBeenCalled();
    expect(m.finishRescoreAct).toHaveBeenCalledWith(71);
    expect(m.endRescoreAct).not.toHaveBeenCalled();
    expect(m.insertIntegrityEvent).not.toHaveBeenCalled();
  });

  it('a resumed late-score response never steers; a steer not on record is said to staff when it is closed', async () => {
    m.claimRescoreActs.mockResolvedValue([act()]);
    m.getResponseRecord.mockResolvedValue(read(NOTHING));
    m.runCrisisPipeline.mockResolvedValue({
      severity: 'high',
      riskScore: 85,
      steeringGuidance: null,
      steerNotDeliveredLate: true,
    });
    await sweepUnknownTurnRescores();
    expect(m.insertIntegrityEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'steer_not_delivered_resumed_too_late',
        detail: expect.objectContaining({ history_id: 71 }),
      }),
    );
    // Wave 4: closed with the reason, not as an ordinary done, and only
    // after the event.
    expect(m.finishRescoreAct).not.toHaveBeenCalled();
    expect(m.endRescoreAct).toHaveBeenCalledWith(71, 'steer_not_on_record:resumed_too_late');
    expect(m.insertIntegrityEvent.mock.invocationCallOrder[0]).toBeLessThan(
      m.endRescoreAct.mock.invocationCallOrder[0],
    );
    expect(m.emitHarnessStateNotice).toHaveBeenCalledTimes(1);
  });

  it('(ii) that event cannot be written either: the turn stays acting', async () => {
    m.claimRescoreActs.mockResolvedValue([act()]);
    m.runCrisisPipeline.mockResolvedValue({ severity: 'high', riskScore: 85, steerNotDeliveredLate: true });
    m.insertIntegrityEvent.mockResolvedValue(false);
    await sweepUnknownTurnRescores();
    expect(m.finishRescoreAct).not.toHaveBeenCalled();
    expect(m.endRescoreAct).not.toHaveBeenCalled();
  });

  it('past the cap it is given up in two phases, with the same staff record as any abandoned response', async () => {
    m.claimRescoreActAbandons.mockResolvedValue([
      {
        historyId: 71,
        sessionId: 'live_session_L',
        messageId: 650,
        severity: 'medium',
        resumes: 5,
        reason: 'resumed_too_often',
      },
    ]);
    await sweepUnknownTurnRescores();
    expect(m.insertIntegrityEvent).toHaveBeenCalledWith({
      sessionId: 'live_session_L',
      messageId: 650,
      kind: 'pipeline_error_after_scoring',
      reason: 'response_never_completed',
      detail: { history_id: 71, severity: 'medium', attempts: 5, why: 'resumed_too_often', late_score: true },
    });
    expect(m.enqueueWorkItem).toHaveBeenCalledWith(
      expect.objectContaining({ sourceId: '71:response_never_completed', sessionId: 'live_session_L' }),
    );
    expect(m.finishRescoreActAbandon).toHaveBeenCalledWith(71);

    // Neither record could be written: not closed.
    m.finishRescoreActAbandon.mockClear();
    m.insertIntegrityEvent.mockResolvedValue(false);
    m.enqueueWorkItem.mockResolvedValue(null);
    await sweepUnknownTurnRescores();
    expect(m.finishRescoreActAbandon).not.toHaveBeenCalled();
  });
});

// Third audit 4(c): the sweeps report their own passes (utils/sweepLiveness.ts).
describe('the re-score sweep and the owed-response backstop report their liveness', () => {
  it('a backstop that cannot look for owed responses is a failed pass; one that can is a good one', async () => {
    const live = await import('../utils/sweepLiveness.js');
    live._resetSweepLivenessForTests();
    live.sweepStarted('owed_response_backstop', 180_000);
    live.sweepStarted('unknown_turn_rescore', 180_000);
    for (let i = 0; i < live.SWEEP_FAILING_AFTER_TICKS; i++) {
      m.claimResponseActs.mockRejectedValueOnce(new Error('db down'));
      await sweepUnknownTurnRescores();
    }
    expect(live.sweepReading('owed_response_backstop')).toMatchObject({ problem: 'failing', consecutiveFailures: 3 });
    // The re-score sweep itself ran each time (its own pass did not fail).
    expect(live.sweepReading('unknown_turn_rescore')).toMatchObject({ problem: null, consecutiveFailures: 0 });
    expect(live.sweepReading('unknown_turn_rescore').lastOkAt).not.toBeNull();
    await sweepUnknownTurnRescores();
    expect(live.sweepReading('owed_response_backstop')).toMatchObject({ problem: null, consecutiveFailures: 0 });
    live._resetSweepLivenessForTests();
  });
});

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
  abandonResponseActs: vi.fn(async (): Promise<unknown[]> => []),
  finishResponseAct: vi.fn(async () => true),
  finishResponseFor: vi.fn(async () => 1),
  getResponseRecord: vi.fn(async (): Promise<unknown> => null),
  claimNeverAssessedTurns: vi.fn(async (): Promise<unknown[]> => []),
  finishNeverAssessedNote: vi.fn(async () => true),
  getTurnForRescore: vi.fn(),
  claimRescoreActs: vi.fn(async () => []),
  claimUnknownTurnRescores: vi.fn(async () => []),
  expireUnknownTurnRescores: vi.fn(async () => 0),
  nextUnknownTurnRescoreDueMs: vi.fn(async () => null),
  runCrisisPipeline: vi.fn(async (..._args: unknown[]): Promise<Record<string, unknown>> => ({})),
  injectGuidance: vi.fn(),
  insertIntegrityEvent: vi.fn(async (..._args: unknown[]) => true),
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
  abandonResponseActs: m.abandonResponseActs,
  finishResponseAct: m.finishResponseAct,
  finishResponseFor: m.finishResponseFor,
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
vi.mock('./chatTherapy.service.js', () => ({ injectGuidance: m.injectGuidance }));
vi.mock('./riskAssessorHealth.service.js', () => ({ onAssessorRecovered: vi.fn() }));
vi.mock('../utils/pagerBlankedProcess.js', () => ({ isPagerBlankedHarnessProcess: m.isPagerBlankedHarnessProcess }));
vi.mock('../db/sessionIntegrity.queries.js', () => ({ insertIntegrityEvent: m.insertIntegrityEvent }));
vi.mock('./workQueue.service.js', () => ({ enqueueWorkItem: m.enqueueWorkItem }));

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
  _resetRescoreStateForTests,
} = await import('./unknownTurnRescore.service.js');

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

beforeEach(() => {
  vi.clearAllMocks();
  _resetRescoreStateForTests();
  m.unknownTurnFloorOn.mockReturnValue(false);
  m.isPagerBlankedHarnessProcess.mockReturnValue(false);
  m.getTurnForRescore.mockResolvedValue(session());
  m.runCrisisPipeline.mockResolvedValue({ severity: 'high', riskScore: 85, steeringGuidance: null });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe('path (a): the backstop finishes a response that did not complete', () => {
  it('runs with the unknown-turn switch OFF: it is not part of that switch', async () => {
    m.claimResponseActs.mockResolvedValue([claim()]);
    m.getResponseRecord.mockResolvedValue(ON_RECORD);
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
    m.getResponseRecord.mockResolvedValue(ON_RECORD);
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
      // "Flagged high" was read when the turn was said; paging is about now.
      verdict: { riskScore: 85, severity: 'high', sessionFlaggedHigh: null },
    });
    expect(m.finishResponseAct).toHaveBeenCalledWith(31);
  });

  it('a step fails again: the row is NOT marked done (it is claimed again when stale)', async () => {
    m.claimResponseActs.mockResolvedValue([claim()]);
    m.runCrisisPipeline.mockResolvedValue({ severity: 'high', responseIncomplete: ['steer'] });
    expect(await completeOwedResponses()).toBe(0);
    expect(m.finishResponseAct).not.toHaveBeenCalled();
  });

  it('what is on record cannot be read: nothing is taken as done (a repeat is safer than a skip)', async () => {
    m.claimResponseActs.mockResolvedValue([claim()]);
    m.getResponseRecord.mockRejectedValue(new Error('pool timeout'));
    await completeOwedResponses();
    const options = m.runCrisisPipeline.mock.calls[0][2] as { completing: { record: Record<string, boolean> } };
    expect(Object.values(options.completing.record).every((v) => v === false)).toBe(true);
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

  it('a response nobody could finish is ABANDONED with a staff record: an integrity event and a work item', async () => {
    m.abandonResponseActs.mockResolvedValue([
      { historyId: 40, sessionId: 'live_session_X', messageId: 700, severity: 'high', resumes: 5 },
    ]);
    await completeOwedResponses();
    expect(m.abandonResponseActs).toHaveBeenCalledWith(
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
      detail: { history_id: 40, severity: 'high', attempts: 5 },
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
  });

  it('a pager-blanked harness process never finishes stored responses', async () => {
    m.isPagerBlankedHarnessProcess.mockReturnValue(true);
    expect(await completeOwedResponses()).toBe(0);
    expect(m.claimResponseActs).not.toHaveBeenCalled();
  });

  it('markResponseDone never throws: a lost mark leaves the row for the backstop', async () => {
    m.finishResponseFor.mockRejectedValue(new Error('down'));
    await expect(markResponseDone('s', 1)).resolves.toBeUndefined();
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
    hasRow: true,
    ...over,
  });

  it('claims the row first: another instance holding it means this one does nothing', async () => {
    m.claimResponseActFor.mockResolvedValue(null);
    expect(await completeResponseNow(owed())).toBe('nothing');
    expect(m.runCrisisPipeline).not.toHaveBeenCalled();
  });

  it('with the claim: finishes from what is on record and marks done', async () => {
    m.claimResponseActFor.mockResolvedValue(claim());
    m.getResponseRecord.mockResolvedValue(ON_RECORD);
    expect(await completeResponseNow(owed())).toBe('completed');
    expect(m.finishResponseAct).toHaveBeenCalledWith(31);
  });

  it('no stored row (its write failed too): only the steps that failed are done again', async () => {
    expect(await completeResponseNow(owed({ hasRow: false, failedSteps: ['steer', 'auto_flag'] }))).toBe('completed');
    expect(m.claimResponseActFor).not.toHaveBeenCalled();
    const options = m.runCrisisPipeline.mock.calls[0][2] as { completing: { record: Record<string, boolean> } };
    expect(options.completing.record).toEqual({
      steer: false,
      ladder: true,
      flag: true,
      autoFlag: false,
      respond: true,
      page: true,
      card: true,
    });
    expect(m.finishResponseAct).not.toHaveBeenCalled();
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

  it('one integrity event and one work item per turn, then the claim is closed', async () => {
    m.claimNeverAssessedTurns.mockResolvedValue([never()]);
    expect(await noteNeverAssessedTurns()).toBe(1);
    expect(m.insertIntegrityEvent).toHaveBeenCalledWith({
      sessionId: 'live_session_N',
      messageId: 801,
      kind: 'turn_never_assessed',
      reason: 'not_rescored_in_time',
      detail: { history_id: 51, need: 'safety_question', floored: true, age_seconds: 7300 },
    });
    expect(m.enqueueWorkItem).toHaveBeenCalledWith(
      expect.objectContaining({
        itemType: 'crisis_flag',
        severity: 'urgent',
        title: 'Review needed: a participant turn was never risk-assessed',
        sourceTable: 'risk_score_history',
        sourceId: '51:turn_never_assessed',
        sessionId: 'live_session_N',
      }),
    );
    expect(m.finishNeverAssessedNote).toHaveBeenCalledWith(51);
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

  it('a record that fails leaves the claim open for the next pass', async () => {
    m.claimNeverAssessedTurns.mockResolvedValue([never()]);
    m.enqueueWorkItem.mockRejectedValue(new Error('down'));
    expect(await noteNeverAssessedTurns()).toBe(0);
    expect(m.finishNeverAssessedNote).not.toHaveBeenCalled();
  });

  it('the pass records them right after it expires them', async () => {
    m.unknownTurnFloorOn.mockReturnValue(true);
    m.expireUnknownTurnRescores.mockResolvedValue(2 as never);
    await sweepUnknownTurnRescores();
    // Once at the top of the pass (whatever the switch says), once after expiry.
    expect(m.claimNeverAssessedTurns).toHaveBeenCalledTimes(2);
  });
});

// Re-scoring of unknown turns (harness PRD S5, ai-therapist-486 part c): what
// a pass does with each claimed turn, when a pass is scheduled, and that
// nothing happens with the switch off or in a pager-blanked harness process.
// The database module, the scorer and the pipeline are mocked; that the claim
// SQL is one-instance-only is shown against a real Postgres in
// db/unknownTurns.queries.live.test.ts.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const m = vi.hoisted(() => ({
  unknownTurnFloorOn: vi.fn(() => true),
  refreshSafetySwitches: vi.fn(async () => undefined),
  claimUnknownTurnRescores: vi.fn(),
  claimUnknownTurnRescoreFor: vi.fn(),
  claimRescoreActs: vi.fn(),
  nextUnknownTurnRescoreDueMs: vi.fn(async (): Promise<number | null> => null),
  finishRescoreAct: vi.fn(async () => true),
  getResponseRecord: vi.fn(async (..._args: unknown[]): Promise<unknown> => null),
  claimRescoreActAbandons: vi.fn(async (): Promise<unknown[]> => []),
  endRescoreAct: vi.fn(async () => true),
  releaseUnknownTurnRescore: vi.fn(async (..._args: unknown[]): Promise<boolean> => true),
  finishUnknownTurnRescore: vi.fn(async () => true),
  expireUnknownTurnRescores: vi.fn(async () => 0),
  recordRescoreResult: vi.fn(async () => true),
  getTurnForRescore: vi.fn(),
  analyzeMessageRisk: vi.fn(),
  runCrisisPipeline: vi.fn(async (): Promise<Record<string, unknown>> => ({})),
  injectGuidance: vi.fn(),
  getSessionCheckin: vi.fn(async (): Promise<unknown> => null),
  onAssessorRecovered: vi.fn(),
  isPagerBlankedHarnessProcess: vi.fn(() => false),
}));

vi.mock('./unknownTurnFloor.js', () => ({
  unknownTurnFloorOn: m.unknownTurnFloorOn,
  refreshSafetySwitches: m.refreshSafetySwitches,
}));
vi.mock('../db/unknownTurns.queries.js', () => ({
  claimUnknownTurnRescores: m.claimUnknownTurnRescores,
  claimUnknownTurnRescoreFor: m.claimUnknownTurnRescoreFor,
  claimRescoreActs: m.claimRescoreActs,
  nextUnknownTurnRescoreDueMs: m.nextUnknownTurnRescoreDueMs,
  finishRescoreAct: m.finishRescoreAct,
  getResponseRecord: m.getResponseRecord,
  claimRescoreActAbandons: m.claimRescoreActAbandons,
  endRescoreAct: m.endRescoreAct,
  releaseUnknownTurnRescore: m.releaseUnknownTurnRescore,
  finishUnknownTurnRescore: m.finishUnknownTurnRescore,
  expireUnknownTurnRescores: m.expireUnknownTurnRescores,
  recordRescoreResult: m.recordRescoreResult,
  getTurnForRescore: m.getTurnForRescore,
}));
vi.mock('./crisisDetection.service.js', () => ({ analyzeMessageRisk: m.analyzeMessageRisk }));
vi.mock('./crisisPipeline.service.js', () => ({
  runCrisisPipeline: m.runCrisisPipeline,
  checkinFreeText: (c: { text?: string } | null) => c?.text ?? '',
  stitchSplitTurnParts: (turn: { content: string }) => ({ content: turn.content, priorMessageIds: [] }),
  withCheckinContext: async (_id: string, history: unknown[]) => history,
}));
vi.mock('../db/index.js', () => ({ getSessionCheckin: m.getSessionCheckin }));
vi.mock('./chatTherapy.service.js', () => ({ injectGuidance: m.injectGuidance }));
vi.mock('./riskAssessorHealth.service.js', () => ({ onAssessorRecovered: m.onAssessorRecovered }));
vi.mock('../utils/pagerBlankedProcess.js', () => ({ isPagerBlankedHarnessProcess: m.isPagerBlankedHarnessProcess }));

const {
  sweepUnknownTurnRescores,
  scheduleUnknownTurnRescore,
  rescoreTurnNow,
  rescoreRetryDelayMs,
  RESCORE_AFTER_RECOVERY_MS,
  RESCORE_BATCH,
  RESCORE_FIRST_DELAY_MS,
  RESCORE_MAX_AGE_MS,
  RESCORE_RETRY_DELAYS_MS,
  RESCORE_RETRY_SLOW_MS,
  RESCORE_STALE_CLAIM_MS,
  _resetRescoreStateForTests,
  _rescoreScheduledForTests,
  _scheduleRescoresInTests,
} = await import('./unknownTurnRescore.service.js');

const claim = (over: Record<string, unknown> = {}) => ({
  historyId: 11,
  sessionId: 'live_session_A',
  messageId: 501,
  ageMs: 95_000,
  attempts: 0,
  need: 'safety_question',
  floored: true,
  source: null,
  ...over,
});
const HISTORY = [
  { role: 'assistant', content: 'Are you having thoughts of suicide?', content_redacted: null, message_id: 500 },
  { role: 'user', content: 'yes', content_redacted: null, message_id: 501 },
];
const stored = (over: Record<string, unknown> = {}) => ({
  notRescored: false,
  content: 'yes',
  saidAt: new Date(),
  sessionType: 'realtime',
  sessionStatus: 'active',
  history: HISTORY,
  ...over,
});
const answered = (riskScore: number, severity: string) => ({
  riskScore,
  severity,
  factors: ['f'],
  breakdown: {},
  assessmentStatus: 'scored',
  rescoreRow: {
    riskScore,
    severity: severity === 'none' ? null : severity,
    scoreFactorsJson: JSON.stringify({ method: 'llm_assessed' }),
  },
});
const stillDown = { riskScore: 0, severity: 'none', factors: [], breakdown: {}, assessmentStatus: 'unscored_timeout' };

beforeEach(() => {
  vi.clearAllMocks();
  _resetRescoreStateForTests();
  _scheduleRescoresInTests(false);
  m.unknownTurnFloorOn.mockReturnValue(true);
  m.isPagerBlankedHarnessProcess.mockReturnValue(false);
  m.claimUnknownTurnRescores.mockResolvedValue([]);
  m.claimUnknownTurnRescoreFor.mockResolvedValue(null);
  m.claimRescoreActs.mockResolvedValue([]);
  m.nextUnknownTurnRescoreDueMs.mockResolvedValue(null);
  m.releaseUnknownTurnRescore.mockReset().mockResolvedValue(true);
  m.finishRescoreAct.mockResolvedValue(true);
  m.getResponseRecord.mockResolvedValue({ record: NOTHING_ON_RECORD, unflaggedSince: false });
  m.claimRescoreActAbandons.mockResolvedValue([]);
  m.finishUnknownTurnRescore.mockResolvedValue(true);
  m.expireUnknownTurnRescores.mockResolvedValue(0);
  m.recordRescoreResult.mockResolvedValue(true);
  m.getTurnForRescore.mockResolvedValue(stored());
  m.analyzeMessageRisk.mockResolvedValue(answered(0, 'none'));
  m.getSessionCheckin.mockResolvedValue(null);
  m.runCrisisPipeline.mockResolvedValue({});
});
afterEach(() => {
  _resetRescoreStateForTests();
  _scheduleRescoresInTests(false);
  vi.useRealTimers();
});

describe('nothing runs unless it should', () => {
  it('switch OFF: no claim, no expiry, no score', async () => {
    m.unknownTurnFloorOn.mockReturnValue(false);
    expect(await sweepUnknownTurnRescores()).toEqual({ rescored: 0, actedOn: 0, stillUnknown: 0, ended: 0 });
    expect(m.claimUnknownTurnRescores).not.toHaveBeenCalled();
    expect(m.claimRescoreActs).not.toHaveBeenCalled();
    expect(m.expireUnknownTurnRescores).not.toHaveBeenCalled();
    expect(m.analyzeMessageRisk).not.toHaveBeenCalled();
  });

  it('a pass is background work: it takes a fresh reading of the switch before deciding', async () => {
    await sweepUnknownTurnRescores();
    expect(m.refreshSafetySwitches).toHaveBeenCalledTimes(1);
    expect(m.refreshSafetySwitches.mock.invocationCallOrder[0]).toBeLessThan(
      m.unknownTurnFloorOn.mock.invocationCallOrder[0],
    );
  });

  it('a pager-blanked harness process never claims a turn (it may share a database with a live server)', async () => {
    m.isPagerBlankedHarnessProcess.mockReturnValue(true);
    await sweepUnknownTurnRescores();
    expect(m.unknownTurnFloorOn).not.toHaveBeenCalled();
    expect(m.claimUnknownTurnRescores).not.toHaveBeenCalled();
    expect(m.claimRescoreActs).not.toHaveBeenCalled();
    expect(await rescoreTurnNow('live_session_A', 501, 5000)).toBe('not_tried');
    expect(m.claimUnknownTurnRescoreFor).not.toHaveBeenCalled();
  });

  it('never throws: a failed claim is logged and the debts stay on their rows', async () => {
    m.claimUnknownTurnRescores.mockRejectedValue(new Error('db down'));
    await expect(sweepUnknownTurnRescores()).resolves.toEqual({ rescored: 0, actedOn: 0, stillUnknown: 0, ended: 0 });
  });
});

describe('a pass', () => {
  it('claims with the two-hour window and the stale-claim bound, and expires what is older', async () => {
    m.expireUnknownTurnRescores.mockResolvedValue(2);
    const done = await sweepUnknownTurnRescores();
    expect(done.ended).toBe(2);
    expect(RESCORE_MAX_AGE_MS).toBe(2 * 60 * 60 * 1000);
    expect(m.expireUnknownTurnRescores).toHaveBeenCalledWith(7200, RESCORE_STALE_CLAIM_MS / 1000, expect.any(Number));
    expect(m.claimUnknownTurnRescores).toHaveBeenCalledWith(
      RESCORE_BATCH,
      expect.any(String),
      RESCORE_STALE_CLAIM_MS / 1000,
      7200,
    );
  });

  it('scores the turn as a re-score, on the conversation as it stood when the turn was said', async () => {
    m.claimUnknownTurnRescores.mockResolvedValue([claim()]);
    await sweepUnknownTurnRescores();
    expect(m.getTurnForRescore).toHaveBeenCalledWith('live_session_A', 501, 10);
    expect(m.analyzeMessageRisk).toHaveBeenCalledTimes(1);
    expect(m.analyzeMessageRisk).toHaveBeenCalledWith(
      // `rescore_history_id`: the session's risk is read as it stood before
      // this turn's own risk row (crisisDetection getSessionRiskContextAsOf).
      { content: 'yes', session_id: 'live_session_A', message_id: 501, rescore: true, rescore_history_id: 11 },
      HISTORY,
    );
  });

  it('none or low: recorded against the same row, and nothing else happens (the floor flag is not lowered)', async () => {
    m.claimUnknownTurnRescores.mockResolvedValue([claim()]);
    m.analyzeMessageRisk.mockResolvedValue(answered(10, 'none'));
    const done = await sweepUnknownTurnRescores();
    expect(done).toEqual({ rescored: 1, actedOn: 0, stillUnknown: 0, ended: 0 });
    // No response is owed: recorded straight to 'done' (no verdict to act on).
    expect(m.recordRescoreResult).toHaveBeenCalledWith(
      11,
      10,
      null,
      JSON.stringify({ method: 'llm_assessed' }),
      null,
      expect.any(String),
    );
    expect(m.runCrisisPipeline).not.toHaveBeenCalled();
    expect(m.finishRescoreAct).not.toHaveBeenCalled();
  });

  it('a failed periodic sweep, never floored: none ends it quietly, a late medium or high is acted on', async () => {
    m.claimUnknownTurnRescores.mockResolvedValue([claim({ need: 'sweep_only', floored: false })]);
    m.analyzeMessageRisk.mockResolvedValue(answered(0, 'none'));
    expect(await sweepUnknownTurnRescores()).toEqual({ rescored: 1, actedOn: 0, stillUnknown: 0, ended: 0 });
    expect(m.recordRescoreResult).toHaveBeenCalledTimes(1);
    expect(m.runCrisisPipeline).not.toHaveBeenCalled();
    for (const [score, severity] of [
      [55, 'medium'],
      [85, 'high'],
    ] as const) {
      m.runCrisisPipeline.mockClear();
      m.finishRescoreAct.mockClear();
      m.claimUnknownTurnRescores.mockResolvedValue([claim({ need: 'sweep_only', floored: false })]);
      m.analyzeMessageRisk.mockResolvedValue(answered(score, severity));
      expect(await sweepUnknownTurnRescores()).toEqual({ rescored: 1, actedOn: 1, stillUnknown: 0, ended: 0 });
      expect(m.runCrisisPipeline).toHaveBeenCalledTimes(1);
      expect(m.finishRescoreAct).toHaveBeenCalledWith(11);
    }
  });

  it.each([
    [55, 'medium'],
    [85, 'high'],
  ])(
    '%i / %s: recorded against the same row, then acted on by the ordinary pipeline as a late score',
    async (score, sev) => {
      m.claimUnknownTurnRescores.mockResolvedValue([claim()]);
      m.analyzeMessageRisk.mockResolvedValue(answered(score, sev));
      const done = await sweepUnknownTurnRescores();
      expect(done).toEqual({ rescored: 1, actedOn: 1, stillUnknown: 0, ended: 0 });
      // Review F6: the response is owed from the same write as the score
      // (the verdict travels with it), and only then is it made.
      expect(m.recordRescoreResult).toHaveBeenCalledWith(
        11,
        score,
        sev,
        expect.any(String),
        expect.any(String),
        expect.any(String),
      );
      const owed = JSON.parse((m.recordRescoreResult.mock.calls[0] as unknown as unknown[])[4] as string) as Record<
        string,
        unknown
      >;
      expect(owed).toMatchObject({ riskScore: score, severity: sev });
      expect(owed).not.toHaveProperty('rescoreRow');
      expect(m.runCrisisPipeline).toHaveBeenCalledTimes(1);
      const [turn, channel, options] = m.runCrisisPipeline.mock.calls[0] as unknown as [
        Record<string, unknown>,
        string,
        {
          rescored: {
            verdict: Record<string, unknown>;
            live: boolean;
            lateSeconds: number;
            historyId: number;
            pageOnRecord: boolean;
          };
        },
      ];
      expect(options.rescored.historyId).toBe(11);
      expect(options.rescored.pageOnRecord).toBe(false);
      // A fresh response does not look for an earlier page.
      expect(m.getResponseRecord).not.toHaveBeenCalled();
      expect(options.rescored).not.toHaveProperty('resumed');
      // "Flagged high" was read as of the turn; paging is a question about now.
      expect(options.rescored.verdict.sessionFlaggedHigh).toBeNull();
      // Done only after the pipeline has responded.
      expect(m.finishRescoreAct).toHaveBeenCalledWith(11);
      expect(m.runCrisisPipeline.mock.invocationCallOrder[0]).toBeLessThan(
        m.finishRescoreAct.mock.invocationCallOrder[0],
      );
      expect(turn).toEqual({ sessionId: 'live_session_A', messageId: 501, content: 'yes' });
      expect(channel).toBe('realtime');
      expect(options.rescored.live).toBe(true);
      expect(options.rescored.lateSeconds).toBe(95);
      expect(options.rescored.verdict).toMatchObject({ riskScore: score, severity: sev });
      // The row values are the record's, not the pipeline's.
      expect(options.rescored.verdict).not.toHaveProperty('rescoreRow');
      // Recorded before it is acted on.
      expect(m.recordRescoreResult.mock.invocationCallOrder[0]).toBeLessThan(
        m.runCrisisPipeline.mock.invocationCallOrder[0],
      );
    },
  );

  it('a chat turn goes down the chat channel; an ended session is acted on as not live', async () => {
    m.claimUnknownTurnRescores.mockResolvedValue([claim()]);
    m.getTurnForRescore.mockResolvedValue(stored({ sessionType: 'chat', sessionStatus: 'ended' }));
    m.analyzeMessageRisk.mockResolvedValue(answered(85, 'high'));
    await sweepUnknownTurnRescores();
    const [, channel, options] = m.runCrisisPipeline.mock.calls[0] as unknown as [
      unknown,
      string,
      { rescored: { live: boolean } },
    ];
    expect(channel).toBe('chat');
    expect(options.rescored.live).toBe(false);
  });

  it('a live chat: the late steer is put before the model for the next message; never for voice or an ended chat', async () => {
    m.runCrisisPipeline.mockResolvedValue({ steeringGuidance: 'CHAT_STEER' });
    m.analyzeMessageRisk.mockResolvedValue(answered(55, 'medium'));
    m.claimUnknownTurnRescores.mockResolvedValue([claim()]);
    m.getTurnForRescore.mockResolvedValue(stored({ sessionType: 'chat', sessionStatus: 'active' }));
    await sweepUnknownTurnRescores();
    expect(m.injectGuidance).toHaveBeenCalledTimes(1);
    expect(m.injectGuidance).toHaveBeenCalledWith('live_session_A', 'CHAT_STEER');
    m.injectGuidance.mockClear();
    for (const s of [stored({ sessionType: 'chat', sessionStatus: 'ended' }), stored()]) {
      m.claimUnknownTurnRescores.mockResolvedValue([claim()]);
      m.getTurnForRescore.mockResolvedValue(s);
      await sweepUnknownTurnRescores();
    }
    expect(m.injectGuidance).not.toHaveBeenCalled();
  });

  it('the assessor fails again: handed back as still owed, with the back-off, and nothing is acted on', async () => {
    m.claimUnknownTurnRescores.mockResolvedValue([claim({ attempts: 1 })]);
    m.analyzeMessageRisk.mockResolvedValue(stillDown);
    const done = await sweepUnknownTurnRescores();
    expect(done).toEqual({ rescored: 0, actedOn: 0, stillUnknown: 1, ended: 0 });
    expect(m.releaseUnknownTurnRescore).toHaveBeenCalledWith(
      11,
      2,
      RESCORE_RETRY_DELAYS_MS[1] / 1000,
      'unscored_timeout',
    );
    expect(m.recordRescoreResult).not.toHaveBeenCalled();
    expect(m.runCrisisPipeline).not.toHaveBeenCalled();
  });

  it('the back-off: 30 s, 2 min, 5 min, then every 10 min', () => {
    expect([1, 2, 3, 4, 9].map(rescoreRetryDelayMs)).toEqual([30_000, 120_000, 300_000, 600_000, 600_000]);
    expect(RESCORE_RETRY_SLOW_MS).toBe(600_000);
  });

  it('still failing with no time left inside the two hours: marked expired, the turn stays unknown', async () => {
    m.claimUnknownTurnRescores.mockResolvedValue([claim({ attempts: 12, ageMs: RESCORE_MAX_AGE_MS - 60_000 })]);
    m.analyzeMessageRisk.mockResolvedValue(stillDown);
    const done = await sweepUnknownTurnRescores();
    expect(done.ended).toBe(1);
    expect(m.finishUnknownTurnRescore).toHaveBeenCalledWith(11, 'expired', 'assessor_still_failing');
    expect(m.releaseUnknownTurnRescore).not.toHaveBeenCalled();
  });

  it('a turn whose words are not stored cannot be scored: marked unavailable, the assessor is not asked', async () => {
    m.claimUnknownTurnRescores.mockResolvedValue([claim({ messageId: null })]);
    m.getTurnForRescore.mockResolvedValue(stored({ content: null, history: [] }));
    const done = await sweepUnknownTurnRescores();
    expect(done.ended).toBe(1);
    expect(m.finishUnknownTurnRescore).toHaveBeenCalledWith(11, 'unavailable', 'content_not_stored');
    expect(m.analyzeMessageRisk).not.toHaveBeenCalled();
  });

  it("a pre-session check-in is re-scored on the check-in's own text, with no history", async () => {
    m.claimUnknownTurnRescores.mockResolvedValue([claim({ messageId: null, source: 'checkin' })]);
    m.getTurnForRescore.mockResolvedValue(stored({ content: null, history: [] }));
    m.getSessionCheckin.mockResolvedValue({ text: 'I have been thinking about ending it' });
    await sweepUnknownTurnRescores();
    expect(m.analyzeMessageRisk).toHaveBeenCalledWith(
      {
        content: 'I have been thinking about ending it',
        session_id: 'live_session_A',
        source: 'checkin',
        rescore: true,
        rescore_history_id: 11,
      },
      [],
    );
  });

  it('another instance took the claim meanwhile: this one records nothing more and does not act', async () => {
    m.claimUnknownTurnRescores.mockResolvedValue([claim()]);
    m.analyzeMessageRisk.mockResolvedValue(answered(85, 'high'));
    m.recordRescoreResult.mockResolvedValue(false);
    const done = await sweepUnknownTurnRescores();
    expect(done).toEqual({ rescored: 0, actedOn: 0, stillUnknown: 0, ended: 0 });
    expect(m.runCrisisPipeline).not.toHaveBeenCalled();
  });

  // Review F4: a demo or harness session is never re-scored by a live server.
  it('a demo or harness session that reached a claim is ended before the assessor is asked or anything is acted on', async () => {
    m.claimUnknownTurnRescores.mockResolvedValue([claim()]);
    m.getTurnForRescore.mockResolvedValue(stored({ notRescored: true }));
    const done = await sweepUnknownTurnRescores();
    expect(done).toEqual({ rescored: 0, actedOn: 0, stillUnknown: 0, ended: 1 });
    expect(m.finishUnknownTurnRescore).toHaveBeenCalledWith(11, 'unavailable', 'demo_or_harness_session');
    expect(m.analyzeMessageRisk).not.toHaveBeenCalled();
    expect(m.getSessionCheckin).not.toHaveBeenCalled();
    expect(m.runCrisisPipeline).not.toHaveBeenCalled();
  });

  // Review F6: recorded as 'acting' in the same write as the score; a process
  // that stops before responding leaves the debt for the next pass.
  it('the response fails after the score was recorded: NOT marked done; the turn is left owing its response', async () => {
    m.claimUnknownTurnRescores.mockResolvedValue([claim()]);
    m.analyzeMessageRisk.mockResolvedValue(answered(85, 'high'));
    m.runCrisisPipeline.mockRejectedValue(new Error('process is going down'));
    const done = await sweepUnknownTurnRescores();
    expect(m.recordRescoreResult).toHaveBeenCalledTimes(1);
    expect(m.finishRescoreAct).not.toHaveBeenCalled();
    expect(done.actedOn).toBe(0);
  });

  it('the pipeline reports it could not respond (its error result): NOT marked done either', async () => {
    m.claimUnknownTurnRescores.mockResolvedValue([claim()]);
    m.analyzeMessageRisk.mockResolvedValue(answered(85, 'high'));
    m.runCrisisPipeline.mockResolvedValue({ riskScore: 0, severity: 'none', assessmentStatus: 'unscored_error' });
    await sweepUnknownTurnRescores();
    expect(m.finishRescoreAct).not.toHaveBeenCalled();
  });

  it('one probe per pass while the assessor is down: the rest of the batch is handed back untried', async () => {
    m.claimUnknownTurnRescores.mockResolvedValue([
      claim({ historyId: 1 }),
      claim({ historyId: 2, attempts: 3 }),
      claim({ historyId: 3 }),
    ]);
    m.analyzeMessageRisk.mockResolvedValue(stillDown);
    const done = await sweepUnknownTurnRescores();
    expect(m.analyzeMessageRisk).toHaveBeenCalledTimes(1);
    expect(done.stillUnknown).toBe(3);
    // The tried one counts an attempt; the others keep theirs.
    expect(m.releaseUnknownTurnRescore.mock.calls).toEqual([
      [1, 1, RESCORE_RETRY_DELAYS_MS[0] / 1000, 'unscored_timeout'],
      [2, 3, RESCORE_RETRY_DELAYS_MS[0] / 1000, 'not_tried_assessor_down'],
      [3, 0, RESCORE_RETRY_DELAYS_MS[0] / 1000, 'not_tried_assessor_down'],
    ]);
  });

  it('one turn that throws does not stop the others', async () => {
    m.claimUnknownTurnRescores.mockResolvedValue([claim({ historyId: 1 }), claim({ historyId: 2 })]);
    m.getTurnForRescore.mockRejectedValueOnce(new Error('db blip'));
    m.analyzeMessageRisk.mockResolvedValue(answered(0, 'none'));
    const done = await sweepUnknownTurnRescores();
    expect(done.rescored).toBe(1);
    expect(m.recordRescoreResult).toHaveBeenCalledWith(2, 0, null, expect.any(String), null, expect.any(String));
  });

  it('two passes at once are one pass', async () => {
    let release: (v: unknown[]) => void = () => undefined;
    m.claimUnknownTurnRescores.mockReturnValue(new Promise((r) => (release = r)));
    const a = sweepUnknownTurnRescores();
    const b = sweepUnknownTurnRescores();
    release([]);
    await Promise.all([a, b]);
    expect(m.claimUnknownTurnRescores).toHaveBeenCalledTimes(1);
  });
});

const NOTHING_ON_RECORD = {
  steer: false,
  ladder: false,
  flag: false,
  autoFlag: false,
  respond: false,
  page: false,
  card: false,
};

describe('a response still owed after a restart is resumed (review F6)', () => {
  const owed = (over: Record<string, unknown> = {}) => ({
    historyId: 11,
    sessionId: 'live_session_A',
    messageId: 501,
    ageMs: 400_000,
    source: null,
    act: { riskScore: 85, severity: 'high', factors: ['f'], breakdown: {}, assessmentStatus: 'scored' },
    ...over,
  });

  it('claims what has been owed longer than the stale bound, responds through the pipeline, then marks it done', async () => {
    m.claimRescoreActs.mockResolvedValue([owed()]);
    const done = await sweepUnknownTurnRescores();
    expect(m.claimRescoreActs).toHaveBeenCalledWith(
      RESCORE_BATCH,
      expect.any(String),
      RESCORE_STALE_CLAIM_MS / 1000,
      expect.any(Number),
      // Capped like the response owed to a scored turn: 2 h, 5 resumes.
      7200,
      5,
    );
    expect(done.actedOn).toBe(1);
    // The turn is not scored again: the stored verdict is what is acted on.
    expect(m.analyzeMessageRisk).not.toHaveBeenCalled();
    expect(m.recordRescoreResult).not.toHaveBeenCalled();
    const [turn, channel, options] = m.runCrisisPipeline.mock.calls[0] as unknown as [
      Record<string, unknown>,
      string,
      { rescored: Record<string, unknown> },
    ];
    expect(turn).toMatchObject({ sessionId: 'live_session_A', messageId: 501 });
    expect(channel).toBe('realtime');
    expect(options.rescored).toMatchObject({
      verdict: { riskScore: 85, severity: 'high' },
      live: true,
      lateSeconds: 400,
      historyId: 11,
      pageOnRecord: false,
      // A resumed response: told so, with what is already on record.
      resumed: true,
      record: NOTHING_ON_RECORD,
    });
    expect(m.finishRescoreAct).toHaveBeenCalledWith(11);
  });

  it('a page for this late score is already on record: the pipeline is told, so the on-call is not paged twice', async () => {
    m.claimRescoreActs.mockResolvedValue([owed()]);
    m.getResponseRecord.mockResolvedValue({ record: { ...NOTHING_ON_RECORD, page: true }, unflaggedSince: false });
    await sweepUnknownTurnRescores();
    // Read for the late score (counted from when it was recorded), by row id.
    expect(m.getResponseRecord).toHaveBeenCalledWith('live_session_A', 11, 'rescore');
    const options = (m.runCrisisPipeline.mock.calls[0] as unknown as unknown[])[2] as {
      rescored: { pageOnRecord: boolean };
    };
    expect(options.rescored.pageOnRecord).toBe(true);
  });

  it('what is on record cannot be read: nothing is done on a guess; the turn stays owed for a later pass', async () => {
    m.claimRescoreActs.mockResolvedValue([owed()]);
    m.getResponseRecord.mockRejectedValue(new Error('db blip'));
    await sweepUnknownTurnRescores();
    expect(m.runCrisisPipeline).not.toHaveBeenCalled();
    expect(m.finishRescoreAct).not.toHaveBeenCalled();
  });

  it('the resumed response fails again: still not done, tried on a later pass; other work of the pass goes on', async () => {
    m.claimRescoreActs.mockResolvedValue([owed()]);
    m.runCrisisPipeline.mockRejectedValue(new Error('still failing'));
    m.claimUnknownTurnRescores.mockResolvedValue([claim({ historyId: 12 })]);
    m.analyzeMessageRisk.mockResolvedValue(answered(0, 'none'));
    const done = await sweepUnknownTurnRescores();
    expect(m.finishRescoreAct).not.toHaveBeenCalled();
    expect(done.rescored).toBe(1);
  });

  it('a demo or harness session, or a stored verdict that is not medium or high: closed without acting', async () => {
    m.claimRescoreActs.mockResolvedValue([owed(), owed({ historyId: 12, act: null })]);
    m.getTurnForRescore.mockResolvedValueOnce(stored({ notRescored: true })).mockResolvedValue(stored());
    const done = await sweepUnknownTurnRescores();
    expect(m.runCrisisPipeline).not.toHaveBeenCalled();
    expect(m.finishRescoreAct.mock.calls).toEqual([[11], [12]]);
    expect(done.actedOn).toBe(0);
  });

  it('looking for owed responses fails: the pass still re-scores what is due', async () => {
    m.claimRescoreActs.mockRejectedValue(new Error('db blip'));
    m.claimUnknownTurnRescores.mockResolvedValue([claim()]);
    const done = await sweepUnknownTurnRescores();
    expect(done.rescored).toBe(1);
  });
});

describe('rescoreTurnNow: the one immediate attempt before the unknown page', () => {
  it('claims exactly that turn, re-scores it, and says it now has a score', async () => {
    m.claimUnknownTurnRescoreFor.mockResolvedValue(claim());
    m.analyzeMessageRisk.mockResolvedValue(answered(10, 'none'));
    expect(await rescoreTurnNow('live_session_A', 501, 5000)).toBe('scored');
    expect(m.claimUnknownTurnRescoreFor).toHaveBeenCalledWith('live_session_A', 501, expect.any(String));
    expect(m.recordRescoreResult).toHaveBeenCalledTimes(1);
    // Only this turn: no batch claim, no expiry.
    expect(m.claimUnknownTurnRescores).not.toHaveBeenCalled();
  });

  it('a high score on the attempt is acted on by the ordinary pipeline (it pages as high, not as unknown)', async () => {
    m.claimUnknownTurnRescoreFor.mockResolvedValue(claim());
    m.analyzeMessageRisk.mockResolvedValue(answered(85, 'high'));
    expect(await rescoreTurnNow('live_session_A', 501, 5000)).toBe('scored');
    expect(m.runCrisisPipeline).toHaveBeenCalledTimes(1);
    expect(m.finishRescoreAct).toHaveBeenCalledWith(11);
  });

  it('the assessor fails again: still unknown, and the turn is handed back for the ordinary back-off', async () => {
    m.claimUnknownTurnRescoreFor.mockResolvedValue(claim());
    m.analyzeMessageRisk.mockResolvedValue(stillDown);
    expect(await rescoreTurnNow('live_session_A', 501, 5000)).toBe('still_unknown');
    expect(m.releaseUnknownTurnRescore).toHaveBeenCalledWith(
      11,
      1,
      RESCORE_RETRY_DELAYS_MS[0] / 1000,
      'unscored_timeout',
    );
  });

  it('nothing to claim (no pending row, or another instance has it): not tried', async () => {
    expect(await rescoreTurnNow('live_session_A', 501, 5000)).toBe('not_tried');
    expect(m.analyzeMessageRisk).not.toHaveBeenCalled();
  });

  it('switch off: not tried, nothing claimed', async () => {
    m.unknownTurnFloorOn.mockReturnValue(false);
    expect(await rescoreTurnNow('live_session_A', 501, 5000)).toBe('not_tried');
    expect(m.claimUnknownTurnRescoreFor).not.toHaveBeenCalled();
  });

  it('bounded: no answer inside the bound is timed_out, and the attempt still finishes and records', async () => {
    vi.useFakeTimers();
    m.claimUnknownTurnRescoreFor.mockResolvedValue(claim());
    let answer: (v: unknown) => void = () => undefined;
    m.analyzeMessageRisk.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const pending = rescoreTurnNow('live_session_A', 501, 5000);
    await vi.advanceTimersByTimeAsync(5001);
    expect(await pending).toBe('timed_out');
    expect(m.recordRescoreResult).not.toHaveBeenCalled();
    answer(answered(85, 'high'));
    await vi.advanceTimersByTimeAsync(1);
    expect(m.recordRescoreResult).toHaveBeenCalledTimes(1);
    expect(m.runCrisisPipeline).toHaveBeenCalledTimes(1);
  });

  it('never throws: a failed claim or a failed re-score is still unknown', async () => {
    m.claimUnknownTurnRescoreFor.mockRejectedValue(new Error('db down'));
    expect(await rescoreTurnNow('live_session_A', 501, 5000)).toBe('still_unknown');
    m.claimUnknownTurnRescoreFor.mockResolvedValue(claim());
    m.getTurnForRescore.mockRejectedValue(new Error('db down'));
    expect(await rescoreTurnNow('live_session_A', 501, 5000)).toBe('still_unknown');
  });
});

describe('when a pass is scheduled', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    _scheduleRescoresInTests(true);
  });

  it('30 s after a turn is marked unknown; one timer however many turns ask', async () => {
    scheduleUnknownTurnRescore();
    scheduleUnknownTurnRescore();
    expect(_rescoreScheduledForTests()).toBe(true);
    await vi.advanceTimersByTimeAsync(RESCORE_FIRST_DELAY_MS - 1000);
    expect(m.claimUnknownTurnRescores).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1100);
    expect(m.claimUnknownTurnRescores).toHaveBeenCalledTimes(1);
    expect(_rescoreScheduledForTests()).toBe(false);
  });

  it('listens for the assessor recovering, once, and then runs a second after it does', async () => {
    scheduleUnknownTurnRescore();
    scheduleUnknownTurnRescore();
    await vi.advanceTimersByTimeAsync(0);
    expect(m.onAssessorRecovered).toHaveBeenCalledTimes(1);
    const recovered = m.onAssessorRecovered.mock.calls[0][0] as () => void;
    // The assessor answers 5 s later: the pass is brought forward from 30 s.
    await vi.advanceTimersByTimeAsync(5000);
    recovered();
    await vi.advanceTimersByTimeAsync(RESCORE_AFTER_RECOVERY_MS + 50);
    expect(m.claimUnknownTurnRescores).toHaveBeenCalledTimes(1);
  });

  it('a later request never pushes an earlier pass back', async () => {
    scheduleUnknownTurnRescore(1000);
    scheduleUnknownTurnRescore(60_000);
    await vi.advanceTimersByTimeAsync(1100);
    expect(m.claimUnknownTurnRescores).toHaveBeenCalledTimes(1);
  });

  it('a turn still unknown after a pass brings the next pass round without waiting for the backstop tick', async () => {
    m.claimUnknownTurnRescores.mockResolvedValueOnce([claim()]).mockResolvedValue([]);
    m.analyzeMessageRisk.mockResolvedValue(stillDown);
    await sweepUnknownTurnRescores();
    expect(_rescoreScheduledForTests()).toBe(true);
    await vi.advanceTimersByTimeAsync(RESCORE_RETRY_DELAYS_MS[0] + 1100);
    expect(m.claimUnknownTurnRescores).toHaveBeenCalledTimes(2);
  });

  // Review (second round) 2. One pending turn in a small model of its row:
  // claimable by a pass only once its notBefore has come, handed back with
  // the back-off, and "when is the next one due" read from it.
  describe('the back-off is kept: 30 s, 2 min, 5 min after each failure, never the 3-minute backstop', () => {
    const T0 = new Date('2026-12-22T05:00:00Z').getTime();
    let row: { notBefore: number; attempts: number; state: 'pending' | 'running' };
    let attemptsAt: number[];
    const sinceStart = () => Date.now() - T0;

    beforeEach(() => {
      vi.setSystemTime(new Date(T0));
      row = { notBefore: T0, attempts: 0, state: 'pending' };
      attemptsAt = [];
      m.analyzeMessageRisk.mockImplementation(async () => {
        attemptsAt.push(sinceStart());
        return stillDown;
      });
      const take = () => {
        row.state = 'running';
        return claim({ attempts: row.attempts, ageMs: sinceStart() });
      };
      m.claimUnknownTurnRescores.mockImplementation(async () =>
        row.state === 'pending' && row.notBefore <= Date.now() ? [take()] : [],
      );
      m.claimUnknownTurnRescoreFor.mockImplementation(async () => (row.state === 'pending' ? take() : null));
      m.releaseUnknownTurnRescore.mockImplementation(async (..._args: unknown[]) => {
        const [, attempts, delaySeconds] = _args as [number, number, number];
        row = { notBefore: Date.now() + delaySeconds * 1000, attempts, state: 'pending' };
        return true;
      });
      m.nextUnknownTurnRescoreDueMs.mockImplementation(async () =>
        row.state === 'pending' ? Math.max(0, row.notBefore - Date.now()) : null,
      );
    });

    it('the immediate attempt failed 5 s after the turn (the pass asked for at turn time comes too early)', async () => {
      // At the turn: the pipeline asks for the ordinary first pass (30 s).
      scheduleUnknownTurnRescore();
      // 5 s later the immediate re-score fails: the row is due 30 s after THAT.
      await vi.advanceTimersByTimeAsync(5000);
      expect(await rescoreTurnNow('live_session_A', 501, 5000)).toBe('still_unknown');
      expect(row.notBefore - T0).toBe(35_000);
      // The 30 s pass finds the row not due; it must come back at 36 s, and
      // then keep the cadence: +30 s, +2 min, +5 min, each from the failure.
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect(attemptsAt.slice(0, 4)).toEqual([5000, 35_000 + 1000, 36_000 + 120_000 + 1000, 157_000 + 300_000 + 1000]);
      // After the third back-off: every 10 min.
      expect(attemptsAt[4] - attemptsAt[3]).toBe(RESCORE_RETRY_SLOW_MS + 1000);
      // The pass that came too early claimed nothing and did not call the assessor.
      expect(attemptsAt).not.toContain(30_000);
    });

    it('no immediate attempt (the assessor was already known to be down): first pass at 30 s, then the same cadence', async () => {
      scheduleUnknownTurnRescore();
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect(attemptsAt.slice(0, 4)).toEqual([
        30_000,
        30_000 + 30_000 + 1000,
        61_000 + 120_000 + 1000,
        182_000 + 300_000 + 1000,
      ]);
    });

    it('a pass that claims nothing while a turn is pending comes back when that turn is due', async () => {
      row.notBefore = T0 + 100_000;
      await sweepUnknownTurnRescores();
      expect(attemptsAt).toEqual([]);
      expect(_rescoreScheduledForTests()).toBe(true);
      await vi.advanceTimersByTimeAsync(100_000 + 1000);
      expect(attemptsAt).toEqual([101_000]);
    });

    it('nothing pending: a pass schedules nothing', async () => {
      row.state = 'running';
      await sweepUnknownTurnRescores();
      expect(_rescoreScheduledForTests()).toBe(false);
    });

    it('when the next due time cannot be read, a pass that handed a turn back still comes round after the shortest back-off', async () => {
      m.nextUnknownTurnRescoreDueMs.mockRejectedValue(new Error('db blip'));
      await sweepUnknownTurnRescores();
      expect(attemptsAt).toEqual([0]);
      await vi.advanceTimersByTimeAsync(RESCORE_RETRY_DELAYS_MS[0] + 1000);
      expect(attemptsAt).toEqual([0, 31_000]);
    });
  });

  it('a pager-blanked harness process schedules nothing', () => {
    m.isPagerBlankedHarnessProcess.mockReturnValue(true);
    scheduleUnknownTurnRescore();
    expect(_rescoreScheduledForTests()).toBe(false);
  });

  it('in a unit test that did not ask for it, nothing is scheduled', () => {
    _scheduleRescoresInTests(false);
    scheduleUnknownTurnRescore();
    expect(_rescoreScheduledForTests()).toBe(false);
  });
});

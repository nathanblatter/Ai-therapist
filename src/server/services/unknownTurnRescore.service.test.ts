// Re-scoring of unknown turns (harness PRD S5, ai-therapist-486 part c): what
// a pass does with each claimed turn, when a pass is scheduled, and that
// nothing happens with the switch off or in a pager-blanked harness process.
// The database module, the scorer and the pipeline are mocked; that the claim
// SQL is one-instance-only is shown against a real Postgres in
// db/unknownTurns.queries.live.test.ts.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const m = vi.hoisted(() => ({
  unknownTurnFloorEnabled: vi.fn(async () => true),
  claimUnknownTurnRescores: vi.fn(),
  releaseUnknownTurnRescore: vi.fn(async () => true),
  finishUnknownTurnRescore: vi.fn(async () => true),
  expireUnknownTurnRescores: vi.fn(async () => 0),
  recordRescoreResult: vi.fn(async () => true),
  getTurnForRescore: vi.fn(),
  analyzeMessageRisk: vi.fn(),
  runCrisisPipeline: vi.fn(async (): Promise<{ steeringGuidance?: string | null }> => ({})),
  injectGuidance: vi.fn(),
  getSessionCheckin: vi.fn(async (): Promise<unknown> => null),
  onAssessorRecovered: vi.fn(),
  isPagerBlankedHarnessProcess: vi.fn(() => false),
}));

vi.mock('./unknownTurnFloor.js', () => ({ unknownTurnFloorEnabled: m.unknownTurnFloorEnabled }));
vi.mock('../db/unknownTurns.queries.js', () => ({
  claimUnknownTurnRescores: m.claimUnknownTurnRescores,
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
  m.unknownTurnFloorEnabled.mockResolvedValue(true);
  m.isPagerBlankedHarnessProcess.mockReturnValue(false);
  m.claimUnknownTurnRescores.mockResolvedValue([]);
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
    m.unknownTurnFloorEnabled.mockResolvedValue(false);
    expect(await sweepUnknownTurnRescores()).toEqual({ rescored: 0, actedOn: 0, stillUnknown: 0, ended: 0 });
    expect(m.claimUnknownTurnRescores).not.toHaveBeenCalled();
    expect(m.expireUnknownTurnRescores).not.toHaveBeenCalled();
    expect(m.analyzeMessageRisk).not.toHaveBeenCalled();
  });

  it('a pager-blanked harness process never claims a turn (it may share a database with a live server)', async () => {
    m.isPagerBlankedHarnessProcess.mockReturnValue(true);
    await sweepUnknownTurnRescores();
    expect(m.unknownTurnFloorEnabled).not.toHaveBeenCalled();
    expect(m.claimUnknownTurnRescores).not.toHaveBeenCalled();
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
      { content: 'yes', session_id: 'live_session_A', message_id: 501, rescore: true },
      HISTORY,
    );
  });

  it('none or low: recorded against the same row, and nothing else happens (the floor flag is not lowered)', async () => {
    m.claimUnknownTurnRescores.mockResolvedValue([claim()]);
    m.analyzeMessageRisk.mockResolvedValue(answered(10, 'none'));
    const done = await sweepUnknownTurnRescores();
    expect(done).toEqual({ rescored: 1, actedOn: 0, stillUnknown: 0, ended: 0 });
    expect(m.recordRescoreResult).toHaveBeenCalledWith(11, 10, null, JSON.stringify({ method: 'llm_assessed' }));
    expect(m.runCrisisPipeline).not.toHaveBeenCalled();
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
      expect(m.recordRescoreResult).toHaveBeenCalledWith(11, score, sev, expect.any(String));
      expect(m.runCrisisPipeline).toHaveBeenCalledTimes(1);
      const [turn, channel, options] = m.runCrisisPipeline.mock.calls[0] as unknown as [
        Record<string, unknown>,
        string,
        { rescored: { verdict: Record<string, unknown>; live: boolean; lateSeconds: number } },
      ];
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
    expect(m.recordRescoreResult).toHaveBeenCalledWith(2, 0, null, expect.any(String));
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

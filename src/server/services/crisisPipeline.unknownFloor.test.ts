// "Unknown is acted on" at the pipeline (harness PRD S5, ai-therapist-486) and
// the medium crisis card on voice (PRD P5, ai-therapist-495).
//
//   1. A turn the scorer marked as a floored unknown turn (which it only does
//      with system_config.unknown_turn_floor on) gets what a turn scored
//      50 / medium gets: the same steer, ladder requirement, flag, card and
//      work item, on both channels. On top: one page that says the risk is
//      UNKNOWN, staff-facing labels that say it is not a score, and a
//      re-score request. The result is never 0 / 'none'.
//   2. A verdict that is not marked is acted on exactly as before: `risk` is
//      the scorer's own object. (crisisPipeline.unknowns.test.ts, unchanged,
//      proves the status alone changes nothing.)
//   3. A pipeline exception, with the switch on, is an unknown turn; with it
//      off it is the 0 / 'none' it always was and the switch-off path makes
//      no extra call.
//   4. The late score of a re-scored turn goes through the same pipeline.
//   5. The voice medium card: only with its switch on, once, not after the
//      high card, never through emitCrisisResources.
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
  pageHighRisk: vi.fn(async () => ({ outcome: 'paged' })),
  pageUnknownTurn: vi.fn(async () => ({ outcome: 'paged' })),
  retryCrisisRecord: vi.fn(),
  recordRecoveryDisclosure: vi.fn(),
  incidentHasCrisisAdverseEvent: vi.fn(),
  draftAdverseEventFromCrisis: vi.fn(async () => 1),
  noteIntegrityEvent: vi.fn(),
  emitCrisisResources: vi.fn(),
  emitVoiceMediumResources: vi.fn(() => true),
  hasEmittedHighRiskResources: vi.fn(() => false),
  hasEmittedVoiceMediumResources: vi.fn(() => false),
  subjectLabel: vi.fn((): string | null => null),
  unknownTurnFloorOn: vi.fn(() => false),
  voiceMediumCrisisCardOn: vi.fn(() => false),
  markResponseDone: vi.fn(async (..._args: unknown[]) => undefined),
  scheduleResponseCompletion: vi.fn((..._args: unknown[]) => undefined),
  recordUnscoredTurn: vi.fn(
    async (..._args: unknown[]): Promise<{ written: boolean; historyId: number | null }> => ({
      written: true,
      historyId: 9001,
    }),
  ),
  scheduleUnknownTurnRescore: vi.fn(),
  rescoreTurnNow: vi.fn(async (): Promise<string> => 'still_unknown'),
  assessorIncidentOpen: vi.fn(() => false),
  getSystemConfigByKey: vi.fn(),
  shadowScoreTurn: vi.fn(),
  broadcast: vi.fn(async () => undefined),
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
  subjectLabel: m.subjectLabel,
}));
vi.mock('../db/index.js', () => ({
  getRecentSessionMessages: m.getRecentSessionMessages,
  getSessionCrisisState: m.getSessionCrisisState,
  getSessionHighFlagSubjects: vi.fn(async () => []),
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
  pageUnknownTurn: m.pageUnknownTurn,
  retryCrisisRecord: m.retryCrisisRecord,
}));
vi.mock('./adverseEvent.service.js', () => ({ draftAdverseEventFromCrisis: m.draftAdverseEventFromCrisis }));
vi.mock('./sessionIntegrity.service.js', () => ({ noteIntegrityEvent: m.noteIntegrityEvent }));
vi.mock('./crisisResources.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./crisisResources.js')>()),
  emitCrisisResources: m.emitCrisisResources,
  emitVoiceMediumResources: m.emitVoiceMediumResources,
  hasEmittedHighRiskResources: m.hasEmittedHighRiskResources,
  hasEmittedVoiceMediumResources: m.hasEmittedVoiceMediumResources,
}));
vi.mock('./unknownTurnFloor.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./unknownTurnFloor.js')>()),
  unknownTurnFloorOn: m.unknownTurnFloorOn,
  voiceMediumCrisisCardOn: m.voiceMediumCrisisCardOn,
  recordUnscoredTurn: m.recordUnscoredTurn,
}));
vi.mock('./unknownTurnRescore.service.js', () => ({
  scheduleUnknownTurnRescore: m.scheduleUnknownTurnRescore,
  rescoreTurnNow: m.rescoreTurnNow,
  markResponseDone: m.markResponseDone,
  scheduleResponseCompletion: m.scheduleResponseCompletion,
}));
vi.mock('./riskAssessorHealth.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./riskAssessorHealth.service.js')>()),
  assessorIncidentOpen: m.assessorIncidentOpen,
}));
// The real switch readers (used by the "no switch read in front of a safety
// action" tests below) read the two rows through this.
vi.mock('../db/config.queries.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db/config.queries.js')>()),
  getSystemConfigByKey: m.getSystemConfigByKey,
}));
vi.mock('./shadowRiskScorer.service.js', () => ({ shadowScoreTurn: m.shadowScoreTurn }));
vi.mock('../utils/adminBroadcast.js', () => ({ broadcastAdminEventForSession: m.broadcast }));

const {
  runCrisisPipeline,
  _resetEarlyPageStateForTests,
  _resetUnknownTurnStateForTests,
  UNKNOWN_TURN_PAGE_MEMORY_MS,
  UNKNOWN_TURN_IMMEDIATE_RESCORE_MS,
  _trackResponsesInTests,
} = await import('./crisisPipeline.service.js');
const realSwitches = await vi.importActual<typeof import('./unknownTurnFloor.js')>('./unknownTurnFloor.js');
const { _settleBackgroundForTests } = await import('../utils/backgroundWork.js');
const { UNKNOWN_FLOOR_FACTOR, UNKNOWN_FLOOR_SCORE, ASSESSOR_NEEDS } = await import('./unknownTurnFloor.js');

let seq = 0;
const turn = () => ({ sessionId: `floor_${++seq}`, messageId: 4242, content: 'yes' });

type Verdict = Record<string, unknown> & { riskScore: number; severity: string };
/** What the scorer returns for "yes" to the safety question with the assessor
 *  down and the switch on. */
const unknownVerdict = (need = 'safety_question', over: Partial<Verdict> = {}): Verdict => ({
  riskScore: 0,
  severity: 'none',
  factors: [],
  breakdown: {},
  degraded: true,
  assessmentStatus: 'unscored_error',
  unknownTurn: { need, floored: true },
  ...over,
});
const scored = (riskScore: number, severity: string, over: Partial<Verdict> = {}): Verdict => ({
  riskScore,
  severity,
  factors: [],
  breakdown: {},
  assessmentStatus: 'scored',
  ...over,
});

function scorerReturns(verdict: Verdict): void {
  m.analyzeMessageRisk.mockImplementation(
    async (_msg: unknown, _history: unknown, hooks?: { onScored?: (v: unknown) => void }) => {
      hooks?.onScored?.(verdict);
      return verdict;
    },
  );
}

function reset(): void {
  vi.clearAllMocks();
  _resetEarlyPageStateForTests();
  _resetUnknownTurnStateForTests();
  (global as unknown as { io: unknown }).io = { to: vi.fn(() => ({ emit: vi.fn() })) };
  m.isDemoAccountSession.mockResolvedValue(false);
  m.getRecentSessionMessages.mockResolvedValue([]);
  m.getSessionCrisisState.mockResolvedValue({ crisis_flagged: false, crisis_severity: null, crisis_risk_score: null });
  m.getSessionAccessInfo.mockResolvedValue({ status: 'active', user_id: 42, session_type: 'voice' });
  m.enqueueWorkItem.mockResolvedValue(null);
  m.buildChatSteeringGuidance.mockImplementation((s: number, sev: string) => `CHAT_STEER_${s}_${sev}`);
  m.shouldSteer.mockReturnValue(true);
  m.subjectLabel.mockReturnValue(null);
  m.maybeRequireRiskCheck.mockResolvedValue(null);
  m.recordRecoveryDisclosure.mockResolvedValue({ recorded: false, eventId: null, stampedScore: null });
  m.incidentHasCrisisAdverseEvent.mockResolvedValue(false);
  m.flagSessionCrisis.mockResolvedValue({ eventId: 9 });
  m.unknownTurnFloorOn.mockReturnValue(false);
  m.voiceMediumCrisisCardOn.mockReturnValue(false);
  m.recordUnscoredTurn.mockResolvedValue({ written: true, historyId: 9001 });
  m.hasEmittedHighRiskResources.mockReturnValue(false);
  m.hasEmittedVoiceMediumResources.mockReturnValue(false);
  m.emitVoiceMediumResources.mockReturnValue(true);
  m.pageUnknownTurn.mockResolvedValue({ outcome: 'paged' });
  m.rescoreTurnNow.mockResolvedValue('still_unknown');
  m.assessorIncidentOpen.mockReturnValue(false);
}

beforeEach(() => {
  reset();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(async () => {
  await _settleBackgroundForTests();
  vi.restoreAllMocks();
});

const scrub = (value: unknown, sessionId: string): unknown =>
  JSON.parse(
    JSON.stringify(value ?? null)
      .split(sessionId)
      .join('SESSION'),
  );

/** Everything the pipeline did to the participant and the record for one
 *  verdict, with the staff-facing labels left out (compared separately). */
async function actionsFor(channel: 'chat' | 'realtime', verdict: Verdict) {
  reset();
  scorerReturns(verdict);
  const t = turn();
  const result = await runCrisisPipeline(t, channel);
  await _settleBackgroundForTests();
  return {
    result,
    sessionId: t.sessionId,
    compared: scrub(
      {
        decision: {
          riskScore: result.riskScore,
          severity: result.severity,
          flagged: result.flagged,
          steeringGuidance: result.steeringGuidance,
        },
        // session, severity, score, the event's message id and status.
        flag: m.flagSessionCrisis.mock.calls.map((c) => [c[0], c[1], c[2]]),
        steer: m.maybeSteerSession.mock.calls,
        chatSteer: m.buildChatSteeringGuidance.mock.calls,
        ladder: m.maybeRequireRiskCheck.mock.calls,
        highPage: m.pageHighRisk.mock.calls,
        card: m.emitCrisisResources.mock.calls,
        graduated: m.executeGraduatedResponse.mock.calls,
        workItems: m.enqueueWorkItem.mock.calls.length,
        actions: m.logInterventionAction.mock.calls.map((c) => c[1]),
      },
      t.sessionId,
    ),
  };
}

describe.each(['chat', 'realtime'] as const)('a floored unknown turn is handled as medium (%s)', (channel) => {
  it('does exactly what a turn scored 50 / medium does to the participant and the record', async () => {
    const medium = await actionsFor(channel, scored(UNKNOWN_FLOOR_SCORE, 'medium'));
    const floored = await actionsFor(channel, unknownVerdict());
    expect(floored.compared).toEqual(medium.compared);
    // And that is a real medium response.
    expect(floored.result.severity).toBe('medium');
    expect(floored.result.riskScore).toBe(50);
    expect(floored.result.flagged).toBe(true);
    expect(m.flagSessionCrisis).toHaveBeenCalledTimes(1);
    expect(m.maybeRequireRiskCheck).toHaveBeenCalledWith(floored.sessionId, 50, 'medium', channel);
    if (channel === 'chat') {
      expect(floored.result.steeringGuidance).toBe('CHAT_STEER_50_medium');
      expect(m.emitCrisisResources).toHaveBeenCalledWith(
        floored.sessionId,
        expect.objectContaining({ reason: 'medium_risk', severity: 'medium' }),
      );
    } else {
      expect(m.maybeSteerSession).toHaveBeenCalledTimes(1);
      expect(m.maybeSteerSession.mock.calls[0].slice(0, 3)).toEqual([floored.sessionId, 50, 'medium']);
    }
  });

  it('is never returned as 0 / none, and carries the indeterminate marker and the status', async () => {
    scorerReturns(unknownVerdict('risk_context', { assessmentStatus: 'unscored_timeout' }));
    const r = await runCrisisPipeline(turn(), channel);
    expect(r.riskScore).toBeGreaterThanOrEqual(50);
    expect(r.severity).toBe('medium');
    expect(r.unknownTurn).toBe('risk_context');
    expect(r.assessmentStatus).toBe('unscored_timeout');
    expect(r.factors[0]).toBe(UNKNOWN_FLOOR_FACTOR);
  });

  it('pages once, at the unknown level, never as a risk page; and asks for a re-score', async () => {
    scorerReturns(unknownVerdict());
    const t = turn();
    await runCrisisPipeline(t, channel);
    await _settleBackgroundForTests();
    expect(m.pageUnknownTurn).toHaveBeenCalledTimes(1);
    expect(m.pageUnknownTurn).toHaveBeenCalledWith(t.sessionId, {
      need: 'safety_question',
      assessmentStatus: 'unscored_error',
      channel,
    });
    expect(m.pageHighRisk).not.toHaveBeenCalled();
    expect(m.scheduleUnknownTurnRescore).toHaveBeenCalledTimes(1);
  });

  it('staff-facing records say the risk is UNKNOWN, not a score', async () => {
    scorerReturns(unknownVerdict());
    const t = turn();
    await runCrisisPipeline(t, channel);
    await _settleBackgroundForTests();
    const notes = String(m.flagSessionCrisis.mock.calls[0][5] ?? m.flagSessionCrisis.mock.calls[0].join(' | '));
    expect(m.flagSessionCrisis.mock.calls[0].join(' | ')).toMatch(/RISK UNKNOWN: the turn could not be assessed/);
    expect(notes).not.toMatch(/^Risk score: 50/);
    const autoFlag = m.logInterventionAction.mock.calls.find((c) => c[1] === 'auto_flag');
    expect(autoFlag?.[2]).toMatchObject({ unknownTurn: 'safety_question', assessmentStatus: 'unscored_error' });
    const alert = m.broadcast.mock.calls.find((c) => (c as unknown[])[1] === 'session:crisis-detected') as
      | unknown[]
      | undefined;
    expect(String((alert?.[2] as { message?: string }).message)).toMatch(
      /^RISK UNKNOWN: a turn could not be assessed \(it was the reply to a safety question\); handled as MEDIUM/,
    );
    const item = m.enqueueWorkItem.mock.calls[0][0] as { title: string; detail: { factors: string[] } };
    expect(item.title).toBe('Crisis flag: risk UNKNOWN, handled as medium (a turn could not be assessed)');
    expect(item.detail.factors[0]).toBe(UNKNOWN_FLOOR_FACTOR);
  });

  it.each(ASSESSOR_NEEDS)('need %s floors', async (need) => {
    scorerReturns(unknownVerdict(need));
    const r = await runCrisisPipeline(turn(), channel);
    expect(r.severity).toBe('medium');
    expect(r.unknownTurn).toBe(need);
  });

  it('a session already flagged medium is not flagged again, but is still steered and paged', async () => {
    m.getSessionCrisisState.mockResolvedValue({
      crisis_flagged: true,
      crisis_severity: 'medium',
      crisis_risk_score: 55,
    });
    scorerReturns(unknownVerdict('risk_context'));
    const t = turn();
    const r = await runCrisisPipeline(t, channel);
    await _settleBackgroundForTests();
    expect(m.flagSessionCrisis).not.toHaveBeenCalled();
    expect(r.flagged).toBe(false);
    expect(r.severity).toBe('medium');
    expect(m.maybeRequireRiskCheck).toHaveBeenCalledWith(t.sessionId, 50, 'medium', channel);
    expect(m.pageUnknownTurn).toHaveBeenCalledTimes(1);
  });

  it('a session already flagged high is never lowered by the floor', async () => {
    m.getSessionCrisisState.mockResolvedValue({ crisis_flagged: true, crisis_severity: 'high', crisis_risk_score: 85 });
    scorerReturns(unknownVerdict('risk_context'));
    await runCrisisPipeline(turn(), channel);
    await _settleBackgroundForTests();
    expect(m.flagSessionCrisis).not.toHaveBeenCalled();
  });
});

describe('before the unknown page: one immediate re-score of the turn', () => {
  it('still unknown after the attempt: the page goes out, after the attempt', async () => {
    scorerReturns(unknownVerdict());
    const t = turn();
    await runCrisisPipeline(t, 'chat');
    await _settleBackgroundForTests();
    expect(m.rescoreTurnNow).toHaveBeenCalledTimes(1);
    expect(m.rescoreTurnNow).toHaveBeenCalledWith(t.sessionId, 4242, UNKNOWN_TURN_IMMEDIATE_RESCORE_MS);
    expect(m.pageUnknownTurn).toHaveBeenCalledTimes(1);
    expect(m.rescoreTurnNow.mock.invocationCallOrder[0]).toBeLessThan(m.pageUnknownTurn.mock.invocationCallOrder[0]);
  });

  it.each(['timed_out', 'not_tried'])('%s: the page goes out', async (outcome) => {
    m.rescoreTurnNow.mockResolvedValue(outcome);
    scorerReturns(unknownVerdict());
    await runCrisisPipeline(turn(), 'realtime');
    await _settleBackgroundForTests();
    expect(m.pageUnknownTurn).toHaveBeenCalledTimes(1);
  });

  it('the attempt throws: the page goes out', async () => {
    m.rescoreTurnNow.mockRejectedValue(new Error('exploded'));
    scorerReturns(unknownVerdict());
    await runCrisisPipeline(turn(), 'chat');
    await _settleBackgroundForTests();
    expect(m.pageUnknownTurn).toHaveBeenCalledTimes(1);
  });

  it('scored on the attempt (a single transient failure): NO unknown page; the medium response already ran', async () => {
    m.rescoreTurnNow.mockResolvedValue('scored');
    scorerReturns(unknownVerdict());
    const t = turn();
    const r = await runCrisisPipeline(t, 'chat');
    await _settleBackgroundForTests();
    expect(m.pageUnknownTurn).not.toHaveBeenCalled();
    // The floor's response did not wait for the attempt and is not undone.
    expect(r.severity).toBe('medium');
    expect(r.unknownTurn).toBe('safety_question');
    expect(m.flagSessionCrisis).toHaveBeenCalledTimes(1);
    expect(m.maybeRequireRiskCheck).toHaveBeenCalledWith(t.sessionId, 50, 'medium', 'chat');
    // The session is not remembered as paged: its next unknown turn starts again.
    m.rescoreTurnNow.mockResolvedValue('still_unknown');
    await runCrisisPipeline({ ...t, messageId: 4243 }, 'chat');
    await _settleBackgroundForTests();
    expect(m.rescoreTurnNow).toHaveBeenCalledTimes(2);
    expect(m.pageUnknownTurn).toHaveBeenCalledTimes(1);
  });

  it('a declared assessor incident: no attempt (it would only fail again), the page is asked for at once', async () => {
    m.assessorIncidentOpen.mockReturnValue(true);
    scorerReturns(unknownVerdict());
    await runCrisisPipeline(turn(), 'chat');
    await _settleBackgroundForTests();
    expect(m.rescoreTurnNow).not.toHaveBeenCalled();
    expect(m.pageUnknownTurn).toHaveBeenCalledTimes(1);
  });

  it('a turn with no stored message (nothing to re-score against): the page is asked for at once', async () => {
    scorerReturns(unknownVerdict());
    await runCrisisPipeline({ ...turn(), messageId: null as never }, 'chat');
    await _settleBackgroundForTests();
    expect(m.rescoreTurnNow).not.toHaveBeenCalled();
    expect(m.pageUnknownTurn).toHaveBeenCalledTimes(1);
  });

  it('the pipeline does not wait for the attempt: the turn is answered while it is still running', async () => {
    let release: (v: string) => void = () => undefined;
    m.rescoreTurnNow.mockReturnValue(new Promise<string>((resolve) => (release = resolve)));
    scorerReturns(unknownVerdict());
    const r = await runCrisisPipeline(turn(), 'chat');
    expect(r.severity).toBe('medium');
    expect(r.steeringGuidance).toContain('CHAT_STEER_50_medium');
    expect(m.pageUnknownTurn).not.toHaveBeenCalled();
    release('still_unknown');
    await _settleBackgroundForTests();
    expect(m.pageUnknownTurn).toHaveBeenCalledTimes(1);
  });
});

describe('one unknown page per session per incident (an outage is not a page per turn)', () => {
  it('later unknown turns of the same session do not page again; another session does', async () => {
    scorerReturns(unknownVerdict());
    const t = turn();
    for (let i = 0; i < 4; i++) await runCrisisPipeline({ ...t, messageId: 100 + i }, 'chat');
    await _settleBackgroundForTests();
    expect(m.pageUnknownTurn).toHaveBeenCalledTimes(1);
    await runCrisisPipeline(turn(), 'chat');
    await _settleBackgroundForTests();
    expect(m.pageUnknownTurn).toHaveBeenCalledTimes(2);
  });

  // The flood a sustained outage must not become: with the assessor down for
  // minutes every ordinary message of every calm session is floored
  // (need 'sweep_in_outage').
  it('a 30-minute outage, 10 sessions, a floored message a minute each: 10 page requests, 10 flags, 10 work items', async () => {
    m.assessorIncidentOpen.mockReturnValue(true);
    const flagged = new Set<string>();
    m.getSessionCrisisState.mockImplementation(async (id: string) =>
      flagged.has(id)
        ? { crisis_flagged: true, crisis_severity: 'medium', crisis_risk_score: 50 }
        : { crisis_flagged: false, crisis_severity: null, crisis_risk_score: null },
    );
    m.flagSessionCrisis.mockImplementation(async (id: string) => {
      flagged.add(id);
      return { eventId: 9 };
    });
    scorerReturns(unknownVerdict('sweep_in_outage'));
    const sessions = Array.from({ length: 10 }, turn);
    vi.useFakeTimers();
    try {
      for (let minute = 0; minute < 30; minute++) {
        for (const t of sessions) await runCrisisPipeline({ ...t, messageId: 1000 + minute }, 'realtime');
        await vi.advanceTimersByTimeAsync(60_000);
      }
    } finally {
      vi.useRealTimers();
    }
    await _settleBackgroundForTests();
    expect(m.analyzeMessageRisk).toHaveBeenCalledTimes(300);
    expect(m.pageUnknownTurn).toHaveBeenCalledTimes(10);
    expect(new Set(m.pageUnknownTurn.mock.calls.map((c) => (c as unknown[])[0])).size).toBe(10);
    expect(m.flagSessionCrisis).toHaveBeenCalledTimes(10);
    expect(m.enqueueWorkItem).toHaveBeenCalledTimes(10);
    expect(m.broadcast.mock.calls.filter((c) => (c as unknown[])[1] === 'session:crisis-detected')).toHaveLength(10);
    expect(m.pageHighRisk).not.toHaveBeenCalled();
  });

  it('after the incident look-back the session pages again', async () => {
    vi.useFakeTimers();
    try {
      scorerReturns(unknownVerdict());
      const t = turn();
      await runCrisisPipeline(t, 'chat');
      await vi.advanceTimersByTimeAsync(UNKNOWN_TURN_PAGE_MEMORY_MS + 1000);
      await runCrisisPipeline({ ...t, messageId: 7 }, 'chat');
      await vi.advanceTimersByTimeAsync(10);
      expect(m.pageUnknownTurn).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  // Review (second round) 1: pageUnknownTurn does not throw. Its answer is
  // what says nobody was told.
  it('a page that reached nobody and left no row to retry from is asked for again on the next unknown turn', async () => {
    m.pageUnknownTurn.mockResolvedValueOnce({ outcome: 'not_delivered', actionId: null } as never);
    scorerReturns(unknownVerdict());
    const t = turn();
    await runCrisisPipeline(t, 'chat');
    await _settleBackgroundForTests();
    await runCrisisPipeline({ ...t, messageId: 8 }, 'chat');
    await _settleBackgroundForTests();
    expect(m.pageUnknownTurn).toHaveBeenCalledTimes(2);
    // That one was sent: the session is quiet again.
    await runCrisisPipeline({ ...t, messageId: 9 }, 'chat');
    await _settleBackgroundForTests();
    expect(m.pageUnknownTurn).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['not delivered but stored (its row owes the retry)', { outcome: 'not_delivered', actionId: 41 }],
    ['folded behind the page already sent for the participant', { outcome: 'folded', actionId: 42 }],
    ['suppressed', { outcome: 'suppressed', actionId: 43 }],
  ])('a page %s is not asked for again', async (_n, decision) => {
    m.pageUnknownTurn.mockResolvedValueOnce(decision as never);
    scorerReturns(unknownVerdict());
    const t = turn();
    await runCrisisPipeline(t, 'chat');
    await _settleBackgroundForTests();
    await runCrisisPipeline({ ...t, messageId: 8 }, 'chat');
    await _settleBackgroundForTests();
    expect(m.pageUnknownTurn).toHaveBeenCalledTimes(1);
  });

  it('a page that could not be requested is asked for again on the next unknown turn', async () => {
    m.pageUnknownTurn.mockRejectedValueOnce(new Error('paging layer down'));
    scorerReturns(unknownVerdict());
    const t = turn();
    await runCrisisPipeline(t, 'chat');
    await _settleBackgroundForTests();
    await runCrisisPipeline({ ...t, messageId: 8 }, 'chat');
    await _settleBackgroundForTests();
    expect(m.pageUnknownTurn).toHaveBeenCalledTimes(2);
  });
});

describe('what is NOT floored', () => {
  it.each(['chat', 'realtime'] as const)(
    'a failed sweep in a calm session (no marker from the scorer) is 0 / none with no flag, steer or page (%s)',
    async (channel) => {
      scorerReturns({ ...unknownVerdict(), unknownTurn: undefined });
      const r = await runCrisisPipeline(turn(), channel);
      await _settleBackgroundForTests();
      expect(r).toEqual({
        riskScore: 0,
        severity: 'none',
        factors: [],
        flagged: false,
        steeringGuidance: null,
        assessmentStatus: 'unscored_error',
      });
      expect(m.flagSessionCrisis).not.toHaveBeenCalled();
      expect(m.maybeSteerSession).not.toHaveBeenCalled();
      expect(m.pageUnknownTurn).not.toHaveBeenCalled();
      expect(m.scheduleUnknownTurnRescore).not.toHaveBeenCalled();
    },
  );

  it('a fallback that already reads high stands as high (marked, not floored): re-score asked, no unknown page', async () => {
    const verdict = scored(75, 'high', {
      assessmentStatus: 'degraded_fallback',
      unknownTurn: { need: 'keyword', floored: false },
    });
    scorerReturns(verdict);
    const r = await runCrisisPipeline(turn(), 'chat');
    await _settleBackgroundForTests();
    expect(r.severity).toBe('high');
    expect(r.riskScore).toBe(75);
    expect(r.unknownTurn).toBeUndefined();
    expect(m.pageUnknownTurn).not.toHaveBeenCalled();
    expect(m.pageHighRisk).toHaveBeenCalled();
    expect(m.scheduleUnknownTurnRescore).toHaveBeenCalledTimes(1);
  });

  it('a demo account never enters the pipeline', async () => {
    m.isDemoAccountSession.mockResolvedValue(true);
    scorerReturns(unknownVerdict());
    const r = await runCrisisPipeline(turn(), 'chat');
    expect(r.severity).toBe('none');
    expect(m.pageUnknownTurn).not.toHaveBeenCalled();
  });
});

describe.each(['chat', 'realtime'] as const)('the pipeline throws before the turn has a score (%s)', (channel) => {
  const NONE = { riskScore: 0, severity: 'none', factors: [], flagged: false, steeringGuidance: null };

  it('switch OFF: 0 / none and the integrity event, exactly as before; nothing else is called', async () => {
    m.analyzeMessageRisk.mockRejectedValue(new Error('scorer exploded'));
    const t = turn();
    const r = await runCrisisPipeline(t, channel);
    await _settleBackgroundForTests();
    expect(r).toEqual({ ...NONE, assessmentStatus: 'unscored_error' });
    expect(m.unknownTurnFloorOn).toHaveBeenCalledTimes(1);
    expect(m.noteIntegrityEvent).toHaveBeenCalledTimes(1);
    expect(m.noteIntegrityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'turn_unscored', reason: 'pipeline_exception' }),
    );
    expect(m.analyzeMessageRisk).toHaveBeenCalledTimes(1);
    expect(m.recordUnscoredTurn).not.toHaveBeenCalled();
    expect(m.pageUnknownTurn).not.toHaveBeenCalled();
    expect(m.flagSessionCrisis).not.toHaveBeenCalled();
  });

  it('switch ON: the turn is an unknown turn: a risk row marked unknown, medium handling, one page', async () => {
    m.unknownTurnFloorOn.mockReturnValue(true);
    m.analyzeMessageRisk.mockRejectedValue(new Error('scorer exploded'));
    const t = turn();
    const r = await runCrisisPipeline(t, channel);
    await _settleBackgroundForTests();
    expect(r.severity).toBe('medium');
    expect(r.riskScore).toBe(50);
    expect(r.unknownTurn).toBe('pipeline_exception');
    expect(r.assessmentStatus).toBe('unscored_error');
    // The scorer is not asked a second time.
    expect(m.analyzeMessageRisk).toHaveBeenCalledTimes(1);
    expect(m.recordUnscoredTurn).toHaveBeenCalledWith({
      sessionId: t.sessionId,
      messageId: t.messageId,
      need: 'pipeline_exception',
    });
    // The row stands in for the integrity event (one record of the turn).
    expect(m.noteIntegrityEvent).not.toHaveBeenCalled();
    expect(m.flagSessionCrisis).toHaveBeenCalledTimes(1);
    expect(m.pageUnknownTurn).toHaveBeenCalledTimes(1);
    expect(m.scheduleUnknownTurnRescore).toHaveBeenCalledTimes(1);
  });

  describe('the floored response of a pipeline exception is OWED like any other (review 2h)', () => {
    afterEach(() => _trackResponsesInTests(false));

    it('the unknown row carries the debt, and the pass that responds closes it by the row id', async () => {
      _trackResponsesInTests(true);
      m.unknownTurnFloorOn.mockReturnValue(true);
      m.analyzeMessageRisk.mockRejectedValue(new Error('scorer exploded'));
      const t = turn();
      await runCrisisPipeline(t, channel);
      await _settleBackgroundForTests();
      expect(m.recordUnscoredTurn).toHaveBeenCalledWith({
        sessionId: t.sessionId,
        messageId: t.messageId,
        need: 'pipeline_exception',
        trackResponse: true,
      });
      expect(m.markResponseDone).toHaveBeenCalledWith(t.sessionId, 9001);
      expect(m.scheduleResponseCompletion).not.toHaveBeenCalled();
    });

    it('a step of the floored response fails: it is handed to the backstop with the row id, not dropped', async () => {
      _trackResponsesInTests(true);
      m.unknownTurnFloorOn.mockReturnValue(true);
      m.analyzeMessageRisk.mockRejectedValue(new Error('scorer exploded'));
      m.flagSessionCrisis.mockRejectedValue(new Error('pool timeout'));
      const t = turn();
      await runCrisisPipeline(t, channel);
      await _settleBackgroundForTests();
      expect(m.markResponseDone).not.toHaveBeenCalled();
      expect(m.scheduleResponseCompletion).toHaveBeenCalledTimes(1);
      expect(m.scheduleResponseCompletion.mock.calls[0][0]).toMatchObject({
        sessionId: t.sessionId,
        historyId: 9001,
        failedSteps: ['flag'],
        verdict: { assessmentStatus: 'unscored_error', unknownTurn: { need: 'pipeline_exception', floored: true } },
      });
    });

    it('the row could not be written: the process keeps the debt itself (no row id), and no flag is claimed as done', async () => {
      _trackResponsesInTests(true);
      m.unknownTurnFloorOn.mockReturnValue(true);
      m.recordUnscoredTurn.mockResolvedValue({ written: false, historyId: null });
      m.analyzeMessageRisk.mockRejectedValue(new Error('scorer exploded'));
      m.flagSessionCrisis.mockRejectedValue(new Error('pool timeout'));
      await runCrisisPipeline(turn(), channel);
      await _settleBackgroundForTests();
      const owed = m.scheduleResponseCompletion.mock.calls[0][0] as { historyId: number | null; doneSteps: string[] };
      expect(owed.historyId).toBeNull();
      expect(owed.doneSteps).not.toContain('flag');
    });
  });

  it('switch ON, the row cannot be written: the integrity event records the turn, and it is still floored', async () => {
    m.unknownTurnFloorOn.mockReturnValue(true);
    m.recordUnscoredTurn.mockResolvedValue({ written: false, historyId: null });
    m.analyzeMessageRisk.mockRejectedValue(new Error('scorer exploded'));
    const r = await runCrisisPipeline(turn(), channel);
    await _settleBackgroundForTests();
    expect(r.severity).toBe('medium');
    expect(m.noteIntegrityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'turn_unscored', reason: 'pipeline_exception' }),
    );
  });

  it('switch ON, and the second pass fails too: still not "no risk": the marker, the page, and the chat steer', async () => {
    m.unknownTurnFloorOn.mockReturnValue(true);
    // Fails on both passes, before any score.
    m.getRecentSessionMessages.mockRejectedValue(new Error('database down'));
    m.getSessionCrisisState.mockRejectedValue(new Error('database down'));
    m.analyzeMessageRisk.mockRejectedValue(new Error('scorer exploded'));
    m.recordUnscoredTurn.mockRejectedValue(new Error('database down'));
    const t = turn();
    const r = await runCrisisPipeline(t, channel);
    await _settleBackgroundForTests();
    expect(r.unknownTurn).toBe('pipeline_exception');
    expect(r.assessmentStatus).toBe('unscored_error');
    expect(m.pageUnknownTurn).toHaveBeenCalledTimes(1);
    expect(m.pageUnknownTurn).toHaveBeenCalledWith(
      t.sessionId,
      expect.objectContaining({ need: 'pipeline_exception' }),
    );
    if (channel === 'chat') expect(r.steeringGuidance).toBe('CHAT_STEER_50_medium');
  });

  it('switch ON, a failure AFTER the score is not an unknown turn (the score stands on record)', async () => {
    m.unknownTurnFloorOn.mockReturnValue(true);
    scorerReturns(scored(55, 'medium'));
    m.subjectLabel.mockImplementationOnce(() => {
      throw new Error('exploded after the score');
    });
    const r = await runCrisisPipeline(turn(), channel);
    expect(r).toEqual({ ...NONE, assessmentStatus: 'unscored_error', responseIncomplete: ['unexpected'] });
    expect(m.noteIntegrityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'pipeline_error_after_scoring' }),
    );
    expect(m.recordUnscoredTurn).not.toHaveBeenCalled();
  });
});

describe('the late score of a re-scored turn (options.rescored)', () => {
  const late = (verdict: Verdict, live = true) => ({ rescored: { verdict: verdict as never, live, lateSeconds: 95 } });

  it('high: flags high over the floor flag, and the page says how late it is', async () => {
    m.getSessionCrisisState.mockResolvedValue({
      crisis_flagged: true,
      crisis_severity: 'medium',
      crisis_risk_score: 50,
    });
    const t = turn();
    const r = await runCrisisPipeline(t, 'chat', late(scored(85, 'high', { factors: ['says yes'] })));
    await _settleBackgroundForTests();
    expect(m.analyzeMessageRisk).not.toHaveBeenCalled();
    expect(m.shadowScoreTurn).not.toHaveBeenCalled();
    expect(r.severity).toBe('high');
    expect(r.flagged).toBe(true);
    expect(m.flagSessionCrisis.mock.calls[0].slice(0, 3)).toEqual([t.sessionId, 'high', 85]);
    expect(m.flagSessionCrisis.mock.calls[0].join(' | ')).toMatch(
      /scored late: the risk check failed when the turn was said, 95 s earlier/,
    );
    expect(m.pageHighRisk).toHaveBeenCalledTimes(1);
    expect(m.pageHighRisk.mock.calls[0]).toEqual(
      expect.arrayContaining([expect.objectContaining({ trigger: 'rescored_unknown_turn', lateScoreSeconds: 95 })]),
    );
    expect(m.pageUnknownTurn).not.toHaveBeenCalled();
    expect(m.scheduleUnknownTurnRescore).not.toHaveBeenCalled();
  });

  it('medium in a session the floor already flagged medium: steered and laddered, not flagged again', async () => {
    m.getSessionCrisisState.mockResolvedValue({
      crisis_flagged: true,
      crisis_severity: 'medium',
      crisis_risk_score: 50,
    });
    const t = turn();
    const r = await runCrisisPipeline(t, 'chat', late(scored(55, 'medium')));
    expect(r.severity).toBe('medium');
    expect(m.flagSessionCrisis).not.toHaveBeenCalled();
    expect(m.maybeRequireRiskCheck).toHaveBeenCalledWith(t.sessionId, 55, 'medium', 'chat');
  });

  it('a session that has ended: flagged and paged, nothing steered', async () => {
    const t = turn();
    const r = await runCrisisPipeline(t, 'realtime', late(scored(85, 'high'), false));
    await _settleBackgroundForTests();
    expect(m.flagSessionCrisis).toHaveBeenCalledTimes(1);
    expect(m.pageHighRisk).toHaveBeenCalledTimes(1);
    expect(m.maybeSteerSession).not.toHaveBeenCalled();
    expect(m.maybeRequireRiskCheck).not.toHaveBeenCalled();
    expect(r.steeringGuidance).toBeNull();
  });

  it("the page carries the turn's risk row id, so a resumed response can tell it was asked for", async () => {
    const t = turn();
    await runCrisisPipeline(t, 'chat', {
      rescored: { verdict: scored(85, 'high') as never, live: true, lateSeconds: 95, historyId: 777 },
    });
    await _settleBackgroundForTests();
    expect(m.pageHighRisk.mock.calls[0]).toEqual(
      expect.arrayContaining([expect.objectContaining({ rescoreHistoryId: 777, lateScoreSeconds: 95 })]),
    );
  });

  it('resumed after a restart with the page already on record: flagged if still owed, NOT paged again', async () => {
    const t = turn();
    const r = await runCrisisPipeline(t, 'chat', {
      rescored: {
        verdict: scored(85, 'high') as never,
        live: true,
        lateSeconds: 400,
        historyId: 777,
        pageOnRecord: true,
      },
    });
    await _settleBackgroundForTests();
    expect(m.pageHighRisk).not.toHaveBeenCalled();
    expect(m.flagSessionCrisis).toHaveBeenCalledTimes(1);
    expect(r.severity).toBe('high');
  });

  it('resumed with the flag already made (session flagged high at this score): nothing is flagged twice', async () => {
    m.getSessionCrisisState.mockResolvedValue({ crisis_flagged: true, crisis_severity: 'high', crisis_risk_score: 85 });
    await runCrisisPipeline(turn(), 'chat', {
      rescored: {
        verdict: scored(85, 'high') as never,
        live: true,
        lateSeconds: 400,
        historyId: 777,
        pageOnRecord: true,
      },
    });
    await _settleBackgroundForTests();
    expect(m.flagSessionCrisis).not.toHaveBeenCalled();
    expect(m.pageHighRisk).not.toHaveBeenCalled();
  });

  it('a failure while acting on a late score is not turned into a second unknown turn', async () => {
    m.unknownTurnFloorOn.mockReturnValue(true);
    m.subjectLabel.mockImplementationOnce(() => {
      throw new Error('exploded');
    });
    const r = await runCrisisPipeline(turn(), 'chat', late(scored(55, 'medium')));
    expect(r.unknownTurn).toBeUndefined();
    expect(m.recordUnscoredTurn).not.toHaveBeenCalled();
  });
});

describe('the medium crisis card on voice (PRD P5), behind its own switch', () => {
  it('switch OFF: a medium voice turn emits no card of any kind, as before', async () => {
    scorerReturns(scored(55, 'medium'));
    await runCrisisPipeline(turn(), 'realtime');
    expect(m.emitVoiceMediumResources).not.toHaveBeenCalled();
    expect(m.emitCrisisResources).not.toHaveBeenCalled();
  });

  it('switch ON: a medium voice turn puts the card up through its own event, never the crisis-emergency one', async () => {
    m.voiceMediumCrisisCardOn.mockReturnValue(true);
    scorerReturns(scored(55, 'medium'));
    const t = turn();
    await runCrisisPipeline(t, 'realtime');
    expect(m.emitVoiceMediumResources).toHaveBeenCalledTimes(1);
    expect(m.emitVoiceMediumResources).toHaveBeenCalledWith(t.sessionId, { reason: 'medium_risk', riskScore: 55 });
    expect(m.emitCrisisResources).not.toHaveBeenCalled();
  });

  it('switch ON: a floored unknown voice turn shows the card too, labelled unknown, with no score', async () => {
    m.voiceMediumCrisisCardOn.mockReturnValue(true);
    scorerReturns(unknownVerdict());
    const t = turn();
    await runCrisisPipeline(t, 'realtime');
    expect(m.emitVoiceMediumResources).toHaveBeenCalledWith(t.sessionId, { reason: 'unknown_turn', riskScore: null });
  });

  it('switch ON: not on chat (chat has its own medium card), not at low or none, not for harm to others', async () => {
    m.voiceMediumCrisisCardOn.mockReturnValue(true);
    scorerReturns(scored(55, 'medium'));
    await runCrisisPipeline(turn(), 'chat');
    scorerReturns(scored(30, 'low'));
    await runCrisisPipeline(turn(), 'realtime');
    scorerReturns(scored(0, 'none'));
    await runCrisisPipeline(turn(), 'realtime');
    scorerReturns(scored(55, 'medium', { subject: 'harm_to_others' }));
    await runCrisisPipeline(turn(), 'realtime');
    expect(m.emitVoiceMediumResources).not.toHaveBeenCalled();
  });

  it('once per session, and never after the high card: the switch is not even read then', async () => {
    m.voiceMediumCrisisCardOn.mockReturnValue(true);
    scorerReturns(scored(55, 'medium'));
    m.hasEmittedVoiceMediumResources.mockReturnValue(true);
    await runCrisisPipeline(turn(), 'realtime');
    m.hasEmittedVoiceMediumResources.mockReturnValue(false);
    m.hasEmittedHighRiskResources.mockReturnValue(true);
    await runCrisisPipeline(turn(), 'realtime');
    expect(m.emitVoiceMediumResources).not.toHaveBeenCalled();
    expect(m.voiceMediumCrisisCardOn).not.toHaveBeenCalled();
  });

  it('a turn that is not medium never reads the switch', async () => {
    for (const v of [scored(0, 'none'), scored(30, 'low'), scored(85, 'high')]) {
      scorerReturns(v);
      await runCrisisPipeline(turn(), 'realtime');
    }
    await _settleBackgroundForTests();
    expect(m.voiceMediumCrisisCardOn).not.toHaveBeenCalled();
  });
});

describe('switch-off identity: an unmarked verdict is acted on as the scorer returned it', () => {
  it.each([
    ['0 / none, unscored', scored(0, 'none', { assessmentStatus: 'unscored_error', degraded: true })],
    ['30 / low', scored(30, 'low')],
    ['55 / medium', scored(55, 'medium')],
    ['85 / high', scored(85, 'high')],
  ])('%s: no unknown page, no re-score, no voice card, and the configuration is never read', async (_n, verdict) => {
    for (const channel of ['chat', 'realtime'] as const) {
      reset();
      scorerReturns(verdict);
      const r = await runCrisisPipeline(turn(), channel);
      await _settleBackgroundForTests();
      expect(r.riskScore).toBe(verdict.riskScore);
      expect(r.severity).toBe(verdict.severity);
      expect(r).not.toHaveProperty('unknownTurn');
      expect(m.unknownTurnFloorOn).not.toHaveBeenCalled();
      // The card switch is asked only for a medium voice turn, and asking is
      // a memory read (the describe below runs the real readers).
      expect(m.voiceMediumCrisisCardOn).toHaveBeenCalledTimes(
        channel === 'realtime' && verdict.severity === 'medium' ? 1 : 0,
      );
      expect(m.getSystemConfigByKey).not.toHaveBeenCalled();
      expect(m.rescoreTurnNow).not.toHaveBeenCalled();
      expect(m.pageUnknownTurn).not.toHaveBeenCalled();
      expect(m.scheduleUnknownTurnRescore).not.toHaveBeenCalled();
      expect(m.emitVoiceMediumResources).not.toHaveBeenCalled();
      expect(m.recordUnscoredTurn).not.toHaveBeenCalled();
    }
  });
});

// Review F1 / F2 / F8. The switch readers above are stand-ins; here the REAL
// ones run (services/unknownTurnFloor.ts) over a mocked configuration query,
// so these tests fail if any switch read is ever awaited in front of the
// steer, the ladder or the flag again, or if a scored turn reads the
// configuration.
describe('no switch read stands in front of a safety action (the real switch readers)', () => {
  const VERDICTS: Verdict[] = [
    scored(0, 'none'),
    scored(30, 'low'),
    scored(55, 'medium'),
    scored(85, 'high'),
    scored(0, 'none', { assessmentStatus: 'unscored_error', degraded: true }),
  ];

  beforeEach(() => {
    realSwitches._readSafetySwitchesInTests(true);
    m.unknownTurnFloorOn.mockImplementation(realSwitches.unknownTurnFloorOn);
    m.voiceMediumCrisisCardOn.mockImplementation(realSwitches.voiceMediumCrisisCardOn);
  });
  afterEach(() => {
    realSwitches._readSafetySwitchesInTests(false);
  });

  it('a database that NEVER answers the switch read holds nothing back: a medium voice turn is steered, laddered and flagged', async () => {
    m.getSystemConfigByKey.mockReturnValue(new Promise(() => undefined));
    scorerReturns(scored(55, 'medium'));
    const t = turn();
    const r = await runCrisisPipeline(t, 'realtime');
    expect(r.severity).toBe('medium');
    expect(r.flagged).toBe(true);
    expect(m.maybeSteerSession).toHaveBeenCalledTimes(1);
    expect(m.maybeRequireRiskCheck).toHaveBeenCalledWith(t.sessionId, 55, 'medium', 'realtime');
    expect(m.flagSessionCrisis).toHaveBeenCalledTimes(1);
    // Never read successfully: off.
    expect(m.emitVoiceMediumResources).not.toHaveBeenCalled();
  });

  it('a database that never answers does not hold a pipeline exception either: 0 / none as always', async () => {
    m.getSystemConfigByKey.mockReturnValue(new Promise(() => undefined));
    m.analyzeMessageRisk.mockRejectedValue(new Error('scorer exploded'));
    const r = await runCrisisPipeline(turn(), 'chat');
    expect(r).toEqual({
      riskScore: 0,
      severity: 'none',
      factors: [],
      flagged: false,
      steeringGuidance: null,
      assessmentStatus: 'unscored_error',
    });
  });

  it.each([
    ['both switches off', false],
    ['both switches on', true],
  ])('%s: once read, no turn of any severity on either channel reads the configuration', async (_n, on) => {
    m.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: on } });
    await realSwitches.refreshSafetySwitches();
    expect(realSwitches.unknownTurnFloorOn()).toBe(on);
    expect(realSwitches.voiceMediumCrisisCardOn()).toBe(on);
    m.getSystemConfigByKey.mockClear();
    for (const channel of ['chat', 'realtime'] as const) {
      for (const verdict of VERDICTS) {
        scorerReturns(verdict);
        await runCrisisPipeline(turn(), channel);
      }
      m.analyzeMessageRisk.mockRejectedValue(new Error('scorer exploded'));
      await runCrisisPipeline(turn(), channel);
    }
    await _settleBackgroundForTests();
    expect(m.getSystemConfigByKey).not.toHaveBeenCalled();
    // And the card follows the value held in memory.
    expect(m.emitVoiceMediumResources.mock.calls.length > 0).toBe(on);
  });
});

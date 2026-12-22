// Unknown is not safe (harness PRD S2, audit row 16), at the pipeline:
//   1. a pipeline that throws records the turn as NOT scored (before the
//      score) or as a scored turn whose response may be incomplete (after it),
//      on both channels, and returns exactly what it always returned;
//   2. the assessment status is carried on the result and changes NOTHING the
//      pipeline does: for the same score and severity, the flag, the steer,
//      the page and the returned decision are identical whatever the status.
// Every collaborator is mocked (the harness of crisisPipeline.service.test.ts).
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
  retryCrisisRecord: vi.fn(),
  recordRecoveryDisclosure: vi.fn(),
  incidentHasCrisisAdverseEvent: vi.fn(),
  draftAdverseEventFromCrisis: vi.fn(async () => 1),
  noteIntegrityEvent: vi.fn(),
  emitCrisisResources: vi.fn(),
  subjectLabel: vi.fn((): string | null => null),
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
  retryCrisisRecord: m.retryCrisisRecord,
}));
vi.mock('./adverseEvent.service.js', () => ({ draftAdverseEventFromCrisis: m.draftAdverseEventFromCrisis }));
vi.mock('./sessionIntegrity.service.js', () => ({ noteIntegrityEvent: m.noteIntegrityEvent }));
vi.mock('./crisisResources.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./crisisResources.js')>()),
  emitCrisisResources: m.emitCrisisResources,
}));
vi.mock('./shadowRiskScorer.service.js', () => ({ shadowScoreTurn: vi.fn() }));

const { runCrisisPipeline, _resetEarlyPageStateForTests } = await import('./crisisPipeline.service.js');
const { _settleBackgroundForTests } = await import('../utils/backgroundWork.js');
const { ASSESSMENT_STATUSES } = await import('../../shared/sessionIntegrity.js');

let seq = 0;
const turn = () => ({ sessionId: `unknowns_${++seq}`, messageId: 500 + seq, content: 'yes' });

beforeEach(() => {
  vi.clearAllMocks();
  _resetEarlyPageStateForTests();
  (global as unknown as { io: unknown }).io = { to: vi.fn(() => ({ emit: vi.fn() })) };
  m.isDemoAccountSession.mockResolvedValue(false);
  m.getRecentSessionMessages.mockResolvedValue([]);
  m.getSessionCrisisState.mockResolvedValue({ crisis_flagged: false, crisis_severity: null, crisis_risk_score: null });
  m.getSessionAccessInfo.mockResolvedValue({ status: 'active', user_id: 42, session_type: 'voice' });
  m.enqueueWorkItem.mockResolvedValue(null);
  m.buildChatSteeringGuidance.mockImplementation((s: number) => `CHAT_STEER_${s}`);
  m.shouldSteer.mockReturnValue(true);
  m.subjectLabel.mockReturnValue(null);
  m.maybeRequireRiskCheck.mockResolvedValue(null);
  m.recordRecoveryDisclosure.mockResolvedValue({ recorded: false, eventId: null, stampedScore: null });
  m.incidentHasCrisisAdverseEvent.mockResolvedValue(false);
  m.flagSessionCrisis.mockResolvedValue({ eventId: 9 });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(async () => {
  await _settleBackgroundForTests();
  vi.restoreAllMocks();
});

const NONE = { riskScore: 0, severity: 'none', factors: [], flagged: false, steeringGuidance: null };

describe.each(['chat', 'realtime'] as const)('the pipeline throws (%s)', (channel) => {
  it('before the turn is scored: returns 0 / none as before, and records the turn as unscored', async () => {
    m.analyzeMessageRisk.mockRejectedValue(new Error('scorer exploded'));
    const t = turn();
    const r = await runCrisisPipeline(t, channel);
    expect(r).toEqual({ ...NONE, assessmentStatus: 'unscored_error' });
    expect(m.noteIntegrityEvent).toHaveBeenCalledTimes(1);
    expect(m.noteIntegrityEvent).toHaveBeenCalledWith({
      sessionId: t.sessionId,
      messageId: t.messageId,
      kind: 'turn_unscored',
      reason: 'pipeline_exception',
      detail: { channel },
    });
    expect(m.flagSessionCrisis).not.toHaveBeenCalled();
    expect(m.pageHighRisk).not.toHaveBeenCalled();
  });

  it('after the turn is scored: returns 0 / none as before, and records that the response may be incomplete', async () => {
    m.analyzeMessageRisk.mockResolvedValue({
      riskScore: 55,
      severity: 'medium',
      factors: ['f'],
      breakdown: {},
      assessmentStatus: 'scored',
    });
    // The first thing after scoring that is not individually guarded.
    m.subjectLabel.mockImplementationOnce(() => {
      throw new Error('exploded after the score');
    });
    const t = turn();
    const r = await runCrisisPipeline(t, channel);
    // What a route reads (score, severity, flag, steer) is what it always
    // was; the result now also names the failure (audit row 16, path a).
    expect(r).toEqual({ ...NONE, assessmentStatus: 'unscored_error', responseIncomplete: ['unexpected'] });
    expect(m.noteIntegrityEvent).toHaveBeenCalledTimes(1);
    expect(m.noteIntegrityEvent).toHaveBeenCalledWith({
      sessionId: t.sessionId,
      messageId: t.messageId,
      kind: 'pipeline_error_after_scoring',
      reason: null,
      detail: { channel, assessment_status: 'scored', steps: 'unexpected', response_owed: true },
    });
  });

  it('a check-in screen that throws is recorded with its source', async () => {
    m.analyzeMessageRisk.mockRejectedValue(new Error('scorer exploded'));
    const r = await runCrisisPipeline(
      { sessionId: 'unknowns_checkin', messageId: null, content: 'x', source: 'checkin' },
      channel,
    );
    expect(r.assessmentStatus).toBe('unscored_error');
    expect(m.noteIntegrityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'turn_unscored', detail: { channel, source: 'checkin' } }),
    );
  });
});

describe('a demo account (the pipeline does not run by design)', () => {
  it('is not an unknown: no status, no event', async () => {
    m.isDemoAccountSession.mockResolvedValue(true);
    const r = await runCrisisPipeline(turn(), 'chat');
    expect(r).toEqual(NONE);
    expect(m.noteIntegrityEvent).not.toHaveBeenCalled();
  });
});

// ---- behaviour-identical proof ----------------------------------------------
//
// The status is recorded, never acted on. For each verdict the scorer can
// return, run the pipeline once per status (and once with no status, as the
// scorer returned before this package) and compare everything the pipeline
// DID: what it returned, and every call it made to flag, steer, require the
// ladder, page, show the crisis card and escalate.

const VERDICTS: Array<[string, { riskScore: number; severity: string; contextWake?: boolean }]> = [
  ['0 / none (the fail-open value of audit row 16)', { riskScore: 0, severity: 'none' }],
  ['30 / low', { riskScore: 30, severity: 'low' }],
  ['55 / medium', { riskScore: 55, severity: 'medium' }],
  ['75 / high (a keyword floor during an outage)', { riskScore: 75, severity: 'high' }],
  ['90 / high', { riskScore: 90, severity: 'high' }],
];

/** Session ids differ per run; everything else must not. */
const scrub = (value: unknown, sessionId: string): unknown =>
  JSON.parse(
    JSON.stringify(value ?? null)
      .split(sessionId)
      .join('SESSION'),
  );

async function actionsFor(
  channel: 'chat' | 'realtime',
  verdict: { riskScore: number; severity: string },
  status: string | undefined,
): Promise<unknown> {
  vi.clearAllMocks();
  _resetEarlyPageStateForTests();
  m.shouldSteer.mockReturnValue(true);
  m.subjectLabel.mockReturnValue(null);
  m.buildChatSteeringGuidance.mockImplementation((s: number) => `CHAT_STEER_${s}`);
  m.maybeRequireRiskCheck.mockResolvedValue(null);
  m.flagSessionCrisis.mockResolvedValue({ eventId: 9 });
  m.analyzeMessageRisk.mockImplementation(
    async (_msg: unknown, _history: unknown, hooks?: { onScored?: (v: unknown) => void }) => {
      const result = {
        ...verdict,
        factors: ['f'],
        breakdown: {},
        degraded: status !== undefined && status !== 'scored',
        ...(status === undefined ? {} : { assessmentStatus: status }),
      };
      hooks?.onScored?.(result);
      return result;
    },
  );
  // A fresh session per run (its in-process state must not carry over); the
  // same message id, so the calls compare.
  const t = { ...turn(), messageId: 4242 };
  const result = await runCrisisPipeline(t, channel);
  await _settleBackgroundForTests();
  const { assessmentStatus: _status, ...decision } = result;
  return scrub(
    {
      decision,
      flag: m.flagSessionCrisis.mock.calls,
      steer: m.maybeSteerSession.mock.calls,
      chatSteer: m.buildChatSteeringGuidance.mock.calls,
      ladder: m.maybeRequireRiskCheck.mock.calls,
      page: m.pageHighRisk.mock.calls,
      card: m.emitCrisisResources.mock.calls,
      graduated: m.executeGraduatedResponse.mock.calls,
      workItems: m.enqueueWorkItem.mock.calls,
      integrity: m.noteIntegrityEvent.mock.calls,
    },
    t.sessionId,
  );
}

describe.each(['chat', 'realtime'] as const)('the status changes nothing the pipeline does (%s)', (channel) => {
  it.each(VERDICTS)('%s: same flag, steer, ladder, page and card for every status', async (_name, verdict) => {
    const baseline = await actionsFor(channel, verdict, undefined);
    for (const status of ASSESSMENT_STATUSES) {
      expect(await actionsFor(channel, verdict, status), `status ${status}`).toEqual(baseline);
    }
    // And the baseline is a real response, not an empty one, for a high turn.
    if (verdict.severity === 'high') {
      expect(
        (baseline as { page: unknown[] }).page.length + (baseline as { flag: unknown[] }).flag.length,
      ).toBeGreaterThan(0);
    }
  });

  it('carries the status on the result', async () => {
    m.analyzeMessageRisk.mockResolvedValue({
      riskScore: 0,
      severity: 'none',
      factors: [],
      breakdown: {},
      assessmentStatus: 'unscored_timeout',
    });
    expect((await runCrisisPipeline(turn(), channel)).assessmentStatus).toBe('unscored_timeout');
  });
});

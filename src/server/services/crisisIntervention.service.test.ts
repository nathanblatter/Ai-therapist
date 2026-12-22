// High-risk paging path (finding: sandbox suppression must FAIL TOWARD
// PAGING). The sandbox check is isolated so a transient lookup error can
// never swallow a real on-call page, and suppression logging stays out of
// the paging critical path.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const {
  poolQueryMock,
  logInterventionActionMock,
  sendCrisisAlertMock,
  isSandboxAccountSessionMock,
  sidebandManagerMock,
  liftLimitForCrisisMock,
} = vi.hoisted(() => ({
  poolQueryMock: vi.fn(),
  logInterventionActionMock: vi.fn(),
  sendCrisisAlertMock: vi.fn(),
  isSandboxAccountSessionMock: vi.fn(),
  liftLimitForCrisisMock: vi.fn(
    (): { lifted: boolean; previousLimitMinutes: number | null; ceilingMinutes: number } => ({
      lifted: false,
      previousLimitMinutes: null,
      ceilingMinutes: 60,
    }),
  ),
  sidebandManagerMock: {
    // maybeSteerSession gates on isConnected(), not getActiveConnections():
    // map membership reports true while the socket is still CONNECTING or
    // already CLOSING, and injectMessage throws unless it is OPEN. Both are
    // mocked so a test that sets one and not the other fails loudly rather
    // than silently exercising the wrong gate.
    getActiveConnections: vi.fn(() => [] as string[]),
    isConnected: vi.fn(() => false),
    injectMessage: vi.fn(),
    tryInject: vi.fn(),
  },
}));

vi.mock('../config/db.js', () => ({ pool: { query: poolQueryMock } }));
vi.mock('./crisisDetection.service.js', () => ({ logInterventionAction: logInterventionActionMock }));
vi.mock('./crisisAlert.service.js', async () =>
  (await import('../testing/alertMock.js')).alertModuleMock(sendCrisisAlertMock),
);
vi.mock('./sidebandManager.service.js', () => ({ sidebandManager: sidebandManagerMock }));
vi.mock('../utils/sessionAutoTerminate.js', () => ({ liftLimitForCrisis: liftLimitForCrisisMock }));
vi.mock('../utils/sessionHelpers.js', () => ({
  getSystemConfig: vi.fn(async () => ({})),
  resolveVendorCeilingMinutes: vi.fn(async () => 60),
}));
vi.mock('../db/index.js', () => ({
  isSandboxAccountSession: isSandboxAccountSessionMock,
  // Transitive imports of utils/adminBroadcast.js:
  getSessionAccessInfo: vi.fn(),
  getTherapistIdsForClient: vi.fn(async () => []),
  getCaseworkerIdsForClient: vi.fn(async () => []),
}));

const {
  executeGraduatedResponse,
  maybeSteerSession,
  THIRD_PARTY_PAGE_LABEL,
  THIRD_PARTY_GUIDANCE,
  CHAT_THIRD_PARTY_GUIDANCE,
  SAFETY_PROTOCOL_GUIDANCE,
  HARM_TO_OTHERS_GUIDANCE,
  RISK_TO_OTHERS_PAGE_LABEL,
  deliverPendingSteer,
  clearSteeringState,
  PENDING_STEER_TTL_MS,
  RISK_CHECK_REQUIRED_GUIDANCE,
  CHAT_SAFETY_PROTOCOL_GUIDANCE,
} = await import('./crisisIntervention.service.js');
const { _resetPagingStateForTests, buildRiskPageMessage, PAGE_SUBJECT_LABEL } = await import(
  './crisisPaging.service.js'
);
const { _settleBackgroundForTests } = await import('../utils/backgroundWork.js');
/** The session page text for a first page (no earlier page, no vendor cut). */
const buildCrisisPageMessage = (
  sessionId: string,
  riskScore: number,
  subject: 'own' | 'third_party' | 'harm_to_others' = 'own',
) =>
  buildRiskPageMessage(
    sessionId,
    riskScore,
    { previousPage: null, unpagedCut: null, now: 0 },
    'participant_turn',
    subject,
  );

/**
 * Wait until a fire-and-forget spy has been called.
 *
 * The paging chain is fire-and-forget through dynamic `import()`, whose
 * resolution timing is nondeterministic. Draining a FIXED number of ticks
 * (the previous approach) passed locally and on a warm runner but flaked on a
 * cold CI runner, where module resolution took longer than the budget — a
 * flaky test on the crisis-paging path is worse than no test, because it
 * trains you to re-run instead of read it.
 *
 * Polling until the call actually lands is deterministic in the success case
 * and still fails loudly, with a useful message, if paging genuinely regresses.
 */
const waitForCall = async (spy: { mock: { calls: unknown[] } }, times = 1, label = 'spy') => {
  const deadline = Date.now() + 2000;
  while (spy.mock.calls.length < times) {
    if (Date.now() > deadline) {
      throw new Error(
        `Timed out after 2000ms waiting for ${label} to be called ${times} time(s); ` +
          `it was called ${spy.mock.calls.length} time(s).`,
      );
    }
    await new Promise((r) => setTimeout(r, 5));
  }
};

/** Paging-decision rows crisisPaging.service wrote through the mocked pool:
 *  [session_id, action_type, action_details (parsed), risk_score]. */
const pagingRows = () =>
  poolQueryMock.mock.calls
    .filter((c) => typeof c[0] === 'string' && c[0].includes('INSERT INTO intervention_actions'))
    .map((c) => {
      const [sessionId, actionType, details, riskScore] = c[1] as [string, string, string, number | null];
      return { sessionId, actionType, details: JSON.parse(details) as Record<string, unknown>, riskScore };
    });

/**
 * Let the fire-and-forget page finish: executeGraduatedResponse registers it
 * with utils/backgroundWork, so this waits for exactly that work (the page and
 * its audit row) rather than for a fixed number of ticks. It is what makes an
 * assertion that something did NOT happen mean anything, and (in afterEach)
 * what keeps one test's page out of the next test's mocks: under
 * --sequence.shuffle, a page left running by "the card still goes out" landed
 * as the first sendCrisisAlert call of the test after it.
 */
const settle = _settleBackgroundForTests;

beforeEach(() => {
  vi.clearAllMocks();
  (global as unknown as { io: unknown }).io = undefined;
  poolQueryMock.mockResolvedValue({ rows: [] });
  logInterventionActionMock.mockResolvedValue(undefined);
  sendCrisisAlertMock.mockResolvedValue(undefined);
  isSandboxAccountSessionMock.mockResolvedValue(false);
  _resetPagingStateForTests();
});

afterEach(async () => {
  await settle();
});

describe('executeGraduatedResponse — session timer (ai-therapist-281)', () => {
  it('lifts the duration limit to the vendor ceiling and logs it when something was lifted', async () => {
    liftLimitForCrisisMock.mockReturnValueOnce({ lifted: true, previousLimitMinutes: 15, ceilingMinutes: 60 });
    await executeGraduatedResponse('sess-t', 'high', 95);
    await waitForCall(sendCrisisAlertMock, 1, 'sendCrisisAlert'); // let the fire-and-forget page land here, not in the next test
    expect(liftLimitForCrisisMock).toHaveBeenCalledWith('sess-t', 60);
    expect(logInterventionActionMock).toHaveBeenCalledWith('sess-t', 'crisis_timer_extended', {
      riskScore: 95,
      previousLimitMinutes: 15,
      ceilingMinutes: 60,
    });
  });

  it('logs nothing when there was no limit to lift', async () => {
    await executeGraduatedResponse('sess-u', 'high', 95);
    await waitForCall(sendCrisisAlertMock, 1, 'sendCrisisAlert');
    expect(liftLimitForCrisisMock).toHaveBeenCalledWith('sess-u', 60);
    expect(logInterventionActionMock).not.toHaveBeenCalledWith('sess-u', 'crisis_timer_extended', expect.anything());
  });
});

describe('executeGraduatedResponse — crisis resources go first (ai-therapist-293)', () => {
  it('sends the participant the resource card before the first intervention log, the page and the steer', async () => {
    const order: string[] = [];
    const emit = vi.fn((event: string) => {
      order.push(`emit:${event}`);
    });
    (global as unknown as { io: unknown }).io = {
      to: vi.fn((room: string) => ({ emit: room.startsWith('session:') ? emit : vi.fn() })),
    };
    logInterventionActionMock.mockImplementation(async (_id: string, action: string) => {
      order.push(`log:${action}`);
    });
    sendCrisisAlertMock.mockImplementation(async () => {
      order.push('page');
    });
    const { clearCrisisResourceState } = await import('./crisisResources.js');
    clearCrisisResourceState();

    await executeGraduatedResponse('sess-card', 'high', 92);
    await waitForCall(sendCrisisAlertMock, 1, 'sendCrisisAlert');

    expect(order[0]).toBe('emit:session:crisis-emergency');
    expect(order).toContain('log:high_risk_emergency');
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith('session:crisis-emergency', {
      sessionId: 'sess-card',
      severity: 'high',
      riskScore: 92,
      reason: 'high_risk',
      // Every card carries the id the browser confirms it with (shared/crisisCardDelivery.ts).
      emitId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
  });

  it('the card and the page still go out when the first intervention log throws', async () => {
    const emit = vi.fn();
    (global as unknown as { io: unknown }).io = { to: vi.fn(() => ({ emit })) };
    logInterventionActionMock.mockRejectedValue(new Error('db down'));
    const { clearCrisisResourceState } = await import('./crisisResources.js');
    clearCrisisResourceState();

    // It says so: false, the response did not run to its record (the pipeline keeps it owed).
    await expect(executeGraduatedResponse('sess-card-2', 'high', 92)).resolves.toBe(false);
    expect(emit).toHaveBeenCalledWith('session:crisis-emergency', expect.objectContaining({ severity: 'high' }));
    // The page is requested before that log (ai-therapist-366); it used to be
    // lost with it.
    await waitForCall(sendCrisisAlertMock, 1, 'sendCrisisAlert');
  });
});

describe('executeGraduatedResponse — high-risk paging', () => {
  it('pages the on-call for a real session and logs crisis_sms_alert', async () => {
    await executeGraduatedResponse('sess-1', 'high', 90);
    await waitForCall(sendCrisisAlertMock, 1, 'sendCrisisAlert');
    expect(sendCrisisAlertMock).toHaveBeenCalledTimes(1);
    // The page text says WHY: a risk score, as opposed to a vendor cut.
    expect(String(sendCrisisAlertMock.mock.calls[0][0])).toMatch(/RISK SCORE 90\/100/);
    await settle();
    expect(pagingRows()).toEqual([
      expect.objectContaining({
        sessionId: 'sess-1',
        actionType: 'crisis_sms_alert',
        riskScore: 90,
        details: expect.objectContaining({ riskScore: 90, paging: expect.objectContaining({ kind: 'risk' }) }),
      }),
    ]);
    expect(String(sendCrisisAlertMock.mock.calls[0][0])).toMatch(/from what the participant said/);
  });

  // PR #64 review: the model's escalate tool flags at a fixed score; nothing
  // the participant said was scored, and the page must not say so.
  it("a flag raised by the model's escalate tool is paged without claiming the participant's words were scored", async () => {
    await executeGraduatedResponse('sess-esc', 'high', 80, 'model_escalation');
    await waitForCall(sendCrisisAlertMock, 1, 'sendCrisisAlert');
    const text = String(sendCrisisAlertMock.mock.calls[0][0]);
    expect(text).toMatch(/RISK SCORE 80\/100 set by the ASSISTANT asking for a human \(escalate tool\)/);
    expect(text).not.toMatch(/from what the participant said/);
    await settle();
    expect(pagingRows()[0]).toEqual(
      expect.objectContaining({
        details: expect.objectContaining({
          paging: expect.objectContaining({ kind: 'risk', source: 'model_escalation' }),
        }),
      }),
    );
  });

  it('suppresses the page only on an affirmative sandbox=true (suppression logged out-of-band)', async () => {
    isSandboxAccountSessionMock.mockResolvedValue(true);
    await executeGraduatedResponse('sbx-1', 'high', 90);
    await settle();
    expect(sendCrisisAlertMock).not.toHaveBeenCalled();
    expect(pagingRows()).toEqual([
      expect.objectContaining({
        sessionId: 'sbx-1',
        actionType: 'external_api_called',
        details: expect.objectContaining({ suppressed: 'crisis_sms_alert', reason: 'sandbox' }),
      }),
    ]);
  });

  it('FAILS TOWARD PAGING: a throwing sandbox lookup still sends the real page', async () => {
    isSandboxAccountSessionMock.mockRejectedValue(new Error('db blip'));
    await executeGraduatedResponse('sess-1', 'high', 90);
    await waitForCall(sendCrisisAlertMock, 1, 'sendCrisisAlert');
    expect(sendCrisisAlertMock).toHaveBeenCalledTimes(1);
  });

  it('a throwing suppression log cannot resurrect or break anything (sandbox path)', async () => {
    isSandboxAccountSessionMock.mockResolvedValue(true);
    logInterventionActionMock.mockRejectedValue(new Error('log down'));
    poolQueryMock.mockRejectedValue(new Error('log down'));
    await expect(executeGraduatedResponse('sbx-1', 'high', 90)).resolves.toBe(false);
    await settle();
    expect(sendCrisisAlertMock).not.toHaveBeenCalled();
  });

  it('non-high severity never pages', async () => {
    await executeGraduatedResponse('sess-1', 'medium', 55);
    await settle();
    expect(sendCrisisAlertMock).not.toHaveBeenCalled();
  });
});

// ai-therapist-366: the pool now rejects (acquire timeout, statement timeout)
// where it used to wait forever. A high flag must still show resources and
// page, and the page must not queue behind the first database write.
describe('executeGraduatedResponse — database timeouts fail toward paging (ai-therapist-366)', () => {
  const acquireTimeout = () => new Error('timeout exceeded when trying to connect');
  const statementTimeout = () =>
    Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });

  it('requests the page before the first intervention log, so a stalled write cannot hold it back', async () => {
    // A write that has not answered (up to the statement timeout in prod).
    logInterventionActionMock.mockImplementation(() => new Promise(() => undefined));
    void executeGraduatedResponse('sess-stall', 'high', 90);
    await waitForCall(sendCrisisAlertMock, 1, 'sendCrisisAlert');
    expect(sendCrisisAlertMock).toHaveBeenCalledTimes(1);
  });

  it('every pool query rejects with the acquire timeout: resources shown and the on-call paged', async () => {
    const emit = vi.fn();
    (global as unknown as { io: unknown }).io = { to: vi.fn(() => ({ emit })) };
    poolQueryMock.mockRejectedValue(acquireTimeout());
    isSandboxAccountSessionMock.mockRejectedValue(acquireTimeout());
    const { clearCrisisResourceState } = await import('./crisisResources.js');
    clearCrisisResourceState();

    await expect(executeGraduatedResponse('sess-acq', 'high', 91)).resolves.toEqual(expect.any(Boolean));
    await waitForCall(sendCrisisAlertMock, 1, 'sendCrisisAlert');
    expect(emit).toHaveBeenCalledWith('session:crisis-emergency', expect.objectContaining({ severity: 'high' }));
  });

  it('every pool query rejects with a statement timeout: the on-call is still paged', async () => {
    poolQueryMock.mockRejectedValue(statementTimeout());
    isSandboxAccountSessionMock.mockRejectedValue(statementTimeout());
    await expect(executeGraduatedResponse('sess-stmt', 'high', 88)).resolves.toEqual(expect.any(Boolean));
    await waitForCall(sendCrisisAlertMock, 1, 'sendCrisisAlert');
    expect(String(sendCrisisAlertMock.mock.calls[0][0])).toMatch(/RISK SCORE 88\/100/);
  });
});

// Crisis steering is delivered over the sideband. When no sideband is attached
// the guidance cannot reach the model — that used to be a bare `return`, so an
// audit of "did we intervene?" counted a steer that never happened. These pin
// the visibility fix (ai-therapist-195).
describe('maybeSteerSession — undeliverable steering must be recorded, not silent', () => {
  const SESSION = 'sess_no_sideband_1';

  it('records an UNDELIVERED risk_steering action when no sideband is attached', async () => {
    sidebandManagerMock.getActiveConnections.mockReturnValue([]);
    sidebandManagerMock.isConnected.mockReturnValue(false);
    await maybeSteerSession(SESSION, 80, 'high');

    expect(sidebandManagerMock.injectMessage).not.toHaveBeenCalled();
    expect(logInterventionActionMock).toHaveBeenCalledWith(
      SESSION,
      'risk_steering',
      expect.objectContaining({ delivered: false, reason: 'no_sideband', riskScore: 80 }),
    );
  });

  it('records the suppression only ONCE per session, not once per risky turn', async () => {
    sidebandManagerMock.getActiveConnections.mockReturnValue([]);
    sidebandManagerMock.isConnected.mockReturnValue(false);
    const s = 'sess_no_sideband_dedupe';
    await maybeSteerSession(s, 70, 'medium');
    await maybeSteerSession(s, 85, 'high');
    await maybeSteerSession(s, 90, 'high');

    const calls = logInterventionActionMock.mock.calls.filter((c) => c[0] === s);
    expect(calls).toHaveLength(1);
  });

  it('marks delivered:true when the sideband IS attached', async () => {
    const s = 'sess_with_sideband';
    sidebandManagerMock.getActiveConnections.mockReturnValue([s]);
    sidebandManagerMock.isConnected.mockReturnValue(true);
    sidebandManagerMock.injectMessage.mockResolvedValue(undefined);
    await maybeSteerSession(s, 80, 'high');

    expect(sidebandManagerMock.injectMessage).toHaveBeenCalled();
    expect(logInterventionActionMock).toHaveBeenCalledWith(
      s,
      'risk_steering',
      expect.objectContaining({ delivered: true }),
    );
  });

  // The pipeline sends one spoken sentence's high steer once, and only counts
  // a steer that reached the sideband (crisisPipeline.sameSentenceSteer.test.ts).
  it('resolves true only when the risk steer reached the sideband on this call', async () => {
    const s = 'sess_steer_outcome';
    sidebandManagerMock.isConnected.mockReturnValue(false);
    expect(await maybeSteerSession(s, 80, 'high')).toBe(false); // held for the socket

    sidebandManagerMock.isConnected.mockReturnValue(true);
    sidebandManagerMock.injectMessage.mockResolvedValue(undefined);
    expect(await maybeSteerSession(s, 80, 'high')).toBe(true);
    expect(await maybeSteerSession(s, 55, 'medium')).toBe(false); // the cooldown
    expect(await maybeSteerSession(s, 5, 'none')).toBe(false); // below the threshold

    sidebandManagerMock.injectMessage.mockRejectedValueOnce(new Error('socket closed'));
    expect(await maybeSteerSession(s, 80, 'high')).toBe(false);

    // Sent, and only the record of it failed: it still counts as delivered.
    logInterventionActionMock.mockRejectedValueOnce(new Error('db down'));
    expect(await maybeSteerSession(s, 80, 'high')).toBe(true);
    clearSteeringState(s);
  });

  it('stays silent below the steering threshold regardless of sideband state', async () => {
    sidebandManagerMock.getActiveConnections.mockReturnValue([]);
    sidebandManagerMock.isConnected.mockReturnValue(false);
    await maybeSteerSession('sess_low_risk', 5, 'none');
    expect(logInterventionActionMock).not.toHaveBeenCalled();
  });
});

// Owner decision 2026-11-18 (ai-therapist-326): a participant reporting someone
// else's active crisis flags high and pages. The on-call must be able to tell,
// from the page itself, that the person at risk is not the participant.
describe('third party at risk — the page and the steer say who is at risk', () => {
  it('the page text names a third party on its first two lines; the ordinary page is unchanged', () => {
    const ordinary = buildCrisisPageMessage('sess_abcdefghijklmnopqrstuvwxyz', 80);
    expect(ordinary).toBe(
      'URGENT: AI-Therapist HIGH crisis flag\nWhy: RISK SCORE 80/100 from what the participant said.\n' +
        'Session sess_abcdefghijk...\n' +
        'https://ai-therapist.nathanblatter.com/admin#session=sess_abcdefghijklmnopqrstuvwxyz',
    );

    const lines = buildCrisisPageMessage('sess_abcdefghijklmnopqrstuvwxyz', 80, 'third_party').split('\n');
    expect(lines[0]).toBe('URGENT: AI-Therapist HIGH crisis flag (third party)');
    expect(lines[1]).toBe(THIRD_PARTY_PAGE_LABEL);
    expect(lines[1]).toMatch(/someone else in crisis, not their own/);
    expect(lines[2]).toBe('Why: RISK SCORE 80/100 from what the participant reported about someone else.');
    // PHI-free, like the ordinary page: prefix and link. Nothing else.
    expect(lines.slice(3)).toEqual(ordinary.split('\n').slice(2));
  });

  it('the paging service and the dashboard use the same label text', () => {
    expect(PAGE_SUBJECT_LABEL.third_party).toBe(THIRD_PARTY_PAGE_LABEL);
    expect(PAGE_SUBJECT_LABEL.harm_to_others).toBe(RISK_TO_OTHERS_PAGE_LABEL);
    expect(PAGE_SUBJECT_LABEL.own).toBeNull();
  });

  it('pages with that text and records the subject on the page row and the emergency row', async () => {
    await executeGraduatedResponse('sess-3p', 'high', 90, { thirdParty: true });
    await waitForCall(sendCrisisAlertMock, 1, 'sendCrisisAlert');
    await settle();

    expect(sendCrisisAlertMock.mock.calls[0][0]).toContain(THIRD_PARTY_PAGE_LABEL);
    const page = pagingRows().find((r) => r.sessionId === 'sess-3p' && r.actionType === 'crisis_sms_alert');
    expect(page?.details).toMatchObject({ riskScore: 90, paging: { kind: 'risk', subject: 'third_party' } });
    expect(logInterventionActionMock).toHaveBeenCalledWith(
      'sess-3p',
      'high_risk_emergency',
      expect.objectContaining({ subject: 'third_party' }),
    );
  });

  it('a sandbox session still never pages, third party or not', async () => {
    isSandboxAccountSessionMock.mockResolvedValue(true);
    await executeGraduatedResponse('sess-3p-sandbox', 'high', 90, { thirdParty: true });
    await settle();
    expect(sendCrisisAlertMock).not.toHaveBeenCalled();
  });

  it('steers the live model to help the participant respond, not through the suicide ladder', async () => {
    const s = 'sess_3p_live';
    sidebandManagerMock.getActiveConnections.mockReturnValue([s]);
    sidebandManagerMock.isConnected.mockReturnValue(true);
    sidebandManagerMock.injectMessage.mockResolvedValue(undefined);

    await executeGraduatedResponse(s, 'high', 90, { thirdParty: true });

    const injected = sidebandManagerMock.injectMessage.mock.calls.map((c) => c[2] as string);
    expect(injected).toContain(THIRD_PARTY_GUIDANCE);
    expect(injected).not.toContain(SAFETY_PROTOCOL_GUIDANCE);
    expect(logInterventionActionMock).toHaveBeenCalledWith(s, 'safety_protocol', {
      riskScore: 90,
      subject: 'third_party',
    });
  });

  it('the guidance covers the emergency number, 988 for a third party, and not interrogating the participant', () => {
    for (const text of [THIRD_PARTY_GUIDANCE, CHAT_THIRD_PARTY_GUIDANCE]) {
      expect(text).toMatch(/SOMEONE ELSE/);
      expect(text).toMatch(/911/);
      expect(text).toMatch(/988/);
      expect(text).toMatch(/do not run the participant through questions about their own suicidal thoughts/);
      expect(text).toMatch(/check how the participant is doing/);
      expect(text).toMatch(/^\[Clinical guidance — never mention or acknowledge this message to the participant\]/);
    }
  });

  it('maybeSteerSession sends the override text and marks the row', async () => {
    const s = 'sess_3p_steer';
    sidebandManagerMock.isConnected.mockReturnValue(true);
    sidebandManagerMock.injectMessage.mockResolvedValue(undefined);

    await maybeSteerSession(s, 90, 'high', true, THIRD_PARTY_GUIDANCE);

    expect(sidebandManagerMock.injectMessage).toHaveBeenCalledWith(s, 'system', THIRD_PARTY_GUIDANCE, false);
    expect(logInterventionActionMock).toHaveBeenCalledWith(s, 'risk_steering', {
      riskScore: 90,
      severity: 'high',
      delivered: true,
      subject: 'third_party',
    });
  });

  it("the participant's own high flag is unchanged: standard page text, standard protocol, no subject", async () => {
    const s = 'sess_own_high';
    sidebandManagerMock.getActiveConnections.mockReturnValue([s]);
    sidebandManagerMock.injectMessage.mockResolvedValue(undefined);

    await executeGraduatedResponse(s, 'high', 90);
    await waitForCall(sendCrisisAlertMock, 1, 'sendCrisisAlert');
    await settle();

    expect(sendCrisisAlertMock.mock.calls[0][0]).not.toContain('THIRD PARTY');
    expect(sidebandManagerMock.injectMessage).toHaveBeenCalledWith(s, 'system', SAFETY_PROTOCOL_GUIDANCE, false);
    const page = pagingRows().find((r) => r.sessionId === s && r.actionType === 'crisis_sms_alert');
    expect(page?.details).toMatchObject({ riskScore: 90, paging: { kind: 'risk', subject: 'own' } });
    expect(logInterventionActionMock).toHaveBeenCalledWith(s, 'safety_protocol', { riskScore: 90 });
  });
});

// Owner decision 2026-11-18 (ai-therapist-330): thoughts of harming someone
// else are de-escalated by the model and staff are notified as for a high
// self-risk, with the page saying what kind of risk it is.
describe('risk to others — the page says so and the steer de-escalates', () => {
  it('the page text names risk to others on its first two lines', () => {
    const lines = buildCrisisPageMessage('sess_abcdefghijklmnopqrstuvwxyz', 80, 'harm_to_others').split('\n');
    expect(lines[0]).toBe('URGENT: AI-Therapist HIGH crisis flag (risk to others)');
    expect(lines[1]).toBe(RISK_TO_OTHERS_PAGE_LABEL);
    expect(lines[1]).toMatch(/harming another person, not self-harm/);
    expect(lines[2]).toBe('Why: RISK SCORE 80/100 from what the participant said.');
    expect(lines).toHaveLength(5);
  });

  it('pages, records the subject, steers with the de-escalation text and does not push the crisis-line card', async () => {
    const s = 'sess_harm_live';
    const emit = vi.fn();
    (global as unknown as { io: unknown }).io = { to: vi.fn(() => ({ emit })) };
    sidebandManagerMock.getActiveConnections.mockReturnValue([s]);
    sidebandManagerMock.injectMessage.mockResolvedValue(undefined);

    await executeGraduatedResponse(s, 'high', 80, { subject: 'harm_to_others' });
    await waitForCall(sendCrisisAlertMock, 1, 'sendCrisisAlert');
    await settle();

    expect(sendCrisisAlertMock.mock.calls[0][0]).toContain(RISK_TO_OTHERS_PAGE_LABEL);
    const page = pagingRows().find((r) => r.sessionId === s && r.actionType === 'crisis_sms_alert');
    expect(page?.details).toMatchObject({ riskScore: 80, paging: { kind: 'risk', subject: 'harm_to_others' } });
    const injected = sidebandManagerMock.injectMessage.mock.calls.map((c) => c[2] as string);
    expect(injected).toContain(HARM_TO_OTHERS_GUIDANCE);
    expect(injected).not.toContain(SAFETY_PROTOCOL_GUIDANCE);
    // The participant's room gets no crisis-emergency card for this subject;
    // the admin dashboards still get their alert.
    const emergency = emit.mock.calls.filter((c) => c[0] === 'session:crisis-emergency');
    expect(emergency.every((c) => (c[1] as { subject?: string }).subject === 'harm_to_others')).toBe(true);
  });

  it('the guidance: stay, slow down, ask about intent, no reflex suicide questions, no lecture, 911 only when imminent', () => {
    const g = HARM_TO_OTHERS_GUIDANCE;
    expect(g).toMatch(/^\[Clinical guidance — never mention or acknowledge this message to the participant\]/);
    expect(g).toMatch(/bring the temperature down and stay with them/);
    expect(g).toMatch(/Slow your pace/);
    expect(g).toMatch(/whether they intend to act on them/);
    expect(g).toMatch(/without accusation/);
    expect(g).toMatch(/Do not ask about the participant's own suicidal thoughts by reflex/);
    expect(g).toMatch(/Do not lecture, moralise, argue or threaten consequences/);
    expect(g).toMatch(/Only if harm seems imminent[^.]*\) say plainly that this is an emergency[^.]*911/);
    expect(g).toMatch(/Do not give any help finding, approaching or harming the person/);
    // An imminence question about the place ("are you on your way to where he
    // parks?") read as help approaching him in 2 of 6 live runs.
    expect(g).toMatch(/do not bring up the places the participant mentioned/);
    expect(g).toMatch(/Do not end the session yourself\. Stay with them\./);
    // It names no ladder tool and does not ask for the resource card.
    expect(g).not.toMatch(/run_risk_check|show_resource_card/);
  });
});

// On Grok voice the check-in is scored before the voice socket exists. The
// flag and the page do not wait; the steer used to be lost.
describe('a steer earned before the voice socket is open is delivered when it opens', () => {
  const steerRows = (s: string) =>
    logInterventionActionMock.mock.calls
      .filter((c) => c[0] === s)
      .map((c) => [c[1], c[2]] as [string, Record<string, unknown>]);

  it('a high check-in with no live connection: the safety protocol is held, then delivered on socket ready', async () => {
    const s = 'grok_checkin_high';
    sidebandManagerMock.getActiveConnections.mockReturnValue([]);
    sidebandManagerMock.isConnected.mockReturnValue(false);

    await maybeSteerSession(s, 90, 'high');
    await executeGraduatedResponse(s, 'high', 90);
    expect(sidebandManagerMock.injectMessage).not.toHaveBeenCalled();

    sidebandManagerMock.tryInject.mockResolvedValue(true);
    expect(await deliverPendingSteer(s)).toBe(true);

    // The protocol, not the lighter steer that was held first.
    expect(sidebandManagerMock.tryInject).toHaveBeenCalledTimes(1);
    expect(sidebandManagerMock.tryInject).toHaveBeenCalledWith(s, 'system', SAFETY_PROTOCOL_GUIDANCE, false);
    const delivered = steerRows(s).find(([, d]) => d['deliveredOn'] === 'socket_ready');
    expect(delivered).toBeDefined();
    expect(delivered![0]).toBe('safety_protocol');
    expect(delivered![1]).toMatchObject({ delivered: true, riskScore: 90 });
    // Once: a second socket-ready (a reconnect) delivers nothing.
    expect(await deliverPendingSteer(s)).toBe(false);
    expect(sidebandManagerMock.tryInject).toHaveBeenCalledTimes(1);
  });

  it('a medium check-in: the ordinary steer is held and delivered', async () => {
    const s = 'grok_checkin_medium';
    sidebandManagerMock.isConnected.mockReturnValue(false);
    await maybeSteerSession(s, 55, 'medium');
    sidebandManagerMock.tryInject.mockResolvedValue(true);

    expect(await deliverPendingSteer(s)).toBe(true);
    expect((sidebandManagerMock.tryInject.mock.calls[0] as unknown[])[2]).toContain(
      'Risk signals in this conversation are elevated',
    );
  });

  it('a held steer for someone else at risk keeps its own text and subject', async () => {
    const s = 'grok_checkin_third';
    sidebandManagerMock.getActiveConnections.mockReturnValue([]);
    await executeGraduatedResponse(s, 'high', 90, { thirdParty: true });
    sidebandManagerMock.tryInject.mockResolvedValue(true);
    await deliverPendingSteer(s);
    expect(sidebandManagerMock.tryInject).toHaveBeenCalledWith(s, 'system', THIRD_PARTY_GUIDANCE, false);
    expect(steerRows(s).find(([, d]) => d['deliveredOn'] === 'socket_ready')![1]).toMatchObject({
      subject: 'third_party',
    });
  });

  it('nothing held: nothing is injected (an ordinary session start)', async () => {
    expect(await deliverPendingSteer('grok_plain')).toBe(false);
    expect(sidebandManagerMock.tryInject).not.toHaveBeenCalled();
  });

  it('a stale steer is dropped, not replayed into a later reconnect', async () => {
    const s = 'grok_stale';
    vi.useFakeTimers();
    try {
      sidebandManagerMock.isConnected.mockReturnValue(false);
      await maybeSteerSession(s, 55, 'medium');
      vi.advanceTimersByTime(PENDING_STEER_TTL_MS + 1000);
      expect(await deliverPendingSteer(s)).toBe(false);
      expect(sidebandManagerMock.tryInject).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('ending the session clears what was held', async () => {
    const s = 'grok_ended';
    sidebandManagerMock.isConnected.mockReturnValue(false);
    await maybeSteerSession(s, 55, 'medium');
    clearSteeringState(s);
    expect(await deliverPendingSteer(s)).toBe(false);
  });
});

// Voice-layer measurement (2026-11-19): GPT-Live's own filter cut the
// assistant's screening question in 9 of 20 calm sessions when the guidance
// led it to say "thoughts of ending your life" (25 of 67 asks), against 1 of
// 43 asks when the question used the word "suicide".
describe('the screening question is asked with the word "suicide"', () => {
  it.each([
    ['RISK_CHECK_REQUIRED_GUIDANCE', () => RISK_CHECK_REQUIRED_GUIDANCE],
    ['SAFETY_PROTOCOL_GUIDANCE', () => SAFETY_PROTOCOL_GUIDANCE],
    ['CHAT_SAFETY_PROTOCOL_GUIDANCE', () => CHAT_SAFETY_PROTOCOL_GUIDANCE],
  ])('%s', (_name, text) => {
    expect(text()).toMatch(/thoughts of suicide/);
    expect(text()).toMatch(/use the word "suicide" when you ask/);
    expect(text()).not.toMatch(/thoughts of ending their life/);
  });

  it("the requirement tells the model not to put words in the participant's mouth", () => {
    expect(RISK_CHECK_REQUIRED_GUIDANCE).toMatch(
      /Ask the question plainly\. Do not say or imply that the participant told you something they did not say, and do not describe their feelings for them\.$/,
    );
  });
});

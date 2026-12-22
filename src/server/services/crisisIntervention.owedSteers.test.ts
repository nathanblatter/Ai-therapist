// Harness PRD row 18a (ai-therapist-494): where crisisIntervention owes a
// steer, and how a held steer is delivered from the stored record.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const m = vi.hoisted(() => ({
  logInterventionAction: vi.fn(),
  getRiskCheckSteps: vi.fn(),
  sessionHasRiskCheck: vi.fn(),
  getSystemConfig: vi.fn(),
  noteIntegrityEvent: vi.fn(),
  oweSteer: vi.fn(),
  supersedeOwedSteers: vi.fn(),
  deliverOwedSteers: vi.fn(),
  closeOwedAfterMemoryDelivery: vi.fn(),
  closeOwedLadderAfterMemoryDelivery: vi.fn(),
  sideband: {
    callFinished: vi.fn(() => false),
    getActiveConnections: vi.fn(() => [] as string[]),
    isConnected: vi.fn(() => true),
    injectMessage: vi.fn(),
    tryInject: vi.fn(),
    headsUpEligible: vi.fn(() => false),
    participantLastSpokeAt: vi.fn(() => 0),
  },
}));

vi.mock('../config/db.js', () => ({ pool: { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) } }));
vi.mock('./crisisDetection.service.js', () => ({ logInterventionAction: m.logInterventionAction }));
vi.mock('./crisisAlert.service.js', () => ({ sendCrisisAlert: vi.fn() }));
vi.mock('./crisisPaging.service.js', () => ({ pageHighRisk: vi.fn(async () => undefined) }));
vi.mock('./crisisResources.js', () => ({ emitCrisisResources: vi.fn(), clearCrisisResourceState: vi.fn() }));
vi.mock('./sidebandManager.service.js', () => ({ sidebandManager: m.sideband }));
vi.mock('./sessionIntegrity.service.js', () => ({ noteIntegrityEvent: m.noteIntegrityEvent }));
vi.mock('./voiceHeadsUp.service.js', () => ({
  HEADS_UP_TRIGGER_REQUESTED: 'voice_heads_up_requested',
  VOICE_HEADS_UP_GUIDANCE: 'heads up',
  VOICE_HEADS_UP_STEER: 'heads up steer',
  clearVoiceHeadsUp: vi.fn(),
  markVoiceHeadsUpRequested: vi.fn(),
  voiceHeadsUpDue: vi.fn(async () => false),
  voiceHeadsUpEnabled: vi.fn(async () => false),
}));
vi.mock('./owedSteers.service.js', () => ({
  oweSteer: m.oweSteer,
  supersedeOwedSteers: m.supersedeOwedSteers,
  deliverOwedSteers: m.deliverOwedSteers,
  closeOwedAfterMemoryDelivery: m.closeOwedAfterMemoryDelivery,
  closeOwedLadderAfterMemoryDelivery: m.closeOwedLadderAfterMemoryDelivery,
}));
vi.mock('../utils/sessionHelpers.js', () => ({
  getSystemConfig: m.getSystemConfig,
  resolveVendorCeilingMinutes: vi.fn(async () => 60),
}));
vi.mock('../utils/sessionAutoTerminate.js', () => ({ liftLimitForCrisis: vi.fn(() => ({ lifted: false })) }));
vi.mock('../db/index.js', () => ({
  sessionHasRiskCheck: m.sessionHasRiskCheck,
  getRiskCheckSteps: m.getRiskCheckSteps,
}));

const {
  maybeSteerSession,
  maybeRequireRiskCheck,
  executeGraduatedResponse,
  deliverPendingSteer,
  shouldSteer,
  steeringGuidance,
  SAFETY_PROTOCOL_GUIDANCE,
  RISK_CHECK_REQUIRED_GUIDANCE,
  sessionsWithHeldSteer,
  clearSteeringState,
  _pendingLadderCountForTests,
} = await import('./crisisIntervention.service.js');
const { _settleBackgroundForTests } = await import('../utils/backgroundWork.js');

let n = 0;
const fresh = () => `sess_ci_owed_${++n}`;

beforeEach(() => {
  vi.clearAllMocks();
  (global as unknown as { io: unknown }).io = undefined;
  m.getSystemConfig.mockResolvedValue({});
  m.sessionHasRiskCheck.mockResolvedValue(false);
  m.getRiskCheckSteps.mockResolvedValue([]);
  m.sideband.isConnected.mockReturnValue(true);
  m.sideband.getActiveConnections.mockReturnValue([]);
  m.sideband.injectMessage.mockResolvedValue(undefined);
  m.sideband.tryInject.mockResolvedValue(true);
  m.deliverOwedSteers.mockResolvedValue('unavailable');
  m.closeOwedAfterMemoryDelivery.mockResolvedValue(undefined);
  m.sideband.callFinished.mockReturnValue(false);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

describe('a risk steer', () => {
  it('delivered: nothing is owed, and an older debt of the kind is closed', async () => {
    const id = fresh();
    expect(await maybeSteerSession(id, 55, 'medium')).toBe(true);
    expect(m.oweSteer).not.toHaveBeenCalled();
    expect(m.supersedeOwedSteers).toHaveBeenCalledWith(id, ['risk_steering']);
  });

  it('sideband down: held as before AND owed on the record', async () => {
    const id = fresh();
    m.sideband.isConnected.mockReturnValue(false);
    expect(await maybeSteerSession(id, 30, 'low')).toBe(false);
    expect(m.oweSteer).toHaveBeenCalledWith({
      sessionId: id,
      kind: 'risk_steering',
      steerText: steeringGuidance(30, 'low'),
      detail: { riskScore: 30, severity: 'low' },
    });
    expect(m.logInterventionAction).toHaveBeenCalledWith(id, 'risk_steering', {
      riskScore: 30,
      severity: 'low',
      delivered: false,
      reason: 'no_sideband',
    });
  });

  it('the injection THROWS with the socket open: no longer lost, it is owed and recorded as not delivered', async () => {
    const id = fresh();
    m.sideband.injectMessage.mockRejectedValue(new Error('socket is not open'));
    expect(await maybeSteerSession(id, 30, 'low')).toBe(false);
    expect(m.oweSteer).toHaveBeenCalledWith({
      sessionId: id,
      kind: 'risk_steering',
      steerText: steeringGuidance(30, 'low'),
      detail: { riskScore: 30, severity: 'low' },
    });
    expect(m.logInterventionAction).toHaveBeenCalledWith(id, 'risk_steering', {
      riskScore: 30,
      severity: 'low',
      delivered: false,
      reason: 'injection_failed',
    });
    expect(m.supersedeOwedSteers).not.toHaveBeenCalled();
  });

  it('below the steering threshold nothing is owed', async () => {
    m.sideband.isConnected.mockReturnValue(false);
    await maybeSteerSession(fresh(), 10, 'none');
    expect(m.oweSteer).not.toHaveBeenCalled();
  });
});

describe('the high safety protocol', () => {
  it('delivered: older debts are closed', async () => {
    const id = fresh();
    m.sideband.getActiveConnections.mockReturnValue([id]);
    await executeGraduatedResponse(id, 'high', 92);
    await _settleBackgroundForTests();
    expect(m.sideband.injectMessage).toHaveBeenCalledWith(id, 'system', SAFETY_PROTOCOL_GUIDANCE, false);
    expect(m.oweSteer).not.toHaveBeenCalled();
    expect(m.supersedeOwedSteers).toHaveBeenCalledWith(id, ['safety_protocol', 'risk_steering']);
  });

  it('no live connection: held as before AND owed on the record', async () => {
    const id = fresh();
    await executeGraduatedResponse(id, 'high', 92);
    await _settleBackgroundForTests();
    expect(m.oweSteer).toHaveBeenCalledWith({
      sessionId: id,
      kind: 'safety_protocol',
      steerText: SAFETY_PROTOCOL_GUIDANCE,
      detail: { riskScore: 92, severity: 'high' },
    });
  });

  it('the injection THROWS: owed, and recorded as not delivered (it used to be lost with nothing on record)', async () => {
    const id = fresh();
    m.sideband.getActiveConnections.mockReturnValue([id]);
    m.sideband.injectMessage.mockRejectedValue(new Error('socket is not open'));
    await executeGraduatedResponse(id, 'high', 92);
    await _settleBackgroundForTests();
    expect(m.oweSteer).toHaveBeenCalledWith({
      sessionId: id,
      kind: 'safety_protocol',
      steerText: SAFETY_PROTOCOL_GUIDANCE,
      detail: { riskScore: 92, severity: 'high' },
    });
    expect(m.logInterventionAction).toHaveBeenCalledWith(id, 'safety_protocol', {
      riskScore: 92,
      delivered: false,
      reason: 'injection_failed',
    });
  });
});

describe('a steer for a call this process saw FINISH is not owed (the cut turn is scored after session.closed)', () => {
  beforeEach(() => {
    m.sideband.callFinished.mockReturnValue(true);
    m.sideband.isConnected.mockReturnValue(false);
  });

  it('a risk steer: nothing stored, and the record says not applicable, call closed', async () => {
    const id = fresh();
    expect(await maybeSteerSession(id, 55, 'medium')).toBe(false);
    expect(m.oweSteer).not.toHaveBeenCalled();
    expect(m.logInterventionAction).toHaveBeenCalledWith(id, 'risk_steering', {
      riskScore: 55,
      severity: 'medium',
      delivered: false,
      reason: 'not_applicable_call_closed',
    });
  });

  it('the high protocol: nothing stored, recorded as not applicable', async () => {
    const id = fresh();
    await executeGraduatedResponse(id, 'high', 92);
    await _settleBackgroundForTests();
    expect(m.oweSteer).not.toHaveBeenCalled();
    expect(m.logInterventionAction).toHaveBeenCalledWith(id, 'safety_protocol', {
      riskScore: 92,
      delivered: false,
      reason: 'not_applicable_call_closed',
    });
  });

  it('the high protocol whose injection throws into the closing socket: not owed either', async () => {
    const id = fresh();
    m.sideband.getActiveConnections.mockReturnValue([id]);
    m.sideband.injectMessage.mockRejectedValue(new Error('socket is not open'));
    await executeGraduatedResponse(id, 'high', 92);
    await _settleBackgroundForTests();
    expect(m.oweSteer).not.toHaveBeenCalled();
    expect(m.logInterventionAction).toHaveBeenCalledWith(id, 'safety_protocol', {
      riskScore: 92,
      delivered: false,
      reason: 'not_applicable_call_closed',
    });
  });

  it('the ladder requirement: nothing stored, recorded as not applicable', async () => {
    const id = fresh();
    m.sideband.tryInject.mockResolvedValue(false);
    await maybeRequireRiskCheck(id, 60, 'medium', 'realtime');
    expect(m.oweSteer).not.toHaveBeenCalled();
    expect(m.logInterventionAction).toHaveBeenCalledWith(
      id,
      'risk_steering',
      expect.objectContaining({
        trigger: 'risk_check_required',
        delivered: false,
        reason: 'not_applicable_call_closed',
      }),
    );
  });

  it('a sideband manager that cannot say (an older build, a mock): owed as before', async () => {
    const id = fresh();
    m.sideband.callFinished.mockImplementation(() => {
      throw new Error('boom');
    });
    await maybeSteerSession(id, 55, 'medium');
    expect(m.oweSteer).toHaveBeenCalledTimes(1);
  });
});

describe('delivering what is owed when a sideband opens', () => {
  const row = (kind: string, detail: Record<string, unknown> = {}) => ({
    owed_id: '1',
    session_id: 's',
    kind,
    steer_text: 't',
    detail,
    attempts: 0,
    requested_at: new Date(),
    age_ms: 1000,
  });

  describe('MEMORY FIRST: the held copy goes at once, the database is not in front of it', () => {
    const hold = async (id: string) => {
      m.sideband.isConnected.mockReturnValue(false);
      await maybeSteerSession(id, 55, 'medium');
      m.sideband.isConnected.mockReturnValue(true);
      m.logInterventionAction.mockClear();
    };

    it('the database does not answer: the held steer is injected anyway, immediately', async () => {
      const id = fresh();
      await hold(id);
      // The stored record never answers (the database is down or slow).
      m.closeOwedAfterMemoryDelivery.mockReturnValue(new Promise(() => undefined));
      m.deliverOwedSteers.mockReturnValue(new Promise(() => undefined));
      void deliverPendingSteer(id, 'socket_ready');
      await vi.waitFor(() => expect(m.sideband.tryInject).toHaveBeenCalledTimes(1));
      expect(m.sideband.tryInject).toHaveBeenCalledWith(
        id,
        'system',
        expect.stringContaining(steeringGuidance(55, 'medium')),
        false,
      );
      await vi.waitFor(() =>
        expect(m.logInterventionAction).toHaveBeenCalledWith(
          id,
          'risk_steering',
          expect.objectContaining({ delivered: true, deliveredOn: 'socket_ready' }),
        ),
      );
      expect(m.deliverOwedSteers).not.toHaveBeenCalled();
    });

    it('review (minor): a sweep delivery STUCK on the database does not delay the held copy of a later attach', async () => {
      const id = fresh();
      // A sweep delivery is under way and its stored read never answers.
      m.deliverOwedSteers.mockReturnValue(new Promise(() => undefined));
      void deliverPendingSteer(id, 'sweep');
      await vi.waitFor(() => expect(m.deliverOwedSteers).toHaveBeenCalledTimes(1));
      expect(m.sideband.tryInject).not.toHaveBeenCalled();
      // A turn earns a steer while the sideband is down; then it attaches.
      await hold(id);
      void deliverPendingSteer(id, 'reconnect');
      await vi.waitFor(() => expect(m.sideband.tryInject).toHaveBeenCalledTimes(1));
      expect(m.sideband.tryInject).toHaveBeenCalledWith(
        id,
        'system',
        expect.stringContaining(steeringGuidance(55, 'medium')),
        false,
      );
      await vi.waitFor(() =>
        expect(m.logInterventionAction).toHaveBeenCalledWith(
          id,
          'risk_steering',
          expect.objectContaining({ delivered: true, deliveredOn: 'reconnect' }),
        ),
      );
      // The stored part of the attach is still queued behind the sweep: one stored delivery at a time.
      expect(m.deliverOwedSteers).toHaveBeenCalledTimes(1);
    });

    it('review (minor): the stored delivery is told which debt the held copy already covered', async () => {
      const id = fresh();
      await hold(id);
      m.closeOwedAfterMemoryDelivery.mockResolvedValue(undefined);
      let said: unknown[] = [];
      m.deliverOwedSteers.mockImplementation(
        async (_id: string, _t: string, opts: { sentFromMemory: (r: unknown) => boolean }) => {
          const at = (ms: number) => new Date(Date.now() + ms);
          said = [
            // The same debt (asked for when the copy was held).
            opts.sentFromMemory({ kind: 'risk_steering', requested_at: at(-500) }),
            // A NEWER request of the kind is a new debt.
            opts.sentFromMemory({ kind: 'risk_steering', requested_at: at(60_000) }),
            // A higher debt is not covered by an ordinary steer; the ladder requirement never is.
            opts.sentFromMemory({ kind: 'safety_protocol', requested_at: at(-500) }),
            opts.sentFromMemory({ kind: 'risk_check_required', requested_at: at(-500) }),
          ];
          return { delivered: [], stillOwed: [], hadRows: false };
        },
      );
      await deliverPendingSteer(id, 'socket_ready');
      expect(said).toEqual([true, false, false, false]);
    });

    it('the injection comes BEFORE anything is asked of the stored record', async () => {
      const id = fresh();
      await hold(id);
      const order: string[] = [];
      m.sideband.tryInject.mockImplementation(async () => (order.push('inject'), true));
      m.closeOwedAfterMemoryDelivery.mockImplementation(async () => void order.push('close-stored'));
      m.deliverOwedSteers.mockImplementation(async () => {
        order.push('stored');
        return { delivered: [], stillOwed: [], hadRows: false };
      });
      expect(await deliverPendingSteer(id, 'reconnect')).toBe(true);
      expect(order).toEqual(['inject', 'close-stored', 'stored']);
    });

    it('the stored row of the steer just sent is closed, so it is not sent a second time', async () => {
      const id = fresh();
      await hold(id);
      m.deliverOwedSteers.mockResolvedValue({ delivered: [], stillOwed: [], hadRows: false });
      expect(await deliverPendingSteer(id, 'reconnect')).toBe(true);
      expect(m.closeOwedAfterMemoryDelivery).toHaveBeenCalledWith(id, 'risk_steering');
      expect(m.sideband.tryInject).toHaveBeenCalledTimes(1);
      // The held copy is gone: a later call sends nothing from memory.
      expect(await deliverPendingSteer(id, 'sweep')).toBe(false);
      expect(m.sideband.tryInject).toHaveBeenCalledTimes(1);
      expect(m.closeOwedAfterMemoryDelivery).toHaveBeenCalledTimes(1);
    });

    it('a held protocol closes the stored protocol row', async () => {
      const id = fresh();
      await executeGraduatedResponse(id, 'high', 92);
      await _settleBackgroundForTests();
      m.deliverOwedSteers.mockResolvedValue({ delivered: [], stillOwed: [], hadRows: false });
      expect(await deliverPendingSteer(id, 'socket_ready')).toBe(true);
      expect(m.sideband.tryInject).toHaveBeenCalledWith(id, 'system', SAFETY_PROTOCOL_GUIDANCE, false);
      expect(m.closeOwedAfterMemoryDelivery).toHaveBeenCalledWith(id, 'safety_protocol');
    });

    it('the held copy does NOT go through: its stored row is left open and the stored record delivers it', async () => {
      const id = fresh();
      await hold(id);
      m.sideband.tryInject.mockResolvedValue(false);
      m.deliverOwedSteers.mockResolvedValue({ delivered: [row('risk_steering')], stillOwed: [], hadRows: true });
      expect(await deliverPendingSteer(id, 'reconnect')).toBe(true);
      expect(m.closeOwedAfterMemoryDelivery).not.toHaveBeenCalled();
      expect(m.deliverOwedSteers).toHaveBeenCalledWith(id, 'reconnect', expect.anything());
    });

    it('nothing held here (another instance owed it): the stored record alone delivers', async () => {
      const id = fresh();
      m.deliverOwedSteers.mockResolvedValue({ delivered: [row('safety_protocol')], stillOwed: [], hadRows: true });
      expect(await deliverPendingSteer(id, 'reconnect')).toBe(true);
      expect(m.sideband.tryInject).not.toHaveBeenCalled();
      expect(m.closeOwedAfterMemoryDelivery).not.toHaveBeenCalled();
    });

    it('an attach and the sweep at the same moment: one after the other, the held copy sent once', async () => {
      const id = fresh();
      await hold(id);
      let running = 0;
      let overlapped = false;
      m.deliverOwedSteers.mockImplementation(async () => {
        running += 1;
        if (running > 1) overlapped = true;
        await new Promise((r) => setTimeout(r, 5));
        running -= 1;
        return { delivered: [], stillOwed: [], hadRows: false };
      });
      const [a, b] = await Promise.all([deliverPendingSteer(id, 'reconnect'), deliverPendingSteer(id, 'sweep')]);
      expect([a, b]).toEqual([true, false]);
      expect(m.sideband.tryInject).toHaveBeenCalledTimes(1);
      expect(overlapped).toBe(false);
    });
  });

  it('a late steer starts the steering cooldown, as a steer sent on time does', async () => {
    const id = fresh();
    m.deliverOwedSteers.mockResolvedValue({ delivered: [row('safety_protocol')], stillOwed: [], hadRows: true });
    await deliverPendingSteer(id, 'reconnect');
    expect(shouldSteer(id, 50)).toBe(false);
  });

  it('a late ladder requirement starts its 5-minute window THEN, not when it was first tried', async () => {
    const id = fresh();
    m.sideband.tryInject.mockResolvedValue(false);
    await maybeRequireRiskCheck(id, 60, 'medium', 'realtime');
    m.sideband.tryInject.mockResolvedValue(true);
    m.deliverOwedSteers.mockResolvedValue({ delivered: [row('risk_check_required')], stillOwed: [], hadRows: true });
    expect(await deliverPendingSteer(id, 'reconnect')).toBe(false);
    m.sideband.tryInject.mockClear();
    await maybeRequireRiskCheck(id, 60, 'medium', 'realtime');
    expect(m.sideband.tryInject).not.toHaveBeenCalled();
  });

  it('the ladder requirement is not sent into a ladder that has moved on (one step stops it with enforcement off)', async () => {
    const id = fresh();
    let stillOwed: (() => Promise<boolean>) | undefined;
    m.deliverOwedSteers.mockImplementation(
      async (_id: string, _t: string, opts: { ladderStillOwed: () => Promise<boolean> }) => {
        stillOwed = opts.ladderStillOwed;
        return { delivered: [], stillOwed: [], hadRows: true };
      },
    );
    await deliverPendingSteer(id, 'reconnect');
    m.getRiskCheckSteps.mockResolvedValue([]);
    expect(await stillOwed?.()).toBe(true);
    m.getRiskCheckSteps.mockResolvedValue([{ step: 'ideation', risk_band: 'high' }]);
    expect(await stillOwed?.()).toBe(false);
  });

  it('no store (migration 154 not applied): the held copy is delivered exactly as before', async () => {
    const id = fresh();
    m.sideband.isConnected.mockReturnValue(false);
    await maybeSteerSession(id, 55, 'medium');
    m.logInterventionAction.mockClear();
    m.deliverOwedSteers.mockResolvedValue('unavailable');
    expect(await deliverPendingSteer(id)).toBe(true);
    expect(m.sideband.tryInject).toHaveBeenCalledTimes(1);
    expect(m.sideband.tryInject.mock.calls[0].slice(0, 2)).toEqual([id, 'system']);
    expect(m.logInterventionAction).toHaveBeenCalledWith(
      id,
      'risk_steering',
      expect.objectContaining({ delivered: true, deliveredOn: 'socket_ready' }),
    );
  });

  it('a stored record with no row for this session (its write was lost): the held copy still goes', async () => {
    const id = fresh();
    m.sideband.isConnected.mockReturnValue(false);
    await maybeSteerSession(id, 55, 'medium');
    m.deliverOwedSteers.mockResolvedValue({ delivered: [], stillOwed: [], hadRows: false });
    expect(await deliverPendingSteer(id)).toBe(true);
    expect(m.sideband.tryInject).toHaveBeenCalledTimes(1);
  });

  it('the requirement text is the one the pipeline composed', () => {
    expect(RISK_CHECK_REQUIRED_GUIDANCE).toContain('begin the ladder');
  });
});

// Audit 484 recount 3, path 16 (row 18 residual 4): the stored row of a debt
// is written in the background and can fail. A steer whose injection THREW,
// and the ladder requirement, had no other copy: in a database outage they
// were gone. Each now has a copy in this process, as a steer held for a
// socket that was not open always had.
describe('a memory copy for the debts that had none', () => {
  const ladderRow = () => ({
    owed_id: '9',
    session_id: 's',
    kind: 'risk_check_required',
    steer_text: 't',
    detail: {},
    attempts: 0,
    requested_at: new Date(),
    age_ms: 0,
  });
  const noStore = () => m.deliverOwedSteers.mockResolvedValue('unavailable');
  const texts = () => m.sideband.tryInject.mock.calls.map((c) => c[2] as string);

  it('a risk steer whose injection threw: held here, and delivered from here when the store has nothing', async () => {
    const id = fresh();
    m.sideband.injectMessage.mockRejectedValue(new Error('socket is not open'));
    expect(await maybeSteerSession(id, 55, 'medium')).toBe(false);
    // Owed on the record as before, with the same facts.
    expect(m.oweSteer).toHaveBeenCalledTimes(1);
    expect(m.oweSteer.mock.calls[0][0]).toMatchObject({ sessionId: id, kind: 'risk_steering' });
    expect(sessionsWithHeldSteer()).toContain(id);
    // The stored row never landed (database outage): the sweep still delivers.
    noStore();
    expect(await deliverPendingSteer(id, 'sweep')).toBe(true);
    expect(m.sideband.tryInject).toHaveBeenCalledTimes(1);
    expect(m.sideband.tryInject.mock.calls[0]).toEqual([id, 'system', m.oweSteer.mock.calls[0][0].steerText, false]);
    expect(sessionsWithHeldSteer()).not.toContain(id);
  });

  it('the safety protocol whose injection threw: the same, at the protocol rank', async () => {
    const id = fresh();
    m.sideband.getActiveConnections.mockReturnValue([id]);
    m.sideband.injectMessage.mockRejectedValue(new Error('socket is not open'));
    await executeGraduatedResponse(id, 'high', 92);
    await _settleBackgroundForTests();
    const owed = m.oweSteer.mock.calls.map((c) => c[0]).find((o) => o.kind === 'safety_protocol');
    expect(owed).toMatchObject({ sessionId: id, steerText: SAFETY_PROTOCOL_GUIDANCE });
    expect(sessionsWithHeldSteer()).toContain(id);
    noStore();
    expect(await deliverPendingSteer(id, 'sweep')).toBe(true);
    expect(texts()).toContain(SAFETY_PROTOCOL_GUIDANCE);
    expect(m.logInterventionAction).toHaveBeenCalledWith(
      id,
      'safety_protocol',
      expect.objectContaining({ delivered: true, deliveredOn: 'sweep' }),
    );
  });

  // Review of PR 197, bound (i): the stored row was superseded, the copy was not.
  // With #196 (harness wave 4, audit row 16): a pass that resumes the response
  // asks this process what became of the protocol.
  it('the protocol whose injection threw reads as HELD (owed), not as absent and not as delivered; then as delivered, once', async () => {
    const { highRiskResponseMade } = await import('./highRiskResponseRecord.js');
    const id = fresh();
    m.sideband.getActiveConnections.mockReturnValue([id]);
    m.sideband.injectMessage.mockRejectedValueOnce(new Error('socket is not open'));
    await executeGraduatedResponse(id, 'high', 92);
    await _settleBackgroundForTests();
    expect(highRiskResponseMade(id, 0)).toMatchObject({ steer: true, steerSent: false });
    await deliverPendingSteer(id, 'sweep');
    expect(highRiskResponseMade(id, 0)).toMatchObject({ steerSent: true });
    await deliverPendingSteer(id, 'sweep');
    expect(m.sideband.tryInject).toHaveBeenCalledTimes(1);
  });

  it('a resumed pass that injects the protocol itself clears the held copy: the sweep sends no second one', async () => {
    const { resumeSafetyProtocolSteer } = await import('./crisisIntervention.service.js');
    const id = fresh();
    m.sideband.getActiveConnections.mockReturnValue([id]);
    m.sideband.injectMessage.mockRejectedValueOnce(new Error('socket is not open'));
    await executeGraduatedResponse(id, 'high', 92);
    await _settleBackgroundForTests();
    expect(await resumeSafetyProtocolSteer(id, 92, null, new Date(Date.now() - 20_000))).toBe('sent');
    expect(sessionsWithHeldSteer()).not.toContain(id);
    await deliverPendingSteer(id, 'sweep');
    expect(m.sideband.tryInject).not.toHaveBeenCalled();
  });

  it('a late request for the same steer does not move the held copy back in time: its stored row is still the same debt', async () => {
    const { resumeSafetyProtocolSteer } = await import('./crisisIntervention.service.js');
    const id = fresh();
    m.sideband.getActiveConnections.mockReturnValue([id]);
    m.sideband.injectMessage.mockRejectedValue(new Error('socket is not open'));
    await executeGraduatedResponse(id, 'high', 92);
    await _settleBackgroundForTests();
    const askedFirst = new Date();
    const turnAt = new Date(Date.now() - 40_000);
    expect(await resumeSafetyProtocolSteer(id, 92, null, turnAt)).toBe('failed');
    expect(m.oweSteer.mock.calls.at(-1)![0]).toMatchObject({ kind: 'safety_protocol', askedAt: turnAt });
    await deliverPendingSteer(id, 'sweep');
    const { sentFromMemory } = m.deliverOwedSteers.mock.calls.at(-1)![2];
    expect(sentFromMemory({ kind: 'safety_protocol', requested_at: askedFirst })).toBe(true);
  });

  it('a protocol for a call this process saw finish is not held as owed', async () => {
    const { highRiskResponseMade } = await import('./highRiskResponseRecord.js');
    const id = fresh();
    m.sideband.callFinished.mockReturnValue(true);
    m.sideband.getActiveConnections.mockReturnValue([id]);
    m.sideband.injectMessage.mockRejectedValue(new Error('closing'));
    await executeGraduatedResponse(id, 'high', 92);
    await _settleBackgroundForTests();
    expect(highRiskResponseMade(id, 0)).toMatchObject({ steer: false, steerSent: false });
    expect(sessionsWithHeldSteer()).not.toContain(id);
  });

  it('a NEWER steer of the same rank that reached the model clears the copy: the old text is not sent after it', async () => {
    const id = fresh();
    m.sideband.injectMessage.mockRejectedValueOnce(new Error('socket is not open'));
    await maybeSteerSession(id, 55, 'medium');
    expect(sessionsWithHeldSteer()).toContain(id);
    m.sideband.injectMessage.mockResolvedValue(true);
    m.sideband.getActiveConnections.mockReturnValue([id]);
    await executeGraduatedResponse(id, 'high', 92);
    await _settleBackgroundForTests();
    expect(sessionsWithHeldSteer()).not.toContain(id);
    noStore();
    await deliverPendingSteer(id, 'sweep');
    expect(m.sideband.tryInject).not.toHaveBeenCalled();
  });

  it('a copy whose own send was under way when the newer steer landed is not put back', async () => {
    const id = fresh();
    m.sideband.injectMessage.mockRejectedValueOnce(new Error('socket is not open'));
    await maybeSteerSession(id, 55, 'medium');
    noStore();
    m.sideband.getActiveConnections.mockReturnValue([id]);
    m.sideband.injectMessage.mockResolvedValue(true);
    m.sideband.tryInject.mockImplementation(async () => {
      await executeGraduatedResponse(id, 'high', 92);
      return false;
    });
    await deliverPendingSteer(id, 'sweep');
    await _settleBackgroundForTests();
    expect(sessionsWithHeldSteer()).not.toContain(id);
  });

  it('a held copy that cannot be sent is KEPT and tried again (it used to be dropped after one attempt)', async () => {
    const id = fresh();
    m.sideband.isConnected.mockReturnValue(false);
    await maybeSteerSession(id, 55, 'medium');
    m.sideband.isConnected.mockReturnValue(true);
    noStore();
    m.logInterventionAction.mockClear();
    m.sideband.tryInject.mockResolvedValue(false);
    expect(await deliverPendingSteer(id, 'sweep')).toBe(false);
    expect(await deliverPendingSteer(id, 'sweep')).toBe(false);
    expect(sessionsWithHeldSteer()).toContain(id);
    // The failure is on record once, not once per sweep.
    expect(m.logInterventionAction.mock.calls.filter((c) => c[2].delivered === false)).toHaveLength(1);
    m.sideband.tryInject.mockResolvedValue(true);
    expect(await deliverPendingSteer(id, 'sweep')).toBe(true);
    expect(sessionsWithHeldSteer()).not.toContain(id);
    expect(m.logInterventionAction).toHaveBeenCalledWith(
      id,
      'risk_steering',
      expect.objectContaining({ delivered: true, deliveredOn: 'sweep' }),
    );
  });

  describe('the ladder requirement', () => {
    const oweLadder = async (id: string) => {
      m.sideband.tryInject.mockResolvedValue(false);
      await maybeRequireRiskCheck(id, 60, 'medium', 'realtime');
      m.sideband.tryInject.mockClear();
      m.sideband.tryInject.mockResolvedValue(true);
      m.logInterventionAction.mockClear();
    };

    it('not injected: owed on the record AND held here', async () => {
      const id = fresh();
      await oweLadder(id);
      expect(m.oweSteer).toHaveBeenCalledWith(expect.objectContaining({ sessionId: id, kind: 'risk_check_required' }));
      expect(sessionsWithHeldSteer()).toContain(id);
    });

    it('the store has no row for it (its write was lost, or the store is not there): sent from the held copy', async () => {
      for (const store of ['unavailable', { delivered: [], stillOwed: [], hadRows: false }] as const) {
        const id = fresh();
        await oweLadder(id);
        m.deliverOwedSteers.mockResolvedValue(store);
        await deliverPendingSteer(id, 'sweep');
        expect(m.sideband.tryInject).toHaveBeenCalledTimes(1);
        expect(m.sideband.tryInject.mock.calls[0]).toEqual([
          id,
          'system',
          m.oweSteer.mock.calls.at(-1)![0].steerText,
          false,
        ]);
        expect(m.logInterventionAction).toHaveBeenCalledWith(
          id,
          'risk_steering',
          expect.objectContaining({ trigger: 'risk_check_required', delivered: true, deliveredOn: 'sweep' }),
        );
        // A row that landed late is the same debt: closed, not sent again.
        expect(m.closeOwedLadderAfterMemoryDelivery).toHaveBeenCalledWith(id);
        expect(sessionsWithHeldSteer()).not.toContain(id);
        // Its window started when it was injected: not asked again inside it.
        m.sideband.tryInject.mockClear();
        await maybeRequireRiskCheck(id, 60, 'medium', 'realtime');
        expect(m.sideband.tryInject).not.toHaveBeenCalled();
      }
    });

    it('the store HAS the row: the row is what is delivered, the held copy is never sent on top of it', async () => {
      const id = fresh();
      await oweLadder(id);
      m.deliverOwedSteers.mockResolvedValue({ delivered: [ladderRow()], stillOwed: [], hadRows: true });
      await deliverPendingSteer(id, 'sweep');
      expect(m.sideband.tryInject).not.toHaveBeenCalled();
      expect(m.closeOwedLadderAfterMemoryDelivery).not.toHaveBeenCalled();
      expect(sessionsWithHeldSteer()).not.toContain(id);
    });

    it('the store still owes the row (this instance could not send it): the held copy is not sent either, and is kept', async () => {
      const id = fresh();
      await oweLadder(id);
      m.deliverOwedSteers.mockResolvedValue({ delivered: [], stillOwed: [ladderRow()], hadRows: true });
      await deliverPendingSteer(id, 'sweep');
      expect(m.sideband.tryInject).not.toHaveBeenCalled();
      expect(sessionsWithHeldSteer()).toContain(id);
    });

    it('the ladder has moved on since: the held copy is dropped, not sent', async () => {
      const id = fresh();
      await oweLadder(id);
      m.getRiskCheckSteps.mockResolvedValue([{ step: 'ideation', risk_band: 'high' }]);
      noStore();
      await deliverPendingSteer(id, 'sweep');
      expect(m.sideband.tryInject).not.toHaveBeenCalled();
      expect(sessionsWithHeldSteer()).not.toContain(id);
    });

    it('no open sideband here, or an injection that fails: kept for the next attempt', async () => {
      const id = fresh();
      await oweLadder(id);
      noStore();
      m.sideband.isConnected.mockReturnValue(false);
      await deliverPendingSteer(id, 'sweep');
      expect(m.sideband.tryInject).not.toHaveBeenCalled();
      expect(sessionsWithHeldSteer()).toContain(id);
      m.sideband.isConnected.mockReturnValue(true);
      m.sideband.tryInject.mockResolvedValue(false);
      await deliverPendingSteer(id, 'sweep');
      expect(sessionsWithHeldSteer()).toContain(id);
      m.sideband.tryInject.mockResolvedValue(true);
      await deliverPendingSteer(id, 'sweep');
      expect(sessionsWithHeldSteer()).not.toContain(id);
    });

    it('the session is cleaned up: no copy is left behind', async () => {
      const id = fresh();
      await oweLadder(id);
      const before = _pendingLadderCountForTests();
      clearSteeringState(id);
      expect(_pendingLadderCountForTests()).toBe(before - 1);
      expect(sessionsWithHeldSteer()).not.toContain(id);
    });
  });
});

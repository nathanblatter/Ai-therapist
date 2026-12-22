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
  sideband: {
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

  it('the stored record is the authority: the held copy is not sent a second time', async () => {
    const id = fresh();
    m.sideband.isConnected.mockReturnValue(false);
    await maybeSteerSession(id, 55, 'medium');
    m.sideband.isConnected.mockReturnValue(true);
    m.deliverOwedSteers.mockResolvedValue({ delivered: [row('risk_steering')], stillOwed: [], hadRows: true });
    expect(await deliverPendingSteer(id, 'reconnect')).toBe(true);
    expect(m.deliverOwedSteers).toHaveBeenCalledWith(id, 'reconnect', expect.anything());
    expect(m.sideband.tryInject).not.toHaveBeenCalled();
    // And the held copy is gone: a later call with no stored row sends nothing.
    m.deliverOwedSteers.mockResolvedValue({ delivered: [], stillOwed: [], hadRows: false });
    expect(await deliverPendingSteer(id, 'sweep')).toBe(false);
    expect(m.sideband.tryInject).not.toHaveBeenCalled();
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

// Unknown is not safe (harness PRD S2, audit row 19): a risk-ladder
// requirement that did not reach the model, or could not be evaluated, is
// recorded as an integrity event. What the function returns and writes besides
// is what it always did. Harness of crisisIntervention.riskCheck.test.ts.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const m = vi.hoisted(() => ({
  logInterventionAction: vi.fn(),
  sessionHasRiskCheck: vi.fn(),
  getSystemConfig: vi.fn(),
  noteIntegrityEvent: vi.fn(),
  sideband: {
    getActiveConnections: vi.fn(() => [] as string[]),
    isConnected: vi.fn(() => false),
    injectMessage: vi.fn(),
    tryInject: vi.fn(),
  },
}));

vi.mock('../config/db.js', () => ({ pool: { query: vi.fn() } }));
vi.mock('./crisisDetection.service.js', () => ({ logInterventionAction: m.logInterventionAction }));
vi.mock('./crisisAlert.service.js', () => ({ sendCrisisAlert: vi.fn() }));
vi.mock('./sidebandManager.service.js', () => ({ sidebandManager: m.sideband }));
vi.mock('./sessionIntegrity.service.js', () => ({ noteIntegrityEvent: m.noteIntegrityEvent }));
vi.mock('../utils/sessionHelpers.js', () => ({ getSystemConfig: m.getSystemConfig }));
vi.mock('../db/index.js', () => ({
  sessionHasRiskCheck: m.sessionHasRiskCheck,
  isSandboxAccountSession: vi.fn(async () => false),
  getSessionAccessInfo: vi.fn(),
  getTherapistIdsForClient: vi.fn(async () => []),
  getCaseworkerIdsForClient: vi.fn(async () => []),
}));

const { maybeRequireRiskCheck, chatRiskCheckRequiredGuidance } = await import('./crisisIntervention.service.js');

let n = 0;
const fresh = () => `sess_rcu_${++n}`;

beforeEach(() => {
  vi.clearAllMocks();
  (global as unknown as { io: unknown }).io = undefined;
  m.getSystemConfig.mockResolvedValue({});
  m.sessionHasRiskCheck.mockResolvedValue(false);
  m.sideband.tryInject.mockResolvedValue(true);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('the requirement is delivered', () => {
  it('voice: no integrity event', async () => {
    const id = fresh();
    expect(await maybeRequireRiskCheck(id, 60, 'medium', 'realtime')).toBeNull();
    expect(m.logInterventionAction).toHaveBeenCalledWith(
      id,
      'risk_steering',
      expect.objectContaining({ delivered: true }),
    );
    expect(m.noteIntegrityEvent).not.toHaveBeenCalled();
  });

  it('chat: no integrity event', async () => {
    expect(await maybeRequireRiskCheck(fresh(), 60, 'medium', 'chat')).toBe(chatRiskCheckRequiredGuidance());
    expect(m.noteIntegrityEvent).not.toHaveBeenCalled();
  });

  it('below the threshold nothing is required and nothing is recorded', async () => {
    expect(await maybeRequireRiskCheck(fresh(), 10, 'none', 'realtime')).toBeNull();
    expect(m.noteIntegrityEvent).not.toHaveBeenCalled();
  });
});

describe('the injection fails (voice)', () => {
  it('is still logged delivered:false as before, and recorded as an integrity event', async () => {
    m.sideband.tryInject.mockResolvedValue(false);
    const id = fresh();
    expect(await maybeRequireRiskCheck(id, 80, 'high', 'realtime')).toBeNull();
    expect(m.logInterventionAction).toHaveBeenCalledWith(
      id,
      'risk_steering',
      expect.objectContaining({ delivered: false, trigger: 'risk_check_required' }),
    );
    expect(m.noteIntegrityEvent).toHaveBeenCalledTimes(1);
    expect(m.noteIntegrityEvent).toHaveBeenCalledWith({
      sessionId: id,
      kind: 'risk_check_undelivered',
      reason: 'injection_failed',
      detail: { channel: 'realtime', severity: 'high' },
    });
  });
});

describe('the requirement cannot be evaluated (a database error)', () => {
  it.each(['realtime', 'chat'] as const)('%s: returns null as before, and records it', async (channel) => {
    m.sessionHasRiskCheck.mockRejectedValue(new Error('db down'));
    const id = fresh();
    expect(await maybeRequireRiskCheck(id, 80, 'high', channel)).toBeNull();
    expect(m.sideband.tryInject).not.toHaveBeenCalled();
    expect(m.noteIntegrityEvent).toHaveBeenCalledWith({
      sessionId: id,
      kind: 'risk_check_undelivered',
      reason: 'requirement_error',
      detail: { channel, severity: 'high' },
    });
  });
});

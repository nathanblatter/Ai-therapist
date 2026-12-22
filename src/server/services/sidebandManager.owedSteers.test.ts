// Harness PRD row 18 (ai-therapist-494), on the sideband itself: every attach
// (the opening one, a reconnect, a re-attach after a restart) beats for the
// session and delivers what it is owed; the gap watch ends an unmonitored
// session through the existing fail-closed path.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const m = vi.hoisted(() => ({
  deliverPendingSteer: vi.fn(),
  noteSidebandAttached: vi.fn(),
  sendCrisisAlert: vi.fn(),
}));
const { WS_OPEN, fakeWs } = vi.hoisted(() => ({
  WS_OPEN: 1,
  fakeWs: () => ({ on: vi.fn(), send: vi.fn(), ping: vi.fn(), close: vi.fn(), readyState: 1 }),
}));

vi.mock('ws', () => {
  const ctor = vi.fn(function () {
    return fakeWs();
  });
  (ctor as unknown as { OPEN: number }).OPEN = WS_OPEN;
  return { default: ctor };
});
vi.mock('../config/db.js', () => ({ pool: { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) } }));
vi.mock('../db/index.js', () => ({ getSessionOfferedToolNames: vi.fn(async () => null) }));
vi.mock('../db/liveUsage.queries.js', () => ({ recordLiveUsage: vi.fn() }));
vi.mock('./crisisPipeline.service.js', () => ({ runCrisisPipeline: vi.fn() }));
vi.mock('./toolRegistry.service.js', () => ({
  toolRegistry: { executeTool: vi.fn(), getEnabledToolDefinitions: vi.fn(async () => []) },
}));
vi.mock('../utils/adminBroadcast.js', () => ({ broadcastAdminEventForSession: vi.fn(async () => undefined) }));
vi.mock('../utils/safetyIdentifier.js', () => ({ safetyIdentifierForSession: vi.fn() }));
vi.mock('../utils/sessionHelpers.js', () => ({ getSystemConfig: vi.fn(async () => ({})), getActiveModality: vi.fn() }));
vi.mock('./crisisDetection.service.js', () => ({ logInterventionAction: vi.fn(async () => undefined) }));
vi.mock('./crisisAlert.service.js', () => ({ sendCrisisAlert: m.sendCrisisAlert }));
vi.mock('./crisisPaging.service.js', () => ({ pageVendorTermination: vi.fn() }));
vi.mock('./sessionIntegrity.service.js', () => ({ noteIntegrityEvent: vi.fn() }));
vi.mock('./crisisIntervention.service.js', () => ({ deliverPendingSteer: m.deliverPendingSteer }));
vi.mock('./sidebandGapWatch.service.js', () => ({ noteSidebandAttached: m.noteSidebandAttached }));

import { sidebandManager } from './sidebandManager.service.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sb = sidebandManager as any;
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
};

async function open(sessionId: string, initialAttach: boolean): Promise<void> {
  await sidebandManager.connect(sessionId, `live_${sessionId}`, 'sk-test', {
    model: 'gpt-live',
    backendModel: 'gpt-backend',
    initialAttach,
  });
  await sb.handleOpen(sessionId, `live_${sessionId}`);
  await flush();
}

beforeEach(() => {
  vi.clearAllMocks();
  m.deliverPendingSteer.mockResolvedValue(false);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('a sideband that opens', () => {
  it('the opening attach: beats, and delivers whatever was held before the socket was ready', async () => {
    await open('s-owed-opening', true);
    expect(m.noteSidebandAttached).toHaveBeenCalledWith('s-owed-opening');
    expect(m.deliverPendingSteer.mock.calls).toEqual([['s-owed-opening', 'socket_ready']]);
  });

  it('a reconnect, or a re-attach by a process that never saw the call: delivers what is owed, marked as late', async () => {
    await open('s-owed-rejoin', false);
    expect(m.noteSidebandAttached).toHaveBeenCalledWith('s-owed-rejoin');
    expect(m.deliverPendingSteer.mock.calls).toEqual([['s-owed-rejoin', 'reconnect']]);
  });

  it('a delivery that throws does not fail the attach', async () => {
    m.deliverPendingSteer.mockRejectedValue(new Error('db down'));
    await expect(open('s-owed-throw', false)).resolves.toBeUndefined();
    expect(sidebandManager.isConnected('s-owed-throw')).toBe(true);
  });
});

describe('ending a session the gap watch declared unmonitored', () => {
  it('is the existing fail-closed path, with the reason given, and hands back what became of it', async () => {
    const outcome = { result: 'failed', page: 'delivered', failure: 'end_failed' };
    const failClosed = vi.spyOn(sb, 'failClosedUnmonitored').mockResolvedValue(outcome);
    expect(await sidebandManager.endUnmonitoredSession('s-unmonitored', 'no monitoring connection for 41 s')).toBe(
      outcome,
    );
    expect(failClosed.mock.calls).toEqual([['s-unmonitored', 'no monitoring connection for 41 s', {}]]);
    // The retry of an ending whose page was delivered asks for no second page.
    await sidebandManager.endUnmonitoredSession('s-unmonitored', 'again', { skipPage: true });
    expect(failClosed.mock.calls[1]).toEqual(['s-unmonitored', 'again', { skipPage: true }]);
    failClosed.mockRestore();
  });
});

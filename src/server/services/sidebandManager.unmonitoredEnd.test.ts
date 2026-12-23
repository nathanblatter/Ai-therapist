// Audit 484 recount 3, path 5 (row 18 residual 1): the fail-closed ending of
// an unmonitored voice session says what BECAME of it. Until now it returned
// nothing and swallowed a failed status read, a failed page and a failed
// ending, so its callers recorded "ended, on-call paged" for a call that was
// still running, and nothing tried again.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const m = vi.hoisted(() => ({
  getSessionAccessInfo: vi.fn(),
  sendCrisisAlert: vi.fn(),
  serverEndSession: vi.fn(),
  broadcast: vi.fn(async (..._args: unknown[]) => undefined),
  noteIntegrityEvent: vi.fn(),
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
const unknownEvent = vi.hoisted(() =>
  vi.fn(async (_id: string, _detail: Record<string, unknown>, _reason: string) => true),
);
vi.mock('../db/harnessState.queries.js', () => ({
  sessionParticipation: async () => 'participant',
  insertStateUnknownEvent: unknownEvent,
}));
vi.mock('../utils/pagerBlankedProcess.js', () => ({ isPagerBlankedHarnessProcess: () => false }));
vi.mock('../db/index.js', () => ({
  getSessionOfferedToolNames: vi.fn(async () => null),
  getSessionAccessInfo: m.getSessionAccessInfo,
}));
vi.mock('../db/liveUsage.queries.js', () => ({ recordLiveUsage: vi.fn() }));
vi.mock('./crisisPipeline.service.js', () => ({ runCrisisPipeline: vi.fn() }));
vi.mock('./toolRegistry.service.js', () => ({
  toolRegistry: { executeTool: vi.fn(), getEnabledToolDefinitions: vi.fn(async () => []) },
}));
vi.mock('../utils/adminBroadcast.js', () => ({ broadcastAdminEventForSession: m.broadcast }));
vi.mock('../utils/safetyIdentifier.js', () => ({ safetyIdentifierForSession: vi.fn() }));
vi.mock('../utils/sessionHelpers.js', () => ({ getSystemConfig: vi.fn(async () => ({})), getActiveModality: vi.fn() }));
vi.mock('./crisisDetection.service.js', () => ({ logInterventionAction: vi.fn(async () => undefined) }));
vi.mock('./crisisAlert.service.js', () => ({ sendCrisisAlert: m.sendCrisisAlert }));
vi.mock('./crisisPaging.service.js', () => ({ pageVendorTermination: vi.fn() }));
vi.mock('./sessionIntegrity.service.js', () => ({ noteIntegrityEvent: m.noteIntegrityEvent }));
vi.mock('./sessionLifecycle.service.js', () => ({ serverEndSession: m.serverEndSession }));
vi.mock('./crisisIntervention.service.js', () => ({ deliverPendingSteer: vi.fn(async () => false) }));
vi.mock('./sidebandGapWatch.service.js', () => ({ noteSidebandAttached: vi.fn(), noteSidebandCallOver: vi.fn() }));

import { sidebandManager } from './sidebandManager.service.js';
import {
  _resetUnmonitoredEndingsForTests,
  unmonitoredEndBackoffMs,
  UNMONITORED_END_MAX_ATTEMPTS,
} from './unmonitoredEnding.service.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sb = sidebandManager as any;
const ID = 'sess_unmonitored_end_1';
const end = () => sidebandManager.endUnmonitoredSession(ID, 'no monitoring for 45 s');
const staffEvents = (name: string) => m.broadcast.mock.calls.filter((c) => c[1] === name);
const notices = () =>
  staffEvents('session:crisis-harness-state').map((c) => c[2] as { status: string; message: string });
// The sideband's own endings are recorded as "state unknown" until monitoring is back.
const events = () => [
  ...unknownEvent.mock.calls.map(([, detail, reason]) => ({ reason, detail })),
  ...m.noteIntegrityEvent.mock.calls.map((c) => c[0] as { reason: string; detail: Record<string, unknown> }),
];

beforeEach(() => {
  vi.clearAllMocks();
  _resetUnmonitoredEndingsForTests();
  (global as unknown as { io: unknown }).io = {};
  m.getSessionAccessInfo.mockResolvedValue({ status: 'active' });
  m.sendCrisisAlert.mockResolvedValue(true);
  m.serverEndSession.mockResolvedValue(true);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  _resetUnmonitoredEndingsForTests();
  (global as unknown as { io: unknown }).io = undefined;
  vi.useRealTimers();
});

describe('what became of ending an unmonitored session', () => {
  it('it worked: paged, ended, and the staff event that says "ended" goes out AFTER the ending', async () => {
    let eventsAtEnding = -1;
    m.serverEndSession.mockImplementation(async () => {
      eventsAtEnding = staffEvents('sideband:unmonitored').length;
      return true;
    });
    expect(await end()).toEqual({ result: 'ended', page: 'delivered' });
    expect(m.sendCrisisAlert).toHaveBeenCalledTimes(1);
    expect(String(m.sendCrisisAlert.mock.calls[0][0])).toMatch(
      /lost its monitoring connection \(no monitoring for 45 s\)/,
    );
    expect(m.serverEndSession).toHaveBeenCalledWith(ID, expect.objectContaining({ reason: 'sideband_lost' }));
    expect(eventsAtEnding).toBe(0);
    expect(staffEvents('sideband:unmonitored')).toHaveLength(1);
  });

  it('the session is not active: nothing is ended, nobody is paged, and it says so', async () => {
    m.getSessionAccessInfo.mockResolvedValue({ status: 'ended' });
    expect(await end()).toEqual({ result: 'not_active', page: 'not_attempted' });
    m.getSessionAccessInfo.mockResolvedValue(null);
    expect(await end()).toEqual({ result: 'not_active', page: 'not_attempted' });
    expect(m.sendCrisisAlert).not.toHaveBeenCalled();
    expect(m.serverEndSession).not.toHaveBeenCalled();
  });

  it('the status read fails: FAILED (not "nothing to end"); no page, no staff event claiming an end', async () => {
    m.getSessionAccessInfo.mockRejectedValue(new Error('db down'));
    expect(await end()).toEqual({ result: 'failed', page: 'not_attempted', failure: 'status_unreadable' });
    expect(m.sendCrisisAlert).not.toHaveBeenCalled();
    expect(staffEvents('sideband:unmonitored')).toEqual([]);
  });

  it('the ending throws and the session still reads active: FAILED, with the page that went out', async () => {
    m.serverEndSession.mockRejectedValue(new Error('update failed'));
    expect(await end()).toEqual({ result: 'failed', page: 'delivered', failure: 'end_failed' });
    expect(staffEvents('sideband:unmonitored')).toEqual([]);
  });

  it('the ending throws and the status cannot be read afterwards: FAILED (not known is not ended)', async () => {
    m.serverEndSession.mockRejectedValue(new Error('update failed'));
    m.getSessionAccessInfo.mockResolvedValueOnce({ status: 'active' }).mockRejectedValue(new Error('db down'));
    expect(await end()).toMatchObject({ result: 'failed', failure: 'end_failed' });
  });

  it('the ending throws after the status change landed: ended', async () => {
    m.serverEndSession.mockRejectedValue(new Error('teardown failed'));
    m.getSessionAccessInfo.mockResolvedValueOnce({ status: 'active' }).mockResolvedValue({ status: 'ended' });
    expect(await end()).toEqual({ result: 'ended', page: 'delivered' });
    expect(staffEvents('sideband:unmonitored')).toHaveLength(1);
  });

  it.each([
    ['the pager says not delivered', () => m.sendCrisisAlert.mockResolvedValue(false)],
    ['the pager throws', () => m.sendCrisisAlert.mockRejectedValue(new Error('sms down'))],
    ['the pager says nothing', () => m.sendCrisisAlert.mockResolvedValue(undefined)],
  ])('%s: still ended, and the page is reported as NOT delivered', async (_name, arrange) => {
    arrange();
    expect(await end()).toEqual({ result: 'ended', page: 'not_delivered' });
    expect(m.serverEndSession).toHaveBeenCalledTimes(1);
  });

  it('the participant ended it between the status read and the ending: NOT "ended by the server"', async () => {
    m.serverEndSession.mockResolvedValue(false);
    expect(await end()).toEqual({ result: 'not_active', page: 'delivered' });
    expect(staffEvents('sideband:unmonitored')).toEqual([]);
  });
});

describe("the sideband's own callers (attach rejected, reconnect exhausted)", () => {
  const failClosed = () => sb.failClosedOrRetry(ID, 'sideband reconnect exhausted after 3 attempts') as Promise<void>;

  it('the ending works: exactly what it did before (one page, one ending, one staff event, nothing else)', async () => {
    vi.useFakeTimers();
    await failClosed();
    expect(m.sendCrisisAlert).toHaveBeenCalledTimes(1);
    expect(m.serverEndSession).toHaveBeenCalledTimes(1);
    expect(staffEvents('sideband:unmonitored')).toHaveLength(1);
    expect(notices()).toEqual([]);
    expect(m.noteIntegrityEvent).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the session had already ended: nothing more', async () => {
    m.getSessionAccessInfo.mockResolvedValue({ status: 'ended' });
    await failClosed();
    expect(notices()).toEqual([]);
    expect(m.noteIntegrityEvent).not.toHaveBeenCalled();
  });

  it('THE ENDING FAILS: an integrity event, a notice that the call may still be running, NO correction page yet, and a retry', async () => {
    vi.useFakeTimers();
    m.serverEndSession.mockRejectedValue(new Error('update failed'));
    await failClosed();
    expect(events()).toEqual([
      expect.objectContaining({
        reason: 'unmonitored_end_failed',
        detail: expect.objectContaining({ source: 'sideband', attempts: 1, failure: 'end_failed', page: 'delivered' }),
      }),
    ]);
    expect(notices()).toEqual([expect.objectContaining({ status: 'unmonitored_end_failed' })]);
    expect(notices()[0].message).toMatch(/sideband reconnect exhausted after 3 attempts/);
    expect(notices()[0].message).toMatch(/Ending it FAILED \(attempt 1\)/);
    await vi.advanceTimersByTimeAsync(0);
    expect(m.sendCrisisAlert).toHaveBeenCalledTimes(1);

    // The retry: no second page; this time it works.
    m.serverEndSession.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(unmonitoredEndBackoffMs(1) + 5);
    expect(m.serverEndSession).toHaveBeenCalledTimes(2);
    expect(m.sendCrisisAlert).toHaveBeenCalledTimes(1);
    expect(events().at(-1)).toMatchObject({ reason: 'unmonitored_ended', detail: { attempts: 2, page: 'delivered' } });
    expect(notices().at(-1)).toMatchObject({ status: 'unmonitored_ended' });
    expect(notices().at(-1)!.message).toMatch(/It was ended as an unmonitored session \(on attempt 2\)/);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('it keeps failing: tried with a growing backoff, then given up, and staff are told it stopped trying', async () => {
    vi.useFakeTimers();
    m.serverEndSession.mockRejectedValue(new Error('update failed'));
    await failClosed();
    for (let i = 1; i < UNMONITORED_END_MAX_ATTEMPTS; i++) {
      await vi.advanceTimersByTimeAsync(unmonitoredEndBackoffMs(i) + 5);
    }
    expect(m.serverEndSession).toHaveBeenCalledTimes(UNMONITORED_END_MAX_ATTEMPTS);
    expect(events()).toHaveLength(UNMONITORED_END_MAX_ATTEMPTS);
    expect(events().at(-1)!.detail).toMatchObject({ attempts: UNMONITORED_END_MAX_ATTEMPTS, retry_in_s: null });
    expect(notices().at(-1)!.message).toMatch(/This server instance has stopped trying/);
    await vi.advanceTimersByTimeAsync(3 * 60 * 60 * 1000);
    expect(m.serverEndSession).toHaveBeenCalledTimes(UNMONITORED_END_MAX_ATTEMPTS);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the status can never be read: it goes on at the longest interval for two hours, pages nobody, then says it stopped', async () => {
    vi.useFakeTimers();
    m.getSessionAccessInfo.mockRejectedValue(new Error('db down'));
    await failClosed();
    for (let i = 1; i < UNMONITORED_END_MAX_ATTEMPTS; i++) {
      await vi.advanceTimersByTimeAsync(unmonitoredEndBackoffMs(i) + 5);
    }
    expect(m.getSessionAccessInfo).toHaveBeenCalledTimes(UNMONITORED_END_MAX_ATTEMPTS);
    expect(events().at(-1)!.detail).toMatchObject({ attempts: UNMONITORED_END_MAX_ATTEMPTS, retry_in_s: 300 });
    expect(notices().at(-1)!.message).toMatch(/The server tries again in 300 s/);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000);
    const attempts = m.getSessionAccessInfo.mock.calls.length;
    expect(attempts).toBeGreaterThan(25);
    expect(events().at(-1)!.detail).toMatchObject({ retry_in_s: null });
    expect(notices().at(-1)!.message).toMatch(/This server instance has stopped trying/);
    // No page was ever delivered (the status could not be read), so there is nothing to correct.
    expect(m.sendCrisisAlert).not.toHaveBeenCalled();
    expect(notices().at(-1)!.message).toMatch(/The on-call page was NOT delivered/);
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(m.getSessionAccessInfo).toHaveBeenCalledTimes(attempts);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('monitoring came back before the retry: the session is NOT ended for a gap that is over', async () => {
    vi.useFakeTimers();
    m.serverEndSession.mockRejectedValue(new Error('update failed'));
    await failClosed();
    const connected = vi.spyOn(sidebandManager, 'isConnected').mockReturnValue(true);
    m.serverEndSession.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(unmonitoredEndBackoffMs(1) + 5);
    expect(m.serverEndSession).toHaveBeenCalledTimes(1);
    // The alarming notice does not stay up: the true outcome takes its place.
    expect(notices().map((n) => n.status)).toEqual(['unmonitored_end_failed', 'monitoring_back']);
    expect(events().at(-1)).toMatchObject({ reason: 'monitoring_back' });
    expect(vi.getTimerCount()).toBe(0);
    connected.mockRestore();
  });

  it('a second failed caller for the same session does not start a second retry loop', async () => {
    vi.useFakeTimers();
    m.serverEndSession.mockRejectedValue(new Error('update failed'));
    await failClosed();
    await failClosed();
    expect(vi.getTimerCount()).toBe(1);
  });
});

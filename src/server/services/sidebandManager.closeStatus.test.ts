// ai-therapist-507: what the sideband does when it closes and the session's
// status cannot be read, or not in time. Not known is handled as still
// running: the sideband is attached again, on the same schedule as ever, and
// when that runs out the existing failure path follows. A status that reads
// as over is never reconnected, ended or paged.
import { EventEmitter } from 'node:events';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

type Answer = 'active' | 'ended' | 'missing' | 'fails' | 'hangs';
const h = vi.hoisted(() => ({
  status: 'active' as string,
  /** The bookkeeping writes of a close. */
  writes: 'ok' as 'ok' | 'fails' | 'hangs',
  sockets: [] as unknown[],
  dialledAt: [] as number[],
  dialFails: false,
  sendCrisisAlert: vi.fn(),
  serverEndSession: vi.fn(),
}));
const answer = async <T>(value: T | null): Promise<T | null> => {
  if (h.status === 'fails') throw new Error('db down');
  if (h.status === 'hangs') return new Promise<never>(() => undefined);
  return h.status === 'missing' ? null : value;
};
const written = async () => {
  if (h.writes === 'fails') throw new Error('db down');
  if (h.writes === 'hangs') return new Promise<never>(() => undefined);
  return { rows: [], rowCount: 1 };
};

vi.mock('ws', () => {
  const ctor = vi.fn(function () {
    h.dialledAt.push(Date.now());
    if (h.dialFails) throw new Error('cannot dial');
    const ws = Object.assign(new EventEmitter(), {
      readyState: 0,
      send: vi.fn(),
      ping: vi.fn(),
      close: vi.fn(),
      terminate: vi.fn(),
    });
    h.sockets.push(ws);
    return ws;
  });
  return { default: Object.assign(ctor, { OPEN: 1, CONNECTING: 0 }) };
});
vi.mock('../config/db.js', () => ({
  pool: {
    query: vi.fn(async (sql: string) => {
      if (/^SELECT status FROM therapy_sessions/.test(sql)) {
        const row = await answer({ status: h.status });
        return { rows: row ? [row] : [] };
      }
      if (/sideband_connected = FALSE/.test(sql)) return written();
      return { rows: [], rowCount: 0 };
    }),
  },
}));
vi.mock('../db/index.js', () => ({
  getSessionOfferedToolNames: vi.fn(async () => null),
  getSessionAccessInfo: () => answer({ status: h.status }),
}));
vi.mock('../db/liveUsage.queries.js', () => ({ recordLiveUsage: vi.fn(() => written()) }));
vi.mock('./crisisPipeline.service.js', () => ({ runCrisisPipeline: vi.fn() }));
vi.mock('./toolRegistry.service.js', () => ({
  toolRegistry: { executeTool: vi.fn(), getEnabledToolDefinitions: vi.fn(async () => []) },
}));
vi.mock('../utils/adminBroadcast.js', () => ({ broadcastAdminEventForSession: vi.fn(async () => undefined) }));
vi.mock('../utils/safetyIdentifier.js', () => ({ safetyIdentifierForSession: vi.fn() }));
vi.mock('../utils/sessionHelpers.js', () => ({ getSystemConfig: vi.fn(async () => ({})), getActiveModality: vi.fn() }));
vi.mock('../utils/pagerBlankedProcess.js', () => ({ isPagerBlankedHarnessProcess: () => false }));
vi.mock('../db/harnessState.queries.js', () => ({
  sessionParticipation: async () => 'participant',
  insertStateUnknownEvent: vi.fn(async () => true),
}));
// The record of the pages cannot be read either: this process's memory stands in.
vi.mock('../db/unmonitoredEnd.queries.js', () => ({
  END_PAGE_CLAIM_MS: 30_000,
  claimEndPage: async () => ({ claim: 'unavailable' }),
  reclaimEndPage: async () => ({ claim: 'unavailable' }),
  claimEndAttempt: async () => ({ claim: 'unavailable' }),
  claimEndCorrection: async () => false,
  readEndedBy: async () => null,
  readEndState: async () => null,
  recordEndFailure: async () => null,
  recordEndPage: async () => false,
  sidebandOpenedWithin: async () => false,
}));
vi.mock('./crisisDetection.service.js', () => ({ logInterventionAction: vi.fn(async () => undefined) }));
vi.mock('./crisisAlert.service.js', () => ({ sendCrisisAlert: h.sendCrisisAlert }));
vi.mock('./crisisPaging.service.js', () => ({ pageVendorTermination: vi.fn() }));
vi.mock('./sessionIntegrity.service.js', () => ({ noteIntegrityEvent: vi.fn() }));
vi.mock('./sessionLifecycle.service.js', () => ({ serverEndSession: h.serverEndSession }));
vi.mock('./crisisIntervention.service.js', () => ({ deliverPendingSteer: vi.fn(async () => false) }));
vi.mock('./sidebandGapWatch.service.js', () => ({
  noteSidebandAttached: vi.fn(),
  noteSidebandCallOver: vi.fn(),
  noteSidebandStateUnknown: vi.fn(),
}));

import { sidebandManager } from './sidebandManager.service.js';
import { _resetUnmonitoredEndingsForTests, pageUnmonitoredOnce } from './unmonitoredEnding.service.js';

interface Socket extends EventEmitter {
  readyState: number;
  send: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
}
let n = 0;
let ID = '';
const sockets = () => h.sockets as Socket[];
const say = (status: Answer, writes: typeof h.writes = 'ok') => Object.assign(h, { status, writes });
const settle = () => vi.advanceTimersByTimeAsync(0);
const open = async (ws: Socket) => {
  ws.readyState = 1;
  ws.emit('open');
  await settle();
};
const drop = async (ws: Socket) => {
  ws.readyState = 3;
  ws.emit('close', 1006, Buffer.from(''));
  await settle();
};
const reject = async (ws: Socket, statusCode: number) => {
  const res = Object.assign(new EventEmitter(), { statusCode });
  ws.emit('unexpected-response', {}, res);
  res.emit('end');
  await drop(ws);
};
/** A call under way, monitored; the dial that opened it is not counted. */
const call = async (): Promise<Socket> => {
  await sidebandManager.connect(ID, 'live_1', 'sk-test', { model: 'gpt-live-1.2', backendModel: 'm' });
  await open(sockets()[0]);
  h.dialledAt = [];
  return sockets()[0];
};
/** When each reconnect was dialled, in ms after `from`. */
const dials = (from: number) => h.dialledAt.map((at) => at - from);

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  _resetUnmonitoredEndingsForTests();
  ID = `sess_close_status_${++n}`;
  Object.assign(h, { status: 'active', writes: 'ok', sockets: [], dialledAt: [], dialFails: false });
  h.sendCrisisAlert.mockResolvedValue(true);
  h.serverEndSession.mockResolvedValue(true);
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(async () => {
  vi.restoreAllMocks();
  _resetUnmonitoredEndingsForTests();
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('the status cannot be read when the sideband closes', () => {
  it('it is attached again 2 s later, and nobody is paged', async () => {
    const ws = await call();
    say('fails', 'fails');
    const at = Date.now();
    await drop(ws);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(h.dialledAt).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(dials(at)).toEqual([2_000]);
    await open(sockets()[1]);
    expect(sidebandManager.isConnected(ID)).toBe(true);
    expect(h.sendCrisisAlert).not.toHaveBeenCalled();
  });

  it.each([
    ['the status read', 'hangs', 'ok'],
    ['the writes before it', 'active', 'hangs'],
    ['all of them', 'hangs', 'hangs'],
  ] as const)('%s never answer: still attached again 2 s after the close', async (_name, status, writes) => {
    const ws = await call();
    say(status, writes);
    const at = Date.now();
    await drop(ws);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(dials(at)).toEqual([2_000]);
  });

  it('the database comes back midway: one monitored call, no page, nothing ended, no further dial', async () => {
    const ws = await call();
    say('fails', 'fails');
    await drop(ws);
    await vi.advanceTimersByTimeAsync(2_000);
    await drop(sockets()[1]);
    say('active');
    await vi.advanceTimersByTimeAsync(4_000);
    await open(sockets()[2]);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(h.dialledAt).toHaveLength(2);
    expect(sidebandManager.isConnected(ID)).toBe(true);
    expect(sockets()[2].close).not.toHaveBeenCalled();
    expect(h.sendCrisisAlert).not.toHaveBeenCalled();
    expect(h.serverEndSession).not.toHaveBeenCalled();
  });

  it('the reconnects run out: the failure path takes over, and ends and pages once the status can be read', async () => {
    let ws = await call();
    say('fails', 'fails');
    for (let i = 0; i < 3; i++) {
      await drop(ws);
      await vi.advanceTimersByTimeAsync(2_000 * (i + 1));
      ws = sockets()[i + 1];
    }
    await drop(ws);
    expect(h.dialledAt).toHaveLength(3);
    expect(h.sendCrisisAlert).not.toHaveBeenCalled();
    say('active');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.sendCrisisAlert).toHaveBeenCalledTimes(1);
    expect(h.serverEndSession).toHaveBeenCalledTimes(1);
    expect(h.dialledAt).toHaveLength(3);
  });

  it('it had in fact ended: the new attach is closed once that can be read, and nobody is paged', async () => {
    const ws = await call();
    say('fails', 'fails');
    await drop(ws);
    await vi.advanceTimersByTimeAsync(2_000);
    await open(sockets()[1]);
    say('ended');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sockets()[1].close).toHaveBeenCalledWith(1000, 'Session ended');
    expect(sidebandManager.isConnected(ID)).toBe(false);
    await drop(sockets()[1]);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(h.dialledAt).toHaveLength(1);
    expect(h.sendCrisisAlert).not.toHaveBeenCalled();
    expect(h.serverEndSession).not.toHaveBeenCalled();
  });

  it('it had in fact ended and the vendor rejects the attach: no page', async () => {
    const ws = await call();
    say('fails', 'fails');
    await drop(ws);
    await vi.advanceTimersByTimeAsync(2_000);
    await reject(sockets()[1], 404);
    say('ended');
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(h.dialledAt).toHaveLength(1);
    expect(h.sendCrisisAlert).not.toHaveBeenCalled();
    expect(h.serverEndSession).not.toHaveBeenCalled();
  });
});

describe('the status can be read when the sideband closes', () => {
  it.each(['ended', 'missing'] as const)('%s: no reconnect, no ending, no page', async (status) => {
    const ws = await call();
    say(status);
    await drop(ws);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(h.dialledAt).toEqual([]);
    expect(h.sendCrisisAlert).not.toHaveBeenCalled();
    expect(h.serverEndSession).not.toHaveBeenCalled();
  });

  it('active: three reconnects after 2, 4 and 6 s, then one ending and one page', async () => {
    let ws = await call();
    const waits: number[] = [];
    for (let i = 0; i < 3; i++) {
      const at = Date.now();
      await drop(ws);
      await vi.advanceTimersByTimeAsync(2_000 * (i + 1));
      waits.push(h.dialledAt[i] - at);
      ws = sockets()[i + 1];
    }
    await drop(ws);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(waits).toEqual([2_000, 4_000, 6_000]);
    expect(h.dialledAt).toHaveLength(3);
    expect(h.serverEndSession).toHaveBeenCalledTimes(1);
    expect(h.sendCrisisAlert).toHaveBeenCalledTimes(1);
  });
});

describe('a reconnect that makes no socket', () => {
  it('counts as an attempt: tried again on the same schedule, then the failure path', async () => {
    const ws = await call();
    h.dialFails = true;
    const at = Date.now();
    await drop(ws);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(dials(at)).toEqual([2_000, 6_000, 12_000]);
    expect(h.serverEndSession).toHaveBeenCalledTimes(1);
    expect(h.sendCrisisAlert).toHaveBeenCalledTimes(1);
  });

  it('the session ends meanwhile: it stops there, and nobody is paged', async () => {
    const ws = await call();
    h.dialFails = true;
    await drop(ws);
    await vi.advanceTimersByTimeAsync(2_000);
    await sidebandManager.disconnect(ID);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(h.dialledAt).toHaveLength(1);
    expect(h.sendCrisisAlert).not.toHaveBeenCalled();
  });
});

describe('ending an unmonitored session', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const failClosed = () => (sidebandManager as any).failClosedOrRetry(ID, 'reconnect exhausted') as Promise<void>;

  it('a status read that never answers is a failed attempt, and is tried again', async () => {
    say('hangs');
    void failClosed();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(h.sendCrisisAlert).not.toHaveBeenCalled();
    say('active');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.sendCrisisAlert).toHaveBeenCalledTimes(1);
    expect(h.serverEndSession).toHaveBeenCalledTimes(1);
  });

  it('an attempt that never got as far as the page is not a retry: the page of an earlier gap does not cover it', async () => {
    await pageUnmonitoredOnce(ID, 'an earlier gap');
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    say('fails');
    await failClosed();
    expect(h.sendCrisisAlert).toHaveBeenCalledTimes(1);
    say('active');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.serverEndSession).toHaveBeenCalledTimes(1);
    expect(h.sendCrisisAlert).toHaveBeenCalledTimes(2);
  });

  it('an attempt after one that did page is a retry: no second page', async () => {
    h.serverEndSession.mockRejectedValue(new Error('update failed'));
    say('fails');
    await failClosed();
    say('active');
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.serverEndSession.mock.calls.length).toBeGreaterThan(2);
    expect(h.sendCrisisAlert).toHaveBeenCalledTimes(1);
  });
});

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
  beatenElsewhere: false,
  claimReleased: vi.fn(),
  /** What the start-up look finds: the active calls, and their watch rows. */
  live: [] as object[],
  signs: vi.fn(async (_ids: string[]): Promise<object[]> => []),
  putBack: vi.fn(async () => undefined),
  beat: vi.fn(async () => []),
  sendCrisisAlert: vi.fn(),
  serverEndSession: vi.fn(),
  /** How long every statement takes, in ms. */
  latency: 0,
  noteIntegrityEvent: vi.fn(),
  noteSidebandAttached: vi.fn(),
  nudges: vi.fn(),
  /** therapy_sessions.sideband_connected and when it was set. */
  mark: { connected: false, at: null as number | null },
}));
/** The status as the row had it when the statement was done. */
const answer = async (): Promise<{ status: string } | null> => {
  if (h.latency > 0) await new Promise((resolve) => setTimeout(resolve, h.latency));
  if (h.status === 'fails') throw new Error('db down');
  if (h.status === 'hangs') return new Promise<never>(() => undefined);
  return h.status === 'missing' ? null : { status: h.status };
};
const written = async () => {
  if (h.latency > 0) await new Promise((resolve) => setTimeout(resolve, h.latency));
  if (h.writes === 'fails') throw new Error('db down');
  if (h.writes === 'hangs') return new Promise<never>(() => undefined);
  return { rows: [], rowCount: 1 };
};

vi.mock('ws', () => {
  const ctor = vi.fn(function (_url: string, opts: { handshakeTimeout?: number } = {}) {
    h.dialledAt.push(Date.now());
    if (h.dialFails) throw new Error('cannot dial');
    const ws: EventEmitter & { readyState: number } = Object.assign(new EventEmitter(), {
      readyState: 0,
      send: vi.fn(),
      ping: vi.fn(),
      close: vi.fn(),
      terminate: vi.fn(() => {
        ws.readyState = 3;
      }),
    });
    h.sockets.push(ws);
    // As the ws library does: an unanswered handshake errors, then closes.
    if (opts.handshakeTimeout) {
      setTimeout(() => {
        if (ws.readyState !== 0) return;
        ws.readyState = 3;
        ws.emit('error', new Error('Opening handshake has timed out'));
        ws.emit('close', 1006, Buffer.from(''));
      }, opts.handshakeTimeout);
    }
    return ws;
  });
  return { default: Object.assign(ctor, { OPEN: 1, CONNECTING: 0 }) };
});
vi.mock('../config/db.js', () => ({
  pool: {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      if (/AS just_created/.test(sql)) return { rows: h.live };
      if (/^SELECT status FROM therapy_sessions/.test(sql)) {
        const row = await answer();
        return { rows: row ? [row] : [] };
      }
      if (/sideband_connected = FALSE/.test(sql)) {
        await written();
        // The condition the statement carries, on the row it finds when it lands.
        const before = params[1] as Date | undefined;
        if (/sideband_connected_at < \$2/.test(sql) && h.mark.at !== null && !(h.mark.at < before!.getTime())) {
          return { rows: [], rowCount: 0 };
        }
        h.mark.connected = false;
        return { rows: [], rowCount: 1 };
      }
      if (/sideband_connected = TRUE/.test(sql)) {
        await written();
        Object.assign(h.mark, { connected: true, at: Date.now() });
      }
      return { rows: [], rowCount: 0 };
    }),
  },
}));
vi.mock('../db/index.js', () => ({
  getSessionOfferedToolNames: vi.fn(async () => null),
  getSessionAccessInfo: () => answer(),
}));
vi.mock('../db/liveUsage.queries.js', () => ({ recordLiveUsage: vi.fn(() => written()) }));
vi.mock('./crisisPipeline.service.js', () => ({ runCrisisPipeline: vi.fn() }));
vi.mock('./toolRegistry.service.js', () => ({
  toolRegistry: { executeTool: vi.fn(), getEnabledToolDefinitions: vi.fn(async () => []) },
}));
vi.mock('../utils/adminBroadcast.js', () => ({ broadcastAdminEventForSession: vi.fn(async () => undefined) }));
vi.mock('../utils/safetyIdentifier.js', () => ({ safetyIdentifierForSession: vi.fn() }));
vi.mock('../utils/sessionHelpers.js', () => ({ getSystemConfig: vi.fn(async () => ({})), getActiveModality: vi.fn() }));
vi.mock('../utils/phaseGuidance.js', () => ({ buildPhaseNudgeSchedule: h.nudges }));
vi.mock('../utils/pagerBlankedProcess.js', () => ({ isPagerBlankedHarnessProcess: () => false }));
vi.mock('../db/harnessState.queries.js', () => ({
  sessionParticipation: async () => 'participant',
  insertStateUnknownEvent: vi.fn(async () => true),
  beatSidebandWatch: h.beat,
}));
vi.mock('../db/sidebandHandover.queries.js', () => ({
  claimReleasedSidebands: h.claimReleased,
  putBackSideband: h.putBack,
  readSidebandSigns: h.signs,
  isHandoverMark: (by: string) => /^(released|reattach):/.test(by),
  SILENT_S: 15,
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
  beatenElsewhereWithin: async () => h.beatenElsewhere,
}));
vi.mock('./crisisDetection.service.js', () => ({ logInterventionAction: vi.fn(async () => undefined) }));
vi.mock('./crisisAlert.service.js', () => ({ sendCrisisAlert: h.sendCrisisAlert }));
vi.mock('./crisisPaging.service.js', () => ({ pageVendorTermination: vi.fn() }));
vi.mock('./sessionIntegrity.service.js', () => ({ noteIntegrityEvent: h.noteIntegrityEvent }));
vi.mock('./sessionLifecycle.service.js', () => ({ serverEndSession: h.serverEndSession }));
vi.mock('./crisisIntervention.service.js', () => ({ deliverPendingSteer: vi.fn(async () => false) }));
vi.mock('./sidebandGapWatch.service.js', () => ({
  noteSidebandAttached: h.noteSidebandAttached,
  noteSidebandCallOver: vi.fn(),
  noteSidebandStateUnknown: vi.fn(),
}));

import { noteEndRequested, SIDEBAND_HANDSHAKE_MS } from './sidebandCloseStatus.js';
import os from 'node:os';
import { runCrisisPipeline } from './crisisPipeline.service.js';
import { sidebandManager } from './sidebandManager.service.js';
import { _resetUnmonitoredEndingsForTests, pageUnmonitoredOnce } from './unmonitoredEnding.service.js';

interface Socket extends EventEmitter {
  ping: ReturnType<typeof vi.fn>;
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
  Object.assign(h, {
    status: 'active',
    writes: 'ok',
    sockets: [],
    dialledAt: [],
    dialFails: false,
    beatenElsewhere: false,
  });
  Object.assign(h, { latency: 0, mark: { connected: false, at: null } });
  h.nudges.mockResolvedValue([]);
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

describe('a call another instance has offered (takeOverReleased)', () => {
  const offered = (id = ID) => ({
    session_id: id,
    openai_live_session_id: 'live_1',
    ai_model: 'gpt-live-1.2',
    live_backend_model: 'm',
    recovery: false,
    gap_ms: 12_000,
  });
  const look = async () => {
    await sidebandManager.takeOverReleased('sk-test');
    await vi.advanceTimersByTimeAsync(0);
  };
  const skipped = () => h.claimReleased.mock.calls.at(-1)![1] as string[];
  const neitherEndedNorPaged = () => {
    expect(h.sendCrisisAlert).not.toHaveBeenCalled();
    expect(h.serverEndSession).not.toHaveBeenCalled();
  };

  it('is attached to, and the time nobody had it is recorded as a reconnect', async () => {
    h.claimReleased.mockResolvedValue([offered()]);
    await look();
    await open(sockets()[0]);
    expect(sidebandManager.isConnected(ID)).toBe(true);
    const gaps = h.noteIntegrityEvent.mock.calls.map((c) => c[0]).filter((e) => e.kind === 'sideband_gap');
    expect(gaps).toEqual([
      expect.objectContaining({ reason: 'reconnect', detail: expect.objectContaining({ away_ms: 12_000 }) }),
    ]);
    neitherEndedNorPaged();
  });

  it.each([503, 429, 401, 404])(
    'refused with %i every time for ten minutes: never ended or paged from here',
    async (code) => {
      h.claimReleased.mockImplementation(async (_me: string, skip: string[]) => (skip.includes(ID) ? [] : [offered()]));
      const at: number[] = [];
      for (let t = 0; t < 600; t += 2) {
        const before = sockets().length;
        await look();
        if (sockets().length > before) {
          at.push(Date.now());
          await reject(sockets().at(-1)!, code);
          expect(h.putBack).toHaveBeenLastCalledWith(ID, expect.any(String));
        }
        await vi.advanceTimersByTimeAsync(2_000);
      }
      neitherEndedNorPaged();
      const waits = at.slice(1).map((t, i) => t - at[i]);
      expect(Math.max(...waits.slice(0, 2))).toBeLessThanOrEqual(7_000);
      expect(Math.max(...waits)).toBeLessThanOrEqual(40_000);
      expect(at.length).toBeLessThan(35);
    },
  );

  it('the handshake is never answered: tried again, not ended', async () => {
    h.claimReleased.mockResolvedValueOnce([offered()]).mockResolvedValue([]);
    await look();
    await vi.advanceTimersByTimeAsync(SIDEBAND_HANDSHAKE_MS + 100);
    expect(h.putBack).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(sockets()).toHaveLength(1);
    neitherEndedNorPaged();
  });

  it('twenty at once are not dialled at once', async () => {
    h.claimReleased.mockResolvedValue(Array.from({ length: 20 }, (_, i) => offered(`${ID}_${i}`)));
    await look();
    expect(h.dialledAt).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(h.dialledAt).toHaveLength(20);
    const gaps = h.dialledAt.slice(1).map((t, i) => t - h.dialledAt[i]);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(99);
  });

  it('one that is attached here already is only beaten for; one that is attaching is not asked for', async () => {
    await call();
    h.claimReleased.mockResolvedValue([offered()]);
    await look();
    expect(sockets()).toHaveLength(1);
    expect(h.beat).toHaveBeenCalledWith([ID], expect.any(String));
    ID = `${ID}_b`;
    await sidebandManager.connect(ID, 'live_1', 'sk-test', { model: 'gpt-live-1.2', backendModel: 'm' });
    await look();
    expect(skipped()).toContain(ID);
  });

  it('letting go keeps what was heard of an unfinished turn, and neither ends, reconnects nor pages', async () => {
    const ws = await call();
    ws.emit(
      'message',
      JSON.stringify({ type: 'session.input_transcript.delta', delta: 'I want to', start_ms: 1, end_ms: 2 }),
    );
    await settle();
    expect(runCrisisPipeline).not.toHaveBeenCalled();
    sidebandManager.letGo(ID);
    await sidebandManager.turnsSettled();
    expect(vi.mocked(runCrisisPipeline).mock.calls.map((c) => c[0].content)).toEqual(['I want to']);
    expect(ws.close).not.toHaveBeenCalled();
    expect(sidebandManager.isConnected(ID)).toBe(false);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(sockets()).toHaveLength(1);
    neitherEndedNorPaged();
  });
});

describe('the start-up look (reattachActiveSessions)', () => {
  const ME = `${os.hostname()}:1`;
  /** Who the watch names, and whether they are silent; null: no row. */
  let row: { seen_by: string; silent?: boolean; over?: boolean } | null;
  let offers = false;
  const found = (extra: object = {}) => ({
    session_id: ID,
    openai_live_session_id: 'live_1',
    ai_model: 'gpt-live-1.2',
    live_backend_model: 'm',
    recovery: false,
    ...extra,
  });
  const look = async (again = true) => {
    await sidebandManager.reattachActiveSessions('sk-test', { again });
    await settle();
  };
  /** Further looks every 2 s; whatever is dialled is refused. */
  const refuseFor = async (ms: number) => {
    for (let t = 0; t < ms; t += 2_000) {
      const before = sockets().length;
      await vi.advanceTimersByTimeAsync(2_000);
      await look();
      for (const ws of sockets().slice(before)) await reject(ws, 503);
    }
  };
  const ended = () => [h.serverEndSession.mock.calls.length, h.sendCrisisAlert.mock.calls.length];

  beforeEach(() => {
    // vitest.config.ts says 'off', which is a harness child.
    vi.stubEnv('SOCKET_PG_ADAPTER', '');
    row = null;
    offers = false;
    h.live = [found()];
    h.signs.mockImplementation(async () => (row ? [{ session_id: ID, silent: false, over: false, ...row }] : []));
    // As the statement does: offered ones, and those named whose holder is silent.
    h.claimReleased.mockImplementation(async (_me: string, skip: string[], silent: string[] = []) =>
      (offers || silent.includes(ID)) && !skip.includes(ID) ? [{ ...found(), gap_ms: 16_000 }] : [],
    );
    h.putBack.mockImplementation(async () => void (row = { seen_by: `released:${ME}` }));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    h.live = [];
    h.signs.mockReset().mockResolvedValue([]);
    h.claimReleased.mockReset();
    h.putBack.mockReset();
  });

  it.each([
    ['no watch row', null],
    ['last held by this container before it restarted', { seen_by: ME, silent: false }],
  ])('%s: attached to at once, and refused it is ended and paged, once', async (_name, is) => {
    row = is;
    await look(false);
    expect(sockets()).toHaveLength(1);
    await reject(sockets()[0], 503);
    await vi.advanceTimersByTimeAsync(0);
    expect(ended()).toEqual([1, 1]);
    await refuseFor(60_000);
    expect(sockets()).toHaveLength(1);
  });

  it('another instance beats for it: left alone, for as long as it does', async () => {
    row = { seen_by: 'other:1' };
    await look(false);
    await refuseFor(120_000);
    expect(sockets()).toHaveLength(0);
    expect(ended()).toEqual([0, 0]);
  });

  it('its holder falls silent later: taken; the holder beats again: let go, and nothing is ended', async () => {
    row = { seen_by: 'other:1' };
    await look(false);
    row.silent = true;
    await look();
    await open(sockets()[0]);
    // Nobody but this instance has beaten: it stays.
    row = { seen_by: ME };
    await sidebandManager.letGoOfHeldElsewhere();
    expect(sidebandManager.isConnected(ID)).toBe(true);
    // A third instance is not the one it was taken from.
    row = { seen_by: 'third:1' };
    await sidebandManager.letGoOfHeldElsewhere();
    expect(sidebandManager.isConnected(ID)).toBe(true);
    row = { seen_by: 'other:1' };
    await sidebandManager.letGoOfHeldElsewhere();
    expect(sidebandManager.isConnected(ID)).toBe(false);
    await refuseFor(60_000);
    expect(sockets()).toHaveLength(1);
    expect(ended()).toEqual([0, 0]);
  });

  it('the holder is silent and the vendor refuses: nothing for 30 s, then ended and paged as nobody has it', async () => {
    row = { seen_by: 'other:1', silent: true };
    await look(false);
    await reject(sockets()[0], 503);
    await refuseFor(26_000);
    expect(ended()).toEqual([0, 0]);
    await refuseFor(8_000);
    expect(ended()).toEqual([1, 1]);
  });

  it('refused while the holder is silent, and then the holder beats: never ended', async () => {
    row = { seen_by: 'other:1', silent: true };
    await look(false);
    await reject(sockets()[0], 503);
    await refuseFor(20_000);
    row = { seen_by: 'other:1' };
    h.putBack.mockReset();
    await refuseFor(120_000);
    expect(ended()).toEqual([0, 0]);
  });

  it('the database was away: silence is believed again 15 s later, and the 30 s begin again', async () => {
    row = { seen_by: 'other:1', silent: true };
    await look(false);
    await reject(sockets()[0], 503);
    await refuseFor(10_000);
    const before = sockets().length;
    h.putBack.mockReset();
    row = { seen_by: 'other:1', silent: true };
    await vi.advanceTimersByTimeAsync(60_000);
    await look();
    await refuseFor(12_000);
    expect(sockets()).toHaveLength(before);
    await refuseFor(28_000);
    expect(sockets().length).toBeGreaterThan(before);
    expect(ended()).toEqual([0, 0]);
    await refuseFor(12_000);
    expect(ended()).toEqual([1, 1]);
  });

  it('the database was away after this instance had put the call back: still ended when nobody gets it, 30 s later', async () => {
    row = { seen_by: 'other:1', silent: true };
    await look(false);
    await reject(sockets()[0], 503);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(row).toEqual({ seen_by: `released:${ME}` });
    await refuseFor(28_000);
    expect(ended()).toEqual([0, 0]);
    await refuseFor(10_000);
    expect(ended()).toEqual([1, 1]);
  });

  it('offered at the first look and refused: ended after 30 s; offered later: never ended from here', async () => {
    row = { seen_by: 'other:1' };
    await look(false);
    row = { seen_by: 'released:other:1' };
    offers = true;
    await refuseFor(120_000);
    expect(ended()).toEqual([0, 0]);
    ID = `${ID}_b`;
    h.live = [found()];
    offers = false;
    row = { seen_by: 'released:other:1' };
    await look(false);
    await refuseFor(36_000);
    expect(ended()).toEqual([1, 1]);
  });

  it('a harness child takes nothing from another instance', async () => {
    vi.stubEnv('SOCKET_PG_ADAPTER', 'off');
    row = { seen_by: 'other:1', silent: true };
    await look(false);
    expect(h.claimReleased).not.toHaveBeenCalled();
    expect(sockets()).toHaveLength(0);
  });

  it('a start under way elsewhere (created just now, no row yet): looked at again before it is attached to', async () => {
    h.live = [found({ just_created: true })];
    await look(false);
    expect(sockets()).toHaveLength(0);
    h.live = [found({ just_created: false })];
    await look();
    expect(sockets()).toHaveLength(1);
  });

  it('a call that started after the first look is never taken as nobody has it', async () => {
    h.live = [];
    await look(false);
    h.live = [found()];
    await refuseFor(60_000);
    expect(sockets()).toHaveLength(0);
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

  it.each([
    ['active', 1],
    ['ended', 0],
  ] as const)('the status cannot be read for an hour, then reads %s: %i page', async (status, times) => {
    say('fails');
    await failClosed();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(h.sendCrisisAlert).not.toHaveBeenCalled();
    say(status);
    await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
    expect(h.sendCrisisAlert).toHaveBeenCalledTimes(times);
    expect(h.serverEndSession).toHaveBeenCalledTimes(times);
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

describe('a reconnect whose handshake is never answered', () => {
  it('uses up an attempt; when all three do, the session is ended and paged as unmonitored', async () => {
    const ws = await call();
    const at = Date.now();
    await drop(ws);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    const silent = SIDEBAND_HANDSHAKE_MS;
    expect(dials(at)).toEqual([2_000, 6_000 + silent, 12_000 + 2 * silent]);
    expect(h.serverEndSession).toHaveBeenCalledTimes(1);
    expect(h.sendCrisisAlert).toHaveBeenCalledTimes(1);
  });

  it("the opening attach keeps its own schedule: its limit comes before the handshake's", async () => {
    const at = Date.now();
    const opening = sidebandManager
      .connectAndWait(ID, 'live_1', 'sk-test', { model: 'gpt-live-1.2', backendModel: 'm' })
      .catch((err: Error) => err);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await opening).toBeInstanceOf(Error);
    expect(dials(at)).toEqual([0, 4_400, 9_600]);
    expect(h.sendCrisisAlert).not.toHaveBeenCalled();
  });
});

describe('the steps after a sideband opens', () => {
  it.each(['fails', 'hangs'] as const)(
    'the first write %s: keepalive, the gap record, the phase nudges and the heartbeat still follow',
    async (writes) => {
      const ws = await call();
      await drop(ws);
      await vi.advanceTimersByTimeAsync(2_000);
      vi.clearAllMocks();
      h.nudges.mockResolvedValue([]);
      say('active', writes);
      await vi.advanceTimersByTimeAsync(4_000);
      await open(sockets()[1]);
      expect(h.noteIntegrityEvent).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'sideband_gap', reason: 'reconnect' }),
      );
      await vi.advanceTimersByTimeAsync(2_000);
      expect(h.nudges).toHaveBeenCalledTimes(1);
      expect(h.noteSidebandAttached).toHaveBeenCalledWith(ID);
      await vi.advanceTimersByTimeAsync(18_000);
      expect(sockets()[1].ping).toHaveBeenCalled();
    },
  );

  it('a later step fails: the ones after it still follow', async () => {
    h.nudges.mockRejectedValue(new Error('config unreadable'));
    await call();
    expect(h.noteSidebandAttached).toHaveBeenCalledWith(ID);
  });

  it('it closed again before they were done: no heartbeat for a socket that is gone', async () => {
    const ws = await call();
    await drop(ws);
    await vi.advanceTimersByTimeAsync(2_000);
    h.noteSidebandAttached.mockClear();
    say('active', 'hangs');
    await open(sockets()[1]);
    await drop(sockets()[1]);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(h.noteSidebandAttached).not.toHaveBeenCalled();
  });

  it('the disconnected mark of the old connection lands late: the new one still reads as connected', async () => {
    const ws = await call();
    h.latency = 6_000;
    await drop(ws);
    await vi.advanceTimersByTimeAsync(2_000);
    h.latency = 0;
    await open(sockets()[1]);
    expect(h.mark.connected).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.mark.connected).toBe(true);
    // Its own close is marked.
    await drop(sockets()[1]);
    expect(h.mark.connected).toBe(false);
  });
});

describe('the vendor does not know the call on a reconnect (404, 410)', () => {
  const noPage = () => {
    expect(h.sendCrisisAlert).not.toHaveBeenCalled();
    expect(h.serverEndSession).not.toHaveBeenCalled();
  };

  it.each([404, 410])('HTTP %i, a slow database and an ending under way: no page once it shows', async (code) => {
    const ws = await call();
    h.latency = 1_200;
    await drop(ws);
    await vi.advanceTimersByTimeAsync(2_000);
    await reject(sockets()[1], code);
    await vi.advanceTimersByTimeAsync(4_000);
    h.status = 'ended';
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(h.dialledAt).toHaveLength(1);
    noPage();
  });

  it('the end was asked for here and the database fails: no page, also when the row still says active later', async () => {
    const ws = await call();
    say('fails', 'fails');
    noteEndRequested(ID);
    await drop(ws);
    await vi.advanceTimersByTimeAsync(2_000);
    await reject(sockets()[1], 404);
    say('active');
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(h.sendCrisisAlert).not.toHaveBeenCalled();
  });

  it('the end asked for here is put on the row once the database allows it, once, for the cause the browser named', async () => {
    const ws = await call();
    say('fails', 'fails');
    noteEndRequested(ID, 'page_closed');
    await drop(ws);
    await vi.advanceTimersByTimeAsync(2_000);
    await reject(sockets()[1], 410);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.serverEndSession).not.toHaveBeenCalled();
    say('active');
    h.serverEndSession.mockRejectedValueOnce(new Error('update failed'));
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(h.serverEndSession.mock.calls).toEqual([
      [ID, { endedBy: 'user', reason: 'page_closed' }],
      [ID, { endedBy: 'user', reason: 'page_closed' }],
    ]);
    expect(h.sendCrisisAlert).not.toHaveBeenCalled();
  });

  it.each(['here', 'by another instance'])(
    'the end was asked for, but the call is monitored again %s: left alone',
    async (where) => {
      const ws = await call();
      say('fails', 'fails');
      noteEndRequested(ID, 'page_closed');
      await drop(ws);
      await vi.advanceTimersByTimeAsync(2_000);
      await reject(sockets()[1], 404);
      if (where === 'here') vi.spyOn(sidebandManager, 'isConnected').mockReturnValue(true);
      else h.beatenElsewhere = true;
      say('active');
      await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
      noPage();
    },
  );

  it('nothing shows that it ended: ended and paged after the wait', async () => {
    const ws = await call();
    h.latency = 1_200;
    await drop(ws);
    await vi.advanceTimersByTimeAsync(2_000);
    await reject(sockets()[1], 404);
    await vi.advanceTimersByTimeAsync(14_000);
    noPage();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.sendCrisisAlert).toHaveBeenCalledTimes(1);
    expect(h.serverEndSession).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['404, the status read as active without delay', 404, 0, false],
    ['401 on a slow database', 401, 1_200, false],
    ['401 although the end was asked for', 401, 0, true],
  ])('%s: ended and paged at once, as before', async (_name, code, latency, asked) => {
    const ws = await call();
    h.latency = latency;
    await drop(ws);
    await vi.advanceTimersByTimeAsync(2_000);
    h.latency = 0;
    if (asked) noteEndRequested(ID);
    await reject(sockets()[1], code);
    expect(h.sendCrisisAlert).toHaveBeenCalledTimes(1);
    expect(h.serverEndSession).toHaveBeenCalledTimes(1);
  });

  it('a request to end does not stop a reconnect or the page of a call whose monitoring is lost', async () => {
    const ws = await call();
    noteEndRequested(ID);
    await drop(ws);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.dialledAt).toHaveLength(3);
    expect(h.sendCrisisAlert).toHaveBeenCalledTimes(1);
  });
});

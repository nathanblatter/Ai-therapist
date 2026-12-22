// Harness PRD row 18b, review finding F2: a call that FINISHED is not a
// monitoring gap. The real sideband manager and the real gap watch, over a
// faked watch table (the SQL itself runs in
// db/harnessState.queries.live.test.ts). The therapy session row stays
// ACTIVE throughout, as it does until the abandon check: what must tell "the
// call is over" from "the sideband was lost" is what the manager saw.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

interface WatchRow {
  seen_at: number;
  closed: string | null;
  unmonitored: boolean;
}
const db = vi.hoisted(() => ({
  watch: new Map<string, unknown>(),
  /** Sessions with a medium or high turn on record. */
  risk: new Set<string>(),
  /** The database refuses the write that a call finished. */
  closeFails: false,
  /** `sideband_gap` / `unmonitored` events on record, by session, with when. */
  declaredAt: new Map<string, number>(),
  /** Sessions whose declaration a late close corrected. */
  corrected: [] as string[],
}));
const m = vi.hoisted(() => ({
  noteIntegrityEvent: vi.fn(),
  emit: vi.fn(),
  sendCrisisAlert: vi.fn(),
  deliverPendingSteer: vi.fn(),
  sweepOwedSteers: vi.fn(),
}));
const { WS_OPEN, fakeWs } = vi.hoisted(() => ({
  WS_OPEN: 1,
  fakeWs: () => ({ on: vi.fn(), send: vi.fn(), ping: vi.fn(), close: vi.fn(), readyState: 1 }),
}));
const watch = () => db.watch as Map<string, WatchRow>;

vi.mock('ws', () => {
  const ctor = vi.fn(function () {
    return fakeWs();
  });
  (ctor as unknown as { OPEN: number }).OPEN = WS_OPEN;
  return { default: ctor };
});
// The session row: active the whole time.
vi.mock('../config/db.js', () => ({
  pool: { query: vi.fn(async () => ({ rows: [{ status: 'active' }], rowCount: 1 })) },
}));
vi.mock('../db/index.js', () => ({ getSessionOfferedToolNames: vi.fn(async () => null) }));
vi.mock('../db/liveUsage.queries.js', () => ({ recordLiveUsage: vi.fn() }));
vi.mock('./crisisPipeline.service.js', () => ({ runCrisisPipeline: vi.fn() }));
vi.mock('./toolRegistry.service.js', () => ({
  toolRegistry: { executeTool: vi.fn(), getEnabledToolDefinitions: vi.fn(async () => []) },
}));
vi.mock('../utils/adminBroadcast.js', () => ({
  broadcastAdminEventForSession: (...args: unknown[]) => {
    m.emit(...args);
    return Promise.resolve();
  },
}));
vi.mock('../utils/safetyIdentifier.js', () => ({ safetyIdentifierForSession: vi.fn() }));
vi.mock('../utils/sessionHelpers.js', () => ({ getSystemConfig: vi.fn(async () => ({})), getActiveModality: vi.fn() }));
vi.mock('./crisisDetection.service.js', () => ({ logInterventionAction: vi.fn(async () => undefined) }));
vi.mock('./crisisAlert.service.js', () => ({ sendCrisisAlert: m.sendCrisisAlert }));
vi.mock('./crisisPaging.service.js', () => ({ pageVendorTermination: vi.fn() }));
vi.mock('./sessionIntegrity.service.js', () => ({ noteIntegrityEvent: m.noteIntegrityEvent }));
vi.mock('./crisisIntervention.service.js', () => ({ deliverPendingSteer: m.deliverPendingSteer }));
vi.mock('./owedSteers.service.js', () => ({ sweepOwedSteers: m.sweepOwedSteers }));
vi.mock('./healthAlert.service.js', () => ({ raiseComponentDegraded: vi.fn(), clearComponentDegraded: vi.fn() }));
// The watch table, with the rules of db/harnessState.queries.
const stateUnknown = vi.hoisted(() => ({ mark: vi.fn(async (_id: string) => true) }));
vi.mock('../db/harnessState.queries.js', () => ({
  beatSidebandWatch: vi.fn(async (ids: string[], _by: string, opts: { attach?: boolean } = {}) => {
    for (const id of ids) {
      const row = watch().get(id);
      if (!row) watch().set(id, { seen_at: Date.now(), closed: null, unmonitored: false });
      else if (row.closed === null || opts.attach) {
        row.seen_at = Date.now();
        row.unmonitored = false;
        if (opts.attach) row.closed = null;
      }
    }
    return [];
  }),
  GAP_MAX_AGE_SECONDS: 7200,
  closeSidebandWatch: vi.fn(
    async (id: string, reason: string, opts: { finishedMsAgo?: number; correct?: boolean } = {}) => {
      if (db.closeFails) return { outcome: 'failed', corrected: [] };
      const row = watch().get(id);
      if (!row) watch().set(id, { seen_at: Date.now(), closed: reason, unmonitored: false });
      else {
        row.closed ??= reason;
        row.unmonitored = false;
      }
      // A late write: a declaration made after the call finished was false.
      const finishedAt = Date.now() - (opts.finishedMsAgo ?? 0);
      const declared = db.declaredAt.get(id);
      if (opts.correct && declared !== undefined && declared >= finishedAt) {
        db.declaredAt.delete(id);
        db.corrected.push(id);
        return { outcome: 'written', corrected: [{ gapMs: 60_000, enforced: false, declaredAt: new Date(declared) }] };
      }
      return { outcome: 'written', corrected: [] };
    },
  ),
  takeAttachGaps: vi.fn(async () => []),
  getCalmGapCandidates: vi.fn(async () => []),
  settleEnforcement: vi.fn(async () => true),
  harnessStateKnownMissing: vi.fn(() => false),
  getEnforcementPending: vi.fn(async () => []),
  claimEnforcement: vi.fn(async () => false),
  recordInstanceBoot: vi.fn(async () => true),
  instanceBootedWithin: vi.fn(async () => false),
  markCallStateUnknown: stateUnknown.mark,
  getGapCandidates: vi.fn(async (afterSeconds: number) =>
    [...watch()]
      .filter(
        ([id, r]) =>
          r.closed === null && !r.unmonitored && Date.now() - r.seen_at > afterSeconds * 1000 && db.risk.has(id),
      )
      .map(([id, r]) => ({
        session_id: id,
        gap_ms: Date.now() - r.seen_at,
        risk_on_record: true,
        steer_owed: false,
      })),
  ),
  claimUnmonitored: vi.fn(async (input: { sessionId: string; afterSeconds: number }) => {
    const r = watch().get(input.sessionId);
    if (!r || r.closed !== null || r.unmonitored || Date.now() - r.seen_at <= input.afterSeconds * 1000) return null;
    r.unmonitored = true;
    db.declaredAt.set(input.sessionId, Date.now());
    return { gapMs: Date.now() - r.seen_at };
  }),
  getUnmonitoredNow: vi.fn(async () => {
    const open = [...watch().values()].filter((r) => r.unmonitored && r.closed === null);
    return { sessions: open.length, longestGapMs: 0, since: open.length ? new Date() : null };
  }),
}));

import { sidebandManager } from './sidebandManager.service.js';
import {
  declareUnmonitored,
  runSidebandGapWatch,
  startSidebandGapWatch,
  stopSidebandGapWatch,
  _pendingCloseCountForTests,
  _resetSidebandGapWatchForTests,
} from './sidebandGapWatch.service.js';
import { _forceHarnessStateSwitchForTests, SIDEBAND_GAP_ENFORCEMENT_CONFIG_KEY } from './harnessStateSwitches.js';
import { vendorHealthSnapshot, _resetVendorHealthForTests, noteVendorSuccess } from './vendorHealth.service.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sb = sidebandManager as any;
const flush = async () => {
  for (let i = 0; i < 6; i++) await vi.advanceTimersByTimeAsync(0);
};
let n = 0;

/** A voice call with risk on record whose sideband this process holds. */
async function riskCall(): Promise<string> {
  const id = `s-call-over-${++n}`;
  db.risk.add(id);
  await sidebandManager.connect(id, `live_${id}`, 'sk-test', {
    model: 'gpt-live',
    backendModel: 'gpt-backend',
    initialAttach: true,
  });
  await sb.handleOpen(id, `live_${id}`);
  await flush();
  expect(watch().get(id)).toMatchObject({ closed: null, unmonitored: false });
  return id;
}
/** A minute passes with no heartbeat, and every instance's watch runs. */
async function aMinuteLater() {
  await vi.advanceTimersByTimeAsync(60_000);
  const out = await runSidebandGapWatch({ judge: true });
  await flush();
  return out;
}
const gapEvents = () => m.noteIntegrityEvent.mock.calls.filter((c) => c[0].kind === 'sideband_gap');
const gapNotices = () => m.emit.mock.calls.filter((c) => c[1] === 'session:crisis-harness-state');

beforeEach(() => {
  // A booted server runs the watch. Started on the real clock, so its own
  // interval never fires inside a test: the passes are run by hand.
  startSidebandGapWatch();
  vi.useFakeTimers();
  vi.clearAllMocks();
  watch().clear();
  db.risk.clear();
  db.closeFails = false;
  db.declaredAt.clear();
  db.corrected.length = 0;
  _resetSidebandGapWatchForTests();
  _resetVendorHealthForTests();
  noteVendorSuccess('sideband');
  (global as unknown as { io: unknown }).io = { to: () => ({ emit: vi.fn() }) };
  m.deliverPendingSteer.mockResolvedValue(false);
  m.sweepOwedSteers.mockResolvedValue({ closed: 0, sessionsOwed: [] });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(async () => {
  stopSidebandGapWatch();
  _forceHarnessStateSwitchForTests(SIDEBAND_GAP_ENFORCEMENT_CONFIG_KEY, null);
  (global as unknown as { io: unknown }).io = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe.each([false, true])('a call that ended normally, session row still active (enforcement %s)', (enforced) => {
  beforeEach(() => _forceHarnessStateSwitchForTests(SIDEBAND_GAP_ENFORCEMENT_CONFIG_KEY, enforced));

  const nothingDeclared = async (id: string, reason: string) => {
    expect(sidebandManager.callFinished(id)).toBe(true);
    expect(watch().get(id)).toMatchObject({ closed: reason, unmonitored: false });
    const out = await aMinuteLater();
    expect(out.declared).toBe(0);
    expect(gapEvents()).toEqual([]);
    expect(gapNotices()).toEqual([]);
    expect(m.sendCrisisAlert).not.toHaveBeenCalled();
    expect(vendorHealthSnapshot().status).toBe('ok');
    // And it stays that way.
    expect((await aMinuteLater()).declared).toBe(0);
  };

  it('the call ended normally: the server ended it (disconnect)', async () => {
    const id = await riskCall();
    const ending = sidebandManager.disconnect(id, { graceMs: 0 });
    await flush();
    await ending;
    await flush();
    await nothingDeclared(id, 'server_ended');
  });

  it('the vendor closed the call (session.closed), then the socket dropped abnormally', async () => {
    const id = await riskCall();
    await sb.handleEvent(id, { type: 'session.closed', reason: 'completed', usage: { seconds: 60 } });
    await sb.handleClose(id, 1006, Buffer.from(''));
    await flush();
    await nothingDeclared(id, 'vendor_closed');
  });

  it('the vendor CUT the call for content', async () => {
    const id = await riskCall();
    await sb.handleEvent(id, { type: 'session.closed', reason: 'content' });
    await sb.handleClose(id, 1006, Buffer.from(''));
    await flush();
    await nothingDeclared(id, 'vendor_content_close');
  });
});

describe('the call is known to be over BEFORE its last turn is scored', () => {
  it('session.closed marks the call finished before the transcript is flushed', async () => {
    const id = await riskCall();
    const state = sb.sessions.get(id);
    let finishedAtFlush: boolean | null = null;
    const realFlush = state.userTranscript.flush.bind(state.userTranscript);
    state.userTranscript.flush = () => {
      finishedAtFlush = sidebandManager.callFinished(id);
      return realFlush();
    };
    await sb.handleEvent(id, { type: 'session.closed', reason: 'content' });
    expect(finishedAtFlush).toBe(true);
  });

  // Audit 484 recount 3, row 25: the server keeps how the vendor closed the
  // call, for a hand-off whose browser gives another reason.
  it.each([
    ['content', 'safety'],
    ['expired', 'not_safety'],
    ['a_reason_nobody_knows', 'unknown'],
  ])("session.closed with reason '%s': the server holds the close as %s", async (reason, held) => {
    const { readVendorCloseClass } = await import('./vendorCutEvidence.js');
    const id = await riskCall();
    await sb.handleEvent(id, { type: 'session.closed', reason });
    expect(await readVendorCloseClass(id)).toBe(held);
  });

  it('a call that is running, and one this process never held, are not "finished"', async () => {
    const id = await riskCall();
    expect(sidebandManager.callFinished(id)).toBe(false);
    expect(sidebandManager.callFinished('never-seen')).toBe(false);
  });
});

describe("R4: another backend's call (Grok) is answered by that backend", () => {
  afterEach(() => sidebandManager._clearDelegatesForTests());

  it('the delegate says its upstream closed: finished, for a session it still owns and for one it has let go', () => {
    const over = new Set(['grok-owned', 'grok-gone']);
    sidebandManager.registerDelegate({
      owns: (id: string) => id === 'grok-owned' || id === 'grok-live',
      callFinished: (id: string) => over.has(id),
    } as unknown as Parameters<typeof sidebandManager.registerDelegate>[0]);
    expect(sidebandManager.callFinished('grok-owned')).toBe(true);
    expect(sidebandManager.callFinished('grok-gone')).toBe(true);
    expect(sidebandManager.callFinished('grok-live')).toBe(false);
  });

  it('a delegate that cannot say (an older one), or that throws, is "not known": false', () => {
    sidebandManager.registerDelegate({ owns: () => true } as unknown as Parameters<
      typeof sidebandManager.registerDelegate
    >[0]);
    sidebandManager.registerDelegate({
      owns: () => false,
      callFinished: () => {
        throw new Error('boom');
      },
    } as unknown as Parameters<typeof sidebandManager.registerDelegate>[0]);
    expect(sidebandManager.callFinished('grok-x')).toBe(false);
  });
});

describe('REAL sideband loss is still a gap', () => {
  it('the socket drops abnormally with no session.closed and never comes back: declared, recorded, staff told', async () => {
    const id = await riskCall();
    vi.spyOn(sidebandManager, 'connect').mockRejectedValue(new Error('vendor unreachable'));
    await sb.handleClose(id, 1006, Buffer.from(''));
    await flush();
    expect(sidebandManager.callFinished(id)).toBe(false);
    expect(watch().get(id)).toMatchObject({ closed: null });
    const out = await aMinuteLater();
    expect(out.declared).toBe(1);
    expect(gapEvents()).toHaveLength(1);
    expect(gapEvents()[0][0]).toMatchObject({ sessionId: id, reason: 'unmonitored' });
    expect(gapNotices()).toHaveLength(1);
    expect(vendorHealthSnapshot().status).toBe('degraded');
  });

  it('the process that held the sideband died (nothing saw the call finish): declared by another instance', async () => {
    const id = `s-call-over-${++n}`;
    db.risk.add(id);
    // The dead process's last heartbeat.
    watch().set(id, { seen_at: Date.now(), closed: null, unmonitored: false });
    expect((await aMinuteLater()).declared).toBe(1);
    expect(gapEvents()[0][0]).toMatchObject({ sessionId: id });
  });

  it('a declared gap whose call is then seen to finish: the health reading clears', async () => {
    const id = `s-call-over-${++n}`;
    db.risk.add(id);
    watch().set(id, { seen_at: Date.now(), closed: null, unmonitored: false });
    await aMinuteLater();
    expect(vendorHealthSnapshot().status).toBe('degraded');
    await sidebandManager.disconnect(id);
    await flush();
    await runSidebandGapWatch({ judge: true });
    expect(vendorHealthSnapshot().status).toBe('ok');
  });

  it('a new attach after a finished call is a live call again, and its loss is judged', async () => {
    const id = await riskCall();
    await sb.handleEvent(id, { type: 'session.closed', reason: 'completed' });
    await sb.handleClose(id, 1000, Buffer.from(''));
    await flush();
    expect(watch().get(id)).toMatchObject({ closed: 'vendor_closed' });
    // The vendor said it was over: its state is known.
    expect(stateUnknown.mark).not.toHaveBeenCalledWith(id);
    await sidebandManager.connect(id, `live_${id}_2`, 'sk-test', { model: 'gpt-live', backendModel: 'gpt-backend' });
    await sb.handleOpen(id, `live_${id}_2`);
    await flush();
    expect(sidebandManager.callFinished(id)).toBe(false);
    expect(watch().get(id)).toMatchObject({ closed: null });
  });
});

describe('a process that does not run the watch (the red-team harness child, a unit test)', () => {
  it('writes no heartbeat and no close: another server on the same database has nothing of its to judge', async () => {
    stopSidebandGapWatch();
    const id = `s-call-over-${++n}`;
    await sidebandManager.connect(id, `live_${id}`, 'sk-test', {
      model: 'gpt-live',
      backendModel: 'gpt-backend',
      initialAttach: true,
    });
    await sb.handleOpen(id, `live_${id}`);
    await flush();
    const ending = sidebandManager.disconnect(id, { graceMs: 0 });
    await flush();
    await ending;
    await flush();
    expect(watch().has(id)).toBe(false);
  });
});

// Review R2: a socket that closes WITHOUT session.closed does not confirm
// the session ended (docs/gpt-live.md), whatever its close code. Such a call
// is not marked finished: the gap watch, its backstop, keeps judging it.
describe('R2: a socket close with no session.closed is "state unknown", whatever the code', () => {
  it.each([1000, 1001, 1005, 1006, 1011])(
    'close code %i: not finished, the row stays open, and the watch declares it',
    async (code) => {
      const id = await riskCall();
      vi.spyOn(sidebandManager, 'connect').mockRejectedValue(new Error('vendor unreachable'));
      await sb.handleClose(id, code, Buffer.from(''));
      await flush();
      expect(sidebandManager.callFinished(id)).toBe(false);
      expect(watch().get(id)).toMatchObject({ closed: null });
      const out = await aMinuteLater();
      expect(out.declared).toBe(1);
      expect(gapEvents()[0][0]).toMatchObject({ sessionId: id, reason: 'unmonitored' });
      expect(gapNotices()).toHaveLength(1);
    },
  );

  it('a bare 1000 still schedules NO reconnect (unchanged), and says loudly that the state is unknown', async () => {
    const id = await riskCall();
    const connect = vi.spyOn(sidebandManager, 'connect').mockRejectedValue(new Error('should not be called'));
    await sb.handleClose(id, 1000, Buffer.from(''));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(connect).not.toHaveBeenCalled();
    expect(
      vi
        .mocked(console.error)
        .mock.calls.map((c) => String(c[0]))
        .join('\n'),
    ).toContain('closed normally (1000) WITHOUT session.closed');
    // On the watch row too: a calm gap after it is "not known", not a gap.
    await vi.waitFor(() => expect(stateUnknown.mark).toHaveBeenCalledWith(id));
  });

  it.each([1001, 1005, 1006, 1011])(
    'close code %i with no session.closed still schedules the reconnect',
    async (code) => {
      const id = await riskCall();
      const connect = vi.spyOn(sidebandManager, 'connect').mockRejectedValue(new Error('vendor unreachable'));
      await sb.handleClose(id, code, Buffer.from(''));
      await vi.advanceTimersByTimeAsync(20_000);
      expect(connect).toHaveBeenCalled();
    },
  );

  it.each([1000, 1001, 1005, 1006, 1011])(
    'close code %i AFTER session.closed: finished, never declared, no reconnect',
    async (code) => {
      const id = await riskCall();
      const connect = vi.spyOn(sidebandManager, 'connect').mockRejectedValue(new Error('should not be called'));
      await sb.handleEvent(id, { type: 'session.closed', reason: 'completed' });
      await sb.handleClose(id, code, Buffer.from(''));
      await flush();
      expect(sidebandManager.callFinished(id)).toBe(true);
      expect(watch().get(id)).toMatchObject({ closed: 'vendor_closed' });
      expect((await aMinuteLater()).declared).toBe(0);
      expect(connect).not.toHaveBeenCalled();
    },
  );
});

// Review R1: "the call finished" reaches the database through a write that
// can fail. The instance that saw it finish never declares it; the write is
// retried until it lands; and a declaration another instance made in the
// meantime is corrected when it does.
describe('R1: the write that the call finished FAILS', () => {
  /** Another app instance: it holds no socket for the call and saw nothing. */
  const otherInstance = {
    isConnected: () => false,
    callFinished: () => false,
    endUnmonitoredSession: vi.fn(async () => undefined),
  } as unknown as Parameters<typeof declareUnmonitored>[1];
  const candidateFor = (id: string) => ({
    session_id: id,
    gap_ms: Date.now() - watch().get(id)!.seen_at,
    risk_on_record: true,
    steer_owed: false,
  });

  it.each([false, true])(
    'SAME INSTANCE (enforcement %s): session.closed seen, write fails, the sweep runs: nothing is declared, ended or paged',
    async (enforced) => {
      _forceHarnessStateSwitchForTests(SIDEBAND_GAP_ENFORCEMENT_CONFIG_KEY, enforced);
      const id = await riskCall();
      db.closeFails = true;
      await sb.handleEvent(id, { type: 'session.closed', reason: 'completed' });
      await sb.handleClose(id, 1006, Buffer.from(''));
      await flush();
      // The database still shows an open row.
      expect(watch().get(id)).toMatchObject({ closed: null });
      expect(sidebandManager.callFinished(id)).toBe(true);
      for (let i = 0; i < 3; i++) {
        const out = await aMinuteLater();
        expect(out.declared).toBe(0);
      }
      expect(gapEvents()).toEqual([]);
      expect(gapNotices()).toEqual([]);
      expect(m.sendCrisisAlert).not.toHaveBeenCalled();
      expect(_pendingCloseCountForTests()).toBe(1);
      // The database is back: the retry lands and the row is closed.
      db.closeFails = false;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(watch().get(id)).toMatchObject({ closed: 'vendor_closed' });
      expect(_pendingCloseCountForTests()).toBe(0);
    },
  );

  it('the disconnect that follows a failed write does not start a second write, and the first is still retried', async () => {
    const id = await riskCall();
    db.closeFails = true;
    await sb.handleEvent(id, { type: 'session.closed', reason: 'completed' });
    const ending = sidebandManager.disconnect(id, { graceMs: 0 });
    await flush();
    await ending;
    await flush();
    expect(_pendingCloseCountForTests()).toBe(1);
    db.closeFails = false;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(watch().get(id)).toMatchObject({ closed: 'vendor_closed' });
  });

  it('ANOTHER INSTANCE declares it, then the write lands: the declaration is corrected, staff are told, the health reading clears', async () => {
    const id = await riskCall();
    db.closeFails = true;
    await sb.handleEvent(id, { type: 'session.closed', reason: 'completed' });
    await sb.handleClose(id, 1006, Buffer.from(''));
    await flush();
    // The other instance sees an open row with no heartbeat for a minute.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await declareUnmonitored(candidateFor(id), otherInstance)).toBe(true);
    expect(gapEvents()).toHaveLength(1);
    expect(gapEvents()[0][0]).toMatchObject({ sessionId: id, reason: 'unmonitored' });
    expect(watch().get(id)).toMatchObject({ unmonitored: true, closed: null });
    await runSidebandGapWatch({ judge: false });
    expect(vendorHealthSnapshot().status).toBe('degraded');
    // The write of the instance that saw the call finish lands.
    db.closeFails = false;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(watch().get(id)).toMatchObject({ unmonitored: false, closed: 'vendor_closed' });
    expect(db.corrected).toEqual([id]);
    const corrections = gapNotices().filter((c) => c[2].status === 'corrected');
    expect(corrections).toHaveLength(1);
    expect(corrections[0][2].message).toContain('its call had already finished when that was declared');
    await runSidebandGapWatch({ judge: true });
    expect(vendorHealthSnapshot().status).toBe('ok');
  });
});

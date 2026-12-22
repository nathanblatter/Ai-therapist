// Harness PRD row 18b (ai-therapist-494): a sustained sideband gap on a risk
// session is read and acted on. Staff-facing recording is unconditional; the
// session is ended as unmonitored only with sideband_gap_enforcement on.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const m = vi.hoisted(() => ({
  beatSidebandWatch: vi.fn(),
  claimUnmonitored: vi.fn(),
  closeSidebandWatch: vi.fn(),
  takeAttachGaps: vi.fn(),
  getEnforcementPending: vi.fn(),
  claimEnforcement: vi.fn(),
  recordInstanceBoot: vi.fn(),
  instanceBootedWithin: vi.fn(),
  getGapCandidates: vi.fn(),
  getUnmonitoredNow: vi.fn(),
  sweepOwedSteers: vi.fn(),
  deliverPendingSteer: vi.fn(),
  noteIntegrityEvent: vi.fn(),
  emit: vi.fn(),
  raise: vi.fn(),
  clear: vi.fn(),
  sideband: {
    getActiveConnections: vi.fn(() => [] as string[]),
    getDelegationMode: vi.fn((_id: string): string | null => 'responses'),
    isConnected: vi.fn(() => false),
    callFinished: vi.fn((_id: string) => false),
    endUnmonitoredSession: vi.fn(async () => undefined),
  },
}));

vi.mock('../db/harnessState.queries.js', () => ({
  beatSidebandWatch: m.beatSidebandWatch,
  claimUnmonitored: m.claimUnmonitored,
  closeSidebandWatch: m.closeSidebandWatch,
  takeAttachGaps: m.takeAttachGaps,
  getEnforcementPending: m.getEnforcementPending,
  claimEnforcement: m.claimEnforcement,
  recordInstanceBoot: m.recordInstanceBoot,
  instanceBootedWithin: m.instanceBootedWithin,
  GAP_MAX_AGE_SECONDS: 7200,
  getGapCandidates: m.getGapCandidates,
  getUnmonitoredNow: m.getUnmonitoredNow,
}));
vi.mock('./owedSteers.service.js', () => ({ sweepOwedSteers: m.sweepOwedSteers }));
vi.mock('./crisisIntervention.service.js', () => ({ deliverPendingSteer: m.deliverPendingSteer }));
vi.mock('./sidebandManager.service.js', () => ({ sidebandManager: m.sideband }));
vi.mock('./sessionIntegrity.service.js', () => ({ noteIntegrityEvent: m.noteIntegrityEvent }));
vi.mock('./healthAlert.service.js', () => ({ raiseComponentDegraded: m.raise, clearComponentDegraded: m.clear }));
vi.mock('../utils/adminBroadcast.js', () => ({
  broadcastAdminEventForSession: (...args: unknown[]) => {
    m.emit(...args);
    return Promise.resolve();
  },
}));

import {
  runSidebandGapWatch,
  declareUnmonitored,
  noteSidebandAttached,
  noteSidebandCallOver,
  startSidebandGapWatch,
  stopSidebandGapWatch,
  SIDEBAND_UNMONITORED_AFTER_MS,
  SIDEBAND_BEAT_MS,
  RESTART_GRACE_S,
  ENFORCEMENT_DEFER_MAX_MS,
  CLOSE_RETRY_BASE_MS,
  CLOSE_RETRY_MAX_MS,
  _pendingCloseCountForTests,
  _resetSidebandGapWatchForTests,
} from './sidebandGapWatch.service.js';
import { _forceHarnessStateSwitchForTests, SIDEBAND_GAP_ENFORCEMENT_CONFIG_KEY } from './harnessStateSwitches.js';
import { vendorHealthSnapshot, noteVendorSuccess, _resetVendorHealthForTests } from './vendorHealth.service.js';
import type { GapCandidate } from '../db/harnessState.queries.js';

type Sideband = Parameters<typeof declareUnmonitored>[1];
const sideband = m.sideband as unknown as Sideband;
const candidate = (over: Partial<GapCandidate> = {}): GapCandidate => ({
  session_id: 'sess_gap_1',
  gap_ms: 41_000,
  risk_on_record: true,
  steer_owed: false,
  ...over,
});
const enforce = (on: boolean) => _forceHarnessStateSwitchForTests(SIDEBAND_GAP_ENFORCEMENT_CONFIG_KEY, on);
const notices = () => m.emit.mock.calls.filter((c) => c[1] === 'session:crisis-harness-state').map((c) => c[2]);

beforeEach(() => {
  vi.clearAllMocks();
  _resetVendorHealthForTests();
  (global as unknown as { io: unknown }).io = {};
  m.beatSidebandWatch.mockResolvedValue([]);
  m.claimUnmonitored.mockResolvedValue({ gapMs: 41_000 });
  m.closeSidebandWatch.mockResolvedValue({ outcome: 'written', corrected: [] });
  m.takeAttachGaps.mockResolvedValue([]);
  m.getEnforcementPending.mockResolvedValue([]);
  m.claimEnforcement.mockResolvedValue(true);
  m.recordInstanceBoot.mockResolvedValue(true);
  m.instanceBootedWithin.mockResolvedValue(false);
  m.sideband.callFinished.mockReturnValue(false);
  _resetSidebandGapWatchForTests();
  m.getGapCandidates.mockResolvedValue([]);
  m.getUnmonitoredNow.mockResolvedValue({ sessions: 0, longestGapMs: 0, since: null });
  m.sweepOwedSteers.mockResolvedValue({ closed: 0, sessionsOwed: [] });
  m.deliverPendingSteer.mockResolvedValue(true);
  m.sideband.getActiveConnections.mockReturnValue([]);
  m.sideband.isConnected.mockReturnValue(false);
  m.sideband.getDelegationMode.mockReturnValue('responses');
  enforce(false);
});
afterEach(() => {
  _forceHarnessStateSwitchForTests(SIDEBAND_GAP_ENFORCEMENT_CONFIG_KEY, null);
  (global as unknown as { io: unknown }).io = undefined;
});

describe('the declared time', () => {
  it('is 30 seconds, longer than the reconnect attempts and several heartbeats', () => {
    expect(SIDEBAND_UNMONITORED_AFTER_MS).toBe(30_000);
    expect(SIDEBAND_UNMONITORED_AFTER_MS).toBeGreaterThan(2_000 + 4_000 + 6_000);
    expect(SIDEBAND_UNMONITORED_AFTER_MS).toBeGreaterThanOrEqual(3 * SIDEBAND_BEAT_MS);
  });
});

describe('switch OFF (the default): recorded and alerted, nothing a participant sees changes', () => {
  it('a sustained gap on a risk session: integrity event with the length, a dashboard notice, NO end and NO page', async () => {
    expect(await declareUnmonitored(candidate(), sideband)).toBe(true);
    expect(m.claimUnmonitored).toHaveBeenCalledWith({
      sessionId: 'sess_gap_1',
      afterSeconds: 30,
      basis: 'risk_on_record',
      enforced: false,
      enforcePending: false,
    });
    expect(m.noteIntegrityEvent).toHaveBeenCalledWith({
      sessionId: 'sess_gap_1',
      kind: 'sideband_gap',
      reason: 'unmonitored',
      detail: { gap_ms: 41_000, basis: 'risk_on_record', steer_owed: false, enforced: false, declared_after_s: 30 },
    });
    expect(notices()).toEqual([expect.objectContaining({ sessionId: 'sess_gap_1', status: 'unmonitored' })]);
    expect(String((notices()[0] as { message: string }).message)).toMatch(/down for 41 s/);
    expect(m.sideband.endUnmonitoredSession).not.toHaveBeenCalled();
  });

  it('an owed steer alone is a basis', async () => {
    await declareUnmonitored(candidate({ risk_on_record: false, steer_owed: true }), sideband);
    expect(m.claimUnmonitored).toHaveBeenCalledWith(expect.objectContaining({ basis: 'steer_owed' }));
    expect(m.sideband.endUnmonitoredSession).not.toHaveBeenCalled();
  });
});

describe('switch ON: the session is treated as unmonitored', () => {
  beforeEach(() => enforce(true));

  it('ends it through the existing fail-closed path, after recording and telling staff', async () => {
    expect(await declareUnmonitored(candidate(), sideband)).toBe(true);
    expect(m.noteIntegrityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'unmonitored', detail: expect.objectContaining({ enforced: true }) }),
    );
    expect(notices()).toEqual([expect.objectContaining({ status: 'unmonitored_ended' })]);
    expect(m.sideband.endUnmonitoredSession).toHaveBeenCalledTimes(1);
    expect(m.sideband.endUnmonitoredSession).toHaveBeenCalledWith(
      'sess_gap_1',
      'no monitoring connection for 41 s on a session with risk on record',
    );
  });
});

describe('once, by one instance, and only while the gap stands', () => {
  it.each([true, false])(
    'another instance won the claim, or a heartbeat landed (enforcement %s): nothing',
    async (on) => {
      enforce(on);
      m.claimUnmonitored.mockResolvedValue(null);
      expect(await declareUnmonitored(candidate(), sideband)).toBe(false);
      expect(m.noteIntegrityEvent).not.toHaveBeenCalled();
      expect(notices()).toEqual([]);
      expect(m.sideband.endUnmonitoredSession).not.toHaveBeenCalled();
    },
  );

  it('this instance holds the sideband open (its beat is late): not declared, not even claimed', async () => {
    enforce(true);
    m.sideband.isConnected.mockReturnValue(true);
    expect(await declareUnmonitored(candidate(), sideband)).toBe(false);
    expect(m.claimUnmonitored).not.toHaveBeenCalled();
    expect(m.sideband.endUnmonitoredSession).not.toHaveBeenCalled();
  });

  it('never throws', async () => {
    m.claimUnmonitored.mockRejectedValue(new Error('db down'));
    expect(await declareUnmonitored(candidate(), sideband)).toBe(false);
  });
});

describe('one pass', () => {
  it('beats for the sidebands this instance holds, and judges with the declared time', async () => {
    m.sideband.getActiveConnections.mockReturnValue(['a', 'b']);
    m.getGapCandidates.mockResolvedValue([candidate()]);
    const out = await runSidebandGapWatch({ judge: true });
    expect(m.beatSidebandWatch).toHaveBeenCalledWith(['a', 'b'], expect.any(String));
    expect(m.getGapCandidates).toHaveBeenCalledWith(30);
    expect(out).toMatchObject({ beat: 2, declared: 1 });
  });

  it("another backend's voice session (Grok: proxied through this server) is never given a heartbeat, so never judged", async () => {
    m.sideband.getActiveConnections.mockReturnValue(['live-a', 'grok-b']);
    m.sideband.getDelegationMode.mockImplementation((id: string) => (id === 'grok-b' ? null : 'responses'));
    const out = await runSidebandGapWatch({ judge: false });
    expect(m.beatSidebandWatch).toHaveBeenCalledWith(['live-a'], expect.any(String));
    expect(out.beat).toBe(1);
  });

  it('does not judge until the process has had time to re-attach after a start', async () => {
    m.getGapCandidates.mockResolvedValue([candidate()]);
    const out = await runSidebandGapWatch({ judge: false });
    expect(m.getGapCandidates).not.toHaveBeenCalled();
    expect(out.declared).toBe(0);
  });

  it('retries an owed steer for a session it holds (an injection that threw is not left for a reconnect)', async () => {
    m.sweepOwedSteers.mockResolvedValue({ closed: 0, sessionsOwed: ['mine', 'elsewhere'] });
    m.sideband.isConnected.mockImplementation(((id: string) => id === 'mine') as unknown as () => boolean);
    const out = await runSidebandGapWatch({ judge: false });
    expect(m.deliverPendingSteer.mock.calls).toEqual([['mine', 'sweep']]);
    expect(out.delivered).toBe(1);
  });

  it('a heartbeat that ends a declared gap tells staff monitoring is back, with the length', async () => {
    m.beatSidebandWatch.mockResolvedValue([{ session_id: 'back', gap_ms: 95_000 }]);
    const out = await runSidebandGapWatch({ judge: false });
    expect(out.recovered).toBe(1);
    expect(notices()).toEqual([expect.objectContaining({ sessionId: 'back', status: 'monitoring_back' })]);
    expect(String((notices()[0] as { message: string }).message)).toMatch(/after 95 s/);
  });

  it('a pass whose reads all fail declares nothing and throws nothing', async () => {
    m.beatSidebandWatch.mockResolvedValue(null);
    m.getGapCandidates.mockResolvedValue(null);
    m.getUnmonitoredNow.mockResolvedValue(null);
    await expect(runSidebandGapWatch({ judge: true })).resolves.toMatchObject({ declared: 0 });
  });
});

describe('what the sideband manager tells the watch', () => {
  afterEach(() => stopSidebandGapWatch());
  const settle = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  };

  it('an attach beats at once, as an ATTACH (it re-opens a row closed by an earlier call)', async () => {
    startSidebandGapWatch();
    noteSidebandAttached('s-attach');
    await settle();
    expect(m.takeAttachGaps).toHaveBeenCalledWith(['s-attach'], expect.any(String), 30);
    expect(m.beatSidebandWatch).toHaveBeenCalledWith(['s-attach'], expect.any(String), { attach: true });
    // The gap is read BEFORE the beat overwrites the last heartbeat.
    expect(m.takeAttachGaps.mock.invocationCallOrder[0]).toBeLessThan(m.beatSidebandWatch.mock.invocationCallOrder[0]);
  });

  it('a finished call is marked closed, with why', async () => {
    startSidebandGapWatch();
    noteSidebandCallOver('s-over', 'vendor_closed');
    expect(m.closeSidebandWatch).toHaveBeenCalledWith('s-over', 'vendor_closed', {
      finishedMsAgo: expect.any(Number),
      correct: false,
    });
    await settle();
    expect(_pendingCloseCountForTests()).toBe(0);
  });

  it('the same finish reported by a second path (the socket close after session.closed) writes nothing more', async () => {
    startSidebandGapWatch();
    noteSidebandCallOver('s-twice', 'vendor_closed');
    await settle();
    noteSidebandCallOver('s-twice', 'socket_closed');
    noteSidebandCallOver('s-twice', 'server_ended');
    expect(m.closeSidebandWatch).toHaveBeenCalledTimes(1);
  });

  it('the periodic beat is NOT an attach: it cannot bring a finished call back', async () => {
    m.sideband.getActiveConnections.mockReturnValue(['a']);
    await runSidebandGapWatch({ judge: false });
    expect(m.beatSidebandWatch.mock.calls[0]).toHaveLength(2);
    expect(m.takeAttachGaps).not.toHaveBeenCalled();
  });

  it('a process that does not run the watch (the red-team harness child, a unit test) writes nothing', async () => {
    noteSidebandAttached('s-harness');
    noteSidebandCallOver('s-harness', 'socket_closed');
    expect(m.beatSidebandWatch).not.toHaveBeenCalled();
    expect(m.takeAttachGaps).not.toHaveBeenCalled();
    expect(m.closeSidebandWatch).not.toHaveBeenCalled();
    // Nor its boot: a pass run by hand in such a process is not an instance of the watch.
    await runSidebandGapWatch({ judge: false });
    expect(m.recordInstanceBoot).not.toHaveBeenCalled();
  });

  it('a close that cannot be written throws nothing', async () => {
    startSidebandGapWatch();
    m.closeSidebandWatch.mockRejectedValue(new Error('db down'));
    expect(() => noteSidebandCallOver('s-over-2', 'socket_closed')).not.toThrow();
    await settle();
  });
});

describe('R1: the write that a call finished is retried until it lands', () => {
  beforeEach(() => {
    startSidebandGapWatch();
    vi.useFakeTimers();
  });
  afterEach(() => {
    stopSidebandGapWatch();
    vi.useRealTimers();
  });
  const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  it('a failed write is retried after 1 s, 2 s, 4 s ... and stops when it lands', async () => {
    m.closeSidebandWatch
      .mockResolvedValueOnce({ outcome: 'failed', corrected: [] })
      .mockResolvedValueOnce({ outcome: 'failed', corrected: [] })
      .mockResolvedValueOnce({ outcome: 'failed', corrected: [] })
      .mockResolvedValue({ outcome: 'written', corrected: [] });
    noteSidebandCallOver('s-retry', 'vendor_closed');
    await tick(0);
    expect(m.closeSidebandWatch).toHaveBeenCalledTimes(1);
    expect(_pendingCloseCountForTests()).toBe(1);
    await tick(CLOSE_RETRY_BASE_MS - 1);
    expect(m.closeSidebandWatch).toHaveBeenCalledTimes(1);
    await tick(1);
    expect(m.closeSidebandWatch).toHaveBeenCalledTimes(2);
    await tick(2_000);
    expect(m.closeSidebandWatch).toHaveBeenCalledTimes(3);
    await tick(4_000);
    expect(m.closeSidebandWatch).toHaveBeenCalledTimes(4);
    expect(_pendingCloseCountForTests()).toBe(0);
    // A retry is a LATE write: it says how long ago the call finished and asks for the correction.
    expect(m.closeSidebandWatch.mock.calls[3]).toEqual([
      's-retry',
      'vendor_closed',
      { finishedMsAgo: 7_000, correct: true },
    ]);
    await tick(120_000);
    expect(m.closeSidebandWatch).toHaveBeenCalledTimes(4);
  });

  it('the backoff is capped at 30 s and the write is still being tried an hour later', async () => {
    m.closeSidebandWatch.mockResolvedValue({ outcome: 'failed', corrected: [] });
    noteSidebandCallOver('s-outage', 'server_ended');
    await tick(60 * 60 * 1000);
    const calls = m.closeSidebandWatch.mock.calls.length;
    expect(calls).toBeGreaterThan(100);
    await tick(CLOSE_RETRY_MAX_MS);
    expect(m.closeSidebandWatch.mock.calls.length).toBe(calls + 1);
    expect(_pendingCloseCountForTests()).toBe(1);
    // Past the age at which no row is judged any more, it is given up.
    await tick(2 * 60 * 60 * 1000);
    expect(_pendingCloseCountForTests()).toBe(0);
  });

  it('a write that throws is retried the same way', async () => {
    m.closeSidebandWatch
      .mockRejectedValueOnce(new Error('db down'))
      .mockResolvedValue({ outcome: 'written', corrected: [] });
    noteSidebandCallOver('s-throw', 'vendor_closed');
    await tick(CLOSE_RETRY_BASE_MS);
    expect(m.closeSidebandWatch).toHaveBeenCalledTimes(2);
    expect(_pendingCloseCountForTests()).toBe(0);
  });

  it('a session that is not a participant voice call (nothing to write) is not retried', async () => {
    m.closeSidebandWatch.mockResolvedValue({ outcome: 'not_applicable', corrected: [] });
    noteSidebandCallOver('s-demo', 'server_ended');
    await tick(60_000);
    expect(m.closeSidebandWatch).toHaveBeenCalledTimes(1);
  });

  it('a new leg attaches while the write is still failing: the stale finish is never written over the live call', async () => {
    m.closeSidebandWatch.mockResolvedValue({ outcome: 'failed', corrected: [] });
    noteSidebandCallOver('s-back', 'vendor_closed');
    await tick(0);
    noteSidebandAttached('s-back');
    const before = m.closeSidebandWatch.mock.calls.length;
    await tick(120_000);
    expect(m.closeSidebandWatch.mock.calls.length).toBe(before);
    expect(_pendingCloseCountForTests()).toBe(0);
  });

  it('SAME INSTANCE: the write failed, the sweep runs, and the instance that saw the call finish declares nothing', async () => {
    m.closeSidebandWatch.mockResolvedValue({ outcome: 'failed', corrected: [] });
    noteSidebandCallOver('sess_gap_1', 'vendor_closed');
    await tick(0);
    // The row is still open in the database, so the session is a candidate.
    m.getGapCandidates.mockResolvedValue([candidate()]);
    m.sideband.callFinished.mockImplementation((id: string) => id === 'sess_gap_1');
    for (const on of [false, true]) {
      enforce(on);
      const out = await runSidebandGapWatch({ judge: true });
      expect(out.declared).toBe(0);
    }
    expect(m.claimUnmonitored).not.toHaveBeenCalled();
    expect(m.noteIntegrityEvent).not.toHaveBeenCalled();
    expect(notices()).toEqual([]);
    expect(m.sideband.endUnmonitoredSession).not.toHaveBeenCalled();
    // And the write is still being retried.
    expect(_pendingCloseCountForTests()).toBe(1);
  });

  it('ANOTHER INSTANCE declared it meanwhile: the write that lands corrects the declaration and staff are told', async () => {
    m.closeSidebandWatch
      .mockResolvedValueOnce({ outcome: 'failed', corrected: [] })
      .mockResolvedValueOnce({ outcome: 'failed', corrected: [] })
      .mockResolvedValue({
        outcome: 'written',
        corrected: [{ gapMs: 41_000, enforced: false, declaredAt: new Date() }],
      });
    noteSidebandCallOver('s-other', 'vendor_closed');
    await tick(CLOSE_RETRY_BASE_MS + 2_000);
    expect(m.closeSidebandWatch).toHaveBeenCalledTimes(3);
    const corrections = notices().filter((n) => n.status === 'corrected');
    expect(corrections).toHaveLength(1);
    expect(corrections[0]).toMatchObject({ sessionId: 's-other', status: 'corrected' });
    expect(corrections[0].message).toBe(
      'Correction: this voice session was reported as unmonitored, but its call had already finished when that was declared ' +
        '(the server that saw it finish could not record it at the time). There was no monitoring gap; nothing else was done on that report.',
    );
  });

  it('a corrected declaration that had ENDED the session says so', async () => {
    m.closeSidebandWatch.mockResolvedValueOnce({ outcome: 'failed', corrected: [] }).mockResolvedValue({
      outcome: 'written',
      corrected: [{ gapMs: 50_000, enforced: true, declaredAt: new Date() }],
    });
    noteSidebandCallOver('s-ended', 'vendor_closed');
    await tick(CLOSE_RETRY_BASE_MS);
    expect(notices().find((n) => n.status === 'corrected')?.message).toContain(
      'the session was ended as unmonitored and the on-call was paged on that report',
    );
  });
});

describe('R3: a sideband attaches after a gap nobody declared', () => {
  afterEach(() => stopSidebandGapWatch());
  const settle = async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  };

  it('the gap is recorded with its length; staff are told because it met the declare rule', async () => {
    startSidebandGapWatch();
    m.takeAttachGaps.mockResolvedValue([
      { session_id: 's-late', gap_ms: 312_400, risk_on_record: true, steer_owed: false },
    ]);
    noteSidebandAttached('s-late');
    await settle();
    expect(m.noteIntegrityEvent).toHaveBeenCalledWith({
      sessionId: 's-late',
      kind: 'sideband_gap',
      reason: 'reattached_after_gap',
      detail: { gap_ms: 312_400, declared: false, met_declare_rule: true, risk_on_record: true, steer_owed: false },
    });
    const told = notices();
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ sessionId: 's-late', status: 'gap_found' });
    expect(told[0].message).toContain('no monitoring connection for 312 s');
    expect(m.sideband.endUnmonitoredSession).not.toHaveBeenCalled();
  });

  it('a gap on a session with no risk and no owed steer is recorded, and no one is alerted', async () => {
    startSidebandGapWatch();
    m.takeAttachGaps.mockResolvedValue([
      { session_id: 's-calm', gap_ms: 95_000, risk_on_record: false, steer_owed: false },
    ]);
    noteSidebandAttached('s-calm');
    await settle();
    expect(m.noteIntegrityEvent).toHaveBeenCalledTimes(1);
    expect(m.noteIntegrityEvent.mock.calls[0][0].detail).toMatchObject({ gap_ms: 95_000, met_declare_rule: false });
    expect(notices()).toEqual([]);
  });

  it('an ordinary attach (no gap, or one that could not be read) records nothing and still beats', async () => {
    startSidebandGapWatch();
    for (const gaps of [[], null]) {
      m.takeAttachGaps.mockResolvedValue(gaps);
      noteSidebandAttached('s-ok');
      await settle();
    }
    expect(m.noteIntegrityEvent).not.toHaveBeenCalled();
    expect(m.beatSidebandWatch).toHaveBeenCalledTimes(2);
  });
});

describe('the restart grace (enforcement ON only): the surviving instance does not end calls the replacement is re-attaching', () => {
  beforeEach(() => enforce(true));
  afterEach(() => stopSidebandGapWatch());

  it('the grace is 90 s and never holds enforcement off past 120 s of gap', () => {
    expect(RESTART_GRACE_S).toBe(90);
    expect(ENFORCEMENT_DEFER_MAX_MS).toBe(120_000);
  });

  it('an instance booted within the grace: declared, recorded, staff told the ending is waiting, NOT ended, NOT paged', async () => {
    m.instanceBootedWithin.mockResolvedValue(true);
    expect(await declareUnmonitored(candidate(), sideband)).toBe(true);
    expect(m.instanceBootedWithin).toHaveBeenCalledWith(90);
    expect(m.claimUnmonitored).toHaveBeenCalledWith({
      sessionId: 'sess_gap_1',
      afterSeconds: 30,
      basis: 'risk_on_record',
      enforced: false,
      enforcePending: true,
    });
    expect(m.noteIntegrityEvent.mock.calls[0][0].detail).toMatchObject({
      enforced: false,
      enforcement: 'waiting_restart_grace',
      restart_grace_s: 90,
    });
    expect(notices()).toHaveLength(1);
    expect(notices()[0].status).toBe('unmonitored_waiting');
    expect(notices()[0].message).toContain('A server instance started within the last 90 s');
    expect(m.sideband.endUnmonitoredSession).not.toHaveBeenCalled();
  });

  it('no instance booted recently: ended at once, as before', async () => {
    m.instanceBootedWithin.mockResolvedValue(false);
    await declareUnmonitored(candidate(), sideband);
    expect(m.claimUnmonitored.mock.calls[0][0]).toMatchObject({ enforced: true, enforcePending: false });
    expect(m.sideband.endUnmonitoredSession).toHaveBeenCalledTimes(1);
  });

  it('the boots cannot be read: waits (never read as "none"), up to the same limit', async () => {
    m.instanceBootedWithin.mockResolvedValue(null);
    await declareUnmonitored(candidate(), sideband);
    expect(m.sideband.endUnmonitoredSession).not.toHaveBeenCalled();
    m.instanceBootedWithin.mockRejectedValue(new Error('db down'));
    await declareUnmonitored(candidate({ session_id: 's2' }), sideband);
    expect(m.sideband.endUnmonitoredSession).not.toHaveBeenCalled();
  });

  it('an instance that keeps restarting does not hold enforcement off: at 120 s of gap the session is ended', async () => {
    m.instanceBootedWithin.mockResolvedValue(true);
    await declareUnmonitored(candidate({ gap_ms: 120_000 }), sideband);
    expect(m.claimUnmonitored.mock.calls[0][0]).toMatchObject({ enforced: true, enforcePending: false });
    expect(m.sideband.endUnmonitoredSession).toHaveBeenCalledTimes(1);
  });

  it('the replacement re-attached in the grace: nothing is waiting, nothing is ended', async () => {
    m.getEnforcementPending.mockResolvedValue([]);
    const out = await runSidebandGapWatch({ judge: true });
    expect(out.enforced).toBe(0);
    expect(m.sideband.endUnmonitoredSession).not.toHaveBeenCalled();
  });

  it('the grace is over and monitoring is not back: the waiting gap is ended, once, by the instance that takes it', async () => {
    m.getEnforcementPending.mockResolvedValue([{ session_id: 's-wait', gap_ms: 95_000 }]);
    // Still inside the grace.
    m.instanceBootedWithin.mockResolvedValue(true);
    expect((await runSidebandGapWatch({ judge: true })).enforced).toBe(0);
    expect(m.claimEnforcement).not.toHaveBeenCalled();
    // The grace is over.
    m.instanceBootedWithin.mockResolvedValue(false);
    expect((await runSidebandGapWatch({ judge: true })).enforced).toBe(1);
    expect(m.claimEnforcement).toHaveBeenCalledWith('s-wait');
    expect(m.sideband.endUnmonitoredSession).toHaveBeenCalledTimes(1);
    expect(notices().at(-1)).toMatchObject({ sessionId: 's-wait', status: 'unmonitored_ended' });
    // Another instance took it first: this one ends nothing.
    m.claimEnforcement.mockResolvedValue(false);
    expect((await runSidebandGapWatch({ judge: true })).enforced).toBe(0);
    expect(m.sideband.endUnmonitoredSession).toHaveBeenCalledTimes(1);
  });

  it('a waiting gap whose call this instance holds, or saw finish, is not ended', async () => {
    m.getEnforcementPending.mockResolvedValue([{ session_id: 's-mine', gap_ms: 200_000 }]);
    m.sideband.isConnected.mockReturnValue(true);
    expect((await runSidebandGapWatch({ judge: true })).enforced).toBe(0);
    m.sideband.isConnected.mockReturnValue(false);
    m.sideband.callFinished.mockReturnValue(true);
    expect((await runSidebandGapWatch({ judge: true })).enforced).toBe(0);
    expect(m.claimEnforcement).not.toHaveBeenCalled();
  });

  it('switch OFF: the boots are never read, nothing waits and nothing is ended', async () => {
    enforce(false);
    m.instanceBootedWithin.mockResolvedValue(true);
    m.getEnforcementPending.mockResolvedValue([{ session_id: 's-wait', gap_ms: 500_000 }]);
    m.getGapCandidates.mockResolvedValue([candidate()]);
    const out = await runSidebandGapWatch({ judge: true });
    expect(out).toMatchObject({ declared: 1, enforced: 0 });
    expect(m.instanceBootedWithin).not.toHaveBeenCalled();
    expect(m.getEnforcementPending).not.toHaveBeenCalled();
    expect(m.claimUnmonitored.mock.calls[0][0]).toMatchObject({ enforced: false, enforcePending: false });
    expect(m.sideband.endUnmonitoredSession).not.toHaveBeenCalled();
  });

  it('a running watch records its own boot once, and tries again until it is written', async () => {
    startSidebandGapWatch();
    m.recordInstanceBoot.mockResolvedValueOnce(false).mockResolvedValue(true);
    await runSidebandGapWatch({ judge: false });
    await runSidebandGapWatch({ judge: false });
    await runSidebandGapWatch({ judge: false });
    expect(m.recordInstanceBoot).toHaveBeenCalledTimes(2);
  });
});

describe("the health strip's vendor component", () => {
  it('reads degraded with how many sessions and the longest gap, and raises ONE staff alert', async () => {
    noteVendorSuccess('sideband');
    expect(vendorHealthSnapshot().status).toBe('ok');
    m.getUnmonitoredNow.mockResolvedValue({
      sessions: 2,
      longestGapMs: 73_400,
      since: new Date('2026-12-22T10:00:00Z'),
    });
    await runSidebandGapWatch({ judge: false });
    expect(vendorHealthSnapshot()).toMatchObject({
      status: 'degraded',
      since: '2026-12-22T10:00:00.000Z',
      detail: 'sideband_gap:2_unmonitored:73s',
    });
    expect(m.raise).toHaveBeenCalledTimes(1);
    expect(m.raise).toHaveBeenCalledWith(
      'vendor',
      expect.objectContaining({ detail: 'sideband_gap:2_unmonitored:73s' }),
    );

    // Still open at the next pass: the reading moves, no second alert.
    m.getUnmonitoredNow.mockResolvedValue({
      sessions: 1,
      longestGapMs: 90_000,
      since: new Date('2026-12-22T10:00:00Z'),
    });
    await runSidebandGapWatch({ judge: false });
    expect(vendorHealthSnapshot().detail).toBe('sideband_gap:1_unmonitored:90s');
    expect(m.raise).toHaveBeenCalledTimes(1);
    // A sideband that opens elsewhere does not close the gap incident.
    noteVendorSuccess('sideband');
    expect(vendorHealthSnapshot().status).toBe('degraded');
    expect(m.clear).not.toHaveBeenCalled();

    m.getUnmonitoredNow.mockResolvedValue({ sessions: 0, longestGapMs: 0, since: null });
    await runSidebandGapWatch({ judge: false });
    expect(vendorHealthSnapshot().status).toBe('ok');
    expect(m.clear).toHaveBeenCalledTimes(1);
  });

  it('a count that cannot be read leaves the last reading standing (never read as "none")', async () => {
    m.getUnmonitoredNow.mockResolvedValue({ sessions: 1, longestGapMs: 40_000, since: new Date() });
    await runSidebandGapWatch({ judge: false });
    m.getUnmonitoredNow.mockResolvedValue(null);
    await runSidebandGapWatch({ judge: false });
    expect(vendorHealthSnapshot().status).toBe('degraded');
  });

  it('no gap and no traffic: unknown, as before', async () => {
    await runSidebandGapWatch({ judge: false });
    expect(vendorHealthSnapshot()).toMatchObject({ status: 'unknown', detail: 'no_session_since_start' });
    expect(m.raise).not.toHaveBeenCalled();
  });
});

// Third audit 4(c): "a dead gap watch reads 'no gaps'". The watch reports its
// own passes (utils/sweepLiveness.ts); harnessHealth turns a watch that is not
// running into a vendor reading that is not ok.
describe('the gap watch reports its liveness', () => {
  it('a pass that cannot write its beat or read the unmonitored count is a failed pass', async () => {
    const live = await import('../utils/sweepLiveness.js');
    live._resetSweepLivenessForTests();
    live.sweepStarted('sideband_gap_watch', 10_000);
    await runSidebandGapWatch({ judge: true });
    expect(live.sweepReading('sideband_gap_watch')).toMatchObject({ problem: null, consecutiveFailures: 0 });
    expect(live.sweepReading('sideband_gap_watch').lastOkAt).not.toBeNull();
    m.getUnmonitoredNow.mockResolvedValue(null);
    for (let i = 0; i < live.SWEEP_FAILING_AFTER_TICKS; i++) await runSidebandGapWatch({ judge: true });
    expect(live.sweepReading('sideband_gap_watch')).toMatchObject({ problem: 'failing', consecutiveFailures: 3 });
    live._resetSweepLivenessForTests();
  });

  it('a pass that throws is a failed pass', async () => {
    const live = await import('../utils/sweepLiveness.js');
    live._resetSweepLivenessForTests();
    m.beatSidebandWatch.mockRejectedValue(new Error('boom'));
    await runSidebandGapWatch({ judge: true });
    expect(live.sweepReading('sideband_gap_watch').consecutiveFailures).toBe(1);
    live._resetSweepLivenessForTests();
  });
});

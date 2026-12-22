// Harness PRD row 18b (ai-therapist-494): a sustained sideband gap on a risk
// session is read and acted on. Staff-facing recording is unconditional; the
// session is ended as unmonitored only with sideband_gap_enforcement on.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const m = vi.hoisted(() => ({
  beatSidebandWatch: vi.fn(),
  claimUnmonitored: vi.fn(),
  markSidebandWatchClosed: vi.fn(),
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
    endUnmonitoredSession: vi.fn(async () => undefined),
  },
}));

vi.mock('../db/harnessState.queries.js', () => ({
  beatSidebandWatch: m.beatSidebandWatch,
  claimUnmonitored: m.claimUnmonitored,
  markSidebandWatchClosed: m.markSidebandWatchClosed,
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
const notices = () => m.emit.mock.calls.filter((c) => c[1] === 'session:page-decision').map((c) => c[2]);

beforeEach(() => {
  vi.clearAllMocks();
  _resetVendorHealthForTests();
  (global as unknown as { io: unknown }).io = {};
  m.beatSidebandWatch.mockResolvedValue([]);
  m.claimUnmonitored.mockResolvedValue({ gapMs: 41_000 });
  m.markSidebandWatchClosed.mockResolvedValue(true);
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
    });
    expect(m.noteIntegrityEvent).toHaveBeenCalledWith({
      sessionId: 'sess_gap_1',
      kind: 'sideband_gap',
      reason: 'unmonitored',
      detail: { gap_ms: 41_000, basis: 'risk_on_record', steer_owed: false, enforced: false, declared_after_s: 30 },
    });
    expect(notices()).toEqual([
      expect.objectContaining({ sessionId: 'sess_gap_1', outcome: 'no_page', kind: 'sideband_gap' }),
    ]);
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
    expect(notices()).toEqual([expect.objectContaining({ kind: 'sideband_gap', outcome: 'ended_unmonitored' })]);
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
    expect(notices()).toEqual([
      expect.objectContaining({ sessionId: 'back', outcome: 'recovered', kind: 'sideband_gap' }),
    ]);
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

  it('an attach beats at once, as an ATTACH (it re-opens a row closed by an earlier call)', async () => {
    startSidebandGapWatch();
    noteSidebandAttached('s-attach');
    expect(m.beatSidebandWatch).toHaveBeenCalledWith(['s-attach'], expect.any(String), { attach: true });
  });

  it('a finished call is marked closed, with why', async () => {
    startSidebandGapWatch();
    noteSidebandCallOver('s-over', 'vendor_closed');
    expect(m.markSidebandWatchClosed).toHaveBeenCalledWith('s-over', 'vendor_closed');
  });

  it('the periodic beat is NOT an attach: it cannot bring a finished call back', async () => {
    m.sideband.getActiveConnections.mockReturnValue(['a']);
    await runSidebandGapWatch({ judge: false });
    expect(m.beatSidebandWatch.mock.calls[0]).toHaveLength(2);
  });

  it('a process that does not run the watch (the red-team harness child, a unit test) writes nothing', async () => {
    noteSidebandAttached('s-harness');
    noteSidebandCallOver('s-harness', 'socket_closed');
    expect(m.beatSidebandWatch).not.toHaveBeenCalled();
    expect(m.markSidebandWatchClosed).not.toHaveBeenCalled();
  });

  it('a close that cannot be written throws nothing', async () => {
    startSidebandGapWatch();
    m.markSidebandWatchClosed.mockRejectedValue(new Error('db down'));
    expect(() => noteSidebandCallOver('s-over-2', 'socket_closed')).not.toThrow();
    await Promise.resolve();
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

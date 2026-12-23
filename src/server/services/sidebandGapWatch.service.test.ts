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
  getCalmGapCandidates: vi.fn(),
  settleEnforcement: vi.fn(),
  requeueEnforcement: vi.fn(),
  harnessStateKnownMissing: vi.fn(() => false),
  sendCrisisAlert: vi.fn(),
  markCallStateUnknown: vi.fn(),
  insertStateUnknownEvent: vi.fn(),
  end: {
    claimEndPage: vi.fn(),
    reclaimEndPage: vi.fn(),
    recordEndPage: vi.fn(),
    readEndState: vi.fn(),
    recordEndFailure: vi.fn(),
    claimEndCorrection: vi.fn(),
    claimEndAttempt: vi.fn(async () => ({ claim: 'unavailable' })),
    sidebandOpenedWithin: vi.fn(async () => false),
    beatenElsewhereWithin: vi.fn(async () => false),
    readEndedBy: vi.fn(async () => null),
    END_PAGE_CLAIM_MS: 30_000,
    readRecoveredEnding: vi.fn(),
  },
  drop: vi.fn(),
  heldSessions: vi.fn(() => [] as string[]),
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
    endUnmonitoredSession: vi.fn(
      async (_id: string, _reason: string, _opts?: { retry?: boolean }): Promise<unknown> => ({
        result: 'ended',
        page: 'delivered',
      }),
    ),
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
  getCalmGapCandidates: m.getCalmGapCandidates,
  settleEnforcement: m.settleEnforcement,
  requeueEnforcement: m.requeueEnforcement,
  harnessStateKnownMissing: m.harnessStateKnownMissing,
  getUnmonitoredNow: m.getUnmonitoredNow,
  markCallStateUnknown: m.markCallStateUnknown,
  insertStateUnknownEvent: m.insertStateUnknownEvent,
  sessionParticipation: async () => 'participant',
}));
// The ending's own record (its pages and its backoff across instances) is
// tested in unmonitoredPages.test.ts and in SQL.
vi.mock('../db/unmonitoredEnd.queries.js', () => m.end);
vi.mock('../utils/pagerBlankedProcess.js', () => ({ isPagerBlankedHarnessProcess: () => false }));
vi.mock('./crisisAlert.service.js', () => ({ sendCrisisAlert: m.sendCrisisAlert }));
vi.mock('./owedSteers.service.js', () => ({ sweepOwedSteers: m.sweepOwedSteers }));
vi.mock('./crisisIntervention.service.js', () => ({
  deliverPendingSteer: m.deliverPendingSteer,
  sessionsWithHeldSteer: m.heldSessions,
}));
vi.mock('./sidebandManager.service.js', () => ({ sidebandManager: m.sideband }));
vi.mock('./sessionIntegrity.service.js', () => ({ noteIntegrityEvent: m.noteIntegrityEvent }));
vi.mock('./healthAlert.service.js', () => ({
  raiseComponentDegraded: m.raise,
  clearComponentDegraded: m.clear,
  dropComponentIncident: m.drop,
}));
vi.mock('../utils/adminBroadcast.js', () => ({
  broadcastAdminEventForSession: (...args: unknown[]) => {
    m.emit(...args);
    return Promise.resolve();
  },
}));

import {
  runSidebandGapWatch,
  declareUnmonitored,
  recordCalmGap,
  GAP_STORE_UNREADABLE_PASSES,
  noteSidebandAttached,
  noteSidebandCallOver,
  noteSidebandStateUnknown,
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
import {
  handleSidebandEnding,
  pageUnmonitoredOnce,
  _resetUnmonitoredEndingsForTests,
  unmonitoredEndBackoffMs,
  UNMONITORED_END_RETRY_BASE_MS,
} from './unmonitoredEnding.service.js';

import {
  _resetStartupReattachForTests,
  REATTACH_SETTLE_MS,
  startupReattachDone,
  startupReattachPending,
} from '../utils/startupReattach.js';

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
  _resetUnmonitoredEndingsForTests();
  m.getGapCandidates.mockResolvedValue([]);
  m.getCalmGapCandidates.mockResolvedValue([]);
  m.settleEnforcement.mockResolvedValue(true);
  m.requeueEnforcement.mockResolvedValue('queued');
  m.harnessStateKnownMissing.mockReturnValue(false);
  m.sendCrisisAlert.mockResolvedValue(true);
  m.markCallStateUnknown.mockResolvedValue(true);
  m.insertStateUnknownEvent.mockResolvedValue(true);
  m.end.readEndState.mockResolvedValue(null);
  m.end.recordEndFailure.mockResolvedValue(null);
  m.end.claimEndCorrection.mockResolvedValue(false);
  m.end.readRecoveredEnding.mockResolvedValue(null);
  _resetStartupReattachForTests();
  m.heldSessions.mockReturnValue([]);
  m.sideband.endUnmonitoredSession.mockResolvedValue({ result: 'ended', page: 'delivered' });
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

  it('ends it through the existing fail-closed path; "ended, paged" is recorded and said only AFTER it happened', async () => {
    // What was on record and on the dashboards at the moment the ending ran.
    let atEnding: { events: unknown[]; notices: unknown[]; settled: number } | null = null;
    m.sideband.endUnmonitoredSession.mockImplementation(async () => {
      atEnding = {
        events: m.noteIntegrityEvent.mock.calls.map((c) => c[0]),
        notices: notices(),
        settled: m.settleEnforcement.mock.calls.length,
      };
      return { result: 'ended', page: 'delivered' };
    });
    expect(await declareUnmonitored(candidate(), sideband)).toBe(true);
    // The claim never says `enforced`.
    expect(m.claimUnmonitored.mock.calls[0][0]).toMatchObject({ enforced: false, enforcePending: false });
    expect(atEnding).not.toBeNull();
    expect(atEnding!.events).toEqual([
      expect.objectContaining({
        reason: 'unmonitored',
        detail: expect.objectContaining({ enforced: false, enforcement: 'attempting' }),
      }),
    ]);
    expect(atEnding!.notices).toEqual([]);
    expect(atEnding!.settled).toBe(0);
    // After it: the row, the event and the notice.
    expect(m.settleEnforcement.mock.calls).toEqual([['sess_gap_1', true]]);
    expect(m.noteIntegrityEvent.mock.calls.map((c) => c[0].reason)).toEqual(['unmonitored', 'unmonitored_ended']);
    expect(m.noteIntegrityEvent.mock.calls[1][0].detail).toMatchObject({
      gap_ms: 41_000,
      basis: 'risk_on_record',
      page: 'delivered',
      attempts: 1,
      source: 'gap_watch',
    });
    expect(notices()).toEqual([expect.objectContaining({ status: 'unmonitored_ended' })]);
    expect(notices()[0].message).toMatch(/It was ended as an unmonitored session and the on-call was paged\./);
    expect(m.sideband.endUnmonitoredSession).toHaveBeenCalledTimes(1);
    expect(m.sideband.endUnmonitoredSession).toHaveBeenCalledWith(
      'sess_gap_1',
      'no monitoring connection for 41 s on a session with risk on record',
      { retry: false },
    );
  });

  it('ended, but the page was not delivered: staff read exactly that', async () => {
    m.sideband.endUnmonitoredSession.mockResolvedValue({ result: 'ended', page: 'not_delivered' });
    await declareUnmonitored(candidate(), sideband);
    expect(m.settleEnforcement.mock.calls).toEqual([['sess_gap_1', true]]);
    expect(notices()).toEqual([expect.objectContaining({ status: 'unmonitored_ended_not_paged' })]);
    expect(notices()[0].message).toMatch(/The on-call page was NOT delivered/);
    expect(notices()[0].message).not.toMatch(/was paged/);
  });

  it('the session had already ended: nothing is claimed, nobody is told it was ended or paged', async () => {
    m.sideband.endUnmonitoredSession.mockResolvedValue({ result: 'not_active', page: 'not_attempted' });
    await declareUnmonitored(candidate(), sideband);
    expect(m.settleEnforcement).not.toHaveBeenCalled();
    expect(m.noteIntegrityEvent.mock.calls.map((c) => c[0].reason)).toEqual(['unmonitored']);
    expect(notices()).toEqual([]);
  });

  it.each([
    ['the status read failed', { result: 'failed', page: 'not_attempted', failure: 'status_unreadable' }],
    ['the ending itself failed after the page', { result: 'failed', page: 'delivered', failure: 'end_failed' }],
    ['the ending said nothing (an outcome that is not known is not "ended")', undefined],
  ])('THE ENDING FAILED (%s): not recorded as enforced, re-queued, an event, a notice that says so', async (_n, o) => {
    m.sideband.endUnmonitoredSession.mockResolvedValue(o);
    expect(await declareUnmonitored(candidate(), sideband)).toBe(true);
    // Back in the queue, and NOT enforced.
    expect(m.settleEnforcement).not.toHaveBeenCalled();
    expect(m.requeueEnforcement.mock.calls).toEqual([['sess_gap_1']]);
    expect(m.noteIntegrityEvent.mock.calls.map((c) => c[0].reason)).toEqual(['unmonitored', 'unmonitored_end_failed']);
    expect(m.noteIntegrityEvent.mock.calls[1][0]).toMatchObject({
      kind: 'sideband_gap',
      detail: { attempts: 1, retry_in_s: UNMONITORED_END_RETRY_BASE_MS / 1000, source: 'gap_watch' },
    });
    const all = notices();
    expect(all).toEqual([expect.objectContaining({ status: 'unmonitored_end_failed' })]);
    expect(all[0].message).toMatch(/Ending it FAILED/);
    expect(all[0].message).toMatch(/may still be running/);
    expect(all[0].message).not.toMatch(/was ended|is being ended/);
  });

  it('the ending threw: the same as failed', async () => {
    m.sideband.endUnmonitoredSession.mockRejectedValue(new Error('boom'));
    await declareUnmonitored(candidate(), sideband);
    expect(m.settleEnforcement).not.toHaveBeenCalled();
    expect(m.requeueEnforcement.mock.calls).toEqual([['sess_gap_1']]);
    expect(notices()).toEqual([expect.objectContaining({ status: 'unmonitored_end_failed' })]);
  });

  it('the first page is NOT corrected on the first failure: only once the ending has been failing for a minute', async () => {
    m.sideband.endUnmonitoredSession.mockResolvedValue({ result: 'failed', page: 'delivered', failure: 'end_failed' });
    m.end.claimEndCorrection.mockResolvedValue(true);
    m.end.recordEndFailure.mockResolvedValue({ attempts: 1, failingForMs: 0, retryInMs: 10_000 });
    await declareUnmonitored(candidate(), sideband);
    expect(m.sendCrisisAlert).not.toHaveBeenCalled();
    expect(notices()[0].message).toMatch(/The on-call was paged\./);
    m.end.recordEndFailure.mockResolvedValue({ attempts: 4, failingForMs: 70_000, retryInMs: 80_000 });
    await declareUnmonitored(candidate(), sideband);
    expect(m.sendCrisisAlert).toHaveBeenCalledTimes(1);
    expect(String(m.sendCrisisAlert.mock.calls[0][0])).toMatch(/CORRECTION.*could NOT be ended automatically/);
  });

  it('no page went out and the ending failed: no correction page; the notice says the page was not delivered', async () => {
    m.sideband.endUnmonitoredSession.mockResolvedValue({
      result: 'failed',
      page: 'not_attempted',
      failure: 'status_unreadable',
    });
    await declareUnmonitored(candidate(), sideband);
    await Promise.resolve();
    expect(m.sendCrisisAlert).not.toHaveBeenCalled();
    expect(notices()[0].message).toMatch(/The on-call page was NOT delivered/);
  });

  it('the re-queued gap is retried with a backoff, without a second page, and recorded as ended when it works', async () => {
    vi.useFakeTimers();
    try {
      m.sideband.endUnmonitoredSession.mockResolvedValue({
        result: 'failed',
        page: 'delivered',
        failure: 'end_failed',
      });
      await declareUnmonitored(candidate(), sideband);
      // It is in the queue (another instance, or this one, picks it up).
      m.getEnforcementPending.mockResolvedValue([{ session_id: 'sess_gap_1', gap_ms: 52_000 }]);
      // Inside this process's backoff: not tried.
      expect((await runSidebandGapWatch({ judge: true })).enforced).toBe(0);
      expect(m.claimEnforcement).not.toHaveBeenCalled();
      expect(m.sideband.endUnmonitoredSession).toHaveBeenCalledTimes(1);
      // The backoff is over: tried again, and it fails again (longer backoff).
      vi.advanceTimersByTime(unmonitoredEndBackoffMs(1) + 1);
      expect((await runSidebandGapWatch({ judge: true })).enforced).toBe(0);
      expect(m.sideband.endUnmonitoredSession).toHaveBeenCalledTimes(2);
      expect(m.sideband.endUnmonitoredSession.mock.calls.map((c) => c[2])).toEqual([{ retry: false }, { retry: true }]);
      expect(m.requeueEnforcement.mock.calls).toEqual([['sess_gap_1'], ['sess_gap_1']]);
      vi.advanceTimersByTime(unmonitoredEndBackoffMs(1) + 1);
      expect((await runSidebandGapWatch({ judge: true })).enforced).toBe(0);
      expect(m.sideband.endUnmonitoredSession).toHaveBeenCalledTimes(2);
      // Then it works.
      m.sideband.endUnmonitoredSession.mockResolvedValue({ result: 'ended', page: 'not_attempted' });
      vi.advanceTimersByTime(unmonitoredEndBackoffMs(2));
      expect((await runSidebandGapWatch({ judge: true })).enforced).toBe(1);
      expect(m.settleEnforcement.mock.calls.at(-1)).toEqual(['sess_gap_1', true]);
      const last = notices().at(-1)!;
      expect(last.status).toBe('unmonitored_ended');
      expect(last.message).toMatch(
        /It was ended as an unmonitored session \(on attempt 3\) and the on-call was paged\./,
      );
      expect(m.noteIntegrityEvent.mock.calls.at(-1)![0]).toMatchObject({
        reason: 'unmonitored_ended',
        detail: { attempts: 3, page: 'delivered' },
      });
      // Without the row (no migration 159) a correction could be sent twice: none is.
      expect(m.sendCrisisAlert).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // ai-therapist-507: nothing was sent for the gap, so nothing is being retried.
  it.each([
    ['the gap is in the queue', true],
    ['this process keeps the retry', false],
  ])('an ending that never got as far as the page: the next attempt is not a retry (%s)', async (_name, queued) => {
    vi.useFakeTimers();
    try {
      m.requeueEnforcement.mockResolvedValue(queued ? 'queued' : 'failed');
      m.sideband.endUnmonitoredSession
        .mockResolvedValueOnce({ result: 'failed', page: 'not_attempted', failure: 'status_unreadable' })
        .mockResolvedValue({ result: 'failed', page: 'delivered', failure: 'end_failed' });
      await declareUnmonitored(candidate(), sideband);
      if (queued) m.getEnforcementPending.mockResolvedValue([{ session_id: 'sess_gap_1', gap_ms: 400_000 }]);
      for (let i = 0; i < 2; i++) {
        await vi.advanceTimersByTimeAsync(60_000);
        if (queued) await runSidebandGapWatch({ judge: true });
      }
      const retries = m.sideband.endUnmonitoredSession.mock.calls.map((c) => c[2]?.retry);
      expect(retries.slice(0, 3)).toEqual([false, false, true]);
    } finally {
      _resetUnmonitoredEndingsForTests();
      vi.useRealTimers();
    }
  });

  it.each([
    [true, '(not back after a server restart)'],
    [false, '(monitoring did not come back)'],
    [null, '(monitoring did not come back)'],
  ])('a waiting gap names a restart as its cause only when one happened within it (%s)', async (booted, words) => {
    m.getEnforcementPending.mockResolvedValue([{ session_id: 'sess_gap_1', gap_ms: 400_000 }]);
    m.instanceBootedWithin.mockImplementation(async (s: number) => (s === 400 ? booted : false));
    m.sideband.endUnmonitoredSession.mockResolvedValue({ result: 'ended', page: 'delivered' });
    await runSidebandGapWatch({ judge: true });
    expect(m.sideband.endUnmonitoredSession.mock.calls[0][1]).toContain(words);
  });

  // Review 3 of PR 197: the sideband's own ending is another trigger. Its
  // refused page is sent again by the gap watch, as before there was a record.
  describe.each([
    ['migration 159 applied', true],
    ['migration 159 not applied', false],
  ])('the page after the sideband already tried and failed to end it (%s)', (_name, applied) => {
    const page = { delivered: null as boolean | null };
    const attempt = async (opts?: { retry?: boolean }) => ({
      result: 'failed' as const,
      page: await pageUnmonitoredOnce('sess_gap_1', 'was ended automatically', opts),
      failure: 'end_failed' as const,
    });
    const sidebandFails = async () =>
      handleSidebandEnding(
        { sessionId: 'sess_gap_1', reason: 'attach rejected with HTTP 404', outcome: await attempt() },
        () => attempt({ retry: true }),
      );
    const firstPages = () => m.sendCrisisAlert.mock.calls.filter((c) => /ended automatically/.test(c[0])).length;
    let lostAt = 0;
    /** The gap waits in the queue, and grows with the clock. */
    const queued = () =>
      m.getEnforcementPending.mockImplementation(async () => [
        { session_id: 'sess_gap_1', gap_ms: Date.now() - lostAt },
      ]);
    const pass = () => runSidebandGapWatch({ judge: true });

    beforeEach(() => {
      vi.useFakeTimers();
      page.delivered = null;
      lostAt = Date.now() - 41_000;
      m.sideband.endUnmonitoredSession.mockImplementation((_id, _reason, opts) => attempt(opts));
      m.end.claimEndPage.mockImplementation(async (_id: string, opts: { resendRefused: boolean }) => {
        if (!applied) return { claim: 'unavailable' };
        if (page.delivered === true) return { claim: 'delivered' };
        if (page.delivered === false && !opts.resendRefused) return { claim: 'refused' };
        return { claim: 'taken', seenAgoMs: 60_000, incident: 'i1' };
      });
      m.end.recordEndPage.mockImplementation(async (_id: string, delivered: boolean) => {
        if (applied) page.delivered = page.delivered === true || delivered;
        return applied;
      });
    });
    afterEach(() => {
      _resetUnmonitoredEndingsForTests();
      vi.useRealTimers();
    });

    it('refused: the declaration sends it again; the retries of the re-queued gap do not', async () => {
      m.sendCrisisAlert.mockResolvedValue(false);
      await sidebandFails();
      expect(firstPages()).toBe(1);
      await declareUnmonitored(candidate(), sideband);
      expect(firstPages()).toBe(2);
      queued();
      for (let i = 0; i < 4; i++) {
        await vi.advanceTimersByTimeAsync(5 * 60_000 + 1);
        await pass();
      }
      const retries = m.sideband.endUnmonitoredSession.mock.calls.map((c) => c[2]?.retry);
      expect(retries.length).toBeGreaterThan(1);
      expect(retries).toEqual([false, ...retries.slice(1).map(() => true)]);
      expect(firstPages()).toBe(2);
    });

    it('refused: the first enforcement of a gap that waited for the restart grace sends it again, its retry does not', async () => {
      m.sendCrisisAlert.mockResolvedValue(false);
      await sidebandFails();
      m.instanceBootedWithin.mockResolvedValue(true);
      await declareUnmonitored(candidate(), sideband);
      expect(m.sideband.endUnmonitoredSession).not.toHaveBeenCalled();
      m.instanceBootedWithin.mockResolvedValue(false);
      queued();
      // The sideband's own retries hold the shared backoff first (7 attempts).
      for (let i = 0; i < 200 && m.sideband.endUnmonitoredSession.mock.calls.length < 2; i++) {
        await vi.advanceTimersByTimeAsync(20_000);
        await pass();
        if (m.sideband.endUnmonitoredSession.mock.calls.length === 0) expect(firstPages()).toBe(1);
      }
      expect(m.sideband.endUnmonitoredSession.mock.calls.map((c) => c[2])).toEqual([{ retry: false }, { retry: true }]);
      expect(firstPages()).toBe(2);
    });

    it('delivered: never sent again, by the declaration or a retry', async () => {
      await sidebandFails();
      await declareUnmonitored(candidate(), sideband);
      queued();
      for (let i = 0; i < 3; i++) {
        await vi.advanceTimersByTimeAsync(5 * 60_000 + 1);
        await pass();
      }
      expect(firstPages()).toBe(1);
    });
  });

  describe('a slow database does not hold back the page of a waiting gap', () => {
    beforeEach(() => m.getEnforcementPending.mockResolvedValue([{ session_id: 'sess_gap_1', gap_ms: 400_000 }]));

    it.each(['a write of a calm gap', 'the mark of an unknown call state'])(
      '%s hangs: the waiting gap was ended first',
      async (what) => {
        const hang = () => new Promise<never>(() => undefined);
        if (what === 'a write of a calm gap') {
          m.getCalmGapCandidates.mockResolvedValue([candidate({ session_id: 'sess_calm', risk_on_record: false })]);
          m.claimUnmonitored.mockImplementation(hang);
        } else {
          startSidebandGapWatch();
          m.markCallStateUnknown.mockImplementation(hang);
          noteSidebandStateUnknown('sess_calm');
        }
        try {
          void runSidebandGapWatch({ judge: true });
          await vi.waitFor(() =>
            expect(what === 'a write of a calm gap' ? m.claimUnmonitored : m.markCallStateUnknown).toHaveBeenCalled(),
          );
          await vi.waitFor(() => expect(m.settleEnforcement.mock.calls).toEqual([['sess_gap_1', true]]));
        } finally {
          stopSidebandGapWatch();
        }
      },
    );

    it('whether a restart was the cause cannot be read in 2 s: ended without saying so', async () => {
      vi.useFakeTimers();
      try {
        m.instanceBootedWithin.mockImplementation((s: number) =>
          s === 400 ? new Promise(() => undefined) : Promise.resolve(false),
        );
        const done = runSidebandGapWatch({ judge: true });
        await vi.advanceTimersByTimeAsync(1_900);
        expect(m.sideband.endUnmonitoredSession).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(200);
        expect((await done).enforced).toBe(1);
        expect(m.sideband.endUnmonitoredSession.mock.calls[0][1]).toContain('(monitoring did not come back)');
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // Review 2 of PR 197, M2.
  describe('the ending AND the re-queue are refused (the same database outage)', () => {
    const failed = { result: 'failed', page: 'not_attempted', failure: 'status_unreadable' };
    beforeEach(() => {
      vi.useFakeTimers();
      m.sideband.endUnmonitoredSession.mockResolvedValue(failed);
      m.requeueEnforcement.mockResolvedValue('failed');
    });
    afterEach(() => {
      _resetUnmonitoredEndingsForTests();
      vi.useRealTimers();
    });

    it('the database is back before the retry: the gap is queued for every instance, and this process lets go', async () => {
      await declareUnmonitored(candidate(), sideband);
      expect(notices()[0].message).toMatch(/The server tries again in 10 s/);
      await vi.advanceTimersByTimeAsync(5_000);
      m.requeueEnforcement.mockResolvedValue('queued');
      m.sideband.endUnmonitoredSession.mockResolvedValue({ result: 'ended', page: 'delivered' });
      await vi.advanceTimersByTimeAsync(6_000);
      expect(m.requeueEnforcement).toHaveBeenCalledTimes(2);
      expect(m.sideband.endUnmonitoredSession).toHaveBeenCalledTimes(1);
      m.getEnforcementPending.mockResolvedValue([{ session_id: 'sess_gap_1', gap_ms: 52_000 }]);
      expect((await runSidebandGapWatch({ judge: true })).enforced).toBe(1);
      expect(m.settleEnforcement.mock.calls).toEqual([['sess_gap_1', true]]);
    });

    it('only the queue stays refused: this process keeps trying, and ends it', async () => {
      await declareUnmonitored(candidate(), sideband);
      await vi.advanceTimersByTimeAsync(11_000);
      expect(m.sideband.endUnmonitoredSession).toHaveBeenCalledTimes(2);
      m.sideband.endUnmonitoredSession.mockResolvedValue({ result: 'ended', page: 'delivered' });
      await vi.advanceTimersByTimeAsync(21_000);
      expect(m.settleEnforcement.mock.calls).toEqual([['sess_gap_1', true]]);
      expect(notices().at(-1)).toMatchObject({ status: 'unmonitored_ended' });
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(m.sideband.endUnmonitoredSession).toHaveBeenCalledTimes(3);
    });

    it('nothing ever comes back: seven attempts, then staff read that this instance stopped', async () => {
      m.sideband.endUnmonitoredSession.mockResolvedValue({ ...failed, page: 'delivered', failure: 'end_failed' });
      await declareUnmonitored(candidate(), sideband);
      await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
      expect(m.sideband.endUnmonitoredSession).toHaveBeenCalledTimes(7);
      expect(notices().at(-1)!.message).toMatch(/This server instance has stopped trying/);
    });
  });

  it('monitoring came back: what this process remembers of the failed ending is forgotten', async () => {
    m.sideband.endUnmonitoredSession.mockResolvedValue({ result: 'failed', page: 'delivered', failure: 'end_failed' });
    await declareUnmonitored(candidate(), sideband);
    m.sideband.getActiveConnections.mockReturnValue(['sess_gap_1']);
    m.beatSidebandWatch.mockResolvedValue([{ session_id: 'sess_gap_1', gap_ms: 60_000, basis: 'risk_on_record' }]);
    await runSidebandGapWatch({ judge: false });
    // A later gap on the same session starts from nothing.
    m.sideband.endUnmonitoredSession.mockResolvedValue({ result: 'ended', page: 'delivered' });
    await declareUnmonitored(candidate(), sideband);
    expect(notices().at(-1)!.message).toMatch(/It was ended as an unmonitored session and the on-call/);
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

  it('another instance is monitoring it again after a failed ending: on record, and the notice says it goes on', async () => {
    m.beatSidebandWatch.mockResolvedValue([{ session_id: 'back', gap_ms: 95_000, basis: 'risk_on_record' }]);
    m.end.readRecoveredEnding.mockResolvedValue({ attempts: 2, paged: true, delivered: true });
    await runSidebandGapWatch({ judge: false });
    expect(m.noteIntegrityEvent.mock.calls.map((c) => c[0])).toEqual([
      expect.objectContaining({
        kind: 'sideband_gap',
        reason: 'monitoring_back',
        detail: expect.objectContaining({ attempts: 2, page: 'delivered' }),
      }),
    ]);
    expect(notices()[0].message).toMatch(/stopped trying to end it\. The on-call was paged that it had been ended/);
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

  it('a pass that takes long does not stop the beat: another instance would take the call for one nobody holds', async () => {
    vi.useFakeTimers();
    try {
      m.sideband.getActiveConnections.mockReturnValue(['held']);
      m.sweepOwedSteers.mockReturnValue(new Promise(() => undefined));
      startSidebandGapWatch();
      await vi.advanceTimersByTimeAsync(4 * SIDEBAND_BEAT_MS);
      expect(m.sweepOwedSteers).toHaveBeenCalledTimes(1);
      expect(m.beatSidebandWatch.mock.calls.filter((c) => c[0].includes('held'))).toHaveLength(4);
    } finally {
      stopSidebandGapWatch();
      vi.useRealTimers();
    }
  });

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
    expect(m.claimUnmonitored.mock.calls[0][0]).toMatchObject({ enforced: false, enforcePending: false });
    expect(m.sideband.endUnmonitoredSession).toHaveBeenCalledTimes(1);
    expect(m.settleEnforcement.mock.calls).toEqual([['sess_gap_1', true]]);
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
    expect(m.claimUnmonitored.mock.calls[0][0]).toMatchObject({ enforced: false, enforcePending: false });
    expect(m.sideband.endUnmonitoredSession).toHaveBeenCalledTimes(1);
    expect(m.settleEnforcement.mock.calls).toEqual([['sess_gap_1', true]]);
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
    expect(notices().at(-1)!.message).toMatch(/It was ended as an unmonitored session and the on-call was paged\./);
    expect(m.settleEnforcement.mock.calls).toEqual([['s-wait', true]]);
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

// Audit 484 recount 3, row 18 residual 3: a gap on a session with no risk on
// record used never to be declared, so nothing said the session had run
// unmonitored.
describe('a gap on a session with no risk on record: recorded, never alerted on, never ended', () => {
  const calm = (over: Partial<GapCandidate> = {}): GapCandidate =>
    candidate({ session_id: 'sess_calm', risk_on_record: false, steer_owed: false, ...over });

  it.each([true, false])(
    'enforcement %s: the watch row and an integrity event; no notice, no page, no end',
    async (on) => {
      enforce(on);
      m.getCalmGapCandidates.mockResolvedValue([calm()]);
      const out = await runSidebandGapWatch({ judge: true });
      expect(out).toMatchObject({ recorded: 1, declared: 0, enforced: 0 });
      expect(m.claimUnmonitored.mock.calls).toEqual([
        [{ sessionId: 'sess_calm', afterSeconds: 30, basis: 'no_risk', enforced: false, enforcePending: false }],
      ]);
      expect(m.noteIntegrityEvent.mock.calls).toEqual([
        [
          {
            sessionId: 'sess_calm',
            kind: 'sideband_gap',
            reason: 'unmonitored_no_risk',
            detail: { gap_ms: 41_000, basis: 'no_risk', enforced: false, declared_after_s: 30 },
          },
        ],
      ]);
      expect(notices()).toEqual([]);
      expect(m.raise).not.toHaveBeenCalled();
      expect(m.sendCrisisAlert).not.toHaveBeenCalled();
      expect(m.sideband.endUnmonitoredSession).not.toHaveBeenCalled();
      expect(m.settleEnforcement).not.toHaveBeenCalled();
      expect(vendorHealthSnapshot().status).not.toBe('degraded');
    },
  );

  it('once: an instance that loses the claim records nothing', async () => {
    m.claimUnmonitored.mockResolvedValue(null);
    expect(await recordCalmGap(calm(), sideband)).toBe(false);
    expect(m.noteIntegrityEvent).not.toHaveBeenCalled();
  });

  it('not for a session this instance holds open, or whose call it saw finish', async () => {
    m.sideband.isConnected.mockReturnValue(true);
    expect(await recordCalmGap(calm(), sideband)).toBe(false);
    m.sideband.isConnected.mockReturnValue(false);
    m.sideband.callFinished.mockReturnValue(true);
    expect(await recordCalmGap(calm(), sideband)).toBe(false);
    expect(m.claimUnmonitored).not.toHaveBeenCalled();
  });

  it('monitoring back after a recorded-only gap: no "monitoring is back" notice either', async () => {
    m.sideband.getActiveConnections.mockReturnValue(['sess_calm']);
    m.beatSidebandWatch.mockResolvedValue([{ session_id: 'sess_calm', gap_ms: 50_000, basis: 'no_risk' }]);
    expect((await runSidebandGapWatch({ judge: false })).recovered).toBe(1);
    expect(notices()).toEqual([]);
  });

  it('a false recorded-only declaration that is corrected is not announced to staff', async () => {
    vi.useFakeTimers();
    try {
      startSidebandGapWatch();
      m.closeSidebandWatch.mockResolvedValue({
        outcome: 'written',
        corrected: [{ gapMs: 40_000, enforced: false, declaredAt: new Date(), recordedOnly: true }],
      });
      noteSidebandCallOver('sess_calm', 'vendor_closed');
      await vi.advanceTimersByTimeAsync(5);
      expect(notices()).toEqual([]);
    } finally {
      stopSidebandGapWatch();
      vi.useRealTimers();
    }
  });
});

// Review of PR 197, bound (h): a socket that closed normally with no word
// from the vendor is not known to be a gap.
describe('a calm gap whose call may simply have ended', () => {
  const unknown = (): GapCandidate =>
    candidate({ session_id: 'sess_unk', risk_on_record: false, steer_owed: false, state_unknown: true });

  it('is recorded as "state unknown", never as a sideband_gap event (which sets the research flag)', async () => {
    m.getCalmGapCandidates.mockResolvedValue([unknown()]);
    expect((await runSidebandGapWatch({ judge: true })).recorded).toBe(1);
    expect(m.claimUnmonitored.mock.calls[0][0]).toMatchObject({ basis: 'state_unknown', enforcePending: false });
    expect(m.insertStateUnknownEvent.mock.calls).toEqual([
      ['sess_unk', { gap_ms: 41_000, basis: 'state_unknown', enforced: false, declared_after_s: 30 }],
    ]);
    expect(m.noteIntegrityEvent).not.toHaveBeenCalled();
    expect(notices()).toEqual([]);
  });

  it('confirmed later: a sideband attaches, the call was running, and THEN it is a sideband_gap event', async () => {
    m.sideband.getActiveConnections.mockReturnValue(['sess_unk']);
    m.beatSidebandWatch.mockResolvedValue([{ session_id: 'sess_unk', gap_ms: 62_000, basis: 'state_unknown' }]);
    await runSidebandGapWatch({ judge: false });
    expect(m.noteIntegrityEvent.mock.calls.map((c) => c[0])).toEqual([
      expect.objectContaining({ kind: 'sideband_gap', reason: 'reattached_after_gap' }),
    ]);
    expect(notices()).toEqual([]);
  });

  it('the mark that could not be written is tried again, and this instance does not call it a gap meanwhile', async () => {
    vi.useFakeTimers();
    try {
      startSidebandGapWatch();
      m.markCallStateUnknown.mockResolvedValue(false);
      noteSidebandStateUnknown('sess_unk');
      await vi.advanceTimersByTimeAsync(1);
      m.getCalmGapCandidates.mockResolvedValue([{ ...unknown(), state_unknown: false }]);
      await runSidebandGapWatch({ judge: true });
      expect(m.claimUnmonitored.mock.calls[0][0]).toMatchObject({ basis: 'state_unknown' });
      m.markCallStateUnknown.mockResolvedValue(true);
      await runSidebandGapWatch({ judge: true });
      const n = m.markCallStateUnknown.mock.calls.length;
      await runSidebandGapWatch({ judge: true });
      expect(m.markCallStateUnknown).toHaveBeenCalledTimes(n);
    } finally {
      stopSidebandGapWatch();
      vi.useRealTimers();
    }
  });

  it('nothing calm is recorded until the start-up re-attach has run and settled; a risk gap is declared meanwhile', async () => {
    const t0 = Date.now();
    startupReattachPending(t0);
    m.getCalmGapCandidates.mockResolvedValue([unknown()]);
    m.getGapCandidates.mockResolvedValue([candidate()]);
    expect(await runSidebandGapWatch({ judge: true })).toMatchObject({ recorded: 0, declared: 1 });
    startupReattachDone(Date.now());
    expect((await runSidebandGapWatch({ judge: true })).recorded).toBe(0);
    startupReattachDone(Date.now() - REATTACH_SETTLE_MS - 1);
    expect((await runSidebandGapWatch({ judge: true })).recorded).toBe(1);
  });
});

// Audit 484 recount 3, path 16: a steer whose stored row could not be
// written is in no list but the memory of the process that holds it.
describe('the sweep also tries the steers this process holds in memory', () => {
  it('a session the store does not list, with a held copy and an open sideband here, is delivered to', async () => {
    m.sweepOwedSteers.mockResolvedValue({ closed: 0, sessionsOwed: ['s-stored'] });
    m.heldSessions.mockReturnValue(['s-held', 's-stored', 's-not-here']);
    m.sideband.isConnected.mockImplementation((id?: string) => id !== 's-not-here');
    const out = await runSidebandGapWatch({ judge: false });
    expect(m.deliverPendingSteer.mock.calls).toEqual([
      ['s-stored', 'sweep'],
      ['s-held', 'sweep'],
    ]);
    expect(out.delivered).toBe(2);
  });
});

// Audit 484 recount 3, row 18 residual 5.
describe('the gap store cannot be read: the health reading ages to unknown', () => {
  beforeEach(() => noteVendorSuccess('sideband'));

  it('keeps the last reading for fewer passes than the limit, then reads unknown, with one alert', async () => {
    m.getUnmonitoredNow.mockResolvedValue({ sessions: 1, longestGapMs: 45_000, since: new Date() });
    await runSidebandGapWatch({ judge: true });
    expect(vendorHealthSnapshot().status).toBe('degraded');
    m.raise.mockClear();
    m.getUnmonitoredNow.mockResolvedValue(null);
    for (let i = 1; i < GAP_STORE_UNREADABLE_PASSES; i++) {
      await runSidebandGapWatch({ judge: true });
      expect(vendorHealthSnapshot().detail).toMatch(/sideband_gap:1_unmonitored/);
    }
    await runSidebandGapWatch({ judge: true });
    expect(vendorHealthSnapshot()).toMatchObject({ status: 'unknown', detail: 'sideband_gap:unreadable' });
    await runSidebandGapWatch({ judge: true });
    expect(m.raise).toHaveBeenCalledTimes(1);
    expect(m.raise.mock.calls[0][0]).toBe('gap_watch');
    expect(String(m.raise.mock.calls[0][1].message)).toMatch(
      /cannot read whether live voice sessions have a monitoring/,
    );
  });

  it('a healthy "ok" reading does not stand either: unknown, never ok', async () => {
    await runSidebandGapWatch({ judge: true });
    expect(vendorHealthSnapshot().status).toBe('ok');
    m.getGapCandidates.mockResolvedValue(null);
    for (let i = 0; i < GAP_STORE_UNREADABLE_PASSES; i++) await runSidebandGapWatch({ judge: true });
    expect(vendorHealthSnapshot()).toMatchObject({ status: 'unknown', detail: 'sideband_gap:unreadable' });
  });

  it('one pass that works in between starts the count again', async () => {
    m.getUnmonitoredNow.mockResolvedValue(null);
    await runSidebandGapWatch({ judge: true });
    await runSidebandGapWatch({ judge: true });
    m.getUnmonitoredNow.mockResolvedValue({ sessions: 0, longestGapMs: 0, since: null });
    await runSidebandGapWatch({ judge: true });
    m.getUnmonitoredNow.mockResolvedValue(null);
    await runSidebandGapWatch({ judge: true });
    await runSidebandGapWatch({ judge: true });
    expect(vendorHealthSnapshot().status).toBe('ok');
  });

  it('the next reading that works ends it, with the restored notice', async () => {
    m.getUnmonitoredNow.mockResolvedValue(null);
    for (let i = 0; i < GAP_STORE_UNREADABLE_PASSES; i++) await runSidebandGapWatch({ judge: true });
    expect(vendorHealthSnapshot().status).toBe('unknown');
    m.getUnmonitoredNow.mockResolvedValue({ sessions: 0, longestGapMs: 0, since: null });
    await runSidebandGapWatch({ judge: true });
    expect(vendorHealthSnapshot().status).toBe('ok');
    expect(m.clear).toHaveBeenCalledWith('gap_watch');
    expect(m.clear).not.toHaveBeenCalledWith('vendor');
  });

  it('migration 154 is not applied: said at once and once, as its own reading, never "no gaps"', async () => {
    m.harnessStateKnownMissing.mockReturnValue(true);
    m.getGapCandidates.mockResolvedValue(null);
    m.getCalmGapCandidates.mockResolvedValue(null);
    m.getUnmonitoredNow.mockResolvedValue(null);
    await runSidebandGapWatch({ judge: true });
    expect(vendorHealthSnapshot()).toMatchObject({ status: 'unknown', detail: 'sideband_gap:migration_154_missing' });
    await runSidebandGapWatch({ judge: true });
    await runSidebandGapWatch({ judge: true });
    expect(m.raise).toHaveBeenCalledTimes(1);
    expect(String(m.raise.mock.calls[0][1].message)).toMatch(/migration 154 is not applied/);
  });

  it('a vendor signal that is failing still reads degraded, with the unknown gap reading beside it', async () => {
    const { noteVendorFailure } = await import('./vendorHealth.service.js');
    noteVendorFailure('mint', 'quota');
    noteVendorFailure('mint', 'quota');
    m.getUnmonitoredNow.mockResolvedValue(null);
    for (let i = 0; i < GAP_STORE_UNREADABLE_PASSES; i++) await runSidebandGapWatch({ judge: true });
    expect(vendorHealthSnapshot().status).toBe('degraded');
    expect(vendorHealthSnapshot().detail).toMatch(/mint:quota, sideband_gap:unreadable/);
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

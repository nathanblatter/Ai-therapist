// The outcome of ending an unmonitored session, and its words (audit 484
// recount 3, path 5). The callers are tested in
// sidebandGapWatch.service.test.ts and sidebandManager.unmonitoredEnd.test.ts.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const m = vi.hoisted(() => ({ emit: vi.fn(), noteIntegrityEvent: vi.fn(), sendCrisisAlert: vi.fn() }));
vi.mock('./harnessStateNotice.js', () => ({ emitHarnessStateNotice: m.emit }));
vi.mock('./sessionIntegrity.service.js', () => ({ noteIntegrityEvent: m.noteIntegrityEvent }));
vi.mock('./crisisAlert.service.js', () => ({ sendCrisisAlert: m.sendCrisisAlert }));

// The row is not available here (no migration 159): this process's memory
// alone. With it: unmonitoredPages.test.ts.
vi.mock('../db/harnessState.queries.js', () => ({
  sessionParticipation: async () => 'participant',
  insertStateUnknownEvent: async () => true,
}));
vi.mock('../utils/pagerBlankedProcess.js', () => ({ isPagerBlankedHarnessProcess: () => false }));
vi.mock('../db/unmonitoredEnd.queries.js', () => ({
  END_PAGE_CLAIM_MS: 30_000,
  readEndedBy: async () => null,
  reclaimEndPage: async () => ({ claim: 'unavailable' }),
  claimEndPage: async () => ({ claim: 'unavailable' }),
  recordEndPage: async () => false,
  claimEndCorrection: async () => false,
  recordEndFailure: async () => null,
  claimEndAttempt: async () => ({ claim: 'unavailable' }),
  sidebandOpenedWithin: async () => false,
  beatenElsewhereWithin: async () => false,
  readEndState: async () => null,
}));

import {
  _resetUnmonitoredEndingsForTests,
  forgetUnmonitoredEnd,
  readUnmonitoredEndOutcome,
  settleUnmonitoredEnd,
  unmonitoredEndBackoffMs,
  unmonitoredEndDue,
  UNMONITORED_END_RETRY_BASE_MS,
  UNMONITORED_END_RETRY_MAX_MS,
} from './unmonitoredEnding.service.js';
import { HARNESS_STATE_STATUSES, harnessStateLine } from '../../shared/harnessStateNotice.js';
import { describeIntegrityEvent } from '../../shared/sessionIntegrity.js';

const WHAT = 'the monitoring connection to this live voice session has been down for 45 s.';
const settle = (outcome: unknown, over: Record<string, unknown> = {}) =>
  settleUnmonitoredEnd({ sessionId: 's1', outcome, what: WHAT, source: 'gap_watch', ...over });

beforeEach(() => {
  vi.clearAllMocks();
  _resetUnmonitoredEndingsForTests();
  m.sendCrisisAlert.mockResolvedValue(true);
});

describe('an outcome that is not known is not "ended"', () => {
  it.each([undefined, null, {}, { result: 'done' }, 'ended', true])('%j reads as failed', (value) => {
    expect(readUnmonitoredEndOutcome(value)).toEqual({
      result: 'failed',
      page: 'not_attempted',
      failure: 'end_failed',
    });
  });
  it('a real outcome is kept', () => {
    expect(readUnmonitoredEndOutcome({ result: 'ended', page: 'delivered' })).toEqual({
      result: 'ended',
      page: 'delivered',
    });
    expect(readUnmonitoredEndOutcome({ result: 'failed', page: 'bogus', failure: 'status_unreadable' })).toEqual({
      result: 'failed',
      page: 'not_attempted',
      failure: 'status_unreadable',
    });
  });
});

describe('the backoff', () => {
  it('doubles from 10 s and stops at 5 minutes', () => {
    expect(unmonitoredEndBackoffMs(1)).toBe(UNMONITORED_END_RETRY_BASE_MS);
    expect(unmonitoredEndBackoffMs(2)).toBe(20_000);
    expect(unmonitoredEndBackoffMs(3)).toBe(40_000);
    expect(unmonitoredEndBackoffMs(20)).toBe(UNMONITORED_END_RETRY_MAX_MS);
  });
  it('a session never tried is due; a failed one is not until its backoff is over; forgetting it makes it due', async () => {
    expect(unmonitoredEndDue('s1')).toBe(true);
    const settled = await settle({ result: 'failed', page: 'delivered', failure: 'end_failed' });
    expect(settled.retryInMs).toBe(UNMONITORED_END_RETRY_BASE_MS);
    expect(unmonitoredEndDue('s1')).toBe(false);
    expect(unmonitoredEndDue('s1', Date.now() + UNMONITORED_END_RETRY_BASE_MS + 1)).toBe(true);
    forgetUnmonitoredEnd('s1');
    expect(unmonitoredEndDue('s1')).toBe(true);
  });
});

describe('the words follow from the outcome', () => {
  it('ended and paged', async () => {
    await settle({ result: 'ended', page: 'delivered' });
    expect(m.emit.mock.calls).toEqual([
      [
        's1',
        'unmonitored_ended',
        `Unmonitored session: ${WHAT} It was ended as an unmonitored session and the on-call was paged.`,
      ],
    ]);
    expect(m.noteIntegrityEvent.mock.calls[0][0]).toMatchObject({ kind: 'sideband_gap', reason: 'unmonitored_ended' });
  });
  it('ended, page not delivered', async () => {
    await settle({ result: 'ended', page: 'not_delivered' });
    expect(m.emit.mock.calls[0][1]).toBe('unmonitored_ended_not_paged');
    expect(m.emit.mock.calls[0][2]).toBe(
      `Unmonitored session: ${WHAT} It was ended as an unmonitored session. The on-call page was NOT delivered. Review the session.`,
    );
  });
  it('failed: never "ended", never "being ended"', async () => {
    await settle({ result: 'failed', page: 'not_delivered', failure: 'end_failed' });
    expect(m.emit.mock.calls[0][1]).toBe('unmonitored_end_failed');
    expect(m.emit.mock.calls[0][2]).toBe(
      `Unmonitored session: ${WHAT} Ending it FAILED (attempt 1): the call may still be running with no crisis detection. ` +
        'The on-call page was NOT delivered. The server tries again in 10 s. End the session from Live Monitoring.',
    );
    expect(m.sendCrisisAlert).not.toHaveBeenCalled();
  });
  it('not active: nothing is said and nothing is recorded as an ending', async () => {
    expect((await settle({ result: 'not_active', page: 'not_attempted' })).retryInMs).toBeNull();
    expect(m.emit).not.toHaveBeenCalled();
    expect(m.noteIntegrityEvent).not.toHaveBeenCalled();
  });
  it('the sideband path says nothing when its ending works the first time (as before), and records it', async () => {
    await settle({ result: 'ended', page: 'delivered' }, { source: 'sideband' });
    expect(m.emit).not.toHaveBeenCalled();
  });
  it('every new status has a fixed line, and every new reason a trace line', () => {
    for (const status of [
      'unmonitored_ended',
      'unmonitored_ended_not_paged',
      'unmonitored_end_failed',
      'unmonitored_already_ended',
      'steer_not_stored',
    ] as const) {
      expect(HARNESS_STATE_STATUSES[status].alarming).toBe(true);
      expect(harnessStateLine(status)).not.toMatch(/is being ended/);
    }
    expect(HARNESS_STATE_STATUSES.unmonitored_end_failed.topic).toBe('monitoring');
    expect(HARNESS_STATE_STATUSES.steer_not_stored.topic).toBe('steer');
    for (const reason of [
      'unmonitored_ended',
      'unmonitored_end_failed',
      'unmonitored_already_ended',
      'monitoring_back',
      'unmonitored_no_risk',
    ]) {
      expect(describeIntegrityEvent({ kind: 'sideband_gap', reason })).not.toBe(
        `Server detached from the call: ${reason}`,
      );
      expect(describeIntegrityEvent({ kind: 'sideband_gap', reason })).not.toContain(reason);
    }
    expect(describeIntegrityEvent({ kind: 'pipeline_error_after_scoring', reason: 'safety_steer_not_stored' })).toMatch(
      /^Safety steer not stored/,
    );
  });
});

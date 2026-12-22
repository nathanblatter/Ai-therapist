// The age gate could not finish: the record and the staff notice (harness
// wave 4, audit row 21). Where it is called from is tested with the callers
// (crisisPipeline.voiceSafety.test.ts, routes/public/chat.routes.screenSaved.test.ts).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const m = vi.hoisted(() => ({
  noteIntegrityEvent: vi.fn(),
  emit: vi.fn(async (..._args: unknown[]) => undefined),
  isHarnessOrDemoSession: vi.fn(),
  knownDemo: vi.fn(),
}));
vi.mock('./sessionIntegrity.service.js', () => ({ noteIntegrityEvent: m.noteIntegrityEvent }));
vi.mock('../utils/adminBroadcast.js', () => ({ broadcastAdminEventForSession: m.emit }));
vi.mock('../db/crisisCardDelivery.queries.js', () => ({ isHarnessOrDemoSession: m.isHarnessOrDemoSession }));
vi.mock('../utils/sessionAccounts.js', () => ({ knownDemoAccountSession: m.knownDemo }));

import {
  AGE_NOTICE_AUDIENCE_TIMEOUT_MS,
  _readAgeNoticeAudienceInTests,
  _resetAgeConfirmFailureForTests,
  noteAgeConfirmFailed,
} from './ageConfirmFailure.js';
import { _settleBackgroundForTests } from '../utils/backgroundWork.js';
import { HARNESS_STATE_EVENT, HARNESS_STATE_STATUSES, harnessStateLine } from '../../shared/harnessStateNotice.js';
import { staffFeedOperationalLine } from '../../shared/staffFeed.js';
import { INTEGRITY_EVENT_KINDS, describeIntegrityEvent } from '../../shared/sessionIntegrity.js';

const LINE =
  "UNDER-18 CHECK NOT COMPLETED: the participant's words matched the age screen and the confirmation could not be obtained. " +
  'The session was NOT ended and continues. On-call NOT paged. Review the transcript.';
const fail = (sessionId: string, over: Partial<Parameters<typeof noteAgeConfirmFailed>[0]> = {}) =>
  noteAgeConfirmFailed({ sessionId, channel: 'voice', reason: 'confirm_error', attempts: 2, ...over });
const notices = () => m.emit.mock.calls.filter(([, event]) => event === HARNESS_STATE_EVENT);

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  _resetAgeConfirmFailureForTests();
  _readAgeNoticeAudienceInTests(true);
  m.isHarnessOrDemoSession.mockResolvedValue(false);
  m.knownDemo.mockReturnValue(null);
  (globalThis as { io?: unknown }).io = {};
});
afterEach(() => {
  _readAgeNoticeAudienceInTests(false);
  delete (globalThis as { io?: unknown }).io;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('noteAgeConfirmFailed', () => {
  it('writes the integrity event and tells staff, with the fixed words', async () => {
    fail('s1');
    await _settleBackgroundForTests();
    expect(m.noteIntegrityEvent.mock.calls).toEqual([
      [
        {
          sessionId: 's1',
          kind: 'age_confirm_failed',
          reason: 'confirm_error',
          detail: { channel: 'voice', attempts: 2 },
        },
      ],
    ]);
    expect(notices()).toHaveLength(1);
    const [, , payload, sessionId] = notices()[0];
    expect(sessionId).toBe('s1');
    expect(payload).toMatchObject({ sessionId: 's1', status: 'age_confirm_failed', message: LINE });
  });

  it('every failure is on the record; the notice is once per session', async () => {
    fail('s1');
    fail('s1', { channel: 'chat', reason: 'handling_error', attempts: 1 });
    fail('s2');
    await _settleBackgroundForTests();
    expect(m.noteIntegrityEvent).toHaveBeenCalledTimes(3);
    expect(m.noteIntegrityEvent.mock.calls[1][0]).toMatchObject({
      reason: 'handling_error',
      detail: { channel: 'chat', attempts: 1 },
    });
    expect(notices().map(([, , , sessionId]) => sessionId)).toEqual(['s1', 's2']);
  });

  it('a demo or harness session: the record, and no staff notice', async () => {
    m.isHarnessOrDemoSession.mockResolvedValue(true);
    fail('s_demo');
    m.knownDemo.mockReturnValue(true);
    fail('s_known_demo');
    await _settleBackgroundForTests();
    expect(m.noteIntegrityEvent).toHaveBeenCalledTimes(2);
    expect(notices()).toEqual([]);
    // The known-demo answer needed no read.
    expect(m.isHarnessOrDemoSession).toHaveBeenCalledTimes(1);
  });

  it('whose session it is cannot be read: staff are told (a real session is assumed), except for a harness id', async () => {
    m.isHarnessOrDemoSession.mockRejectedValue(new Error('db down'));
    fail('s1');
    fail('redteam_rt_1');
    await _settleBackgroundForTests();
    expect(notices().map(([, , , sessionId]) => sessionId)).toEqual(['s1']);
  });

  it('a read that never answers does not hold the notice past its bound', async () => {
    vi.useFakeTimers();
    m.isHarnessOrDemoSession.mockReturnValue(new Promise(() => {}));
    fail('s1');
    await vi.advanceTimersByTimeAsync(AGE_NOTICE_AUDIENCE_TIMEOUT_MS);
    await _settleBackgroundForTests();
    expect(notices()).toHaveLength(1);
  });

  it('nothing here ends, holds or pages: the only effects are the event and the notice', async () => {
    fail('s1');
    await _settleBackgroundForTests();
    expect(m.emit.mock.calls.map(([, event]) => event)).toEqual([HARNESS_STATE_EVENT]);
    expect(m.emit.mock.calls.some(([, event]) => event === 'session:page-decision')).toBe(false);
  });

  it('never throws, whatever fails underneath', async () => {
    m.noteIntegrityEvent.mockImplementation(() => {
      throw new Error('boom');
    });
    expect(() => fail('s1')).not.toThrow();
    m.noteIntegrityEvent.mockReset();
    m.emit.mockRejectedValue(new Error('down'));
    expect(() => fail('s2')).not.toThrow();
    await _settleBackgroundForTests();
  });
});

describe('the words', () => {
  it('the status is a notice of its own topic, alarming, with the fixed line the feed shows', () => {
    expect(HARNESS_STATE_STATUSES.age_confirm_failed).toEqual({ topic: 'eligibility', alarming: true, line: LINE });
    expect(harnessStateLine('age_confirm_failed')).toBe(LINE);
    expect(staffFeedOperationalLine(HARNESS_STATE_EVENT, { status: 'age_confirm_failed', message: 'ignored' })).toBe(
      LINE,
    );
  });

  it('the three kinds of migration 160 are known kinds with staff words, and so are their reasons', () => {
    expect(describeIntegrityEvent({ kind: 'age_confirm_failed', reason: 'confirm_error' })).toBe(
      'Under-18 check could not be confirmed; the session continued: the confirmation call failed',
    );
    expect(describeIntegrityEvent({ kind: 'age_confirm_failed', reason: 'handling_error' })).toBe(
      'Under-18 check could not be confirmed; the session continued: the check failed before it could finish',
    );
    expect(describeIntegrityEvent({ kind: 'ending_recorded_late', reason: 'write_failed' })).toBe(
      'How the session ended was recorded late: the first write failed; a background retry wrote it',
    );
    expect(describeIntegrityEvent({ kind: 'ending_recorded_late', reason: 'write_timed_out' })).toBe(
      'How the session ended was recorded late: the first write did not finish in time; a background retry wrote it',
    );
    expect(describeIntegrityEvent({ kind: 'output_unscreened_crisis_reply' })).toBe(
      'Assistant reply on a crisis turn shown without an output screen',
    );
    expect(describeIntegrityEvent({ kind: 'card_not_shown', reason: 'legacy_client' })).toContain(
      'the participant browser runs a page from before display confirmation and cannot confirm',
    );
    for (const kind of ['ending_recorded_late', 'output_unscreened_crisis_reply', 'age_confirm_failed'] as const) {
      expect(INTEGRITY_EVENT_KINDS).toContain(kind);
    }
  });
});

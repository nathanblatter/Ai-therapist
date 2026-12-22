// The age gate could not finish: the record and the staff notice (harness
// wave 4, audit row 21). Where it is called from is tested with the callers
// (crisisPipeline.voiceSafety.test.ts, routes/public/chat.routes.screenSaved.test.ts).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const m = vi.hoisted(() => ({
  noteIntegrityEvent: vi.fn(),
  emit: vi.fn(async (..._args: unknown[]) => undefined),
  isHarnessOrDemoSession: vi.fn(),
  knownDemo: vi.fn(),
  getSessionIntegrityEvents: vi.fn(),
  getEndingEvidence: vi.fn(),
}));
vi.mock('./sessionIntegrity.service.js', () => ({ noteIntegrityEvent: m.noteIntegrityEvent }));
vi.mock('../utils/adminBroadcast.js', () => ({ broadcastAdminEventForSession: m.emit }));
vi.mock('../db/crisisCardDelivery.queries.js', () => ({ isHarnessOrDemoSession: m.isHarnessOrDemoSession }));
vi.mock('../db/sessionIntegrity.queries.js', () => ({ getSessionIntegrityEvents: m.getSessionIntegrityEvents }));
vi.mock('../db/sessionEndings.queries.js', () => ({ getEndingEvidence: m.getEndingEvidence }));
vi.mock('../utils/sessionAccounts.js', () => ({ knownDemoAccountSession: m.knownDemo }));

import {
  AGE_NOTICE_AUDIENCE_TIMEOUT_MS,
  _readAgeNoticeAudienceInTests,
  _resetAgeConfirmFailureForTests,
  noteAgeConfirmFailed,
} from './ageConfirmFailure.js';
import { _resetConfirmedMinorsForTests, noteMinorConfirmed } from '../utils/confirmedMinors.js';
import { _settleBackgroundForTests } from '../utils/backgroundWork.js';
import { HARNESS_STATE_EVENT, HARNESS_STATE_STATUSES, harnessStateLine } from '../../shared/harnessStateNotice.js';
import { staffFeedOperationalLine } from '../../shared/staffFeed.js';
import { INTEGRITY_EVENT_KINDS, describeIntegrityEvent } from '../../shared/sessionIntegrity.js';

const LINE =
  "UNDER-18 CHECK NOT COMPLETED: the participant's words matched the age screen and the confirmation could not be obtained. " +
  'This notice does not page the on-call. Review the transcript.';
const NOT_ENDED = 'The session is NOT recorded as ended and may be continuing.';
const fail = (sessionId: string, over: Partial<Parameters<typeof noteAgeConfirmFailed>[0]> = {}) =>
  noteAgeConfirmFailed({ sessionId, channel: 'voice', reason: 'confirm_error', attempts: 2, ...over });
const notices = () => m.emit.mock.calls.filter(([, event]) => event === HARNESS_STATE_EVENT);

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  _resetAgeConfirmFailureForTests();
  _resetConfirmedMinorsForTests();
  _readAgeNoticeAudienceInTests(true);
  m.isHarnessOrDemoSession.mockResolvedValue(false);
  m.knownDemo.mockReturnValue(null);
  m.getSessionIntegrityEvents.mockResolvedValue([]);
  m.getEndingEvidence.mockResolvedValue({ status: 'active' });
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
          detail: { channel: 'voice', attempts: 2, session_status: 'not_ended' },
        },
      ],
    ]);
    expect(notices()).toHaveLength(1);
    const [, , payload, sessionId] = notices()[0];
    expect(sessionId).toBe('s1');
    expect(payload).toMatchObject({ sessionId: 's1', status: 'age_confirm_failed', message: `${LINE} ${NOT_ENDED}` });
  });

  it('every failure is on the record; the notice is once per session', async () => {
    fail('s1');
    fail('s1', { channel: 'chat', reason: 'handling_error', attempts: 1 });
    fail('s2');
    await _settleBackgroundForTests();
    expect(m.noteIntegrityEvent).toHaveBeenCalledTimes(3);
    const second = m.noteIntegrityEvent.mock.calls.map(([e]) => e).filter((e) => e.sessionId === 's1')[1];
    expect(second).toMatchObject({
      reason: 'handling_error',
      detail: { channel: 'chat', attempts: 1 },
    });
    expect(notices().map(([, , , sessionId]) => sessionId)).toEqual(['s1', 's2']);
  });

  it('a demo or harness session: the record, and no staff notice', async () => {
    m.isHarnessOrDemoSession.mockResolvedValue(true);
    fail('s_demo');
    await _settleBackgroundForTests();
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

// Review of PR 198, F2.
describe('a verdict that WAS obtained is never reported as one that could not be', () => {
  const NOT_MINOR = HARNESS_STATE_STATUSES.age_check_handling_failed.line;
  const MINOR = HARNESS_STATE_STATUSES.age_minor_handling_failed.line;
  const sent = () => notices().map(([, , payload]) => payload as { status: string; message: string });

  it.each([
    ['active', 'not_ended', 'The session is NOT recorded as ended and may be continuing.'],
    ['ended', 'ended', 'The session is recorded as ENDED.'],
    ['archived', 'ended', 'The session is recorded as ENDED.'],
    [undefined, 'unknown', 'Whether the session was ended could NOT be read.'],
  ])('the session status is read at that moment: %s', async (status, code, sentence) => {
    m.getEndingEvidence.mockResolvedValue(status === undefined ? null : { status });
    fail('s1', { channel: 'chat', reason: 'minor_confirmed_handling_failed', attempts: undefined });
    await _settleBackgroundForTests();
    expect(sent()).toEqual([
      expect.objectContaining({ status: 'age_minor_handling_failed', message: `${MINOR} ${sentence}` }),
    ]);
    expect(m.noteIntegrityEvent.mock.calls).toEqual([
      [
        {
          sessionId: 's1',
          kind: 'age_confirm_failed',
          reason: 'minor_confirmed_handling_failed',
          detail: { channel: 'chat', session_status: code },
        },
      ],
    ]);
  });

  it('the status read fails or hangs: said to be unknown, never assumed', async () => {
    m.getEndingEvidence.mockRejectedValue(new Error('db down'));
    fail('s1', { reason: 'handling_error' });
    await _settleBackgroundForTests();
    expect(sent()[0]).toMatchObject({
      status: 'age_check_handling_failed',
      message: `${NOT_MINOR} Whether the session was ended could NOT be read.`,
    });
    vi.useFakeTimers();
    m.getEndingEvidence.mockReturnValue(new Promise(() => {}));
    fail('s2', { reason: 'handling_error' });
    await vi.advanceTimersByTimeAsync(AGE_NOTICE_AUDIENCE_TIMEOUT_MS);
    await _settleBackgroundForTests();
    expect(sent()[1].message).toContain('could NOT be read');
  });

  // Second review of PR 198, N1.
  it('"I\'m 15 and I want to kill myself": the crisis page may have gone out for the same words, so no line says nobody was paged', async () => {
    fail('s1');
    await _settleBackgroundForTests();
    expect(sent()[0].message).toContain('This notice does not page the on-call.');
    for (const status of ['age_confirm_failed', 'age_check_handling_failed', 'age_minor_handling_failed'] as const) {
      expect(HARNESS_STATE_STATUSES[status].line).not.toMatch(/On-call NOT paged|NOT ended|continues/);
    }
  });

  it('the session is over when the confirmation fails (the participant hung up): the notice says ENDED, never that it continues', async () => {
    m.getEndingEvidence.mockResolvedValue({ status: 'ended' });
    fail('s1');
    await _settleBackgroundForTests();
    expect(sent()).toEqual([
      expect.objectContaining({
        status: 'age_confirm_failed',
        message: `${LINE} The session is recorded as ENDED.`,
      }),
    ]);
    expect(m.noteIntegrityEvent.mock.calls[0][0].detail).toMatchObject({ session_status: 'ended' });
  });

  it('an earlier fragment already confirmed a minor and the session is being ended: recorded, the lesser notice is not sent', async () => {
    noteMinorConfirmed('s1');
    fail('s1');
    fail('s1', { reason: 'handling_error' });
    await _settleBackgroundForTests();
    expect(m.noteIntegrityEvent).toHaveBeenCalledTimes(2);
    expect(sent()).toEqual([]);
    // Failing to end it is still told; another session is unaffected.
    fail('s1', { reason: 'minor_confirmed_handling_failed' });
    fail('s2');
    await _settleBackgroundForTests();
    expect(
      sent()
        .map((n) => n.status)
        .sort(),
    ).toEqual(['age_confirm_failed', 'age_minor_handling_failed']);
  });

  it('neither new line says the confirmation was missing, or what became of the session', () => {
    for (const line of [NOT_MINOR, MINOR]) {
      expect(line).not.toMatch(/could not be obtained|NOT ended|continues/);
      expect(line).toContain('This notice does not page the on-call.');
    }
    expect(harnessStateLine('age_minor_handling_failed')).toBe(MINOR);
    expect(MINOR).toContain('more serious');
  });

  it('a confirmed minor is still told after a lesser notice; a lesser one never follows it', async () => {
    fail('s1');
    await _settleBackgroundForTests();
    fail('s1', { reason: 'minor_confirmed_handling_failed' });
    await _settleBackgroundForTests();
    fail('s1');
    fail('s1', { reason: 'handling_error' });
    await _settleBackgroundForTests();
    expect(sent().map((n) => n.status)).toEqual(['age_confirm_failed', 'age_minor_handling_failed']);
    expect(m.noteIntegrityEvent).toHaveBeenCalledTimes(4);
  });
});

// Review of PR 198, item (f).
describe('once per session across restarts and containers', () => {
  const recorded = (reason: string, kind = 'age_confirm_failed') => [{ kind, reason }];

  it('a failure already on the record (another process told staff): the event is written, the notice is not repeated', async () => {
    m.getSessionIntegrityEvents.mockResolvedValue(recorded('confirm_error'));
    fail('s1');
    await _settleBackgroundForTests();
    expect(m.noteIntegrityEvent).toHaveBeenCalledTimes(1);
    expect(notices()).toEqual([]);
    // More serious than what is on record: told.
    fail('s1', { reason: 'minor_confirmed_handling_failed' });
    await _settleBackgroundForTests();
    expect(notices()).toHaveLength(1);
  });

  it('the record is read once, and before this failure is written to it', async () => {
    const order: string[] = [];
    m.getSessionIntegrityEvents.mockImplementation(async () => (order.push('read'), []));
    m.noteIntegrityEvent.mockImplementation(() => void order.push('write'));
    fail('s1');
    await _settleBackgroundForTests();
    fail('s1');
    await _settleBackgroundForTests();
    expect(order).toEqual(['read', 'write', 'write']);
    expect(notices()).toHaveLength(1);
  });

  it('two failures at once: the second is not taken for an earlier one, and staff are told', async () => {
    const rows: Array<{ kind: string; reason: string }> = [];
    m.getSessionIntegrityEvents.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 5));
      return [...rows];
    });
    m.noteIntegrityEvent.mockImplementation((e: { kind: string; reason: string }) => void rows.push(e));
    fail('s1');
    fail('s1');
    await _settleBackgroundForTests();
    expect(rows).toHaveLength(2);
    expect(notices()).toHaveLength(1);
  });

  it('another kind of event on the session is not this notice', async () => {
    m.getSessionIntegrityEvents.mockResolvedValue(recorded('unmonitored', 'sideband_gap'));
    fail('s1');
    await _settleBackgroundForTests();
    expect(notices()).toHaveLength(1);
  });

  it.each([
    ['fails', () => m.getSessionIntegrityEvents.mockRejectedValue(new Error('db down'))],
    ['has no table', () => m.getSessionIntegrityEvents.mockResolvedValue(null)],
  ])('the read %s: the event is still written and staff are told', async (_what, set) => {
    set();
    fail('s1');
    await _settleBackgroundForTests();
    expect(m.noteIntegrityEvent).toHaveBeenCalledTimes(1);
    expect(notices()).toHaveLength(1);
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
      'Under-18 check could not be confirmed: the confirmation call failed',
    );
    expect(describeIntegrityEvent({ kind: 'age_confirm_failed', reason: 'handling_error' })).toBe(
      'Under-18 check: the confirmation ran and did not confirm a minor with enough confidence; handling its result failed',
    );
    expect(describeIntegrityEvent({ kind: 'age_confirm_failed', reason: 'minor_confirmed_handling_failed' })).toBe(
      'Under-18 CONFIRMED, and ending the session for it failed part-way: check whether the session was ended',
    );
    expect(describeIntegrityEvent({ kind: 'ending_recorded_late', reason: 'write_failed' })).toBe(
      'How the session ended was recorded late: the first write failed; a background retry wrote it',
    );
    expect(describeIntegrityEvent({ kind: 'ending_recorded_late', reason: 'write_timed_out' })).toBe(
      'How the session ended was recorded late: the first write did not finish in time and left no record; a background retry wrote it',
    );
    expect(describeIntegrityEvent({ kind: 'output_unscreened_crisis_reply' })).toBe(
      'Assistant reply on a crisis turn shown without an output screen',
    );
    expect(describeIntegrityEvent({ kind: 'card_not_shown', reason: 'cannot_confirm' })).toContain(
      'the participant browser runs a page from before display confirmation and cannot confirm',
    );
    for (const kind of ['ending_recorded_late', 'output_unscreened_crisis_reply', 'age_confirm_failed'] as const) {
      expect(INTEGRITY_EVENT_KINDS).toContain(kind);
    }
  });
});

import { describe, expect, it } from 'vitest';
import {
  MAX_HARNESS_NOTICES,
  addHarnessNotice,
  dismissHarnessNotice,
  dismissHarnessNoticesForSession,
  harnessNoticeKey,
  readHarnessNotice,
  type HarnessNotice,
} from './harnessStateNotices';
import { HARNESS_STATE_EVENT, HARNESS_STATE_STATUSES, harnessStateLine } from '../../../shared/harnessStateNotice';
import { createFeedOrder } from '../lib/staffFeedOrder';

const notice = (sessionId: string, status: string, message = `${status} for ${sessionId}`): HarnessNotice => {
  const n = readHarnessNotice({ sessionId, status, message, at: '2026-12-22T00:00:00.000Z' });
  if (!n) throw new Error('not a notice');
  return n;
};

describe('harness-state notices', () => {
  it('is not the paging event', () => {
    expect(HARNESS_STATE_EVENT).not.toBe('session:page-decision');
    // Safety-critical by its name (adminBroadcast isSafetyCriticalEvent).
    expect(HARNESS_STATE_EVENT.startsWith('session:crisis-')).toBe(true);
  });

  it('reads a server notice and rejects a malformed one', () => {
    expect(notice('s1', 'unmonitored')).toMatchObject({
      sessionId: 's1',
      status: 'unmonitored',
      topic: 'monitoring',
      alarming: true,
      message: 'unmonitored for s1',
    });
    expect(readHarnessNotice(undefined)).toBeNull();
    expect(readHarnessNotice({ status: 'unmonitored', message: 'x' })).toBeNull();
    expect(readHarnessNotice({ sessionId: 's1', message: 'x' })).toBeNull();
    expect(readHarnessNotice({ sessionId: 's1', status: 'a sentence, not a code' })).toBeNull();
  });

  it('shows the fixed line when the message was removed', () => {
    for (const status of Object.keys(HARNESS_STATE_STATUSES)) {
      const n = readHarnessNotice({ sessionId: 's1', status });
      expect(n?.message).toBe(harnessStateLine(status));
      expect(n?.message.length).toBeGreaterThan(20);
    }
  });

  it('shows a status this build does not know as an alert that replaces nothing', () => {
    const list = addHarnessNotice([notice('s1', 'unmonitored')], notice('s1', 'something_new'));
    expect(list.map((n) => n.status)).toEqual(['something_new', 'unmonitored']);
    expect(list[0].alarming).toBe(true);
    expect(readHarnessNotice({ sessionId: 's1', status: 'something_new' })?.message).toMatch(/Review the session/);
  });

  it('a Correction replaces the unmonitored notice it corrects, not a second entry', () => {
    let list = addHarnessNotice([], notice('s1', 'unmonitored'));
    list = addHarnessNotice(list, notice('s1', 'corrected'));
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ sessionId: 's1', status: 'corrected', alarming: false });
  });

  it.each(['unmonitored_waiting', 'unmonitored_ended', 'monitoring_back', 'gap_found'])(
    'a later monitoring notice (%s) replaces the earlier one for the same session',
    (status) => {
      const list = addHarnessNotice(addHarnessNotice([], notice('s1', 'unmonitored')), notice('s1', status));
      expect(list.map((n) => n.status)).toEqual([status]);
    },
  );

  it('keeps a notice on another topic or about another session', () => {
    let list = addHarnessNotice([], notice('s1', 'unmonitored'));
    list = addHarnessNotice(list, notice('s1', 'steer_never_injected'));
    list = addHarnessNotice(list, notice('s1', 'ladder_incomplete'));
    list = addHarnessNotice(list, notice('s2', 'unmonitored'));
    list = addHarnessNotice(list, notice('s2', 'corrected'));
    expect(list.map((n) => `${n.sessionId}:${n.status}`)).toEqual([
      's2:corrected',
      's1:ladder_incomplete',
      's1:steer_never_injected',
      's1:unmonitored',
    ]);
    // The ladder's later notices replace its earlier one.
    list = addHarnessNotice(list, notice('s1', 'ladder_incomplete_at_end'));
    expect(list.filter((n) => n.sessionId === 's1' && n.topic === 'ladder').map((n) => n.status)).toEqual([
      'ladder_incomplete_at_end',
    ]);
  });

  it('dismisses one notice, or every notice about a session', () => {
    let list = addHarnessNotice([], notice('s1', 'unmonitored'));
    list = addHarnessNotice(list, notice('s1', 'ladder_incomplete'));
    list = addHarnessNotice(list, notice('s2', 'unmonitored'));
    expect(dismissHarnessNotice(list, harnessNoticeKey(list[1])).map((n) => `${n.sessionId}:${n.topic}`)).toEqual([
      's2:monitoring',
      's1:monitoring',
    ]);
    expect(dismissHarnessNoticesForSession(list, 's1').map((n) => n.sessionId)).toEqual(['s2']);
  });

  it('is bounded', () => {
    let list: HarnessNotice[] = [];
    for (let i = 0; i < MAX_HARNESS_NOTICES + 5; i++) list = addHarnessNotice(list, notice(`s${i}`, 'unmonitored'));
    expect(list).toHaveLength(MAX_HARNESS_NOTICES);
    expect(list[0].sessionId).toBe(`s${MAX_HARNESS_NOTICES + 4}`);
  });

  it('a late full copy of "unmonitored" does not replace the Correction on screen', () => {
    const order = createFeedOrder();
    const group = (n: HarnessNotice) => `harness:${n.topic}`;
    const reduced = {
      sessionId: 's1',
      status: 'unmonitored',
      redaction_withheld: { fields: ['message'], reason: 'organization_unknown', alertId: 'a1' },
    };
    const first = readHarnessNotice(reduced)!;
    expect(order.accept(group(first), 's1', reduced, 1_000)).toBe(true);
    const correction = { sessionId: 's1', status: 'corrected', message: 'Correction' };
    const second = readHarnessNotice(correction)!;
    expect(order.accept(group(second), 's1', correction, 2_000)).toBe(true);
    const late = {
      sessionId: 's1',
      status: 'unmonitored',
      message: 'full',
      feed_delivery: { late: true, alertId: 'a1', at: '2026-12-22T00:00:00.000Z', ageMs: 4_000 },
    };
    expect(order.accept(group(readHarnessNotice(late)!), 's1', late, 5_000)).toBe(false);
    // ... and never touches the paging notice's own state for the session.
    expect(order.accept('page', 's1', { sessionId: 's1', outcome: 'not_delivered' }, 5_000)).toBe(true);
  });
});

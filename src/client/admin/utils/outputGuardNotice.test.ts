import { describe, expect, it } from 'vitest';
import {
  OUTPUT_GUARD_NOTICE_EVENT,
  OUTPUT_GUARD_NOTICE_MAX,
  addOutputGuardNotice,
  dismissOutputGuardNotice,
  outputGuardNotice,
} from './outputGuardNotice';
import { OUTPUT_GUARD_OUTCOME_LINES, staffFeedOperationalLine } from '../../../shared/staffFeed';

describe('output guard staff notice', () => {
  it('listens for the event the server sends', () => {
    expect(OUTPUT_GUARD_NOTICE_EVENT).toBe('session:crisis-output-guard');
  });

  it("builds a notice from the server's payload", () => {
    expect(
      outputGuardNotice({
        sessionId: 's1',
        outcome: 'withheld',
        channel: 'chat',
        message: 'An assistant reply was NOT shown.',
      }),
    ).toEqual({
      sessionId: 's1',
      outcome: 'withheld',
      channel: 'chat',
      message: 'An assistant reply was NOT shown.',
      repeated: false,
      count: 1,
    });
  });

  it('has words of its own when the payload carries none', () => {
    for (const outcome of ['withheld', 'responded', 'not_stored', 'unscreened']) {
      const notice = outputGuardNotice({ sessionId: 's1', outcome });
      expect(notice?.message).toMatch(/output content guard/);
    }
  });

  it('raises nothing for a shadow event, an unknown outcome or a payload with no session', () => {
    expect(outputGuardNotice({ sessionId: 's1', outcome: 'withheld', shadow: true })).toBeNull();
    expect(outputGuardNotice({ sessionId: 's1', outcome: 'noted' })).toBeNull();
    expect(outputGuardNotice({ outcome: 'withheld' })).toBeNull();
    expect(outputGuardNotice(undefined)).toBeNull();
  });

  it('keeps one notice per session, newest first, and counts', () => {
    const a = outputGuardNotice({ sessionId: 'a', outcome: 'withheld' })!;
    const b = outputGuardNotice({ sessionId: 'b', outcome: 'responded' })!;
    let list = addOutputGuardNotice([], a);
    list = addOutputGuardNotice(list, b);
    expect(list.map((n) => n.sessionId)).toEqual(['b', 'a']);
    list = addOutputGuardNotice(list, outputGuardNotice({ sessionId: 'a', outcome: 'not_stored' })!);
    expect(list.map((n) => [n.sessionId, n.outcome, n.count])).toEqual([
      ['a', 'not_stored', 2],
      ['b', 'responded', 1],
    ]);
  });

  it('stays repeated once the server has said so', () => {
    let list = addOutputGuardNotice([], outputGuardNotice({ sessionId: 'a', outcome: 'withheld', repeated: true })!);
    list = addOutputGuardNotice(list, outputGuardNotice({ sessionId: 'a', outcome: 'unscreened' })!);
    expect(list[0].repeated).toBe(true);
  });

  it('dismisses one session and leaves the others', () => {
    let list = addOutputGuardNotice([], outputGuardNotice({ sessionId: 'a', outcome: 'withheld' })!);
    list = addOutputGuardNotice(list, outputGuardNotice({ sessionId: 'b', outcome: 'withheld' })!);
    expect(dismissOutputGuardNotice(list, 'a').map((n) => n.sessionId)).toEqual(['b']);
  });

  it('is bounded', () => {
    let list = addOutputGuardNotice([], outputGuardNotice({ sessionId: 's0', outcome: 'withheld' })!);
    for (let i = 1; i < OUTPUT_GUARD_NOTICE_MAX + 5; i++) {
      list = addOutputGuardNotice(list, outputGuardNotice({ sessionId: `s${i}`, outcome: 'withheld' })!);
    }
    expect(list).toHaveLength(OUTPUT_GUARD_NOTICE_MAX);
    expect(list[0].sessionId).toBe(`s${OUTPUT_GUARD_NOTICE_MAX + 4}`);
  });

  it('every outcome has a fixed operational line for a staff member who cannot be sent the full event', () => {
    for (const outcome of ['withheld', 'responded', 'not_stored', 'unscreened']) {
      const line = staffFeedOperationalLine(OUTPUT_GUARD_NOTICE_EVENT, { outcome });
      expect(line).toBe(OUTPUT_GUARD_OUTCOME_LINES[outcome]);
      expect(line).toMatch(/Review the session\.$/);
      // The reduced alert builds a notice like the full one does.
      expect(outputGuardNotice({ sessionId: 's1', outcome, message: line })?.message).toBe(line);
    }
    expect(
      staffFeedOperationalLine(OUTPUT_GUARD_NOTICE_EVENT, { outcome: 'withheld', repeated: true, count: 3 }),
    ).toMatch(/^REPEATED \(3 replies withheld in this session\)\. Output content guard:/);
    expect(staffFeedOperationalLine(OUTPUT_GUARD_NOTICE_EVENT, { outcome: 'something new' })).toContain(
      'outcome not stated',
    );
  });
});

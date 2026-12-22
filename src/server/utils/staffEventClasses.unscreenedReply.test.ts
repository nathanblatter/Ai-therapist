// The staff notice of a crisis reply shown without an output screen keeps its
// mark and its fixed words in every form a researcher can receive (harness
// wave 4): the full event, the copy without content, and the minimal form
// sent when the session's organisation is not known.
import { describe, it, expect } from 'vitest';
import { minimalPayload, withheldPayload } from './staffEventClasses.js';
import { OUTPUT_GUARD_UNSCREENED_CRISIS_REPLY_LINE, staffFeedOperationalLine } from '../../shared/staffFeed.js';

const EVENT = 'session:crisis-output-guard';
const LINE =
  'UNSCREENED CRISIS REPLY. Output content guard: an assistant reply on a crisis turn could NOT be screened ' +
  '(the moderation check failed) and WAS shown to the participant. Review the session.';
const payload = {
  sessionId: 's1',
  outcome: 'unscreened',
  surface: 'chat_reply',
  shadow: false,
  reason: 'moderation_failed',
  rule: 'screen_failed_crisis_turn_delivered',
  unscreenedCrisisReply: true,
  patterns: [],
  scores: {},
  message: 'UNSCREENED CRISIS REPLY: The output content guard could NOT screen an assistant reply ...',
  at: '2026-12-22T18:00:00.000Z',
};

describe('the unscreened-crisis-reply staff notice', () => {
  it('has fixed words of its own', () => {
    expect(OUTPUT_GUARD_UNSCREENED_CRISIS_REPLY_LINE).toBe(LINE);
    expect(staffFeedOperationalLine(EVENT, payload)).toBe(LINE);
    // Any other outcome of the guard reads as it did.
    const other = staffFeedOperationalLine(EVENT, { ...payload, unscreenedCrisisReply: undefined });
    expect(other).not.toBe(LINE);
    expect(other).not.toContain('UNSCREENED CRISIS REPLY');
  });

  it('the organisation-unknown form keeps the mark, and its message is the fixed line', () => {
    const minimal = minimalPayload(EVENT, payload, { alertId: 'a1', at: Date.parse(payload.at) });
    expect(minimal.unscreenedCrisisReply).toBe(true);
    expect(minimal.rule).toBe('screen_failed_crisis_turn_delivered');
    expect(String(minimal.message).startsWith(LINE)).toBe(true);
    expect(minimal).not.toHaveProperty('patterns');
    expect(minimal).not.toHaveProperty('scores');
  });

  it('the copy without content keeps the mark', () => {
    const withheld = withheldPayload(EVENT, payload);
    expect(withheld.unscreenedCrisisReply).toBe(true);
    expect(withheld).not.toHaveProperty('patterns');
  });
});

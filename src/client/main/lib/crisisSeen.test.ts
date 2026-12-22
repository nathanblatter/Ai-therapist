// The browser's knowledge of a crisis is about one session, never the page
// (harness wave 4, review finding F1 on PR #198).
import { describe, it, expect } from 'vitest';
import { createCrisisSeenTracker } from './crisisSeen';
import { endRequestBody, placeholderEnding, resolveEnding } from './sessionEnding';
import { crisisEmergencyMarksCrisis } from './crisisRecovery';

describe('the crisis-seen tracker', () => {
  it('a session is marked only by its own signal', () => {
    const t = createCrisisSeenTracker();
    expect(t.seenIn('voice_1')).toBe(false);
    t.mark('voice_1');
    expect(t.seenIn('voice_1')).toBe(true);
    expect(t.seenIn('chat_2')).toBe(false);
  });

  it('THE DEFECT: a fresh typed chat after a flagged voice call does not inherit the flag', () => {
    const t = createCrisisSeenTracker();
    t.mark('voice_1');
    // The call ended; the participant started a new chat in the same tab.
    const chat = 'chat_2';
    expect(t.seenIn(chat)).toBe(false);
    // What that chat's end request and its page-close beacon then carry: no claim.
    expect(endRequestBody('participant_ended', { sessionId: chat }, t.seenIn(chat))).toBe(
      JSON.stringify({ sessionId: chat, cause: 'participant_ended' }),
    );
    expect(endRequestBody('page_closed', { sessionId: chat }, t.seenIn(chat))).not.toContain('crisisActive');
    // And its end screen is not the safety one.
    expect(placeholderEnding(t.seenIn(chat)).category).toBe('unknown');
    // The flagged call's own ending still says so.
    expect(JSON.parse(endRequestBody('connection_lost', {}, t.seenIn('voice_1')))).toMatchObject({
      crisisActive: true,
    });
  });

  it('a continuation of the flagged call keeps it: the hand-off chat, the recovery call, the return to voice', () => {
    const t = createCrisisSeenTracker();
    t.mark('voice_1');
    t.carry('voice_1', 'handoff_chat_2');
    expect(t.seenIn('handoff_chat_2')).toBe(true);
    t.carry('handoff_chat_2', 'voice_3');
    expect(t.seenIn('voice_3')).toBe(true);
    // The original is not forgotten by being continued.
    expect(t.seenIn('voice_1')).toBe(true);
  });

  it('a continuation of a session that was NOT flagged carries nothing', () => {
    const t = createCrisisSeenTracker();
    t.carry('voice_1', 'chat_2');
    expect(t.seenIn('chat_2')).toBe(false);
    // Marked later in the first: the second is not marked after the fact.
    t.mark('voice_1');
    expect(t.seenIn('chat_2')).toBe(false);
  });

  it('typed chat is covered: the chat\u2019s own HIGH card marks it, a medium card or a vendor stop does not', () => {
    const t = createCrisisSeenTracker();
    const onCard = (sessionId: string, data: { severity?: unknown } | undefined) => {
      if (crisisEmergencyMarksCrisis(data)) t.mark(sessionId);
    };
    onCard('chat_medium', { severity: 'medium' });
    onCard('chat_vendor', { severity: null });
    expect(t.seenIn('chat_medium')).toBe(false);
    expect(t.seenIn('chat_vendor')).toBe(false);
    onCard('chat_high', { severity: 'high' });
    expect(t.seenIn('chat_high')).toBe(true);
    // The end screen of that chat when the server could not read its risk.
    expect(
      resolveEnding(
        {
          sessionId: 'chat_high',
          category: 'finished',
          reason: 'participant_ended',
          source: 'client',
          safetyPath: null,
          facts: { teamAlerted: 'unknown', saved: 'unknown' },
          continuedIn: null,
        },
        'participant_ended',
        t.seenIn('chat_high'),
      ).category,
    ).toBe('handed_to_person');
  });

  it('no id is never "seen", and marking or carrying one does nothing', () => {
    const t = createCrisisSeenTracker();
    t.mark(null);
    t.mark('');
    t.mark(undefined);
    t.carry(null, 'x');
    t.mark('a');
    t.carry('a', null);
    expect(t.seenIn(null)).toBe(false);
    expect(t.seenIn(undefined)).toBe(false);
    expect(t.seenIn('')).toBe(false);
    expect(t.seenIn('x')).toBe(false);
  });

  it('bounded: the oldest sessions are forgotten, the newest and the recently used kept', () => {
    const t = createCrisisSeenTracker();
    t.mark('first');
    for (let i = 0; i < 49; i++) t.mark(`s${i}`);
    t.mark('first'); // used again: now the newest
    t.mark('one_more');
    expect(t.seenIn('first')).toBe(true);
    expect(t.seenIn('s0')).toBe(false);
    expect(t.seenIn('s48')).toBe(true);
  });
});

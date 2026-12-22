// The three end screens (harness PRD P3) as rendered, and the post-session
// screen with and without them: with the `honest_endings` switch off no
// header is passed and the screen is what it always was.
import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import SessionEndingHeader, { StartFailedNotice, endingCrisisLines } from './SessionEndingScreen';
import PostSessionScreen, { type PostSessionData } from './PostSessionScreen';
import { resolveEnding, type ResolvedEnding } from '../lib/sessionEnding';
import {
  ENDING_PAUSED,
  ENDING_SAFETY,
  ENDING_SAVED_LINES,
  START_FAILED_NOTICE,
} from '../../../shared/participantWording';
import type { CrisisContact } from '../../../shared/systemConfig';

const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();

const header = (ending: ResolvedEnding, crisisContact: CrisisContact | null = null) =>
  renderToStaticMarkup(createElement(SessionEndingHeader, { ending, crisisContact }));

const ending = (over: Partial<ResolvedEnding>): ResolvedEnding => ({
  category: 'finished',
  reason: 'participant_ended',
  facts: { teamAlerted: 'unknown', saved: 'unknown' },
  decidedBy: 'server',
  ...over,
});

const DATA: PostSessionData = {
  sessionId: 's1',
  endedAt: new Date('2026-12-22T10:00:00.000Z'),
  recap: null,
  safetyPlan: null,
  writeups: [],
};

describe('finished', () => {
  it('says who or what ended it, and nothing about alerts, problems or crisis lines', () => {
    const html = header(ending({ reason: 'duration_limit' }));
    expect(html).toContain('data-ending="finished"');
    expect(html).toContain('data-reason="duration_limit"');
    expect(text(html)).toBe(
      'Session finished This session reached its time limit, so it ended as planned. Thank you for taking this time for yourself.',
    );
    expect(html).not.toContain('data-testid="ending-crisis-lines"');
  });
});

describe('handed to a person', () => {
  it('server confirmed a delivered alert: says the team was alerted, promises no reply, shows the crisis lines', () => {
    const html = header(ending({ category: 'handed_to_person', facts: { teamAlerted: 'yes', saved: 'yes' } }));
    const visible = text(html);
    expect(html).toContain('data-ending="safety"');
    expect(visible).toContain(ENDING_SAFETY.titleAlerted);
    expect(visible).toContain('A person from the team may contact you. We cannot promise that they will, or how soon.');
    expect(html).toContain('data-testid="ending-crisis-lines"');
    expect(html).toContain('href="tel:988"');
    expect(html).toContain('href="sms:741741"');
    expect(html).toContain('href="tel:911"');
  });

  it.each(['no', 'unknown'] as const)('alert %s: does NOT say anyone was alerted', (teamAlerted) => {
    const html = header(ending({ category: 'handed_to_person', facts: { teamAlerted, saved: 'yes' } }));
    const visible = text(html);
    expect(visible).toContain(ENDING_SAFETY.titleNotConfirmed);
    expect(visible).toContain(ENDING_SAFETY.notConfirmed);
    expect(visible).not.toMatch(/has been alerted|sent an alert/);
    expect(html).toContain('data-testid="ending-crisis-lines"');
  });

  it('a session the browser saw flagged high, with the server unreachable, lands here with no claim', () => {
    const html = header(resolveEnding(null, 'connection_lost', true));
    expect(html).toContain('data-ending="safety"');
    expect(text(html)).toContain(ENDING_SAFETY.notConfirmed);
  });
});

describe('paused because something failed', () => {
  it('says it was technical, not the participant, what was saved and how to continue', () => {
    const html = header(
      ending({ category: 'paused_our_side', reason: 'vendor_closed', facts: { teamAlerted: 'no', saved: 'yes' } }),
    );
    const visible = text(html);
    expect(html).toContain('data-ending="paused"');
    expect(visible).toContain(ENDING_PAUSED.title);
    expect(visible).toContain('The voice service we use ended the call.');
    expect(visible).toContain(ENDING_PAUSED.notYou);
    expect(visible).toContain(ENDING_SAVED_LINES.yes);
    expect(visible).toContain(ENDING_PAUSED.howToContinue);
    expect(html).toContain('data-testid="ending-crisis-lines"');
  });

  it('does not claim anything was saved when the server could not be asked', () => {
    const visible = text(header(resolveEnding(null, 'connection_lost', false)));
    expect(visible).toContain(ENDING_SAVED_LINES.unknown);
    expect(visible).not.toContain(ENDING_SAVED_LINES.yes);
  });

  it('never the old generic lines', () => {
    for (const reason of [
      'connection_lost',
      'vendor_closed',
      'monitoring_lost',
      'server_error',
      'voice_service_failed',
    ] as const) {
      const visible = text(header(ending({ category: 'paused_our_side', reason })));
      expect(visible).not.toMatch(/unexpectedly|Session complete|remotely ended/);
    }
  });
});

describe('an ending nobody could classify', () => {
  it('says the session ended and nothing it cannot back', () => {
    expect(text(header(resolveEnding(null, null, false)))).toBe('Session finished This session has ended.');
  });
});

describe('the crisis lines', () => {
  it('use the study\u2019s configured line when it is enabled', () => {
    const contact = {
      enabled: true,
      hotline: 'Campus Crisis Line',
      phone: '801-555-0100',
      text: 'HELLO to 741741',
    } as CrisisContact;
    expect(endingCrisisLines(contact)).toMatchObject({ hotline: 'Campus Crisis Line', phone: '801-555-0100' });
    const html = header(ending({ category: 'paused_our_side', reason: 'connection_lost' }), contact);
    expect(html).toContain('href="tel:8015550100"');
    expect(html.replace(/<[^>]+>/g, '')).toContain('Call or text 801-555-0100 (Campus Crisis Line)');
    expect(html).toContain('href="tel:911"');
  });

  it.each([
    ['none configured', null],
    ['disabled', { enabled: false, hotline: 'X', phone: '1', text: 'Y' } as CrisisContact],
    ['empty fields', { enabled: true, hotline: '', phone: '', text: '' } as CrisisContact],
  ])('fall back to 988, the text line and 911 with %s (never empty)', (_label, contact) => {
    expect(endingCrisisLines(contact)).toEqual({
      hotline: '988 Suicide & Crisis Lifeline',
      phone: '988',
      textLine: 'HOME to 741741',
    });
  });
});

describe('the start-failed notice', () => {
  it('says it was not the participant and can be dismissed', () => {
    const html = renderToStaticMarkup(createElement(StartFailedNotice, { onDismiss: () => {} }));
    expect(html).toContain('role="alert"');
    expect(text(html)).toContain(START_FAILED_NOTICE.title);
    expect(text(html)).toContain('It was not caused by anything you did.');
    expect(html).toContain(`>${START_FAILED_NOTICE.dismiss}<`);
  });
});

describe('PostSessionScreen', () => {
  const plain = renderToStaticMarkup(createElement(PostSessionScreen, { data: DATA, onDismiss: () => {} }));

  it('switch off (no header): the heading it always had', () => {
    expect(plain).toContain(
      '<div class="text-center"><h2 class="text-2xl font-semibold text-gray-800">Session complete</h2>' +
        '<p class="text-gray-500 mt-1">Thank you for taking this time for yourself.</p></div>',
    );
    expect(plain).not.toContain('data-testid="session-ending"');
  });

  it('switch off: an ending carried in the data changes nothing on screen', () => {
    const withEnding = renderToStaticMarkup(
      createElement(PostSessionScreen, {
        data: { ...DATA, ending: resolveEnding(null, 'connection_lost', true) },
        onDismiss: () => {},
        header: undefined,
      }),
    );
    expect(withEnding).toBe(plain);
  });

  it('switch on: the header replaces the old heading and the rest of the screen is untouched', () => {
    const head = createElement(SessionEndingHeader, {
      ending: resolveEnding(null, 'connection_lost', false),
      crisisContact: null,
    });
    const html = renderToStaticMarkup(
      createElement(PostSessionScreen, { data: DATA, onDismiss: () => {}, header: head }),
    );
    expect(html).toContain('data-testid="session-ending"');
    expect(html).not.toContain('Session complete');
    // Everything after the header is byte-for-byte what the plain screen has.
    const after = (s: string, marker: string) => s.slice(s.indexOf(marker) + marker.length);
    const headHtml = renderToStaticMarkup(head);
    const oldHead =
      '<div class="text-center"><h2 class="text-2xl font-semibold text-gray-800">Session complete</h2>' +
      '<p class="text-gray-500 mt-1">Thank you for taking this time for yourself.</p></div>';
    expect(after(html, headHtml)).toBe(after(plain, oldHead));
  });
});

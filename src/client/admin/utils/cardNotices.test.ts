import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { addCardNotice, dismissCardNotice, readCardNotice, MAX_CARD_NOTICES, type CardNotice } from './cardNotices';
import { CARD_STAFF_EVENT } from '../../../shared/crisisCardDelivery';

const notice = (sessionId: string, status: CardNotice['status'] = 'not_shown', message = 'm'): CardNotice => ({
  sessionId,
  status,
  message,
  at: '2026-12-22T10:00:00.000Z',
});

describe('crisis card notices on the live dashboard', () => {
  it('one session never replaces another: both stay, newest first', () => {
    let list = addCardNotice([], notice('a'));
    list = addCardNotice(list, notice('b'));
    expect(list.map((n) => n.sessionId)).toEqual(['b', 'a']);
  });

  it('"confirmed after all" replaces that session\'s own alert and nobody else\'s', () => {
    let list = addCardNotice([], notice('a'));
    list = addCardNotice(list, notice('b'));
    list = addCardNotice(list, notice('a', 'shown_after_alert', 'on screen now'));
    expect(list).toEqual([notice('a', 'shown_after_alert', 'on screen now'), notice('b')]);
  });

  it('dismissing one leaves the others', () => {
    const list = [notice('a'), notice('b'), notice('c')];
    expect(dismissCardNotice(list, 'b').map((n) => n.sessionId)).toEqual(['a', 'c']);
    expect(dismissCardNotice(list, 'nope')).toEqual(list);
  });

  it('the list is bounded: the oldest go', () => {
    let list: CardNotice[] = [];
    for (let n = 0; n < MAX_CARD_NOTICES + 4; n++) list = addCardNotice(list, notice(`s${n}`));
    expect(list).toHaveLength(MAX_CARD_NOTICES);
    expect(list[0].sessionId).toBe(`s${MAX_CARD_NOTICES + 3}`);
    expect(list.some((n) => n.sessionId === 's0')).toBe(false);
  });

  it('a malformed payload is not a notice', () => {
    expect(readCardNotice(null)).toBeNull();
    expect(readCardNotice({ sessionId: 'a', status: 'not_shown' })).toBeNull();
    expect(readCardNotice({ sessionId: '', status: 'not_shown', message: 'm' })).toBeNull();
    expect(readCardNotice({ sessionId: 'a', status: 'card_not_shown', message: 'm' })).toBeNull();
    // A paging payload that somehow arrives here is not one either.
    expect(readCardNotice({ sessionId: 'a', outcome: 'failed', message: 'page NOT sent' })).toBeNull();
    expect(readCardNotice({ sessionId: 'a', status: 'not_shown', reason: 'x', message: 'm', at: 't' })).toEqual({
      sessionId: 'a',
      status: 'not_shown',
      message: 'm',
      at: 't',
    });
  });
});

describe('LiveMonitoring keeps the card notices apart from the paging notice', () => {
  const source = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '..', 'components', 'LiveMonitoring.tsx'),
    'utf8',
  );
  const handler = source.slice(
    source.indexOf('const handleCardNotice = '),
    source.indexOf('const handleCrisisDetected = '),
  );
  const pageHandler = source.slice(source.indexOf('const handlePageDecision = '));

  it('listens on the card event, and on that event only', () => {
    expect(CARD_STAFF_EVENT).not.toBe('session:page-decision');
    expect(source).toContain('socket.on(CARD_STAFF_EVENT, handleCardNotice);');
    expect(source).toContain('socket.off(CARD_STAFF_EVENT, handleCardNotice);');
    expect(source.match(/socket\.on\('session:page-decision'/g)).toHaveLength(1);
    expect(source).toContain("socket.on('session:page-decision', handlePageDecision);");
  });

  it('a card notice never writes the paging notice, and a page decision never writes the card list', () => {
    expect(handler).toContain('setCardNotices(');
    expect(handler).not.toContain('setPageNotice');
    expect(pageHandler.slice(0, pageHandler.indexOf('\n  };'))).not.toContain('setCardNotices');
    // The only other writers of the card list are the per-item dismiss button
    // and the withdrawal of an unconfirmed alert that was a card notice
    // (staff:alert-retracted: the session was a sandbox account's).
    expect(source.match(/setCardNotices\(/g)).toHaveLength(3);
    expect(source).toContain('setCardNotices((list) => dismissCardNotice(list, notice.sessionId))');
    expect(source).toContain('if (data.event === CARD_STAFF_EVENT && data.sessionId) {');
  });
});

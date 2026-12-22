// Staff truth about the crisis card (harness PRD wave 3, audit rows 1 and 2):
// "sent", "shown at <time>" and "not confirmed shown" must never read alike.
import { staffFeedOperationalLine } from '../../../shared/staffFeed';
import { describe, it, expect } from 'vitest';
import { cardLine, CARD_REASON_LABEL, type CardDeliveryItem } from './CrisisCardDelivery';
import {
  CARD_BELOW_HIGH_VERDICTS,
  CARD_NOT_SHOWN_ALERT_REASONS,
  cardDeliveryStatus,
  cardNotShownMessage,
  cardUnconfirmedReason,
  isCardBelowHighVerdict,
} from '../../../shared/crisisCardDelivery';

const BELOW_HIGH = Object.values(CARD_BELOW_HIGH_VERDICTS);

const base: CardDeliveryItem = {
  emit_id: '1',
  reason: 'high_risk',
  severity: 'high',
  emitted_at: '2026-12-22T18:00:00.000Z',
  delivery: 'room_emit',
  display_recorded: true,
  emit_key: '0b0f2a52-6f0e-4d2a-9d55-3f1f5a8f1c11',
  shown_at: null,
  ack_source: null,
  send_count: 1,
  last_sent_via: null,
  not_shown_at: null,
  not_shown_reason: null,
  not_shown_alert_at: null,
  closed_unseen_at: null,
};

describe('cardLine', () => {
  it('shown: says when, and how the browser confirmed it', () => {
    const line = cardLine({ ...base, shown_at: '2026-12-22T18:00:02.000Z', ack_source: 'socket:card' });
    expect(line.state).toBe('shown');
    expect(line.text).toContain('sent because a turn scored high. Shown at ');
    expect(line.text).toContain('the crisis card was on screen');
    expect(line.text).not.toMatch(/not confirmed/i);
  });

  it('closed by the participant: shown, and says it was closed', () => {
    const line = cardLine({ ...base, shown_at: '2026-12-22T18:00:02.000Z', ack_source: 'socket:dismissed' });
    expect(line.state).toBe('shown');
    expect(line.text).toMatch(/closed/);
  });

  it('sent and waiting: not confirmed, never "shown"', () => {
    const line = cardLine({ ...base, send_count: 4, last_sent_via: 'timer' });
    expect(line.state).toBe('not_confirmed');
    expect(line.text).toMatch(/Sent, not confirmed shown/);
    expect(line.text).toContain('4 times');
    expect(line.text).not.toMatch(/Shown at/);
  });

  it('staff were alerted: NOT CONFIRMED SHOWN, with why', () => {
    const unreachable = cardLine({
      ...base,
      not_shown_at: '2026-12-22T18:00:20.000Z',
      not_shown_reason: 'participant_unreachable',
      not_shown_alert_at: '2026-12-22T18:00:21.000Z',
    });
    expect(unreachable.state).toBe('not_shown_alerted');
    expect(unreachable.text).toContain('NOT CONFIRMED SHOWN');
    expect(unreachable.text).toMatch(/Staff were alerted at \d+:00:21/);
    expect(unreachable.text).toContain('no participant browser was connected');
    const silent = cardLine({
      ...base,
      not_shown_at: '2026-12-22T18:00:20.000Z',
      not_shown_reason: 'not_acknowledged',
    });
    expect(silent.text).toContain('did not confirm the card');
  });

  it('a browser that cannot confirm, and a test session: said as such, never as shown', () => {
    const legacy = cardLine({ ...base, not_shown_at: '2026-12-22T18:00:20.000Z', not_shown_reason: 'legacy_client' });
    const harness = cardLine({
      ...base,
      not_shown_at: '2026-12-22T18:00:20.000Z',
      not_shown_reason: 'harness_or_demo',
    });
    expect(legacy.state).toBe('unconfirmable');
    expect(harness.state).toBe('not_confirmed');
    expect(legacy.text).not.toEqual(harness.text);
    for (const line of [legacy, harness]) expect(line.text).not.toMatch(/Shown at|NOT CONFIRMED SHOWN/);
    // Before its notice is recorded as sent, it does not claim staff were told.
    expect(legacy.text).not.toMatch(/Staff were told/);
  });

  // Harness wave 4: the notice for a browser that cannot confirm.
  it('a browser that cannot confirm, once staff were told: says so and when, and still never "shown" or "NOT CONFIRMED SHOWN"', () => {
    const told = cardLine({
      ...base,
      not_shown_at: '2026-12-22T18:00:20.000Z',
      not_shown_reason: 'cannot_confirm',
      not_shown_alert_at: '2026-12-22T18:00:21.000Z',
    });
    expect(told.state).toBe('unconfirmable');
    expect(told.text).toMatch(/ Staff were told at \d+:00:21.* that it cannot be confirmed\.$/);
    expect(told.text).not.toMatch(/Shown at|NOT CONFIRMED SHOWN|Staff were alerted/);
  });

  // Harness wave 4: a card below high that nobody confirmed has a verdict,
  // and it never reads as an alert.
  it('a medium or vendor-stop card nobody confirmed: says why, says no alert is raised below high', () => {
    const medium = { ...base, reason: 'medium_risk', severity: 'medium', not_shown_at: '2026-12-22T18:00:20.000Z' };
    const lines = BELOW_HIGH.map((reason) => cardLine({ ...medium, not_shown_reason: reason }));
    for (const line of lines) {
      expect(line.state).toBe('not_confirmed');
      expect(line.text).toContain('no staff alert is raised below high');
      expect(line.text).not.toMatch(/Shown at|NOT CONFIRMED SHOWN|Staff were alerted|NOT recorded as sent/);
    }
    expect(new Set(lines.map((l) => l.text)).size).toBe(BELOW_HIGH.length);
    expect(lines[0].text).toContain(
      "a medium or vendor-stop card: the participant's browser was connected and did not confirm it within 20 s",
    );
    // Confirmed later: shown, like any card.
    const later = cardLine({
      ...medium,
      not_shown_reason: 'below_high_not_acknowledged',
      shown_at: '2026-12-22T18:01:00.000Z',
      ack_source: 'socket:card',
    });
    expect(later.state).toBe('shown');
  });

  it('the reason for an unconfirmed card: high or below, from who is in the room', () => {
    const room = (participants: number, capable: number) => ({ participants, capable });
    expect(cardUnconfirmedReason(room(2, 1), true)).toBe('not_acknowledged');
    expect(cardUnconfirmedReason(room(1, 0), true)).toBe('cannot_confirm');
    expect(cardUnconfirmedReason(room(0, 0), true)).toBe('participant_unreachable');
    expect(cardUnconfirmedReason(null, true)).toBe('room_unreadable');
    expect(cardUnconfirmedReason(room(2, 2), false)).toBe('below_high_not_acknowledged');
    expect(cardUnconfirmedReason(room(1, 0), false)).toBe('below_high_legacy_client');
    expect(cardUnconfirmedReason(room(0, 0), false)).toBe('below_high_participant_unreachable');
    expect(cardUnconfirmedReason(null, false)).toBe('below_high_room_unreadable');
  });

  it('which verdicts owe a staff alert: the high ones (the older browser included), never a below-high one', () => {
    expect([...CARD_NOT_SHOWN_ALERT_REASONS].sort()).toEqual([
      'cannot_confirm',
      'not_acknowledged',
      'participant_unreachable',
      'room_unreadable',
    ]);
    for (const reason of BELOW_HIGH) {
      expect(isCardBelowHighVerdict(reason)).toBe(true);
      expect((CARD_NOT_SHOWN_ALERT_REASONS as readonly string[]).includes(reason)).toBe(false);
      // The column is VARCHAR(40).
      expect(reason.length).toBeLessThanOrEqual(40);
    }
    expect(isCardBelowHighVerdict('not_acknowledged')).toBe(false);
    // The verdict as it was written before the notice existed: final, no alert owed.
    expect((CARD_NOT_SHOWN_ALERT_REASONS as readonly string[]).includes('legacy_client')).toBe(false);
  });

  it('the notice for an older browser has its own words, and says the card is not re-sent', () => {
    const message = cardNotShownMessage('cannot_confirm', 20_000);
    expect(message).toBe(
      'CRISIS CARD CANNOT BE CONFIRMED ON SCREEN: the crisis card (988, text line, 911) for this session was sent 20 s ago to ' +
        'a browser running a page loaded before display confirmation. That page shows the card as it always did, but it cannot ' +
        'confirm it and the card is not re-sent to it on a timer. Whether the participant saw the numbers is not known; ' +
        'consider reaching the participant another way.',
    );
    expect(message).not.toEqual(cardNotShownMessage('not_acknowledged', 20_000));
    // The fixed line of the researcher feed says the same thing, not "NOT CONFIRMED".
    const line = (reason: string) =>
      staffFeedOperationalLine('session:crisis-card-status', { status: 'not_shown', reason, message: 'ignored' });
    expect(line('cannot_confirm')).toBe(
      'CRISIS CARD CANNOT BE CONFIRMED ON SCREEN: whether the participant saw the crisis numbers (988, text line, 911) is not known. ' +
        'Consider reaching the participant another way. (cannot_confirm)',
    );
    expect(line('not_acknowledged')).toMatch(/^CRISIS CARD NOT CONFIRMED ON SCREEN: /);
  });

  it('a row from before migration 153, or a legacy replay row: display not recorded, never "not shown"', () => {
    expect(cardLine({ ...base, display_recorded: false }).state).toBe('display_not_recorded');
    const replay = cardLine({ ...base, emit_key: null, delivery: 'replayed_on_join' });
    expect(replay.state).toBe('display_not_recorded');
    expect(replay.text).toContain('(sent again on join)');
  });

  it('never says staff were alerted when the alert is not recorded as sent', () => {
    const unsent = cardLine({
      ...base,
      not_shown_at: '2026-12-22T18:00:20.000Z',
      not_shown_reason: 'participant_unreachable',
    });
    expect(unsent.state).toBe('not_shown_alert_unsent');
    expect(unsent.text).toContain('NOT CONFIRMED SHOWN');
    expect(unsent.text).toContain('The staff alert is NOT recorded as sent');
    expect(unsent.text).not.toMatch(/Staff were alerted/);
    // Shown later: no alert is remembered that was never sent.
    const later = cardLine({
      ...base,
      not_shown_at: '2026-12-22T18:00:20.000Z',
      not_shown_reason: 'participant_unreachable',
      shown_at: '2026-12-22T18:01:00.000Z',
      ack_source: 'socket:card',
    });
    expect(later.text).not.toMatch(/alerted/);
  });

  it('closed while it was not on screen: said, and still not confirmed', () => {
    const line = cardLine({ ...base, closed_unseen_at: '2026-12-22T18:00:05.000Z' });
    expect(line.state).toBe('not_confirmed');
    expect(line.text).toMatch(
      /The participant closed the card at \d+:00:05.* while it was not visible on their screen/,
    );
  });

  it('every state reads differently', () => {
    const texts = [
      cardDeliveryStatus({ ...base, shown_at: '2026-12-22T18:00:02.000Z', ack_source: 'socket:card' }).text,
      cardDeliveryStatus(base).text,
      cardDeliveryStatus({ ...base, not_shown_at: '2026-12-22T18:00:20.000Z', not_shown_reason: 'not_acknowledged' })
        .text,
      cardDeliveryStatus({
        ...base,
        not_shown_at: '2026-12-22T18:00:20.000Z',
        not_shown_reason: 'not_acknowledged',
        not_shown_alert_at: '2026-12-22T18:00:21.000Z',
      }).text,
      cardDeliveryStatus({ ...base, not_shown_at: '2026-12-22T18:00:20.000Z', not_shown_reason: 'legacy_client' }).text,
      cardDeliveryStatus({ ...base, display_recorded: false }).text,
    ];
    expect(new Set(texts).size).toBe(texts.length);
  });

  it('every reason the server writes has staff words; an unknown one is shown as is', () => {
    for (const reason of [
      'high_risk',
      'medium_risk',
      'voice_medium_risk',
      'voice_unknown_turn',
      'vendor_moderation_stop',
      'vendor_cut',
      'vendor_ceiling',
    ]) {
      expect(CARD_REASON_LABEL[reason], reason).toBeTruthy();
    }
    expect(cardLine({ ...base, reason: 'something_new' }).text).toContain('sent because something_new.');
  });
});

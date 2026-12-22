// Staff truth about the crisis card (harness PRD wave 3, audit rows 1 and 2):
// "sent", "shown at <time>" and "not confirmed shown" must never read alike.
import { describe, it, expect } from 'vitest';
import { cardLine, CARD_REASON_LABEL, type CardDeliveryItem } from './CrisisCardDelivery';
import { cardDeliveryStatus } from '../../../shared/crisisCardDelivery';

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

  it('a browser that cannot confirm, and a test session (no alert was raised): said as such, never as shown or as an alert', () => {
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

import { describe, expect, it } from 'vitest';
import { mergeTranscriptEvent, type TranscriptEvent, type TranscriptTurn } from './liveTranscriptTurns';

const base = { sessionId: 's1', role: 'user' as const, itemId: 'live-user-0-0', timestamp: '2026-12-22T00:00:00Z' };
const withheld = { fields: ['delta'], reason: 'monitoring_duty_required' };

function fold(events: TranscriptEvent[]): TranscriptTurn[] {
  return events.reduce<TranscriptTurn[]>((turns, e) => mergeTranscriptEvent(turns, e), []);
}

describe('live transcript turns', () => {
  it('full events: deltas append and the final text replaces them (as before)', () => {
    const turns = fold([
      { ...base, delta: 'I am ', final: false },
      { ...base, delta: 'here', final: false },
      { ...base, text: 'I am here.', final: true },
    ]);
    expect(turns).toEqual([
      { itemId: base.itemId, role: 'user', text: 'I am here.', final: true, timestamp: base.timestamp },
    ]);
  });

  it('withheld events: one turn with no words, marked with the reason, that still ends', () => {
    const turns = fold([
      { ...base, final: false, redaction_withheld: withheld },
      { ...base, final: false, redaction_withheld: withheld },
      { ...base, final: true, redaction_withheld: { fields: ['text'], reason: 'monitoring_duty_required' } },
    ]);
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ text: '', final: true, withheld: 'monitoring_duty_required' });
  });

  it('both copies of one event (the moment duty starts or ends): the words are shown once', () => {
    const turns = fold([
      { ...base, final: false, redaction_withheld: withheld },
      { ...base, delta: 'I am ', final: false },
      { ...base, final: false, redaction_withheld: withheld },
      { ...base, delta: 'here', final: false },
    ]);
    expect(turns).toHaveLength(1);
    expect(turns[0].text).toBe('I am here');
    expect(turns[0].withheld).toBeUndefined();
  });

  it('a withheld copy never removes words already shown', () => {
    const turns = fold([
      { ...base, text: 'I am here.', final: true },
      { ...base, final: true, redaction_withheld: withheld },
    ]);
    expect(turns[0].text).toBe('I am here.');
  });
});

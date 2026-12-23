import { describe, it, expect } from 'vitest';
import { LADDER_CHECK_REASON, ladderCheckLine } from './ladderCheck';

describe('ladderCheckLine', () => {
  const LEAD = "Checked against the participant's answers: ";
  it('only a confirmed ladder reads as confirmed', () => {
    expect(ladderCheckLine('confirmed')).toBe(`${LEAD}confirmed`);
    expect(ladderCheckLine('pending')).toBe(
      `${LEAD}not yet known (the question, the answer or its score may still be on its way)`,
    );
    expect(ladderCheckLine('unknown')).toBe(`${LEAD}not known (the record could not be read)`);
    for (const check of [
      'disclosed',
      'no_answer',
      'question_unclear',
      'unscored',
      'unclear',
      'logged_together',
    ] as const) {
      expect(ladderCheckLine(check)).toBe(`${LEAD}NOT confirmed (${LADDER_CHECK_REASON[check]})`);
    }
  });
});

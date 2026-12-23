import { describe, it, expect } from 'vitest';
import { isUnconfirmedLadder, LADDER_CHECK_REASON, ladderCheckLine, type UnconfirmedLadder } from './ladderCheck';

describe('ladderCheckLine', () => {
  const LEAD = "Checked against the participant's answers: ";
  it('a confirmation says what was confirmed, and that the rest was not checked', () => {
    expect(ladderCheckLine('no_confirmed')).toBe(
      `${LEAD}confirmed that the participant's answer to a question about suicide, self-harm or safety was a clear no. No other logged step was checked.`,
    );
    expect(ladderCheckLine('rungs_answered')).toMatch(/What was logged for each step was not checked\.$/);
  });
  it('not known is neither confirmed nor flagged', () => {
    for (const check of ['pending', 'unknown'] as const) {
      expect(ladderCheckLine(check)).toMatch(/: not (yet )?known \(/);
      expect(isUnconfirmedLadder(check)).toBe(false);
    }
  });
  it.each(Object.keys(LADDER_CHECK_REASON) as UnconfirmedLadder[])('%s: NOT confirmed, with the reason', (check) => {
    expect(isUnconfirmedLadder(check)).toBe(true);
    expect(ladderCheckLine(check)).toBe(`${LEAD}NOT confirmed (${LADDER_CHECK_REASON[check]})`);
  });
});

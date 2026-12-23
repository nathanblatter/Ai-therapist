import { describe, it, expect } from 'vitest';
import { ladderDepth, ladderReadings } from './RiskCheckLadder';

// Harness PRD row 19: the panel shows two readings beside each other. The
// first is the measure it has always recorded and keeps its meaning; the
// second is what code judges completion by. Each says what it means.
describe('ladderReadings', () => {
  it('the recorded measure is labelled as what it is: an intent step is logged', () => {
    expect(ladderReadings({ completed: true }).recorded).toBe('Recorded measure (an intent step is logged): completed');
    expect(ladderReadings({ completed: false }).recorded).toBe(
      'Recorded measure (an intent step is logged): not completed',
    );
  });

  it('the reading by code is a separate line, with the questions still owed', () => {
    expect(
      ladderReadings({ completed: true, ladder_complete_by_code: false, ladder_owed_rungs: ['ideation', 'plan'] }),
    ).toEqual({
      recorded: 'Recorded measure (an intent step is logged): completed',
      byCode: 'Judged by code (every question owed is logged): not complete; still owed: Ideation, Plan',
    });
    expect(ladderReadings({ completed: false, ladder_complete_by_code: true, ladder_owed_rungs: [] })).toEqual({
      recorded: 'Recorded measure (an intent step is logged): not completed',
      byCode: 'Judged by code (every question owed is logged): complete',
    });
  });

  it('a server that does not send the new fields: only the recorded measure is shown, nothing is guessed', () => {
    expect(ladderReadings({ completed: true }).byCode).toBeNull();
  });
});

describe("while completion is enforced: the server's verdict, never the logged steps alone", () => {
  const ladder = (server_check: {
    status: 'complete' | 'incomplete' | 'unknown';
    owed: string[];
    reason: string | null;
  }) => ({
    completed: true,
    furthest_step: 'intent',
    ladder_complete_by_code: true,
    ladder_owed_rungs: [],
    server_check,
  });
  const text = (l: ReturnType<typeof ladder>) => [ladderDepth(l), ...Object.values(ladderReadings(l))].join(' | ');

  it.each([
    ['pending', "the participant's answer has not been scored yet"],
    ['elevated', 'the last entry is a no, but something the participant said was scored medium or higher'],
    ['contradicted', 'thoughts of suicide were first logged as present and later as a no'],
    ['unscored', "the participant's answer could not be scored"],
    ['unanswered', 'no answer from the participant is on record after a question'],
    ['question_unclear', 'the server could not tell whether the suicide question was asked'],
  ])('not complete, %s', (reason, words) => {
    expect(text(ladder({ status: 'incomplete', owed: ['ideation'], reason }))).toBe(
      'reached Intent | Recorded measure: an intent step is logged | ' +
        `Server check: not complete; still owed: Ideation. Reason: ${words}`,
    );
  });

  it('not known: the word complete appears nowhere', () => {
    const shown = text(ladder({ status: 'unknown', owed: [], reason: null }));
    expect(shown).toContain('Server check: not known, the record could not be read');
    expect(shown).not.toMatch(/complete/);
  });

  it('complete', () => {
    expect(text(ladder({ status: 'complete', owed: [], reason: null }))).toBe(
      'ladder completed through intent | Recorded measure: an intent step is logged | Server check: complete',
    );
  });
});

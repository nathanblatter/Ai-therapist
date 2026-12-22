import { describe, it, expect } from 'vitest';
import { ladderReadings } from './RiskCheckLadder';

// Harness PRD row 19: the panel shows two readings beside each other. The
// first is the measure it has always recorded and keeps its meaning; the
// second is what code judges completion by. Each says what it means.
describe('ladderReadings', () => {
  it('the recorded measure is labelled as what it is: an intent step is logged', () => {
    expect(ladderReadings({ completed: true }).recorded).toBe(
      'Recorded measure (an intent step is logged): completed',
    );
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

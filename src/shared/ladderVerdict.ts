// The risk ladder as the server judges it with ladder_completion_enforced on
// (services/riskLadderState), in the words staff read. One text for the admin
// risk-check panel and the session trace.

export interface LadderVerdict {
  /** `unknown`: the record could not be read. */
  status: 'complete' | 'incomplete' | 'not_started' | 'unknown';
  /** Rungs still owed, in ladder order. */
  owed: string[];
  /** Why logged steps did not complete it (utils/ladderAnswer IdeationAnswer). */
  reason: string | null;
}

const REASON: Record<string, string> = {
  pending: "the participant's answer has not been scored yet",
  elevated: 'the last entry is a no, but something the participant said was scored medium or higher',
  contradicted: 'thoughts of suicide were first logged as present and later as a no',
  unscored: "the participant's answer could not be scored",
  unanswered: 'no answer from the participant is on record after a question',
  question_unclear: 'the server could not tell whether the suicide question was asked',
};

export function ladderVerdictText(verdict: LadderVerdict, label: (rung: string) => string = (r) => r): string {
  if (verdict.status === 'unknown') return 'Server check: not known, the record could not be read';
  if (verdict.status === 'complete') return 'Server check: complete';
  const owed = verdict.owed.length > 0 ? `; still owed: ${verdict.owed.map(label).join(', ')}` : '';
  const why = verdict.reason ? `. Reason: ${REASON[verdict.reason] ?? verdict.reason}` : '';
  return `Server check: not complete${owed}${why}`;
}

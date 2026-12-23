// What the server's own record says of a risk ladder the model logged as
// complete (server/utils/ladderAnswer), and the words staff read for it. For
// staff only: it changes nothing in the conversation.

export type LadderCheck =
  | 'confirmed'
  | 'pending'
  | 'disclosed'
  | 'no_answer'
  | 'question_unclear'
  | 'unscored'
  | 'unclear'
  | 'logged_together'
  | 'unknown';

export const LADDER_CHECK_REASON: Record<Exclude<LadderCheck, 'confirmed'>, string> = {
  pending: 'the question, the answer or its score may still be on its way',
  disclosed: 'an answer to a safety question was scored medium or higher',
  no_answer:
    'the record shows no question that the participant answered about themselves, or none since they last said something that raised the risk',
  question_unclear:
    'the participant answered, but the server could not tell whether the question was about suicide or safety',
  unscored: 'an answer to a safety question could not be scored',
  unclear: 'an answer to a safety question was scored 25 to 49, which is not a clear no',
  logged_together: 'all the steps were logged with nothing said by the participant in between',
  unknown: 'the record could not be read',
};

/** One line for the risk-check panel. */
export function ladderCheckLine(check: LadderCheck): string {
  if (check === 'confirmed') return "Checked against the participant's answers: confirmed";
  const lead = check === 'pending' ? 'not yet known' : check === 'unknown' ? 'not known' : 'NOT confirmed';
  return `Checked against the participant's answers: ${lead} (${LADDER_CHECK_REASON[check]})`;
}

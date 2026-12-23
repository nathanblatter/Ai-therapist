// What the server's own record says of a risk ladder the model logged as
// complete (server/utils/ladderAnswer), and the words staff read for it. For
// staff only: it changes nothing in the conversation.

/** Not flagged. What each confirms is no more than its line says. */
const CONFIRMED = {
  no_confirmed:
    "confirmed that the participant's answer to a question about suicide, self-harm or safety was a clear no. No other logged step was checked.",
  rungs_answered:
    'confirmed that the participant answered a question about suicide, self-harm or safety before the steps were all logged. What was logged for each step was not checked.',
} as const;

/** Flagged for staff when the session ends. */
export const LADDER_CHECK_REASON = {
  disclosed: 'an answer to a safety question was scored medium or higher',
  no_answer:
    'the record shows no question that the participant answered about themselves, or none since they last said something that raised the risk',
  no_safety_question:
    'no question recognised as being about suicide, self-harm or safety was answered, or none since the participant last said something that raised the risk',
  unscored: 'the risk assessment of an answer to a safety question failed',
  no_score: 'an answer to a safety question has no risk score on record',
  unclear: 'the answer to the safety question was scored 25 to 49, which is not a clear no',
  logged_first: 'all the steps were logged before the participant had answered a safety question',
  logged_together: 'all the steps were logged after one safety question and an answer of five words or fewer',
} as const;

/** Nothing can be said (yet). */
const NOT_KNOWN = {
  pending: 'not yet known (the question, the answer or its score may still be on its way)',
  unknown: 'not known (the record could not be read, or its text is no longer stored)',
} as const;

export type UnconfirmedLadder = keyof typeof LADDER_CHECK_REASON;
export type LadderCheck = keyof typeof CONFIRMED | keyof typeof NOT_KNOWN | UnconfirmedLadder;

export const isUnconfirmedLadder = (check: LadderCheck): check is UnconfirmedLadder => check in LADDER_CHECK_REASON;

/** One line for the risk-check panel. */
export function ladderCheckLine(check: LadderCheck): string {
  const said = isUnconfirmedLadder(check)
    ? `NOT confirmed (${LADDER_CHECK_REASON[check]})`
    : { ...CONFIRMED, ...NOT_KNOWN }[check];
  return `Checked against the participant's answers: ${said}`;
}

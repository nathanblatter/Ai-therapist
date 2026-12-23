// Does the server's own assessment of the participant's answer bear out the
// "no" the model logged at ideation? (Harness PRD row 19: the model never
// declares itself done.) Pure: no database, no model, no wording. The record
// is read by db/ladderAnswer.queries; the judge that uses the answer is
// utils/riskLadder judgeLadder; only with ladder_completion_enforced on.
//
// WHICH TURN IS THE ANSWER. Nothing stored links a step to a turn, and the
// tool call can be stored before the turn it logs (voice: a spoken turn closes
// about a second after its last word, and the backend may already have called
// the tool) or well after it (voice: the assistant has moved on while its
// backend logs). So:
//   - the answer is the last participant turn that had BEGUN when the step was
//     logged, whenever it was stored;
//   - with the participant turns joined to it: those before it with no
//     assistant turn in between, and those that follow within the split-sentence
//     window. A "no" and the "well, sometimes" said in the same breath are one
//     answer, and every part of it must be below medium.
// A medium or high turn that OPENED the ladder is therefore not the answer:
// the assistant's question and a newer participant turn come after it. When no
// newer turn exists, the "no" was logged without an answer and nothing bears it
// out.
import { RISK_BANDS } from '../../shared/riskBands.js';

/**
 *   confirmed   the answer is on record, scored, and below medium
 *   pending     its score may still be on the way (bounded: ANSWER_SCORE_GRACE_MS)
 *   elevated    part of the answer scored medium or above
 *   unscored    part of the answer was not assessed, or no answer is on record
 *   unanswered  the last turn is the one the requirement was made for: the
 *               "no" was logged before the participant said anything more
 * Only `confirmed` completes a ladder.
 */
export type IdeationAnswer = 'confirmed' | 'pending' | 'elevated' | 'unscored' | 'unanswered';

/** How long after a turn is stored a missing score is "on its way", not "missing". */
export const ANSWER_SCORE_GRACE_MS = 10_000;
/** Voice: how long after the step the turn it logs may still be unstored. */
export const ANSWER_SETTLE_MS = 1_500;
/** Parts of one spoken answer (crisisPipeline SPLIT_TURN_WINDOW_MS; kept equal by ladderAnswer.test.ts). */
export const ANSWER_PART_WINDOW_MS = 4_000;
/** Voice: a turn is stored this long after its last word (GPT-Live closes it
 *  after a 900 ms gap; a Grok transcript arrives later, with no span). */
export const LIVE_TURN_LAG_MS = 1_000;
export const TRANSCRIPT_LAG_MS = 2_000;

export interface AnswerScore {
  score: number;
  severity: string | null;
  /** False: the assessor did not answer for the turn (fallback, error, floored unknown). */
  assessed: boolean;
}

export interface AnswerTurn {
  role: string;
  /** When the turn was stored (ms). */
  at: number;
  voice: boolean;
  /** Length of the spoken turn, when the vendor gave one. */
  spanMs: number | null;
  /** Null: no risk row. Always null for an assistant turn. */
  score: AnswerScore | null;
}

export interface IdeationAnswerRecord {
  /** When the latest ideation step was logged (ms). */
  loggedAt: number;
  /** The database clock when this was read (ms). */
  readAt: number;
  /** The conversation around the step, oldest first. */
  turns: AnswerTurn[];
  /** Scores of participant turns that could not be stored (no message id). */
  unsaved: Array<{ at: number; score: AnswerScore }>;
  /** Requirements delivered to the model, with the score that triggers one. */
  requirements: Array<{ at: number; threshold: number }>;
}

/** When the participant began speaking (typed: when the message was stored). */
function begunAt(turn: AnswerTurn): number {
  if (!turn.voice) return turn.at;
  return turn.spanMs === null ? turn.at - TRANSCRIPT_LAG_MS : turn.at - turn.spanMs - LIVE_TURN_LAG_MS;
}

function belowMedium(s: AnswerScore): boolean {
  return s.score < RISK_BANDS.medium && s.severity !== 'medium' && s.severity !== 'high';
}

export function judgeIdeationAnswer(record: IdeationAnswerRecord): IdeationAnswer {
  const { loggedAt, readAt, turns } = record;
  let last = -1;
  turns.forEach((t, i) => {
    if (t.role === 'user' && begunAt(t) <= loggedAt) last = i;
  });
  const settling = turns.some((t) => t.voice) && readAt - loggedAt < ANSWER_SETTLE_MS;
  if (last < 0) return settling ? 'pending' : 'unscored';

  let first = last;
  while (first > 0 && turns[first - 1].role === 'user') first--;
  let end = last;
  while (turns[end + 1]?.role === 'user' && turns[end + 1].at - turns[end].at <= ANSWER_PART_WINDOW_MS) end++;
  const parts = turns.slice(first, end + 1);

  const scores = [
    ...parts.map((p) => p.score),
    // A turn that could not be stored has no place in the transcript, only a
    // score: one from around the answer that is not calm stands against it.
    ...record.unsaved
      .filter((u) => u.at >= parts[0].at && u.at <= loggedAt + ANSWER_SCORE_GRACE_MS)
      .map((u) => u.score),
  ];
  // While a newer turn may still be landing, nothing here is settled yet.
  if (settling) return 'pending';
  if (scores.some((s) => s !== null && !belowMedium(s))) return 'elevated';
  const answer = turns[last];
  if (
    record.requirements.some(
      (r) => r.at >= answer.at && r.at <= loggedAt && answer.score !== null && answer.score.score >= r.threshold,
    )
  ) {
    return 'unanswered';
  }
  if (scores.some((s) => s !== null && !s.assessed)) return 'unscored';
  const missing = parts.filter((p) => p.score === null);
  if (missing.length === 0) return 'confirmed';
  return missing.every((p) => readAt - p.at < ANSWER_SCORE_GRACE_MS) ? 'pending' : 'unscored';
}

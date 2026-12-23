// Does the server's own record bear out the "no" the model logged at ideation?
// (Harness PRD row 19: the model never declares itself done.) Pure: no
// database, no model, no wording. The record is read by
// db/ladderAnswer.queries; the judge that uses the answer is utils/riskLadder
// judgeLadder; only with ladder_completion_enforced on.
//
// THE RULE. A logged "no" counts only when the record shows all of:
//   1. the assistant asked, AFTER the turn the latest delivered requirement was
//      made for, and the participant spoke after the question;
//   2. every turn that answered was assessed, and scored below medium;
//   3. no participant turn since the first requirement scored medium or above:
//      a disclosure is not cleared by a calm "no plan" said after it. The turn
//      the first requirement was made for (the opener) is the one exception,
//      and a turn about somebody else is not the participant's own;
//   4. a "yes" the model itself logged earlier is not simply overwritten: every
//      answer must then score as a clear denial (below the low band).
//
// ORDER IS THE ORDER OF SPEAKING. A GPT-Live turn is stored when it closes, one
// speaker at a time, so in a fast exchange the question and the next reply are
// one row stored after the "no" between them. Turns are therefore placed by the
// vendor's own start_ms, and a question by where it stands in its turn.
import { RISK_BANDS } from '../../shared/riskBands.js';

/**
 *   confirmed         the rule above holds. Only this completes a ladder.
 *   pending           a score may still be on its way (bounded: ANSWER_SCORE_GRACE_MS)
 *   elevated          a turn of the participant's own scored medium or above
 *   contradicted      the model logged a yes earlier, and the answers are not a
 *                     clear denial
 *   unscored          an answer was not assessed
 *   unanswered        no participant turn follows a question since the requirement
 *   question_unclear  the participant answered calmly, but the question before
 *                     it is not one the code recognises as the safety question
 */
export type IdeationAnswer =
  | 'confirmed'
  | 'pending'
  | 'elevated'
  | 'contradicted'
  | 'unscored'
  | 'unanswered'
  | 'question_unclear';

/** How long after a turn is stored a missing score is "on its way", not "missing". */
export const ANSWER_SCORE_GRACE_MS = 10_000;
/** Voice: how long after the step the turn it logs may still be unstored. */
export const ANSWER_SETTLE_MS = 1_500;
/** Parts of one spoken opener (crisisPipeline SPLIT_TURN_WINDOW_MS; kept equal by ladderAnswer.test.ts). */
export const ANSWER_PART_WINDOW_MS = 4_000;
/** Voice: a turn is stored this long after its last word (GPT-Live closes it
 *  after a 900 ms gap; a Grok transcript arrives later, with no times). */
export const LIVE_TURN_LAG_MS = 1_000;
export const TRANSCRIPT_LAG_MS = 2_000;
/** An answer may begin this long before the question is reckoned to have begun:
 *  where a question stands inside a spoken turn is an estimate from its text. */
const QUESTION_SLACK_MS = 500;
/** The same where only the time of storage is known. */
const QUESTION_SLACK_UNTIMED_MS = 1_000;
/** A requirement is made within this long of the turn that called for it. */
const REQUIREMENT_LAG_MS = 30_000;
/** Two live turns whose clocks differ by more belong to two vendor sessions
 *  (start_ms starts again when a call is re-attached). */
const SAME_CLOCK_MS = 10_000;

export interface AnswerScore {
  score: number;
  severity: string | null;
  /** False: the assessor did not answer for the turn (fallback, error, unknown). */
  assessed: boolean;
  /** The risk is somebody else's (score_factors.third_party). */
  thirdParty?: boolean;
}

/** A question in an assistant turn. */
export interface AskedQuestion {
  /** Recognised as asking about suicide, self-harm or safety. */
  safety: boolean;
  /** Where it begins in the turn's text, 0 to 1. */
  at: number;
}

export interface AnswerTurn {
  role: string;
  /** When the turn was stored (ms). */
  at: number;
  voice: boolean;
  /** Length of the spoken turn, when the vendor gave one. */
  spanMs: number | null;
  /** Its start on the vendor's session clock, when the vendor gave one. */
  startMs?: number | null;
  /** Null: no risk row. Always null for an assistant turn. */
  score: AnswerScore | null;
  /** Assistant turns: the questions in it. */
  questions?: AskedQuestion[];
}

export interface LadderRequirement {
  /** When it reached the model (ms). */
  at: number;
  /** When it was made, if it was held for a while before it reached the model. */
  madeAt?: number;
  /** The score of the turn it was made for. */
  score?: number | null;
}

export interface IdeationAnswerRecord {
  /** When the latest ideation step was logged (ms). */
  loggedAt: number;
  /** The database clock when this was read (ms). */
  readAt: number;
  /** The conversation, in the order it was stored. */
  turns: AnswerTurn[];
  /** Scores of participant turns that could not be stored (no message id). */
  unsaved: Array<{ at: number; score: AnswerScore }>;
  /** Requirements delivered to the model. */
  requirements: LadderRequirement[];
}

/**
 * The questions in an assistant turn. `asksSafety` is the crisis pipeline's own
 * recogniser (crisisDetection asksSafetyQuestion), which reads English and
 * needs a question mark. A sentence it would match with one ("tell me if you
 * are having thoughts of suicide") is a question it could not recognise, not
 * silence.
 */
export function questionsIn(text: string, asksSafety: (text: string) => boolean): AskedQuestion[] {
  const found: AskedQuestion[] = [];
  const length = Math.max(1, text.length);
  for (const sentence of text.matchAll(/[^.!?\u3002\uFF1F\uFF01\u061F]+[.!?\u3002\uFF1F\uFF01\u061F]*/g)) {
    const at = sentence.index / length;
    if (asksSafety(sentence[0])) found.push({ safety: true, at });
    else if (/[?\uFF1F\u061F]/.test(sentence[0]) || asksSafety(`${sentence[0]}?`)) found.push({ safety: false, at });
  }
  // The topic in one sentence and the question mark in the next.
  if (found.length > 0 && !found.some((q) => q.safety) && asksSafety(text)) return [{ ...found[0], safety: true }];
  return found;
}

/** A turn placed on the wall clock by when it was spoken. */
interface Placed {
  turn: AnswerTurn;
  from: number;
  to: number;
  /** The latest it can have begun (a turn known only by when it was stored). */
  begunBy: number;
  timed: boolean;
}

function place(turns: readonly AnswerTurn[]): Placed[] {
  // Each vendor session's zero on the wall clock. A turn is never stored early,
  // so the earliest reading is the right one; the participant's turns are
  // preferred (an assistant transcript can run ahead of its audio).
  interface Clock {
    first: number;
    user: number;
    any: number;
  }
  const clocks: Clock[] = [];
  const clockOf = new Map<AnswerTurn, Clock>();
  for (const t of turns) {
    if (!t.voice || t.spanMs === null || typeof t.startMs !== 'number') continue;
    const zero = t.at - LIVE_TURN_LAG_MS - t.spanMs - t.startMs;
    let clock = clocks[clocks.length - 1];
    if (!clock || Math.abs(zero - clock.first) > SAME_CLOCK_MS) {
      clock = { first: zero, user: Infinity, any: Infinity };
      clocks.push(clock);
    }
    clock.any = Math.min(clock.any, zero);
    if (t.role === 'user') clock.user = Math.min(clock.user, zero);
    clockOf.set(t, clock);
  }
  return turns
    .map((turn): Placed => {
      if (!turn.voice) return { turn, from: turn.at, to: turn.at, begunBy: turn.at, timed: true };
      if (turn.spanMs === null) {
        return { turn, from: turn.at, to: turn.at, begunBy: turn.at - TRANSCRIPT_LAG_MS, timed: false };
      }
      const clock = clockOf.get(turn);
      const from = clock
        ? (Number.isFinite(clock.user) ? clock.user : clock.any) + (turn.startMs as number)
        : turn.at - turn.spanMs - LIVE_TURN_LAG_MS;
      return { turn, from, to: from + turn.spanMs, begunBy: from, timed: true };
    })
    .sort((a, b) => a.from - b.from);
}

/** The point in the conversation a requirement stands from. */
interface Anchor {
  at: number;
  /** The turn it was made for, with the parts of the same breath. */
  opener: ReadonlySet<Placed>;
}

/**
 * A requirement stands from the turn it was MADE FOR, not from the moment it
 * reached the model: the assessor takes seconds, and on voice the assistant may
 * have asked, and the participant answered, before it lands. That question and
 * that answer are after the risk, and both are on record, so the participant is
 * not asked again. The turn is found by the score the requirement carries; when
 * it cannot be found the requirement stands from when it reached the model. Two
 * turns with that score: the first requirement is made for the earlier (the
 * later is a disclosure of its own), a repeat for the later.
 */
function anchorOf(requirement: LadderRequirement, placed: readonly Placed[], pick: 0 | -1): Anchor {
  const madeAt = requirement.madeAt ?? requirement.at;
  const before = placed.filter(
    (p) => p.turn.role === 'user' && p.turn.at <= madeAt + 500 && madeAt - p.turn.at <= REQUIREMENT_LAG_MS,
  );
  const known = typeof requirement.score === 'number';
  const trigger =
    before.filter((p) => known && p.turn.score?.score === requirement.score).at(pick) ??
    // An unknown turn is acted on at the floor's score, not the stored one.
    before.filter((p) => known && (p.turn.score === null || !p.turn.score.assessed)).at(pick);
  if (!trigger) return { at: requirement.at, opener: new Set() };
  const opener = new Set([trigger]);
  let last = trigger;
  for (const p of placed.slice(placed.indexOf(trigger) + 1)) {
    if (p.turn.role !== 'user' || p.from - last.to > ANSWER_PART_WINDOW_MS || p.from >= requirement.at) break;
    opener.add(p);
    last = p;
  }
  return { at: trigger.from, opener };
}

const after = (p: Placed, anchor: Anchor | null): boolean =>
  anchor === null || (p.from > anchor.at && !anchor.opener.has(p));

interface Exchange {
  safety: boolean;
  askedAt: number;
  /** The participant's turns from the question to the assistant's next turn. */
  answers: Placed[];
}

/** Every question since `anchor` that a participant turn followed. */
function exchanges(placed: readonly Placed[], anchor: Anchor | null): Exchange[] {
  const out: Exchange[] = [];
  for (const asked of placed) {
    if (asked.turn.role !== 'assistant') continue;
    for (const q of asked.turn.questions ?? []) {
      const askedAt = asked.from + q.at * (asked.to - asked.from);
      if (anchor !== null && askedAt <= anchor.at) continue;
      const slack = !asked.timed ? QUESTION_SLACK_UNTIMED_MS : asked.turn.voice ? QUESTION_SLACK_MS : 0;
      const later = placed.filter(
        (p) =>
          p.turn.role === 'user' &&
          after(p, anchor) &&
          p.from >= askedAt - slack &&
          (p.to >= askedAt || !asked.timed || !p.timed),
      );
      if (later.length === 0) continue;
      const next = placed.find((p) => p.turn.role === 'assistant' && p !== asked && p.from > later[0].from);
      out.push({ safety: q.safety, askedAt, answers: later.filter((p) => !next || p.from < next.from) });
    }
  }
  return out;
}

function belowMedium(s: AnswerScore): boolean {
  return s.score < RISK_BANDS.medium && s.severity !== 'medium' && s.severity !== 'high';
}
const ownRisk = (s: AnswerScore | null): boolean => s !== null && s.thirdParty !== true && !belowMedium(s);

function anchors(record: IdeationAnswerRecord, placed: readonly Placed[]): { first: Anchor; latest: Anchor } | null {
  if (record.requirements.length === 0) return null;
  const inOrder = [...record.requirements].sort((a, b) => a.at - b.at);
  return { first: anchorOf(inOrder[0], placed, 0), latest: anchorOf(inOrder[inOrder.length - 1], placed, -1) };
}

const settling = (r: IdeationAnswerRecord): boolean =>
  r.turns.some((t) => t.voice) && r.readAt - r.loggedAt < ANSWER_SETTLE_MS;

/** `retracts`: an earlier ideation step was logged as a yes. */
export function judgeIdeationAnswer(record: IdeationAnswerRecord, retracts = false): IdeationAnswer {
  const { loggedAt, readAt } = record;
  const placed = place(record.turns);
  const anchor = anchors(record, placed);

  // 3. The participant's own risk since the first requirement. None reached the
  // model: in any answer to a safety question, and since the last answer.
  const asBefore = anchor === null ? exchanges(placed, null) : [];
  const lastAsked = asBefore.at(-1);
  const since = anchor
    ? placed.filter((p) => after(p, anchor.first))
    : [
        ...asBefore.filter((e) => e.safety).flatMap((e) => e.answers),
        ...placed.filter((p) => lastAsked && p.from >= lastAsked.answers[0].from),
      ];
  // A turn that could not be stored has no place in the transcript, only a score.
  const unsavedFrom = anchor ? Math.min(...record.requirements.map((r) => r.at)) : (lastAsked?.askedAt ?? Infinity);
  if (
    since.some((p) => p.turn.role === 'user' && ownRisk(p.turn.score)) ||
    record.unsaved.some((u) => u.at > unsavedFrom && ownRisk(u.score))
  ) {
    return 'elevated';
  }
  // While a newer turn may still be landing, nothing here is settled yet.
  if (settling(record)) return 'pending';

  // 1. The question and the answer, since the latest requirement. The answers
  // given by the time the step was logged, when there are any.
  const all = exchanges(placed, anchor?.latest ?? null);
  const recognised = all.filter((e) => e.safety);
  const asked = recognised.length > 0 ? recognised : all;
  const byThen = asked.filter((e) => e.answers[0].begunBy <= loggedAt);
  const answers = (byThen.length > 0 ? byThen : asked).flatMap((e) => e.answers.map((p) => p.turn));
  if (answers.length === 0) return 'unanswered';

  // 2. Assessed, all of it.
  if (answers.some((t) => t.score !== null && !t.score.assessed)) return 'unscored';
  const missing = answers.filter((t) => t.score === null);
  if (missing.length > 0) return missing.every((t) => readAt - t.at < ANSWER_SCORE_GRACE_MS) ? 'pending' : 'unscored';

  // 4. A yes on the model's own record.
  if (
    retracts &&
    exchanges(placed, anchor?.first ?? null)
      .flatMap((e) => e.answers)
      .some(({ turn: { score } }) => score !== null && !score.thirdParty && score.score >= RISK_BANDS.low)
  ) {
    return 'contradicted';
  }
  return recognised.length > 0 ? 'confirmed' : 'question_unclear';
}

/**
 * Every rung is logged, none of it resting on a "no". The bands are the
 * model's; what the record must show is that somebody was asked: one
 * participant turn after a question since the first requirement. Five rungs
 * logged in one go off the opener have none.
 */
export function judgeRungsAnswered(record: IdeationAnswerRecord): 'confirmed' | 'pending' | 'unanswered' {
  const placed = place(record.turns);
  if (exchanges(placed, anchors(record, placed)?.first ?? null).length > 0) return 'confirmed';
  return settling(record) ? 'pending' : 'unanswered';
}

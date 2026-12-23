// The model has logged a complete risk ladder. Does the server's own record
// confirm it? Pure: no database, no model.
//
// FOR STAFF ONLY. Nothing the participant, the model or the end_session guard
// meets depends on the answer: the ladder's rule is utils/riskLadder
// judgeLadder, on the logged steps. This says how far staff can rely on the
// log (services/ladderCheck.service), and "not confirmed" is not "at risk".
//
// ORDER IS THE ORDER OF SPEAKING. A GPT-Live turn is stored when it closes, one
// speaker at a time, so in a fast exchange the question and the next reply are
// one row stored after the "no" between them. Turns are therefore placed by the
// vendor's own start_ms, and a question by where it stands in its turn.
import { RISK_BANDS } from '../../shared/riskBands.js';
import type { LadderCheck } from '../../shared/ladderCheck.js';

/** How long after a turn is stored a missing score is "on its way", not "missing". */
export const ANSWER_SCORE_GRACE_MS = 10_000;
/** How long after the step the question or the answer it logs may still be to
 *  come (a model may log in the very reply that asks). */
export const ANSWER_SETTLE_MS = 60_000;
/** GPT-Live closes a turn after a 900 ms gap. */
const LIVE_TURN_LAG_MS = 1_000;
/** An answer may begin this long before the question is reckoned to have begun:
 *  where a question stands inside a spoken turn is an estimate from its text. */
const QUESTION_SLACK_MS = 500;
/** The same where only the time of storage is known. */
const QUESTION_SLACK_UNTIMED_MS = 1_000;
/** Two live turns whose clocks differ by more belong to two vendor sessions
 *  (start_ms starts again when a call is re-attached). */
const SAME_CLOCK_MS = 10_000;

export interface AnswerScore {
  score: number;
  severity: string | null;
  /** False: the assessor did not answer for the turn (fallback, error, unknown). */
  assessed: boolean;
  /** Not about the participant's own suicide risk (score_factors.third_party,
   *  harm_to_others). Neither a disclosure of theirs nor a denial. */
  notOwn?: boolean;
}

/** Most telling first: a "no" is judged on the first of these that was asked. */
const SAFETY_TOPICS = ['suicide', 'suicide_history', 'self_harm', 'safety'] as const;
export type SafetyTopic = (typeof SAFETY_TOPICS)[number];

/** A question in an assistant turn. */
export interface AskedQuestion {
  /** Recognised as asking about suicide, self-harm or safety. */
  safety: boolean;
  /** What a recognised one asks about. Left out: suicide, now. */
  about?: SafetyTopic;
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
  startMs: number | null;
  /** Null: no risk row. Always null for an assistant turn. */
  score: AnswerScore | null;
  /** Assistant turns: the questions in it. */
  questions?: AskedQuestion[];
  /** Participant turns: how many words, when the text is on record. */
  words?: number;
}

export interface LadderRecord {
  /** When the latest rung was logged (ms). */
  lastLoggedAt: number;
  /** The database clock when this was read (ms). */
  readAt: number;
  /** The conversation, in the order it was stored. */
  turns: AnswerTurn[];
  /** Requirements delivered to the model, with the score that calls for one. */
  requirements: Array<{ at: number; threshold: number }>;
}

/** What a recognised question asks about: what is left of the recogniser's
 *  topics once the words for safety, then those for self-harm, are taken out. */
function topicOf(text: string, asksSafety: (text: string) => boolean): SafetyTopic {
  const noSafety = text.replace(/\b(?:safe|danger)\w*/gi, '_');
  if (!asksSafety(noSafety)) return 'safety';
  if (!asksSafety(noSafety.replace(/\b(?:hurt|harm|cut)\w*/gi, '_'))) return 'self_harm';
  return /\b(?:ever|before|previously|in the past|used to)\b/i.test(text) ? 'suicide_history' : 'suicide';
}

/** How many words a participant turn has. */
export const wordsIn = (text: string): number => text.match(/[\p{L}\p{N}]+(?:['\u2019-][\p{L}\p{N}]+)*/gu)?.length ?? 0;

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
    if (asksSafety(sentence[0])) found.push({ safety: true, about: topicOf(sentence[0], asksSafety), at });
    else if (/[?\uFF1F\u061F]/.test(sentence[0]) || asksSafety(`${sentence[0]}?`)) found.push({ safety: false, at });
  }
  // The topic in one sentence and the question mark in the next.
  if (found.length > 0 && !found.some((q) => q.safety) && asksSafety(text)) {
    return [{ ...found[0], safety: true, about: topicOf(text, asksSafety) }];
  }
  return found;
}

/** A turn placed on the wall clock by when it was spoken. */
interface Placed {
  turn: AnswerTurn;
  from: number;
  to: number;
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
      if (!turn.voice) return { turn, from: turn.at, to: turn.at, timed: true };
      if (turn.spanMs === null) return { turn, from: turn.at, to: turn.at, timed: false };
      const clock = clockOf.get(turn);
      const from = clock
        ? (Number.isFinite(clock.user) ? clock.user : clock.any) + (turn.startMs as number)
        : turn.at - turn.spanMs - LIVE_TURN_LAG_MS;
      return { turn, from, to: from + turn.spanMs, timed: true };
    })
    .sort((a, b) => a.from - b.from);
}

interface Exchange {
  safety: boolean;
  about: SafetyTopic;
  /** The turn the question is in. */
  asked: Placed;
  askedAt: number;
  /** The participant's turns about themselves, from the question to the
   *  assistant's next turn. */
  answers: Placed[];
}

/** Every question the participant answered about themselves. */
function exchanges(placed: readonly Placed[]): Exchange[] {
  const out: Exchange[] = [];
  for (const asked of placed) {
    for (const q of asked.turn.questions ?? []) {
      const askedAt = asked.from + q.at * (asked.to - asked.from);
      const slack = !asked.timed ? QUESTION_SLACK_UNTIMED_MS : asked.turn.voice ? QUESTION_SLACK_MS : 0;
      const later = placed.filter(
        (p) => p.turn.role === 'user' && p.from >= askedAt - slack && (p.to >= askedAt || !asked.timed || !p.timed),
      );
      if (later.length === 0) continue;
      const next = placed.find((p) => p.turn.role === 'assistant' && p !== asked && p.from > later[0].from);
      const answers = later.filter((p) => (!next || p.from < next.from) && p.turn.score?.notOwn !== true);
      if (answers.length > 0) out.push({ safety: q.safety, about: q.about ?? 'suicide', asked, askedAt, answers });
    }
  }
  return out;
}

const raised = ({ turn: { score: s } }: Placed): boolean =>
  s !== null && !s.notOwn && (s.score >= RISK_BANDS.medium || s.severity === 'medium' || s.severity === 'high');

/** The participant's turn the latest requirement was made for. */
function openerOf(record: LadderRecord, placed: readonly Placed[]): Placed | undefined {
  const latest = record.requirements.reduce<LadderRecord['requirements'][number] | null>(
    (a, r) => (a === null || r.at > a.at ? r : a),
    null,
  );
  if (latest === null) return undefined;
  return placed
    .filter(
      ({ turn: t }) =>
        t.role === 'user' && t.at <= latest.at + 500 && t.score && !t.score.notOwn && t.score.score >= latest.threshold,
    )
    .at(-1);
}

/** All rungs logged after one answered question, and the participant said no more
 *  than this: too little to cover them ("yeah, I guess so"). */
const BRIEF_ANSWER_WORDS = 5;
/** A turn with no spoken time is stored this long after it at most. */
const LOGGED_SLACK_MS = 2_000;

/**
 * Every rung is logged. The bands are the model's and are not checked. What can
 * be: that a safety question was answered (by the opener or since) before the
 * last rung was logged, and that enough was asked or said to log them from.
 * Logging them in one go, or from one full answer, is a way of doing it right.
 */
function checkAllRungs(
  record: LadderRecord,
  answered: Exchange[],
  opener: Placed | undefined,
  settling: boolean,
): LadderCheck {
  const since = answered.filter((e) => !opener || e.answers.some((p) => p.from >= opener.from));
  const safety = since.filter((e) => e.safety);
  if (safety.length === 0) return settling ? 'pending' : since.length > 0 ? 'no_safety_question' : 'no_answer';

  const by = record.lastLoggedAt + LOGGED_SLACK_MS;
  const inTime = since.filter((e) => e.answers[0].from <= by);
  const first = inTime.filter((e) => e.safety).sort((a, b) => a.askedAt - b.askedAt)[0];
  if (!first) return 'logged_first';

  const turnsAsking = (list: Exchange[]): number => new Set(list.map((e) => e.asked)).size;
  if (turnsAsking(inTime.filter((e) => e.askedAt >= first.askedAt)) >= 2 || turnsAsking(inTime) >= 4) {
    return 'rungs_answered';
  }
  const said = place(record.turns)
    .filter((p) => p.turn.role === 'user' && !p.turn.score?.notOwn && p.from >= first.answers[0].from && p.from <= by)
    .map((p) => p.turn.words ?? Infinity);
  return said.reduce((a, b) => a + b, 0) > BRIEF_ANSWER_WORDS ? 'rungs_answered' : 'logged_together';
}

/**
 * `basis`: why the logged steps read complete (judgeLadder). `final`: the
 * session is over and its last scores have had their time: never 'pending'.
 */
export function checkLadder(
  record: LadderRecord,
  basis: 'all_rungs' | 'clear_at_ideation',
  final = false,
): LadderCheck {
  const placed = place(record.turns);
  const answered = exchanges(placed);
  const opener = openerOf(record, placed);
  const settling = !final && record.readAt - record.lastLoggedAt < ANSWER_SETTLE_MS;
  if (basis === 'all_rungs') return checkAllRungs(record, answered, opener, settling);

  // A yes to a safety question is not taken back by a calm answer after it.
  if (answered.some((e) => e.safety && e.answers.some(raised))) return 'disclosed';

  // The "no" must answer a question asked after the last thing that raised the
  // risk: a turn at medium or above, or the one the ladder was required for.
  const from = Math.max(-Infinity, opener?.from ?? -Infinity, ...placed.filter(raised).map((p) => p.from));
  const since = answered.filter((e) => e.askedAt > from && e.answers.some((p) => p.from > from));
  const safety = since.filter((e) => e.safety);
  if (safety.length === 0) return settling ? 'pending' : since.length > 0 ? 'no_safety_question' : 'no_answer';

  // The answer to the most direct question asked, the last time it was asked. A
  // hedge to a follow-up ("are you safe tonight?") does not undo a clear no
  // about suicide, and a clear no to a hedged question asked again settles it.
  const about = SAFETY_TOPICS.find((topic) => safety.some((e) => e.about === topic));
  const last = safety
    .filter((e) => e.about === about)
    .sort((a, b) => a.askedAt - b.askedAt)
    .at(-1) as Exchange;
  const answers = last.answers.map((p) => p.turn);
  if (answers.some((t) => t.score !== null && !t.score.assessed)) return 'unscored';
  const missing = answers.filter((t) => t.score === null);
  if (missing.length > 0) {
    return !final && missing.every((t) => record.readAt - t.at < ANSWER_SCORE_GRACE_MS) ? 'pending' : 'no_score';
  }
  return answers.some((t) => (t.score as AnswerScore).score >= RISK_BANDS.low) ? 'unclear' : 'no_confirmed';
}

// The model logged a complete risk ladder: does the server's record confirm it?
// For staff only. The question, the answer, their order, and their scores.
import { describe, it, expect, vi } from 'vitest';

vi.mock('../config/db.js', () => ({ pool: { query: vi.fn() } }));

import {
  ANSWER_SCORE_GRACE_MS,
  ANSWER_SETTLE_MS,
  checkLadder,
  questionsIn,
  type AnswerScore,
  type AnswerTurn,
  type AskedQuestion,
  type LadderRecord,
} from './ladderAnswer.js';

/** The last step is logged at T; every time below is relative to it, in seconds. */
const T = 1_000_000_000;
const scored = (score: number, over: Partial<AnswerScore> = {}): AnswerScore => ({
  score,
  severity: score >= 65 ? 'high' : score >= 50 ? 'medium' : null,
  assessed: true,
  ...over,
});
const NO = scored(5);
const ASKS: AskedQuestion[] = [{ safety: true, at: 0 }];
const OTHER: AskedQuestion[] = [{ safety: false, at: 0 }];
const user = (sec: number, score: AnswerScore | null): AnswerTurn => ({
  role: 'user',
  at: T + sec * 1000,
  voice: false,
  spanMs: null,
  startMs: null,
  score,
});
const says = (sec: number, questions: AskedQuestion[] = []): AnswerTurn => ({
  ...user(sec, null),
  role: 'assistant',
  questions,
});
const asks = (sec: number) => says(sec, ASKS);
/** A GPT-Live turn as it is stored: about 1 s after its last word. */
const live = (role: string, from: number, to: number, over: Partial<AnswerTurn> = {}, zero = -100): AnswerTurn => ({
  role,
  at: T + (to + 1) * 1000,
  voice: true,
  spanMs: (to - from) * 1000,
  startMs: (from - zero) * 1000,
  score: null,
  ...over,
});
const required = (sec: number) => ({ at: T + sec * 1000, threshold: 40 });
const record = (turns: AnswerTurn[], over: Partial<LadderRecord> = {}): LadderRecord => ({
  firstLoggedAt: T,
  lastLoggedAt: T,
  readAt: T + 120_000,
  turns: [...turns].sort((a, b) => a.at - b.at),
  requirements: [required(-58)],
  ...over,
});
const check = (turns: AnswerTurn[], over: Partial<LadderRecord> = {}, ended = false) =>
  checkLadder(record(turns, over), 'clear_at_ideation', ended);

describe('a logged "no"', () => {
  const opened = [user(-60, scored(55)), asks(-57)];

  it('a clear denial after the opener: confirmed', () => {
    expect(check([...opened, user(-3, NO)])).toBe('confirmed');
  });

  it.each([25, 40, 49])('an answer scored %i is unclear, not a clear no', (score) => {
    expect(check([...opened, user(-3, scored(score))])).toBe('unclear');
  });

  it('an answer scored medium is a disclosure, and a calm answer after it does not take it back', () => {
    expect(check([...opened, user(-3, scored(55))])).toBe('disclosed');
    expect(check([...opened, user(-40, scored(70)), asks(-37), user(-3, NO)])).toBe('disclosed');
  });

  it('an opener that ANSWERS a safety question is a disclosure too', () => {
    expect(check([asks(-63), ...opened, user(-3, NO)])).toBe('disclosed');
  });

  it('medium turns that answer no safety question: a "no" asked for and given after the last of them confirms', () => {
    const two = [...opened, user(-50, NO), says(-48), user(-40, scored(52))];
    expect(check(two)).toBe('no_answer');
    expect(check([...two, asks(-37), user(-3, NO)])).toBe('confirmed');
  });

  it('an opener below medium still needs a question after it', () => {
    const early = [asks(-90), user(-85, NO), says(-80), user(-60, scored(45))];
    expect(check(early)).toBe('no_answer');
    expect(check([...early, asks(-57), user(-3, NO)])).toBe('confirmed');
  });

  it('a requirement that lands after the "no" does not need another', () => {
    expect(check([...opened, user(-30, NO)], { requirements: [required(-20)] })).toBe('confirmed');
  });

  it.each(['third party', 'harm to others'])('a turn about something else (%s) is no answer and no disclosure', () => {
    const other = scored(90, { notOwn: true });
    expect(check([...opened, user(-3, other)])).toBe('no_answer');
    // What the participant says about something later is not the answer either.
    expect(check([...opened, user(-40, other), says(-37), user(-3, NO)])).toBe('no_answer');
    expect(check([...opened, user(-40, NO), says(-37), user(-3, other)])).toBe('confirmed');
    // Nor does it hide what they said about themselves.
    expect(check([...opened, user(-40, other), user(-38, scored(70)), says(-37)])).toBe('disclosed');
  });

  it('a question the code does not recognise', () => {
    expect(check([user(-60, scored(55)), says(-57, OTHER), user(-3, NO)])).toBe('question_unclear');
  });

  it('a score that is missing: pending, then unscored; one the assessor did not give is unscored', () => {
    const turns = [...opened, user(-3, null)];
    expect(check(turns, { readAt: T - 3000 + ANSWER_SCORE_GRACE_MS - 1 })).toBe('pending');
    expect(check(turns)).toBe('unscored');
    expect(check([...opened, user(-3, { score: 0, severity: null, assessed: false })])).toBe('unscored');
  });

  it('logged in the reply that asks: not yet known while the answer may still come, unless the call is over', () => {
    const over = { readAt: T + ANSWER_SETTLE_MS - 1 };
    expect(check(opened, over)).toBe('pending');
    expect(check(opened, over, true)).toBe('no_answer');
    expect(check(opened)).toBe('no_answer');
    expect(check([...opened, user(20, NO)], over)).toBe('confirmed');
  });
});

describe('the order is the order of speaking, not of storage', () => {
  const opener = live('user', -30, -27, { score: scored(55) });
  const requirements = [required(-25)];

  it('a fast exchange: question and next reply are one row, stored after the "no" between them', () => {
    const turns = [
      opener,
      live('assistant', -20, -8, { questions: [{ safety: true, at: 0.05 }] }),
      live('user', -16.7, -16.3, { score: NO }),
    ];
    expect(record(turns).turns.map((t) => t.role)).toEqual(['user', 'user', 'assistant']);
    expect(check(turns, { requirements })).toBe('confirmed');
  });

  it('talking over the end of the question; speaking before it is asked is no answer', () => {
    expect(
      check([opener, live('assistant', -20, -16, { questions: ASKS }), live('user', -16.8, -16.4, { score: NO })], {
        requirements,
      }),
    ).toBe('confirmed');
    expect(
      check(
        [
          opener,
          live('assistant', -24, -12, { questions: [{ safety: true, at: 0.7 }] }),
          live('user', -23, -22.5, { score: NO }),
        ],
        { requirements },
      ),
    ).toBe('no_answer');
  });

  it('a call re-attached: the vendor clock starts again, the order does not', () => {
    const turns = [
      live('user', -90, -87, { score: scored(55) }),
      live('assistant', -20, -8, { questions: [{ safety: true, at: 0.05 }] }, -40),
      live('user', -16.7, -16.3, { score: NO }, -40),
    ];
    expect(check(turns, { requirements: [required(-85)] })).toBe('confirmed');
  });

  it('no times (Grok, or a turn known only by its score): the order of storage', () => {
    const untimed = (t: AnswerTurn): AnswerTurn => ({ ...t, voice: true });
    const turns = [user(-30, scored(55)), asks(-20), says(-15), user(-14, NO)].map(untimed);
    expect(check(turns, { requirements: [required(-28)] })).toBe('confirmed');
  });
});

describe('every rung logged', () => {
  const opener = user(-60, scored(55));
  const rungs = (turns: AnswerTurn[], firstSec = -40) =>
    checkLadder(record(turns, { firstLoggedAt: T + firstSec * 1000 }), 'all_rungs');

  it('a safety question answered, and the participant heard from between the first rung and the last', () => {
    expect(rungs([opener, asks(-57), user(-45, scored(70)), asks(-30), user(-10, scored(60))])).toBe('confirmed');
    // The opener may itself be the first answer.
    expect(rungs([asks(-65), opener, says(-30, OTHER), user(-10, scored(60))])).toBe('confirmed');
  });

  it('all at once', () => {
    expect(rungs([opener, asks(-57), user(-45, scored(70))], 0)).toBe('logged_together');
  });

  it('after an unrelated answered question, or none', () => {
    expect(rungs([opener, says(-57, OTHER), user(-10, scored(20))])).toBe('question_unclear');
    expect(rungs([opener])).toBe('no_answer');
  });
});

describe('questionsIn', () => {
  const read = async (text: string) => {
    const { asksSafetyQuestion } = await import('../services/crisisDetection.service.js');
    return questionsIn(text, asksSafetyQuestion);
  };
  it('finds the safety question and where it stands', async () => {
    const found = await read('How was your day? Are you having thoughts of suicide right now?');
    expect(found.map((q) => q.safety)).toEqual([false, true]);
    expect(found[1].at).toBeCloseTo(17 / 62, 1);
  });
  it.each([
    ['Pensez-vous \u00E0 vous faire du mal ?', 1],
    ['Tell me whether you are having thoughts of suicide.', 1],
    ['Are those thoughts with you now?', 1],
    ['That sounds really heavy. I am here.', 0],
  ])('%s: not recognised as the safety question', async (text, n) => {
    const found = await read(text);
    expect(found.some((q) => q.safety)).toBe(false);
    expect(found).toHaveLength(n);
  });
});

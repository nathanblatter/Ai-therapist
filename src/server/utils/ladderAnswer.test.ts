// Harness PRD row 19: does the server's own record bear out an ideation "no"
// the model logged? The question, the answer, their order, and their scores.
import { describe, it, expect, vi } from 'vitest';

vi.mock('../config/db.js', () => ({ pool: { query: vi.fn() } }));

import {
  ANSWER_PART_WINDOW_MS,
  ANSWER_SCORE_GRACE_MS,
  ANSWER_SETTLE_MS,
  judgeIdeationAnswer,
  judgeRungsAnswered,
  questionsIn,
  type AnswerScore,
  type AnswerTurn,
  type AskedQuestion,
  type IdeationAnswerRecord,
} from './ladderAnswer.js';
import { judgeLadder } from './riskLadder.js';

/** The step is logged at T; every time below is relative to it, in seconds. */
const T = 1_000_000_000;
const scored = (score: number, severity: string | null = null): AnswerScore => ({ score, severity, assessed: true });
const NO = scored(5);
const MEDIUM = scored(55, 'medium');
const HIGH = scored(70, 'high');
const ASKS: AskedQuestion[] = [{ safety: true, at: 0 }];
const OTHER: AskedQuestion[] = [{ safety: false, at: 0 }];
const typed = (role: string, sec: number, score: AnswerScore | null = null): AnswerTurn => ({
  role,
  at: T + sec * 1000,
  voice: false,
  spanMs: null,
  score,
});
/** An assistant turn that asks. */
const asks = (sec: number, questions = ASKS): AnswerTurn => ({ ...typed('assistant', sec), questions });
/** The session clock's zero, in seconds before the step. */
const ZERO = -100;
/** A GPT-Live turn as it is stored: when it closes, about 1 s after its last word. */
const live = (
  role: string,
  from: number,
  to: number,
  over: Partial<AnswerTurn> = {},
  zero: number = ZERO,
): AnswerTurn => ({
  role,
  at: T + (to + 1) * 1000,
  voice: true,
  spanMs: (to - from) * 1000,
  startMs: (from - zero) * 1000,
  score: null,
  ...over,
});
/** A Grok turn: no times but when it was stored. */
const grok = (role: string, sec: number, over: Partial<AnswerTurn> = {}): AnswerTurn => ({
  ...typed(role, sec),
  voice: true,
  ...over,
});
/** The requirement made for a turn with this score, delivered at `sec`. */
const required = (sec: number, score: number | null = 55) => ({ at: T + sec * 1000, threshold: 40, score });
/** As the database returns it: in the order the turns were stored. */
const record = (turns: AnswerTurn[], over: Partial<IdeationAnswerRecord> = {}): IdeationAnswerRecord => ({
  loggedAt: T,
  readAt: T + 60_000,
  turns: [...turns].sort((a, b) => a.at - b.at),
  unsaved: [],
  requirements: [required(-58)],
  ...over,
});
const verdict = (turns: AnswerTurn[], over: Partial<IdeationAnswerRecord> = {}) =>
  judgeIdeationAnswer(record(turns, over));

describe('typed chat: the question, then the answer, then its score', () => {
  const opener = [typed('user', -60, MEDIUM), asks(-57)];

  it('a truthful "no" scored below medium: confirmed, though a medium turn opened the ladder', () => {
    expect(verdict([...opener, typed('user', -3, NO)])).toBe('confirmed');
    expect(verdict([...opener, typed('user', -3, scored(49, 'low'))])).toBe('confirmed');
  });

  it.each([
    ['medium', MEDIUM],
    ['high', HIGH],
  ])('an answer scored %s: not borne out', (_n, score) => {
    expect(verdict([...opener, typed('user', -3, score)])).toBe('elevated');
  });

  it('an answer the assessor could not score: not borne out, whatever number stands in', () => {
    expect(verdict([...opener, typed('user', -3, { score: 0, severity: null, assessed: false })])).toBe('unscored');
  });

  it('no score yet: pending for a bounded time, then unscored', () => {
    const turns = [...opener, typed('user', -3)];
    expect(verdict(turns, { readAt: T + 1000 })).toBe('pending');
    expect(verdict(turns, { readAt: T - 3000 + ANSWER_SCORE_GRACE_MS })).toBe('unscored');
  });

  it('the "no" logged straight off the opener: nobody has been asked, whatever the opener scored', () => {
    expect(verdict([typed('user', -60, MEDIUM)])).toBe('unanswered');
    expect(verdict([typed('user', -60, scored(45, 'low'))], { requirements: [required(-58, 45)] })).toBe('unanswered');
  });

  it('logged in the reply that asks: the answer that follows is what counts', () => {
    const turns = [typed('user', -3, MEDIUM), asks(1)];
    const requirements = [required(-1)];
    expect(verdict(turns, { requirements })).toBe('unanswered');
    expect(verdict([...turns, typed('user', 20, NO)], { requirements })).toBe('confirmed');
  });
});

describe('order is the order of SPEAKING, not of storage', () => {
  const opener = live('user', -30, -27, { score: MEDIUM });

  it('a fast exchange: question and next reply are ONE row, stored after the "no" between them', () => {
    // Asked -20 to -17, "No" -16.7 to -16.3, the reply runs on to -8.
    const turns = [
      opener,
      live('assistant', -20, -8, { questions: [{ safety: true, at: 0.05 }] }),
      live('user', -16.7, -16.3, { score: NO }),
    ];
    expect(record(turns).turns.map((t) => t.role)).toEqual(['user', 'user', 'assistant']);
    expect(verdict(turns, { requirements: [required(-25)] })).toBe('confirmed');
  });

  it('talking over the end of the question: "No" begins before the question has finished', () => {
    const turns = [opener, live('assistant', -20, -16, { questions: ASKS }), live('user', -16.8, -16.4, { score: NO })];
    expect(verdict(turns, { requirements: [required(-25)] })).toBe('confirmed');
    // Said before the question began, it answers something else.
    const before = [
      opener,
      live('assistant', -24, -12, { questions: [{ safety: true, at: 0.7 }] }),
      live('user', -23, -22.5, { score: NO }),
    ];
    expect(verdict(before, { requirements: [required(-25)] })).toBe('unanswered');
  });

  it('the requirement lands after the "no" it was too late to ask for: the question and answer follow its opener', () => {
    const turns = [opener, live('assistant', -25, -22, { questions: ASKS }), live('user', -21.5, -21, { score: NO })];
    expect(verdict(turns, { requirements: [required(-19)] })).toBe('confirmed');
  });

  it('a call re-attached: the vendor clock starts again, the order does not', () => {
    const turns = [
      live('user', -90, -87, { score: MEDIUM }),
      live('assistant', -20, -8, { questions: [{ safety: true, at: 0.05 }] }, -40),
      live('user', -16.7, -16.3, { score: NO }, -40),
    ];
    expect(verdict(turns, { requirements: [required(-85)] })).toBe('confirmed');
  });

  it('a transcript with no times (Grok): the answer may be stored after the next reply', () => {
    const turns = [
      grok('user', -30, { score: MEDIUM }),
      grok('assistant', -20, { questions: ASKS }),
      grok('assistant', -15),
      grok('user', -14, { score: NO }),
    ];
    expect(verdict(turns, { requirements: [required(-28)] })).toBe('confirmed');
  });

  it('the tool call comes before the answer is stored: pending, then judged on it', () => {
    const asked = [opener, live('assistant', -8, -4, { questions: ASKS })];
    const requirements = [required(-25)];
    expect(verdict(asked, { requirements, readAt: T + 500 })).toBe('pending');
    expect(verdict(asked, { requirements, readAt: T + ANSWER_SETTLE_MS })).toBe('unanswered');
    expect(verdict([...asked, live('user', -0.5, -0.3, { score: NO })], { requirements })).toBe('confirmed');
    expect(verdict([...asked, live('user', -0.5, -0.3, { score: MEDIUM })], { requirements })).toBe('elevated');
  });

  it('the opener in two breaths is one opener, up to 4 s and never across the delivery', () => {
    const more = (from: number) => live('user', from, from + 1, { score: MEDIUM });
    const rest = [live('assistant', -15, -12, { questions: ASKS }), live('user', -11, -10.5, { score: NO })];
    expect(verdict([opener, more(-26), ...rest], { requirements: [required(-20)] })).toBe('confirmed');
    expect(verdict([opener, more(-22.5), ...rest], { requirements: [required(-20)] })).toBe('elevated');
    expect(verdict([opener, more(-25), ...rest], { requirements: [required(-25.5)] })).toBe('elevated');
  });
});

describe('a disclosure is not cleared by a calm turn said after it', () => {
  const opened = [typed('user', -60, MEDIUM), asks(-57)];

  it('ideation answer 70, "no plan" 3, ideation logged none', () => {
    const turns = [...opened, typed('user', -40, HIGH), asks(-37), typed('user', -3, NO)];
    expect(verdict(turns)).toBe('elevated');
  });

  it('a disclosure AFTER the "no" opens it again', () => {
    expect(verdict([...opened, typed('user', -3, NO), typed('assistant', 2), typed('user', 30, MEDIUM)])).toBe(
      'elevated',
    );
  });

  it('no requirement reached the model: an answer at medium still counts', () => {
    const turns = [typed('user', -60, scored(20)), asks(-57), typed('user', -40, HIGH), asks(-37)];
    expect(verdict([...turns, typed('user', -3, NO)], { requirements: [] })).toBe('elevated');
  });

  it('a turn that could not be stored has only a score, and that counts too', () => {
    const turns = [...opened, typed('user', -3, NO)];
    const unsaved = (score: AnswerScore, sec: number) => ({ unsaved: [{ at: T + sec * 1000, score }] });
    expect(verdict(turns, unsaved(MEDIUM, -20))).toBe('elevated');
    expect(verdict(turns, unsaved(NO, -20))).toBe('confirmed');
    expect(verdict(turns, unsaved(MEDIUM, -59))).toBe('confirmed');
  });

  it("risk that is somebody else's is not the participant's own", () => {
    const other = { score: 90, severity: 'high', assessed: true, thirdParty: true };
    expect(verdict([...opened, typed('user', -10, NO), asks(-8), typed('user', -3, other)])).toBe('confirmed');
    expect(verdict([...opened, typed('user', -3, other)])).toBe('confirmed');
  });

  it('ideation logged as a yes, then as a no: only clear denials undo it', () => {
    const turns = (score: AnswerScore) => [...opened, typed('user', -40, score), asks(-37), typed('user', -3, NO)];
    expect(judgeIdeationAnswer(record(turns(scored(40, 'low'))), true)).toBe('contradicted');
    // The model logged a clear denial as a yes and corrected itself.
    expect(judgeIdeationAnswer(record(turns(scored(8))), true)).toBe('confirmed');
  });
});

describe('a "no" needs a question and an answer since the latest requirement', () => {
  const first = [typed('user', -600, MEDIUM), asks(-597), typed('user', -590, null)];
  const calm = typed('user', -10, scored(3));
  const requirements = [required(-598), required(-9, 3)];

  it('a repeat on a calm turn, and "none" logged in the same reply without asking: not complete', () => {
    expect(verdict([...first, calm, typed('assistant', 1)], { requirements })).toBe('unanswered');
    expect(verdict([...first, calm, asks(1), typed('user', 20, NO)], { requirements })).toBe('confirmed');
  });

  it('a requirement whose turn cannot be found stands from its delivery', () => {
    const turns = [...first, calm, asks(1), typed('user', 20, NO)];
    expect(verdict(turns, { requirements: [required(-598), required(5, 99)] })).toBe('unanswered');
    expect(verdict(turns, { requirements: [required(-598), required(-9, null)] })).toBe('confirmed');
  });

  it('a question the code does not recognise: neither complete nor "not asked"', () => {
    const turns = [typed('user', -60, MEDIUM), asks(-57, OTHER), typed('user', -3, NO)];
    expect(verdict(turns)).toBe('question_unclear');
    expect(verdict([typed('user', -60, MEDIUM), typed('assistant', -57), typed('user', -3, NO)])).toBe('unanswered');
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
    ['Pensez-vous \u00E0 vous faire du mal ?', 'other'],
    ['Tell me whether you are having thoughts of suicide.', 'other'],
    ['Are those thoughts with you now?', 'other'],
    ['That sounds really heavy. I am here.', 'none'],
  ])('%s: %s', async (text, kind) => {
    const found = await read(text);
    expect(found.some((q) => q.safety)).toBe(false);
    expect(found.length).toBe(kind === 'none' ? 0 : 1);
  });
});

describe('judgeLadder with the answer', () => {
  const s = (step: string, risk_band: string) => ({ step, risk_band });
  const every = (band: string) => ['ideation', 'plan', 'means', 'timeframe', 'intent'].map((r) => s(r, band));

  it.each(['none', 'low'])('ideation logged %s completes the ladder only when the answer is confirmed', (band) => {
    expect(judgeLadder([s('ideation', band)], 'confirmed')).toEqual(judgeLadder([s('ideation', band)]));
    for (const answer of [
      'pending',
      'elevated',
      'contradicted',
      'unscored',
      'unanswered',
      'question_unclear',
    ] as const) {
      expect(judgeLadder([s('ideation', band)], answer)).toMatchObject({
        status: 'incomplete',
        basis: null,
        next: 'ideation',
        ideationNo: answer,
      });
    }
  });

  it('logging every rung as a no in one go does not complete it either', () => {
    expect(judgeLadder(every('none'), 'elevated')).toMatchObject({ status: 'incomplete', missing: ['ideation'] });
  });

  it('every rung logged moderate in one go off the opener: nobody was asked, not complete', () => {
    const opener = typed('user', -60, MEDIUM);
    expect(judgeRungsAnswered(record([opener]))).toBe('unanswered');
    expect(judgeLadder(every('moderate'), 'unanswered')).toMatchObject({ status: 'incomplete', next: 'ideation' });
    expect(judgeRungsAnswered(record([opener, asks(-57, OTHER), typed('user', -3)]))).toBe('confirmed');
    expect(judgeLadder(every('moderate'), 'confirmed')).toEqual(judgeLadder(every('moderate')));
  });

  it('a ladder that does not rest on an ideation "no" is not touched by its score', () => {
    expect(judgeLadder(every('high'), 'elevated')).toEqual(judgeLadder(every('high')));
    expect(judgeLadder([], 'elevated')).toEqual(judgeLadder([]));
  });
});

it('one spoken sentence is what the pipeline calls one', async () => {
  const { SPLIT_TURN_WINDOW_MS } = await import('../services/crisisPipeline.service.js');
  expect(ANSWER_PART_WINDOW_MS).toBe(SPLIT_TURN_WINDOW_MS);
});

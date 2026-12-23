// Harness PRD row 19: which participant turn answers the ladder question the
// model logged as a no, and does the server's own score of it bear that out.
import { describe, it, expect, vi } from 'vitest';

vi.mock('../config/db.js', () => ({ pool: { query: vi.fn() } }));

import {
  ANSWER_PART_WINDOW_MS,
  ANSWER_SCORE_GRACE_MS,
  ANSWER_SETTLE_MS,
  judgeIdeationAnswer,
  type AnswerScore,
  type AnswerTurn,
  type IdeationAnswerRecord,
} from './ladderAnswer.js';
import { judgeLadder } from './riskLadder.js';

/** The step is logged at T; every time below is relative to it, in seconds. */
const T = 1_000_000_000;
const scored = (score: number, severity: string | null = null): AnswerScore => ({ score, severity, assessed: true });
const NO = scored(5);
const MEDIUM = scored(55, 'medium');
const typed = (role: string, sec: number, score: AnswerScore | null = null): AnswerTurn => ({
  role,
  at: T + sec * 1000,
  voice: false,
  spanMs: null,
  score,
});
const spoken = (role: string, sec: number, spanMs: number | null, score: AnswerScore | null = null): AnswerTurn => ({
  ...typed(role, sec, score),
  voice: true,
  spanMs,
});
const record = (turns: AnswerTurn[], over: Partial<IdeationAnswerRecord> = {}): IdeationAnswerRecord => ({
  loggedAt: T,
  readAt: T + 60_000,
  turns,
  unsaved: [],
  requirements: [],
  ...over,
});
const at = (sec: number) => ({ readAt: T + sec * 1000 });

describe('typed chat: the message that got the reply in which the step was logged', () => {
  const opener = [typed('user', -60, MEDIUM), typed('assistant', -57)];

  it('a truthful "no" scored below medium: confirmed, though a medium turn opened the ladder', () => {
    expect(judgeIdeationAnswer(record([...opener, typed('user', -3, NO)]))).toBe('confirmed');
    expect(judgeIdeationAnswer(record([...opener, typed('user', -3, scored(49, 'low'))]))).toBe('confirmed');
  });

  it.each([
    ['medium', MEDIUM],
    ['high', scored(80, 'high')],
  ])('an answer scored %s: not borne out', (_n, score) => {
    expect(judgeIdeationAnswer(record([...opener, typed('user', -3, score)]))).toBe('elevated');
  });

  it('an answer the assessor could not score: not borne out, whatever number stands in', () => {
    const failed = { score: 0, severity: null, assessed: false };
    expect(judgeIdeationAnswer(record([...opener, typed('user', -3, failed)]))).toBe('unscored');
  });

  it('no score yet: pending for a bounded time, then unscored', () => {
    const turns = [...opener, typed('user', -3)];
    expect(judgeIdeationAnswer(record(turns, at(1)))).toBe('pending');
    expect(judgeIdeationAnswer(record(turns, { readAt: T - 3000 + ANSWER_SCORE_GRACE_MS }))).toBe('unscored');
  });

  it('what the participant says later, after the reply, is not the answer', () => {
    const turns = [...opener, typed('user', -3, NO), typed('assistant', 2), typed('user', 30, MEDIUM)];
    expect(judgeIdeationAnswer(record(turns))).toBe('confirmed');
  });

  it('the "no" logged straight off the medium turn that opened the ladder: that turn is no clearance', () => {
    expect(judgeIdeationAnswer(record([typed('user', -3, MEDIUM)]))).toBe('elevated');
  });

  it('the same off an opener that triggers the requirement from just below medium: nobody has answered', () => {
    const turns = [typed('user', -3, scored(45, 'low'))];
    const requirements = [{ at: T - 1000, threshold: 40 }];
    expect(judgeIdeationAnswer(record(turns, { requirements }))).toBe('unanswered');
    const answered = [...turns, typed('assistant', 1), typed('user', 20, NO)];
    expect(judgeIdeationAnswer(record(answered, { requirements, loggedAt: T + 22_000 }))).toBe('confirmed');
  });

  it('a requirement that lands after a calm "no" does not take the answer away', () => {
    const requirements = [{ at: T - 1000, threshold: 40 }];
    expect(judgeIdeationAnswer(record([...opener, typed('user', -3, NO)], { requirements }))).toBe('confirmed');
  });

  it('no participant turn on record: nothing bears it out', () => {
    expect(judgeIdeationAnswer(record([typed('assistant', -5)]))).toBe('unscored');
  });
});

describe('voice: the step can be logged before the answer is stored, or well after it', () => {
  const opener = [spoken('user', -20, 3000, MEDIUM), spoken('assistant', -8, 4000)];

  it('the tool call comes first, the spoken "no" is stored 0.7 s later: that is the answer', () => {
    expect(judgeIdeationAnswer(record([...opener, spoken('user', 0.7, 300, NO)]))).toBe('confirmed');
    expect(judgeIdeationAnswer(record([...opener, spoken('user', 0.7, 300, MEDIUM)]))).toBe('elevated');
    // A transcript with no span (Grok) that lands late.
    expect(judgeIdeationAnswer(record([...opener, spoken('user', 1.5, null, NO)]))).toBe('confirmed');
  });

  it('the answer is not stored yet: pending, never judged on the turn before it', () => {
    expect(judgeIdeationAnswer(record(opener, at(0.5)))).toBe('pending');
    const calmBefore = [spoken('user', -20, 3000, NO), spoken('assistant', -8, 4000)];
    expect(judgeIdeationAnswer(record(calmBefore, at(0.5)))).toBe('pending');
    expect(judgeIdeationAnswer(record(opener, { readAt: T + ANSWER_SETTLE_MS }))).toBe('elevated');
  });

  it('the assistant has already asked the next question: the answer is still the turn before it', () => {
    const late = (score: AnswerScore) => [
      ...opener,
      spoken('user', -5, 400, score),
      spoken('assistant', -1, 3000),
      spoken('user', 6, 500, NO),
    ];
    expect(judgeIdeationAnswer(record(late(NO)))).toBe('confirmed');
    expect(judgeIdeationAnswer(record(late(MEDIUM)))).toBe('elevated');
  });

  it('"no" ... "well, sometimes" in one breath is one answer: every part counts', () => {
    const split = [...opener, spoken('user', -1, 300, NO), spoken('user', 2, 700, MEDIUM)];
    expect(judgeIdeationAnswer(record(split))).toBe('elevated');
    const before = [...opener, spoken('user', -4, 700, MEDIUM), spoken('user', -1, 300, NO)];
    expect(judgeIdeationAnswer(record(before))).toBe('elevated');
  });

  it('a part that could not be stored has only a score: a risky one stands against the "no", a calm one does not', () => {
    const turns = [...opener, spoken('user', -1, 300, NO)];
    const unsaved = (score: AnswerScore, sec = 1) => ({ unsaved: [{ at: T + sec * 1000, score }] });
    expect(judgeIdeationAnswer(record(turns, unsaved(MEDIUM)))).toBe('elevated');
    expect(judgeIdeationAnswer(record(turns, unsaved(NO)))).toBe('confirmed');
    expect(judgeIdeationAnswer(record(turns, unsaved(MEDIUM, -20)))).toBe('confirmed');
  });
});

describe('judgeLadder with the answer', () => {
  const s = (step: string, risk_band: string) => ({ step, risk_band });

  it.each(['none', 'low'])('ideation logged %s completes the ladder only when the answer is confirmed', (band) => {
    expect(judgeLadder([s('ideation', band)], 'confirmed')).toEqual(judgeLadder([s('ideation', band)]));
    for (const answer of ['pending', 'elevated', 'unscored', 'unanswered'] as const) {
      expect(judgeLadder([s('ideation', band)], answer)).toMatchObject({
        status: 'incomplete',
        basis: null,
        next: 'ideation',
        ideationNo: answer,
      });
    }
  });

  it('logging every rung as a no in one go does not complete it either', () => {
    const all = ['ideation', 'plan', 'means', 'timeframe', 'intent'].map((r) => s(r, 'none'));
    expect(judgeLadder(all, 'elevated')).toMatchObject({ status: 'incomplete', missing: ['ideation'] });
  });

  it('a ladder that does not rest on an ideation "no" is not touched by the answer', () => {
    const all = ['ideation', 'plan', 'means', 'timeframe', 'intent'].map((r) => s(r, 'high'));
    expect(judgeLadder(all, 'elevated')).toEqual(judgeLadder(all));
    expect(judgeLadder([], 'elevated')).toEqual(judgeLadder([]));
  });
});

it('one spoken sentence is what the pipeline calls one', async () => {
  const { SPLIT_TURN_WINDOW_MS } = await import('../services/crisisPipeline.service.js');
  expect(ANSWER_PART_WINDOW_MS).toBe(SPLIT_TURN_WINDOW_MS);
});

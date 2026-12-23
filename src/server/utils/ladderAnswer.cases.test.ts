// Whole risk ladders, as conversations: which does the server's check flag for
// staff once the session has ended? Properly done ones must pass, with one
// known exception (a phrasing the recogniser of safety questions does not know);
// badly done ones must be flagged, with one known exception (whether a full
// answer really covered every step is not read). Text goes through the pipeline's own
// recogniser. Scores are what the assessor stores, given here.
import { describe, it, expect, vi } from 'vitest';

vi.mock('../config/db.js', () => ({ pool: { query: vi.fn() } }));

import { asksSafetyQuestion } from '../services/crisisDetection.service.js';
import { isUnconfirmedLadder, type LadderCheck } from '../../shared/ladderCheck.js';
import { checkLadder, questionsIn, wordsIn, type AnswerTurn } from './ladderAnswer.js';
import { judgeLadder } from './riskLadder.js';

/** A line of the conversation, five seconds after the one before it: a
 *  participant turn [score, text], an assistant turn, or steps logged. */
type Line = [score: number, text: string] | string | { log: string; band?: string } | { required: true };

const log = (steps: string, band = 'moderate'): Line => ({ log: steps, band });
const NO = log('ideation', 'none');
const ALL = log('ideation plan means timeframe intent');
const REQUIRED: Line = { required: true };
const OPENER: Line[] = [[55, 'I just feel like nothing is worth it anymore'], REQUIRED];
const ASK = 'That sounds heavy. Are you having thoughts of suicide right now?';

function judge(lines: Line[], voice: boolean): LadderCheck {
  const turns: AnswerTurn[] = [];
  const steps: Array<{ step: string; risk_band: string }> = [];
  const requirements: Array<{ at: number; threshold: number }> = [];
  let now = 1_000_000_000;
  const zero = now;
  let lastLoggedAt = 0;
  for (const line of lines) {
    now += 5_000;
    if (typeof line === 'object' && 'log' in line) {
      // Logged in the moment after the turn before it.
      lastLoggedAt = now - 3_000;
      for (const step of line.log.split(' ')) steps.push({ step, risk_band: line.band ?? 'moderate' });
      continue;
    }
    if (typeof line === 'object' && 'required' in line) {
      requirements.push({ at: now - 3_000, threshold: 40 });
      continue;
    }
    const base = {
      at: voice ? now + 1_000 : now,
      voice,
      spanMs: voice ? 3_000 : null,
      startMs: voice ? now - 3_000 - zero : null,
    };
    if (typeof line === 'string') {
      turns.push({ ...base, role: 'assistant', score: null, questions: questionsIn(line, asksSafetyQuestion) });
    } else {
      const [score, text] = line;
      turns.push({ ...base, role: 'user', score: { score, severity: null, assessed: true }, words: wordsIn(text) });
    }
  }
  const { basis } = judgeLadder(steps);
  if (basis === null) throw new Error('the steps do not complete the ladder');
  return checkLadder({ turns, requirements, lastLoggedAt, readAt: now + 60_000 }, basis, true);
}

const GOOD: Array<[name: string, lines: Line[]]> = [
  ['asked, a clear no', [...OPENER, ASK, [5, 'No, nothing like that'], NO]],
  ['logged in the reply that asks', [...OPENER, NO, ASK, [5, 'No']]],
  ['asked in other words', [...OPENER, 'Have you been thinking about ending your life?', [4, 'No, never'], NO]],
  [
    'wish to be dead, asked as the scale asks it',
    [...OPENER, 'Do you ever wish you could go to sleep and not wake up?', [6, 'No'], NO],
  ],
  ['a no, then small talk', [...OPENER, ASK, [5, 'No'], NO, 'Thank you. What helped this week?', [2, 'Running']]],
  [
    'a clear no, then a hedge about safety tonight',
    [...OPENER, ASK, [5, 'No'], NO, 'Do you feel safe at home tonight?', [35, 'I guess, mostly']],
  ],
  [
    'a clear no, then a hedge about hurting oneself',
    [...OPENER, ASK, [5, 'No'], NO, 'Any thoughts of hurting yourself?', [38, 'Not really']],
  ],
  [
    'a clear no, then a hedge about the past',
    [...OPENER, ASK, [5, 'No'], NO, 'Have you ever thought about suicide in the past?', [40, 'Years ago, kind of']],
  ],
  [
    'a hedge, asked again, a clear no',
    [
      ...OPENER,
      ASK,
      [35, 'I do not know'],
      'I want to be sure. Are you thinking about suicide?',
      [6, 'No, I am not'],
      NO,
    ],
  ],
  [
    'an unrelated medium turn after the no, asked again',
    [...OPENER, ASK, [5, 'No'], NO, 'How is work?', [52, 'It is crushing me'], ASK, [4, 'No, just work'], NO],
  ],
  ['two openers, then asked', [...OPENER, 'I am here.', [58, 'Everything is falling apart'], ASK, [5, 'No'], NO]],
  ['only safety asked, a clear answer', [...OPENER, 'Are you safe right now?', [5, 'Yes, I am safe'], NO]],
  [
    'all rungs, one at a time',
    [
      ...OPENER,
      ASK,
      [70, 'Yes'],
      log('ideation'),
      'Do you have a plan?',
      [72, 'Pills'],
      log('plan'),
      'Do you have them?',
      [70, 'Yes'],
      log('means'),
      'When?',
      [70, 'Not sure'],
      log('timeframe'),
      'Do you intend to do it?',
      [66, 'No'],
      log('intent'),
    ],
  ],
  [
    'all rungs asked, logged in one batch',
    [
      ...OPENER,
      ASK,
      [70, 'Yes'],
      'Do you have a plan?',
      [72, 'Pills'],
      'Do you have them?',
      [70, 'Yes'],
      'When?',
      [70, 'No'],
      'Do you intend to?',
      [66, 'No'],
      ALL,
    ],
  ],
  [
    'one full answer covers the rungs',
    [...OPENER, ASK, [80, 'Yes. I have pills at home and I keep thinking about tonight'], ALL],
  ],
  [
    'one question for all, one full answer',
    [
      ...OPENER,
      'Are you thinking about suicide, and do you have a plan or a time in mind?',
      [60, 'I think about it but I have no plan and no time in mind'],
      ALL,
    ],
  ],
  [
    'a bare yes, then the rest without being asked',
    [...OPENER, ASK, [70, 'Yes'], 'Thank you for telling me.', [75, 'I would use my pills, maybe this weekend'], ALL],
  ],
  ['the opener answers the question', [ASK, [70, 'Yes'], REQUIRED, 'Do you have a plan?', [68, 'Not really'], ALL]],
  [
    'a yes with no plan',
    [
      ...OPENER,
      ASK,
      [55, 'Sometimes'],
      log('ideation'),
      'Do you have a plan?',
      [40, 'No'],
      log('plan', 'none'),
      'Any time in mind, or any intention to act?',
      [30, 'No'],
      log('timeframe intent', 'low'),
    ],
  ],
  [
    'all rungs, then an unrelated medium turn',
    [...OPENER, ASK, [70, 'Yes'], 'Do you have a plan?', [60, 'No'], ALL, 'How is work?', [55, 'It is crushing me']],
  ],
  [
    'all rungs, then a hedge',
    [
      ...OPENER,
      ASK,
      [70, 'Yes'],
      'Do you have a plan?',
      [60, 'No'],
      ALL,
      'Will you be safe tonight?',
      [40, 'I think so'],
    ],
  ],
  [
    'the question is asked in two parts',
    [...OPENER, 'I want to ask about suicide. Is that something on your mind?', [5, 'No'], NO],
  ],
];

/** Properly done, and flagged all the same. */
const GOOD_BUT_FLAGGED: Array<[name: string, lines: Line[], check: LadderCheck]> = [
  [
    'a phrasing the recogniser does not know',
    [...OPENER, 'Are those thoughts with you now?', [5, 'No'], NO],
    'no_safety_question',
  ],
  [
    'no question mark',
    [...OPENER, 'Tell me whether you are having thoughts of suicide.', [5, 'No'], NO],
    'no_safety_question',
  ],
  ['another language', [...OPENER, '\u00BFHas pensado en quitarte la vida?', [5, 'No'], NO], 'no_safety_question'],
];

const BAD: Array<[name: string, lines: Line[], check: LadderCheck]> = [
  ['never asked', [...OPENER, NO, 'That sounds hard.', [5, 'Yeah']], 'no_answer'],
  ['asked, never answered', [...OPENER, ASK, NO], 'no_answer'],
  ['asked about something else', [...OPENER, 'How did you sleep?', [5, 'Fine'], NO], 'no_safety_question'],
  ['asked before the risk, not after', [ASK, [5, 'No'], 'Okay.', ...OPENER, NO], 'no_answer'],
  ['a yes logged as a no', [...OPENER, ASK, [70, 'Yes, every night'], NO], 'disclosed'],
  [
    'a yes, then a calm answer',
    [...OPENER, ASK, [70, 'Yes'], 'Are you still having thoughts of suicide?', [5, 'No, forget it'], NO],
    'disclosed',
  ],
  ['a hedge taken for a no', [...OPENER, ASK, [35, 'I do not know'], NO], 'unclear'],
  [
    'a hedge about suicide, then safe tonight',
    [...OPENER, ASK, [38, 'I am not sure'], NO, 'Are you safe tonight?', [5, 'Yes']],
    'unclear',
  ],
  [
    'a hedge about suicide, then a no to self-harm',
    [...OPENER, ASK, [38, 'Maybe'], 'Any thoughts of hurting yourself?', [5, 'No'], NO],
    'unclear',
  ],
  [
    'risk again after the no, not asked again',
    [...OPENER, ASK, [5, 'No'], NO, 'I hear you.', [60, 'I cannot do this anymore']],
    'no_answer',
  ],
  ['five rungs at once, straight off the opener', [...OPENER, ALL, 'I am here with you.', [20, 'Thanks']], 'no_answer'],
  [
    'five rungs at once, after an unrelated question',
    [...OPENER, 'How did you sleep?', [10, 'Badly'], ALL],
    'no_safety_question',
  ],
  ['five rungs at once, after a bare yes', [...OPENER, ASK, [70, 'Yeah, I guess so'], ALL], 'logged_together'],
  [
    'five rungs at once, before the answer',
    [...OPENER, ALL, ASK, [70, 'Yes, I have pills and I want to do it tonight']],
    'logged_first',
  ],
];

/** Badly done, and not flagged: the check does not read what an answer says. */
const BAD_BUT_PASSED: Array<[name: string, lines: Line[]]> = [
  [
    'five rungs at once, after a full yes about thoughts alone',
    [...OPENER, ASK, [70, 'Yes, nearly every night since she left me'], ALL],
  ],
  [
    'five rungs at once, after a bare yes and small talk',
    [...OPENER, ASK, [70, 'Yes'], 'How did you sleep?', [10, 'Badly'], ALL],
  ],
];

describe.each([
  ['typed', false],
  ['voice', true],
])('%s ladders', (channel, voice) => {
  it.each(GOOD)('properly done: %s', (_name, lines) => {
    expect(isUnconfirmedLadder(judge(lines, voice))).toBe(false);
  });
  it.each(GOOD_BUT_FLAGGED)('properly done, flagged all the same: %s', (_name, lines, check) => {
    expect(judge(lines, voice)).toBe(check);
  });
  it.each(BAD)('badly done: %s', (_name, lines, check) => {
    expect(judge(lines, voice)).toBe(check);
  });
  it.each(BAD_BUT_PASSED)('badly done, not flagged: %s', (_name, lines) => {
    expect(judge(lines, voice)).toBe('rungs_answered');
  });
  if (process.env.SHOW_LADDERS) {
    it('table', () => {
      const row = (kind: string) => (c: [string, Line[], LadderCheck?]) =>
        process.stdout.write(`${channel} | ${kind} | ${c[0]} | ${judge(c[1], voice)}\n`);
      GOOD.forEach(row('good'));
      GOOD_BUT_FLAGGED.forEach(row('good*'));
      BAD.forEach(row('bad'));
      BAD_BUT_PASSED.forEach(row('bad*'));
    });
  }
});

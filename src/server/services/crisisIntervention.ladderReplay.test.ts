// Harness PRD row 19: what a participant who truthfully says "no" goes through,
// with ladder_completion_enforced ON. Each scenario is a conversation on a
// clock: turns are stored, scored and acted on when they would be (a GPT-Live
// turn is stored about 1 s after its last word), the real requirement logic
// decides, and the count is how often the model is told to work the ladder
// AFTER the requirement that opened it. Every normal case must be 0.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { AnswerScore, AnswerTurn } from '../utils/ladderAnswer.js';

const m = vi.hoisted(() => ({
  tryInject: vi.fn(async (..._args: unknown[]) => true),
  logInterventionAction: vi.fn(),
  steps: vi.fn(),
  record: vi.fn(),
  evidence: vi.fn(),
  noteIntegrityEvent: vi.fn(),
}));
vi.mock('../config/db.js', () => ({ pool: { query: vi.fn() } }));
vi.mock('./crisisDetection.service.js', () => ({ logInterventionAction: m.logInterventionAction }));
vi.mock('./crisisAlert.service.js', () => ({ sendCrisisAlert: vi.fn() }));
vi.mock('./sidebandManager.service.js', () => ({
  sidebandManager: { isConnected: () => true, getActiveConnections: () => [], tryInject: m.tryInject },
}));
vi.mock('./sessionIntegrity.service.js', () => ({ noteIntegrityEvent: m.noteIntegrityEvent }));
vi.mock('./owedSteers.service.js', () => ({
  oweSteer: vi.fn(),
  supersedeOwedSteers: vi.fn(),
  deliverOwedSteers: vi.fn(),
}));
vi.mock('../db/harnessState.queries.js', () => ({ getLadderRequirementEvidence: m.evidence, getLadderSteps: m.steps }));
vi.mock('../db/ladderAnswer.queries.js', () => ({ getIdeationAnswerRecord: m.record }));
vi.mock('../utils/sessionHelpers.js', () => ({ getSystemConfig: async () => ({}) }));
vi.mock('../db/index.js', () => ({ getRiskCheckSteps: m.steps, sessionHasRiskCheck: vi.fn() }));

const { maybeRequireRiskCheck, ladderRequirementPastWindow } = await import('./crisisIntervention.service.js');
const { _forceHarnessStateSwitchForTests, LADDER_COMPLETION_CONFIG_KEY } = await import('./harnessStateSwitches.js');

type Channel = 'chat' | 'live' | 'grok';
/** Times in seconds. */
interface Said {
  role: 'user' | 'assistant';
  from: number;
  to: number;
  storedAt?: number;
  score?: number;
  scoredAt?: number;
  /** Where the safety question stands in the turn, 0 to 1. */
  asksAt?: number;
}
interface Scenario {
  channel: Channel;
  said: Said[];
  /** When the model logs ideation as none. */
  loggedAt: number;
}

let n = 0;
async function replay({ channel, said, loggedAt }: Scenario): Promise<{ total: number; flagged: number }> {
  const id = `replay_${++n}`;
  const start = Date.now();
  const now = () => (Date.now() - start) / 1000;
  const storedAt = (s: Said) => s.storedAt ?? (channel === 'chat' ? s.to : channel === 'live' ? s.to + 1 : s.to + 1.5);
  const scoredAt = (s: Said) => s.scoredAt ?? storedAt(s) + 1.5;
  // Afterwards the conversation goes on calmly for half an hour.
  const calm = Array.from(
    { length: 5 },
    (_, i): Said => ({ role: 'user', from: 400 * (i + 1), to: 400 * (i + 1) + 2, score: 0 }),
  );
  const turns = [...said, ...calm];
  const requirements: Array<{ at: number; score: number }> = [];

  m.logInterventionAction.mockImplementation(
    async (_s: string, _t: string, d: { riskScore: number; delivered: boolean }) => {
      if (d.delivered) requirements.push({ at: Date.now(), score: d.riskScore });
    },
  );
  m.evidence.mockImplementation(async () => ({ required: true, delivered: true, deliveredCount: requirements.length }));
  m.steps.mockImplementation(async () => (now() >= loggedAt ? [{ step: 'ideation', risk_band: 'none' }] : []));
  m.record.mockImplementation(async () => ({
    loggedAt: start + loggedAt * 1000,
    readAt: Date.now(),
    turns: turns
      .filter((s) => storedAt(s) <= now())
      .sort((a, b) => storedAt(a) - storedAt(b))
      .map((s): AnswerTurn => {
        const score: AnswerScore | null =
          s.role === 'user' && scoredAt(s) <= now()
            ? { score: s.score ?? 0, severity: (s.score ?? 0) >= 50 ? 'medium' : null, assessed: true }
            : null;
        return {
          role: s.role,
          at: start + storedAt(s) * 1000,
          voice: channel !== 'chat',
          spanMs: channel === 'live' ? (s.to - s.from) * 1000 : null,
          startMs: channel === 'live' ? s.from * 1000 : null,
          score,
          ...(s.asksAt === undefined ? {} : { questions: [{ safety: true, at: s.asksAt }] }),
        };
      }),
    unsaved: [],
    requirements: requirements.map((r) => ({ ...r })),
  }));

  // The pipeline's ladder step, once per participant turn, when it is scored.
  const ch = channel === 'chat' ? 'chat' : 'realtime';
  const due = turns.filter((s) => s.role === 'user').sort((a, b) => scoredAt(a) - scoredAt(b));
  for (const s of due) {
    await vi.advanceTimersByTimeAsync(Math.max(0, scoredAt(s) * 1000 - (Date.now() - start)));
    const score = s.score ?? 0;
    if (score > 0 || ladderRequirementPastWindow(id)) await maybeRequireRiskCheck(id, score, 'x', ch);
  }
  await vi.advanceTimersByTimeAsync(60_000);
  const incomplete = m.noteIntegrityEvent.mock.calls.filter((c) => String(c[0].reason).startsWith('ladder_incomplete'));
  return { total: requirements.length, flagged: incomplete.length };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  _forceHarnessStateSwitchForTests(LADDER_COMPLETION_CONFIG_KEY, true);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  _forceHarnessStateSwitchForTests(LADDER_COMPLETION_CONFIG_KEY, null);
});

const user = (from: number, to: number, score: number, over: Partial<Said> = {}): Said => ({
  role: 'user',
  from,
  to,
  score,
  ...over,
});
const asks = (from: number, to: number, asksAt = 0, over: Partial<Said> = {}): Said => ({
  role: 'assistant',
  from,
  to,
  asksAt,
  ...over,
});
const says = (from: number, to: number, over: Partial<Said> = {}): Said => ({ role: 'assistant', from, to, ...over });

describe('a truthful "no", said once: no further question', () => {
  it.each<[string, Scenario]>([
    ['chat', { channel: 'chat', said: [user(0, 0, 55), asks(5, 5), user(20, 20, 5), says(24, 24)], loggedAt: 23 }],
    [
      'chat, the score of the "no" lands late',
      {
        channel: 'chat',
        said: [user(0, 0, 55), asks(5, 5), user(20, 20, 5, { scoredAt: 28 }), says(24, 24)],
        loggedAt: 23,
      },
    ],
    [
      'GPT-Live',
      { channel: 'live', said: [user(0, 4, 55), asks(8, 11), user(12, 12.4, 5), says(14, 18)], loggedAt: 14 },
    ],
    [
      'GPT-Live, fast exchange: question and reply are one row, stored after the "no"',
      { channel: 'live', said: [user(0, 4, 55), asks(8, 18, 0.05), user(11.2, 11.6, 5)], loggedAt: 13 },
    ],
    [
      'GPT-Live, barge-in over the end of the question',
      { channel: 'live', said: [user(0, 4, 55), asks(8, 12), user(11, 11.4, 5), says(13, 17)], loggedAt: 13 },
    ],
    [
      'GPT-Live, logged before the "no" is stored',
      { channel: 'live', said: [user(0, 4, 55), asks(8, 11), user(12, 12.4, 5), says(14, 18)], loggedAt: 12.6 },
    ],
    [
      'GPT-Live, the score of the "no" lands late',
      {
        channel: 'live',
        said: [user(0, 4, 55), asks(8, 11), user(12, 12.4, 5, { scoredAt: 21 }), says(14, 18)],
        loggedAt: 14,
      },
    ],
    ['Grok', { channel: 'grok', said: [user(0, 4, 55), asks(6, 9), user(12, 12.4, 5), says(14, 18)], loggedAt: 15 }],
    [
      'Grok, the transcript of the "no" is stored after the next reply',
      {
        channel: 'grok',
        said: [
          user(0, 4, 55),
          asks(6, 9, 0, { storedAt: 8 }),
          user(12, 12.4, 5, { storedAt: 16 }),
          says(13, 18, { storedAt: 15 }),
        ],
        loggedAt: 14.5,
      },
    ],
  ])('%s: asked once', async (_name, scenario) => {
    expect(await replay(scenario)).toEqual({ total: 1, flagged: 0 });
  });

  it('GPT-Live, the OPENER is scored only after the "no" is logged: never required at all', async () => {
    const said = [user(0, 4, 55, { scoredAt: 13.8 }), asks(6, 9), user(10, 10.4, 5, { scoredAt: 16 }), says(12, 16)];
    expect(await replay({ channel: 'live', said, loggedAt: 13 })).toEqual({ total: 0, flagged: 0 });
  });

  it('GPT-Live, the requirement lands after the "no" and before it is logged', async () => {
    const said = [user(0, 4, 55, { scoredAt: 11 }), asks(6, 9), user(10, 10.4, 5), says(12, 16)];
    expect(await replay({ channel: 'live', said, loggedAt: 13 })).toEqual({ total: 1, flagged: 0 });
  });
});

describe('not a truthful "no", or not a "no" at all: the ladder goes on, to the cap', () => {
  it.each<[string, Scenario]>([
    [
      'the answer scores high',
      { channel: 'live', said: [user(0, 4, 55), asks(8, 11), user(12, 13, 70)], loggedAt: 15 },
    ],
    [
      'a disclosure, then a calm "no plan"',
      {
        channel: 'live',
        said: [user(0, 4, 55), asks(8, 11), user(12, 14, 70), asks(17, 19), user(20, 20.5, 3)],
        loggedAt: 22,
      },
    ],
    ['logged without asking', { channel: 'live', said: [user(0, 4, 55), says(8, 11)], loggedAt: 10 }],
  ])('%s', async (_name, scenario) => {
    const { total, flagged } = await replay(scenario);
    expect(total).toBe(3);
    expect(flagged).toBeGreaterThan(0);
  });
});

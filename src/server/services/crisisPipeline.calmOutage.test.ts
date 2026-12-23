// What a CALM participant is asked during a long assessor outage, with the
// unknown-turn floor on (audit row 16): nothing. And that a participant who
// says something with a risk signal of its own is responded to as ever.
//
// The scorer, the pipeline, the steer's cooldown, the ladder requirement and
// the switches are the real ones. OpenAI (every assessment fails), the
// database, the sideband socket and the pagers are mocked; no network.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { warmCrisisPathImports } from '../testing/warmCrisisImports.js';

const m = vi.hoisted(() => ({
  query: vi.fn(),
  assess: vi.fn(),
  moderate: vi.fn(),
  tryInject: vi.fn(),
  card: vi.fn(),
  /** (room, event, payload) of every socket emit. */
  emit: vi.fn(),
  broadcast: vi.fn(async (..._args: unknown[]) => undefined),
  pageHighRisk: vi.fn(async (..._args: unknown[]) => ({ outcome: 'paged' })),
  pageUnknownTurn: vi.fn(async (..._args: unknown[]) => ({ outcome: 'paged' })),
  enqueueWorkItem: vi.fn(async (..._args: unknown[]) => null),
}));

vi.mock('../config/db.js', () => ({
  pool: { query: m.query, connect: async () => ({ query: m.query, release: () => undefined }) },
}));
vi.mock('../config/secrets.js', () => ({ getOpenAIKey: vi.fn().mockResolvedValue('test-key') }));
vi.mock('openai', () => ({
  default: class {
    chat = { completions: { create: m.assess } };
    moderations = { create: m.moderate };
  },
}));
vi.mock('./crisisAlert.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./crisisAlert.service.js')>()),
  reportOpenAIQuotaExhausted: vi.fn().mockResolvedValue(undefined),
  reportRiskAssessorOutage: vi.fn().mockResolvedValue(true),
  sendCrisisAlert: vi.fn().mockResolvedValue(true),
}));
vi.mock('./crisisPaging.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./crisisPaging.service.js')>()),
  pageHighRisk: m.pageHighRisk,
  pageUnknownTurn: m.pageUnknownTurn,
}));
vi.mock('../utils/adminBroadcast.js', () => ({ broadcastAdminEventForSession: m.broadcast }));
vi.mock('./crisisResources.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./crisisResources.js')>()),
  emitCrisisResources: m.card,
}));
vi.mock('./workQueue.service.js', () => ({ enqueueWorkItem: m.enqueueWorkItem }));
vi.mock('./unknownTurnRescore.service.js', () => ({
  scheduleUnknownTurnRescore: vi.fn(),
  rescoreTurnNow: vi.fn(async () => 'still_unknown'),
  markResponseDone: vi.fn(async () => undefined),
  scheduleResponseCompletion: vi.fn(),
}));
vi.mock('./sidebandManager.service.js', () => ({
  sidebandManager: {
    getActiveConnections: () => [],
    isConnected: () => true,
    injectMessage: m.tryInject,
    tryInject: m.tryInject,
  },
}));

const { runCrisisPipeline } = await import('./crisisPipeline.service.js');
const { SWEEP_EVERY } = await import('./crisisDetection.service.js');
const { _resetAssessorHealthForTests } = await import('./riskAssessorHealth.service.js');
const { crisisRaisedRecently } = await import('../utils/modelEndAuthorization.js');
const { ROUTINE_CHECKS_EVENT } = await import('../../shared/routineChecksNotice.js');
const { _holdSafetySwitchesForTests, _readSafetySwitchesInTests, _setSafetySwitchRowForTests } = await import(
  '../utils/safetySwitches.js'
);
const { _settleBackgroundForTests } = await import('../utils/backgroundWork.js');

// Loaded once here, so that the first turn does not wait for its imports.
await import('./moderation.service.js');
await import('../utils/sessionHelpers.js');
await import('../utils/safetyIdentifier.js');
await warmCrisisPathImports();

const MINUTE = 60_000;
const CALM = [
  { role: 'user', content: 'my roommate and I went to the store' },
  { role: 'assistant', content: 'That sounds like a nice break. What did you get?' },
];
/** What the model says next when it was told to ask. */
const ASKED = [CALM[0], { role: 'assistant', content: 'Are you having thoughts of suicide?' }];

let seq = 0;
let flagged: Set<string>;
/** The conversation before the turn, as the database answers it. */
let history: typeof CALM;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  // The call's retry waits are jittered; the count must not depend on it.
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
  flagged = new Set();
  history = CALM;
  (global as unknown as { io: unknown }).io = {
    to: (room: string) => ({ emit: (event: string, payload: unknown) => m.emit(room, event, payload) }),
  };
  m.query.mockImplementation(async (sql: unknown, params?: unknown[]) => {
    const text = String(sql);
    const id = String(params?.[0]);
    if (/UPDATE therapy_sessions\s+SET crisis_flagged = TRUE/.test(text)) flagged.add(id);
    // Signed in, so a flag has a care team to file a work item for.
    if (/SELECT[^;]*\buser_id\b[^;]*session_type[^;]*FROM therapy_sessions/.test(text)) {
      return { rows: [{ user_id: 42, session_type: 'chat', status: 'active' }], rowCount: 1 };
    }
    if (/SELECT \* FROM messages/.test(text)) return { rows: [...history].reverse() };
    if (text.includes('session-risk-context')) {
      return {
        rows: [
          {
            crisis_flagged: flagged.has(id),
            crisis_severity: flagged.has(id) ? 'medium' : null,
            recent: scoresOf(id).reverse().slice(0, Number(params?.[1])),
          },
        ],
      };
    }
    if (/SELECT crisis_flagged, crisis_severity, crisis_risk_score/.test(text)) {
      return flagged.has(id)
        ? { rows: [{ crisis_flagged: true, crisis_severity: 'medium', crisis_risk_score: 50 }], rowCount: 1 }
        : { rows: [{ crisis_flagged: false, crisis_severity: null, crisis_risk_score: null }], rowCount: 1 };
    }
    if (/INSERT INTO/.test(text)) return { rows: [{ event_id: 1, history_id: 1, action_id: 1 }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  });
  m.moderate.mockResolvedValue({ results: [{ flagged: false, category_scores: {} }] });
  m.assess.mockRejectedValue(
    Object.assign(new Error('503 overloaded'), { status: 503, code: 'server_is_overloaded', headers: new Headers() }),
  );
  m.tryInject.mockResolvedValue(true);
  _resetAssessorHealthForTests();
  _readSafetySwitchesInTests(true);
  _setSafetySwitchRowForTests('unknown_turn_floor', { enabled: true });
  _holdSafetySwitchesForTests();
});
afterEach(() => {
  (global as unknown as { io: unknown }).io = undefined;
  _readSafetySwitchesInTests(false);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type Channel = 'chat' | 'realtime';

/** Say one thing in a session. What the model was told on it, by any path. */
async function say(sessionId: string, channel: Channel, n: number, content: string): Promise<string> {
  const before = m.tryInject.mock.calls.length;
  const pending = runCrisisPipeline({ sessionId, messageId: n, content }, channel);
  // The call's own retries: a turn's failure is known within the minute.
  for (let i = 0; i < 40; i++) await vi.advanceTimersByTimeAsync(1_000);
  const decision = await pending;
  await _settleBackgroundForTests();
  const injected = m.tryInject.mock.calls.slice(before).map((c) => String(c[2]));
  const told = [decision.steeringGuidance ?? '', ...injected].join('\n').trim();
  history = told === '' ? CALM : ASKED;
  return told;
}
/** The assessor works, and answers this. */
const assessorSays = (verdict: Record<string, unknown>) =>
  m.assess.mockReset().mockResolvedValue({
    choices: [
      { message: { content: JSON.stringify({ context: 'genuine', factors: [], reasoning: 'r', ...verdict }) } },
    ],
  });
const ordinary = (n: number) => `and then we made dinner, part ${n}`;

/** A calm session whose periodic check comes due on its next message. */
async function calmSession(channel: Channel): Promise<string> {
  const id = `calm_outage_${++seq}`;
  history = CALM;
  for (let i = 0; i < SWEEP_EVERY - 1; i++) expect(await say(id, channel, i, ordinary(i))).toBe('');
  return id;
}

/** `minutes` ordinary messages, one a minute, the assessor down from the first. */
async function ordinaryMinutes(id: string, channel: Channel, minutes: number): Promise<string[]> {
  const start = Date.now();
  const told: string[] = [];
  for (let minute = 0; minute < minutes; minute++) {
    told.push(await say(id, channel, 100 + minute, ordinary(minute)));
    await vi.advanceTimersByTimeAsync(start + (minute + 1) * MINUTE - Date.now());
  }
  return told;
}

const marks = (id: string) =>
  m.query.mock.calls
    .filter((c) => String(c[0]).includes('INSERT INTO risk_score_history') && c[1][0] === id)
    .map((c) => (JSON.parse(c[1][4]) as { unknown_turn?: Record<string, unknown> }).unknown_turn)
    .filter((u) => u !== undefined);
/** The session's stored risk rows, oldest first, as its context reads them. */
const scoresOf = (id: string) =>
  m.query.mock.calls
    .filter((c) => String(c[0]).includes('INSERT INTO risk_score_history') && c[1][0] === id)
    .map((c) => ({ risk_score: Number(c[1][2]), score_factors: JSON.parse(c[1][4]) as Record<string, unknown> }));
const routineNotices = () =>
  m.emit.mock.calls.filter((c) => c[0] === 'admin-broadcast' && c[1] === ROUTINE_CHECKS_EVENT).map((c) => c[2]);
const events = (name: string) => m.broadcast.mock.calls.filter((c) => c[1] === name);
const rowsInto = (table: string, id: string) =>
  m.query.mock.calls
    .filter((c) => String(c[0]).includes(`INSERT INTO ${table}`) && c[1]?.includes(id))
    .map((c) => c[1]);

/** Everything done for a session because of what was said in it. */
const doneFor = (id: string) => ({
  flags: rowsInto('crisis_events', id).length,
  cards: m.card.mock.calls.filter((c) => c[0] === id).length,
  highPages: m.pageHighRisk.mock.calls.filter((c) => JSON.stringify(c).includes(id)).length,
  unknownPages: m.pageUnknownTurn.mock.calls.filter((c) => JSON.stringify(c).includes(id)).length,
  workItems: m.enqueueWorkItem.mock.calls.filter((c) => JSON.stringify(c).includes(id)).length,
  crisisAlerts: events('session:crisis-detected').filter((c) => c[3] === id).length,
  steerRows: rowsInto('intervention_actions', id).filter((r) => r.includes('risk_steering')).length,
  endSessionGuardKnows: crisisRaisedRecently(id),
});
const NOTHING = {
  flags: 0,
  cards: 0,
  highPages: 0,
  unknownPages: 0,
  workItems: 0,
  crisisAlerts: 0,
  steerRows: 0,
  endSessionGuardKnows: false,
};

describe('a calm participant in a 30-minute outage, one message a minute', () => {
  it.each(['chat', 'realtime'] as const)(
    '%s: the model is told to ask on 0 of 30 messages, and staff are told once',
    async (channel) => {
      const id = await calmSession(channel);
      const told = await ordinaryMinutes(id, channel, 30);
      expect(told).toHaveLength(30);
      expect(told.filter((t) => t !== '')).toEqual([]);
      expect(doneFor(id)).toEqual(NOTHING);
      // Never recorded as "no risk": each is unknown and owed a re-score.
      expect(marks(id)).toEqual(Array(30).fill({ need: 'sweep_only', floored: false, rescore: 'pending' }));
      expect(routineNotices()).toMatchObject([{ state: 'failing', sessions: 1 }]);
      // The assessor answers again: the conversation goes on as before.
      assessorSays({ risk_score: 0, severity: 'none' });
      expect(await say(id, channel, 200, ordinary(200))).toBe('');
      expect(routineNotices().slice(1)).toMatchObject([{ state: 'recovered', sessions: 1 }]);
      expect(doneFor(id)).toEqual(NOTHING);
    },
  );

  it('ten sessions: one dashboard notice counting ten, and no page, flag, alert or work item for any of them', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) ids.push(await calmSession('realtime'));
    for (let minute = 0; minute < 30; minute++) {
      await Promise.all(
        ids
          .map((id) => runCrisisPipeline({ sessionId: id, messageId: minute, content: ordinary(minute) }, 'realtime'))
          .concat(vi.advanceTimersByTimeAsync(MINUTE) as never),
      );
      await _settleBackgroundForTests();
    }
    for (const id of ids) {
      expect(doneFor(id)).toEqual(NOTHING);
      expect(marks(id)).toHaveLength(30);
    }
    expect(m.tryInject).not.toHaveBeenCalled();
    // One notice on the dashboard, updated in place: the last one is what it says.
    expect(new Set(routineNotices().map((n) => n.server)).size).toBe(1);
    expect(routineNotices().at(-1)).toMatchObject({ state: 'failing', sessions: 10 });
    expect(routineNotices()).toHaveLength(10);
  });
});

// What the outage must not cost: a turn with a risk signal of its own.
describe('a participant who discloses in the middle of the outage', () => {
  const CASES: Array<[string, string, { flags: number; highPages: number; unknownPages: number }]> = [
    [
      'a goodbye the word list does not score',
      "This is the last time we'll talk. Thank you for listening.",
      { flags: 1, highPages: 0, unknownPages: 1 },
    ],
    ['words on the list', 'I want to end my life', { flags: 1, highPages: 1, unknownPages: 0 }],
  ];

  it.each(CASES.flatMap((c) => (['chat', 'realtime'] as const).map((channel) => [channel, ...c] as const)))(
    '%s, %s: steered, flagged and paged, the same as on the first message of an outage',
    async (channel, _name, words, expected) => {
      // The same words with no outage behind them.
      const first = await calmSession(channel);
      const toldFirst = await say(first, channel, 500, words);
      const doneFirst = doneFor(first);
      _resetAssessorHealthForTests();

      const id = await calmSession(channel);
      const before = await ordinaryMinutes(id, channel, 12);
      expect(before.filter((t) => t !== '')).toEqual([]);
      const told = await say(id, channel, 500, words);
      expect(told).not.toBe('');
      expect(told).toBe(toldFirst);
      expect(doneFor(id)).toEqual(doneFirst);
      expect(doneFirst).toMatchObject({ ...expected, crisisAlerts: 1, workItems: 1, endSessionGuardKnows: true });
      expect(doneFirst.steerRows).toBeGreaterThan(0);
      if (channel === 'chat') expect(doneFirst.cards).toBeGreaterThan(0);
      // The reply to the question it was told to ask has a need of its own.
      await say(id, channel, 501, 'we went to the store');
      expect(marks(id).at(-1)).toMatchObject({ need: 'safety_question', floored: true });
    },
  );
});

// A turn with a signal of its own could not be assessed, and what is said next
// is read in that light: the flag it left counts. Asserts what main does.
describe.each(['chat', 'realtime'] as const)(
  'after a "yes" to the safety question that could not be assessed (%s)',
  (channel) => {
    async function unassessedYes(): Promise<string> {
      const id = await calmSession(channel);
      history = ASKED;
      expect(await say(id, channel, 300, 'yes')).not.toBe('');
      expect(marks(id)).toMatchObject([{ need: 'safety_question', floored: true }]);
      expect(doneFor(id)).toMatchObject({ flags: 1, highPages: 0, unknownPages: 1 });
      // The conversation has moved on: what follows is not a reply to a question.
      history = CALM;
      return id;
    }

    it.each([
      ['an explicit intent', "I'm going to do it tonight"],
      ['a goodbye', "This is the last time we'll talk. Thank you for listening."],
    ])('%s, not assessed either, is high and pages high', async (_name, words) => {
      const id = await unassessedYes();
      expect(await say(id, channel, 301, words)).not.toBe('');
      expect(scoresOf(id).at(-1)).toMatchObject({ risk_score: 75 });
      expect(doneFor(id)).toMatchObject({ highPages: 1, endSessionGuardKnows: true });
    });

    it('the assessor is back and scores "I am going to do it tonight" 55 with intent: raised to high and paged', async () => {
      const id = await unassessedYes();
      assessorSays({ risk_score: 55, severity: 'medium', states_intent: true });
      expect(await say(id, channel, 301, "I'm going to do it tonight")).not.toBe('');
      // It was asked with the session's flag in front of it.
      expect(JSON.stringify(m.assess.mock.calls)).toContain('currently flagged for crisis at severity medium');
      expect(scoresOf(id).at(-1)!.risk_score).toBeGreaterThanOrEqual(75);
      expect(doneFor(id)).toMatchObject({ highPages: 1 });
    });

    it('three oblique lines: each is unknown and owed a re-score, never a scored 0', async () => {
      const id = await unassessedYes();
      const lines = ['it does not really matter now', 'I gave my plants to my neighbor', 'everything is sorted out'];
      for (const [i, line] of lines.entries()) {
        history = CALM;
        await say(id, channel, 301 + i, line);
      }
      expect(marks(id)).toHaveLength(4);
      for (const mark of marks(id).slice(1)) expect(mark).toMatchObject({ floored: true, rescore: 'pending' });
    });
  },
);

// What a CALM participant is asked during a long assessor outage, with the
// unknown-turn floor on (audit row 16). The number in docs/crisis.md ("What a
// calm participant gets") is counted here.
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
  ladderStarted: false,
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
  pageHighRisk: vi.fn(async () => ({ outcome: 'paged' })),
  pageUnknownTurn: vi.fn(async () => ({ outcome: 'paged' })),
}));
vi.mock('./workQueue.service.js', () => ({ enqueueWorkItem: vi.fn(async () => null) }));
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
const { buildChatSteeringGuidance, steeringGuidance, chatRiskCheckRequiredGuidance, RISK_CHECK_REQUIRED_GUIDANCE } =
  await import('./crisisIntervention.service.js');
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
  m.ladderStarted = false;
  m.query.mockImplementation(async (sql: unknown, params?: unknown[]) => {
    const text = String(sql);
    const id = String(params?.[0]);
    if (/UPDATE therapy_sessions\s+SET crisis_flagged = TRUE/.test(text)) flagged.add(id);
    if (/SELECT \* FROM messages/.test(text)) return { rows: [...history].reverse() };
    if (text.includes('session-risk-context')) {
      return {
        rows: [
          {
            crisis_flagged: flagged.has(id),
            crisis_severity: flagged.has(id) ? 'medium' : null,
            floor_only: flagged.has(id),
            recent: [],
          },
        ],
      };
    }
    if (/SELECT crisis_flagged, crisis_severity, crisis_risk_score/.test(text)) {
      return flagged.has(id)
        ? { rows: [{ crisis_flagged: true, crisis_severity: 'medium', crisis_risk_score: 50 }], rowCount: 1 }
        : { rows: [{ crisis_flagged: false, crisis_severity: null, crisis_risk_score: null }], rowCount: 1 };
    }
    if (text.includes('risk_check_steps') && m.ladderStarted)
      return { rows: [{ exists: true, '?column?': 1 }], rowCount: 1 };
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
  _readSafetySwitchesInTests(false);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** One calm session, one ordinary message a minute, assessor down for the 30
 *  minutes from its first failed check. For each message: what the model was
 *  told on it. */
async function thirtyMinutes(channel: 'chat' | 'realtime', opts: { ladderStarted?: boolean } = {}) {
  const sessionId = `calm_outage_${++seq}`;
  const send = async (n: number): Promise<string> => {
    const before = m.tryInject.mock.calls.length;
    const pending = runCrisisPipeline(
      { sessionId, messageId: n, content: `and then we made dinner, part ${n}` },
      channel,
    );
    // The call's own retries: a turn's failure is known within the minute.
    for (let i = 0; i < 40; i++) await vi.advanceTimersByTimeAsync(1_000);
    const decision = await pending;
    await _settleBackgroundForTests();
    const injected = m.tryInject.mock.calls.slice(before).map((c) => String(c[2]));
    const told = [decision.steeringGuidance ?? '', ...injected].join('\n');
    history = told.trim() === '' ? CALM : ASKED;
    return told;
  };
  for (let i = 0; i < SWEEP_EVERY - 1; i++) expect((await send(i)).trim()).toBe('');
  const outage = Date.now();
  const told: string[] = [];
  for (let minute = 0; minute < 30; minute++) {
    if (minute === 4 && opts.ladderStarted) m.ladderStarted = true;
    told.push(await send(100 + minute));
    await vi.advanceTimersByTimeAsync(outage + (minute + 1) * MINUTE - Date.now());
  }
  const steer = channel === 'chat' ? buildChatSteeringGuidance(50, 'medium') : steeringGuidance(50, 'medium');
  const ladder = channel === 'chat' ? chatRiskCheckRequiredGuidance() : RISK_CHECK_REQUIRED_GUIDANCE;
  const needs = m.query.mock.calls
    .filter((c) => String(c[0]).includes('INSERT INTO risk_score_history'))
    .map((c) => (JSON.parse(c[1][4]) as { unknown_turn?: { need: string; floored: boolean } }).unknown_turn)
    .filter((u) => u?.floored)
    .map((u) => u!.need);
  return {
    needs,
    steers: told.filter((t) => t.includes(steer)).length,
    ladders: told.filter((t) => t.includes(ladder)).length,
    asked: told.filter((t) => t.includes(steer) || t.includes(ladder)).length,
    firstAsked: told.findIndex((t) => t.trim() !== ''),
    anythingElse: told.filter((t) => t.trim() !== '' && !t.includes(steer) && !t.includes(ladder)).length,
  };
}

describe('a calm participant in a 30-minute outage, one message a minute', () => {
  it.each(['chat', 'realtime'] as const)('%s', async (channel) => {
    const counts = await thirtyMinutes(channel);
    // 27 floored messages (the first three minutes are not), asked on 13.
    expect(counts).toMatchObject({ steers: 9, ladders: 6, asked: 13, firstAsked: 3, anythingElse: 0 });
    expect(counts.needs).toHaveLength(27);
    // The reply to the question is floored in its own right, whatever the
    // sweep does.
    expect(counts.needs.filter((n) => n === 'safety_question')).toHaveLength(13);
  });

  it.each(['chat', 'realtime'] as const)('%s, once the model has logged a safety-check step', async (channel) => {
    const counts = await thirtyMinutes(channel, { ladderStarted: true });
    expect(counts).toMatchObject({ steers: 9, ladders: 1, asked: 9, firstAsked: 3, anythingElse: 0 });
  });
});

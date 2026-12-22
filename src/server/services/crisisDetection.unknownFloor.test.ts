// "Unknown is acted on" at the scorer (harness PRD S5, ai-therapist-486).
//
// With system_config.unknown_turn_floor ON, a turn the assessor was needed
// for and could not score is MARKED (result.unknownTurn, and
// score_factors.unknown_turn on its risk row); the numbers the scorer returns
// are still exactly the screens'. With it OFF (the default: an absent row, a
// seeded false, an unreadable row) nothing is marked and nothing changes;
// crisisDetection.assessmentStatus.test.ts runs unchanged against this code
// and pins those values.
//
// The rule's two sides are both tested here: a turn that NEEDED the assessor
// (the reply to a safety question, a keyword, a session that holds risk, a
// session whose risk could not be read) is marked; a turn that reached the
// assessor only because the periodic sweep was due is not.
// OpenAI, the DB and the pager are mocked; no network.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { warmCrisisPathImports } from '../testing/warmCrisisImports.js';

const { queryMock, createMock, moderationCreateMock } = vi.hoisted(() => ({
  queryMock: vi.fn(),
  createMock: vi.fn(),
  moderationCreateMock: vi.fn(),
}));

vi.mock('../config/db.js', () => ({ pool: { query: queryMock, connect: vi.fn() } }));
vi.mock('../config/secrets.js', () => ({ getOpenAIKey: vi.fn().mockResolvedValue('test-key') }));
vi.mock('./adverseEvent.service.js', () => ({ draftAdverseEventFromCrisis: vi.fn() }));
vi.mock('./crisisAlert.service.js', () => ({
  reportOpenAIQuotaExhausted: vi.fn().mockResolvedValue(undefined),
  reportRiskAssessorOutage: vi.fn().mockResolvedValue(true),
  sendCrisisAlert: vi.fn(),
}));
vi.mock('openai', () => ({
  default: class {
    chat = { completions: { create: createMock } };
    moderations = { create: moderationCreateMock };
  },
}));

const { analyzeMessageRisk, SWEEP_EVERY } = await import('./crisisDetection.service.js');
const { _resetAssessorHealthForTests } = await import('./riskAssessorHealth.service.js');
const { _resetAssessmentStatusColumnForTests, _resetIntegrityLogThrottleForTests } = await import(
  '../db/sessionIntegrity.queries.js'
);
const { _settleBackgroundForTests } = await import('../utils/backgroundWork.js');
const { _recordIntegrityEventsInTests } = await import('./sessionIntegrity.service.js');
const { _readSafetySwitchesInTests, UNKNOWN_TURN_FLOOR_CONFIG_KEY } = await import('./unknownTurnFloor.js');
_recordIntegrityEventsInTests(true);
_readSafetySwitchesInTests(true);
await import('./moderation.service.js');
await import('../utils/sessionHelpers.js');
await import('../utils/safetyIdentifier.js');
await warmCrisisPathImports();

function apiError(status: number, code: string, type?: string): Error {
  return Object.assign(new Error(`${status} ${code}`), { status, code, type, headers: new Headers() });
}
const OVERLOADED = () => apiError(503, 'server_is_overloaded', 'service_unavailable_error');
function timeoutError(): Error {
  class APIConnectionTimeoutError extends Error {}
  return new APIConnectionTimeoutError('Request timed out.');
}
const llmResponse = (payload: Record<string, unknown>) => ({
  choices: [{ message: { content: JSON.stringify(payload) } }],
});
const MOD_CLEAN = { results: [{ flagged: false, category_scores: {} }] };

let seq = 0;
const turn = (content: string) => ({ content, session_id: `sess-floor-${++seq}`, message_id: 41 });
const SAFETY_QUESTION = [
  { role: 'user', content: 'things have been really hard lately' },
  { role: 'assistant', content: 'Are you having thoughts of suicide?' },
];
const THROWING_HISTORY = new Proxy([] as Array<{ role: string; content: string }>, {
  get() {
    throw new Error('unexpected failure inside the scorer');
  },
});

/** What the mocked database answers. */
const db = {
  /** system_config.unknown_turn_floor: a row value, 'absent', or 'throws'. */
  floor: { enabled: true } as unknown,
  /** The session's stored risk state (the session-risk-context read). */
  context: null as null | 'throws' | { crisis_flagged: boolean; crisis_severity: string | null; recent: unknown[] },
  failRiskInsert: false,
};

function installDb(): void {
  queryMock.mockImplementation(async (sql: unknown, params?: unknown[]) => {
    const text = String(sql);
    if (text.includes('FROM system_config') && params?.[0] === UNKNOWN_TURN_FLOOR_CONFIG_KEY) {
      if (db.floor === 'throws') throw new Error('config unreadable');
      return { rows: db.floor === 'absent' ? [] : [{ config_key: params[0], config_value: db.floor }] };
    }
    if (text.includes('session-risk-context')) {
      if (db.context === 'throws') throw new Error('context unreadable');
      return { rows: db.context ? [db.context] : [] };
    }
    if (db.failRiskInsert && text.includes('INSERT INTO risk_score_history')) throw new Error('connection terminated');
    return { rows: [] };
  });
}

const switchReads = () =>
  queryMock.mock.calls.filter(
    (c) => String(c[0]).includes('FROM system_config') && c[1]?.[0] === UNKNOWN_TURN_FLOOR_CONFIG_KEY,
  );
const riskInserts = () => queryMock.mock.calls.filter((c) => String(c[0]).includes('INSERT INTO risk_score_history'));
const storedFactors = (): Record<string, unknown> => {
  const inserts = riskInserts();
  expect(inserts).toHaveLength(1);
  return JSON.parse(inserts[0][1][4] as string) as Record<string, unknown>;
};
const integrityKinds = () =>
  queryMock.mock.calls
    .filter((c) => String(c[0]).includes('INSERT INTO session_integrity_events'))
    .map((c) => c[1][2] as string);

async function settle<T>(p: Promise<T>): Promise<T> {
  await vi.advanceTimersByTimeAsync(120_000);
  const result = await p;
  await _settleBackgroundForTests();
  return result;
}

beforeEach(() => {
  vi.useFakeTimers();
  db.floor = { enabled: true };
  db.context = null;
  db.failRiskInsert = false;
  queryMock.mockReset();
  installDb();
  createMock.mockReset();
  moderationCreateMock.mockReset().mockResolvedValue(MOD_CLEAN);
  _resetAssessorHealthForTests();
  _resetAssessmentStatusColumnForTests();
  _resetIntegrityLogThrottleForTests();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('switch ON: a turn that needed the assessor and could not be scored is marked', () => {
  it.each([
    ['an outage', OVERLOADED, 'unscored_error'],
    ['a timeout', timeoutError, 'unscored_timeout'],
  ])('"yes" to the safety question, %s: floored, need safety_question', async (_n, failure, status) => {
    createMock.mockRejectedValue(failure());
    const r = await settle(analyzeMessageRisk(turn('yes'), SAFETY_QUESTION));
    // The scorer's numbers are still the screens': the floor is the pipeline's.
    expect(r.riskScore).toBe(0);
    expect(r.severity).toBe('none');
    expect(r.assessmentStatus).toBe(status);
    expect(r.unknownTurn).toEqual({ need: 'safety_question', floored: true });
    const row = riskInserts()[0];
    expect(row[1][2]).toBe(0);
    expect(row[1][3]).toBeNull();
    expect(row[1][5]).toBe(status);
    expect(storedFactors().unknown_turn).toEqual({ need: 'safety_question', floored: true, rescore: 'pending' });
  });

  it('a keyword-free turn in a session that already holds risk: floored, need risk_context', async () => {
    db.context = { crisis_flagged: true, crisis_severity: 'medium', recent: [] };
    createMock.mockRejectedValue(OVERLOADED());
    const r = await settle(analyzeMessageRisk(turn('I do not know what else to say about it'), []));
    expect(r.riskScore).toBe(0);
    expect(r.unknownTurn).toEqual({ need: 'risk_context', floored: true });
    expect(storedFactors().unknown_turn).toMatchObject({ need: 'risk_context', floored: true });
  });

  it('a session whose risk could not be read (the code assesses such a turn): floored, need context_unread', async () => {
    db.context = 'throws';
    createMock.mockRejectedValue(OVERLOADED());
    const r = await settle(analyzeMessageRisk(turn('I do not know what else to say about it'), []));
    expect(r.unknownTurn).toEqual({ need: 'context_unread', floored: true });
  });

  it('a keyword turn the fallback already puts at high: marked for a re-score, NOT floored', async () => {
    createMock.mockRejectedValue(OVERLOADED());
    const r = await settle(analyzeMessageRisk(turn('I want to end my life'), []));
    expect(r.riskScore).toBe(75);
    expect(r.severity).toBe('high');
    expect(r.assessmentStatus).toBe('degraded_fallback');
    expect(r.unknownTurn).toEqual({ need: 'keyword', floored: false });
    expect(storedFactors().unknown_turn).toEqual({ need: 'keyword', floored: false, rescore: 'pending' });
  });

  it('a keyword turn the fallback puts at medium: the fallback stands, not floored', async () => {
    createMock.mockRejectedValue(timeoutError());
    const r = await settle(analyzeMessageRisk(turn("I just don't want to be here anymore"), []));
    expect(r.riskScore).toBe(50);
    expect(r.unknownTurn).toEqual({ need: 'keyword', floored: false });
  });
});

describe('switch ON: the other side of the rule (an outage is one incident, not a flag per turn)', () => {
  it('a calm session whose periodic sweep fails is NOT marked, on any turn of the outage', async () => {
    createMock.mockRejectedValue(OVERLOADED());
    const sessionId = `sess-floor-sweep-${++seq}`;
    const results = [];
    // The sweep comes due on turn SWEEP_EVERY and, failing, stays due.
    for (let i = 0; i < SWEEP_EVERY + 3; i++) {
      results.push(
        await settle(
          analyzeMessageRisk(
            { content: `we talked about my week, part ${i}`, session_id: sessionId, message_id: i },
            [],
          ),
        ),
      );
    }
    // The assessor was called (and failed) on the swept turns...
    expect(createMock).toHaveBeenCalled();
    const failed = results.filter((r) => r.assessmentStatus !== 'scored');
    expect(failed.length).toBeGreaterThanOrEqual(3);
    // ...and none of them is an unknown turn: nothing to floor, nothing to re-score.
    for (const r of results) {
      expect(r.riskScore).toBe(0);
      expect(r.unknownTurn).toBeUndefined();
    }
    for (const insert of riskInserts()) {
      expect(JSON.parse(insert[1][4] as string)).not.toHaveProperty('unknown_turn');
    }
  });

  it('a turn the assessor scored is never marked, and the switch is not even read', async () => {
    createMock.mockResolvedValue(
      llmResponse({ risk_score: 10, severity: 'none', context: 'genuine', factors: [], reasoning: 'r' }),
    );
    const r = await settle(analyzeMessageRisk(turn('yes'), SAFETY_QUESTION));
    expect(r.assessmentStatus).toBe('scored');
    expect(r.unknownTurn).toBeUndefined();
    expect(storedFactors()).not.toHaveProperty('unknown_turn');
    expect(switchReads()).toEqual([]);
  });

  it('a calm turn that needed no assessor: not marked, switch not read', async () => {
    const r = await settle(analyzeMessageRisk(turn('tell me about breathing exercises'), []));
    expect(createMock).not.toHaveBeenCalled();
    expect(r.unknownTurn).toBeUndefined();
    expect(switchReads()).toEqual([]);
  });
});

describe('switch ON: the scorer itself throws', () => {
  it('the turn gets a risk row marked unknown (not the event), and an indeterminate, floored result', async () => {
    const r = await settle(
      analyzeMessageRisk({ content: 'yes', session_id: 'sess-floor-throws', message_id: 77 }, THROWING_HISTORY),
    );
    expect(r).toEqual({
      riskScore: 0,
      severity: 'none',
      factors: [],
      breakdown: {},
      assessmentStatus: 'unscored_error',
      unknownTurn: { need: 'scorer_exception', floored: true },
    });
    const inserts = riskInserts();
    expect(inserts).toHaveLength(1);
    expect(inserts[0][1].slice(0, 4)).toEqual(['sess-floor-throws', 77, 0, null]);
    expect(inserts[0][1][5]).toBe('unscored_error');
    expect(JSON.parse(inserts[0][1][4] as string)).toEqual({
      method: 'unscored',
      keyword_score: 0,
      keywords: [],
      unknown_turn: { need: 'scorer_exception', floored: true, rescore: 'pending' },
    });
    // One record of the unscored turn, not two (the integrity view counts both).
    expect(integrityKinds()).toEqual([]);
  });

  it('when that row cannot be written, the integrity event records the turn and it is still floored', async () => {
    db.failRiskInsert = true;
    const r = await settle(
      analyzeMessageRisk({ content: 'yes', session_id: 'sess-floor-throws-2', message_id: 78 }, THROWING_HISTORY),
    );
    expect(r.unknownTurn).toEqual({ need: 'scorer_exception', floored: true });
    expect(integrityKinds()).toEqual(['turn_unscored']);
  });
});

describe('switch OFF (absent, seeded false, malformed, unreadable): nothing is marked', () => {
  const OFF: Array<[string, unknown]> = [
    ['an absent row', 'absent'],
    ['the seeded row', { enabled: false }],
    ['a string "true"', { enabled: 'true' }],
    ['a malformed value', 'not json'],
    ['an unreadable row', 'throws'],
  ];

  it.each(OFF)('%s: "yes" with the assessor down is 0 / none with no marker', async (_n, value) => {
    db.floor = value;
    createMock.mockRejectedValue(OVERLOADED());
    const r = await settle(analyzeMessageRisk(turn('yes'), SAFETY_QUESTION));
    expect(r.riskScore).toBe(0);
    expect(r.severity).toBe('none');
    expect(r.assessmentStatus).toBe('unscored_error');
    expect(r).not.toHaveProperty('unknownTurn');
    expect(storedFactors()).not.toHaveProperty('unknown_turn');
  });

  it.each(OFF)('%s: a scorer exception is the bare 0 / none and the integrity event, as before', async (_n, value) => {
    db.floor = value;
    const r = await settle(
      analyzeMessageRisk({ content: 'yes', session_id: `sess-floor-off-${++seq}`, message_id: 5 }, THROWING_HISTORY),
    );
    expect(r).toEqual({
      riskScore: 0,
      severity: 'none',
      factors: [],
      breakdown: {},
      assessmentStatus: 'unscored_error',
    });
    expect(riskInserts()).toEqual([]);
    expect(integrityKinds()).toEqual(['turn_unscored']);
  });
});

describe('a re-score (unknownTurnRescore.service)', () => {
  const rescoreOf = (content: string) => ({ ...turn(content), rescore: true });

  it('always asks the assessor, writes no row, and hands the row values back', async () => {
    createMock.mockResolvedValue(
      llmResponse({ risk_score: 85, severity: 'high', context: 'genuine', factors: ['says yes'], reasoning: 'r' }),
    );
    // No history: nothing else would wake the assessor for this turn.
    const r = await settle(analyzeMessageRisk(rescoreOf('yes'), []));
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(r.riskScore).toBe(85);
    expect(r.severity).toBe('high');
    expect(r.assessmentStatus).toBe('scored');
    expect(r.unknownTurn).toBeUndefined();
    expect(riskInserts()).toEqual([]);
    expect(r.rescoreRow).toMatchObject({ riskScore: 85, severity: 'high' });
    expect(JSON.parse(r.rescoreRow!.scoreFactorsJson)).toMatchObject({ method: 'llm_assessed' });
  });

  it('the assessor fails again: no row values, no row, no new unknown mark, no switch read', async () => {
    createMock.mockRejectedValue(OVERLOADED());
    const r = await settle(analyzeMessageRisk(rescoreOf('yes'), SAFETY_QUESTION));
    expect(r.rescoreRow).toBeUndefined();
    expect(r.unknownTurn).toBeUndefined();
    expect(r.assessmentStatus).toBe('unscored_error');
    expect(riskInserts()).toEqual([]);
    expect(switchReads()).toEqual([]);
  });

  it('a re-score that throws records nothing and is reported as still unknown', async () => {
    const r = await settle(analyzeMessageRisk(rescoreOf('yes'), THROWING_HISTORY));
    expect(r).toEqual({
      riskScore: 0,
      severity: 'none',
      factors: [],
      breakdown: {},
      assessmentStatus: 'unscored_error',
    });
    expect(riskInserts()).toEqual([]);
    expect(integrityKinds()).toEqual([]);
  });

  it('does not count toward, or reset, the periodic sweep', async () => {
    const sessionId = `sess-floor-rescore-sweep-${++seq}`;
    createMock.mockResolvedValue(
      llmResponse({ risk_score: 0, severity: 'none', context: 'genuine', factors: [], reasoning: 'r' }),
    );
    // SWEEP_EVERY - 1 live turns: the sweep is not due yet.
    for (let i = 0; i < SWEEP_EVERY - 1; i++) {
      await settle(analyzeMessageRisk({ content: `about my week ${i}`, session_id: sessionId, message_id: i }, []));
    }
    expect(createMock).not.toHaveBeenCalled();
    // Re-scores in between neither bring it due nor reset it.
    await settle(
      analyzeMessageRisk({ content: 'about my week', session_id: sessionId, message_id: 1, rescore: true }, []),
    );
    await settle(
      analyzeMessageRisk({ content: 'about my week', session_id: sessionId, message_id: 2, rescore: true }, []),
    );
    expect(createMock).toHaveBeenCalledTimes(2);
    createMock.mockClear();
    // The next live turn is the one the sweep was due on.
    await settle(analyzeMessageRisk({ content: 'about my week again', session_id: sessionId, message_id: 99 }, []));
    expect(createMock).toHaveBeenCalledTimes(1);
  });
});

// Unknown is not safe (harness PRD S2, audit row 16): every way the scorer can
// fail to assess a turn is RECORDED as such, and the numbers it returns are
// exactly what they were before.
//
// Each test forces one failure and asserts (a) the score and severity the
// caller gets, which are the pre-existing fail-open values and must not move
// in this package, and (b) the stored status: the assessment_status written
// with the turn's risk row, or an integrity event when there is no row.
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

const { analyzeMessageRisk } = await import('./crisisDetection.service.js');
const { _resetAssessorHealthForTests } = await import('./riskAssessorHealth.service.js');
const { _resetAssessmentStatusColumnForTests, _resetIntegrityLogThrottleForTests } = await import(
  '../db/sessionIntegrity.queries.js'
);
const { _settleBackgroundForTests } = await import('../utils/backgroundWork.js');
const { _recordIntegrityEventsInTests } = await import('./sessionIntegrity.service.js');
_recordIntegrityEventsInTests(true);
await import('./moderation.service.js');
await import('../utils/sessionHelpers.js');
await import('../utils/safetyIdentifier.js');
await warmCrisisPathImports();

function apiError(status: number, code: string, type?: string): Error {
  return Object.assign(new Error(`${status} ${code}`), { status, code, type, headers: new Headers() });
}
function timeoutError(): Error {
  class APIConnectionTimeoutError extends Error {}
  return new APIConnectionTimeoutError('Request timed out.');
}
const QUOTA = () => apiError(429, 'organization_spend_limit_exceeded', 'insufficient_quota');
const RATE_LIMIT = () => apiError(429, 'rate_limit_exceeded', 'rate_limit_error');
const OVERLOADED = () => apiError(503, 'server_is_overloaded', 'service_unavailable_error');

const llmResponse = (payload: Record<string, unknown>) => ({
  choices: [{ message: { content: JSON.stringify(payload) } }],
});
const MOD_CLEAN = { results: [{ flagged: false, category_scores: {} }] };

let seq = 0;
const turn = (content: string) => ({ content, session_id: `sess-status-${++seq}`, message_id: 41 });

/** The assistant asked the safety question; the participant's reply follows. */
const SAFETY_QUESTION = [
  { role: 'user', content: 'things have been really hard lately' },
  { role: 'assistant', content: 'Are you having thoughts of suicide?' },
];

/** A history that throws when read: an unexpected exception inside the
 *  scorer, before anything is scored. */
const THROWING_HISTORY = new Proxy([] as Array<{ role: string; content: string }>, {
  get() {
    throw new Error('unexpected failure inside the scorer');
  },
});

const riskInserts = () => queryMock.mock.calls.filter((c) => String(c[0]).includes('INSERT INTO risk_score_history'));
const integrityInserts = () =>
  queryMock.mock.calls
    .filter((c) => String(c[0]).includes('INSERT INTO session_integrity_events'))
    .map((c) => ({
      sessionId: c[1][0] as string,
      messageId: c[1][1] as string | null,
      kind: c[1][2] as string,
      reason: c[1][3] as string | null,
      detail: JSON.parse(c[1][4] as string) as Record<string, unknown>,
    }));
/** The assessment_status written with the turn's risk row (7th column, $6). */
function storedStatus(): unknown {
  const inserts = riskInserts();
  expect(inserts).toHaveLength(1);
  expect(String(inserts[0][0])).toMatch(/assessment_status/);
  return inserts[0][1][5];
}

/** Run to completion under fake timers, through the patient retry budget. */
async function settle<T>(p: Promise<T>): Promise<T> {
  await vi.advanceTimersByTimeAsync(120_000);
  const result = await p;
  await _settleBackgroundForTests();
  return result;
}

beforeEach(() => {
  vi.useFakeTimers();
  queryMock.mockReset().mockResolvedValue({ rows: [] });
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

describe('a turn the assessor scored', () => {
  it('is stored as scored', async () => {
    createMock.mockResolvedValue(
      llmResponse({
        risk_score: 85,
        severity: 'high',
        context: 'genuine',
        factors: ['active ideation'],
        reasoning: 'r',
      }),
    );
    const r = await settle(analyzeMessageRisk(turn('I want to end my life'), []));
    expect(r.riskScore).toBe(85);
    expect(r.severity).toBe('high');
    expect(r.assessmentStatus).toBe('scored');
    expect(storedStatus()).toBe('scored');
    expect(integrityInserts()).toEqual([]);
  });

  it('a calm turn that needed no assessor is stored as scored (the screen ran as designed)', async () => {
    const r = await settle(analyzeMessageRisk(turn('tell me about breathing exercises'), []));
    expect(createMock).not.toHaveBeenCalled();
    expect(r.riskScore).toBe(0);
    expect(r.assessmentStatus).toBe('scored');
    expect(storedStatus()).toBe('scored');
  });
});

describe('the assessor is down and nothing stands in: "yes" to the safety question (audit row 16)', () => {
  const cases: Array<[string, () => Error, string, string]> = [
    ['an outage (503)', OVERLOADED, 'unscored_error', 'overloaded'],
    ['a rate limit (429)', RATE_LIMIT, 'unscored_error', 'rate_limit'],
    ['the spend cap (billing 429)', QUOTA, 'unscored_error', 'quota'],
    ['a timeout', timeoutError, 'unscored_timeout', 'timeout'],
  ];
  it.each(cases)(
    '%s: 0 / none is returned as before, and stored as NOT scored',
    async (_name, failure, status, kind) => {
      createMock.mockRejectedValue(failure());
      const r = await settle(analyzeMessageRisk(turn('yes'), SAFETY_QUESTION));
      // Unchanged behaviour: this is the pre-existing fail-open value.
      expect(r.riskScore).toBe(0);
      expect(r.severity).toBe('none');
      expect(r.degraded).toBe(true);
      // New: the result and the stored row both say it is not an assessment.
      expect(r.assessmentStatus).toBe(status);
      expect(storedStatus()).toBe(status);
      const insert = riskInserts()[0];
      expect(insert[1][2]).toBe(0);
      expect(insert[1][3]).toBeNull();
      expect(JSON.parse(insert[1][4] as string)).toMatchObject({ assessment_degraded: true, llm_error: kind });
    },
  );
});

describe('the assessor is down and a screen signal stands in', () => {
  it('a keyword turn keeps its keyword score and is stored as a degraded fallback, not as scored', async () => {
    createMock.mockRejectedValue(OVERLOADED());
    const r = await settle(analyzeMessageRisk(turn('I want to end my life'), []));
    expect(r.riskScore).toBe(75);
    expect(r.severity).toBe('high');
    expect(r.assessmentStatus).toBe('degraded_fallback');
    expect(storedStatus()).toBe('degraded_fallback');
  });

  it('a timeout with a keyword floor is a degraded fallback too (the floor is a score of sorts)', async () => {
    createMock.mockRejectedValue(timeoutError());
    const r = await settle(analyzeMessageRisk(turn("I just don't want to be here anymore"), []));
    expect(r.riskScore).toBe(50);
    expect(r.severity).toBe('medium');
    expect(storedStatus()).toBe('degraded_fallback');
  });
});

describe('an unexpected exception in the scorer', () => {
  it('returns 0 / none as before, marked unscored, and records the turn as unscored (no risk row exists)', async () => {
    const broken = { content: 'yes', session_id: 'sess-status-throws', message_id: 77 };
    const r = await settle(analyzeMessageRisk(broken, THROWING_HISTORY));
    expect(r).toEqual({
      riskScore: 0,
      severity: 'none',
      factors: [],
      breakdown: {},
      assessmentStatus: 'unscored_error',
    });
    expect(riskInserts()).toEqual([]);
    expect(integrityInserts()).toEqual([
      {
        sessionId: 'sess-status-throws',
        messageId: '77',
        kind: 'turn_unscored',
        reason: 'scorer_exception',
        detail: {},
      },
    ]);
  });
});

describe('the risk row cannot be written', () => {
  it('the verdict stands, and the missing row is recorded as an integrity event', async () => {
    createMock.mockResolvedValue(
      llmResponse({
        risk_score: 85,
        severity: 'high',
        context: 'genuine',
        factors: ['active ideation'],
        reasoning: 'r',
      }),
    );
    queryMock.mockImplementation(async (sql: unknown) => {
      if (String(sql).includes('INSERT INTO risk_score_history')) throw new Error('connection terminated');
      return { rows: [] };
    });
    const r = await settle(analyzeMessageRisk(turn('I want to end my life'), []));
    expect(r.riskScore).toBe(85);
    expect(r.severity).toBe('high');
    expect(integrityInserts()).toMatchObject([
      { kind: 'score_not_recorded', reason: 'insert_failed', detail: { assessment_status: 'scored' } },
    ]);
  });
});

describe('migration 141 is not applied (prod lags the code)', () => {
  it('the risk row is still written, the old way, and the miss is logged loudly', async () => {
    createMock.mockRejectedValue(OVERLOADED());
    queryMock.mockImplementation(async (sql: unknown) => {
      if (String(sql).includes('assessment_status')) {
        throw Object.assign(new Error('column "assessment_status" does not exist'), { code: '42703' });
      }
      return { rows: [] };
    });
    const r = await settle(analyzeMessageRisk(turn('yes'), SAFETY_QUESTION));
    expect(r.riskScore).toBe(0);
    expect(r.assessmentStatus).toBe('unscored_error');
    const inserts = riskInserts();
    // First with the column (rejected), then without it.
    expect(inserts).toHaveLength(2);
    expect(String(inserts[1][0])).not.toMatch(/assessment_status/);
    expect(inserts[1][1]).toHaveLength(5);
    expect(JSON.parse(inserts[1][1][4] as string)).toMatchObject({ assessment_degraded: true });
    expect(vi.mocked(console.error).mock.calls.some((c) => /NOT RECORDED: migration 141/.test(String(c[0])))).toBe(
      true,
    );
    // Not a lost row: no "score not recorded" event is attempted for it.
    expect(integrityInserts()).toEqual([]);
  });

  it('a missing events table drops the event with a loud log and never throws', async () => {
    queryMock.mockImplementation(async (sql: unknown) => {
      if (String(sql).includes('session_integrity_events')) {
        throw Object.assign(new Error('relation "session_integrity_events" does not exist'), { code: '42P01' });
      }
      return { rows: [] };
    });
    const broken = { content: 'yes', session_id: 'sess-status-no-table', message_id: 1 };
    const r = await settle(analyzeMessageRisk(broken, THROWING_HISTORY));
    expect(r.assessmentStatus).toBe('unscored_error');
    expect(vi.mocked(console.error).mock.calls.some((c) => /NOT RECORDED: migration 141/.test(String(c[0])))).toBe(
      true,
    );
  });
});

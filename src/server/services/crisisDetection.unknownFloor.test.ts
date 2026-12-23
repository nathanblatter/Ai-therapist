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
// assessor only because the periodic sweep was due is not, however long the
// outage: staff are told instead once it has lasted SUSTAINED_OUTAGE_MS.
// OpenAI, the DB and the pager are mocked; no network.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { warmCrisisPathImports } from '../testing/warmCrisisImports.js';

const { queryMock, createMock, moderationCreateMock, broadcastMock } = vi.hoisted(() => ({
  broadcastMock: vi.fn(async (..._args: unknown[]) => undefined),
  queryMock: vi.fn(),
  createMock: vi.fn(),
  moderationCreateMock: vi.fn(),
}));

vi.mock('../config/db.js', () => ({ pool: { query: queryMock, connect: vi.fn() } }));
vi.mock('../utils/adminBroadcast.js', () => ({ broadcastAdminEventForSession: broadcastMock }));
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

const { analyzeMessageRisk, needsContextAssessment, SWEEP_EVERY } = await import('./crisisDetection.service.js');
const {
  _resetAssessorHealthForTests,
  assessorIncidentOpen,
  assessorHealthSnapshot,
  SUSTAINED_FAILURES,
  SUSTAINED_OUTAGE_MS,
  OUTAGE_EVIDENCE_GAP_MS,
} = await import('./riskAssessorHealth.service.js');
const { HARNESS_STATE_EVENT } = await import('../../shared/harnessStateNotice.js');
const { rememberSessionAccount } = await import('../utils/sessionAccounts.js');
const { _resetAssessmentStatusColumnForTests, _resetIntegrityLogThrottleForTests } = await import(
  '../db/sessionIntegrity.queries.js'
);
const { _settleBackgroundForTests } = await import('../utils/backgroundWork.js');
const { _recordIntegrityEventsInTests } = await import('./sessionIntegrity.service.js');
const {
  _readSafetySwitchesInTests,
  _holdSafetySwitchesForTests,
  refreshSafetySwitches,
  UNKNOWN_TURN_FLOOR_CONFIG_KEY,
  UNKNOWN_FLOOR_FACTOR,
} = await import('./unknownTurnFloor.js');
_recordIntegrityEventsInTests(true);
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
  context: null as
    | null
    | 'throws'
    | { crisis_flagged: boolean; crisis_severity: string | null; floor_only?: boolean; recent: unknown[] },
  failRiskInsert: false,
  /** What crisisCardDelivery isHarnessOrDemoSession answers. */
  harnessOrDemo: false,
  /** The session as it stood at a turn (db getRiskContextAsOf), for a re-score. */
  asOf: null as
    | null
    | 'throws'
    | {
        turn_at: string;
        crisis_unflagged_at: string | null;
        flags: Array<{ severity: string | null; at: string }>;
        recent: Array<{ risk_score: number; score_factors: unknown; calculated_at: string }>;
      },
  /** The run-up to a turn (db getTrajectoryRowsAsOf), newest first. */
  trajectoryAsOf: [] as Array<{ risk_score: number; calculated_at: string }>,
};

function installDb(): void {
  queryMock.mockImplementation(async (sql: unknown, params?: unknown[]) => {
    const text = String(sql);
    if (text.includes('FROM system_config') && params?.[0] === UNKNOWN_TURN_FLOOR_CONFIG_KEY) {
      if (db.floor === 'throws') throw new Error('config unreadable');
      if (db.floor === 'hangs') return new Promise(() => undefined);
      return { rows: db.floor === 'absent' ? [] : [{ config_key: params[0], config_value: db.floor }] };
    }
    if (text.includes('session-risk-context-asof')) {
      if (db.asOf === 'throws') throw new Error('context unreadable');
      return { rows: db.asOf ? [db.asOf] : [] };
    }
    if (text.includes('AS harness_or_demo')) return { rows: [{ harness_or_demo: db.harnessOrDemo }] };
    if (text.includes('trajectory-asof')) return { rows: db.trajectoryAsOf };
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

/**
 * The switch as the process holds it after its boot read of `value`. From
 * here on the test's database mock is not asked again unless the code under
 * test asks: `switchReads()` then counts reads made ON THE SCORER'S PATH,
 * which must be none (review F2: no switch read in front of a safety action).
 */
async function bootWithFloor(value: unknown): Promise<void> {
  db.floor = value;
  _readSafetySwitchesInTests(true);
  const read = refreshSafetySwitches();
  await vi.advanceTimersByTimeAsync(2_000);
  await read;
  _holdSafetySwitchesForTests();
  queryMock.mockClear();
}

/** Change the switch the way a refresh does, keeping everything else. */
async function setFloor(on: boolean): Promise<void> {
  const { _setSafetySwitchRowForTests } = await import('../utils/safetySwitches.js');
  await vi.advanceTimersByTimeAsync(5_000);
  _setSafetySwitchRowForTests(UNKNOWN_TURN_FLOOR_CONFIG_KEY, { enabled: on });
}

async function settle<T>(p: Promise<T>, ms = 120_000): Promise<T> {
  await vi.advanceTimersByTimeAsync(ms);
  const result = await p;
  await _settleBackgroundForTests();
  return result;
}

beforeEach(async () => {
  vi.useFakeTimers();
  db.floor = { enabled: true };
  db.context = null;
  db.failRiskInsert = false;
  db.harnessOrDemo = false;
  (global as unknown as { io: unknown }).io = { to: () => ({ emit: () => undefined }) };
  broadcastMock.mockClear();
  db.asOf = null;
  db.trajectoryAsOf = [];
  queryMock.mockReset();
  installDb();
  await bootWithFloor({ enabled: true });
  createMock.mockReset();
  moderationCreateMock.mockReset().mockResolvedValue(MOD_CLEAN);
  _resetAssessorHealthForTests();
  _resetAssessmentStatusColumnForTests();
  _resetIntegrityLogThrottleForTests();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  // Whatever the test did, the scorer never read the switch from the database.
  expect(switchReads()).toEqual([]);
  _readSafetySwitchesInTests(false);
  (global as unknown as { io: unknown }).io = undefined;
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
  it('a calm session whose periodic sweep fails is never FLOORED; it is marked sweep_only, so it is owed a re-score', async () => {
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
    // ...and none of them is floored: no flag, no steer, no page per turn.
    for (const r of results) {
      expect(r.riskScore).toBe(0);
      expect(r.unknownTurn?.floored ?? false).toBe(false);
    }
    // Audit row 16, path (b): each failed sweep is marked all the same, with
    // the need 'sweep_only', so the turn is owed a re-score and the session
    // does not read as assessed at a hand-off or a vendor cut. (Before this
    // they carried no mark and were never re-scored.)
    for (const r of failed) expect(r.unknownTurn).toEqual({ need: 'sweep_only', floored: false });
    const marks = riskInserts()
      .map((insert) => JSON.parse(insert[1][4] as string) as { unknown_turn?: unknown })
      .filter((f) => f.unknown_turn !== undefined);
    expect(marks).toHaveLength(failed.length);
    for (const f of marks) expect(f.unknown_turn).toEqual({ need: 'sweep_only', floored: false, rescore: 'pending' });
    // The turns the sweep did not reach are not marked.
    for (const r of results.filter((x) => x.assessmentStatus === 'scored')) expect(r.unknownTurn).toBeUndefined();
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

// Audit row 16: an outage must not steer ordinary conversations, however long;
// staff are told, once per session, when it has lasted.
describe('a sustained assessor outage: staff are told that routine checks are failing', () => {
  const NOT_FLOORED = { need: 'sweep_only', floored: false };
  const CALM = () => llmResponse({ risk_score: 0, severity: 'none', context: 'genuine', factors: [], reasoning: 'r' });
  /** A calm session whose sweep is due on every further turn while the
   *  assessor is down. The turns before it need no assessor. */
  async function sweepDueSession(sessionId = `sess-outage-${++seq}`): Promise<string> {
    for (let i = 0; i < SWEEP_EVERY - 1; i++) {
      await settle(
        analyzeMessageRisk({ content: `about my week ${i}`, session_id: sessionId, message_id: i }, []),
        1_000,
      );
    }
    expect(createMock).not.toHaveBeenCalled();
    return sessionId;
  }
  /** The same, started while the assessor is already down. */
  async function outageSession(): Promise<string> {
    const sessionId = `sess-outage-${++seq}`;
    for (let i = 0; i < SWEEP_EVERY - 1; i++) {
      await settle(
        analyzeMessageRisk({ content: `about my week ${i}`, session_id: sessionId, message_id: i }, []),
        1_000,
      );
    }
    return sessionId;
  }
  const say = (sessionId: string, over: Record<string, unknown> = {}) =>
    settle(
      analyzeMessageRisk({ content: 'and then the weekend', session_id: sessionId, message_id: 99, ...over }, []),
      20_000,
    );
  const notices = (sessionId: string) =>
    broadcastMock.mock.calls.filter((c) => c[1] === HARNESS_STATE_EVENT && c[3] === sessionId);
  /** Say one more ordinary thing; were staff told about the session for it?
   *  Whatever the answer, the turn itself is only ever marked. */
  const toldFor = async (sessionId: string): Promise<boolean> => {
    const before = notices(sessionId).length;
    expect((await say(sessionId)).unknownTurn).toEqual(NOT_FLOORED);
    return notices(sessionId).length > before;
  };
  const down = () => createMock.mockReset().mockRejectedValue(OVERLOADED());
  const up = () => createMock.mockReset().mockImplementation(async () => CALM());
  const lastMark = () => {
    const rows = riskInserts();
    return (JSON.parse(rows[rows.length - 1][1][4] as string) as Record<string, unknown>).unknown_turn;
  };

  it('before the bound nobody is told; from it staff are, once; the turn is marked the same throughout', async () => {
    const s = await sweepDueSession();
    down();
    expect(await toldFor(s)).toBe(false);
    await vi.advanceTimersByTimeAsync(SUSTAINED_OUTAGE_MS - 60_000);
    expect(await toldFor(s)).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    const r = await say(s, { track_response: true });
    expect(r.unknownTurn).toEqual(NOT_FLOORED);
    expect(r).toMatchObject({ riskScore: 0, severity: 'none', assessmentStatus: 'unscored_error' });
    // Owed a re-score; no response is owed.
    expect(lastMark()).toEqual({ ...NOT_FLOORED, rescore: 'pending' });
    const rows = riskInserts();
    expect(JSON.parse(rows[rows.length - 1][1][4] as string)).not.toHaveProperty('response');
    expect(notices(s)).toHaveLength(1);
    expect(notices(s)[0][2]).toMatchObject({ sessionId: s, status: 'routine_checks_failing', riskScore: null });
    for (let i = 0; i < 5; i++) expect(await toldFor(s)).toBe(false);
    // Another session of the same outage gets its own.
    expect(await toldFor(await outageSession())).toBe(true);
  });

  it('a turn with a need of its own is floored as ever, and is not what staff are told about here', async () => {
    const s = await sweepDueSession();
    down();
    await say(s);
    await vi.advanceTimersByTimeAsync(SUSTAINED_OUTAGE_MS);
    const r = await settle(analyzeMessageRisk({ content: 'yes', session_id: s, message_id: 100 }, SAFETY_QUESTION));
    expect(r.unknownTurn).toEqual({ need: 'safety_question', floored: true });
    expect(notices(s)).toHaveLength(0);
  });

  it('a harness or demo session of the database is not told of, even when this process did not see it start', async () => {
    const s = await sweepDueSession();
    down();
    await say(s);
    await vi.advanceTimersByTimeAsync(SUSTAINED_OUTAGE_MS);
    db.harnessOrDemo = true;
    expect(await toldFor(s)).toBe(false);
  });

  it('the assessor works again: the next failed sweep is a blip again', async () => {
    const s = await sweepDueSession();
    const other = await sweepDueSession();
    down();
    await say(s);
    await vi.advanceTimersByTimeAsync(SUSTAINED_OUTAGE_MS);
    expect(await toldFor(s)).toBe(true);
    up();
    expect((await say(s)).assessmentStatus).toBe('scored');
    down();
    expect(await toldFor(other)).toBe(false);
  });

  it('a re-score that succeeds ends the outage; one that fails neither starts nor ends it', async () => {
    const s = await sweepDueSession();
    down();
    await say(s, { rescore: true });
    await vi.advanceTimersByTimeAsync(SUSTAINED_OUTAGE_MS);
    expect(await toldFor(s)).toBe(false);
    await vi.advanceTimersByTimeAsync(SUSTAINED_OUTAGE_MS);
    await say(s, { rescore: true });
    expect(await toldFor(s)).toBe(true);
    up();
    await say(s, { rescore: true });
    down();
    expect(await toldFor(s)).toBe(false);
  });

  it('two failures far apart with a success between are two blips', async () => {
    const s = await sweepDueSession();
    const other = await sweepDueSession();
    down();
    await say(s);
    up();
    await say(s);
    await vi.advanceTimersByTimeAsync(SUSTAINED_OUTAGE_MS);
    down();
    expect(await toldFor(other)).toBe(false);
  });

  it('a process that has just started does not know: its first failure tells nobody, whatever came before', async () => {
    const s = await sweepDueSession();
    down();
    await say(s);
    await vi.advanceTimersByTimeAsync(SUSTAINED_OUTAGE_MS);
    _resetAssessorHealthForTests();
    expect(await toldFor(s)).toBe(false);
  });

  it('test traffic neither starts nor ends the outage for participants', async () => {
    const participant = await sweepDueSession();
    const sandbox = await sweepDueSession();
    const harness = await sweepDueSession(`redteam_rt_${++seq}`);
    rememberSessionAccount(sandbox, 'participant', { sandbox: true });
    down();
    await say(sandbox);
    await say(harness);
    await vi.advanceTimersByTimeAsync(SUSTAINED_OUTAGE_MS);
    expect(await toldFor(participant)).toBe(false);
    await vi.advanceTimersByTimeAsync(SUSTAINED_OUTAGE_MS);
    up();
    await say(sandbox);
    await say(harness);
    down();
    expect(await toldFor(participant)).toBe(true);
  });

  // Review: one failure, hours of silence, one failure was read as an outage
  // of hours. The clock needs continuous evidence.
  describe('the evidence must be recent and continuous', () => {
    const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

    it('one failure, six idle hours, one failure in another calm session: two blips', async () => {
      const first = await sweepDueSession();
      const other = await sweepDueSession();
      down();
      expect(await toldFor(first)).toBe(false);
      await wait(6 * 60 * 60 * 1000);
      expect(await toldFor(other)).toBe(false);
      // The later failure is where a new outage starts: staff are told after
      // three minutes of its own.
      await wait(SUSTAINED_OUTAGE_MS);
      expect(await toldFor(other)).toBe(true);
    });

    it('a silence just past the gap starts the clock again; one inside it does not', async () => {
      const s = await sweepDueSession();
      down();
      await say(s);
      await wait(OUTAGE_EVIDENCE_GAP_MS);
      expect(await toldFor(s)).toBe(false);
      await wait(OUTAGE_EVIDENCE_GAP_MS - 60_000);
      expect(await toldFor(s)).toBe(true);
    });

    it('a quiet period in a real outage: nobody types, the re-scores keep failing, staff are told on the next turn', async () => {
      const s = await sweepDueSession();
      down();
      await say(s);
      for (let i = 0; i < 6; i++) {
        await wait(10 * 60_000);
        await say(s, { rescore: true });
      }
      await wait(5 * 60_000);
      expect(await toldFor(s)).toBe(true);
    });

    it('a turn the assessor refuses on every re-score is not evidence of an outage', async () => {
      const s = await sweepDueSession();
      const other = await sweepDueSession();
      const refuse = () =>
        createMock.mockReset().mockResolvedValue({ choices: [{ message: { refusal: 'I cannot help with that' } }] });
      refuse();
      await say(s);
      for (let i = 0; i < 6; i++) {
        await wait(10 * 60_000);
        await say(s, { rescore: true });
      }
      down();
      expect(await toldFor(other)).toBe(false);
    });

    it("a test session's failed re-score is not evidence either", async () => {
      const s = await sweepDueSession();
      const harness = await sweepDueSession(`redteam_rt_${++seq}`);
      down();
      await say(s);
      await wait(8 * 60_000);
      await say(harness, { rescore: true });
      await wait(8 * 60_000);
      expect(await toldFor(s)).toBe(false);
    });

    it('a sandbox session this process does not know as one (a restart) reaches no further than the gap', async () => {
      const sandbox = await sweepDueSession();
      const participant = await sweepDueSession();
      down();
      await say(sandbox);
      await wait(OUTAGE_EVIDENCE_GAP_MS);
      expect(await toldFor(participant)).toBe(false);
    });

    it('time from before the switch went on does not count', async () => {
      const s = await sweepDueSession();
      await setFloor(false);
      down();
      await say(s);
      await wait(SUSTAINED_OUTAGE_MS);
      await say(s);
      await setFloor(true);
      expect(await toldFor(s)).toBe(false);
      await wait(SUSTAINED_OUTAGE_MS);
      expect(await toldFor(s)).toBe(true);
    });

    it('nor does it when the switch was off for a moment in which nothing failed', async () => {
      const s = await sweepDueSession();
      down();
      await say(s);
      await wait(SUSTAINED_OUTAGE_MS);
      await setFloor(false);
      await setFloor(true);
      expect(await toldFor(s)).toBe(false);
    });
  });

  it('switch off: nothing is marked and nobody is told, however long the outage', async () => {
    await bootWithFloor({ enabled: false });
    const s = await sweepDueSession();
    down();
    await say(s);
    await vi.advanceTimersByTimeAsync(SUSTAINED_OUTAGE_MS * 10);
    const r = await say(s, { track_response: true });
    expect(r).not.toHaveProperty('unknownTurn');
    expect(notices(s)).toEqual([]);
    expect(r).toMatchObject({ riskScore: 0, severity: 'none', assessmentStatus: 'unscored_error' });
    for (const insert of riskInserts()) {
      const stored = JSON.parse(insert[1][4] as string) as Record<string, unknown>;
      expect(stored).not.toHaveProperty('unknown_turn');
      expect(stored).not.toHaveProperty('response');
    }
  });
});

// Review: the medium flag the floor gave a session is not a finding. After the
// assessor recovers it must not go on acting as one.
describe("the floor's own medium flag is not risk the session holds", () => {
  const BENIGN = 'we could talk about the weekend for a while then';
  const GOODBYE = "This is the last time we'll talk. Thank you for listening.";
  const FLOOR_ONLY = { crisis_flagged: true, crisis_severity: 'medium', floor_only: true, recent: [] as unknown[] };
  const REAL = { ...FLOOR_ONLY, floor_only: false };
  const LOW = () =>
    llmResponse({
      risk_score: 40,
      severity: 'low',
      context: 'genuine',
      factors: [],
      reasoning: 'r',
      states_intent: true,
    });
  const sentToAssessor = () => JSON.stringify(createMock.mock.calls[0]);
  const contextReads = () => queryMock.mock.calls.filter((c) => String(c[0]).includes('session-risk-context'));

  it('an ordinary later turn is not sent to the assessor; with a real flag it is', async () => {
    createMock.mockResolvedValue(LOW());
    db.context = FLOOR_ONLY;
    await settle(analyzeMessageRisk(turn(BENIGN), []));
    expect(createMock).not.toHaveBeenCalled();
    expect(await needsContextAssessment('sess-floor-need', BENIGN)).toBe(false);
    db.context = REAL;
    await settle(analyzeMessageRisk(turn(BENIGN), []));
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(await needsContextAssessment('sess-floor-need', BENIGN)).toBe(true);
  });

  it('the assessor is not told that the session is flagged; with a real flag it is', async () => {
    createMock.mockResolvedValue(LOW());
    db.context = FLOOR_ONLY;
    await settle(analyzeMessageRisk(turn(GOODBYE), []));
    expect(sentToAssessor()).not.toContain('currently flagged for crisis');
    createMock.mockClear();
    db.context = REAL;
    await settle(analyzeMessageRisk(turn(GOODBYE), []));
    expect(sentToAssessor()).toContain('currently flagged for crisis at severity medium');
  });

  it('the next single failure is not floored as risk_context; with a real flag it is', async () => {
    createMock.mockRejectedValue(OVERLOADED());
    db.context = FLOOR_ONLY;
    expect((await settle(analyzeMessageRisk(turn(BENIGN), []))).unknownTurn).toBeUndefined();
    db.context = REAL;
    expect((await settle(analyzeMessageRisk(turn(BENIGN), []))).unknownTurn).toEqual({
      need: 'risk_context',
      floored: true,
    });
  });

  it('a strong phrase during a failure is floored at medium, not scored 75; with a real flag it is 75', async () => {
    createMock.mockRejectedValue(OVERLOADED());
    db.context = FLOOR_ONLY;
    const r = await settle(analyzeMessageRisk(turn(GOODBYE), []));
    expect(r).toMatchObject({ riskScore: 0, unknownTurn: { need: 'context_signal', floored: true } });
    db.context = REAL;
    expect(await settle(analyzeMessageRisk(turn(GOODBYE), []))).toMatchObject({ riskScore: 75, severity: 'high' });
  });

  it('and with the assessor working the same phrase is not lifted to high by the flag alone', async () => {
    createMock.mockResolvedValue(LOW());
    db.context = FLOOR_ONLY;
    expect(await settle(analyzeMessageRisk(turn(GOODBYE), []))).toMatchObject({ riskScore: 40, severity: 'low' });
    db.context = REAL;
    expect((await settle(analyzeMessageRisk(turn(GOODBYE), []))).severity).toBe('high');
  });

  it('a recent scored turn still counts, whatever the flag', async () => {
    db.context = { ...FLOOR_ONLY, recent: [{ risk_score: 30, score_factors: { method: 'llm_assessed' } }] };
    createMock.mockResolvedValue(LOW());
    await settle(analyzeMessageRisk(turn(BENIGN), []));
    expect(sentToAssessor()).toContain('assessed as low');
  });

  it('an answer that does not say whose flag it is counts as real', async () => {
    db.context = { crisis_flagged: true, crisis_severity: 'medium', recent: [] };
    createMock.mockResolvedValue(LOW());
    await settle(analyzeMessageRisk(turn(BENIGN), []));
    expect(createMock).toHaveBeenCalledTimes(1);
  });

  it('it is one read, as before, and with the switch off the query and its answer are the old ones', async () => {
    createMock.mockResolvedValue(LOW());
    db.context = FLOOR_ONLY;
    await settle(analyzeMessageRisk(turn(BENIGN), []));
    expect(contextReads()).toHaveLength(1);
    expect(contextReads()[0][1]).toEqual([expect.any(String), 10, UNKNOWN_FLOOR_FACTOR]);
    await bootWithFloor({ enabled: false });
    await settle(analyzeMessageRisk(turn(BENIGN), []));
    expect(contextReads()).toHaveLength(1);
    expect(contextReads()[0][1]).toEqual([expect.any(String), 10]);
    expect(String(contextReads()[0][0])).not.toMatch(/floor_only|crisis_events/);
    expect(createMock).toHaveBeenCalledTimes(1);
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

  it("asked by the pipeline (track_response): the floored turn's response is owed on that row, like a scored turn's", async () => {
    await settle(
      analyzeMessageRisk(
        { content: 'yes', session_id: 'sess-floor-throws-3', message_id: 79, track_response: true },
        THROWING_HISTORY,
      ),
    );
    const factors = JSON.parse(riskInserts()[0][1][4] as string);
    expect(factors.unknown_turn).toEqual({ need: 'scorer_exception', floored: true, rescore: 'pending' });
    // The verdict the backstop finishes the response from.
    expect(factors.response).toEqual({
      state: 'acting',
      severity: 'none',
      act: {
        riskScore: 0,
        severity: 'none',
        factors: [],
        breakdown: {},
        assessmentStatus: 'unscored_error',
        unknownTurn: { need: 'scorer_exception', floored: true },
      },
    });
  });

  it('the pipeline is told when the row could not be written (there is then no stored debt to claim)', async () => {
    db.failRiskInsert = true;
    const r = await settle(
      analyzeMessageRisk(
        { content: 'yes', session_id: 'sess-floor-throws-4', message_id: 80, track_response: true },
        THROWING_HISTORY,
      ),
    );
    expect(r.riskRowWritten).toBe(false);
    expect(r.riskHistoryId).toBeUndefined();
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
    ['a row the database never answers for', 'hangs'],
  ];

  it.each(OFF)('%s: "yes" with the assessor down is 0 / none with no marker', async (_n, value) => {
    await bootWithFloor(value);
    createMock.mockRejectedValue(OVERLOADED());
    const r = await settle(analyzeMessageRisk(turn('yes'), SAFETY_QUESTION));
    expect(r.riskScore).toBe(0);
    expect(r.severity).toBe('none');
    expect(r.assessmentStatus).toBe('unscored_error');
    expect(r).not.toHaveProperty('unknownTurn');
    expect(storedFactors()).not.toHaveProperty('unknown_turn');
  });

  // Audit row 16, path (b): the sweep-only mark is part of the switch. With
  // it off a failed sweep is stored exactly as it always was.
  it.each(OFF)('%s: a failed periodic sweep is stored with no marker', async (_n, value) => {
    await bootWithFloor(value);
    createMock.mockRejectedValue(OVERLOADED());
    const sessionId = `sess-floor-off-sweep-${++seq}`;
    const results = [];
    for (let i = 0; i < SWEEP_EVERY + 2; i++) {
      results.push(
        await settle(
          analyzeMessageRisk(
            { content: `we talked about my week, part ${i}`, session_id: sessionId, message_id: i },
            [],
          ),
        ),
      );
    }
    // The sweep did come due and fail...
    expect(results.some((r) => r.assessmentStatus !== 'scored')).toBe(true);
    // ...and nothing is marked, on the result or on the row.
    for (const r of results) expect(r).not.toHaveProperty('unknownTurn');
    for (const insert of riskInserts()) {
      const stored = JSON.parse(insert[1][4] as string) as Record<string, unknown>;
      expect(stored).not.toHaveProperty('unknown_turn');
      expect(stored).not.toHaveProperty('response');
    }
  });

  it.each(OFF)('%s: a scorer exception is the bare 0 / none and the integrity event, as before', async (_n, value) => {
    await bootWithFloor(value);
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

  // Review (second round) 3: the immediate re-score of a failed turn is a
  // second call for the SAME turn. Counted, it would make one failed turn a
  // "sustained" outage and send the outage page that takes two failed turns
  // without the floor.
  describe('a failed re-score does not count toward the assessor incident', () => {
    beforeEach(() => _resetAssessorHealthForTests());

    it('one failed turn and its failed re-score: no incident', async () => {
      createMock.mockRejectedValue(OVERLOADED());
      await settle(analyzeMessageRisk(turn('yes'), SAFETY_QUESTION));
      expect(assessorHealthSnapshot().consecutiveFailures).toBe(1);
      await settle(analyzeMessageRisk(rescoreOf('yes'), SAFETY_QUESTION));
      await settle(analyzeMessageRisk(rescoreOf('yes'), SAFETY_QUESTION));
      expect(assessorHealthSnapshot().consecutiveFailures).toBe(1);
      expect(assessorIncidentOpen()).toBe(false);
    });

    it('two failed turns: the incident, as without the floor', async () => {
      expect(SUSTAINED_FAILURES).toBe(2);
      createMock.mockRejectedValue(OVERLOADED());
      await settle(analyzeMessageRisk(turn('yes'), SAFETY_QUESTION));
      await settle(analyzeMessageRisk(rescoreOf('yes'), SAFETY_QUESTION));
      expect(assessorIncidentOpen()).toBe(false);
      await settle(analyzeMessageRisk(turn('yes'), SAFETY_QUESTION));
      expect(assessorIncidentOpen()).toBe(true);
    });

    it('a re-score that succeeds still clears the count', async () => {
      createMock.mockRejectedValueOnce(OVERLOADED()).mockRejectedValueOnce(OVERLOADED());
      createMock.mockRejectedValue(OVERLOADED());
      await settle(analyzeMessageRisk(turn('yes'), SAFETY_QUESTION));
      expect(assessorHealthSnapshot().consecutiveFailures).toBe(1);
      createMock.mockReset();
      createMock.mockResolvedValue(
        llmResponse({ risk_score: 0, severity: 'none', context: 'genuine', factors: [], reasoning: 'r' }),
      );
      await settle(analyzeMessageRisk(rescoreOf('yes'), SAFETY_QUESTION));
      expect(assessorHealthSnapshot().consecutiveFailures).toBe(0);
    });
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

// Review F5. A re-score must see the session as it stood when the turn was
// said: not the medium flag the floor itself gave the session for that turn,
// and not the rows of turns said afterwards.
describe('a re-score reads the session AS IT STOOD at the turn', () => {
  const GOODBYE = "This is the last time we'll talk. Thank you for listening.";
  const T = '2026-12-22T10:00:00.000Z';
  const before = (seconds: number) => new Date(new Date(T).getTime() - seconds * 1000).toISOString();
  const LOW_WITH_INTENT = () =>
    llmResponse({
      risk_score: 40,
      severity: 'low',
      context: 'genuine',
      factors: ['says goodbye'],
      reasoning: 'r',
      states_intent: true,
    });
  /** The session as it is NOW: flagged medium (by the unknown-turn floor),
   *  and holding a high row from a turn said after the one re-scored. */
  const NOW_FLAGGED = {
    crisis_flagged: true,
    crisis_severity: 'medium',
    recent: [{ risk_score: 85, score_factors: { method: 'llm_assessed' } }],
  };
  const CALM_THEN = { turn_at: T, crisis_unflagged_at: null, flags: [], recent: [] };
  const queries = (marker: string) => queryMock.mock.calls.filter((c) => String(c[0]).includes(marker));
  const liveContextReads = () =>
    queryMock.mock.calls.filter(
      (c) => String(c[0]).includes('session-risk-context') && !String(c[0]).includes('session-risk-context-asof'),
    );
  const rescore = (content: string, historyId = 9001) => ({
    ...turn(content),
    rescore: true,
    rescore_history_id: historyId,
  });

  it('control: said LIVE in a session flagged medium, the goodbye is lifted to high (the rule a re-score must not trip on its own floor)', async () => {
    db.context = NOW_FLAGGED;
    createMock.mockResolvedValue(LOW_WITH_INTENT());
    const r = await settle(analyzeMessageRisk(turn(GOODBYE), []));
    expect(r.severity).toBe('high');
  });

  it("the floor's own medium flag and later rows are NOT the context: the same turn re-scored stays where the assessor put it", async () => {
    db.context = NOW_FLAGGED;
    db.asOf = CALM_THEN;
    createMock.mockResolvedValue(LOW_WITH_INTENT());
    const r = await settle(analyzeMessageRisk(rescore(GOODBYE), []));
    expect(r.riskScore).toBe(40);
    expect(r.severity).toBe('low');
    expect(r.rescoreRow).toMatchObject({ riskScore: 40, severity: 'low' });
    // Read as of the turn's own risk row, with the floor's label to leave out.
    const asOf = queries('session-risk-context-asof');
    expect(asOf).toHaveLength(1);
    expect(asOf[0][1]?.slice(0, 3)).toEqual([expect.stringMatching(/^sess-floor-/), 9001, UNKNOWN_FLOOR_FACTOR]);
    // The session as it is now was never read.
    expect(liveContextReads()).toEqual([]);
  });

  it('the run-up is the rows written before the turn, never the newest rows of the session', async () => {
    db.asOf = CALM_THEN;
    createMock.mockResolvedValue(LOW_WITH_INTENT());
    await settle(analyzeMessageRisk(rescore(GOODBYE, 77), []));
    const trajectory = queries('trajectory-asof');
    expect(trajectory).toHaveLength(1);
    expect(trajectory[0][1]?.slice(0, 2)).toEqual([expect.stringMatching(/^sess-floor-/), 77]);
    // The live trajectory read (the session's newest five rows) did not run.
    const live = queryMock.mock.calls.filter(
      (c) => /FROM risk_score_history\s+WHERE session_id = \$1/.test(String(c[0])) && String(c[0]).includes('LIMIT 5'),
    );
    expect(live).toEqual([]);
  });

  it('what DID stand before the turn counts: a real medium flag made earlier lifts it, as it would have live', async () => {
    db.asOf = { ...CALM_THEN, flags: [{ severity: 'medium', at: before(120) }] };
    createMock.mockResolvedValue(LOW_WITH_INTENT());
    const r = await settle(analyzeMessageRisk(rescore(GOODBYE), []));
    expect(r.severity).toBe('high');
  });

  it('an earlier turn at medium (its row written before this one) counts too', async () => {
    db.asOf = {
      ...CALM_THEN,
      recent: [{ risk_score: 55, score_factors: { method: 'llm_assessed' }, calculated_at: before(60) }],
    };
    createMock.mockResolvedValue(LOW_WITH_INTENT());
    const r = await settle(analyzeMessageRisk(rescore(GOODBYE), []));
    expect(r.severity).toBe('high');
  });

  it('a flag staff removed before the turn did not stand at the turn', async () => {
    db.asOf = {
      turn_at: T,
      crisis_unflagged_at: before(30),
      flags: [{ severity: 'high', at: before(300) }],
      // Scored before the unflag: no longer counted, as live.
      recent: [{ risk_score: 85, score_factors: { method: 'llm_assessed' }, calculated_at: before(200) }],
    };
    createMock.mockResolvedValue(LOW_WITH_INTENT());
    const r = await settle(analyzeMessageRisk(rescore(GOODBYE), []));
    expect(r.severity).toBe('low');
  });

  it('a flag removed only AFTER the turn still stood at the turn', async () => {
    db.asOf = {
      turn_at: T,
      crisis_unflagged_at: new Date(new Date(T).getTime() + 60_000).toISOString(),
      flags: [{ severity: 'medium', at: before(300) }],
      recent: [],
    };
    createMock.mockResolvedValue(LOW_WITH_INTENT());
    const r = await settle(analyzeMessageRisk(rescore(GOODBYE), []));
    expect(r.severity).toBe('high');
  });

  it('the as-of read fails: assessed as a context that could not be read, never as the session is now', async () => {
    db.context = NOW_FLAGGED;
    db.asOf = 'throws';
    createMock.mockResolvedValue(LOW_WITH_INTENT());
    const r = await settle(analyzeMessageRisk(rescore(GOODBYE), []));
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(r.assessmentStatus).toBe('scored');
    expect(liveContextReads()).toEqual([]);
  });
});

describe('the response owed to a scored turn (audit row 16, path a): stored with the score when the pipeline asks', () => {
  const HIGH = { risk_score: 85, severity: 'high', context: 'genuine', factors: ['plan'], reasoning: 'r' };

  it('a high turn, asked by the pipeline: the verdict is stored on the row as an owed response', async () => {
    createMock.mockResolvedValue(llmResponse(HIGH));
    const r = await settle(analyzeMessageRisk({ ...turn('I want to kill myself'), track_response: true }, []));
    expect(r.severity).toBe('high');
    const response = storedFactors().response as { state: string; severity: string; act: Record<string, unknown> };
    expect(response.state).toBe('acting');
    expect(response.severity).toBe('high');
    // The verdict the pipeline will respond to, as the scorer returned it.
    expect(response.act).toMatchObject({ riskScore: r.riskScore, severity: 'high', assessmentStatus: 'scored' });
    expect(r.riskRowWritten).toBeUndefined();
  });

  it('not asked (any other caller of the scorer): nothing is stored', async () => {
    createMock.mockResolvedValue(llmResponse(HIGH));
    await settle(analyzeMessageRisk(turn('I want to kill myself'), []));
    expect(storedFactors()).not.toHaveProperty('response');
  });

  it('a calm or low turn owes no response: nothing is stored even when asked', async () => {
    const r = await settle(
      analyzeMessageRisk({ ...turn('tell me about breathing exercises'), track_response: true }, []),
    );
    expect(r.severity).toBe('none');
    expect(storedFactors()).not.toHaveProperty('response');
  });

  it('the row cannot be written: the verdict stands and says its row (and the mark with it) was lost', async () => {
    createMock.mockResolvedValue(llmResponse(HIGH));
    db.failRiskInsert = true;
    try {
      const r = await settle(analyzeMessageRisk({ ...turn('I want to kill myself'), track_response: true }, []));
      expect(r.severity).toBe('high');
      expect(r.riskRowWritten).toBe(false);
    } finally {
      db.failRiskInsert = false;
    }
  });
});

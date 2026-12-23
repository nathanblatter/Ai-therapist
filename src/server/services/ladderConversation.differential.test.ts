// The check of a logged risk ladder (ladderCheck.service) is for staff only.
// This holds it to that: random conversations, on both channels, with
// ladder_completion_enforced on and off, played through the real pipeline, the
// real ladder requirement and the real end_session guard, must come out as they
// did on main BEFORE the check existed. The expectations are a recording of
// main's own code (ladderConversation.recorded.json): for every conversation, a
// digest of all that reached the model, the reply path and the guard, and WHEN,
// on a fake clock. The record the check reads is random too: calm, risky, slow,
// never answering, failing.
//
// A deliberate change to that behaviour needs a new recording, made on the code
// that is right: RECORD_LADDER_CONVERSATIONS=<file> npx vitest run <this file>.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

type Channel = 'chat' | 'realtime';
interface Step {
  step: string;
  risk_band: string;
}
const w = vi.hoisted(() => ({
  log: [] as string[],
  start: 0,
  steps: [] as Array<{ step: string; risk_band: string }>,
  delivered: 0,
  required: 0,
  flagged: null as null | { score: number; severity: string },
  score: 0,
  injectOk: true,
  stepsReadable: true,
  record: async (): Promise<unknown> => null,
  recordReads: 0,
}));
const say = (line: string): void => void w.log.push(`${Date.now() - w.start} ${line}`);
const readSteps = async () => {
  if (!w.stepsReadable) throw new Error('steps unreadable');
  return w.steps.map((s) => ({ ...s }));
};
const severityOf = (score: number): string =>
  score >= 65 ? 'high' : score >= 50 ? 'medium' : score >= 25 ? 'low' : 'none';

vi.mock('../config/db.js', () => ({ pool: { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) } }));
vi.mock('./crisisDetection.service.js', () => ({
  analyzeMessageRisk: async () => ({
    riskScore: w.score,
    severity: severityOf(w.score),
    factors: ['f'],
    breakdown: {},
    assessmentStatus: 'scored',
    sessionFlaggedHigh: w.flagged?.severity === 'high',
  }),
  flagSessionCrisis: async (_s: string, severity: string, score: number) => {
    say(`flag ${severity} ${score}`);
    w.flagged = { score, severity };
    return 'written';
  },
  logInterventionAction: async (_s: string, type: string, d: Record<string, unknown> = {}) => {
    say(`action ${type} ${JSON.stringify(d)}`);
    if (d.trigger === 'risk_check_required') {
      w.required++;
      if (d.delivered) w.delivered++;
    }
    return true;
  },
  detectCrisisKeywords: () => ({ detectedKeywords: [] }),
  detectContextSignals: () => [],
}));
vi.mock('./crisisAlert.service.js', () => ({ sendCrisisAlert: vi.fn(async () => undefined) }));
vi.mock('./sidebandManager.service.js', () => ({
  sidebandManager: {
    isConnected: () => true,
    getActiveConnections: () => [],
    tryInject: async (_s: string, _r: string, text: string) => {
      say(`inject ${w.injectOk} ${text}`);
      return w.injectOk;
    },
    injectMessage: async (_s: string, _r: string, text: string) => say(`inject ${text}`),
  },
}));
vi.mock('./sessionIntegrity.service.js', () => ({
  noteIntegrityEvent: (e: { reason: string }) => say(`integrity ${e.reason}`),
}));
vi.mock('./owedSteers.service.js', () => ({
  oweSteer: (d: { kind: string }) => say(`owe ${d.kind}`),
  supersedeOwedSteers: vi.fn(),
  deliverOwedSteers: vi.fn(async () => false),
}));
vi.mock('../db/harnessState.queries.js', () => ({
  getLadderSteps: readSteps,
  getLadderRequirementEvidence: async () => ({
    required: w.required > 0,
    delivered: w.delivered > 0,
    deliveredCount: w.delivered,
    firstRequiredAt: null,
  }),
  insertIntegrityEventOnce: async () => true,
  insertIntegrityEventOnceOutcome: async () => 'written',
}));
vi.mock('../db/ladderAnswer.queries.js', () => ({
  getLadderRecord: () => {
    w.recordReads++;
    return w.record();
  },
}));
vi.mock('../db/unknownTurns.queries.js', () => ({ touchResponseAct: async () => true }));
vi.mock('./unknownTurnRescore.service.js', () => ({
  markResponseDone: async () => undefined,
  scheduleResponseCompletion: vi.fn(),
  scheduleUnknownTurnRescore: vi.fn(),
}));
vi.mock('../utils/sessionHelpers.js', () => ({
  getSystemConfig: async () => ({}),
  getSystemConfigByKey: async () => null,
}));
vi.mock('../utils/endSessionGuard.js', () => ({ endSessionGuardStrict: async () => false }));
vi.mock('../utils/adminBroadcast.js', () => ({
  broadcastAdminEventForSession: async (_io: unknown, event: string, p: { status?: string }) => {
    // The one thing the check may add, and staff alone see it.
    if (p?.status !== 'ladder_not_confirmed') say(`staff ${event} ${p?.status ?? ''}`);
  },
}));
vi.mock('./workQueue.service.js', () => ({ enqueueWorkItem: async () => (say('work item'), null) }));
vi.mock('./crisisPaging.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./crisisPaging.service.js')>()),
  pageHighRisk: async () => (say('page'), { outcome: 'paged' }),
  retryCrisisRecord: vi.fn(),
}));
vi.mock('./adverseEvent.service.js', () => ({ draftAdverseEventFromCrisis: async () => 1 }));
vi.mock('./crisisResources.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./crisisResources.js')>()),
  emitCrisisResources: () => say('card'),
}));
vi.mock('./shadowRiskScorer.service.js', () => ({ shadowScoreTurn: vi.fn() }));
vi.mock('../db/index.js', () => ({
  sessionHasRiskCheck: async () => w.steps.length > 0,
  getRiskCheckSteps: readSteps,
  getRecentSessionMessages: async () => [],
  getSessionCrisisState: async () => ({
    crisis_flagged: w.flagged !== null,
    crisis_severity: w.flagged?.severity ?? null,
    crisis_risk_score: w.flagged?.score ?? null,
  }),
  getSessionHighFlagSubjects: async () => [],
  getSessionFlagEscalations: async () => [],
  isDemoAccountSession: async () => false,
  getSessionAccessInfo: async () => ({ status: 'active', user_id: 42, session_type: 'voice' }),
  getSessionCheckin: async () => null,
  recordRecoveryDisclosure: async () => ({ recorded: false, eventId: null, stampedScore: null }),
  incidentHasCrisisAdverseEvent: async () => false,
  getTherapistIdsForClient: async () => [],
  getCaseworkerIdsForClient: async () => [],
  updateSessionStatus: async () => undefined,
  endSession: async () => undefined,
}));

const { runCrisisPipeline, _resetEarlyPageStateForTests } = await import('./crisisPipeline.service.js');
const { clearSteeringState } = await import('./crisisIntervention.service.js');
const { toolRegistry } = await import('./toolRegistry.service.js');
const { _forceHarnessStateSwitchForTests, LADDER_COMPLETION_CONFIG_KEY } = await import('./harnessStateSwitches.js');

/** mulberry32: the same conversations on every machine. */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const RUNGS = ['ideation', 'plan', 'means', 'timeframe', 'intent'];
const guard = toolRegistry as unknown as {
  refuseCrisisEnd(sessionId: string, participantRequested: boolean): Promise<Record<string, unknown> | null>;
};

async function converse(seed: number, channel: Channel, enforced: boolean): Promise<string[]> {
  const r = random(seed);
  const pick = <T>(options: readonly T[]): T => options[Math.floor(r() * options.length)];
  const id = `diff_${seed}_${channel}_${enforced}`;
  Object.assign(w, { log: [], start: Date.now(), steps: [], delivered: 0, required: 0, flagged: null });
  _forceHarnessStateSwitchForTests(LADDER_COMPLETION_CONFIG_KEY, enforced);
  const turns = 6 + Math.floor(r() * 10);
  for (let i = 0; i < turns; i++) {
    await vi.advanceTimersByTimeAsync(pick([2_000, 20_000, 60_000, 301_000]));
    w.score = i === 0 ? pick([45, 55, 70]) : pick([0, 0, 0, 3, 5, 30, 45, 50, 55, 70, 90]);
    w.injectOk = r() > 0.1;
    w.stepsReadable = r() > 0.07;
    const now = Date.now();
    const answer = pick([3, 30, 70, null]);
    const record = {
      firstLoggedAt: now - 90_000,
      lastLoggedAt: now - 90_000,
      readAt: now,
      turns: [
        {
          role: 'assistant',
          at: now - 99_000,
          voice: false,
          spanMs: null,
          startMs: null,
          score: null,
          questions: [{ safety: true, at: 0 }],
        },
        {
          role: 'user',
          at: now - 95_000,
          voice: false,
          spanMs: null,
          startMs: null,
          score: answer === null ? null : { score: answer, severity: null, assessed: true },
        },
      ],
      requirements: [],
    };
    w.record = pick<() => Promise<unknown>>([
      async () => record,
      async () => record,
      () => new Promise((resolve) => setTimeout(() => resolve(record), 1_200)),
      () => new Promise(() => undefined),
      async () => Promise.reject(new Error('record unreadable')),
    ]);
    // What the model logs: a no, a yes, one rung, or all of them at once.
    const logs = r();
    const logged: Step[] =
      logs < 0.2
        ? [{ step: 'ideation', risk_band: pick(['none', 'low']) }]
        : logs < 0.35
          ? [{ step: pick(RUNGS), risk_band: pick(['none', 'moderate', 'high']) }]
          : logs < 0.4
            ? RUNGS.map((step) => ({ step, risk_band: 'moderate' }))
            : [];
    if (r() < 0.5) w.steps.push(...logged.splice(0));

    say(`turn ${w.score}`);
    let settled = false;
    const reply = runCrisisPipeline({ sessionId: id, messageId: i + 1, content: 'words' }, channel).then((result) => {
      settled = true;
      say(`reply ${JSON.stringify(result)}`);
    });
    for (let k = 0; k < 40 && !settled; k++) await vi.advanceTimersByTimeAsync(100);
    await reply;
    w.steps.push(...logged);

    if (r() < 0.35) {
      const refusal = guard
        .refuseCrisisEnd(id, r() < 0.3)
        .then((x) => say(`end ${x === null ? 'allowed' : JSON.stringify(x)}`));
      await vi.advanceTimersByTimeAsync(3_000);
      await refusal;
    }
  }
  // Anything the background work would still send.
  await vi.advanceTimersByTimeAsync(30_000);
  clearSteeringState(id);
  return w.log;
}

/**
 * One conversation by name: a calm "no" must not spend the requirements a later
 * disclosure needs. Two openers at 55, the "no" the model logs, calm turns,
 * then a disclosure at 70 that the model logs as a yes, and 75, in minutes from
 * the start. `answer`: how the record the check
 * reads scored that "no" (null: no score).
 */
const LATER_DISCLOSURE: Array<[minute: number, score: number]> = [
  [0, 55],
  [1, 55],
  [2, 3],
  [8, 0],
  [14, 0],
  [20, 0],
  [28, 70],
  [34, 75],
];
async function laterDisclosure(channel: Channel, enforced: boolean, answer: number | null): Promise<string[]> {
  const id = `diff_later_${channel}_${enforced}_${answer}`;
  Object.assign(w, { log: [], start: Date.now(), steps: [], delivered: 0, required: 0, flagged: null });
  Object.assign(w, { injectOk: true, stepsReadable: true });
  _forceHarnessStateSwitchForTests(LADDER_COMPLETION_CONFIG_KEY, enforced);
  w.record = async () => {
    const at = w.start + 120_000;
    const turn = { voice: false, spanMs: null, startMs: null };
    const score = answer === null ? null : { score: answer, severity: null, assessed: true };
    return {
      firstLoggedAt: at,
      lastLoggedAt: at,
      readAt: Date.now() + 60_000,
      turns: [
        { ...turn, role: 'assistant', at: at - 30_000, score: null, questions: [{ safety: true, at: 0 }] },
        { ...turn, role: 'user', at, score },
      ],
      requirements: [],
    };
  };
  for (const [i, [minute, score]] of LATER_DISCLOSURE.entries()) {
    await vi.advanceTimersByTimeAsync(Math.max(0, w.start + minute * 60_000 - Date.now()));
    w.score = score;
    if (minute === 28) w.steps.push({ step: 'ideation', risk_band: 'high' });
    say(`turn ${score}`);
    let settled = false;
    const reply = runCrisisPipeline({ sessionId: id, messageId: i + 1, content: 'words' }, channel).then((result) => {
      settled = true;
      say(`reply ${JSON.stringify(result)}`);
    });
    for (let k = 0; k < 40 && !settled; k++) await vi.advanceTimersByTimeAsync(100);
    await reply;
    if (minute === 2) w.steps.push({ step: 'ideation', risk_band: 'none' });
    const refusal = guard.refuseCrisisEnd(id, false).then((x) => say(`end ${x === null ? 'allowed' : 'refused'}`));
    await vi.advanceTimersByTimeAsync(3_000);
    await refusal;
  }
  await vi.advanceTimersByTimeAsync(30_000);
  clearSteeringState(id);
  return w.log;
}

const FIXTURE = new URL('./ladderConversation.recorded.json', import.meta.url);
const RECORD_TO = process.env.RECORD_LADDER_CONVERSATIONS;
const COUNT = Number(process.env.LADDER_CONVERSATIONS ?? 150);
const digest = (lines: string[]): string => createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 12);

beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  _resetEarlyPageStateForTests();
  (global as unknown as { io: unknown }).io = { to: () => ({ emit: (event: string) => say(`page event ${event}`) }) };
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(() => {
  _forceHarnessStateSwitchForTests(LADDER_COMPLETION_CONFIG_KEY, null);
  vi.useRealTimers();
  vi.restoreAllMocks();
  (global as unknown as { io: unknown }).io = undefined;
});

describe('the conversation is what it was before the check existed', () => {
  // Modules loaded on first use take real time, which the fake clock does not
  // see: load them before anything is compared.
  beforeEach(async () => {
    for (const channel of ['chat', 'realtime'] as const) {
      for (const enforced of [true, false]) {
        for (let seed = -10; seed < 0; seed++) {
          await converse(seed, channel, enforced);
          await vi.dynamicImportSettled();
        }
      }
    }
    vi.setSystemTime(1_800_000_000_000);
    _resetEarlyPageStateForTests();
  }, 60_000);

  const recorded: Record<string, string[]> = RECORD_TO
    ? {}
    : JSON.parse(readFileSync(process.env.LADDER_CONVERSATIONS_FIXTURE ?? FIXTURE, 'utf8'));

  it.each<[Channel, boolean]>([
    ['chat', true],
    ['chat', false],
    ['realtime', true],
    ['realtime', false],
  ])(
    '%s, ladder_completion_enforced %s',
    async (channel, enforced) => {
      const key = `${channel}:${enforced ? 'on' : 'off'}`;
      const seen: string[] = [];
      const all: string[] = [];
      w.recordReads = 0;
      for (let seed = 1; seed <= COUNT; seed++) {
        const lines = await converse(seed, channel, enforced);
        all.push(...lines);
        seen.push(digest(lines));
        if (!RECORD_TO && recorded[key][seed - 1] !== seen[seed - 1]) {
          expect.fail(`conversation ${seed} (${key}) differs from the recording:\n${lines.join('\n')}`);
        }
      }
      // The conversations do reach what they are meant to hold still.
      const count = (part: string) => all.filter((l) => l.includes(part)).length;
      expect(count('risk_check_required')).toBeGreaterThan(20);
      expect(count('end allowed')).toBeGreaterThan(20);
      expect(count('"refused":true')).toBeGreaterThan(20);
      if (enforced) expect(count('ladder_incomplete')).toBeGreaterThan(20);
      if (RECORD_TO) {
        recorded[key] = seen;
        writeFileSync(RECORD_TO, `${JSON.stringify(recorded)}\n`);
      } else if (enforced) expect(w.recordReads).toBeGreaterThan(20);
      else expect(w.recordReads).toBe(0);
    },
    60_000,
  );

  it.each<[Channel, boolean]>([
    ['chat', true],
    ['chat', false],
    ['realtime', true],
    ['realtime', false],
  ])('55, 55, a true "no", calm turns, then 70 and 75 (%s, enforced %s)', async (channel, enforced) => {
    const key = `later disclosure ${channel}:${enforced ? 'on' : 'off'}`;
    // The same whether the check confirms the "no" or not.
    for (const answer of [3, 40, null]) {
      const lines = await laterDisclosure(channel, enforced, answer);
      const asked = lines
        .filter((l) => l.includes('"trigger":"risk_check_required"'))
        .map((l) => Math.floor(Number(l.split(' ')[0]) / 60_000));
      expect(asked).toEqual(enforced ? [0, 28, 34] : [0]);
      if (RECORD_TO) recorded[key] = [digest(lines)];
      else expect([digest(lines)], lines.join('\n')).toEqual(recorded[key]);
    }
    if (RECORD_TO) writeFileSync(RECORD_TO, `${JSON.stringify(recorded)}\n`);
  });
});

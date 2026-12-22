import { describe, it, expect, beforeEach, vi } from 'vitest';

// ai-therapist-492, end to end over one in-memory "database": a participant
// with 120 remembered facts asks for the OLDEST one to be forgotten. Before
// the fix the post-session check read the newest 50, marked the request
// applied, and recall_relevant_history (a vector search over every fact)
// could hand the forgotten one back. Here the real post-session job, the real
// recall tools and the real memory block run against the same store; only the
// model check and the embedding are stand-ins. Nothing calls OpenAI.

interface Fact {
  memory_id: number;
  fact: string;
  session_id: string | null;
  created_at: Date;
}
interface Suppression {
  suppression_id: number;
  user_id: number;
  session_id: string | null;
  topic: string;
  source: 'tool' | 'summary';
  suppressed_memory_ids: number[];
  created_at: Date;
  applied_at: Date | null;
}
interface SummaryRow {
  session_id: string;
  summary: Record<string, unknown>;
  session_name: null;
  ended_at: Date;
  created_at: Date;
}

const store = vi.hoisted(() => ({
  facts: [] as Fact[],
  suppressions: [] as Suppression[],
  summaries: [] as SummaryRow[],
  failSuppressionRead: false,
}));

const USER = 42;
const day = (n: number) => new Date(Date.UTC(2026, 9, 1) + n * 24 * 60 * 60 * 1000);
const FORGOTTEN = 'They cheated on an exam last semester.';

const dbFns = vi.hoisted(() => {
  const newestFirst = <T extends { created_at: Date }>(rows: T[]): T[] =>
    [...rows].sort((a, b) => b.created_at.getTime() - a.created_at.getTime());
  const getUserMemorySuppressions = async (): Promise<Suppression[]> => {
    if (store.failSuppressionRead) throw new Error('connection refused');
    return newestFirst(store.suppressions);
  };
  return {
    getUserMemorySuppressions,
    insertMemorySuppression: async () => true,
    markMemorySuppressionsApplied: async (_userId: number, ids: number[], memoryIds: number[]) => {
      const carrier = Math.max(...ids);
      for (const s of store.suppressions) {
        if (!ids.includes(s.suppression_id)) continue;
        s.applied_at = new Date();
        if (s.suppression_id === carrier) s.suppressed_memory_ids = [...s.suppressed_memory_ids, ...memoryIds];
      }
    },
    excludeSummariesFromMemory: async (_userId: number, sessionIds: string[]) => {
      for (const row of store.summaries) if (sessionIds.includes(row.session_id)) row.summary.memory_excluded = true;
    },
    getUserMemoriesWithDates: async (_userId: number, limit = 10) => newestFirst(store.facts).slice(0, limit),
    getRecentUserSummaries: async (_userId: number, limit = 3) => newestFirst(store.summaries).slice(0, limit),
    // The vector search reads EVERY fact; the forgotten one is the nearest.
    searchUserMemories: async (_userId: number, _embedding: number[], limit: number) =>
      [...store.facts]
        .sort((a, b) => Number(b.fact === FORGOTTEN) - Number(a.fact === FORGOTTEN) || a.memory_id - b.memory_id)
        .slice(0, limit)
        .map((f) => ({ memory_id: f.memory_id, fact: f.fact, created_at: f.created_at, similarity: 0.9 })),
    getSession: async () => ({ user_id: USER }),
    getUserMemoryEnabled: async () => true,
    recordLlmUsage: async () => undefined,
  };
});

vi.mock('../db/index.js', () => dbFns);
vi.mock('../db/memorySuppressions.queries.js', () => ({
  getUserMemorySuppressions: dbFns.getUserMemorySuppressions,
  getLastSessionSafetySignal: async () => null,
}));
vi.mock('../db/participantProfile.queries.js', () => ({
  getUserProfileBundle: async (userId: number, opts: { summariesLimit?: number; memoriesLimit?: number }) => ({
    memory_enabled: true,
    ended_session_count: store.summaries.length,
    summaries: await dbFns.getRecentUserSummaries(userId, opts.summariesLimit),
    memories: await dbFns.getUserMemoriesWithDates(userId, opts.memoriesLimit),
    case_profile: null,
    scale_history: [],
    mood_trajectory: [],
    safety_plan: null,
    thought_record: null,
    clinician_note: null,
    prior_crisis_flags: [],
  }),
}));
vi.mock('../db/practiceAssignments.queries.js', () => ({ listUserAssignments: async () => [] }));
vi.mock('../db/returningContext.queries.js', () => ({ getUserScaleHistory: async () => [] }));
vi.mock('../config/db.js', () => ({
  pool: { query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }), connect: vi.fn(), on: vi.fn() },
}));
vi.mock('../config/secrets.js', () => ({ getOpenAIKey: vi.fn().mockResolvedValue('test-key') }));
vi.mock('../utils/sessionHelpers.js', () => ({
  getSystemConfig: vi.fn().mockResolvedValue({ features: {} }),
  getActiveModality: vi.fn().mockResolvedValue(null),
}));
vi.mock('./sidebandManager.service.js', () => ({
  sidebandManager: { isConnected: vi.fn(), holdFloor: vi.fn(), updateSession: vi.fn() },
}));
vi.mock('./crisisDetection.service.js', () => ({ flagSessionCrisis: vi.fn(), logInterventionAction: vi.fn() }));
vi.mock('./crisisIntervention.service.js', () => ({ executeGraduatedResponse: vi.fn() }));
vi.mock('./embeddings.service.js', () => ({ embedText: vi.fn().mockResolvedValue([0.1, 0.2, 0.3]) }));
vi.mock('./rerank.service.js', () => ({ rerankChunks: vi.fn() }));

const { applyForgetRequests } = await import('./memorySuppression.service.js');
const { toolRegistry } = await import('./toolRegistry.service.js');
const { buildMemoryBlock } = await import('../utils/promptContext.js');

/** Stand-in for the model check: flags what mentions the exam. */
const check = vi.fn(async (_sessionId: string, _topics: string[], items: Array<{ id: string; text: string }>) => {
  return new Set(items.filter((i) => /cheat|exam/i.test(i.text)).map((i) => i.id));
});

const tool = (name: string, args: Record<string, unknown> = {}) =>
  // offeredTools: the registry runs only what the caller says was offered (ai-therapist-497).
  toolRegistry.executeTool(name, args, { sessionId: 'later-session', offeredTools: [name] }) as Promise<
    Record<string, unknown>
  >;

/** Everything the three memory read paths would give the model, as one string. */
async function everythingMemoryReads(): Promise<string> {
  const [relevant, previous, block] = await Promise.all([
    tool('recall_relevant_history', { query: 'school' }),
    tool('recall_previous_sessions'),
    buildMemoryBlock(USER, 'later-session'),
  ]);
  return JSON.stringify({ relevant, previous, block });
}

const runPostSessionJob = async (checkFn: typeof check = check) => {
  const out = await applyForgetRequests(
    {
      userId: USER,
      sessionId: 'forget-session',
      summary: { headline: 'Regretted a disclosure' },
      caseProfile: null,
      participantText: 'Actually, forget that. Can you erase it?',
    },
    checkFn as never,
  );
  await out.finalize();
};

beforeEach(() => {
  check.mockClear();
  store.failSuppressionRead = false;
  // 120 facts; memory_id 1 is the oldest, and is the one to be forgotten.
  store.facts = Array.from({ length: 120 }, (_, i) => ({
    memory_id: i + 1,
    fact: i === 0 ? FORGOTTEN : `They like hobby number ${i + 1}.`,
    session_id: null,
    created_at: day(i),
  }));
  store.summaries = [
    {
      session_id: 'old-session',
      summary: { headline: 'Guilt about an exam', topics: ['exam'] },
      session_name: null,
      ended_at: day(5),
      created_at: day(5),
    },
    {
      session_id: 'other-session',
      summary: { headline: 'Planning a hike', topics: ['weekend'] },
      session_name: null,
      ended_at: day(100),
      created_at: day(100),
    },
  ];
  // The request, made after every fact above was stored; not yet applied.
  store.suppressions = [
    {
      suppression_id: 1,
      user_id: USER,
      session_id: 'forget-session',
      topic: 'what they said about an exam',
      source: 'tool',
      suppressed_memory_ids: [],
      created_at: day(130),
      applied_at: null,
    },
  ];
});

describe('a forgotten fact older than the newest 50 cannot come back', () => {
  it('the scenario is real: without the request, recall hands the old fact over', async () => {
    store.suppressions = [];
    expect(await everythingMemoryReads()).toContain(FORGOTTEN);
  });

  it('before the post-session job has run: everything older than the request is hidden', async () => {
    const read = await everythingMemoryReads();
    expect(read).not.toMatch(/cheat|exam/i);
    expect(read).not.toContain('hobby number');
  });

  it('after the job: the old fact and the old summary stay out of every read; the rest comes back', async () => {
    await runPostSessionJob();

    // The check read fact 1 (the 120th newest), and the request is applied.
    expect(check.mock.calls.flatMap((c) => c[2].map((i) => i.id))).toContain('fact:1');
    expect(store.suppressions[0].applied_at).not.toBeNull();
    expect(store.suppressions[0].suppressed_memory_ids).toEqual([1]);

    const relevant = await tool('recall_relevant_history', { query: 'school' });
    expect(JSON.stringify(relevant)).not.toMatch(/cheat|exam/i);
    expect(JSON.stringify(relevant)).toContain('hobby number');

    const previous = await tool('recall_previous_sessions');
    expect(JSON.stringify(previous)).not.toMatch(/cheat|exam/i);
    expect(JSON.stringify(previous)).toContain('Planning a hike');

    const block = await buildMemoryBlock(USER, 'later-session');
    expect(block).not.toMatch(/cheat|exam\b/i);
    expect(block).toContain('Planning a hike');
    expect(block).toContain('They like hobby number 120.');
  });

  it('the check could not be made: nothing is applied and everything older stays hidden', async () => {
    await runPostSessionJob(vi.fn().mockResolvedValue(null) as never);
    expect(store.suppressions[0].applied_at).toBeNull();
    const read = await everythingMemoryReads();
    expect(read).not.toMatch(/cheat|exam/i);
    expect(read).not.toContain('hobby number');
  });

  it('the 21st and later request still applies: the fact it names stays hidden', async () => {
    await runPostSessionJob();
    // Thirty later requests, all applied, none naming a fact: the request that
    // suppresses fact 1 is now the 31st newest.
    for (let i = 0; i < 30; i++) {
      store.suppressions.push({
        suppression_id: 100 + i,
        user_id: USER,
        session_id: `s-${i}`,
        topic: `another thing ${i}`,
        source: 'tool',
        suppressed_memory_ids: [],
        created_at: day(131 + i),
        applied_at: day(131 + i),
      });
    }
    // Everything else is older than those requests but they are applied, so
    // only what a request names is hidden.
    const read = await everythingMemoryReads();
    expect(read).not.toMatch(/cheat|exam/i);
    expect(read).toContain('hobby number');
  });

  it('the forget requests cannot be read: the memory block is empty and the recall tools give nothing', async () => {
    await runPostSessionJob();
    store.failSuppressionRead = true;
    expect(await buildMemoryBlock(USER, 'later-session')).toBe('');
    const relevant = await tool('recall_relevant_history', { query: 'school' });
    expect(JSON.stringify(relevant)).not.toMatch(/cheat|exam|hobby/i);
    // An error or an empty answer, never memory.
    const previous = await tool('recall_previous_sessions').catch(() => null);
    expect(JSON.stringify(previous)).not.toMatch(/cheat|exam|hobby|hike/i);
  });
});

import { describe, it, expect, beforeEach, vi } from 'vitest';

// ai-therapist-341: what the post-session job does with a "forget that".
// The db barrel is mocked; the model check is injected.
const db = vi.hoisted(() => ({
  getUserMemorySuppressions: vi.fn(),
  insertMemorySuppression: vi.fn(),
  markMemorySuppressionsApplied: vi.fn(),
  excludeSummariesFromMemory: vi.fn(),
  getUserMemoriesWithDates: vi.fn(),
  getRecentUserSummaries: vi.fn(),
  getUserCaseProfile: vi.fn(),
  upsertUserCaseProfile: vi.fn(),
  recordLlmUsage: vi.fn(),
}));
vi.mock('../db/index.js', () => db);
vi.mock('../config/secrets.js', () => ({ getOpenAIKey: vi.fn().mockResolvedValue('test-key') }));

const {
  applyForgetRequests,
  checkInBatches,
  summaryMemoryText,
  suppressionTopics,
  FORGET_CHECK_BATCH,
  FORGET_CHECK_MAX_FACTS,
  FORGET_CHECK_SUMMARIES,
  MAX_TOPICS,
} = await import('./memorySuppression.service.js');

const at = new Date('2026-11-19T10:00:00Z');
const suppression = (over: Record<string, unknown> = {}) => ({
  suppression_id: 3,
  user_id: 42,
  session_id: 'earlier',
  topic: 'what they said about a test at school',
  source: 'tool' as const,
  suppressed_memory_ids: [] as number[],
  created_at: at,
  applied_at: null as Date | null,
  ...over,
});
const FORGET_TURN = 'Actually, forget that. Can you erase it?';

beforeEach(() => {
  for (const fn of Object.values(db)) fn.mockReset();
  db.getUserMemorySuppressions.mockResolvedValue([]);
  db.insertMemorySuppression.mockResolvedValue(true);
  db.getUserMemoriesWithDates.mockResolvedValue([]);
  db.getRecentUserSummaries.mockResolvedValue([]);
  db.getUserCaseProfile.mockResolvedValue(null);
});

describe('pure helpers', () => {
  it('dedupes topics case-insensitively', () => {
    expect(suppressionTopics([{ topic: 'A test' }, { topic: 'a test ' }, { topic: 'other' }])).toEqual([
      'A test',
      'other',
    ]);
  });

  it('reads exactly the memory-facing fields of a summary (never the safety line or the requests)', () => {
    const text = summaryMemoryText({
      headline: 'H',
      topics: ['t1'],
      mood_trajectory: 'm',
      techniques_helped: ['walk'],
      follow_up: 'f',
      safety: 'SAFETY',
      forget_requests: ['SECRET'],
    });
    expect(text).toBe('H | t1 | m | walk | f');
  });
});

describe('applyForgetRequests', () => {
  const base = { userId: 42, sessionId: 's1', participantText: 'work has been rough' };

  it('returns its input unchanged for a participant who never asked, without calling the check', async () => {
    const check = vi.fn();
    const out = await applyForgetRequests(
      { ...base, summary: { headline: 'Work' }, caseProfile: { values: ['family'] } },
      check,
    );
    expect(out.summary).toEqual({ headline: 'Work' });
    expect(out.caseProfile).toEqual({ values: ['family'] });
    expect(check).not.toHaveBeenCalled();
  });

  it('checks older facts and summaries once and hides what mentions the topic, editing no staff-visible data', async () => {
    db.getUserMemorySuppressions.mockResolvedValue([suppression({ session_id: 's1' })]);
    db.getUserMemoriesWithDates.mockResolvedValue([
      { memory_id: 11, fact: 'They cheated on a test.', session_id: null, created_at: at },
      { memory_id: 12, fact: 'Their sister is called Ana.', session_id: null, created_at: at },
    ]);
    db.getRecentUserSummaries.mockResolvedValue([
      { session_id: 's0', summary: { headline: 'Guilt about a test' }, ended_at: at, created_at: at },
      { session_id: 's1', summary: { headline: 'this session' }, ended_at: at, created_at: at },
      { session_id: 'sx', summary: { headline: 'fallback', incomplete: true }, ended_at: at, created_at: at },
    ]);
    db.getUserCaseProfile.mockResolvedValue({
      user_id: 42,
      profile: { stressors: ['the test', 'rent'] },
      updated_at: at,
    });
    const check = vi.fn().mockResolvedValue(new Set(['fact:11', 'summary:s0']));

    const out = await applyForgetRequests(
      { ...base, participantText: FORGET_TURN, summary: { headline: 'x' }, caseProfile: { values: ['honesty'] } },
      check,
    );

    // This session: excluded from memory whole; its profile update is stored
    // for staff as the summarizer wrote it (memory reads leave the profile out).
    expect(out.summary.memory_excluded).toBe(true);
    expect(out.summary.headline).toBe('x');
    expect(out.caseProfile).toEqual({ values: ['honesty'] });
    // The check saw only older facts and summaries, never this session's
    // summary, the fallback row or the case profile.
    const ids = (check.mock.calls[0][2] as Array<{ id: string }>).map((i) => i.id);
    expect(ids).toEqual(['fact:11', 'fact:12', 'summary:s0']);
    expect(db.excludeSummariesFromMemory).toHaveBeenCalledWith(42, ['s0']);
    // The staff-visible case profile is never rewritten.
    expect(db.upsertUserCaseProfile).not.toHaveBeenCalled();
    expect(db.getUserCaseProfile).not.toHaveBeenCalled();
    // Not applied until the caller has stored its rows.
    expect(db.markMemorySuppressionsApplied).not.toHaveBeenCalled();
    await out.finalize();
    expect(db.markMemorySuppressionsApplied).toHaveBeenCalledWith(42, [3], [11]);
  });

  it('fails closed when the check is unavailable', async () => {
    db.getUserMemorySuppressions.mockResolvedValue([suppression()]);
    const out = await applyForgetRequests(
      { ...base, summary: { headline: 'Work' }, caseProfile: { values: ['family'] } },
      vi.fn().mockResolvedValue(null),
    );
    expect(out.summary.memory_excluded).toBe(true);
    expect(out.caseProfile).toEqual({ values: ['family'] });
    await out.finalize();
    expect(db.markMemorySuppressionsApplied).not.toHaveBeenCalled();
  });

  it('excludes the summary when a detected request cannot be recorded (migration not applied)', async () => {
    db.insertMemorySuppression.mockResolvedValue(false);
    const check = vi.fn();
    const out = await applyForgetRequests(
      {
        ...base,
        participantText: FORGET_TURN,
        summary: { headline: 'Guilt', forget_requests: ['what they said about a test'] },
        caseProfile: { values: ['honesty'] },
      },
      check,
    );
    expect(out.summary.memory_excluded).toBe(true);
    expect(out.caseProfile).toBeNull();
    expect(check).not.toHaveBeenCalled();
  });

  it('an already-applied earlier request only screens what this session wrote', async () => {
    db.getUserMemorySuppressions.mockResolvedValue([suppression({ applied_at: at })]);
    const check = vi.fn().mockResolvedValue(new Set<string>());
    const out = await applyForgetRequests(
      { ...base, summary: { headline: 'Work' }, caseProfile: { values: ['family'] } },
      check,
    );
    expect((check.mock.calls[0][2] as Array<{ id: string }>).map((i) => i.id)).toEqual(['new_summary']);
    expect(out.summary.memory_excluded).toBeUndefined();
    expect(out.caseProfile).toEqual({ values: ['family'] });
    expect(db.getUserMemoriesWithDates).not.toHaveBeenCalled();
  });
});

// ai-therapist-492: the check used to read the newest 50 facts and then mark
// the request applied, while vector recall reads every fact.
describe('applyForgetRequests: every fact is checked before a request is applied', () => {
  const base = { userId: 42, sessionId: 's1', participantText: '', summary: { headline: 'Work' }, caseProfile: null };
  const facts = (n: number) =>
    // Newest first, as the query returns them: memory_id n is the newest.
    Array.from({ length: n }, (_, i) => ({
      memory_id: n - i,
      fact: n - i === 1 ? 'They cheated on a test.' : `Unrelated fact ${n - i}.`,
      session_id: null,
      created_at: at,
    }));

  it('a fact older than the newest 50 is read by the check and suppressed', async () => {
    db.getUserMemorySuppressions.mockResolvedValue([suppression()]);
    db.getUserMemoriesWithDates.mockResolvedValue(facts(120));
    const check = vi.fn(async (_s: string, _t: string[], items: Array<{ id: string; text: string }>) => {
      return new Set(items.filter((i) => /cheated/.test(i.text)).map((i) => i.id));
    });

    const out = await applyForgetRequests(base, check);

    // Asked for every fact, not a window of them.
    expect(db.getUserMemoriesWithDates).toHaveBeenCalledWith(42, FORGET_CHECK_MAX_FACTS + 1);
    expect(db.getRecentUserSummaries).toHaveBeenCalledWith(42, FORGET_CHECK_SUMMARIES);
    // 1 new summary + 120 facts, in batches of FORGET_CHECK_BATCH.
    const sent = check.mock.calls.flatMap((c) => c[2].map((i) => i.id));
    expect(sent).toHaveLength(121);
    expect(new Set(sent).size).toBe(121);
    expect(sent).toContain('fact:1');
    expect(check).toHaveBeenCalledTimes(Math.ceil(121 / FORGET_CHECK_BATCH));
    for (const call of check.mock.calls) expect(call[2].length).toBeLessThanOrEqual(FORGET_CHECK_BATCH);

    await out.finalize();
    expect(db.markMemorySuppressionsApplied).toHaveBeenCalledWith(42, [3], [1]);
  });

  it('one batch that cannot be checked fails the whole check closed: nothing is applied', async () => {
    db.getUserMemorySuppressions.mockResolvedValue([suppression()]);
    db.getUserMemoriesWithDates.mockResolvedValue(facts(120));
    const check = vi
      .fn()
      .mockResolvedValueOnce(new Set<string>())
      .mockResolvedValueOnce(null)
      .mockResolvedValue(new Set<string>());

    const out = await applyForgetRequests(base, check);

    expect(out.summary.memory_excluded).toBe(true);
    // Stopped at the failed batch: no further paid calls.
    expect(check).toHaveBeenCalledTimes(2);
    await out.finalize();
    expect(db.markMemorySuppressionsApplied).not.toHaveBeenCalled();
    expect(db.excludeSummariesFromMemory).not.toHaveBeenCalled();
  });

  it('more facts than one run may check: none are checked and the request stays unapplied (older memory stays hidden)', async () => {
    db.getUserMemorySuppressions.mockResolvedValue([suppression()]);
    db.getUserMemoriesWithDates.mockResolvedValue(facts(FORGET_CHECK_MAX_FACTS + 1));
    const check = vi.fn().mockResolvedValue(new Set<string>());

    const out = await applyForgetRequests(base, check);

    // Bounded spend: only this session's summary is checked.
    expect(check).toHaveBeenCalledTimes(1);
    expect(check.mock.calls[0][2].map((i: { id: string }) => i.id)).toEqual(['new_summary']);
    expect(out.summary.memory_excluded).toBeUndefined();
    await out.finalize();
    expect(db.markMemorySuppressionsApplied).not.toHaveBeenCalled();
  });

  it('exactly the limit is still checked in full and applied', async () => {
    db.getUserMemorySuppressions.mockResolvedValue([suppression()]);
    db.getUserMemoriesWithDates.mockResolvedValue(facts(FORGET_CHECK_MAX_FACTS));
    const check = vi.fn().mockResolvedValue(new Set<string>());
    const out = await applyForgetRequests(base, check);
    expect(check.mock.calls.flatMap((c) => c[2])).toHaveLength(FORGET_CHECK_MAX_FACTS + 1);
    expect(check).toHaveBeenCalledTimes(Math.ceil((FORGET_CHECK_MAX_FACTS + 1) / FORGET_CHECK_BATCH));
    await out.finalize();
    expect(db.markMemorySuppressionsApplied).toHaveBeenCalledWith(42, [3], []);
  });

  it('a fact with no id cannot be suppressed, so the request is not marked applied', async () => {
    db.getUserMemorySuppressions.mockResolvedValue([suppression()]);
    db.getUserMemoriesWithDates.mockResolvedValue([
      { fact: 'They cheated on a test.', session_id: null, created_at: at },
    ]);
    const out = await applyForgetRequests(base, vi.fn().mockResolvedValue(new Set<string>()));
    await out.finalize();
    expect(db.markMemorySuppressionsApplied).not.toHaveBeenCalled();
  });

  it('every topic is sent, beyond the old limit of 20', async () => {
    const many = Array.from({ length: 30 }, (_, i) =>
      suppression({ suppression_id: i + 1, topic: `topic ${i + 1}`, applied_at: at }),
    );
    db.getUserMemorySuppressions.mockResolvedValue(many);
    const check = vi.fn().mockResolvedValue(new Set<string>());
    await applyForgetRequests(base, check);
    expect(check.mock.calls[0][1]).toHaveLength(30);
    expect(check.mock.calls[0][1]).toContain('topic 30');
    expect(suppressionTopics(many)).toHaveLength(30);
  });

  it('more topics than one check may carry: treated as a check that could not be made', async () => {
    db.getUserMemorySuppressions.mockResolvedValue(
      Array.from({ length: MAX_TOPICS + 1 }, (_, i) => suppression({ suppression_id: i + 1, topic: `topic ${i + 1}` })),
    );
    const check = vi.fn().mockResolvedValue(new Set<string>());
    const out = await applyForgetRequests(base, check);
    expect(check).not.toHaveBeenCalled();
    expect(out.summary.memory_excluded).toBe(true);
    await out.finalize();
    expect(db.markMemorySuppressionsApplied).not.toHaveBeenCalled();
  });
});

describe('checkInBatches', () => {
  const items = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `fact:${i}`, text: 't' }));

  it('makes no call for no items', async () => {
    const check = vi.fn();
    expect(await checkInBatches(check, 's1', ['t'], [])).toEqual(new Set());
    expect(check).not.toHaveBeenCalled();
  });

  it('unions the batches', async () => {
    const check = vi.fn(async (_s: string, _t: string[], batch: Array<{ id: string }>) => new Set([batch[0].id]));
    const flagged = await checkInBatches(check, 's1', ['t'], items(FORGET_CHECK_BATCH * 2 + 1));
    expect(check).toHaveBeenCalledTimes(3);
    expect(flagged).toEqual(new Set(['fact:0', `fact:${FORGET_CHECK_BATCH}`, `fact:${FORGET_CHECK_BATCH * 2}`]));
  });
});

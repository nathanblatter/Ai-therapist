import { describe, it, expect, vi, beforeEach } from 'vitest';

const { poolQueryMock, clientQueryMock, releaseMock } = vi.hoisted(() => ({
  poolQueryMock: vi.fn(),
  clientQueryMock: vi.fn(),
  releaseMock: vi.fn(),
}));
vi.mock('../config/db.js', () => ({
  pool: {
    query: poolQueryMock,
    on: vi.fn(),
    connect: vi.fn(async () => ({ query: clientQueryMock, release: releaseMock })),
  },
}));

import {
  getHandoffRecord,
  getScreeningEvidence,
  getSessionAssessedPeak,
  getSessionHandoffLinks,
  markTextHandoffContinuation,
} from './textHandoff.queries.js';

beforeEach(() => {
  poolQueryMock.mockReset();
  releaseMock.mockReset();
  clientQueryMock.mockReset().mockImplementation(async (sql: string) => {
    if (/INSERT INTO crisis_events/.test(sql)) return { rows: [{ event_id: 1 }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  });
});

describe('markTextHandoffContinuation (ai-therapist-356)', () => {
  const calls = () => clientQueryMock.mock.calls.map((c) => [String(c[0]), c[1] as unknown[]] as const);

  it("flags the chat session at the incident's real severity and score", async () => {
    await markTextHandoffContinuation('chat_1', {
      severity: 'high',
      riskScore: 85,
      continuedFrom: 'live_A',
      reason: 'content',
    });
    expect(calls()[0][0]).toBe('BEGIN');
    const update = calls().find(([sql]) => /UPDATE therapy_sessions/.test(sql))!;
    expect(update[1]).toEqual(['chat_1', 'high', 85]);
    expect(update[0]).toMatch(/crisis_flagged = TRUE/);
    expect(update[0]).toMatch(/crisis_flagged_by = 'system'/);
    expect(calls().at(-1)![0]).toBe('COMMIT');
    expect(releaseMock).toHaveBeenCalled();
  });

  it('marks the flag as a continuation stamp, so the paging policy never reads it as a disclosure', async () => {
    await markTextHandoffContinuation('chat_1', {
      severity: 'high',
      riskScore: 85,
      continuedFrom: 'live_A',
      reason: 'content',
    });
    const insert = calls().find(([sql]) => /INSERT INTO crisis_events/.test(sql))!;
    const values = insert[1];
    // The factor db/paging.queries excludes (getParticipantFlagEvents) and
    // looks for (highFlagIsContinuationStampOnly).
    const factors = values.find((v) => typeof v === 'string' && v.includes('recovery_continuation'));
    expect(JSON.parse(factors as string)).toEqual(['recovery_continuation', 'text_handoff']);
    // trigger_method is CHECK-constrained to auto|manual|system|ai_tool.
    expect(values).toContain('system');
    expect(values).toContain('flagged');
    expect(
      values.some((v) => typeof v === 'string' && v.includes('live_A') && v.includes('not a new disclosure')),
    ).toBe(true);
  });

  it('a medium incident is stamped medium; an unknown score is stored empty', async () => {
    await markTextHandoffContinuation('chat_2', {
      severity: 'medium',
      riskScore: null,
      continuedFrom: 'live_B',
      reason: 'expired',
    });
    const update = calls().find(([sql]) => /UPDATE therapy_sessions/.test(sql))!;
    expect(update[1]).toEqual(['chat_2', 'medium', null]);
    const insert = calls().find(([sql]) => /INSERT INTO crisis_events/.test(sql))!;
    expect(insert[1]).toContain('medium');
    expect(insert[1].some((v) => typeof v === 'string' && v.includes('session time limit'))).toBe(true);
  });

  it('rolls back and throws when the event cannot be written', async () => {
    clientQueryMock.mockImplementation(async (sql: string) => {
      if (/INSERT INTO crisis_events/.test(sql)) throw new Error('check violation');
      return { rows: [], rowCount: 1 };
    });
    await expect(
      markTextHandoffContinuation('chat_3', { severity: 'high', riskScore: 80, continuedFrom: 'x', reason: 'content' }),
    ).rejects.toThrow('check violation');
    expect(clientQueryMock.mock.calls.map((c) => String(c[0]))).toContain('ROLLBACK');
    expect(releaseMock).toHaveBeenCalled();
  });
});

describe('hand-off link reads', () => {
  it('getHandoffRecord reads the stored decision, from an object or a JSON string', async () => {
    const details = {
      event: 'voice_cut_text_handoff',
      kind: 'checkin',
      severity: 'none',
      participantSeverity: 'high',
      reason: 'content',
      from: 'live_A',
    };
    poolQueryMock.mockResolvedValue({ rows: [{ details }] });
    expect(await getHandoffRecord('chat_1')).toEqual({
      kind: 'checkin',
      severity: 'none',
      participantSeverity: 'high',
      reason: 'content',
      from: 'live_A',
    });
    // The browser fallback's row on a chat whose cut session was not linkable
    // has no `from`, and is still this chat's hand-off.
    expect(String(poolQueryMock.mock.calls[0][0])).toMatch(/action_details->>'role' = 'continuation'/);
    poolQueryMock.mockResolvedValue({ rows: [{ details: { ...details, kind: 'crisis', from: undefined } }] });
    expect(await getHandoffRecord('chat_1')).toMatchObject({ kind: 'crisis', from: null });
    poolQueryMock.mockResolvedValue({ rows: [{ details: { ...details, participantSeverity: undefined } }] });
    expect((await getHandoffRecord('chat_1'))?.participantSeverity).toBeNull();
    poolQueryMock.mockResolvedValue({ rows: [{ details }] });
    poolQueryMock.mockResolvedValue({ rows: [{ details: JSON.stringify(details) }] });
    expect((await getHandoffRecord('chat_1'))?.kind).toBe('checkin');
    poolQueryMock.mockResolvedValue({ rows: [] });
    expect(await getHandoffRecord('chat_plain')).toBeNull();
    poolQueryMock.mockResolvedValue({ rows: [{ details: '{not json' }] });
    expect(await getHandoffRecord('chat_bad')).toBeNull();
  });

  it('getSessionHandoffLinks returns the link rows for the admin view, skipping a row that does not parse', async () => {
    const at = new Date('2026-11-19T21:40:00Z');
    poolQueryMock.mockResolvedValue({
      rows: [
        {
          performed_at: at,
          details: { event: 'voice_cut_text_handoff', role: 'cut_session', to: 'chat_1', reason: 'content' },
        },
        { performed_at: at, details: '{broken' },
        { performed_at: at, details: JSON.stringify({ event: 'voice_resumed_from_text', from: 'chat_1' }) },
      ],
    });
    const links = await getSessionHandoffLinks('live_A');
    expect(links).toHaveLength(2);
    expect(links[0]).toMatchObject({ event: 'voice_cut_text_handoff', role: 'cut_session', to: 'chat_1', from: null });
    expect(links[1]).toMatchObject({ event: 'voice_resumed_from_text', from: 'chat_1' });
    expect(poolQueryMock.mock.calls[0][1]).toEqual(['live_A', ['voice_cut_text_handoff', 'voice_resumed_from_text']]);
  });

  it('getSessionAssessedPeak reads the stored bands, not a threshold', async () => {
    poolQueryMock.mockResolvedValue({ rows: [{ has_high: true, has_medium: true }] });
    expect(await getSessionAssessedPeak('c')).toBe('high');
    poolQueryMock.mockResolvedValue({ rows: [{ has_high: false, has_medium: true }] });
    expect(await getSessionAssessedPeak('c')).toBe('medium');
    poolQueryMock.mockResolvedValue({ rows: [{ has_high: false, has_medium: false }] });
    expect(await getSessionAssessedPeak('c')).toBe('none');
    expect(String(poolQueryMock.mock.calls[0][0])).not.toMatch(/\b(65|75)\b/);
  });
});

describe('getScreeningEvidence (ai-therapist-482)', () => {
  it('one round trip, four signs, the score bound and the time bound passed as parameters', async () => {
    poolQueryMock.mockResolvedValue({
      rows: [{ ai_escalation: true, risk_check: false, risk_steer: true, scored_low: false }],
    });
    const before = new Date('2026-12-22T08:00:00Z');
    expect(await getScreeningEvidence(['live_A'], { minScore: 25, before })).toEqual({
      aiEscalation: true,
      riskCheck: false,
      riskSteer: true,
      scoredLow: false,
    });
    expect(poolQueryMock).toHaveBeenCalledTimes(1);
    const [sql, params] = poolQueryMock.mock.calls[0];
    expect(params).toEqual([['live_A'], 25, before]);
    expect(String(sql)).toMatch(/action_type = 'ai_escalation'/);
    expect(String(sql)).toMatch(/FROM risk_check_steps/);
    // An undelivered steer never reached the model and is not counted.
    expect(String(sql)).toMatch(/action_type = 'risk_steering'[\s\S]*delivered[\s\S]*<> 'false'/);
    expect(String(sql)).toMatch(/risk_score >= \$2/);
  });

  it('no time bound: null; no sessions: no query', async () => {
    poolQueryMock.mockResolvedValue({ rows: [{}] });
    await getScreeningEvidence(['s'], { minScore: 25 });
    expect(poolQueryMock.mock.calls[0][1][2]).toBeNull();
    poolQueryMock.mockClear();
    expect(await getScreeningEvidence([], { minScore: 25 })).toEqual({
      aiEscalation: false,
      riskCheck: false,
      riskSteer: false,
      scoredLow: false,
    });
    expect(poolQueryMock).not.toHaveBeenCalled();
  });
});

describe('getSessionHandoffLinks: the screening floor', () => {
  it('carries the evidence kinds only when the row has them', async () => {
    const at = new Date();
    poolQueryMock.mockResolvedValue({
      rows: [
        { performed_at: at, details: { event: 'voice_cut_text_handoff', role: 'continuation', from: 'live_A' } },
        {
          performed_at: at,
          details: {
            event: 'voice_cut_text_handoff',
            role: 'continuation',
            from: 'live_B',
            screeningFloor: ['risk_check', 7],
          },
        },
      ],
    });
    const links = await getSessionHandoffLinks('chat_1');
    expect(links[0]).not.toHaveProperty('screeningFloor');
    expect(links[1].screeningFloor).toEqual(['risk_check']);
  });
});

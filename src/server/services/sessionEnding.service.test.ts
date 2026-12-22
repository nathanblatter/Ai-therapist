// How a session ended: classification, the record, and what the end screen
// may claim (harness PRD P3). The SQL itself is exercised in
// db/sessionEndings.queries.live.test.ts.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const m = vi.hoisted(() => ({
  upsertSessionEnding: vi.fn(),
  getSessionEndingRow: vi.fn(),
  setSessionEndingScreen: vi.fn(),
  getEndingEvidence: vi.fn(),
  countPagesThatReachedOnCall: vi.fn(),
  getContinuationOf: vi.fn(),
  getEndingScreenCounts: vi.fn(),
  getIncidentChainSessionIds: vi.fn(),
  getParticipantFlagEvents: vi.fn(),
  getParticipantAssessedRisk: vi.fn(),
}));
vi.mock('../db/sessionEndings.queries.js', () => ({
  upsertSessionEnding: m.upsertSessionEnding,
  getSessionEndingRow: m.getSessionEndingRow,
  setSessionEndingScreen: m.setSessionEndingScreen,
  getEndingEvidence: m.getEndingEvidence,
  countPagesThatReachedOnCall: m.countPagesThatReachedOnCall,
  getContinuationOf: m.getContinuationOf,
  getEndingScreenCounts: m.getEndingScreenCounts,
  isMissingEndingsTable: (err: unknown) => (err as { code?: string } | null)?.code === '42P01',
  VENDOR_CONTENT_CUT_EVENTS: ['moderation_terminated_session', 'moderation_stop_handed_off'],
  VENDOR_CEILING_EVENT: 'session_expired_in_crisis',
}));
const unknownTurns = vi.hoisted(() => ({ countTurnsNotAssessed: vi.fn() }));
vi.mock('../db/unknownTurns.queries.js', () => unknownTurns);
vi.mock('../db/paging.queries.js', () => ({
  getIncidentChainSessionIds: m.getIncidentChainSessionIds,
  getParticipantFlagEvents: m.getParticipantFlagEvents,
  getParticipantAssessedRisk: m.getParticipantAssessedRisk,
}));

import {
  ENDING_IO_TIMEOUT_MS,
  _countTurnsNotAssessedInTests,
  _resetSessionEndingForTests,
  classifyEnding,
  getSessionEnding,
  getSessionEndingView,
  recordClientEnding,
  recordEndScreen,
  recordServerEnding,
  safetyPathFrom,
  summarizeEndings,
  vendorReasonFromEvidence,
} from './sessionEnding.service.js';
import type { EndingEvidence } from '../db/sessionEndings.queries.js';

const evidence = (over: Partial<EndingEvidence> = {}): EndingEvidence => ({
  status: 'ended',
  endedBy: 'user',
  sessionType: 'realtime',
  crisisFlagged: false,
  crisisSeverity: null,
  flagIsRecoveryStampOnly: false,
  conversationMessages: 4,
  vendorEvents: [],
  createdAt: null,
  lastMessageAt: null,
  ...over,
});
const HIGH = { crisisFlagged: true, crisisSeverity: 'high' };
const missingTable = () => Object.assign(new Error('relation "session_endings" does not exist'), { code: '42P01' });
const row = (over: Record<string, unknown> = {}) => ({
  session_id: 's1',
  category: 'finished',
  reason: 'participant_ended',
  source: 'client',
  safety_path: false,
  detail: { client_cause: 'participant_ended' },
  recorded_at: new Date('2026-12-22T10:00:00Z'),
  screen: null,
  screen_reported_at: null,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  _resetSessionEndingForTests();
  m.getEndingEvidence.mockResolvedValue(evidence());
  m.upsertSessionEnding.mockResolvedValue(null);
  m.getSessionEndingRow.mockResolvedValue(null);
  m.setSessionEndingScreen.mockResolvedValue(true);
  m.countPagesThatReachedOnCall.mockResolvedValue(0);
  m.getContinuationOf.mockResolvedValue(null);
  m.getEndingScreenCounts.mockResolvedValue([]);
  m.getIncidentChainSessionIds.mockImplementation(async (id: string) => [id]);
  m.getParticipantFlagEvents.mockResolvedValue([]);
  m.getParticipantAssessedRisk.mockResolvedValue([]);
});

describe('classifyEnding', () => {
  it('an ordinary end by the participant is finished', () => {
    expect(classifyEnding({ reported: 'participant_ended', source: 'client', evidence: evidence() })).toEqual({
      category: 'finished',
      reason: 'participant_ended',
      source: 'client',
      safetyPath: false,
    });
  });

  it('the same end in a session flagged high is the safety path', () => {
    expect(classifyEnding({ reported: 'participant_ended', source: 'client', evidence: evidence(HIGH) })).toMatchObject(
      {
        category: 'handed_to_person',
        safetyPath: true,
      },
    );
  });

  it('medium risk, or a flag since lifted, is not', () => {
    for (const e of [
      { crisisFlagged: true, crisisSeverity: 'medium' },
      { crisisFlagged: false, crisisSeverity: 'high' },
    ]) {
      expect(classifyEnding({ reported: 'participant_ended', source: 'client', evidence: evidence(e) }).category).toBe(
        'finished',
      );
    }
  });

  it('a vendor cut the server recorded replaces whatever the BROWSER called it', () => {
    for (const reported of ['connection_lost', 'participant_ended', 'vendor_closed', 'unspecified'] as const) {
      expect(
        classifyEnding({
          reported,
          source: 'client',
          evidence: evidence({ vendorEvents: ['moderation_terminated_session'] }),
        }),
      ).toMatchObject({ category: 'paused_our_side', reason: 'vendor_cut_content', source: 'server' });
    }
    expect(
      classifyEnding({
        reported: 'connection_lost',
        source: 'client',
        evidence: evidence({ vendorEvents: ['session_expired_in_crisis'] }),
      }).reason,
    ).toBe('vendor_cut_expired');
  });

  it('but not a cause the server saw itself, and not a return to voice', () => {
    const cut = evidence({ vendorEvents: ['moderation_stop_handed_off'] });
    expect(classifyEnding({ reported: 'duration_limit', source: 'server', evidence: cut }).reason).toBe(
      'duration_limit',
    );
    expect(classifyEnding({ reported: 'continued_in_voice', source: 'client', evidence: cut })).toMatchObject({
      category: 'finished',
      reason: 'continued_in_voice',
      source: 'client',
    });
  });

  it('evidence that could not be read: the reported cause stands and the safety path is unknown, not "no"', () => {
    expect(classifyEnding({ reported: 'connection_lost', source: 'client', evidence: 'unreadable' })).toEqual({
      category: 'paused_our_side',
      reason: 'connection_lost',
      source: 'client',
      safetyPath: null,
    });
  });

  it('content cut wins over ceiling when both were recorded', () => {
    expect(vendorReasonFromEvidence(['session_expired_in_crisis', 'moderation_terminated_session'])).toBe(
      'vendor_cut_content',
    );
    expect(vendorReasonFromEvidence([])).toBeNull();
  });
});

describe('the automatic stamp on a recovery call is not, by itself, high risk', () => {
  const stamped = evidence({ ...HIGH, flagIsRecoveryStampOnly: true });

  it('the incident decides', () => {
    expect(safetyPathFrom(stamped, true)).toBe(true);
    expect(safetyPathFrom(stamped, false)).toBe(false);
    expect(safetyPathFrom(stamped, null)).toBeNull();
    expect(safetyPathFrom(evidence(HIGH), false)).toBe(true); // a real flag is believed as it stands
  });

  it('recorded off the safety path when nothing in the chain was high', async () => {
    m.getEndingEvidence.mockResolvedValue(stamped);
    m.getIncidentChainSessionIds.mockResolvedValue(['s1', 's0']);
    await recordClientEnding('s1', 'participant_ended');
    expect(m.getParticipantFlagEvents).toHaveBeenCalledWith(['s1', 's0'], null, expect.any(Date));
    expect(m.upsertSessionEnding).toHaveBeenCalledWith(
      expect.objectContaining({ category: 'finished', safetyPath: false }),
    );
  });

  it('recorded on it when a real high flag, or a high-scored turn, is in the chain', async () => {
    m.getEndingEvidence.mockResolvedValue(stamped);
    m.getParticipantFlagEvents.mockResolvedValueOnce([
      { session_id: 's0', severity: 'high', risk_score: 90, subject: null },
    ]);
    await recordClientEnding('s1', 'participant_ended');
    expect(m.upsertSessionEnding).toHaveBeenLastCalledWith(
      expect.objectContaining({ category: 'handed_to_person', safetyPath: true }),
    );

    m.getParticipantAssessedRisk.mockResolvedValueOnce([
      { session_id: 's0', severity: 'high', risk_score: 70, subject: null },
    ]);
    await recordClientEnding('s2', 'participant_ended');
    expect(m.upsertSessionEnding).toHaveBeenLastCalledWith(
      expect.objectContaining({ category: 'handed_to_person', safetyPath: true }),
    );
  });

  it('a chain that cannot be read leaves it unknown', async () => {
    m.getEndingEvidence.mockResolvedValue(stamped);
    m.getIncidentChainSessionIds.mockRejectedValue(new Error('db down'));
    await recordClientEnding('s1', 'participant_ended');
    expect(m.upsertSessionEnding).toHaveBeenCalledWith(
      expect.objectContaining({ category: 'finished', safetyPath: null }),
    );
  });

  it('the chain is not read for any other session', async () => {
    await recordClientEnding('s1', 'participant_ended');
    expect(m.getParticipantFlagEvents).not.toHaveBeenCalled();
  });
});

describe('recording', () => {
  it.each([
    ['duration_limit', 'finished', 'duration_limit'],
    ['model_end_session', 'finished', 'model_ended'],
    ['eligibility_minor_end', 'finished', 'eligibility_end'],
    ['account_changed', 'finished', 'account_changed'],
    ['admin_ended', 'finished', 'admin_ended'],
    ['crisis_wind_down', 'handed_to_person', 'crisis_wind_down'],
    ['sideband_lost', 'paused_our_side', 'monitoring_lost'],
    ['abandoned', 'unknown', 'abandoned'],
    ['some_new_server_reason', 'paused_our_side', 'server_error'],
  ])('server end %s is stored as %s / %s, with the raw reason kept', async (raw, category, reason) => {
    await recordServerEnding('s1', raw, { endedBy: 'system' });
    expect(m.upsertSessionEnding).toHaveBeenCalledExactlyOnceWith({
      sessionId: 's1',
      category,
      reason,
      source: 'server',
      safetyPath: false,
      detail: { server_reason: raw, ended_by: 'system' },
    });
  });

  it.each([
    ['participant_ended', 'finished', 'participant_ended', 'participant_ended'],
    ['page_closed', 'finished', 'page_closed', 'page_closed'],
    ['connection_lost', 'paused_our_side', 'connection_lost', 'connection_lost'],
    ['start_failed', 'paused_our_side', 'start_failed', 'start_failed'],
    ['server_ended', 'unknown', 'unspecified', 'server_ended'],
    [undefined, 'unknown', 'unspecified', null],
    ['admin_ended', 'unknown', 'unspecified', 'unrecognised'], // not the browser's to claim
    [{ $ne: null }, 'unknown', 'unspecified', 'unrecognised'],
  ])('browser cause %j is stored as %s / %s', async (cause, category, reason, kept) => {
    await recordClientEnding('s1', cause);
    expect(m.upsertSessionEnding).toHaveBeenCalledExactlyOnceWith({
      sessionId: 's1',
      category,
      reason,
      source: 'client',
      safetyPath: false,
      detail: { client_cause: kept },
    });
  });

  it('never throws: migration 144 not applied', async () => {
    m.upsertSessionEnding.mockRejectedValue(missingTable());
    await expect(recordServerEnding('s1', 'duration_limit')).resolves.toBeUndefined();
    await expect(recordClientEnding('s1', 'participant_ended')).resolves.toBeUndefined();
    m.setSessionEndingScreen.mockRejectedValue(missingTable());
    await expect(recordEndScreen('s1', 'legacy')).resolves.toBe(false);
  });

  it('never throws: the database down, for the read or the write', async () => {
    m.upsertSessionEnding.mockRejectedValue(new Error('db down'));
    await expect(recordServerEnding('s1', 'duration_limit')).resolves.toBeUndefined();
    m.getEndingEvidence.mockRejectedValue(new Error('db down'));
    m.upsertSessionEnding.mockResolvedValue(null);
    await expect(recordClientEnding('s1', 'connection_lost')).resolves.toBeUndefined();
    // Still recorded, with the safety path unknown.
    expect(m.upsertSessionEnding).toHaveBeenLastCalledWith(
      expect.objectContaining({ reason: 'connection_lost', category: 'paused_our_side', safetyPath: null }),
    );
  });

  it('never holds an end path longer than its bound: a hung database is given up on', async () => {
    vi.useFakeTimers();
    m.getEndingEvidence.mockReturnValue(new Promise(() => {}));
    m.upsertSessionEnding.mockReturnValue(new Promise(() => {}));
    let done = false;
    void recordServerEnding('s1', 'duration_limit').then(() => (done = true));
    await vi.advanceTimersByTimeAsync(2 * ENDING_IO_TIMEOUT_MS + 10);
    expect(done).toBe(true);
  });

  it('the screen: only a known screen is stored', async () => {
    expect(await recordEndScreen('s1', 'legacy')).toBe(true);
    expect(m.setSessionEndingScreen).toHaveBeenCalledWith('s1', 'legacy');
    expect(await recordEndScreen('s1', 'Session complete')).toBe(false);
    expect(await recordEndScreen('s1', undefined)).toBe(false);
    expect(m.setSessionEndingScreen).toHaveBeenCalledTimes(1);
  });
});

// Audit row 16, path (b): staff-facing, unconditional. The session's end
// record says how many of its turns have no risk assessment.
describe('the end record counts the turns whose risk was not assessed', () => {
  const stored = () => m.upsertSessionEnding.mock.calls[0][0] as { detail: Record<string, unknown> };

  it('outside a test that asks, nothing is counted and the record is exactly what it was', async () => {
    await recordServerEnding('s1', 'duration_limit', { endedBy: 'system' });
    expect(unknownTurns.countTurnsNotAssessed).not.toHaveBeenCalled();
    expect(stored().detail).toEqual({ server_reason: 'duration_limit', ended_by: 'system' });
  });

  it.each([0, 3])('a count of %i is stored as risk_not_assessed_turns (0 is a count, not an absence)', async (n) => {
    _countTurnsNotAssessedInTests(true);
    unknownTurns.countTurnsNotAssessed.mockResolvedValue(n);
    await recordServerEnding('s1', 'duration_limit', { endedBy: 'system' });
    expect(unknownTurns.countTurnsNotAssessed).toHaveBeenCalledWith('s1');
    expect(stored().detail).toEqual({
      server_reason: 'duration_limit',
      ended_by: 'system',
      risk_not_assessed_turns: n,
    });
  });

  it('the browser-named ending carries it too', async () => {
    _countTurnsNotAssessedInTests(true);
    unknownTurns.countTurnsNotAssessed.mockResolvedValue(2);
    await recordClientEnding('s1', 'participant_ended');
    expect(stored().detail).toMatchObject({ risk_not_assessed_turns: 2 });
  });

  it('a count that fails or never answers: the ending is still recorded, and says nothing (never 0)', async () => {
    _countTurnsNotAssessedInTests(true);
    unknownTurns.countTurnsNotAssessed.mockRejectedValue(new Error('db down'));
    await recordServerEnding('s1', 'duration_limit', { endedBy: 'system' });
    expect(stored().detail).not.toHaveProperty('risk_not_assessed_turns');

    m.upsertSessionEnding.mockClear();
    vi.useFakeTimers();
    try {
      unknownTurns.countTurnsNotAssessed.mockReturnValue(new Promise(() => undefined));
      const pending = recordServerEnding('s2', 'duration_limit', { endedBy: 'system' });
      await vi.advanceTimersByTimeAsync(ENDING_IO_TIMEOUT_MS + 10);
      await pending;
      expect(m.upsertSessionEnding).toHaveBeenCalledTimes(1);
      expect(stored().detail).not.toHaveProperty('risk_not_assessed_turns');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('getSessionEnding (what staff and the session trace read)', () => {
  it('no such session', async () => {
    m.getEndingEvidence.mockResolvedValue(null);
    expect(await getSessionEnding('nope')).toBeNull();
    expect(await getSessionEndingView('nope')).toBeNull();
  });

  it('a recorded ending with everything the server can confirm', async () => {
    m.getSessionEndingRow.mockResolvedValue(
      row({ screen: 'legacy', screen_reported_at: new Date('2026-12-22T10:00:01Z') }),
    );
    expect(await getSessionEnding('s1')).toEqual({
      sessionId: 's1',
      recorded: true,
      category: 'finished',
      reason: 'participant_ended',
      source: 'client',
      safetyPath: false,
      status: 'ended',
      endedBy: 'user',
      detail: { client_cause: 'participant_ended' },
      recordedAt: new Date('2026-12-22T10:00:00Z'),
      screen: 'legacy',
      screenReportedAt: new Date('2026-12-22T10:00:01Z'),
      continuedIn: null,
      endedOnGenericMessage: 'no',
      facts: { teamAlerted: 'no', saved: 'yes' },
    });
  });

  it('a lost connection shown the old screen is counted as a generic ending', async () => {
    m.getSessionEndingRow.mockResolvedValue(
      row({ category: 'paused_our_side', reason: 'connection_lost', screen: 'legacy' }),
    );
    expect((await getSessionEnding('s1'))?.endedOnGenericMessage).toBe('yes');
  });

  it('not recorded (before migration 144): says so, keeps ended_by, and is never "finished"', async () => {
    m.getSessionEndingRow.mockRejectedValue(missingTable());
    expect(await getSessionEnding('s1')).toMatchObject({
      recorded: false,
      category: 'unknown',
      reason: 'not_recorded',
      source: 'derived',
      endedBy: 'user',
      endedOnGenericMessage: 'unknown',
    });
  });

  it('team alerted: yes only when a page reached the on-call, somewhere in the incident chain', async () => {
    m.getSessionEndingRow.mockResolvedValue(row({ category: 'handed_to_person', safety_path: true }));
    m.getEndingEvidence.mockResolvedValue(evidence(HIGH));
    m.getIncidentChainSessionIds.mockResolvedValue(['s1', 's0']);
    m.countPagesThatReachedOnCall.mockResolvedValue(1);
    expect((await getSessionEnding('s1'))?.facts.teamAlerted).toBe('yes');
    expect(m.countPagesThatReachedOnCall).toHaveBeenCalledWith(['s1', 's0']);

    m.countPagesThatReachedOnCall.mockResolvedValue(0);
    expect((await getSessionEnding('s1'))?.facts.teamAlerted).toBe('no');
  });

  it('team alerted: unknown when it cannot be read, never yes and never no', async () => {
    m.countPagesThatReachedOnCall.mockRejectedValue(new Error('db down'));
    expect((await getSessionEnding('s1'))?.facts.teamAlerted).toBe('unknown');
    m.getIncidentChainSessionIds.mockRejectedValue(new Error('db down'));
    expect((await getSessionEnding('s1'))?.facts.teamAlerted).toBe('unknown');
  });

  it('saved: from the server\u2019s own count of stored messages', async () => {
    expect((await getSessionEnding('s1'))?.facts.saved).toBe('yes');
    m.getEndingEvidence.mockResolvedValue(evidence({ conversationMessages: 0 }));
    expect((await getSessionEnding('s1'))?.facts.saved).toBe('nothing');
    m.getEndingEvidence.mockRejectedValue(new Error('db down'));
    expect(await getSessionEnding('s1')).toMatchObject({ facts: { saved: 'unknown' }, status: null, endedBy: null });
  });

  it('a high flag that landed after the end moves the ending onto the safety path, never off it', async () => {
    m.getSessionEndingRow.mockResolvedValue(row());
    m.getEndingEvidence.mockResolvedValue(evidence(HIGH));
    expect(await getSessionEnding('s1')).toMatchObject({ category: 'handed_to_person', safetyPath: true });

    m.getSessionEndingRow.mockResolvedValue(row({ category: 'handed_to_person', safety_path: true }));
    m.getEndingEvidence.mockResolvedValue(evidence());
    expect(await getSessionEnding('s1')).toMatchObject({ category: 'handed_to_person', safetyPath: true });
  });

  it('a session that continued in another says where, and is not a generic ending', async () => {
    m.getSessionEndingRow.mockResolvedValue(
      row({ category: 'paused_our_side', reason: 'vendor_cut_content', source: 'server' }),
    );
    m.getContinuationOf.mockResolvedValue('chat_2');
    expect(await getSessionEnding('s1')).toMatchObject({ continuedIn: 'chat_2', endedOnGenericMessage: 'no' });
  });

  it('the participant\u2019s view carries the classification and the facts, and nothing else', async () => {
    m.getSessionEndingRow.mockResolvedValue(row());
    expect(await getSessionEndingView('s1')).toEqual({
      sessionId: 's1',
      category: 'finished',
      reason: 'participant_ended',
      source: 'client',
      safetyPath: false,
      facts: { teamAlerted: 'no', saved: 'yes' },
      continuedIn: null,
    });
  });
});

describe('summarizeEndings (sessions that ended on a generic message)', () => {
  const since = new Date('2026-12-01T00:00:00Z');
  const until = new Date('2026-12-22T00:00:00Z');

  it('counts by category and by the measure', async () => {
    m.getEndingScreenCounts.mockResolvedValue([
      {
        category: 'finished',
        reason: 'participant_ended',
        screen: 'legacy',
        continued: false,
        swept: false,
        sessions: 10,
      },
      {
        category: 'paused_our_side',
        reason: 'connection_lost',
        screen: 'legacy',
        continued: false,
        swept: false,
        sessions: 3,
      },
      {
        category: 'paused_our_side',
        reason: 'connection_lost',
        screen: 'honest_paused',
        continued: false,
        swept: false,
        sessions: 2,
      },
      {
        category: 'paused_our_side',
        reason: 'connection_lost',
        screen: null,
        continued: false,
        swept: false,
        sessions: 1,
      },
      {
        category: 'paused_our_side',
        reason: 'vendor_cut_content',
        screen: 'continuation',
        continued: true,
        swept: false,
        sessions: 4,
      },
      {
        category: 'handed_to_person',
        reason: 'participant_ended',
        screen: 'legacy',
        continued: false,
        swept: false,
        sessions: 1,
      },
    ]);
    const summary = await summarizeEndings(since, until);
    expect(summary).toMatchObject({
      since: since.toISOString(),
      until: until.toISOString(),
      recorded: true,
      total: 21,
      continued: 4,
      byCategory: { finished: 10, handed_to_person: 1, paused_our_side: 10, unknown: 0 },
      endedOnGenericMessage: { yes: 4, no: 16, unknown: 1 },
    });
    expect(summary.groups).toHaveLength(6);
  });

  it('renaming what the abandon sweep ended does not move the count', async () => {
    const swept = { screen: null, continued: false, sessions: 5 };
    m.getEndingScreenCounts.mockResolvedValue([
      { ...swept, category: 'unknown', reason: 'abandoned', swept: false },
      { ...swept, category: 'paused_our_side', reason: 'server_restarted', swept: true },
      { ...swept, category: 'paused_our_side', reason: 'vendor_cut_content', swept: true },
      { ...swept, category: 'paused_our_side', reason: 'vendor_cut_content', swept: false, sessions: 2 },
    ]);
    expect((await summarizeEndings(since, until)).endedOnGenericMessage).toEqual({ yes: 0, no: 15, unknown: 2 });
  });

  it('migration 144 not applied: says nothing was recorded, not zero', async () => {
    m.getEndingScreenCounts.mockRejectedValue(missingTable());
    expect(await summarizeEndings(since, until)).toMatchObject({ recorded: false, total: 0 });
  });

  it('any other failure is thrown: a count must not quietly read as zero', async () => {
    m.getEndingScreenCounts.mockRejectedValue(new Error('db down'));
    await expect(summarizeEndings(since, until)).rejects.toThrow('db down');
  });
});

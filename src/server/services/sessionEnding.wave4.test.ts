// Harness wave 4, package X4: endings name their cause (audit recount 3,
// paths 8 and 20, measures (b) and (e)).
//
//   (i)   unreadable risk + a crisis known to this process or the browser =
//         the safety path, at the write and at the read;
//   (ii)  the vendor-cut override applies to `abandoned` too;
//   (iii) a server restart has a reason of its own; a lost monitoring
//         connection carries its specific cause;
//   (iv)  a lost ending write is counted, retried, and recorded as late.
//
// Everything a session that hit none of these gets is unchanged: that is what
// sessionEnding.service.test.ts and sessionEnding.safetyDebts.test.ts hold,
// and neither file was edited for the cases they already covered.
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const m = vi.hoisted(() => ({
  upsertSessionEnding: vi.fn(),
  getSessionEndingRow: vi.fn(),
  getEndingEvidence: vi.fn(),
  noteIntegrityEvent: vi.fn(),
}));
vi.mock('../db/sessionEndings.queries.js', () => ({
  upsertSessionEnding: m.upsertSessionEnding,
  getSessionEndingRow: m.getSessionEndingRow,
  setSessionEndingScreen: vi.fn(async () => true),
  getEndingEvidence: m.getEndingEvidence,
  countPagesThatReachedOnCall: vi.fn(async () => 0),
  getContinuationOf: vi.fn(async () => null),
  getEndingScreenCounts: vi.fn(async () => []),
  isMissingEndingsTable: (err: unknown) => (err as { code?: string } | null)?.code === '42P01',
  VENDOR_CONTENT_CUT_EVENTS: ['moderation_terminated_session', 'moderation_stop_handed_off'],
  VENDOR_CEILING_EVENT: 'session_expired_in_crisis',
}));
vi.mock('../db/paging.queries.js', () => ({
  getIncidentChainSessionIds: vi.fn(async (id: string) => [id]),
  getParticipantFlagEvents: vi.fn(async () => []),
  getParticipantAssessedRisk: vi.fn(async () => []),
}));
vi.mock('./sessionSafetyDebts.service.js', () => ({ closeOutSafetyDebts: vi.fn(async () => ({})) }));
vi.mock('./sessionIntegrity.service.js', () => ({ noteIntegrityEvent: m.noteIntegrityEvent }));
vi.mock('./healthAlert.service.js', () => ({
  raiseComponentDegraded: vi.fn(async () => undefined),
  clearComponentDegraded: vi.fn(async () => undefined),
}));

import {
  ENDING_IO_TIMEOUT_MS,
  RESTART_CLOCK_MARGIN_MS,
  _resetSessionEndingForTests,
  _retryLostEndingWritesInTests,
  _setProcessStartedAtForTests,
  classifyEnding,
  getSessionEnding,
  getSessionEndingView,
  recordClientEnding,
  recordServerEnding,
  restartEvidence,
  spannedRestart,
} from './sessionEnding.service.js';
import type { EndingEvidence } from '../db/sessionEndings.queries.js';
import { _resetHighRiskSeenForTests, highRiskSeenFrom, noteHighRiskSeen } from '../utils/highRiskSeen.js';
import { _resetSafetyWriteLossForTests, safetyWriteLossSnapshot } from '../utils/safetyWriteLoss.js';
import { SIDEBAND_CAUSE_RESTART_MARKER, endingCategory } from '../../shared/sessionEnding.js';
import { ENDING_REASON_LINES } from '../../shared/participantWording.js';

const BOOT = Date.parse('2026-12-22T12:00:00Z');
const evidence = (over: Partial<EndingEvidence> = {}): EndingEvidence => ({
  status: 'ended',
  endedBy: 'user',
  sessionType: 'realtime',
  crisisFlagged: false,
  crisisSeverity: null,
  flagIsRecoveryStampOnly: false,
  conversationMessages: 4,
  vendorEvents: [],
  createdAt: new Date(BOOT + 60_000),
  lastMessageAt: new Date(BOOT + 120_000),
  ...over,
});
const row = (over: Record<string, unknown> = {}) => ({
  session_id: 's1',
  category: 'paused_our_side',
  reason: 'connection_lost',
  source: 'client',
  safety_path: null,
  detail: {},
  recorded_at: new Date('2026-12-22T12:30:00Z'),
  screen: null,
  screen_reported_at: null,
  ...over,
});
const written = (call = 0) =>
  m.upsertSessionEnding.mock.calls[call][0] as {
    category: string;
    reason: string;
    source: string;
    safetyPath: boolean | null;
    detail: Record<string, unknown>;
  };

beforeEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  _resetSessionEndingForTests();
  _resetHighRiskSeenForTests();
  _resetSafetyWriteLossForTests();
  _setProcessStartedAtForTests(BOOT);
  m.getEndingEvidence.mockResolvedValue(evidence());
  m.upsertSessionEnding.mockResolvedValue({ inserted: true });
  m.getSessionEndingRow.mockResolvedValue(null);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('(i) unreadable is not calm: unknown risk plus a crisis known anywhere is the safety path', () => {
  it('classifyEnding: unreadable evidence alone is still unknown, and the category is the cause\u2019s', () => {
    expect(classifyEnding({ reported: 'participant_ended', source: 'client', evidence: 'unreadable' })).toEqual({
      category: 'finished',
      reason: 'participant_ended',
      source: 'client',
      safetyPath: null,
    });
  });

  it.each([['server_memory'], ['browser']] as const)(
    'classifyEnding: unreadable evidence and a crisis known from %s: handed_to_person, and it says where from',
    (from) => {
      expect(
        classifyEnding({
          reported: 'participant_ended',
          source: 'client',
          evidence: 'unreadable',
          crisisKnownFrom: from,
        }),
      ).toEqual({
        category: 'handed_to_person',
        reason: 'participant_ended',
        source: 'client',
        safetyPath: true,
        safetyPathFrom: from,
      });
    },
  );

  it('a READABLE "not high" is never overridden by what the browser said', () => {
    expect(
      classifyEnding({
        reported: 'participant_ended',
        source: 'client',
        evidence: evidence(),
        crisisKnownFrom: 'browser',
      }),
    ).toEqual({ category: 'finished', reason: 'participant_ended', source: 'client', safetyPath: false });
    // Medium is not the safety path either, whatever anybody remembers.
    expect(
      classifyEnding({
        reported: 'connection_lost',
        source: 'client',
        evidence: evidence({ crisisFlagged: true, crisisSeverity: 'medium' }),
        crisisKnownFrom: 'server_memory',
      }).category,
    ).toBe('paused_our_side');
  });

  it('a recovery-stamped session whose incident cannot be read is unknown too, and gets the same treatment', () => {
    const stamped = evidence({ crisisFlagged: true, crisisSeverity: 'high', flagIsRecoveryStampOnly: true });
    expect(classifyEnding({ reported: 'connection_lost', source: 'client', evidence: stamped }).safetyPath).toBeNull();
    expect(
      classifyEnding({ reported: 'connection_lost', source: 'client', evidence: stamped, crisisKnownFrom: 'browser' }),
    ).toMatchObject({ category: 'handed_to_person', safetyPath: true, safetyPathFrom: 'browser' });
  });

  it('the write: the evidence read fails and this process had sent the high card: stored on the safety path', async () => {
    m.getEndingEvidence.mockRejectedValue(new Error('db down'));
    noteHighRiskSeen('s1', 'server_memory');
    await recordServerEnding('s1', 'duration_limit', { endedBy: 'system' });
    expect(written()).toMatchObject({ category: 'handed_to_person', reason: 'duration_limit', safetyPath: true });
    expect(written().detail).toEqual({
      server_reason: 'duration_limit',
      ended_by: 'system',
      safety_path_from: 'server_memory',
      risk_state_unreadable_at_end: true,
    });
  });

  it('the write: the browser says it saw the crisis (POST /end crisisActive): stored on the safety path, marked as the browser\u2019s word', async () => {
    m.getEndingEvidence.mockRejectedValue(new Error('db down'));
    await recordClientEnding('s1', 'participant_ended', true);
    expect(written()).toMatchObject({ category: 'handed_to_person', reason: 'participant_ended', safetyPath: true });
    expect(written().detail).toEqual({
      client_cause: 'participant_ended',
      client_crisis_active: true,
      safety_path_from: 'browser',
      risk_state_unreadable_at_end: true,
    });
    expect(highRiskSeenFrom('s1')).toBe('browser');
  });

  it('the write: with nothing known, an unreadable ending is stored exactly as before (unknown, the cause\u2019s category)', async () => {
    m.getEndingEvidence.mockRejectedValue(new Error('db down'));
    await recordClientEnding('s1', 'participant_ended');
    expect(written()).toEqual({
      sessionId: 's1',
      category: 'finished',
      reason: 'participant_ended',
      source: 'client',
      safetyPath: null,
      detail: { client_cause: 'participant_ended' },
    });
  });

  it('the browser\u2019s claim changes nothing when the evidence can be read (only `true` is kept, and only in the detail)', async () => {
    await recordClientEnding('s1', 'participant_ended', true);
    expect(written()).toMatchObject({ category: 'finished', safetyPath: false });
    expect(written().detail).toEqual({ client_cause: 'participant_ended', client_crisis_active: true });
    m.upsertSessionEnding.mockClear();
    await recordClientEnding('s2', 'participant_ended', 'yes');
    expect(written().detail).toEqual({ client_cause: 'participant_ended' });
    expect(highRiskSeenFrom('s2')).toBeNull();
  });

  it('the read (path 8): a row with no safety path, evidence unreadable again, crisis known here: the safety category, not the row\u2019s calm one', async () => {
    m.getEndingEvidence.mockRejectedValue(new Error('db down'));
    m.getSessionEndingRow.mockResolvedValue(row({ category: 'finished', reason: 'participant_ended' }));
    // Before this change, and still when nothing is known: the row's category.
    expect(await getSessionEndingView('s1')).toMatchObject({ category: 'finished', safetyPath: null });
    noteHighRiskSeen('s1', 'server_memory');
    expect(await getSessionEnding('s1')).toMatchObject({
      category: 'handed_to_person',
      reason: 'participant_ended',
      safetyPath: true,
      safetyPathFrom: 'server_memory',
    });
    expect(await getSessionEndingView('s1')).toMatchObject({ category: 'handed_to_person', safetyPath: true });
  });

  it('the read: a readable "not high" stands whatever this process remembers', async () => {
    noteHighRiskSeen('s1', 'browser');
    m.getSessionEndingRow.mockResolvedValue(
      row({ category: 'finished', reason: 'participant_ended', safety_path: null }),
    );
    expect(await getSessionEnding('s1')).toMatchObject({ category: 'finished', safetyPath: false });
  });

  it('the memory: the server\u2019s own knowledge is never downgraded to the browser\u2019s word, and entries expire', () => {
    noteHighRiskSeen('a', 'server_memory', 1_000);
    noteHighRiskSeen('a', 'browser', 2_000);
    expect(highRiskSeenFrom('a', 3_000)).toBe('server_memory');
    noteHighRiskSeen('b', 'browser', 1_000);
    noteHighRiskSeen('b', 'server_memory', 2_000);
    expect(highRiskSeenFrom('b', 3_000)).toBe('server_memory');
    expect(highRiskSeenFrom('a', 1_000 + 13 * 60 * 60 * 1000)).toBeNull();
    expect(highRiskSeenFrom('never')).toBeNull();
  });
});

describe('(ii) a vendor cut followed by a vanished browser is stored as the cut', () => {
  it('abandoned + a content cut on record: vendor_cut_content, the server\u2019s', () => {
    expect(
      classifyEnding({
        reported: 'abandoned',
        source: 'server',
        evidence: evidence({ vendorEvents: ['moderation_terminated_session'] }),
      }),
    ).toEqual({
      category: 'paused_our_side',
      reason: 'vendor_cut_content',
      source: 'server',
      safetyPath: false,
      replaced: 'abandoned',
      replacedBecause: 'vendor_evidence',
    });
  });

  it('abandoned + the vendor ceiling on record: vendor_cut_expired; with no vendor event it stays abandoned', () => {
    expect(
      classifyEnding({
        reported: 'abandoned',
        source: 'server',
        evidence: evidence({ vendorEvents: ['session_expired_in_crisis'] }),
      }).reason,
    ).toBe('vendor_cut_expired');
    expect(classifyEnding({ reported: 'abandoned', source: 'server', evidence: evidence() })).toEqual({
      category: 'unknown',
      reason: 'abandoned',
      source: 'server',
      safetyPath: false,
    });
  });

  it('every other cause the server saw itself is still kept over the vendor evidence', () => {
    for (const reported of ['duration_limit', 'admin_ended', 'monitoring_lost', 'model_ended'] as const) {
      expect(
        classifyEnding({
          reported,
          source: 'server',
          evidence: evidence({ vendorEvents: ['moderation_terminated_session'] }),
        }).reason,
      ).toBe(reported);
    }
  });

  it('the record keeps what was reported beside what replaced it', async () => {
    m.getEndingEvidence.mockResolvedValue(evidence({ vendorEvents: ['moderation_terminated_session'] }));
    await recordServerEnding('s1', 'abandoned', { endedBy: 'system', seenByThisProcess: true });
    expect(written()).toMatchObject({ reason: 'vendor_cut_content', category: 'paused_our_side', source: 'server' });
    expect(written().detail).toEqual({
      server_reason: 'abandoned',
      ended_by: 'system',
      reported_reason: 'abandoned',
      reason_replaced_because: 'vendor_evidence',
    });
  });
});

describe('(iii) a server restart has a reason of its own', () => {
  const before = evidence({ createdAt: new Date(BOOT - 600_000), lastMessageAt: new Date(BOOT - 30_000) });
  const base = { source: 'server' as const, processStartedAtMs: BOOT };

  it('the vocabulary: paused on our side, and the participant reads the existing sentence for a failure of our system', () => {
    expect(endingCategory('server_restarted', false)).toBe('paused_our_side');
    expect(endingCategory('server_restarted', true)).toBe('handed_to_person');
    expect(ENDING_REASON_LINES.server_restarted).toBe(ENDING_REASON_LINES.server_error);
  });

  it('abandoned, live before this process started, no message since, never seen by this process: server_restarted', () => {
    expect(restartEvidence({ ...base, reported: 'abandoned', evidence: before, seenByThisProcess: false })).toBe(
      'no_sign_of_life_since_restart',
    );
    expect(
      classifyEnding({
        reported: 'abandoned',
        source: 'server',
        evidence: before,
        restart: { processStartedAtMs: BOOT, seenByThisProcess: false },
      }),
    ).toEqual({
      category: 'paused_our_side',
      reason: 'server_restarted',
      source: 'server',
      safetyPath: false,
      replaced: 'abandoned',
      replacedBecause: 'no_sign_of_life_since_restart',
    });
  });

  it.each([
    ['this process saw it (a rejoin, audio)', { evidence: before, seenByThisProcess: true }],
    ['nobody said whether it was seen', { evidence: before, seenByThisProcess: null }],
    ['it was created after this process started', { evidence: evidence(), seenByThisProcess: false }],
    [
      'a message arrived after this process started',
      { evidence: evidence({ createdAt: new Date(BOOT - 600_000) }), seenByThisProcess: false },
    ],
    ['the evidence could not be read', { evidence: 'unreadable' as const, seenByThisProcess: false }],
    ['the creation time is not known', { evidence: evidence({ createdAt: null }), seenByThisProcess: false }],
  ])('abandoned stays abandoned when %s', (_what, over) => {
    expect(restartEvidence({ ...base, reported: 'abandoned', ...over })).toBeNull();
  });

  it('the two clocks may disagree by a few seconds: a session is older than the process only by more than the margin', () => {
    const justBefore = evidence({ createdAt: new Date(BOOT - RESTART_CLOCK_MARGIN_MS + 1), lastMessageAt: null });
    expect(spannedRestart(justBefore, BOOT)).toBe(false);
    expect(
      restartEvidence({ ...base, reported: 'abandoned', evidence: justBefore, seenByThisProcess: false }),
    ).toBeNull();
    const wellBefore = evidence({ createdAt: new Date(BOOT - RESTART_CLOCK_MARGIN_MS - 1), lastMessageAt: null });
    expect(spannedRestart(wellBefore, BOOT)).toBe(true);
    expect(restartEvidence({ ...base, reported: 'abandoned', evidence: wellBefore, seenByThisProcess: false })).toBe(
      'no_sign_of_life_since_restart',
    );
    // A message inside the margin counts as a sign of life after the start.
    const lateMessage = { ...wellBefore, lastMessageAt: new Date(BOOT - 1_000) };
    expect(
      restartEvidence({ ...base, reported: 'abandoned', evidence: lateMessage, seenByThisProcess: false }),
    ).toBeNull();
  });

  it('a vendor cut on record wins over the restart reading', () => {
    expect(
      classifyEnding({
        reported: 'abandoned',
        source: 'server',
        evidence: { ...before, vendorEvents: ['moderation_terminated_session'] },
        restart: { processStartedAtMs: BOOT, seenByThisProcess: false },
      }).reason,
    ).toBe('vendor_cut_content');
  });

  it('a cause the BROWSER named is never relabelled a restart', () => {
    expect(
      restartEvidence({
        reported: 'connection_lost',
        source: 'client',
        evidence: before,
        processStartedAtMs: BOOT,
        seenByThisProcess: false,
      }),
    ).toBeNull();
  });

  it('monitoring lost and not back after a server restart (the gap watch\u2019s cause): server_restarted, cause kept', async () => {
    const cause = `no monitoring connection for 95 s (not back ${SIDEBAND_CAUSE_RESTART_MARKER})`;
    await recordServerEnding('s1', 'sideband_lost', { endedBy: 'system', sidebandCause: cause });
    expect(written()).toMatchObject({ reason: 'server_restarted', category: 'paused_our_side', source: 'server' });
    expect(written().detail).toEqual({
      server_reason: 'sideband_lost',
      ended_by: 'system',
      reported_reason: 'monitoring_lost',
      reason_replaced_because: 'sideband_not_back',
      sideband_cause: cause,
    });
  });

  it('measure (b): monitoring_lost carries its specific cause in the ending row, whatever it was', async () => {
    await recordServerEnding('s1', 'sideband_lost', {
      endedBy: 'system',
      sidebandCause: 'sideband reconnect exhausted after 5 attempts',
    });
    expect(written()).toMatchObject({ reason: 'monitoring_lost', category: 'paused_our_side' });
    expect(written().detail).toEqual({
      server_reason: 'sideband_lost',
      ended_by: 'system',
      sideband_cause: 'sideband reconnect exhausted after 5 attempts',
    });
  });

  it('a cause is bounded, and is recorded for no other ending', async () => {
    await recordServerEnding('s1', 'sideband_lost', { endedBy: 'system', sidebandCause: 'x'.repeat(900) });
    expect(String(written().detail.sideband_cause)).toHaveLength(200);
    m.upsertSessionEnding.mockClear();
    await recordServerEnding('s2', 'duration_limit', { endedBy: 'system', sidebandCause: 'not for this one' });
    expect(written().detail).toEqual({ server_reason: 'duration_limit', ended_by: 'system' });
  });

  it('any ending of a session that predates this process says it spanned a restart (the browser-named ones included)', async () => {
    m.getEndingEvidence.mockResolvedValue(before);
    await recordClientEnding('s1', 'connection_lost');
    expect(written()).toMatchObject({ reason: 'connection_lost', source: 'client' });
    expect(written().detail).toEqual({
      client_cause: 'connection_lost',
      spanned_server_restart: true,
      server_process_started_at: '2026-12-22T12:00:00.000Z',
    });
    expect(spannedRestart(evidence(), BOOT)).toBe(false);
    expect(spannedRestart('unreadable', BOOT)).toBeNull();
  });

  it('the abandon sweep after a restart: stored as server_restarted with what it was reported as', async () => {
    m.getEndingEvidence.mockResolvedValue(before);
    await recordServerEnding('s1', 'abandoned', { endedBy: 'system', seenByThisProcess: false });
    expect(written()).toMatchObject({ reason: 'server_restarted', category: 'paused_our_side' });
    expect(written().detail).toMatchObject({
      reported_reason: 'abandoned',
      reason_replaced_because: 'no_sign_of_life_since_restart',
      spanned_server_restart: true,
    });
  });

  it('the marker this depends on is still what the gap watch writes', () => {
    const gapWatch = fs.readFileSync(path.join(__dirname, 'sidebandGapWatch.service.ts'), 'utf8');
    expect(gapWatch).toContain(`(not back ${SIDEBAND_CAUSE_RESTART_MARKER})`);
    // And the manager hands the cause to the ending.
    const manager = fs.readFileSync(path.join(__dirname, 'sidebandManager.service.ts'), 'utf8');
    expect(manager).toMatch(/reason: 'sideband_lost',\n\s+\/\/[^\n]*\n\s+sidebandCause: reason,/);
  });
});

describe('(iv) a lost ending write is counted, retried, and recorded as late', () => {
  it('outside a test that asks for it, nothing is retried (other suites reach end paths with a failing pool)', async () => {
    vi.useFakeTimers();
    m.upsertSessionEnding.mockRejectedValue(new Error('db down'));
    await recordServerEnding('s1', 'duration_limit', { endedBy: 'system' });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(m.upsertSessionEnding).toHaveBeenCalledTimes(1);
  });

  it('a failed write: counted on the health strip, retried, and the late row and an integrity event say so', async () => {
    vi.useFakeTimers({ now: BOOT + 3_600_000 });
    _retryLostEndingWritesInTests([2_000, 10_000]);
    m.upsertSessionEnding.mockRejectedValueOnce(new Error('db down')).mockRejectedValueOnce(new Error('db down'));
    await recordServerEnding('s1', 'duration_limit', { endedBy: 'system' });
    expect(safetyWriteLossSnapshot().writers).toMatchObject([{ writer: 'session_ending', count: 1 }]);
    expect(safetyWriteLossSnapshot().status).toBe('degraded');
    expect(m.noteIntegrityEvent).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2_000);
    expect(m.upsertSessionEnding).toHaveBeenCalledTimes(2);
    expect(m.noteIntegrityEvent).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(m.upsertSessionEnding).toHaveBeenCalledTimes(3);

    // The row that landed: the same classification, plus how late it was.
    expect(written(2)).toMatchObject({ category: 'finished', reason: 'duration_limit', source: 'server' });
    expect(written(2).detail).toEqual({
      server_reason: 'duration_limit',
      ended_by: 'system',
      recorded_late: true,
      recorded_late_by_ms: 12_000,
      recorded_late_first_attempt: 'write_failed',
      recorded_late_attempts: 3,
    });
    expect(m.noteIntegrityEvent).toHaveBeenCalledTimes(1);
    expect(m.noteIntegrityEvent).toHaveBeenCalledWith({
      sessionId: 's1',
      kind: 'ending_recorded_late',
      reason: 'write_failed',
      detail: { late_by_ms: 12_000, attempts: 3, ending_reason: 'duration_limit' },
    });
    // Nothing further is tried once it has landed.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(m.upsertSessionEnding).toHaveBeenCalledTimes(3);
  });

  it('a write that TIMED OUT (1.5 s): the end path is released at its bound, and the retry says write_timed_out', async () => {
    vi.useFakeTimers({ now: BOOT + 3_600_000 });
    _retryLostEndingWritesInTests([2_000]);
    m.upsertSessionEnding.mockReturnValueOnce(new Promise(() => {}));
    const recording = recordClientEnding('s1', 'participant_ended');
    await vi.advanceTimersByTimeAsync(ENDING_IO_TIMEOUT_MS);
    await recording;
    expect(safetyWriteLossSnapshot().total).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(written(1).detail).toMatchObject({
      client_cause: 'participant_ended',
      recorded_late: true,
      recorded_late_first_attempt: 'write_timed_out',
    });
    expect(m.noteIntegrityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'ending_recorded_late', reason: 'write_timed_out' }),
    );
  });

  it('evidence that was unreadable at the first attempt is read again: the late row carries what the database says', async () => {
    vi.useFakeTimers({ now: BOOT + 3_600_000 });
    _retryLostEndingWritesInTests([2_000]);
    m.getEndingEvidence.mockRejectedValueOnce(new Error('db down'));
    m.upsertSessionEnding.mockRejectedValueOnce(new Error('db down'));
    m.getEndingEvidence.mockResolvedValue(
      evidence({
        crisisFlagged: true,
        crisisSeverity: 'high',
        vendorEvents: ['moderation_terminated_session'],
        createdAt: new Date(BOOT - 600_000),
        lastMessageAt: new Date(BOOT - 30_000),
      }),
    );
    await recordServerEnding('s1', 'abandoned', { endedBy: 'system', seenByThisProcess: false });
    // What the first attempt would have stored: the bare report.
    expect(written(0)).toMatchObject({ category: 'unknown', reason: 'abandoned', safetyPath: null });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(written(1)).toMatchObject({
      category: 'handed_to_person',
      reason: 'vendor_cut_content',
      source: 'server',
      safetyPath: true,
    });
    expect(written(1).detail).toMatchObject({
      reported_reason: 'abandoned',
      reason_replaced_because: 'vendor_evidence',
      spanned_server_restart: true,
      recorded_late: true,
    });
    expect(written(1).detail).not.toHaveProperty('risk_state_unreadable_at_end');
    // Should the first attempt have landed after all, this row takes its place.
    expect(written(1)).toMatchObject({ replacesUnreadableFrom: 'server' });
    expect(written(0)).not.toHaveProperty('replacesUnreadableFrom');
  });

  it('the same for a restart: the inference is made on the retry', async () => {
    vi.useFakeTimers({ now: BOOT + 3_600_000 });
    _retryLostEndingWritesInTests([2_000]);
    m.getEndingEvidence.mockRejectedValueOnce(new Error('db down'));
    m.upsertSessionEnding.mockRejectedValueOnce(new Error('db down'));
    m.getEndingEvidence.mockResolvedValue(
      evidence({ createdAt: new Date(BOOT - 600_000), lastMessageAt: new Date(BOOT - 30_000) }),
    );
    await recordServerEnding('s1', 'abandoned', { endedBy: 'system', seenByThisProcess: false });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(written(1)).toMatchObject({ reason: 'server_restarted', safetyPath: false });
  });

  it('a rebuilt row keeps what the first reading knew the session owed; evidence that WAS readable is not read again', async () => {
    vi.useFakeTimers({ now: BOOT + 3_600_000 });
    _retryLostEndingWritesInTests([2_000]);
    const debts = vi.mocked((await import('./sessionSafetyDebts.service.js')).closeOutSafetyDebts);
    debts.mockResolvedValueOnce({ ladder: 'incomplete', safety_steers_never_injected: 'unknown' });
    debts.mockResolvedValueOnce({ ladder: 'unknown', safety_steers_never_injected: 2 });
    m.getEndingEvidence.mockRejectedValueOnce(new Error('db down'));
    m.upsertSessionEnding.mockRejectedValueOnce(new Error('db down'));
    await recordServerEnding('s1', 'duration_limit', { endedBy: 'system' });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(written(1).detail).toMatchObject({ ladder: 'incomplete', safety_steers_never_injected: 2 });
    expect(m.getEndingEvidence).toHaveBeenCalledTimes(2);

    m.getEndingEvidence.mockClear();
    m.upsertSessionEnding.mockClear();
    m.upsertSessionEnding.mockRejectedValueOnce(new Error('db down'));
    await recordServerEnding('s2', 'duration_limit', { endedBy: 'system' });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(m.upsertSessionEnding).toHaveBeenCalledTimes(2);
    expect(m.getEndingEvidence).toHaveBeenCalledTimes(1);
    expect(written(1)).not.toHaveProperty('replacesUnreadableFrom');
  });

  it('the row is already there (the timed-out write landed, or another end path wrote it on time): no late event, no further retry', async () => {
    vi.useFakeTimers({ now: BOOT + 3_600_000 });
    _retryLostEndingWritesInTests([2_000, 2_000]);
    m.upsertSessionEnding.mockReturnValueOnce(new Promise(() => {}));
    m.upsertSessionEnding.mockResolvedValue({ inserted: false, reason: 'participant_ended', detail: {} });
    const recording = recordClientEnding('s1', 'participant_ended');
    await vi.advanceTimersByTimeAsync(ENDING_IO_TIMEOUT_MS);
    await recording;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(m.upsertSessionEnding).toHaveBeenCalledTimes(2);
    expect(m.noteIntegrityEvent).not.toHaveBeenCalled();
  });

  it('a RETRY that ran out of time and landed all the same is still reported late, once', async () => {
    vi.useFakeTimers({ now: BOOT + 3_600_000 });
    _retryLostEndingWritesInTests([2_000, 2_000]);
    m.upsertSessionEnding.mockRejectedValueOnce(new Error('db down'));
    m.upsertSessionEnding.mockReturnValueOnce(new Promise(() => {}));
    m.upsertSessionEnding.mockResolvedValue({
      inserted: false,
      reason: 'duration_limit',
      detail: { recorded_late: true, recorded_late_by_ms: 2_000 },
    });
    await recordServerEnding('s1', 'duration_limit', { endedBy: 'system' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(m.upsertSessionEnding).toHaveBeenCalledTimes(3);
    expect(m.noteIntegrityEvent).toHaveBeenCalledTimes(1);
    expect(m.noteIntegrityEvent.mock.calls[0][0]).toMatchObject({
      kind: 'ending_recorded_late',
      reason: 'write_failed',
    });
  });

  it('every retry fails: counted once more, never an integrity event that claims it landed, never thrown', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    _retryLostEndingWritesInTests([1_000, 1_000]);
    m.upsertSessionEnding.mockRejectedValue(new Error('db down'));
    await expect(recordServerEnding('s1', 'abandoned', { endedBy: 'system' })).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(m.upsertSessionEnding).toHaveBeenCalledTimes(3);
    expect(m.noteIntegrityEvent).not.toHaveBeenCalled();
    expect(safetyWriteLossSnapshot().writers).toMatchObject([{ writer: 'session_ending', count: 2 }]);
  });

  it('migration 144 not applied is not a lost write: nothing is counted and nothing is retried', async () => {
    vi.useFakeTimers();
    _retryLostEndingWritesInTests([1_000]);
    m.upsertSessionEnding.mockRejectedValue(Object.assign(new Error('relation does not exist'), { code: '42P01' }));
    await recordServerEnding('s1', 'duration_limit', { endedBy: 'system' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(m.upsertSessionEnding).toHaveBeenCalledTimes(1);
    expect(safetyWriteLossSnapshot().total).toBe(0);
  });

  it('a write that works is exactly one write, with nothing about lateness on it', async () => {
    _retryLostEndingWritesInTests([1_000]);
    await recordServerEnding('s1', 'duration_limit', { endedBy: 'system' });
    expect(m.upsertSessionEnding).toHaveBeenCalledTimes(1);
    expect(written().detail).toEqual({ server_reason: 'duration_limit', ended_by: 'system' });
    expect(safetyWriteLossSnapshot().total).toBe(0);
    expect(m.noteIntegrityEvent).not.toHaveBeenCalled();
  });
});

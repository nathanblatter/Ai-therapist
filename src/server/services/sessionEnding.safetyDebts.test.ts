// Harness PRD rows 18 and 19: every ending report closes out what the session
// still owed, and the ending record says so. A session that owed nothing gets
// the ending record it always got (sessionEnding.service.test.ts, unchanged).
import { describe, it, expect, vi, beforeEach } from 'vitest';

const m = vi.hoisted(() => ({
  upsertSessionEnding: vi.fn(),
  getEndingEvidence: vi.fn(),
  closeOutSafetyDebts: vi.fn(),
}));
vi.mock('../db/sessionEndings.queries.js', () => ({
  upsertSessionEnding: m.upsertSessionEnding,
  getSessionEndingRow: vi.fn(async () => null),
  setSessionEndingScreen: vi.fn(),
  getEndingEvidence: m.getEndingEvidence,
  countPagesThatReachedOnCall: vi.fn(async () => 0),
  getContinuationOf: vi.fn(async () => null),
  getEndingScreenCounts: vi.fn(async () => []),
  isMissingEndingsTable: () => false,
  VENDOR_CONTENT_CUT_EVENTS: ['moderation_terminated_session', 'moderation_stop_handed_off'],
  VENDOR_CEILING_EVENT: 'session_expired_in_crisis',
}));
vi.mock('../db/paging.queries.js', () => ({
  getIncidentChainSessionIds: vi.fn(async (id: string) => [id]),
  getParticipantFlagEvents: vi.fn(async () => []),
  getParticipantAssessedRisk: vi.fn(async () => []),
}));
vi.mock('./sessionSafetyDebts.service.js', () => ({ closeOutSafetyDebts: m.closeOutSafetyDebts }));

import { _resetSessionEndingForTests, recordClientEnding, recordServerEnding } from './sessionEnding.service.js';

beforeEach(() => {
  vi.clearAllMocks();
  _resetSessionEndingForTests();
  m.upsertSessionEnding.mockResolvedValue(null);
  m.getEndingEvidence.mockResolvedValue({
    status: 'ended',
    endedBy: 'user',
    sessionType: 'realtime',
    crisisFlagged: false,
    crisisSeverity: null,
    flagIsRecoveryStampOnly: false,
    conversationMessages: 4,
    vendorEvents: [],
  });
  m.closeOutSafetyDebts.mockResolvedValue({});
});

describe('the ending record and what the session still owed', () => {
  it('nothing owed: the detail is exactly what it was', async () => {
    await recordServerEnding('s1', 'model_end_session', { endedBy: 'system' });
    expect(m.closeOutSafetyDebts).toHaveBeenCalledWith('s1');
    expect(m.upsertSessionEnding.mock.calls[0][0].detail).toEqual({
      server_reason: 'model_end_session',
      ended_by: 'system',
    });
  });

  it('a server end with an incomplete ladder and a steer never injected: both are on the record', async () => {
    m.closeOutSafetyDebts.mockResolvedValue({
      ladder: 'incomplete',
      ladder_steps_logged: 1,
      ladder_next: 'plan',
      safety_steers_never_injected: 1,
    });
    await recordServerEnding('s1', 'sideband_lost', { endedBy: 'system' });
    expect(m.upsertSessionEnding.mock.calls[0][0]).toMatchObject({
      category: 'paused_our_side',
      reason: 'monitoring_lost',
      detail: {
        server_reason: 'sideband_lost',
        ended_by: 'system',
        ladder: 'incomplete',
        ladder_steps_logged: 1,
        ladder_next: 'plan',
        safety_steers_never_injected: 1,
      },
    });
  });

  it("the participant's own End, and a closed page, are endings too", async () => {
    m.closeOutSafetyDebts.mockResolvedValue({ ladder: 'not_started', ladder_steps_logged: 0, ladder_next: 'ideation' });
    await recordClientEnding('s1', 'participant_ended');
    expect(m.upsertSessionEnding.mock.calls[0][0].detail).toEqual({
      client_cause: 'participant_ended',
      ladder: 'not_started',
      ladder_steps_logged: 0,
      ladder_next: 'ideation',
    });
  });

  it('the classification of the ending does not depend on it', async () => {
    await recordServerEnding('a', 'model_end_session', { endedBy: 'system' });
    m.closeOutSafetyDebts.mockResolvedValue({ ladder: 'incomplete' });
    await recordServerEnding('b', 'model_end_session', { endedBy: 'system' });
    const [plain, owing] = m.upsertSessionEnding.mock.calls.map((c) => c[0]);
    expect({ ...owing, sessionId: 'a', detail: plain.detail }).toEqual(plain);
  });
});

// Unknown is not safe (harness PRD S2, audit row 17): a typed hand-off decided
// without a complete read of the cut call is RECORDED as such, on both
// sessions. The hand-off itself (wording, flag, links) is exactly what it was
// for the same inputs: the two fail-open edges of row 17 still fail open in
// this package, and are now visible. Database, paging policy and sideband are
// mocked (the harness of textHandoff.service.test.ts).
import { describe, it, expect, vi, beforeEach } from 'vitest';

const q = vi.hoisted(() => ({
  hasOrdinaryOpeningLine: vi.fn(),
  getHandoffRecord: vi.fn(),
  getHandoffSessionRow: vi.fn(),
  getIncidentTurns: vi.fn(),
  getSessionAssessedPeak: vi.fn(),
  getSessionRiskCheckSteps: vi.fn(),
  insertHandoffLink: vi.fn(),
  markTextHandoffContinuation: vi.fn(),
}));
const pq = vi.hoisted(() => ({
  getIncidentChainSessionIds: vi.fn(),
  getParticipantFlagEvents: vi.fn(),
  getParticipantAssessedRisk: vi.fn(),
}));
const paging = vi.hoisted(() => ({
  resolveIncidentPeak: vi.fn(),
  pageHighRisk: vi.fn(),
  pageVendorTermination: vi.fn(),
}));
const sideband = vi.hoisted(() => ({
  waitForUserTurnsScored: vi.fn(),
  sawSession: vi.fn(),
}));
const integrity = vi.hoisted(() => ({ noteIntegrityEvent: vi.fn() }));

vi.mock('../db/textHandoff.queries.js', () => ({
  ...q,
  HANDOFF_EVENT: 'voice_cut_text_handoff',
  VOICE_RETURN_EVENT: 'voice_resumed_from_text',
}));
vi.mock('../db/paging.queries.js', () => ({ ...pq, INCIDENT_CHAIN_BACKSTOP_MS: 12 * 60 * 60 * 1000 }));
vi.mock('./crisisPaging.service.js', () => paging);
vi.mock('./sidebandManager.service.js', () => ({ sidebandManager: sideband }));
vi.mock('./sessionIntegrity.service.js', () => integrity);
vi.mock('../utils/adminBroadcast.js', () => ({
  broadcastAdminEventForSession: vi.fn().mockResolvedValue(undefined),
}));

import { prepareTextHandoff, _resetTextHandoffStateForTests } from './textHandoff.service.js';

const row = (id: string) => ({
  session_id: id,
  user_id: 7,
  session_type: id.startsWith('chat') ? 'chat' : 'realtime',
  status: 'ended',
  crisis_flagged: false,
  crisis_severity: null,
});

const start = () =>
  prepareTextHandoff({
    chatSessionId: 'chat_new',
    continuedFrom: 'live_A',
    reason: 'content',
    canAccess: () => true,
    crisisContact: { phone: '988', text: 'HOME to 741741', enabled: true },
    voiceEnabled: true,
  });

/** What the hand-off decided and wrote, for comparing two runs. */
function decided(result: Awaited<ReturnType<typeof start>>) {
  return {
    payload: result!.payload,
    firstMessage: result!.firstMessage,
    guidance: result!.guidance,
    flag: q.markTextHandoffContinuation.mock.calls,
    links: q.insertHandoffLink.mock.calls,
  };
}

const events = () => integrity.noteIntegrityEvent.mock.calls.map((c) => c[0]);

beforeEach(() => {
  vi.clearAllMocks();
  _resetTextHandoffStateForTests();
  q.insertHandoffLink.mockResolvedValue(undefined);
  q.markTextHandoffContinuation.mockResolvedValue(undefined);
  q.getSessionAssessedPeak.mockResolvedValue('none');
  q.getSessionRiskCheckSteps.mockResolvedValue([]);
  q.getHandoffRecord.mockResolvedValue(null);
  q.hasOrdinaryOpeningLine.mockResolvedValue(false);
  q.getHandoffSessionRow.mockImplementation(async (id: string) => row(id));
  q.getIncidentTurns.mockResolvedValue([]);
  pq.getIncidentChainSessionIds.mockImplementation(async (id: string) => [id]);
  pq.getParticipantFlagEvents.mockResolvedValue([]);
  pq.getParticipantAssessedRisk.mockResolvedValue([]);
  paging.resolveIncidentPeak.mockResolvedValue({ severity: 'none', riskScore: null });
  sideband.waitForUserTurnsScored.mockResolvedValue(true);
  sideband.sawSession.mockReturnValue(true);
  (globalThis as { io?: unknown }).io = undefined;
});

describe('a complete read', () => {
  it('records nothing', async () => {
    const result = await start();
    expect(result!.payload).toMatchObject({ kind: 'neutral', severity: 'none' });
    expect(events()).toEqual([]);
  });
});

describe('the "still scoring" wait runs out', () => {
  it('is recorded on both sessions (the wording was already unknown / crisis)', async () => {
    sideband.waitForUserTurnsScored.mockResolvedValue(false);
    const result = await start();
    expect(result!.payload).toMatchObject({ kind: 'crisis', severity: 'unknown' });
    expect(events()).toEqual([
      {
        sessionId: 'live_A',
        kind: 'handoff_incomplete_read',
        reason: 'wait_timed_out',
        detail: { role: 'cut_session', to: 'chat_new' },
      },
      {
        sessionId: 'chat_new',
        kind: 'handoff_incomplete_read',
        reason: 'wait_timed_out',
        detail: { role: 'continuation', from: 'live_A' },
      },
    ]);
  });
});

describe('the wait throws (row 17, edge a)', () => {
  it('the hand-off is decided exactly as for a settled read, and the incomplete read is recorded', async () => {
    const settled = decided(await start());
    expect(events()).toEqual([]);

    vi.clearAllMocks();
    _resetTextHandoffStateForTests();
    q.insertHandoffLink.mockResolvedValue(undefined);
    q.markTextHandoffContinuation.mockResolvedValue(undefined);
    sideband.sawSession.mockReturnValue(true);
    sideband.waitForUserTurnsScored.mockRejectedValue(new Error('sideband unavailable'));
    const threw = decided(await start());

    // Unchanged in this package: the edge still reads as scored.
    expect(threw).toEqual(settled);
    expect(threw.payload).toMatchObject({ kind: 'neutral', severity: 'none' });
    // New: it is on the record.
    expect(events().map((e) => [e.sessionId, e.kind, e.reason])).toEqual([
      ['live_A', 'handoff_incomplete_read', 'wait_failed'],
      ['chat_new', 'handoff_incomplete_read', 'wait_failed'],
    ]);
  });
});

describe('this process never saw the call (row 17, edge b: a restart, or the other instance during a deploy)', () => {
  it('the hand-off is decided exactly as for a settled read, and the incomplete read is recorded', async () => {
    const settled = decided(await start());

    vi.clearAllMocks();
    _resetTextHandoffStateForTests();
    q.insertHandoffLink.mockResolvedValue(undefined);
    q.markTextHandoffContinuation.mockResolvedValue(undefined);
    sideband.waitForUserTurnsScored.mockResolvedValue(true);
    sideband.sawSession.mockReturnValue(false);
    const blind = decided(await start());

    expect(blind).toEqual(settled);
    expect(sideband.sawSession).toHaveBeenCalledWith('live_A');
    expect(events().map((e) => [e.sessionId, e.kind, e.reason])).toEqual([
      ['live_A', 'handoff_incomplete_read', 'not_this_process'],
      ['chat_new', 'handoff_incomplete_read', 'not_this_process'],
    ]);
  });

  it('a sideband manager without the method is not read as "never saw it"', async () => {
    (sideband as { sawSession?: unknown }).sawSession = undefined;
    try {
      await start();
      expect(events()).toEqual([]);
    } finally {
      sideband.sawSession = vi.fn().mockReturnValue(true);
    }
  });

  it('a lookup that throws records nothing and does not change the wait result', async () => {
    sideband.sawSession.mockImplementation(() => {
      throw new Error('boom');
    });
    const result = await start();
    expect(result!.payload).toMatchObject({ kind: 'neutral', severity: 'none' });
    expect(events()).toEqual([]);
  });
});

describe("the call's risk cannot be read", () => {
  it('is worded as a crisis as before, and recorded', async () => {
    pq.getParticipantFlagEvents.mockRejectedValue(new Error('db down'));
    const result = await start();
    expect(result!.payload).toMatchObject({ kind: 'crisis', severity: 'unknown' });
    expect(events().map((e) => [e.sessionId, e.kind, e.reason])).toEqual([
      ['live_A', 'handoff_incomplete_read', 'risk_read_failed'],
      ['chat_new', 'handoff_incomplete_read', 'risk_read_failed'],
    ]);
  });
});

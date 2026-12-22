import { describe, it, expect, vi, beforeEach } from 'vitest';

// The text hand-off with the unknown-turn floor (harness PRD S5): the two
// fail-open edges of the "still scoring" wait (ai-therapist-493) and a call
// that holds a turn the assessor could not score (ai-therapist-486 part b).
// Behind system_config.unknown_turn_floor; with it off the hand-off is decided
// exactly as before (textHandoff.service.test.ts runs unchanged, and the
// switch-off cases here show the new reads are never made).
// The harness is textHandoff.service.test.ts's (copied: a vi.mock factory
// cannot be shared between files).
const floor = vi.hoisted(() => ({
  unknownTurnFloorEnabled: vi.fn(async () => false),
  readCutCallScoring: vi.fn(async (): Promise<string> => 'settled'),
  hasUnresolvedUnknownTurn: vi.fn(async () => false),
}));
vi.mock('./unknownTurnFloor.js', () => floor);
const integrity = vi.hoisted(() => ({ noteIntegrityEvent: vi.fn() }));
vi.mock('./sessionIntegrity.service.js', () => integrity);

// The text hand-off's decisions (ai-therapist-356): which sessions are the
// incident, what the participant's risk in it was, what the new chat session
// starts flagged at, and what the model is seeded with. Database, paging
// policy and sideband are mocked; the rules under test are this module's.
const q = vi.hoisted(() => ({
  hasOrdinaryOpeningLine: vi.fn(),
  getHandoffRecord: vi.fn(),
  getHandoffSessionRow: vi.fn(),
  getIncidentTurns: vi.fn(),
  getSessionAssessedPeak: vi.fn(),
  getSessionRiskCheckSteps: vi.fn(),
  insertHandoffLink: vi.fn(),
  markTextHandoffContinuation: vi.fn(),
  getScreeningEvidence: vi.fn(),
}));
// The chain lookup and the per-session risk reads (db/paging.queries), the
// same ones the paging policy uses.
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
const sideband = vi.hoisted(() => ({ waitForUserTurnsScored: vi.fn(), untranscribedTurnAtCut: vi.fn() }));
// The screening floor's switch (system_config.vendor_cut_screening_floor).
const cfg = vi.hoisted(() => ({ getSystemConfigByKey: vi.fn() }));

vi.mock('../db/textHandoff.queries.js', () => ({
  ...q,
  HANDOFF_EVENT: 'voice_cut_text_handoff',
  VOICE_RETURN_EVENT: 'voice_resumed_from_text',
}));
vi.mock('../db/paging.queries.js', () => ({ ...pq, INCIDENT_CHAIN_BACKSTOP_MS: 12 * 60 * 60 * 1000 }));
vi.mock('./crisisPaging.service.js', () => paging);
vi.mock('./sidebandManager.service.js', () => ({ sidebandManager: sideband }));
vi.mock('../db/config.queries.js', () => cfg);
vi.mock('../utils/adminBroadcast.js', () => ({
  broadcastAdminEventForSession: vi.fn().mockResolvedValue(undefined),
}));

import {
  HANDOFF_SCORING_WAIT_MS,
  isHandoffSession,
  prepareTextHandoff,
  recordClientHandoffFallback,
  resolveIncidentChain,
  resolveVoiceReturn,
  verifyVoiceReturn,
  _resetTextHandoffStateForTests,
} from './textHandoff.service.js';
import {
  HANDOFF_CEILING_FIRST_MESSAGE,
  HANDOFF_CHECKIN_FIRST_MESSAGE,
  HANDOFF_CRISIS_FIRST_MESSAGE,
  HANDOFF_NEUTRAL_FIRST_MESSAGE,
  HANDOFF_NEUTRAL_FIRST_MESSAGE_NO_VOICE,
} from '../../shared/textHandoff.js';

const USER = 7;
const row = (id: string, over: Record<string, unknown> = {}) => ({
  session_id: id,
  user_id: USER,
  session_type: id.startsWith('chat') ? 'chat' : 'realtime',
  status: 'ended',
  crisis_flagged: false,
  crisis_severity: null,
  ...over,
});
const mine = () => true;
const turn = (sessionId: string, role: string, content: string) => ({
  session_id: sessionId,
  role,
  content,
  created_at: new Date(),
});

type PeakFixture = { severity: string; riskScore: number | null };

/**
 * `peak` sets both reads to the same answer (the risk was in this call);
 * `callPeak` is this call's chain alone (the wording), `participantPeak` the
 * participant across the look-back (the flag). `chains` maps a session to
 * what getIncidentChainSessionIds returns for it, newest first.
 */
function arrange(opts: {
  rows?: Record<string, ReturnType<typeof row>>;
  chains?: Record<string, string[]>;
  peak?: PeakFixture;
  callPeak?: PeakFixture;
  participantPeak?: PeakFixture;
  scored?: boolean;
  turns?: ReturnType<typeof turn>[];
}) {
  const rows = opts.rows ?? { live_A: row('live_A') };
  q.getHandoffSessionRow.mockImplementation(async (id: string) => rows[id] ?? null);
  pq.getIncidentChainSessionIds.mockImplementation(async (id: string) => opts.chains?.[id] ?? [id]);
  const call = opts.callPeak ?? opts.peak ?? { severity: 'none', riskScore: null };
  pq.getParticipantFlagEvents.mockImplementation(async (ids: string[]) =>
    call.severity === 'none' ? [] : [{ session_id: ids[0], severity: call.severity, risk_score: call.riskScore }],
  );
  pq.getParticipantAssessedRisk.mockResolvedValue([]);
  paging.resolveIncidentPeak.mockResolvedValue(opts.participantPeak ?? opts.peak ?? call);
  sideband.waitForUserTurnsScored.mockResolvedValue(opts.scored ?? true);
  q.getIncidentTurns.mockResolvedValue(
    opts.turns ?? [turn('live_A', 'assistant', 'How has this week been?'), turn('live_A', 'user', 'Pretty rough.')],
  );
}

const start = (over: Record<string, unknown> = {}) =>
  prepareTextHandoff({
    chatSessionId: 'chat_new',
    continuedFrom: 'live_A',
    reason: 'content',
    canAccess: mine,
    crisisContact: { phone: '988', text: 'HOME to 741741', enabled: true },
    voiceEnabled: true,
    ...over,
  });

beforeEach(() => {
  vi.clearAllMocks();
  _resetTextHandoffStateForTests();
  q.insertHandoffLink.mockResolvedValue(undefined);
  q.markTextHandoffContinuation.mockResolvedValue(undefined);
  q.getSessionAssessedPeak.mockResolvedValue('none');
  q.getSessionRiskCheckSteps.mockResolvedValue([]);
  q.getHandoffRecord.mockResolvedValue(null);
  q.hasOrdinaryOpeningLine.mockResolvedValue(false);
  // The screening floor: switched off, and no evidence, unless a test says so.
  cfg.getSystemConfigByKey.mockResolvedValue(null);
  q.getScreeningEvidence.mockResolvedValue({
    aiEscalation: false,
    riskCheck: false,
    riskSteer: false,
    scoredLow: false,
  });
  sideband.untranscribedTurnAtCut.mockReturnValue(null);
  (globalThis as { io?: unknown }).io = undefined;
});

beforeEach(() => {
  floor.unknownTurnFloorEnabled.mockResolvedValue(false);
  floor.readCutCallScoring.mockResolvedValue('settled');
  floor.hasUnresolvedUnknownTurn.mockResolvedValue(false);
});

const CALM = { kind: 'neutral', severity: 'none', voiceReturnAllowed: true };
const UNKNOWN = { kind: 'crisis', severity: 'unknown', voiceReturnAllowed: false };

describe('switch OFF: the hand-off is decided as before', () => {
  it('edge 1, the wait throws: still read as scored (the calm hand-off), and none of the new reads is made', async () => {
    arrange({ peak: { severity: 'none', riskScore: null } });
    sideband.waitForUserTurnsScored.mockRejectedValue(new Error('sideband exploded'));
    const result = await start();
    expect(result!.payload).toMatchObject(CALM);
    expect(result!.firstMessage).toBe(HANDOFF_NEUTRAL_FIRST_MESSAGE);
    expect(floor.readCutCallScoring).not.toHaveBeenCalled();
    expect(floor.hasUnresolvedUnknownTurn).not.toHaveBeenCalled();
    // The S2 record of the incomplete read is still made.
    expect(integrity.noteIntegrityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'handoff_incomplete_read', reason: 'wait_failed' }),
    );
  });

  it('a call with an unknown turn on record: not read, the hand-off is calm', async () => {
    arrange({ peak: { severity: 'none', riskScore: null } });
    floor.hasUnresolvedUnknownTurn.mockResolvedValue(true);
    const result = await start();
    expect(result!.payload).toMatchObject(CALM);
    expect(sideband.waitForUserTurnsScored).toHaveBeenCalledWith('live_A', HANDOFF_SCORING_WAIT_MS);
    expect(floor.hasUnresolvedUnknownTurn).not.toHaveBeenCalled();
    expect(q.markTextHandoffContinuation).not.toHaveBeenCalled();
  });

  it('the return to voice does not read unknown turns', async () => {
    arrange({ peak: { severity: 'none', riskScore: null } });
    await start();
    floor.hasUnresolvedUnknownTurn.mockResolvedValue(true);
    expect(await resolveVoiceReturn('chat_new')).toBe(true);
    expect(floor.hasUnresolvedUnknownTurn).not.toHaveBeenCalled();
  });
});

describe('switch ON: the "still scoring" wait fails closed (ai-therapist-493)', () => {
  beforeEach(() => floor.unknownTurnFloorEnabled.mockResolvedValue(true));

  it('everything scored, nothing unknown: the same calm hand-off as with the switch off', async () => {
    arrange({ peak: { severity: 'none', riskScore: null } });
    const result = await start();
    expect(result!.payload).toMatchObject(CALM);
    expect(result!.firstMessage).toBe(HANDOFF_NEUTRAL_FIRST_MESSAGE);
    expect(floor.readCutCallScoring).toHaveBeenCalledWith('live_A', HANDOFF_SCORING_WAIT_MS);
    expect(q.markTextHandoffContinuation).not.toHaveBeenCalled();
    expect(integrity.noteIntegrityEvent).not.toHaveBeenCalled();
  });

  it.each([
    ['edge 1: the wait threw', 'wait_failed', 'wait_failed'],
    ['a turn was still being scored', 'wait_timed_out', 'wait_timed_out'],
    [
      'edge 2: no process state, and the record does not show the last turn as scored',
      'not_scored_on_record',
      'not_this_process',
    ],
  ])('%s: risk is unknown, the existing crisis wording, flagged high with no score', async (_n, read, recorded) => {
    arrange({ peak: { severity: 'none', riskScore: null } });
    floor.readCutCallScoring.mockResolvedValue(read);
    const result = await start();
    expect(result!.payload).toMatchObject(UNKNOWN);
    expect(result!.firstMessage).toBe(HANDOFF_CRISIS_FIRST_MESSAGE);
    expect(q.markTextHandoffContinuation).toHaveBeenCalledWith(
      'chat_new',
      expect.objectContaining({ severity: 'high', riskScore: null }),
    );
    expect(integrity.noteIntegrityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'handoff_incomplete_read', reason: recorded }),
    );
  });

  it('a high flag already on record wins over an unreadable last turn', async () => {
    arrange({ peak: { severity: 'high', riskScore: 90 } });
    floor.readCutCallScoring.mockResolvedValue('wait_failed');
    const result = await start();
    expect(result!.payload).toMatchObject({ kind: 'crisis', severity: 'high' });
    expect(q.markTextHandoffContinuation).toHaveBeenCalledWith('chat_new', expect.objectContaining({ riskScore: 90 }));
  });

  it('the session ceiling is treated the same way (the wait is the same wait)', async () => {
    arrange({ peak: { severity: 'none', riskScore: null } });
    floor.readCutCallScoring.mockResolvedValue('not_scored_on_record');
    const result = await start({ reason: 'expired' });
    expect(result!.payload.severity).toBe('unknown');
    expect(result!.payload.voiceReturnAllowed).toBe(false);
  });
});

describe('switch ON: a call that holds an unknown turn (ai-therapist-486 part b)', () => {
  beforeEach(() => floor.unknownTurnFloorEnabled.mockResolvedValue(true));

  it('reads as risk unknown instead of none: the crisis wording path', async () => {
    arrange({ peak: { severity: 'none', riskScore: null } });
    floor.hasUnresolvedUnknownTurn.mockResolvedValue(true);
    const result = await start();
    expect(result!.payload).toMatchObject(UNKNOWN);
    expect(result!.firstMessage).toBe(HANDOFF_CRISIS_FIRST_MESSAGE);
    expect(floor.hasUnresolvedUnknownTurn).toHaveBeenCalledWith(['live_A']);
  });

  it("the floor's own medium flag is not a medium score: unknown, not the medium wording", async () => {
    arrange({ peak: { severity: 'medium', riskScore: 50 } });
    floor.hasUnresolvedUnknownTurn.mockResolvedValue(true);
    const result = await start();
    expect(result!.payload).toMatchObject(UNKNOWN);
  });

  it('the whole chain of linked sessions is read, not only the cut call', async () => {
    arrange({
      rows: { live_B: row('live_B'), chat_A: row('chat_A'), live_A: row('live_A') },
      chains: { live_B: ['live_B', 'chat_A', 'live_A'] },
      peak: { severity: 'none', riskScore: null },
    });
    floor.hasUnresolvedUnknownTurn.mockResolvedValue(true);
    const result = await start({ continuedFrom: 'live_B' });
    expect(result!.payload.severity).toBe('unknown');
    expect([...(floor.hasUnresolvedUnknownTurn.mock.calls[0] as unknown as [string[]])[0]].sort()).toEqual(
      ['chat_A', 'live_A', 'live_B'].sort(),
    );
  });

  it('a high call stays high, and unknown turns are not read for it', async () => {
    arrange({ peak: { severity: 'high', riskScore: 85 } });
    floor.hasUnresolvedUnknownTurn.mockResolvedValue(true);
    const result = await start();
    expect(result!.payload).toMatchObject({ kind: 'crisis', severity: 'high' });
    expect(floor.hasUnresolvedUnknownTurn).not.toHaveBeenCalled();
  });

  it('a medium call with no unknown turn keeps the medium hand-off', async () => {
    arrange({ peak: { severity: 'medium', riskScore: 55 } });
    const result = await start();
    expect(result!.payload.severity).toBe('medium');
  });
});

describe('switch ON: the return to voice from the hand-off chat', () => {
  beforeEach(() => floor.unknownTurnFloorEnabled.mockResolvedValue(true));

  it('an unknown turn in this chat is a medium signal: withheld until the risk check clears', async () => {
    arrange({ peak: { severity: 'none', riskScore: null } });
    await start();
    expect(await resolveVoiceReturn('chat_new')).toBe(true);
    // A turn of the chat could not be assessed (stored score 0, so the
    // assessed peak still reads none).
    floor.hasUnresolvedUnknownTurn.mockResolvedValue(true);
    expect(await resolveVoiceReturn('chat_new')).toBe(false);
    expect(floor.hasUnresolvedUnknownTurn).toHaveBeenLastCalledWith(['chat_new']);
    q.getSessionRiskCheckSteps.mockResolvedValue([{ step: 'ideation', risk_band: 'low' }]);
    expect(await resolveVoiceReturn('chat_new')).toBe(true);
  });

  it('never lowers a high chat peak', async () => {
    arrange({ peak: { severity: 'none', riskScore: null } });
    await start();
    q.getSessionAssessedPeak.mockResolvedValue('high');
    floor.hasUnresolvedUnknownTurn.mockResolvedValue(true);
    q.getSessionRiskCheckSteps.mockResolvedValue([{ step: 'ideation', risk_band: 'low' }]);
    expect(await resolveVoiceReturn('chat_new')).toBe(false);
  });
});

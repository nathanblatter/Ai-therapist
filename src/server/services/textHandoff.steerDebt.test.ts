import { describe, it, expect, vi, beforeEach } from 'vitest';

// The text hand-off and what the cut call was still owed (harness PRD row
// 18b, ai-therapist-494): a safety steer that never reached the model, or a
// declared monitoring gap, is a fact in the hand-off's decision. Recorded
// always; it changes the decision only behind
// system_config.sideband_gap_enforcement (off: the hand-off is decided
// exactly as before, and the read is off its path).
// The harness is textHandoff.service.test.ts's (copied: a vi.mock factory
// cannot be shared between files).
const debt = vi.hoisted(() => ({
  sidebandGapEnforcementOn: vi.fn(() => false),
  readHandoffSteerDebt: vi.fn(
    async (_sessionIds: string[], _timeoutMs: number, _opts?: { anyGap?: boolean }): Promise<unknown> => 'none',
  ),
}));
vi.mock('./harnessStateSwitches.js', () => ({ sidebandGapEnforcementOn: debt.sidebandGapEnforcementOn }));
vi.mock('./owedSteers.service.js', () => ({ readHandoffSteerDebt: debt.readHandoffSteerDebt }));
const floor = vi.hoisted(() => ({
  unknownTurnFloorOn: vi.fn(() => false),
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

import { prepareTextHandoff, _resetTextHandoffStateForTests } from './textHandoff.service.js';
import { HANDOFF_CRISIS_FIRST_MESSAGE, HANDOFF_NEUTRAL_FIRST_MESSAGE } from '../../shared/textHandoff.js';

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
  floor.unknownTurnFloorOn.mockReturnValue(false);
  floor.readCutCallScoring.mockResolvedValue('settled');
  floor.hasUnresolvedUnknownTurn.mockResolvedValue(false);
});

const CALM = { kind: 'neutral', severity: 'none', voiceReturnAllowed: true };
const UNKNOWN = { kind: 'crisis', severity: 'unknown', voiceReturnAllowed: false };

beforeEach(() => {
  debt.sidebandGapEnforcementOn.mockReturnValue(false);
  debt.readHandoffSteerDebt.mockResolvedValue('none');
});

const OWED = { steerNeverInjected: true, unmonitoredGap: false };
const GAP = { steerNeverInjected: false, unmonitoredGap: true };
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};
const debtEvents = () =>
  integrity.noteIntegrityEvent.mock.calls
    .map((c) => c[0] as { kind: string; reason: string })
    .filter((e) => ['steer_never_injected', 'unmonitored_gap', 'steer_debt_unread'].includes(e.reason));

describe('switch OFF: the hand-off is decided as before', () => {
  it.each([
    ['none', { severity: 'none', riskScore: null }],
    ['medium', { severity: 'medium', riskScore: 55 }],
    ['high', { severity: 'high', riskScore: 90 }],
  ])('a %s call that was owed a steer gets the SAME hand-off as one that was not', async (_name, peak) => {
    arrange({ peak });
    const plain = await start();
    vi.clearAllMocks();
    _resetTextHandoffStateForTests();
    q.insertHandoffLink.mockResolvedValue(undefined);
    q.markTextHandoffContinuation.mockResolvedValue(undefined);
    q.getHandoffRecord.mockResolvedValue(null);
    q.hasOrdinaryOpeningLine.mockResolvedValue(false);
    q.getSessionAssessedPeak.mockResolvedValue('none');
    q.getSessionRiskCheckSteps.mockResolvedValue([]);
    cfg.getSystemConfigByKey.mockResolvedValue(null);
    q.getScreeningEvidence.mockResolvedValue({
      aiEscalation: false,
      riskCheck: false,
      riskSteer: false,
      scoredLow: false,
    });
    sideband.untranscribedTurnAtCut.mockReturnValue(null);
    arrange({ peak });
    debt.readHandoffSteerDebt.mockResolvedValue(OWED);
    const owed = await start();
    expect(owed).toEqual(plain);
  });

  it('the read is the one it was: no wider gap reading with the switch off', async () => {
    arrange({ peak: { severity: 'none', riskScore: null } });
    await start();
    await flush();
    expect(debt.readHandoffSteerDebt).toHaveBeenCalledTimes(1);
    expect(debt.readHandoffSteerDebt.mock.calls[0]).toHaveLength(2);
  });

  it('the debt is still RECORDED on the call (staff-facing, off the hand-off path)', async () => {
    arrange({ peak: { severity: 'none', riskScore: null } });
    debt.readHandoffSteerDebt.mockResolvedValue(OWED);
    const result = await start();
    await flush();
    expect(result!.payload).toMatchObject(CALM);
    // On the call, and on the chat that continues it.
    expect(debtEvents()).toEqual([
      expect.objectContaining({ sessionId: 'live_A', kind: 'handoff_incomplete_read', reason: 'steer_never_injected' }),
      expect.objectContaining({
        sessionId: 'chat_new',
        kind: 'handoff_incomplete_read',
        reason: 'steer_never_injected',
      }),
    ]);
  });

  it('the hand-off does not wait for the read', async () => {
    arrange({ peak: { severity: 'none', riskScore: null } });
    debt.readHandoffSteerDebt.mockReturnValue(new Promise(() => undefined));
    const result = await start();
    expect(result!.payload).toMatchObject(CALM);
  });

  it('a read that fails or cannot be made changes and records nothing', async () => {
    arrange({ peak: { severity: 'none', riskScore: null } });
    debt.readHandoffSteerDebt.mockResolvedValue('unknown');
    expect((await start())!.payload).toMatchObject(CALM);
    await flush();
    _resetTextHandoffStateForTests();
    debt.readHandoffSteerDebt.mockRejectedValue(new Error('db down'));
    expect((await start())!.payload).toMatchObject(CALM);
    await flush();
    expect(debtEvents()).toEqual([]);
  });
});

describe('switch ON: "steer owed and never injected" is a fact in the decision', () => {
  beforeEach(() => debt.sidebandGapEnforcementOn.mockReturnValue(true));

  it('nothing owed: the same calm hand-off as with the switch off', async () => {
    arrange({ peak: { severity: 'none', riskScore: null } });
    const result = await start();
    expect(result!.payload).toMatchObject(CALM);
    expect(result!.firstMessage).toBe(HANDOFF_NEUTRAL_FIRST_MESSAGE);
    expect(debtEvents()).toEqual([]);
  });

  it.each([
    ['a steer that was never injected', OWED, 'steer_never_injected'],
    ['a declared monitoring gap', GAP, 'unmonitored_gap'],
    ['a debt that could not be read', 'unknown', 'steer_debt_unread'],
  ])('a call that read as none, with %s: risk unknown, the crisis hand-off', async (_name, found, reason) => {
    arrange({ peak: { severity: 'none', riskScore: null } });
    debt.readHandoffSteerDebt.mockResolvedValue(found);
    const result = await start();
    expect(result!.payload).toMatchObject(UNKNOWN);
    expect(result!.firstMessage).toBe(HANDOFF_CRISIS_FIRST_MESSAGE);
    expect(debtEvents()).toEqual([
      expect.objectContaining({ sessionId: 'live_A', kind: 'handoff_incomplete_read', reason }),
      expect.objectContaining({ sessionId: 'chat_new', kind: 'handoff_incomplete_read', reason }),
    ]);
  });

  it('a medium call that was owed a steer is unknown, not medium', async () => {
    arrange({ peak: { severity: 'medium', riskScore: 55 } });
    debt.readHandoffSteerDebt.mockResolvedValue(OWED);
    expect((await start())!.payload).toMatchObject(UNKNOWN);
  });

  it('a high call stays high', async () => {
    arrange({ peak: { severity: 'high', riskScore: 90 } });
    debt.readHandoffSteerDebt.mockResolvedValue(OWED);
    const result = await start();
    expect(result!.payload).toMatchObject({ kind: 'crisis', severity: 'high' });
  });

  it('asks for ANY gap longer than the replay (a reconnect gap, a re-attach of unknown length), not only a declared one', async () => {
    arrange({ peak: { severity: 'none', riskScore: null } });
    await start();
    expect(debt.readHandoffSteerDebt.mock.calls[0][2]).toEqual({ anyGap: true });
  });

  it('the store is not there (migration 154 not applied): decided as with the switch off', async () => {
    arrange({ peak: { severity: 'none', riskScore: null } });
    debt.readHandoffSteerDebt.mockResolvedValue('unavailable');
    expect((await start())!.payload).toMatchObject(CALM);
  });

  it('the whole chain of the call is read', async () => {
    arrange({
      rows: { live_A: row('live_A'), live_0: row('live_0') },
      chains: { live_A: ['live_A', 'live_0'] },
      peak: { severity: 'none', riskScore: null },
    });
    await start();
    expect(debt.readHandoffSteerDebt.mock.calls[0][0]).toEqual(expect.arrayContaining(['live_A', 'live_0']));
  });
});

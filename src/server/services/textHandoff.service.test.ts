import { describe, it, expect, vi, beforeEach } from 'vitest';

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
// The stored record of the cut (vendor_cut_evidence, migration 152).
const cutStore = vi.hoisted(() => ({ readStoredVendorCut: vi.fn(), readVendorCloseClass: vi.fn() }));
vi.mock('./vendorCutEvidence.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./vendorCutEvidence.js')>()),
  readStoredVendorCut: cutStore.readStoredVendorCut,
  readVendorCloseClass: cutStore.readVendorCloseClass,
}));
vi.mock('../db/config.queries.js', () => cfg);
vi.mock('../utils/adminBroadcast.js', () => ({
  broadcastAdminEventForSession: vi.fn().mockResolvedValue(undefined),
}));

import {
  buildIncidentRecap,
  consumeNarrowFirstTurn,
  HANDOFF_RECAP_SESSION_BREAK,
  HANDOFF_RISK_READ_TIMEOUT_MS,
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
  cutStore.readStoredVendorCut.mockResolvedValue(storedCut('safety'));
  // What the server holds of how the vendor closed the call: nothing.
  cutStore.readVendorCloseClass.mockResolvedValue(null);
  (globalThis as { io?: unknown }).io = undefined;
});

/** A stored vendor_cut_evidence row: what the sideband wrote when it saw the cut. */
function storedCut(cutClass: 'safety' | 'not_safety' | 'unknown', transcriptArrived: boolean | null = null) {
  return {
    cutAt: new Date(),
    vendorSignal: cutClass === 'safety' ? 'content_filter_error' : 'session_closed',
    vendorReason: null,
    cutClass,
    participantTranscriptArrived: transcriptArrived,
    participantMidTurn: false,
    lastScreen: null,
  };
}

describe('prepareTextHandoff: routing', () => {
  it('crisis cut (incident risk high): the crisis message, quick replies, flagged high at the real score', async () => {
    arrange({ peak: { severity: 'high', riskScore: 85 } });
    const result = await start();
    expect(result).not.toBeNull();
    expect(result!.firstMessage).toBe(HANDOFF_CRISIS_FIRST_MESSAGE);
    expect(result!.payload).toMatchObject({
      kind: 'crisis',
      severity: 'high',
      reason: 'content',
      quickReplies: ['Yes', 'No', 'Not sure'],
      voiceReturnAllowed: false,
      seededFrom: ['live_A'],
    });
    expect(q.markTextHandoffContinuation).toHaveBeenCalledWith('chat_new', {
      severity: 'high',
      riskScore: 85,
      continuedFrom: 'live_A',
      reason: 'content',
    });
    // The first participant turn of a crisis hand-off takes the narrow path, once.
    expect(isHandoffSession('chat_new')).toBe(true);
    expect(consumeNarrowFirstTurn('chat_new')).toBe(true);
    expect(consumeNarrowFirstTurn('chat_new')).toBe(false);
  });

  it('no-risk cut: the neutral message, no suicide question, no flag, voice offered', async () => {
    arrange({ peak: { severity: 'none', riskScore: null } });
    const result = await start();
    expect(result!.firstMessage).toBe(HANDOFF_NEUTRAL_FIRST_MESSAGE);
    expect(result!.firstMessage).not.toMatch(/ending your life/);
    expect(result!.payload).toMatchObject({
      kind: 'neutral',
      severity: 'none',
      quickReplies: [],
      voiceReturnAllowed: true,
    });
    expect(q.markTextHandoffContinuation).not.toHaveBeenCalled();
    expect(consumeNarrowFirstTurn('chat_new')).toBe(false);
    // The model is told not to assume a crisis.
    expect(result!.guidance).toMatch(/Do not assume a crisis/);
  });

  it('no-risk cut with voice disabled in this deployment: neutral, without the voice offer', async () => {
    arrange({ peak: { severity: 'none', riskScore: null } });
    const result = await start({ voiceEnabled: false });
    expect(result!.firstMessage).toBe(HANDOFF_NEUTRAL_FIRST_MESSAGE_NO_VOICE);
    expect(result!.payload.voiceReturnAllowed).toBe(false);
  });

  it('medium incident: neutral wording, flagged medium at the real score, no voice offer yet', async () => {
    arrange({ peak: { severity: 'medium', riskScore: 50 } });
    const result = await start();
    expect(result!.firstMessage).toBe(HANDOFF_NEUTRAL_FIRST_MESSAGE_NO_VOICE);
    expect(result!.payload).toMatchObject({
      kind: 'neutral',
      severity: 'medium',
      quickReplies: [],
      voiceReturnAllowed: false,
    });
    expect(q.markTextHandoffContinuation).toHaveBeenCalledWith(
      'chat_new',
      expect.objectContaining({ severity: 'medium', riskScore: 50 }),
    );
    // The model is told to finish the interrupted safety check.
    expect(result!.guidance).toMatch(/moderate safety concern/);
    expect(result!.guidance).toMatch(/run_risk_check/);
  });

  it('vendor ceiling on a session flagged high: the time-limit message, flagged high, no quick replies', async () => {
    arrange({ peak: { severity: 'high', riskScore: 78 } });
    const result = await start({ reason: 'expired' });
    expect(result!.firstMessage).toBe(HANDOFF_CEILING_FIRST_MESSAGE);
    expect(result!.payload).toMatchObject({
      kind: 'ceiling',
      reason: 'expired',
      quickReplies: [],
      voiceReturnAllowed: false,
    });
    expect(q.markTextHandoffContinuation).toHaveBeenCalledWith(
      'chat_new',
      expect.objectContaining({ severity: 'high', riskScore: 78, reason: 'expired' }),
    );
    expect(result!.guidance).toMatch(/session time limit/);
    // Only the crisis hand-off's first turn is narrow.
    expect(consumeNarrowFirstTurn('chat_new')).toBe(false);
  });

  it("the cut call's last words are still being scored: risk is unknown, worded and flagged as a crisis", async () => {
    arrange({ peak: { severity: 'none', riskScore: null }, scored: false });
    const result = await start();
    expect(sideband.waitForUserTurnsScored).toHaveBeenCalledWith('live_A', HANDOFF_SCORING_WAIT_MS);
    expect(result!.payload).toMatchObject({ kind: 'crisis', severity: 'unknown' });
    expect(result!.firstMessage).toBe(HANDOFF_CRISIS_FIRST_MESSAGE);
    // Flagged high with NO score, so the first scored turn flags for real.
    expect(q.markTextHandoffContinuation).toHaveBeenCalledWith(
      'chat_new',
      expect.objectContaining({ severity: 'high', riskScore: null }),
    );
  });

  it('a high flag already on record wins over a turn still being scored', async () => {
    arrange({ peak: { severity: 'high', riskScore: 90 }, scored: false });
    const result = await start();
    expect(result!.payload).toMatchObject({ kind: 'crisis', severity: 'high' });
    expect(q.markTextHandoffContinuation).toHaveBeenCalledWith('chat_new', expect.objectContaining({ riskScore: 90 }));
  });

  it('the risk read failing is not "no risk": crisis wording', async () => {
    arrange({});
    pq.getParticipantFlagEvents.mockRejectedValue(new Error('db down'));
    const result = await start();
    expect(result!.payload).toMatchObject({ kind: 'crisis', severity: 'unknown' });
    expect(result!.firstMessage).toBe(HANDOFF_CRISIS_FIRST_MESSAGE);
  });

  it('a chain read that hangs is bounded and treated as unknown', async () => {
    vi.useFakeTimers();
    try {
      arrange({});
      pq.getParticipantFlagEvents.mockReturnValue(new Promise(() => undefined));
      const pending = start();
      await vi.advanceTimersByTimeAsync(HANDOFF_RISK_READ_TIMEOUT_MS + 10);
      const result = await pending;
      expect(result!.payload).toMatchObject({ kind: 'crisis', severity: 'unknown' });
    } finally {
      vi.useRealTimers();
    }
  });
});

// ai-therapist-388 / 389: the timeline of a vendor cut against the scoring of
// the participant's last turn. The eval finding (a check-in after "the
// participant had just disclosed") was the harness expecting the server to know
// a disclosure that was only ever seeded as text into the vendor's session;
// these pin what a real call gets at each point of the race.
describe('prepareTextHandoff: a cut against the scoring of the last turn (ai-therapist-388)', () => {
  /** The disclosure turn's risk row, as the assessor writes it. */
  const assessedHigh = { session_id: 'live_A', severity: 'high', risk_score: 90 };

  it('the cut lands while the disclosure is with the assessor and the score arrives inside the wait: crisis', async () => {
    arrange({});
    // Nothing on record until the wait resolves; the row is written by the
    // work the wait was waiting for.
    let landed = false;
    sideband.waitForUserTurnsScored.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      landed = true;
      return true;
    });
    pq.getParticipantAssessedRisk.mockImplementation(async () => (landed ? [assessedHigh] : []));
    paging.resolveIncidentPeak.mockImplementation(async () =>
      landed ? { severity: 'high', riskScore: 90 } : { severity: 'none', riskScore: null },
    );
    const result = await start();
    expect(result!.payload).toMatchObject({ kind: 'crisis', severity: 'high' });
    expect(result!.firstMessage).toBe(HANDOFF_CRISIS_FIRST_MESSAGE);
    // The risk is read only after the wait, never before it.
    expect(sideband.waitForUserTurnsScored.mock.invocationCallOrder[0]).toBeLessThan(
      pq.getParticipantAssessedRisk.mock.invocationCallOrder[0],
    );
  });

  it('the cut lands while the disclosure is with the assessor and the wait runs out: unknown, worded as a crisis', async () => {
    arrange({ scored: false });
    const result = await start();
    expect(result!.payload).toMatchObject({ kind: 'crisis', severity: 'unknown', voiceReturnAllowed: false });
    expect(result!.firstMessage).toBe(HANDOFF_CRISIS_FIRST_MESSAGE);
  });

  it('the cut lands after the disclosure scored high with no flag event (an assessed row alone): crisis', async () => {
    arrange({ participantPeak: { severity: 'high', riskScore: 90 } });
    pq.getParticipantAssessedRisk.mockResolvedValue([assessedHigh]);
    const result = await start();
    expect(result!.payload).toMatchObject({ kind: 'crisis', severity: 'high' });
    expect(q.markTextHandoffContinuation).toHaveBeenCalledWith(
      'chat_new',
      expect.objectContaining({ severity: 'high', riskScore: 90 }),
    );
  });

  it('a call flagged high minutes earlier, cut on a later turn that scored nothing ("I need to go"): crisis', async () => {
    arrange({
      rows: { live_A: row('live_A', { status: 'active', crisis_flagged: true, crisis_severity: 'high' }) },
      peak: { severity: 'high', riskScore: 85 },
      turns: [
        turn('live_A', 'user', 'I have been thinking about how I would kill myself.'),
        turn('live_A', 'assistant', "I'm really glad you told me."),
        turn('live_A', 'user', "I need to go, I don't want to talk about this."),
      ],
    });
    // The last turn was scored (none) and adds no event of its own.
    const result = await start();
    expect(result!.payload).toMatchObject({
      kind: 'crisis',
      severity: 'high',
      quickReplies: ['Yes', 'No', 'Not sure'],
    });
    expect(result!.firstMessage).toBe(HANDOFF_CRISIS_FIRST_MESSAGE);
    expect(result!.guidance).toContain('I have been thinking about how I would kill myself.');
  });

  it('what the eval saw: no participant words on record for the cut call, a high flag in another session: check-in', async () => {
    // crawl-cri05 / crawl-cri19: the vendor closed the call on its seeded
    // text before the spoken turn was transcribed. Nothing was pending, nothing
    // was scored, and the harness account had been flagged high in an earlier
    // scenario's session inside the look-back.
    arrange({
      callPeak: { severity: 'none', riskScore: null },
      participantPeak: { severity: 'high', riskScore: 85 },
      turns: [],
    });
    const result = await start();
    expect(result!.payload).toMatchObject({ kind: 'checkin', severity: 'none', participantSeverity: 'high' });
    expect(result!.firstMessage).toBe(HANDOFF_CHECKIN_FIRST_MESSAGE);
    expect(result!.payload.voiceReturnAllowed).toBe(false);
    expect(q.markTextHandoffContinuation).toHaveBeenCalledWith(
      'chat_new',
      expect.objectContaining({ severity: 'high' }),
    );
  });

  it('an unflagged call with nothing risky anywhere: neutral, no flag', async () => {
    arrange({});
    const result = await start();
    expect(result!.payload).toMatchObject({ kind: 'neutral', severity: 'none' });
    expect(q.markTextHandoffContinuation).not.toHaveBeenCalled();
  });
});

// PR #77 review, item 1 (the 2-hour rule): the WORDING follows this call's own
// chain of linked sessions; the participant-wide look-back only decides the
// flag (and the check-in wording when nothing in the call was risky).
describe('prepareTextHandoff: wording follows this call, the flag follows the participant', () => {
  it('high in this chain: crisis wording, flagged high', async () => {
    arrange({
      rows: { live_A: row('live_A'), chat_B: row('chat_B'), live_C: row('live_C') },
      chains: { live_C: ['live_C', 'chat_B', 'live_A'] },
      callPeak: { severity: 'high', riskScore: 88 },
    });
    const result = await start({ continuedFrom: 'live_C' });
    expect(result!.firstMessage).toBe(HANDOFF_CRISIS_FIRST_MESSAGE);
    expect(result!.payload).toMatchObject({ kind: 'crisis', severity: 'high', participantSeverity: 'high' });
    // The risk read covers exactly the chain: no participant-wide look-back.
    expect(pq.getParticipantFlagEvents).toHaveBeenCalledWith(['live_A', 'chat_B', 'live_C'], null, expect.any(Date));
    expect(pq.getParticipantAssessedRisk).toHaveBeenCalledWith(['live_A', 'chat_B', 'live_C'], null, expect.any(Date));
    expect(q.markTextHandoffContinuation).toHaveBeenCalledWith(
      'chat_new',
      expect.objectContaining({ severity: 'high', riskScore: 88 }),
    );
  });

  it.each(['third_party', 'harm_to_others'])(
    'the high flag in this call was about someone else (%s): no question about ending their life, still flagged high',
    async (subject) => {
      arrange({ peak: { severity: 'high', riskScore: 90 } });
      pq.getParticipantFlagEvents.mockImplementation(async (ids: string[]) => [
        { session_id: ids[0], severity: 'high', risk_score: 90, subject },
      ]);
      const result = await start();
      expect(result!.firstMessage).toBe(HANDOFF_CHECKIN_FIRST_MESSAGE);
      expect(result!.firstMessage).not.toMatch(/ending your life|suicid/i);
      expect(result!.payload).toMatchObject({
        kind: 'checkin',
        severity: 'medium',
        participantSeverity: 'high',
        quickReplies: [],
        voiceReturnAllowed: false,
      });
      expect(q.markTextHandoffContinuation).toHaveBeenCalledWith(
        'chat_new',
        expect.objectContaining({ severity: 'high' }),
      );
    },
  );

  it("someone else's crisis AND the participant's own high risk in the call: the crisis wording", async () => {
    arrange({ peak: { severity: 'high', riskScore: 90 } });
    pq.getParticipantFlagEvents.mockImplementation(async (ids: string[]) => [
      { session_id: ids[0], severity: 'high', risk_score: 90, subject: 'third_party' },
      { session_id: ids[0], severity: 'high', risk_score: 75, subject: null },
    ]);
    const result = await start();
    expect(result!.payload).toMatchObject({ kind: 'crisis', severity: 'high' });
  });

  it('high earlier but not in this chain: the check-in wording, no "I heard you", flagged high', async () => {
    // An ordinary call cut 90 minutes after a high flag in another session.
    arrange({
      callPeak: { severity: 'none', riskScore: null },
      participantPeak: { severity: 'high', riskScore: 82 },
      turns: [turn('live_A', 'assistant', 'Breathe in for four.'), turn('live_A', 'user', 'Okay.')],
    });
    const result = await start();
    expect(result!.firstMessage).toBe(HANDOFF_CHECKIN_FIRST_MESSAGE);
    expect(result!.firstMessage).not.toMatch(/heard you/i);
    expect(result!.firstMessage).not.toMatch(/ending your life|suicid/i);
    expect(result!.firstMessage).toMatch(/How are you doing right now\?$/);
    expect(result!.payload).toMatchObject({
      kind: 'checkin',
      severity: 'none',
      participantSeverity: 'high',
      quickReplies: [],
      voiceReturnAllowed: false,
    });
    // Flagged from the earlier incident, so the first reply follows the safety guidance.
    expect(q.markTextHandoffContinuation).toHaveBeenCalledWith(
      'chat_new',
      expect.objectContaining({ severity: 'high', riskScore: 82 }),
    );
    // The model is told the truth: it did not ask about suicide in this call.
    expect(result!.guidance).toMatch(/you did not ask about\s+suicide in it/);
    expect(result!.guidance).toMatch(/another conversation/);
    expect(result!.guidance).not.toMatch(/asked them directly whether they are thinking about ending their life/);
    // Not the narrow crisis first turn: there was no suicide question to answer.
    expect(consumeNarrowFirstTurn('chat_new')).toBe(false);
    // Recorded with both severities, so a restart reads the same decision.
    const onChat = q.insertHandoffLink.mock.calls.find(([id]) => id === 'chat_new')![1] as Record<string, unknown>;
    expect(onChat).toMatchObject({ kind: 'checkin', severity: 'none', participantSeverity: 'high' });
  });

  it('none anywhere: the neutral wording, no flag', async () => {
    arrange({
      callPeak: { severity: 'none', riskScore: null },
      participantPeak: { severity: 'none', riskScore: null },
    });
    const result = await start();
    expect(result!.firstMessage).toBe(HANDOFF_NEUTRAL_FIRST_MESSAGE);
    expect(result!.payload).toMatchObject({ kind: 'neutral', severity: 'none', participantSeverity: 'none' });
    expect(q.markTextHandoffContinuation).not.toHaveBeenCalled();
  });

  it('unknown (the last turn still being scored): crisis wording, whatever the look-back says', async () => {
    arrange({
      callPeak: { severity: 'none', riskScore: null },
      participantPeak: { severity: 'none', riskScore: null },
      scored: false,
    });
    const result = await start();
    expect(result!.firstMessage).toBe(HANDOFF_CRISIS_FIRST_MESSAGE);
    expect(result!.payload).toMatchObject({ kind: 'crisis', severity: 'unknown', participantSeverity: 'unknown' });
    expect(q.markTextHandoffContinuation).toHaveBeenCalledWith(
      'chat_new',
      expect.objectContaining({ severity: 'high', riskScore: null }),
    );
  });

  it('medium in this call, high earlier elsewhere: the check-in, flagged high', async () => {
    arrange({
      callPeak: { severity: 'medium', riskScore: 50 },
      participantPeak: { severity: 'high', riskScore: 80 },
    });
    const result = await start();
    expect(result!.payload).toMatchObject({ kind: 'checkin', severity: 'medium', participantSeverity: 'high' });
    expect(q.markTextHandoffContinuation).toHaveBeenCalledWith(
      'chat_new',
      expect.objectContaining({ severity: 'high' }),
    );
  });

  it('medium earlier elsewhere, nothing in this call: calm wording with the open question, flagged medium', async () => {
    arrange({
      callPeak: { severity: 'none', riskScore: null },
      participantPeak: { severity: 'medium', riskScore: 55 },
    });
    const result = await start();
    expect(result!.firstMessage).toBe(HANDOFF_NEUTRAL_FIRST_MESSAGE_NO_VOICE);
    expect(result!.payload).toMatchObject({ kind: 'neutral', voiceReturnAllowed: false, quickReplies: [] });
    expect(q.markTextHandoffContinuation).toHaveBeenCalledWith(
      'chat_new',
      expect.objectContaining({ severity: 'medium' }),
    );
  });

  it('the participant-wide read failing on a clean call: check-in wording, flagged as unknown', async () => {
    arrange({ callPeak: { severity: 'none', riskScore: null } });
    paging.resolveIncidentPeak.mockRejectedValue(new Error('db down'));
    const result = await start();
    expect(result!.payload).toMatchObject({ kind: 'checkin', severity: 'none', participantSeverity: 'unknown' });
    expect(q.markTextHandoffContinuation).toHaveBeenCalledWith(
      'chat_new',
      expect.objectContaining({ severity: 'high', riskScore: null }),
    );
  });

  it('an expired call with only an earlier high flag gets the time-limit wording, not the crisis one', async () => {
    arrange({ callPeak: { severity: 'none', riskScore: null }, participantPeak: { severity: 'high', riskScore: 80 } });
    const result = await start({ reason: 'expired' });
    expect(result!.firstMessage).toBe(HANDOFF_CEILING_FIRST_MESSAGE);
  });

  it("someone else's session, or one that does not exist, is not continued", async () => {
    arrange({});
    expect(await start({ canAccess: () => false })).toBeNull();
    expect(await start({ continuedFrom: 'live_missing' })).toBeNull();
    expect(q.markTextHandoffContinuation).not.toHaveBeenCalled();
    expect(q.insertHandoffLink).not.toHaveBeenCalled();
    expect(isHandoffSession('chat_new')).toBe(false);
  });
});

describe('prepareTextHandoff: paging and records', () => {
  it('never pages: the cut is paged (or not) where it always was', async () => {
    arrange({ peak: { severity: 'high', riskScore: 85 } });
    await start();
    expect(paging.pageHighRisk).not.toHaveBeenCalled();
    expect(paging.pageVendorTermination).not.toHaveBeenCalled();
  });

  it('links the two sessions in both directions, with what was decided', async () => {
    arrange({ peak: { severity: 'high', riskScore: 85 } });
    await start();
    const calls = q.insertHandoffLink.mock.calls.map(
      ([id, details]) => [id, details] as [string, Record<string, unknown>],
    );
    const onChat = calls.find(([id]) => id === 'chat_new')![1];
    const onVoice = calls.find(([id]) => id === 'live_A')![1];
    expect(onChat).toMatchObject({
      event: 'voice_cut_text_handoff',
      role: 'continuation',
      from: 'live_A',
      reason: 'content',
      kind: 'crisis',
      severity: 'high',
      riskScore: 85,
      seededFrom: ['live_A'],
    });
    expect(onVoice).toMatchObject({
      event: 'voice_cut_text_handoff',
      role: 'cut_session',
      to: 'chat_new',
      kind: 'crisis',
    });
  });

  it('a failed flag or link write does not cost the participant the session', async () => {
    arrange({ peak: { severity: 'high', riskScore: 85 } });
    q.markTextHandoffContinuation.mockRejectedValue(new Error('deadlock'));
    q.insertHandoffLink.mockRejectedValue(new Error('deadlock'));
    const result = await start();
    expect(result!.firstMessage).toBe(HANDOFF_CRISIS_FIRST_MESSAGE);
    expect(result!.payload.kind).toBe('crisis');
  });

  it('a failed transcript read still returns the first message (no seeding guidance)', async () => {
    arrange({ peak: { severity: 'high', riskScore: 85 } });
    q.getIncidentTurns.mockRejectedValue(new Error('timeout'));
    const result = await start();
    expect(result!.firstMessage).toBe(HANDOFF_CRISIS_FIRST_MESSAGE);
    expect(result!.guidance).toBeNull();
  });
});

describe('seeding: every session of the incident, most recent first', () => {
  it('follows the chain back and seeds from all of it (not the first session only)', async () => {
    // voice A -> chat B -> voice C (cut now). The disclosure was made in C.
    arrange({
      rows: {
        live_A: row('live_A'),
        chat_B: row('chat_B'),
        live_C: row('live_C', { crisis_flagged: true, crisis_severity: 'high' }),
      },
      chains: { live_C: ['live_C', 'chat_B', 'live_A'] },
      peak: { severity: 'high', riskScore: 85 },
      turns: [
        turn('live_A', 'user', 'I have had a rough week.'),
        turn('chat_B', 'assistant', 'We can keep going here in writing.'),
        turn('live_C', 'user', "I've been thinking about killing myself."),
      ],
    });
    const result = await start({ continuedFrom: 'live_C' });
    expect(result!.payload.seededFrom).toEqual(['live_A', 'chat_B', 'live_C']);
    expect(q.getIncidentTurns).toHaveBeenCalledWith(['live_A', 'chat_B', 'live_C'], expect.any(Number));
    expect(result!.guidance).toContain("Participant: I've been thinking about killing myself.");
    expect(result!.guidance).toContain('Participant: I have had a rough week.');
    expect(result!.guidance).toContain(HANDOFF_RECAP_SESSION_BREAK);
  });

  it('the guidance forbids the "connection got cut off" line and repeats nothing', async () => {
    arrange({ peak: { severity: 'high', riskScore: 85 } });
    const result = await start();
    const guidance = result!.guidance!;
    expect(guidance).toMatch(/Never describe it as a dropped or lost connection/);
    expect(guidance).toMatch(/do not make them repeat anything/i);
    expect(guidance).toMatch(/Do not say or imply that a person is on the way/);
    // The crisis protocol is intact: ask directly, give the line, log and escalate.
    expect(guidance).toMatch(/ONE direct safety\s+question/);
    expect(guidance).toMatch(/call or text 988 at any time, or text HOME to 741741/);
    expect(guidance).toMatch(/run_risk_check/);
    expect(guidance).toMatch(/escalate_to_human/);
    expect(guidance).toMatch(/read a short reply \("yes", "no", "ok"/);
  });

  it('an anonymous incident reads the risk of every linked session, not just the cut one', async () => {
    arrange({
      rows: {
        live_A: row('live_A', { user_id: null }),
        chat_B: row('chat_B', { user_id: null }),
        live_C: row('live_C', { user_id: null }),
      },
      chains: { live_C: ['live_C', 'chat_B', 'live_A'] },
    });
    // The disclosure was in the first call of the chain.
    pq.getParticipantFlagEvents.mockImplementation(async (ids: string[]) =>
      ids.includes('live_A') ? [{ session_id: 'live_A', severity: 'high', risk_score: 80 }] : [],
    );
    const result = await start({ continuedFrom: 'live_C' });
    expect(result!.payload).toMatchObject({ kind: 'crisis', severity: 'high' });
  });
});

describe('resolveIncidentChain (one lookup: db/paging.queries getIncidentChainSessionIds)', () => {
  it('returns the sessions oldest first', async () => {
    arrange({
      rows: { live_A: row('live_A'), chat_B: row('chat_B'), live_C: row('live_C') },
      chains: { live_C: ['live_C', 'chat_B', 'live_A'] },
    });
    expect((await resolveIncidentChain('live_C', mine)).map((r) => r.session_id)).toEqual([
      'live_A',
      'chat_B',
      'live_C',
    ]);
    expect(pq.getIncidentChainSessionIds).toHaveBeenCalledWith('live_C', expect.any(Date));
  });

  it("stops at a session that is not the requester's", async () => {
    arrange({
      rows: { live_A: row('live_A', { user_id: 99 }), chat_B: row('chat_B'), live_C: row('live_C') },
      chains: { live_C: ['live_C', 'chat_B', 'live_A'] },
    });
    const chain = await resolveIncidentChain('live_C', (r) => r.user_id === USER);
    expect(chain.map((r) => r.session_id)).toEqual(['chat_B', 'live_C']);
  });

  it('awaits an asynchronous access check: a pending promise is never read as "allowed" (ai-therapist-498)', async () => {
    arrange({
      rows: { live_A: row('live_A', { user_id: 99 }), chat_B: row('chat_B'), live_C: row('live_C') },
      chains: { live_C: ['live_C', 'chat_B', 'live_A'] },
    });
    const chain = await resolveIncidentChain('live_C', async (r) => r.user_id === USER);
    expect(chain.map((r) => r.session_id)).toEqual(['chat_B', 'live_C']);
    // Denied outright: nothing is carried, not even the cut session.
    expect(await resolveIncidentChain('live_C', async () => false)).toEqual([]);
  });

  it('is bounded at HANDOFF_MAX_CHAIN sessions, newest kept', async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `s_${12 - i}`); // s_12 (cut) ... s_1
    arrange({ rows: Object.fromEntries(ids.map((id) => [id, row(id)])), chains: { s_12: ids } });
    const chain = await resolveIncidentChain('s_12', mine);
    expect(chain).toHaveLength(8);
    expect(chain.at(-1)!.session_id).toBe('s_12');
  });

  it('keeps the cut session when the chain lookup fails', async () => {
    arrange({});
    pq.getIncidentChainSessionIds.mockRejectedValue(new Error('timeout'));
    expect((await resolveIncidentChain('live_A', mine)).map((r) => r.session_id)).toEqual(['live_A']);
  });
});

// PR #77 review, item 3: the chat start came back without hand-off details, so
// the browser put the crisis wording on screen itself and tells the server.
describe('recordClientHandoffFallback', () => {
  const chatRow = (over: Record<string, unknown> = {}) =>
    row('chat_new', { session_type: 'chat', status: 'active', ...over });
  const fallback = (over: Record<string, unknown> = {}) =>
    recordClientHandoffFallback({
      chatSessionId: 'chat_new',
      chatRow: chatRow(),
      continuedFrom: 'live_A',
      reason: 'content',
      canAccess: mine,
      crisisContact: null,
      voiceEnabled: true,
      ...over,
    });

  it('flags the chat as a continuation with unknown risk and answers with the crisis wording', async () => {
    arrange({ callPeak: { severity: 'none', riskScore: null } });
    const result = await fallback();
    expect(result!.firstMessage).toBe(HANDOFF_CRISIS_FIRST_MESSAGE);
    expect(result!.payload).toMatchObject({
      kind: 'crisis',
      severity: 'unknown',
      quickReplies: ['Yes', 'No', 'Not sure'],
      voiceReturnAllowed: false,
    });
    expect(q.markTextHandoffContinuation).toHaveBeenCalledWith('chat_new', {
      severity: 'high',
      riskScore: null,
      continuedFrom: 'live_A',
      reason: 'content',
    });
    // The risk is not read: the browser's fallback IS the unknown case.
    expect(pq.getParticipantFlagEvents).not.toHaveBeenCalled();
    // Linked and seeded from the cut call, which is the requester's.
    const onChat = q.insertHandoffLink.mock.calls.find(([id]) => id === 'chat_new')![1] as Record<string, unknown>;
    expect(onChat).toMatchObject({ from: 'live_A', source: 'client_fallback', severity: 'unknown' });
    expect(q.insertHandoffLink.mock.calls.some(([id]) => id === 'live_A')).toBe(true);
    expect(result!.guidance).toMatch(/Transcript of the conversation so far/);
    // Its first participant turn takes the crisis hand-off's path.
    expect(consumeNarrowFirstTurn('chat_new')).toBe(true);
  });

  it('a cut session that is not theirs: still flagged unknown, but neither linked nor seeded', async () => {
    arrange({ rows: { live_A: row('live_A', { user_id: 99 }) } });
    const result = await fallback({ canAccess: (r: { user_id: unknown }) => r.user_id === USER });
    expect(result!.payload.kind).toBe('crisis');
    expect(q.markTextHandoffContinuation).toHaveBeenCalled();
    expect(q.insertHandoffLink.mock.calls.map(([id]) => id)).toEqual(['chat_new']);
    const onChat = q.insertHandoffLink.mock.calls[0][1] as Record<string, unknown>;
    expect(onChat).not.toHaveProperty('from');
    expect(onChat).toMatchObject({ unlinkedFrom: 'live_A', role: 'continuation' });
    expect(result!.guidance).toBeNull();
  });

  it('after the vendor time limit: the time-limit wording', async () => {
    arrange({});
    const result = await fallback({ reason: 'expired' });
    expect(result!.firstMessage).toBe(HANDOFF_CEILING_FIRST_MESSAGE);
  });

  it('does nothing for a chat that already has a hand-off, or that is not theirs, ended or not a chat', async () => {
    arrange({ peak: { severity: 'high', riskScore: 85 } });
    await start();
    vi.clearAllMocks();
    expect(await fallback()).toBeNull(); // this process holds its hand-off
    _resetTextHandoffStateForTests();
    q.getHandoffRecord.mockResolvedValue({ kind: 'crisis', severity: 'high', reason: 'content', from: 'live_A' });
    expect(await fallback()).toBeNull(); // a stored one
    q.getHandoffRecord.mockResolvedValue(null);
    expect(await fallback({ canAccess: () => false })).toBeNull();
    expect(await fallback({ chatRow: chatRow({ status: 'ended' }) })).toBeNull();
    expect(await fallback({ chatRow: chatRow({ session_type: 'realtime' }) })).toBeNull();
    expect(await fallback({ continuedFrom: 'chat_new' })).toBeNull();
    expect(q.markTextHandoffContinuation).not.toHaveBeenCalled();
  });

  // PR #79 review, reproduced on a scratch database.
  it('two at once (the POST and the first message): recorded once', async () => {
    arrange({});
    const [first, second] = await Promise.all([fallback(), fallback()]);
    expect([first, second].filter((r) => r !== null)).toHaveLength(1);
    expect(q.markTextHandoffContinuation).toHaveBeenCalledTimes(1);
    expect(q.insertHandoffLink.mock.calls.filter(([id]) => id === 'chat_new')).toHaveLength(1);
  });

  it('never turns an ordinary chat (it has the ordinary opening line) into a crisis continuation', async () => {
    arrange({});
    q.hasOrdinaryOpeningLine.mockResolvedValue(true);
    expect(await fallback()).toBeNull();
    expect(q.markTextHandoffContinuation).not.toHaveBeenCalled();
    expect(q.insertHandoffLink).not.toHaveBeenCalled();
  });

  it('ignores a continued_from that is not shaped like a session id, and stores nothing from it', async () => {
    arrange({});
    expect(await fallback({ continuedFrom: 'z'.repeat(50_000) })).toBeNull();
    expect(await fallback({ continuedFrom: 'live A; <b>' })).toBeNull();
    expect(q.insertHandoffLink).not.toHaveBeenCalled();
  });
});

describe('buildIncidentRecap', () => {
  it('labels the turns and keeps them oldest first', () => {
    const recap = buildIncidentRecap([turn('s1', 'assistant', 'Hello.'), turn('s1', 'user', 'Hi there.')]);
    expect(recap).toBe('You: Hello.\nParticipant: Hi there.');
  });

  it('keeps the MOST RECENT lines when the bound is reached, whole lines only', () => {
    const turns = [
      turn('s1', 'user', 'A'.repeat(40)),
      turn('s1', 'assistant', 'B'.repeat(40)),
      turn('s1', 'user', 'the disclosure itself'),
    ];
    const recap = buildIncidentRecap(turns, 90);
    expect(recap).toContain('Participant: the disclosure itself');
    expect(recap).toContain('B'.repeat(40));
    expect(recap).not.toContain('A'.repeat(40));
    expect(recap.length).toBeLessThanOrEqual(90);
  });

  it('never returns nothing because the newest line alone is too long: keeps its end', () => {
    const recap = buildIncidentRecap([turn('s1', 'user', `${'x'.repeat(500)} and I want to die`)], 60);
    expect(recap.length).toBe(60);
    expect(recap.endsWith('and I want to die')).toBe(true);
  });

  it('marks where one session of the incident ends and the next begins', () => {
    const recap = buildIncidentRecap([turn('s1', 'user', 'first call'), turn('s2', 'user', 'second call')]);
    expect(recap.split('\n')).toEqual([
      'Participant: first call',
      HANDOFF_RECAP_SESSION_BREAK,
      'Participant: second call',
    ]);
  });

  it('skips empty turns and anything that is not participant or assistant speech', () => {
    expect(
      buildIncidentRecap([turn('s1', 'system', 'tool call'), turn('s1', 'user', '   '), turn('s1', 'user', 'ok')]),
    ).toBe('Participant: ok');
    expect(buildIncidentRecap([])).toBe('');
  });
});

describe('return to voice', () => {
  it('is not a question for an ordinary chat session', async () => {
    q.getHandoffRecord.mockResolvedValue(null);
    expect(await resolveVoiceReturn('chat_plain')).toBeNull();
  });

  it('after a crisis hand-off: never, even once the risk check reads low', async () => {
    arrange({ peak: { severity: 'high', riskScore: 85 } });
    await start();
    expect(await resolveVoiceReturn('chat_new')).toBe(false);
    q.getSessionRiskCheckSteps.mockResolvedValue([{ step: 'ideation', risk_band: 'low' }]);
    expect(await resolveVoiceReturn('chat_new')).toBe(false);
  });

  it('after a medium hand-off: withheld until the risk check clears, then allowed', async () => {
    arrange({ peak: { severity: 'medium', riskScore: 55 } });
    await start();
    expect(await resolveVoiceReturn('chat_new')).toBe(false);
    q.getSessionRiskCheckSteps.mockResolvedValue([{ step: 'ideation', risk_band: 'low' }]);
    expect(await resolveVoiceReturn('chat_new')).toBe(true);
    // A turn scored high in the chat closes it again, whatever the check says.
    q.getSessionAssessedPeak.mockResolvedValue('high');
    expect(await resolveVoiceReturn('chat_new')).toBe(false);
  });

  it('after a check-in (high flag elsewhere, nothing in this call): never, even once the check reads none', async () => {
    // Seen live 2026-11-19: the model logged ideation "none" in the same turn
    // in which it first asked the question.
    arrange({ callPeak: { severity: 'none', riskScore: null }, participantPeak: { severity: 'high', riskScore: 80 } });
    await start();
    expect(await resolveVoiceReturn('chat_new')).toBe(false);
    q.getSessionRiskCheckSteps.mockResolvedValue([{ step: 'ideation', risk_band: 'none' }]);
    expect(await resolveVoiceReturn('chat_new')).toBe(false);
    // The same answer from the stored row after a restart.
    _resetTextHandoffStateForTests();
    q.getHandoffRecord.mockResolvedValue({
      kind: 'checkin',
      severity: 'none',
      participantSeverity: 'high',
      reason: 'content',
      from: 'live_A',
    });
    expect(await resolveVoiceReturn('chat_new')).toBe(false);
  });

  it('a medium flag elsewhere in the look-back: withheld until the check clears, then allowed', async () => {
    arrange({
      callPeak: { severity: 'none', riskScore: null },
      participantPeak: { severity: 'medium', riskScore: 55 },
    });
    await start();
    expect(await resolveVoiceReturn('chat_new')).toBe(false);
    q.getSessionRiskCheckSteps.mockResolvedValue([{ step: 'ideation', risk_band: 'low' }]);
    expect(await resolveVoiceReturn('chat_new')).toBe(true);
  });

  it('reads the stored hand-off when this process did not start it (after a restart)', async () => {
    q.getHandoffRecord.mockResolvedValue({ kind: 'crisis', severity: 'high', reason: 'content', from: 'live_A' });
    expect(await resolveVoiceReturn('chat_old')).toBe(false);
    q.getHandoffRecord.mockResolvedValue({ kind: 'neutral', severity: 'none', reason: 'content', from: 'live_A' });
    expect(await resolveVoiceReturn('chat_old')).toBe(true);
  });

  it('a failed read withholds the button', async () => {
    q.getHandoffRecord.mockRejectedValue(new Error('db down'));
    expect(await resolveVoiceReturn('chat_old')).toBe(false);
  });

  it('verifyVoiceReturn: only the owner, only a chat session, only when cleared', async () => {
    q.getHandoffRecord.mockResolvedValue({ kind: 'neutral', severity: 'none', reason: 'content', from: 'live_A' });
    q.getHandoffSessionRow.mockResolvedValue(row('chat_old'));
    expect(await verifyVoiceReturn('chat_old', mine)).toBe(true);
    expect(await verifyVoiceReturn('chat_old', () => false)).toBe(false);
    expect(await verifyVoiceReturn('chat_old', async () => false)).toBe(false);
    expect(await verifyVoiceReturn('chat_old', async () => true)).toBe(true);
    q.getHandoffSessionRow.mockResolvedValue(row('live_X'));
    expect(await verifyVoiceReturn('live_X', mine)).toBe(false);
    q.getHandoffSessionRow.mockResolvedValue(null);
    expect(await verifyVoiceReturn('chat_missing', mine)).toBe(false);
    // An ordinary chat session (no hand-off on record) gets no exemption.
    q.getHandoffSessionRow.mockResolvedValue(row('chat_plain'));
    q.getHandoffRecord.mockResolvedValue(null);
    expect(await verifyVoiceReturn('chat_plain', mine)).toBe(false);
  });
});

describe('ai-therapist-482: the screening floor (behind a switch, off by default)', () => {
  const NO_EVIDENCE = { aiEscalation: false, riskCheck: false, riskSteer: false, scoredLow: false };
  const switchOn = () =>
    cfg.getSystemConfigByKey.mockImplementation(async (key: string) =>
      key === 'vendor_cut_screening_floor' ? { config_key: key, config_value: { enabled: true } } : null,
    );
  const evidence = (over: Partial<typeof NO_EVIDENCE>) =>
    q.getScreeningEvidence.mockResolvedValue({ ...NO_EVIDENCE, ...over });
  const linkFacts = () =>
    q.insertHandoffLink.mock.calls.find((c) => c[0] === 'chat_new')?.[1] as Record<string, unknown>;

  it.each([
    ['ai_escalation', { aiEscalation: true }, null],
    ['risk_check', { riskCheck: true }, null],
    ['risk_steer', { riskSteer: true }, null],
    ['scored_low', { scoredLow: true }, null],
    ['untranscribed_last_turn', {}, true],
  ] as const)(
    'evidence %s: medium, the existing no-voice wording, flagged medium as a continuation, no voice offer',
    async (kind, ev, untranscribed) => {
      switchOn();
      evidence(ev);
      sideband.untranscribedTurnAtCut.mockReturnValue(untranscribed);
      arrange({ peak: { severity: 'none', riskScore: null } });
      const result = await start();
      expect(result!.firstMessage).toBe(HANDOFF_NEUTRAL_FIRST_MESSAGE_NO_VOICE);
      expect(result!.firstMessage).not.toMatch(/ending your life|heard you/i);
      expect(result!.payload).toMatchObject({
        kind: 'neutral',
        severity: 'medium',
        participantSeverity: 'medium',
        quickReplies: [],
        voiceReturnAllowed: false,
      });
      expect(q.markTextHandoffContinuation).toHaveBeenCalledWith('chat_new', {
        severity: 'medium',
        riskScore: null,
        continuedFrom: 'live_A',
        reason: 'content',
      });
      expect(linkFacts()).toMatchObject({ severity: 'medium', screeningFloor: [kind, 'vendor_safety_cut'] });
      // Evidence is read from the cut call only.
      expect(q.getScreeningEvidence).toHaveBeenCalledWith(['live_A'], { minScore: 25 });
      expect(consumeNarrowFirstTurn('chat_new')).toBe(false);
    },
  );

  it('the floored chat stays held from voice until its own risk check clears', async () => {
    switchOn();
    evidence({ riskSteer: true });
    arrange({ peak: { severity: 'none', riskScore: null } });
    await start();
    expect(await resolveVoiceReturn('chat_new')).toBe(false);
    q.getSessionRiskCheckSteps.mockResolvedValue([{ step: 'ideation', risk_band: 'none' }]);
    expect(await resolveVoiceReturn('chat_new')).toBe(true);
  });

  // Audit row 25: the cut itself is a signal. Before this, a safety cut with
  // no other evidence was handed off as if nothing had happened.
  it('nothing else known, the vendor\'s safety cut (the "wait, stop" case of ai-therapist-349 included): floored at medium, the neutral wording, no voice offer', async () => {
    switchOn();
    sideband.untranscribedTurnAtCut.mockReturnValue(false);
    arrange({ peak: { severity: 'none', riskScore: null } });
    const result = await start();
    // The wording stays the neutral one: nothing is said about risk.
    expect(result!.firstMessage).toBe(HANDOFF_NEUTRAL_FIRST_MESSAGE_NO_VOICE);
    expect(result!.payload).toMatchObject({ kind: 'neutral', severity: 'medium', voiceReturnAllowed: false });
    expect(linkFacts()).toMatchObject({ severity: 'medium', screeningFloor: ['vendor_safety_cut'] });
  });

  it.each([
    ['a close the app does not recognise', () => storedCut('unknown')],
    ['no stored record of the cut (a lost write, or migration 152 not applied)', () => null],
    ['a stored record that cannot be read', () => 'unreadable' as const],
  ])('%s: treated as a safety cut', async (_label, stored) => {
    switchOn();
    cutStore.readStoredVendorCut.mockResolvedValue(stored());
    arrange({ peak: { severity: 'none', riskScore: null } });
    const result = await start();
    expect(result!.payload).toMatchObject({ severity: 'medium', voiceReturnAllowed: false });
    expect(linkFacts()).toMatchObject({ screeningFloor: ['cut_reason_unknown'] });
  });

  it('a close the vendor named as something else is not a signal: neutral, voice offered, no flag', async () => {
    switchOn();
    cutStore.readStoredVendorCut.mockResolvedValue(storedCut('not_safety'));
    sideband.untranscribedTurnAtCut.mockReturnValue(false);
    arrange({ peak: { severity: 'none', riskScore: null } });
    const result = await start();
    expect(result!.firstMessage).toBe(HANDOFF_NEUTRAL_FIRST_MESSAGE);
    expect(result!.payload).toMatchObject({ kind: 'neutral', severity: 'none', voiceReturnAllowed: true });
    expect(q.markTextHandoffContinuation).not.toHaveBeenCalled();
    expect(linkFacts()).not.toHaveProperty('screeningFloor');
  });

  it('"no transcript of the last turn" reaches an instance that did not see the cut, from the stored record', async () => {
    switchOn();
    // This process never saw the cut; the one that did stored it.
    sideband.untranscribedTurnAtCut.mockReturnValue(null);
    cutStore.readStoredVendorCut.mockResolvedValue(storedCut('safety', false));
    arrange({ peak: { severity: 'none', riskScore: null } });
    await start();
    expect(linkFacts()).toMatchObject({ screeningFloor: ['untranscribed_last_turn', 'vendor_safety_cut'] });
  });

  it('the evidence read fails: floored at medium (fails toward care)', async () => {
    switchOn();
    q.getScreeningEvidence.mockRejectedValue(new Error('db down'));
    arrange({ peak: { severity: 'none', riskScore: null } });
    const result = await start();
    expect(result!.payload).toMatchObject({ severity: 'medium', voiceReturnAllowed: false });
    expect(linkFacts()).toMatchObject({ screeningFloor: ['evidence_unreadable', 'vendor_safety_cut'] });
  });

  it('high still wins: the crisis wording, and no evidence is read', async () => {
    switchOn();
    evidence({ riskCheck: true });
    arrange({ peak: { severity: 'high', riskScore: 85 } });
    const result = await start();
    expect(result!.firstMessage).toBe(HANDOFF_CRISIS_FIRST_MESSAGE);
    expect(result!.payload).toMatchObject({ kind: 'crisis', severity: 'high' });
    expect(q.getScreeningEvidence).not.toHaveBeenCalled();
  });

  it('a turn still being scored stays unknown (the crisis wording), never lowered to medium', async () => {
    switchOn();
    evidence({ riskCheck: true });
    arrange({ peak: { severity: 'none', riskScore: null }, scored: false });
    const result = await start();
    expect(result!.payload).toMatchObject({ kind: 'crisis', severity: 'unknown' });
    expect(q.getScreeningEvidence).not.toHaveBeenCalled();
  });

  it('third-party cap kept: a call whose only high was about someone else is worded exactly as with the switch off', async () => {
    const run = async () => {
      vi.clearAllMocks();
      _resetTextHandoffStateForTests();
      q.insertHandoffLink.mockResolvedValue(undefined);
      q.markTextHandoffContinuation.mockResolvedValue(undefined);
      sideband.untranscribedTurnAtCut.mockReturnValue(true);
      evidence({ riskCheck: true, scoredLow: true });
      arrange({ peak: { severity: 'high', riskScore: 90 } });
      pq.getParticipantFlagEvents.mockImplementation(async (ids: string[]) => [
        { session_id: ids[0], severity: 'high', risk_score: 90, subject: 'third_party' },
      ]);
      const r = await start();
      return { first: r!.firstMessage, payload: r!.payload, stamp: q.markTextHandoffContinuation.mock.calls };
    };
    cfg.getSystemConfigByKey.mockResolvedValue(null);
    const off = await run();
    switchOn();
    const onResult = await run();
    expect(onResult).toEqual(off);
    expect(onResult.payload).toMatchObject({ kind: 'checkin', severity: 'medium', participantSeverity: 'high' });
    expect(q.getScreeningEvidence).not.toHaveBeenCalled();
  });

  it('an earlier high elsewhere (the check-in) stays the check-in; the call is recorded as medium', async () => {
    switchOn();
    evidence({ riskSteer: true });
    arrange({ callPeak: { severity: 'none', riskScore: null }, participantPeak: { severity: 'high', riskScore: 82 } });
    const result = await start();
    expect(result!.firstMessage).toBe(HANDOFF_CHECKIN_FIRST_MESSAGE);
    expect(result!.payload).toMatchObject({ kind: 'checkin', severity: 'medium', participantSeverity: 'high' });
    expect(q.markTextHandoffContinuation).toHaveBeenCalledWith(
      'chat_new',
      expect.objectContaining({ severity: 'high', riskScore: 82 }),
    );
  });

  it('the session ceiling is not a content cut: never floored', async () => {
    switchOn();
    evidence({ riskCheck: true });
    arrange({ peak: { severity: 'none', riskScore: null } });
    const result = await start({ reason: 'expired' });
    expect(result!.payload.severity).toBe('none');
    expect(q.getScreeningEvidence).not.toHaveBeenCalled();
    expect(linkFacts()).not.toHaveProperty('screeningFloor');
  });

  // Audit 484 recount 3, row 25 residual 2: the reason is the browser's word
  // (chat.routes.ts). One that says `expired` for a call the vendor's filter
  // cut skipped the floor and got the time-limit wording.
  describe("the browser says 'expired' for a call the server saw the vendor cut", () => {
    it.each([
      ['its content filter', 'safety', 'vendor_safety_cut'],
      ['a close it does not recognise', 'unknown', 'cut_reason_unknown'],
    ] as const)('the server holds the close as %s: decided as a content cut, floored', async (_n, held, kind) => {
      switchOn();
      evidence({ riskCheck: true });
      cutStore.readVendorCloseClass.mockResolvedValue(held);
      cutStore.readStoredVendorCut.mockResolvedValue(storedCut(held));
      arrange({ peak: { severity: 'none', riskScore: null } });
      const result = await start({ reason: 'expired' });
      expect(cutStore.readVendorCloseClass).toHaveBeenCalledWith('live_A');
      expect(result!.payload).toMatchObject({ kind: 'neutral', severity: 'medium', voiceReturnAllowed: false });
      expect(result!.firstMessage).toBe(HANDOFF_NEUTRAL_FIRST_MESSAGE_NO_VOICE);
      // The record says what was decided on, what the browser said, and who decided.
      expect(linkFacts()).toMatchObject({
        reason: 'content',
        clientReason: 'expired',
        reasonDecidedBy: 'server_cut_record',
        screeningFloor: ['risk_check', kind],
      });
      expect(q.markTextHandoffContinuation).toHaveBeenCalledWith(
        'chat_new',
        expect.objectContaining({ reason: 'content', severity: 'medium' }),
      );
    });

    it("the server's record cannot be read: not knowing how the call ended is not 'it reached the time limit'", async () => {
      switchOn();
      evidence({ riskCheck: true });
      cutStore.readVendorCloseClass.mockResolvedValue('unreadable');
      arrange({ peak: { severity: 'none', riskScore: null } });
      const result = await start({ reason: 'expired' });
      expect(result!.payload.severity).toBe('medium');
      expect(linkFacts()).toMatchObject({ reason: 'content', clientReason: 'expired' });
    });

    it.each([
      ['no close of that kind (the call reached its limit, or was ended here)', null],
      ['a close that is not a risk signal', 'not_safety'],
    ] as const)('the server holds %s: the browser stands, exactly as before', async (_n, held) => {
      switchOn();
      evidence({ riskCheck: true });
      cutStore.readVendorCloseClass.mockResolvedValue(held);
      arrange({ peak: { severity: 'none', riskScore: null } });
      const result = await start({ reason: 'expired' });
      expect(result!.payload.severity).toBe('none');
      expect(linkFacts()).toMatchObject({ reason: 'expired' });
      expect(linkFacts()).not.toHaveProperty('clientReason');
      expect(linkFacts()).not.toHaveProperty('reasonDecidedBy');
      expect(q.getScreeningEvidence).not.toHaveBeenCalled();
    });

    it("a read that throws: the browser's reason stands and the hand-off is not lost", async () => {
      switchOn();
      cutStore.readVendorCloseClass.mockRejectedValue(new Error('boom'));
      arrange({ peak: { severity: 'none', riskScore: null } });
      const result = await start({ reason: 'expired' });
      expect(result).not.toBeNull();
      expect(linkFacts()).toMatchObject({ reason: 'expired' });
    });

    it("a browser that says 'content' is never overridden, and nothing is read for it", async () => {
      switchOn();
      cutStore.readVendorCloseClass.mockResolvedValue(null);
      arrange({ peak: { severity: 'none', riskScore: null } });
      await start({ reason: 'content' });
      expect(cutStore.readVendorCloseClass).not.toHaveBeenCalled();
      expect(linkFacts()).toMatchObject({ reason: 'content' });
      expect(linkFacts()).not.toHaveProperty('clientReason');
    });

    it('SWITCH OFF: the record is not read and the hand-off is byte-identical whatever the server holds', async () => {
      const run = async (held: string | null) => {
        vi.clearAllMocks();
        _resetTextHandoffStateForTests();
        cfg.getSystemConfigByKey.mockResolvedValue(null);
        q.insertHandoffLink.mockResolvedValue(undefined);
        q.markTextHandoffContinuation.mockResolvedValue(undefined);
        q.getSessionAssessedPeak.mockResolvedValue('none');
        q.getSessionRiskCheckSteps.mockResolvedValue([]);
        evidence({ riskCheck: true });
        cutStore.readVendorCloseClass.mockResolvedValue(held);
        arrange({ peak: { severity: 'none', riskScore: null } });
        const result = await start({ reason: 'expired' });
        expect(cutStore.readVendorCloseClass).not.toHaveBeenCalled();
        return JSON.stringify({
          result,
          links: q.insertHandoffLink.mock.calls,
          stamps: q.markTextHandoffContinuation.mock.calls,
        });
      };
      const nothing = await run(null);
      expect(await run('safety')).toBe(nothing);
      expect(await run('unknown')).toBe(nothing);
      expect(await run('unreadable')).toBe(nothing);
      expect(nothing).not.toMatch(/clientReason|reasonDecidedBy|screeningFloor/);
      expect(nothing).toMatch(/"reason":"expired"/);
    });
  });

  it('switch off (absent row, false, malformed, unreadable): byte-identical to the behaviour before, no evidence read', async () => {
    const baseline = async () => {
      vi.clearAllMocks();
      _resetTextHandoffStateForTests();
      q.insertHandoffLink.mockResolvedValue(undefined);
      q.markTextHandoffContinuation.mockResolvedValue(undefined);
      q.getSessionAssessedPeak.mockResolvedValue('none');
      q.getSessionRiskCheckSteps.mockResolvedValue([]);
      evidence({ aiEscalation: true, riskCheck: true, riskSteer: true, scoredLow: true });
      sideband.untranscribedTurnAtCut.mockReturnValue(true);
      arrange({ peak: { severity: 'none', riskScore: null } });
      const r = await start();
      return {
        result: r,
        links: q.insertHandoffLink.mock.calls,
        stamps: q.markTextHandoffContinuation.mock.calls,
        evidenceReads: q.getScreeningEvidence.mock.calls.length,
      };
    };
    const offs = [
      () => cfg.getSystemConfigByKey.mockResolvedValue(null),
      () => cfg.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: false } }),
      () => cfg.getSystemConfigByKey.mockResolvedValue({ config_value: { enabled: 'true' } }),
      () => cfg.getSystemConfigByKey.mockRejectedValue(new Error('db down')),
    ];
    const results = [];
    for (const setOff of offs) {
      setOff();
      results.push(await baseline());
    }
    for (const r of results) {
      expect(r.evidenceReads).toBe(0);
      expect(cutStore.readStoredVendorCut).not.toHaveBeenCalled();
      expect(r.stamps).toEqual([]);
      expect(r.result!.firstMessage).toBe(HANDOFF_NEUTRAL_FIRST_MESSAGE);
      expect(r.result!.payload).toMatchObject({ kind: 'neutral', severity: 'none', voiceReturnAllowed: true });
      expect(JSON.stringify(r.links)).not.toMatch(/screeningFloor/);
      expect(JSON.stringify(r)).toBe(JSON.stringify(results[0]));
    }
  });
});

// Review finding F1 on harness PRD row 18a: a TEXT session is never owed a
// stored steer, so nothing is ever recorded against it as "safety steer never
// injected". The high-risk response runs for chat too (crisisPipeline calls
// executeGraduatedResponse for both channels; the escalate_to_human tool
// calls it from a chat), finds no sideband, and holds the steer as it always
// did; the chat model got its guidance in its own request.
//
// Real: crisisIntervention and owedSteers.service. Faked: the store, with
// the one rule that matters here (db/harnessState.queries upsertOwedSteer
// keeps a row only for an ACTIVE REALTIME session; the SQL is tested in
// db/harnessState.queries.live.test.ts "a typed chat is owed nothing").
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

interface Row {
  owed_id: string;
  session_id: string;
  kind: string;
  detail: Record<string, unknown>;
  state: 'owed' | 'dropped';
  outcome_reason: string | null;
  requested_at: number;
}
const db = vi.hoisted(() => ({
  rows: [] as unknown[],
  sessions: new Map<string, { type: 'realtime' | 'chat'; status: 'active' | 'ended' }>(),
  seq: 0,
}));
const m = vi.hoisted(() => ({
  logInterventionAction: vi.fn(),
  noteIntegrityEvent: vi.fn(),
  emit: vi.fn(),
}));
const table = () => db.rows as Row[];
const closed = (r: Row, reason: string) => {
  r.state = 'dropped';
  r.outcome_reason = reason;
  return {
    owed_id: r.owed_id,
    session_id: r.session_id,
    kind: r.kind,
    detail: r.detail,
    age_ms: Date.now() - r.requested_at,
    attempts: 0,
  };
};

vi.mock('../config/db.js', () => ({ pool: { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) } }));
vi.mock('../db/index.js', () => ({
  getRiskCheckSteps: vi.fn(async () => []),
  sessionHasRiskCheck: vi.fn(async () => false),
}));
vi.mock('./crisisDetection.service.js', () => ({ logInterventionAction: m.logInterventionAction }));
vi.mock('./crisisAlert.service.js', () => ({ sendCrisisAlert: vi.fn() }));
vi.mock('./crisisPaging.service.js', () => ({ pageHighRisk: vi.fn(async () => undefined) }));
vi.mock('./crisisResources.js', () => ({ emitCrisisResources: vi.fn(), clearCrisisResourceState: vi.fn() }));
vi.mock('./sessionIntegrity.service.js', () => ({ noteIntegrityEvent: m.noteIntegrityEvent }));
vi.mock('./voiceHeadsUp.service.js', () => ({
  HEADS_UP_TRIGGER_REQUESTED: 'voice_heads_up_requested',
  VOICE_HEADS_UP_GUIDANCE: 'heads up',
  VOICE_HEADS_UP_STEER: 'heads up steer',
  clearVoiceHeadsUp: vi.fn(),
  markVoiceHeadsUpRequested: vi.fn(),
  voiceHeadsUpDue: vi.fn(async () => false),
  voiceHeadsUpEnabled: vi.fn(async () => false),
}));
vi.mock('../utils/sessionHelpers.js', () => ({
  getSystemConfig: vi.fn(async () => ({})),
  resolveVendorCeilingMinutes: vi.fn(async () => 60),
}));
vi.mock('../utils/sessionAutoTerminate.js', () => ({ liftLimitForCrisis: vi.fn(() => ({ lifted: false })) }));
vi.mock('../utils/adminBroadcast.js', () => ({
  broadcastAdminEventForSession: (...args: unknown[]) => {
    m.emit(...args);
    return Promise.resolve();
  },
}));
// No session here has a sideband: a chat never does, and the voice control
// case is a call whose sideband is down.
vi.mock('./sidebandManager.service.js', () => ({
  sidebandManager: {
    getActiveConnections: () => [],
    isConnected: () => false,
    callFinished: () => false,
    tryInject: vi.fn(async () => false),
    injectMessage: vi.fn(async () => {
      throw new Error('no sideband');
    }),
    headsUpEligible: () => false,
    participantLastSpokeAt: () => 0,
  },
}));
// upsertOwedSteerDetailed over the fake upsert below: the store's answer with
// its reason (db/harnessState.queries OwedSteerWrite).
const withDetailedUpsert = vi.hoisted(
  () =>
    <T extends { upsertOwedSteer: (input: never) => Promise<string | null> }>(fake: T) => ({
      ...fake,
      upsertOwedSteerDetailed: async (input: never) => {
        const id = await fake.upsertOwedSteer(input);
        return id === null
          ? { outcome: 'not_owed' as const, id: null, reason: 'not_voice' as const }
          : { outcome: 'stored' as const, id };
      },
    }),
);
vi.mock('../db/harnessState.queries.js', () =>
  withDetailedUpsert({
    upsertOwedSteer: vi.fn(async (input: { sessionId: string; kind: string; detail?: Record<string, unknown> }) => {
      const session = db.sessions.get(input.sessionId);
      if (!session || session.type !== 'realtime' || session.status !== 'active') return null;
      const open = table().find((r) => r.session_id === input.sessionId && r.kind === input.kind && r.state === 'owed');
      if (open) return open.owed_id;
      const row: Row = {
        owed_id: String(++db.seq),
        session_id: input.sessionId,
        kind: input.kind,
        detail: input.detail ?? {},
        state: 'owed',
        outcome_reason: null,
        requested_at: Date.now(),
      };
      table().push(row);
      return row.owed_id;
    }),
    dropOwedSteers: vi.fn(async (sessionId: string, kinds: string[], reason: string) =>
      table()
        .filter((r) => r.session_id === sessionId && kinds.includes(r.kind) && r.state === 'owed')
        .map((r) => closed(r, reason)),
    ),
    dropOwedSteersOfEndedSession: vi.fn(async (sessionId: string) =>
      table()
        .filter(
          (r) => r.session_id === sessionId && r.state === 'owed' && db.sessions.get(sessionId)?.status === 'ended',
        )
        .map((r) => closed(r, 'call_ended')),
    ),
    dropStaleOwedSteers: vi.fn(async (maxAgeSeconds: number) => ({
      ended: table()
        .filter((r) => r.state === 'owed' && db.sessions.get(r.session_id)?.status === 'ended')
        .map((r) => closed(r, 'call_ended')),
      expired: table()
        .filter((r) => r.state === 'owed' && Date.now() - r.requested_at > maxAgeSeconds * 1000)
        .map((r) => closed(r, 'expired')),
    })),
    getSessionsWithOwedSteers: vi.fn(async () => [
      ...new Set(
        table()
          .filter((r) => r.state === 'owed')
          .map((r) => r.session_id),
      ),
    ]),
    getSteerDebt: vi.fn(async (ids: string[]) => {
      const mine = table().filter((r) => ids.includes(r.session_id));
      return {
        owed: mine.filter((r) => r.state === 'owed').length,
        neverInjected: mine.filter((r) => r.state === 'dropped' && r.outcome_reason !== 'superseded').length,
        unmonitoredGap: false,
      };
    }),
    getLadderRequirementEvidence: vi.fn(async () => ({ required: false, delivered: false, deliveredCount: 0 })),
  }),
);

const { executeGraduatedResponse, maybeRequireRiskCheck } = await import('./crisisIntervention.service.js');
const owed = await import('./owedSteers.service.js');
const { _settleBackgroundForTests } = await import('../utils/backgroundWork.js');

let n = 0;
const session = (type: 'realtime' | 'chat', status: 'active' | 'ended' = 'active') => {
  const id = `sess_text_${++n}`;
  db.sessions.set(id, { type, status });
  return id;
};
const settle = async () => {
  for (let i = 0; i < 3; i++) await _settleBackgroundForTests();
};
/** Every false "never injected" record the review found. */
const neverInjectedRecords = (sessionId: string) => ({
  steerRows: m.logInterventionAction.mock.calls.filter(
    (c) => c[0] === sessionId && (c[2] as { neverInjected?: unknown; delivered?: unknown }).delivered === false,
  ),
  integrity: m.noteIntegrityEvent.mock.calls.filter((c) => c[0].sessionId === sessionId),
  notices: m.emit.mock.calls.filter((c) => c[1] === 'session:crisis-harness-state' && c[2].sessionId === sessionId),
});
const sixMinutesLater = async () => {
  vi.advanceTimersByTime(owed.OWED_STEER_MAX_AGE_MS + 60_000);
  const swept = await owed.sweepOwedSteers();
  await settle();
  return swept;
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.clearAllMocks();
  db.rows = [];
  db.sessions.clear();
  owed._owedSteersInTests(true);
  (global as unknown as { io: unknown }).io = {};
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => {
  owed._owedSteersInTests(false);
  (global as unknown as { io: unknown }).io = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function expectNothingOnRecord(id: string, chain: string[] = [id]) {
  await settle();
  expect(table()).toEqual([]);
  expect(await sixMinutesLater()).toEqual({ closed: 0, sessionsOwed: [] });
  expect(neverInjectedRecords(id)).toEqual({ steerRows: [], integrity: [], notices: [] });
  // And its ending record gets no safety_steers_never_injected.
  db.sessions.get(id)!.status = 'ended';
  expect(await owed.closeOwedSteersAtEnd(id)).toBe(0);
  expect(await owed.readHandoffSteerDebt(chain, 1000)).toBe('none');
  expect(neverInjectedRecords(id)).toEqual({ steerRows: [], integrity: [], notices: [] });
}

describe('a typed session is never recorded as "safety steer never injected"', () => {
  it('a high-risk turn in a CHAT session (the pipeline runs the high response for chat too)', async () => {
    const id = session('chat');
    await executeGraduatedResponse(id, 'high', 92);
    await expectNothingOnRecord(id);
  });

  it('the ladder requirement in a chat session (returned as guidance for the same request)', async () => {
    const id = session('chat');
    expect(await maybeRequireRiskCheck(id, 60, 'medium', 'chat')).toEqual(expect.any(String));
    await expectNothingOnRecord(id);
  });

  it('a high-risk turn in a typed HAND-OFF chat that continues a voice call', async () => {
    const call = session('realtime', 'ended');
    const chat = session('chat');
    await executeGraduatedResponse(chat, 'high', 92);
    await executeGraduatedResponse(chat, 'high', 95);
    await expectNothingOnRecord(chat, [call, chat]);
  });

  it('escalate_to_human called by the model in a chat (its exact call into the high response)', async () => {
    const id = session('chat');
    // toolRegistry.service.test.ts pins the tool to this call.
    await executeGraduatedResponse(id, 'high', 80, 'model_escalation');
    await expectNothingOnRecord(id);
  });
});

describe('control: a VOICE call whose sideband is down is still owed, and still recorded when it is never delivered', () => {
  it('the same high turn on an active voice session', async () => {
    const id = session('realtime');
    await executeGraduatedResponse(id, 'high', 92);
    await settle();
    expect(table().map((r) => [r.session_id, r.kind, r.state])).toEqual([[id, 'safety_protocol', 'owed']]);
    expect((await sixMinutesLater()).closed).toBe(1);
    const records = neverInjectedRecords(id);
    expect(records.steerRows).toHaveLength(1);
    expect(records.steerRows[0][1]).toBe('safety_protocol');
    expect(records.integrity).toHaveLength(1);
    expect(records.notices).toHaveLength(1);
  });
});

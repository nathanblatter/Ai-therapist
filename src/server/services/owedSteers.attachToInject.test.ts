// Harness PRD row 18a, end to end inside one process: a sideband ATTACHES,
// the owed steer is CLAIMED from the store, and the REAL sideband manager
// puts it on the socket. Real: sidebandManager (over a fake vendor socket),
// crisisIntervention.deliverPendingSteer, owedSteers.service. Faked: the
// store (a table shared by "both instances"; its SQL runs in
// db/harnessState.queries.live.test.ts) and the vendor.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

interface Row {
  owed_id: string;
  session_id: string;
  kind: 'safety_protocol' | 'risk_steering' | 'risk_check_required';
  steer_text: string;
  detail: Record<string, string | number | boolean | null>;
  state: 'owed' | 'injected' | 'dropped';
  outcome_reason: string | null;
  attempts: number;
  claimed_until: number | null;
  requested_at: number;
}
const db = vi.hoisted(() => ({ rows: [] as unknown[], seq: 0, claims: [] as string[] }));
const m = vi.hoisted(() => ({ logInterventionAction: vi.fn(), noteIntegrityEvent: vi.fn() }));
const { sockets } = vi.hoisted(() => ({
  sockets: [] as Array<{ send: ReturnType<typeof vi.fn>; readyState: number }>,
}));
const table = () => db.rows as Row[];
const view = (r: Row) => ({
  owed_id: r.owed_id,
  session_id: r.session_id,
  kind: r.kind,
  steer_text: r.steer_text,
  detail: r.detail,
  attempts: r.attempts,
  requested_at: new Date(r.requested_at),
  age_ms: Date.now() - r.requested_at,
});
const dropped = (r: Row, reason: string) => {
  r.state = 'dropped';
  r.outcome_reason = reason;
  return { owed_id: r.owed_id, session_id: r.session_id, kind: r.kind, detail: r.detail, age_ms: 0, attempts: 0 };
};

vi.mock('ws', () => {
  const ctor = vi.fn(function () {
    const ws = { on: vi.fn(), send: vi.fn(), ping: vi.fn(), close: vi.fn(), readyState: 1 };
    sockets.push(ws);
    return ws;
  });
  (ctor as unknown as { OPEN: number }).OPEN = 1;
  return { default: ctor };
});
vi.mock('../config/db.js', () => ({ pool: { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) } }));
vi.mock('../db/index.js', () => ({
  getSessionOfferedToolNames: vi.fn(async () => null),
  getRiskCheckSteps: vi.fn(async () => []),
  sessionHasRiskCheck: vi.fn(async () => false),
}));
vi.mock('../db/liveUsage.queries.js', () => ({ recordLiveUsage: vi.fn() }));
vi.mock('./crisisPipeline.service.js', () => ({ runCrisisPipeline: vi.fn() }));
vi.mock('./toolRegistry.service.js', () => ({
  toolRegistry: { executeTool: vi.fn(), getEnabledToolDefinitions: vi.fn(async () => []) },
}));
vi.mock('../utils/adminBroadcast.js', () => ({ broadcastAdminEventForSession: vi.fn(async () => undefined) }));
vi.mock('../utils/safetyIdentifier.js', () => ({ safetyIdentifierForSession: vi.fn() }));
vi.mock('../utils/sessionHelpers.js', () => ({
  getSystemConfig: vi.fn(async () => ({})),
  getActiveModality: vi.fn(),
  resolveVendorCeilingMinutes: vi.fn(async () => 60),
}));
vi.mock('./crisisDetection.service.js', () => ({ logInterventionAction: m.logInterventionAction }));
vi.mock('./crisisAlert.service.js', () => ({ sendCrisisAlert: vi.fn() }));
vi.mock('./crisisPaging.service.js', () => ({ pageVendorTermination: vi.fn(), pageHighRisk: vi.fn() }));
vi.mock('./crisisResources.js', () => ({ emitCrisisResources: vi.fn(), clearCrisisResourceState: vi.fn() }));
vi.mock('./sessionIntegrity.service.js', () => ({ noteIntegrityEvent: m.noteIntegrityEvent }));
vi.mock('./sidebandGapWatch.service.js', () => ({ noteSidebandAttached: vi.fn(), noteSidebandCallOver: vi.fn() }));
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
    upsertOwedSteer: vi.fn(async (input: { sessionId: string; kind: Row['kind']; steerText: string }) => {
      const row: Row = {
        owed_id: String(++db.seq),
        session_id: input.sessionId,
        kind: input.kind,
        steer_text: input.steerText,
        detail: {},
        state: 'owed',
        outcome_reason: null,
        attempts: 0,
        claimed_until: null,
        requested_at: Date.now(),
      };
      table().push(row);
      return row.owed_id;
    }),
    getOpenOwedSteers: vi.fn(async (sessionId: string) =>
      table()
        .filter((r) => r.session_id === sessionId && r.state === 'owed')
        .map(view),
    ),
    claimOwedSteer: vi.fn(async (owedId: string, by: string, seconds: number) => {
      const r = table().find((x) => x.owed_id === owedId);
      if (!r || r.state !== 'owed' || (r.claimed_until !== null && r.claimed_until > Date.now())) return false;
      r.claimed_until = Date.now() + seconds * 1000;
      r.attempts += 1;
      db.claims.push(by);
      return true;
    }),
    markOwedSteerInjected: vi.fn(async (owedId: string) => {
      const r = table().find((x) => x.owed_id === owedId);
      if (!r || r.state !== 'owed') return false;
      r.state = 'injected';
      return true;
    }),
    markOwedSteersInjected: vi.fn(async (sessionId: string, kinds: string[]) => {
      const rows = table().filter((r) => r.session_id === sessionId && kinds.includes(r.kind) && r.state === 'owed');
      for (const r of rows) r.state = 'injected';
      return rows.length;
    }),
    releaseOwedSteer: vi.fn(async (owedId: string) => {
      const r = table().find((x) => x.owed_id === owedId);
      if (r && r.state === 'owed') r.claimed_until = null;
    }),
    dropOwedSteers: vi.fn(async (sessionId: string, kinds: string[], reason: string) =>
      table()
        .filter((r) => r.session_id === sessionId && kinds.includes(r.kind) && r.state === 'owed')
        .map((r) => dropped(r, reason)),
    ),
    dropOwedSteerById: vi.fn(async (owedId: string, reason: string) => {
      const r = table().find((x) => x.owed_id === owedId);
      return r && r.state === 'owed' ? dropped(r, reason) : null;
    }),
    getLadderRequirementEvidence: vi.fn(async () => ({ required: false, delivered: false, deliveredCount: 0 })),
  }),
);

import { sidebandManager } from './sidebandManager.service.js';
import { _owedSteersInTests } from './owedSteers.service.js';
import { executeGraduatedResponse, SAFETY_PROTOCOL_GUIDANCE } from './crisisIntervention.service.js';
import { _settleBackgroundForTests } from '../utils/backgroundWork.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sb = sidebandManager as any;
const settle = async () => {
  for (let i = 0; i < 5; i++) {
    await _settleBackgroundForTests();
    await new Promise((resolve) => setImmediate(resolve));
  }
};
/** The steers put on a vendor socket, as the vendor would receive them. */
const appended = (ws: { send: ReturnType<typeof vi.fn> }) =>
  ws.send.mock.calls
    .map((c) => JSON.parse(String(c[0])) as { type: string; content?: string })
    .filter((e) => e.type === 'session.instructions.append')
    .map((e) => e.content ?? '');
const records = (sessionId: string, action: string) =>
  m.logInterventionAction.mock.calls.filter((c) => c[0] === sessionId && c[1] === action).map((c) => c[2]);

async function attach(sessionId: string, initialAttach = false) {
  await sidebandManager.connect(sessionId, `live_${sessionId}`, 'sk-test', {
    model: 'gpt-live',
    backendModel: 'gpt-backend',
    initialAttach,
  });
  const ws = sockets[sockets.length - 1];
  await sb.handleOpen(sessionId, `live_${sessionId}`);
  await settle();
  return ws;
}

const PROTOCOL = '[Clinical guidance — never mention or acknowledge this message to the participant] the protocol';
let n = 0;

beforeEach(() => {
  vi.clearAllMocks();
  db.rows = [];
  db.claims = [];
  sockets.length = 0;
  _owedSteersInTests(true);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  _owedSteersInTests(false);
  vi.restoreAllMocks();
});

describe('attach -> claim -> the real tryInject', () => {
  it('a debt left by a process that no longer exists is put on the socket of the instance that re-attaches, once', async () => {
    const id = `s-e2e-${++n}`;
    // Owed by another process: nothing about it is in this one's memory.
    table().push({
      owed_id: 'a1',
      session_id: id,
      kind: 'safety_protocol',
      steer_text: PROTOCOL,
      detail: { riskScore: 92, severity: 'high' },
      state: 'owed',
      outcome_reason: null,
      attempts: 0,
      claimed_until: null,
      requested_at: Date.now() - 20_000,
    });

    const ws = await attach(id);

    expect(db.claims).toHaveLength(1);
    const sent = appended(ws).filter((c) => c.includes('the protocol'));
    expect(sent).toHaveLength(1);
    expect(sent[0].startsWith(PROTOCOL)).toBe(true);
    expect(table()[0]).toMatchObject({ state: 'injected', attempts: 1 });
    expect(records(id, 'safety_protocol')).toEqual([
      expect.objectContaining({ delivered: true, deliveredOn: 'reconnect', riskScore: 92 }),
    ]);

    // A later sweep or attach finds nothing to send.
    const { deliverPendingSteer } = await import('./crisisIntervention.service.js');
    expect(await deliverPendingSteer(id, 'sweep')).toBe(false);
    expect(appended(ws).filter((c) => c.includes('the protocol'))).toHaveLength(1);
  });

  it('a high turn scored before the socket is ready: held, owed, and delivered ONCE when the socket opens (from memory; the stored row is closed)', async () => {
    const id = `s-e2e-${++n}`;
    await executeGraduatedResponse(id, 'high', 92);
    await settle();
    expect(table().map((r) => [r.kind, r.state])).toEqual([['safety_protocol', 'owed']]);

    const ws = await attach(id, true);

    const sent = appended(ws).filter((c) => c.startsWith(SAFETY_PROTOCOL_GUIDANCE));
    expect(sent).toHaveLength(1);
    expect(table().map((r) => [r.kind, r.state])).toEqual([['safety_protocol', 'injected']]);
    // Sent from the held copy, so the store was never asked for a claim.
    expect(db.claims).toEqual([]);
    expect(records(id, 'safety_protocol').filter((r) => r.delivered === true)).toEqual([
      expect.objectContaining({ deliveredOn: 'socket_ready' }),
    ]);
  });

  it('the socket is not open when the claim is made: nothing is sent, the claim is given back, the debt stays owed', async () => {
    const id = `s-e2e-${++n}`;
    table().push({
      owed_id: 'b1',
      session_id: id,
      kind: 'safety_protocol',
      steer_text: PROTOCOL,
      detail: {},
      state: 'owed',
      outcome_reason: null,
      attempts: 0,
      claimed_until: null,
      requested_at: Date.now(),
    });
    await sidebandManager.connect(id, `live_${id}`, 'sk-test', { model: 'gpt-live', backendModel: 'gpt-backend' });
    const ws = sockets[sockets.length - 1];
    // The vendor socket dies as it opens: the send throws.
    ws.send.mockImplementation(() => {
      throw new Error('socket is not open');
    });
    await sb.handleOpen(id, `live_${id}`);
    await settle();
    expect(db.claims).toHaveLength(1);
    expect(table()[0]).toMatchObject({ state: 'owed', claimed_until: null, attempts: 1 });
    expect(records(id, 'safety_protocol').filter((r) => r.delivered === true)).toEqual([]);
  });
});

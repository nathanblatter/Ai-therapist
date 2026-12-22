// Harness PRD row 18a (ai-therapist-494): owed safety steers. The store is
// faked here (one shared table, as two app instances share one database);
// the SQL itself, including the claim, runs in
// db/harnessState.queries.live.test.ts.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

interface FakeRow {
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

const db = vi.hoisted(() => ({
  rows: [] as unknown[],
  ended: new Set<string>(),
  /** Sessions with no live voice call to deliver to (a typed chat, a call
   *  the server saw finish, a red-team session): the store keeps nothing. */
  notOwed: new Set<string>(),
  /** How long the store takes to write, in ms. */
  writeDelayMs: 0,
  missing: false,
  failReads: false,
  /** How many of the next writes fail (the database refuses them). */
  failWrites: 0,
  writeAttempts: 0,
  /** What is known about whose session it is (default: a participant's). */
  participation: new Map<string, 'participant' | 'not_participant' | 'unknown'>(),
  /** What the store holds about a monitoring gap on the sessions read. */
  gap: null as null | 'declared' | 'short',
  /** Why the store keeps nothing for a `notOwed` session. */
  notOwedReason: 'not_voice' as
    | 'not_voice'
    | 'not_participant'
    | 'session_not_active'
    | 'call_closed'
    | 'no_session'
    | 'unknown',
  seq: 0,
}));
const m = vi.hoisted(() => ({
  logInterventionAction: vi.fn(),
  noteIntegrityEvent: vi.fn(),
  emit: vi.fn(),
  sideband: { isConnected: vi.fn(), tryInject: vi.fn(), callFinished: vi.fn((_id: string) => false) },
}));

const table = () => db.rows as FakeRow[];
const view = (r: FakeRow) => ({
  owed_id: r.owed_id,
  session_id: r.session_id,
  kind: r.kind,
  steer_text: r.steer_text,
  detail: r.detail,
  attempts: r.attempts,
  requested_at: new Date(r.requested_at),
  age_ms: Date.now() - r.requested_at,
});
const drop = (r: FakeRow, reason: string) => {
  r.state = 'dropped';
  r.outcome_reason = reason;
  return {
    owed_id: r.owed_id,
    session_id: r.session_id,
    kind: r.kind,
    detail: r.detail,
    age_ms: Date.now() - r.requested_at,
    attempts: r.attempts,
  };
};

// upsertOwedSteerDetailed over the fake upsert below: the store's answer with
// its reason (db/harnessState.queries OwedSteerWrite). `db.failWrites` makes
// that many writes fail; `db.notOwedReason` is why the store kept nothing.
const withDetailedUpsert = vi.hoisted(
  () =>
    <T extends { upsertOwedSteer: (input: never) => Promise<string | null> }>(fake: T) => ({
      ...fake,
      sessionParticipation: async (id: string) => db.participation.get(id) ?? 'participant',
      upsertOwedSteerDetailed: async (input: never) => {
        if (db.missing) return { outcome: 'missing' as const, id: null };
        if (db.failWrites > 0) {
          db.failWrites -= 1;
          db.writeAttempts += 1;
          return { outcome: 'failed' as const, id: null };
        }
        db.writeAttempts += 1;
        const id = await fake.upsertOwedSteer(input);
        return id === null
          ? { outcome: 'not_owed' as const, id: null, reason: db.notOwedReason }
          : { outcome: 'stored' as const, id };
      },
    }),
);
vi.mock('../db/harnessState.queries.js', () =>
  withDetailedUpsert({
    upsertOwedSteer: vi.fn(
      async (input: { sessionId: string; kind: FakeRow['kind']; steerText: string; detail?: FakeRow['detail'] }) => {
        if (db.missing) return null;
        if (db.writeDelayMs > 0) await new Promise((r) => setTimeout(r, db.writeDelayMs));
        if (db.notOwed.has(input.sessionId)) return null;
        const open = table().find(
          (r) => r.session_id === input.sessionId && r.kind === input.kind && r.state === 'owed',
        );
        if (open) {
          open.steer_text = input.steerText;
          open.detail = input.detail ?? {};
          open.requested_at = Date.now();
          return open.owed_id;
        }
        const row: FakeRow = {
          owed_id: String(++db.seq),
          session_id: input.sessionId,
          kind: input.kind,
          steer_text: input.steerText,
          detail: input.detail ?? {},
          state: 'owed',
          outcome_reason: null,
          attempts: 0,
          claimed_until: null,
          requested_at: Date.now(),
        };
        table().push(row);
        return row.owed_id;
      },
    ),
    getOpenOwedSteers: vi.fn(async (sessionId: string) =>
      db.missing || db.failReads
        ? null
        : table()
            .filter((r) => r.session_id === sessionId && r.state === 'owed')
            .map(view),
    ),
    claimOwedSteer: vi.fn(async (owedId: string, _by: string, seconds: number) => {
      const r = table().find((x) => x.owed_id === owedId);
      if (!r || r.state !== 'owed' || (r.claimed_until !== null && r.claimed_until > Date.now())) return false;
      r.claimed_until = Date.now() + seconds * 1000;
      r.attempts += 1;
      return true;
    }),
    markOwedSteerInjected: vi.fn(async (owedId: string) => {
      const r = table().find((x) => x.owed_id === owedId);
      if (!r || r.state !== 'owed') return false;
      r.state = 'injected';
      r.claimed_until = null;
      return true;
    }),
    markOwedSteersInjected: vi.fn(async (sessionId: string, kinds: string[]) => {
      const rows = table().filter((r) => r.session_id === sessionId && kinds.includes(r.kind) && r.state === 'owed');
      for (const r of rows) {
        r.state = 'injected';
        r.claimed_until = null;
      }
      return rows.length;
    }),
    releaseOwedSteer: vi.fn(async (owedId: string) => {
      const r = table().find((x) => x.owed_id === owedId);
      if (r && r.state === 'owed') r.claimed_until = null;
    }),
    dropOwedSteers: vi.fn(async (sessionId: string, kinds: string[], reason: string) =>
      db.missing
        ? null
        : table()
            .filter((r) => r.session_id === sessionId && kinds.includes(r.kind) && r.state === 'owed')
            .map((r) => drop(r, reason)),
    ),
    dropOwedSteersOfEndedSession: vi.fn(async (sessionId: string) =>
      db.missing
        ? null
        : table()
            .filter((r) => r.session_id === sessionId && r.state === 'owed' && db.ended.has(sessionId))
            .map((r) => drop(r, 'call_ended')),
    ),
    dropOwedSteerById: vi.fn(async (owedId: string, reason: string) => {
      const r = table().find((x) => x.owed_id === owedId);
      return r && r.state === 'owed' ? drop(r, reason) : null;
    }),
    dropStaleOwedSteers: vi.fn(async (maxAgeSeconds: number) => {
      if (db.missing) return null;
      const ended = table()
        .filter((r) => r.state === 'owed' && db.ended.has(r.session_id))
        .map((r) => drop(r, 'call_ended'));
      const expired = table()
        .filter((r) => r.state === 'owed' && Date.now() - r.requested_at > maxAgeSeconds * 1000)
        .map((r) => drop(r, 'expired'));
      return { ended, expired };
    }),
    getSessionsWithOwedSteers: vi.fn(async () => [
      ...new Set(
        table()
          .filter((r) => r.state === 'owed')
          .map((r) => r.session_id),
      ),
    ]),
    getSteerDebt: vi.fn(async (ids: string[]) => {
      if (db.missing) return null;
      if (db.failReads) throw new Error('db down');
      const mine = table().filter((r) => ids.includes(r.session_id));
      return {
        owed: mine.filter((r) => r.state === 'owed').length,
        neverInjected: mine.filter((r) => r.state === 'dropped' && r.outcome_reason !== 'superseded').length,
        unmonitoredGap: db.gap === 'declared',
        gapOnRecord: db.gap !== null,
      };
    }),
  }),
);
vi.mock('./crisisDetection.service.js', () => ({ logInterventionAction: m.logInterventionAction }));
vi.mock('./sessionIntegrity.service.js', () => ({ noteIntegrityEvent: m.noteIntegrityEvent }));
vi.mock('./sidebandManager.service.js', () => ({ sidebandManager: m.sideband }));
vi.mock('../utils/adminBroadcast.js', () => ({
  broadcastAdminEventForSession: (...args: unknown[]) => {
    m.emit(...args);
    return Promise.resolve();
  },
}));

type Service = typeof import('./owedSteers.service.js');
/** A fresh copy of the service: a process that has just started. The fake
 *  table (the database) is shared. */
async function boot(): Promise<Service> {
  vi.resetModules();
  const service = await import('./owedSteers.service.js');
  service._owedSteersInTests(true);
  return service;
}
const settle = async () => (await import('../utils/backgroundWork.js'))._settleBackgroundForTests();

const PROTOCOL = '[Clinical guidance — never mention or acknowledge this message to the participant] protocol';
const STEER = '[Clinical guidance — never mention or acknowledge this message to the participant] steer';
const LADDER = '[Clinical guidance — never mention or acknowledge this message to the participant] ladder';

let n = 0;
const fresh = () => `sess_owed_${++n}`;
const stateOf = (sessionId: string) =>
  table()
    .filter((r) => r.session_id === sessionId)
    .map((r) => [r.kind, r.state, r.outcome_reason]);

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  db.rows = [];
  db.ended.clear();
  db.notOwed.clear();
  db.writeDelayMs = 0;
  db.missing = false;
  db.failReads = false;
  db.failWrites = 0;
  db.participation.clear();
  db.writeAttempts = 0;
  db.notOwedReason = 'not_voice';
  db.gap = null;
  (global as unknown as { io: unknown }).io = {};
  m.sideband.isConnected.mockReturnValue(true);
  m.sideband.tryInject.mockResolvedValue(true);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  (global as unknown as { io: unknown }).io = undefined;
});

describe('the debt outlives the process that owed it', () => {
  it('a restart between owed and injected: the new process delivers it once and records when', async () => {
    const id = fresh();
    const before = await boot();
    before.oweSteer({
      sessionId: id,
      kind: 'safety_protocol',
      steerText: PROTOCOL,
      detail: { riskScore: 92, severity: 'high' },
    });
    await settle();

    // The process dies; a new one attaches the sideband.
    vi.advanceTimersByTime(40_000);
    const after = await boot();
    const result = await after.deliverOwedSteers(id, 'reconnect');
    expect(result).toMatchObject({ hadRows: true });
    expect(m.sideband.tryInject.mock.calls).toEqual([[id, 'system', PROTOCOL, false]]);
    expect(stateOf(id)).toEqual([['safety_protocol', 'injected', null]]);
    expect(m.logInterventionAction).toHaveBeenCalledWith(
      id,
      'safety_protocol',
      expect.objectContaining({
        delivered: true,
        deliveredOn: 'reconnect',
        heldForMs: 40_000,
        riskScore: 92,
        severity: 'high',
      }),
    );
    // A second attach, or the sweep, finds nothing left to send.
    await after.deliverOwedSteers(id, 'sweep');
    expect(m.sideband.tryInject).toHaveBeenCalledTimes(1);
  });

  it('two instances: only the one that wins the claim injects', async () => {
    const id = fresh();
    const a = await boot();
    a.oweSteer({
      sessionId: id,
      kind: 'risk_steering',
      steerText: STEER,
      detail: { riskScore: 55, severity: 'medium' },
    });
    await settle();
    const b = await boot();
    // Both hold a sideband (the unusual case) and both try at once.
    let release: (v: boolean) => void = () => undefined;
    m.sideband.tryInject.mockImplementationOnce(() => new Promise<boolean>((resolve) => (release = resolve)));
    const first = a.deliverOwedSteers(id, 'reconnect');
    await vi.advanceTimersByTimeAsync(1);
    const second = await b.deliverOwedSteers(id, 'reconnect');
    expect(second).toMatchObject({ delivered: [], hadRows: true });
    release(true);
    expect(((await first) as { delivered: unknown[] }).delivered).toHaveLength(1);
    expect(m.sideband.tryInject).toHaveBeenCalledTimes(1);
    expect(stateOf(id)).toEqual([['risk_steering', 'injected', null]]);
  });

  it('an instance that does not hold the sideband does not take the row', async () => {
    const id = fresh();
    const svc = await boot();
    svc.oweSteer({ sessionId: id, kind: 'safety_protocol', steerText: PROTOCOL });
    await settle();
    m.sideband.isConnected.mockReturnValue(false);
    const result = await svc.deliverOwedSteers(id, 'sweep');
    expect(result).toMatchObject({ delivered: [], hadRows: true });
    expect(m.sideband.tryInject).not.toHaveBeenCalled();
    expect(table()[0].attempts).toBe(0);
    expect(table()[0].claimed_until).toBeNull();
  });
});

describe('failure paths', () => {
  it('the injection throws: the debt stays owed, the claim is given back, and the next attempt delivers', async () => {
    const id = fresh();
    const svc = await boot();
    svc.oweSteer({
      sessionId: id,
      kind: 'safety_protocol',
      steerText: PROTOCOL,
      detail: { riskScore: 90, severity: 'high' },
    });
    await settle();
    m.sideband.tryInject.mockRejectedValueOnce(new Error('socket closed'));
    const failed = await svc.deliverOwedSteers(id, 'reconnect');
    expect(failed).toMatchObject({ delivered: [] });
    expect(stateOf(id)).toEqual([['safety_protocol', 'owed', null]]);
    expect(table()[0].claimed_until).toBeNull();
    expect(m.logInterventionAction).not.toHaveBeenCalled();

    const ok = await svc.deliverOwedSteers(id, 'sweep');
    expect((ok as { delivered: unknown[] }).delivered).toHaveLength(1);
    expect(m.logInterventionAction).toHaveBeenCalledWith(
      id,
      'safety_protocol',
      expect.objectContaining({ delivered: true, deliveredOn: 'sweep', attempts: 2 }),
    );
  });

  it('the sideband reports the steer as not sent: the same', async () => {
    const id = fresh();
    const svc = await boot();
    svc.oweSteer({ sessionId: id, kind: 'risk_steering', steerText: STEER });
    await settle();
    m.sideband.tryInject.mockResolvedValueOnce(false);
    await svc.deliverOwedSteers(id, 'reconnect');
    expect(stateOf(id)).toEqual([['risk_steering', 'owed', null]]);
  });

  it('a process that died holding the claim delays the next attempt, it does not lose the steer', async () => {
    const id = fresh();
    const a = await boot();
    a.oweSteer({ sessionId: id, kind: 'safety_protocol', steerText: PROTOCOL });
    await settle();
    m.sideband.tryInject.mockImplementationOnce(() => new Promise<boolean>(() => undefined));
    void a.deliverOwedSteers(id, 'reconnect');
    await vi.advanceTimersByTimeAsync(1);

    const b = await boot();
    expect(await b.deliverOwedSteers(id, 'reconnect')).toMatchObject({ delivered: [] });
    await vi.advanceTimersByTimeAsync(b.OWED_STEER_CLAIM_SECONDS * 1000 + 1);
    const later = await b.deliverOwedSteers(id, 'sweep');
    expect((later as { delivered: unknown[] }).delivered).toHaveLength(1);
  });

  it('older than the declared limit: never injected, closed as expired, and staff are told', async () => {
    const id = fresh();
    const svc = await boot();
    svc.oweSteer({
      sessionId: id,
      kind: 'safety_protocol',
      steerText: PROTOCOL,
      detail: { riskScore: 95, severity: 'high' },
    });
    await settle();
    vi.advanceTimersByTime(svc.OWED_STEER_MAX_AGE_MS + 1_000);
    await svc.deliverOwedSteers(id, 'reconnect');
    expect(m.sideband.tryInject).not.toHaveBeenCalled();
    expect(stateOf(id)).toEqual([['safety_protocol', 'dropped', 'expired']]);
    expect(m.logInterventionAction).toHaveBeenCalledWith(
      id,
      'safety_protocol',
      expect.objectContaining({ delivered: false, reason: 'never_injected_expired' }),
    );
    expect(m.noteIntegrityEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: id,
        kind: 'pipeline_error_after_scoring',
        reason: 'safety_steer_never_injected',
      }),
    );
    expect(m.emit).toHaveBeenCalledWith(
      expect.anything(),
      'session:crisis-harness-state',
      expect.objectContaining({ sessionId: id, status: 'steer_never_injected' }),
      id,
    );
  });

  it('the call ended: never injected, with that reason on the steer row, the integrity record and the dashboard', async () => {
    const id = fresh();
    const svc = await boot();
    svc.oweSteer({
      sessionId: id,
      kind: 'safety_protocol',
      steerText: PROTOCOL,
      detail: { riskScore: 95, severity: 'high' },
    });
    svc.oweSteer({
      sessionId: id,
      kind: 'risk_check_required',
      steerText: LADDER,
      detail: { riskScore: 95, severity: 'high' },
    });
    // An ending reported while the session is still active closes nothing.
    expect(await svc.closeOwedSteersAtEnd(id)).toBe(0);
    expect(stateOf(id).map((r) => r[1])).toEqual(['owed', 'owed']);
    expect(m.logInterventionAction).not.toHaveBeenCalled();
    db.ended.add(id);
    expect(await svc.closeOwedSteersAtEnd(id)).toBe(2);
    expect(stateOf(id)).toEqual([
      ['safety_protocol', 'dropped', 'call_ended'],
      ['risk_check_required', 'dropped', 'call_ended'],
    ]);
    expect(m.logInterventionAction).toHaveBeenCalledWith(
      id,
      'safety_protocol',
      expect.objectContaining({ delivered: false, reason: 'never_injected_call_ended' }),
    );
    expect(m.logInterventionAction).toHaveBeenCalledWith(
      id,
      'risk_steering',
      expect.objectContaining({
        delivered: false,
        reason: 'never_injected_call_ended',
        trigger: 'risk_check_required',
      }),
    );
    expect(m.noteIntegrityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'risk_check_undelivered', reason: 'never_injected' }),
    );
    // Reported once: a second ending report finds nothing open.
    m.logInterventionAction.mockClear();
    expect(await svc.closeOwedSteersAtEnd(id)).toBe(0);
    expect(m.logInterventionAction).not.toHaveBeenCalled();
    // And nothing is injected into a later reconnect.
    await svc.deliverOwedSteers(id, 'reconnect');
    expect(m.sideband.tryInject).not.toHaveBeenCalled();
  });

  it('the sweep closes the debts of ended sessions and expired ones, and lists what is still owed', async () => {
    const [ended, old, live] = [fresh(), fresh(), fresh()];
    const svc = await boot();
    svc.oweSteer({
      sessionId: old,
      kind: 'risk_steering',
      steerText: STEER,
      detail: { severity: 'low', riskScore: 30 },
    });
    await settle();
    vi.advanceTimersByTime(svc.OWED_STEER_MAX_AGE_MS + 1);
    svc.oweSteer({ sessionId: ended, kind: 'safety_protocol', steerText: PROTOCOL });
    svc.oweSteer({ sessionId: live, kind: 'safety_protocol', steerText: PROTOCOL });
    await settle();
    db.ended.add(ended);
    expect(await svc.sweepOwedSteers()).toEqual({ closed: 2, sessionsOwed: [live] });
    expect(stateOf(ended)).toEqual([['safety_protocol', 'dropped', 'call_ended']]);
    expect(stateOf(old)).toEqual([['risk_steering', 'dropped', 'expired']]);
    // A LOW steer that never went out is on the record but raises no notice.
    expect(m.emit.mock.calls.filter((c) => c[3] === old)).toEqual([]);
    expect(m.emit.mock.calls.filter((c) => c[3] === ended)).toHaveLength(1);
  });
});

describe('what is delivered', () => {
  it('of the protocol and an ordinary steer only the protocol is sent; the ladder requirement is sent besides', async () => {
    const id = fresh();
    const svc = await boot();
    svc.oweSteer({ sessionId: id, kind: 'risk_steering', steerText: STEER });
    svc.oweSteer({ sessionId: id, kind: 'safety_protocol', steerText: PROTOCOL });
    svc.oweSteer({ sessionId: id, kind: 'risk_check_required', steerText: LADDER });
    await svc.deliverOwedSteers(id, 'reconnect', { ladderStillOwed: async () => true });
    expect(m.sideband.tryInject.mock.calls.map((c) => c[2])).toEqual([PROTOCOL, LADDER]);
    expect(stateOf(id)).toEqual([
      ['risk_steering', 'dropped', 'superseded'],
      ['safety_protocol', 'injected', null],
      ['risk_check_required', 'injected', null],
    ]);
  });

  it('a ladder that has moved on since is not asked for again', async () => {
    const id = fresh();
    const svc = await boot();
    svc.oweSteer({ sessionId: id, kind: 'risk_check_required', steerText: LADDER });
    await svc.deliverOwedSteers(id, 'reconnect', { ladderStillOwed: async () => false });
    expect(m.sideband.tryInject).not.toHaveBeenCalled();
    expect(stateOf(id)).toEqual([['risk_check_required', 'dropped', 'superseded']]);
  });

  it('a ladder state that cannot be read: the requirement stands', async () => {
    const id = fresh();
    const svc = await boot();
    svc.oweSteer({ sessionId: id, kind: 'risk_check_required', steerText: LADDER });
    await svc.deliverOwedSteers(id, 'reconnect', {
      ladderStillOwed: async () => {
        throw new Error('db down');
      },
    });
    expect(m.sideband.tryInject).toHaveBeenCalledTimes(1);
  });

  it('a second request of the same kind replaces the first: one debt, the newest text', async () => {
    const id = fresh();
    const svc = await boot();
    svc.oweSteer({ sessionId: id, kind: 'risk_steering', steerText: 'old' });
    svc.oweSteer({ sessionId: id, kind: 'risk_steering', steerText: STEER });
    await svc.deliverOwedSteers(id, 'reconnect');
    expect(m.sideband.tryInject.mock.calls.map((c) => c[2])).toEqual([STEER]);
  });

  it('a newer steer that reached the model the ordinary way closes the older debt', async () => {
    const id = fresh();
    const svc = await boot();
    svc.oweSteer({ sessionId: id, kind: 'risk_steering', steerText: STEER });
    svc.supersedeOwedSteers(id, ['risk_steering']);
    await settle();
    expect(stateOf(id)).toEqual([['risk_steering', 'dropped', 'superseded']]);
    await svc.deliverOwedSteers(id, 'reconnect');
    expect(m.sideband.tryInject).not.toHaveBeenCalled();
    // Superseded is not "never injected": nothing is reported.
    expect(m.noteIntegrityEvent).not.toHaveBeenCalled();
  });
});

describe('a newer request cancels older debts of a lower level WHEN IT IS MADE', () => {
  it('owing the protocol closes an owed ordinary steer at once, before any delivery', async () => {
    const id = fresh();
    const svc = await boot();
    svc.oweSteer({ sessionId: id, kind: 'risk_steering', steerText: STEER });
    svc.oweSteer({ sessionId: id, kind: 'safety_protocol', steerText: PROTOCOL });
    await settle();
    expect(stateOf(id)).toEqual([
      ['risk_steering', 'dropped', 'superseded'],
      ['safety_protocol', 'owed', null],
    ]);
    // Superseded is not "never injected": nothing is reported.
    expect(m.noteIntegrityEvent).not.toHaveBeenCalled();
    expect(m.emit).not.toHaveBeenCalled();
  });

  it('the same level is replaced by the newer request (one debt, the newest text and clock)', async () => {
    const id = fresh();
    const svc = await boot();
    svc.oweSteer({ sessionId: id, kind: 'safety_protocol', steerText: 'old protocol' });
    await settle();
    vi.advanceTimersByTime(60_000);
    svc.oweSteer({ sessionId: id, kind: 'safety_protocol', steerText: PROTOCOL });
    await settle();
    expect(table().filter((r) => r.session_id === id)).toHaveLength(1);
    expect(table()[0]).toMatchObject({ steer_text: PROTOCOL, requested_at: Date.now() });
  });

  it('a lower request does NOT cancel a higher debt, and a stale medium steer never lands after the protocol', async () => {
    const id = fresh();
    const svc = await boot();
    svc.oweSteer({ sessionId: id, kind: 'safety_protocol', steerText: PROTOCOL });
    await settle();
    vi.advanceTimersByTime(1_000);
    svc.oweSteer({ sessionId: id, kind: 'risk_steering', steerText: STEER });
    await settle();
    expect(stateOf(id)).toEqual([
      ['safety_protocol', 'owed', null],
      ['risk_steering', 'owed', null],
    ]);
    await svc.deliverOwedSteers(id, 'reconnect');
    expect(m.sideband.tryInject.mock.calls.map((c) => c[2])).toEqual([PROTOCOL]);
    expect(stateOf(id)).toEqual([
      ['safety_protocol', 'injected', null],
      ['risk_steering', 'dropped', 'superseded'],
    ]);
    // Nothing is left to land later.
    await svc.deliverOwedSteers(id, 'sweep');
    expect(m.sideband.tryInject).toHaveBeenCalledTimes(1);
  });

  it('the protocol does not cancel the ladder requirement, and delivery is in the order they were asked for', async () => {
    const id = fresh();
    const svc = await boot();
    svc.oweSteer({ sessionId: id, kind: 'risk_check_required', steerText: LADDER });
    await settle();
    vi.advanceTimersByTime(1_000);
    svc.oweSteer({ sessionId: id, kind: 'safety_protocol', steerText: PROTOCOL });
    await svc.deliverOwedSteers(id, 'reconnect', { ladderStillOwed: async () => true });
    expect(m.sideband.tryInject.mock.calls.map((c) => c[2])).toEqual([LADDER, PROTOCOL]);
  });
});

describe('a steer this process delivered from the copy it held in memory', () => {
  it('closes the stored row of that kind as injected: no instance sends it again', async () => {
    const id = fresh();
    const svc = await boot();
    svc.oweSteer({ sessionId: id, kind: 'risk_steering', steerText: STEER });
    svc.oweSteer({ sessionId: id, kind: 'risk_check_required', steerText: LADDER });
    // Not settled: the close waits for this process's own write.
    await svc.closeOwedAfterMemoryDelivery(id, 'risk_steering');
    expect(stateOf(id)).toEqual([
      ['risk_steering', 'injected', null],
      ['risk_check_required', 'owed', null],
    ]);
    const other = await boot();
    await other.deliverOwedSteers(id, 'reconnect', { ladderStillOwed: async () => true });
    expect(m.sideband.tryInject.mock.calls.map((c) => c[2])).toEqual([LADDER]);
  });

  it('a held protocol also closes a stored ordinary steer, as superseded', async () => {
    const id = fresh();
    const svc = await boot();
    svc.oweSteer({ sessionId: id, kind: 'safety_protocol', steerText: PROTOCOL });
    await settle();
    svc.oweSteer({ sessionId: id, kind: 'risk_steering', steerText: STEER });
    await svc.closeOwedAfterMemoryDelivery(id, 'safety_protocol');
    expect(stateOf(id)).toEqual([
      ['safety_protocol', 'injected', null],
      ['risk_steering', 'dropped', 'superseded'],
    ]);
  });
});

describe('review R1: a call THIS process saw finish is owed nothing, whatever the database says', () => {
  it('the record of the finish has not landed (the store would still take the row): nothing is stored', async () => {
    const id = fresh();
    m.sideband.callFinished.mockImplementation((s: string) => s === id);
    const svc = await boot();
    svc.oweSteer({ sessionId: id, kind: 'safety_protocol', steerText: PROTOCOL });
    svc.oweSteer({ sessionId: id, kind: 'risk_check_required', steerText: LADDER });
    await settle();
    expect(table()).toEqual([]);
    // Another session is owed as before.
    const other = fresh();
    svc.oweSteer({ sessionId: other, kind: 'risk_steering', steerText: STEER });
    await settle();
    expect(stateOf(other)).toEqual([['risk_steering', 'owed', null]]);
    m.sideband.callFinished.mockReturnValue(false);
  });
});

describe('review (minor): a debt this process already sent from memory is not sent a second time', () => {
  it('the stored delivery asks at the last moment, closes the row as injected and injects nothing', async () => {
    const id = fresh();
    const svc = await boot();
    svc.oweSteer({ sessionId: id, kind: 'risk_steering', steerText: STEER });
    svc.oweSteer({ sessionId: id, kind: 'risk_check_required', steerText: LADDER });
    await settle();
    const asked: string[] = [];
    const out = await svc.deliverOwedSteers(id, 'sweep', {
      ladderStillOwed: async () => true,
      sentFromMemory: (row) => {
        asked.push(row.kind);
        return row.kind === 'risk_steering';
      },
    });
    expect(asked).toEqual(['risk_steering', 'risk_check_required']);
    expect(m.sideband.tryInject.mock.calls.map((c) => c[2])).toEqual([LADDER]);
    expect(stateOf(id)).toEqual([
      ['risk_steering', 'injected', null],
      ['risk_check_required', 'injected', null],
    ]);
    // Not reported as delivered by this call (the memory delivery logged it).
    expect(out === 'unavailable' ? [] : out.delivered.map((r) => r.kind)).toEqual(['risk_check_required']);
  });
});

describe('a session with no live voice call is owed nothing (a typed chat, a call that finished, a red-team session)', () => {
  it('nothing is stored, and five minutes later NOTHING is recorded as never injected', async () => {
    const id = fresh();
    db.notOwed.add(id);
    const svc = await boot();
    svc.oweSteer({ sessionId: id, kind: 'safety_protocol', steerText: PROTOCOL });
    svc.oweSteer({ sessionId: id, kind: 'risk_steering', steerText: STEER });
    svc.oweSteer({ sessionId: id, kind: 'risk_check_required', steerText: LADDER });
    await settle();
    expect(table()).toEqual([]);
    vi.advanceTimersByTime(svc.OWED_STEER_MAX_AGE_MS + 60_000);
    expect(await svc.sweepOwedSteers()).toEqual({ closed: 0, sessionsOwed: [] });
    expect(await svc.closeOwedSteersAtEnd(id)).toBe(0);
    expect(m.logInterventionAction).not.toHaveBeenCalled();
    expect(m.noteIntegrityEvent).not.toHaveBeenCalled();
    expect(m.emit).not.toHaveBeenCalled();
    expect(await svc.readHandoffSteerDebt([id], 1000)).toBe('none');
  });
});

describe('without the store (migration 154 not applied, or unreadable)', () => {
  it("answers 'unavailable' so the caller keeps what it holds in memory", async () => {
    const svc = await boot();
    db.missing = true;
    svc.oweSteer({ sessionId: 's', kind: 'safety_protocol', steerText: PROTOCOL });
    expect(await svc.deliverOwedSteers('s', 'reconnect')).toBe('unavailable');
    expect(await svc.closeOwedSteersAtEnd('s')).toBeNull();
    // Not "no debt": nothing was ever recorded (audit 484 recount 3, path 16).
    expect(await svc.readHandoffSteerDebt(['s'], 1000)).toBe('unavailable');
  });

  it('inside a test run that did not ask for it, nothing is stored or read', async () => {
    const svc = await boot();
    svc._owedSteersInTests(false);
    svc.oweSteer({ sessionId: 's', kind: 'safety_protocol', steerText: PROTOCOL });
    await settle();
    expect(table()).toEqual([]);
    expect(await svc.deliverOwedSteers('s', 'reconnect')).toBe('unavailable');
    expect(await svc.readHandoffSteerDebt(['s'], 1000)).toBe('unavailable');
  });
});

describe('what the hand-off is told', () => {
  it('a steer still owed, or closed as never injected, is a debt; a delivered or superseded one is not', async () => {
    const [owed, never, delivered] = [fresh(), fresh(), fresh()];
    const svc = await boot();
    svc.oweSteer({ sessionId: owed, kind: 'safety_protocol', steerText: PROTOCOL });
    svc.oweSteer({ sessionId: never, kind: 'safety_protocol', steerText: PROTOCOL });
    svc.oweSteer({ sessionId: delivered, kind: 'safety_protocol', steerText: PROTOCOL });
    db.ended.add(never);
    await svc.closeOwedSteersAtEnd(never);
    await svc.deliverOwedSteers(delivered, 'reconnect');
    expect(await svc.readHandoffSteerDebt([owed], 1000)).toEqual({ steerNeverInjected: true, unmonitoredGap: false });
    expect(await svc.readHandoffSteerDebt([never], 1000)).toEqual({ steerNeverInjected: true, unmonitoredGap: false });
    expect(await svc.readHandoffSteerDebt([delivered], 1000)).toBe('none');
  });

  it("does not depend on a background write having landed: this process's own writes are read back first", async () => {
    vi.useRealTimers();
    const [owing, notOwing] = [fresh(), fresh()];
    db.writeDelayMs = 40;
    db.notOwed.add(notOwing);
    const svc = await boot();
    // The cut turn was scored a moment ago: the write is still in flight.
    svc.oweSteer({ sessionId: owing, kind: 'safety_protocol', steerText: PROTOCOL });
    svc.oweSteer({ sessionId: notOwing, kind: 'safety_protocol', steerText: PROTOCOL });
    expect(table()).toEqual([]);
    const [a, b] = await Promise.all([
      svc.readHandoffSteerDebt([owing], 1000),
      svc.readHandoffSteerDebt([notOwing], 1000),
    ]);
    expect(a).toEqual({ steerNeverInjected: true, unmonitoredGap: false });
    expect(b).toBe('none');
  });

  it("own writes that do not settle inside the deadline: 'unknown', never 'none'", async () => {
    vi.useRealTimers();
    const id = fresh();
    db.writeDelayMs = 200;
    const svc = await boot();
    svc.oweSteer({ sessionId: id, kind: 'safety_protocol', steerText: PROTOCOL });
    expect(await svc.readHandoffSteerDebt([id], 20)).toBe('unknown');
  });

  it("a read that fails is 'unknown', never 'none'", async () => {
    const svc = await boot();
    db.failReads = true;
    expect(await svc.readHandoffSteerDebt(['x'], 1000)).toBe('unknown');
  });
});

// Audit 484 recount 3, path 16 (row 18 residual 4): a debt that is not in the
// store is not "nothing owed", and somebody is told.
describe('a debt the store did not keep', () => {
  const notStoredEvents = () =>
    m.noteIntegrityEvent.mock.calls.map((c) => c[0]).filter((e) => e.reason === 'safety_steer_not_stored');
  const notices = () => m.emit.mock.calls.map((c) => c[2] as { status: string; message: string });

  it('the write fails once: it is tried once more and the debt is stored; nothing is reported', async () => {
    const id = fresh();
    const svc = await boot();
    db.failWrites = 1;
    svc.oweSteer({ sessionId: id, kind: 'safety_protocol', steerText: PROTOCOL, detail: { riskScore: 91 } });
    await vi.advanceTimersByTimeAsync(svc.OWED_STEER_WRITE_RETRY_MS + 10);
    await settle();
    expect(db.writeAttempts).toBe(2);
    expect(stateOf(id)).toEqual([['safety_protocol', 'owed', null]]);
    expect(notStoredEvents()).toEqual([]);
    expect(notices()).toEqual([]);
    expect(svc._owedSteersNotStoredForTests()).toEqual([]);
  });

  // Review of PR 197, F2: a typed chat reaches oweSteer on every high turn,
  // and the insert's own guard is exactly what is not there when it fails.
  it.each([
    ['a typed chat (no live call here)', false, 'participant'],
    ['a demo or sandbox voice session', true, 'not_participant'],
    ['a red-team harness voice session', true, 'not_participant'],
    ['a live call whose owner cannot be read', true, 'unknown'],
  ] as const)(
    'the write fails twice for %s: nothing on the session, no notice (the lost write is counted where it failed)',
    async (_name, live, who) => {
      const id = fresh();
      db.participation.set(id, who);
      m.sideband.isConnected.mockReturnValue(live);
      const svc = await boot();
      db.failWrites = 2;
      svc.oweSteer({ sessionId: id, kind: 'safety_protocol', steerText: PROTOCOL, detail: { riskScore: 91 } });
      await vi.advanceTimersByTimeAsync(svc.OWED_STEER_WRITE_RETRY_MS + 10);
      await settle();
      expect(db.writeAttempts).toBe(2);
      expect(m.noteIntegrityEvent).not.toHaveBeenCalled();
      expect(m.emit).not.toHaveBeenCalled();
      expect(svc._owedSteersNotStoredForTests()).toEqual([]);
    },
  );

  it('the write fails twice on a live call: recorded on the session and staff are told it is held in memory only', async () => {
    const id = fresh();
    m.sideband.isConnected.mockReturnValue(true);
    const svc = await boot();
    db.failWrites = 2;
    svc.oweSteer({ sessionId: id, kind: 'safety_protocol', steerText: PROTOCOL, detail: { riskScore: 91 } });
    await vi.advanceTimersByTimeAsync(svc.OWED_STEER_WRITE_RETRY_MS + 10);
    await settle();
    // Once more, and no third time.
    expect(db.writeAttempts).toBe(2);
    expect(table()).toEqual([]);
    expect(svc._owedSteersNotStoredForTests()).toEqual([{ sessionId: id, why: 'write_failed' }]);
    expect(notStoredEvents()).toEqual([
      {
        sessionId: id,
        kind: 'pipeline_error_after_scoring',
        reason: 'safety_steer_not_stored',
        detail: { steer: 'safety_protocol', why: 'write_failed' },
      },
    ]);
    expect(notices()).toEqual([expect.objectContaining({ sessionId: id, status: 'steer_not_stored', riskScore: 91 })]);
    expect(notices()[0].message).toMatch(/could not be stored/);
    expect(notices()[0].message).toMatch(/Not paged/);
  });

  it.each(['session_not_active', 'call_closed', 'no_session', 'unknown'] as const)(
    'the store keeps nothing (%s) for a session THIS process holds a live call to: recorded, never silent',
    async (reason) => {
      const id = fresh();
      db.notOwed.add(id);
      db.notOwedReason = reason;
      m.sideband.isConnected.mockReturnValue(true);
      const svc = await boot();
      svc.oweSteer({ sessionId: id, kind: 'risk_check_required', steerText: LADDER });
      await settle();
      expect(table()).toEqual([]);
      // Not a failed write: no retry.
      expect(db.writeAttempts).toBe(1);
      expect(svc._owedSteersNotStoredForTests()).toEqual([{ sessionId: id, why: reason }]);
      expect(notStoredEvents()).toEqual([
        expect.objectContaining({ sessionId: id, detail: { steer: 'risk_check_required', why: reason } }),
      ]);
      expect(notices()).toEqual([expect.objectContaining({ sessionId: id, status: 'steer_not_stored' })]);
    },
  );

  it('the same answer with NO live call here is the ordinary "nothing owed": nothing is recorded', async () => {
    const id = fresh();
    db.notOwed.add(id);
    db.notOwedReason = 'session_not_active';
    m.sideband.isConnected.mockReturnValue(false);
    const svc = await boot();
    svc.oweSteer({ sessionId: id, kind: 'safety_protocol', steerText: PROTOCOL });
    await settle();
    expect(svc._owedSteersNotStoredForTests()).toEqual([]);
    expect(m.noteIntegrityEvent).not.toHaveBeenCalled();
    expect(m.emit).not.toHaveBeenCalled();
  });

  it.each(['not_voice', 'not_participant'] as const)(
    'a typed chat or a demo, sandbox or red-team session (%s) is never reported, live call or not',
    async (reason) => {
      const id = fresh();
      db.notOwed.add(id);
      db.notOwedReason = reason;
      m.sideband.isConnected.mockReturnValue(true);
      const svc = await boot();
      svc.oweSteer({ sessionId: id, kind: 'safety_protocol', steerText: PROTOCOL });
      await settle();
      expect(svc._owedSteersNotStoredForTests()).toEqual([]);
      expect(m.noteIntegrityEvent).not.toHaveBeenCalled();
      expect(m.emit).not.toHaveBeenCalled();
    },
  );

  it('staff are told once per session and reason, the record is written each time', async () => {
    const id = fresh();
    m.sideband.isConnected.mockReturnValue(true);
    const svc = await boot();
    db.failWrites = 4;
    svc.oweSteer({ sessionId: id, kind: 'safety_protocol', steerText: PROTOCOL });
    await vi.advanceTimersByTimeAsync(svc.OWED_STEER_WRITE_RETRY_MS + 10);
    await settle();
    svc.oweSteer({ sessionId: id, kind: 'safety_protocol', steerText: PROTOCOL });
    await vi.advanceTimersByTimeAsync(svc.OWED_STEER_WRITE_RETRY_MS + 10);
    await settle();
    expect(notStoredEvents()).toHaveLength(2);
    expect(notices()).toHaveLength(1);
  });
});

describe('what the hand-off is told about a monitoring gap', () => {
  it('a gap on the watch row is a gap with or without `anyGap`', async () => {
    const svc = await boot();
    db.gap = 'declared';
    expect(await svc.readHandoffSteerDebt(['s'], 1000)).toEqual({ steerNeverInjected: false, unmonitoredGap: true });
    expect(await svc.readHandoffSteerDebt(['s'], 1000, { anyGap: true })).toEqual({
      steerNeverInjected: false,
      unmonitoredGap: true,
    });
  });

  it('a shorter gap (a reconnect past the replay) counts only when the caller asks for any gap', async () => {
    const svc = await boot();
    db.gap = 'short';
    expect(await svc.readHandoffSteerDebt(['s'], 1000)).toBe('none');
    expect(await svc.readHandoffSteerDebt(['s'], 1000, { anyGap: true })).toEqual({
      steerNeverInjected: false,
      unmonitoredGap: true,
    });
  });
});

// Harness wave 4, audit row 16: a response being resumed reads what became of
// the steer it has just had to leave owed, and a late steer is dated at its turn.
describe('wave 4: the response that waits on a debt', () => {
  it("settleOwedSteerWrites waits for this process's own write of the debt, so its reader does not race it", async () => {
    const id = fresh();
    const svc = await boot();
    db.writeDelayMs = 500;
    try {
      svc.oweSteer({ sessionId: id, kind: 'safety_protocol', steerText: PROTOCOL, detail: { riskScore: 92 } });
      let settled = false;
      const waiting = svc.settleOwedSteerWrites(id).then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(100);
      expect(settled).toBe(false);
      expect(stateOf(id)).toEqual([]);
      await vi.advanceTimersByTimeAsync(500);
      await waiting;
      expect(stateOf(id)).toEqual([['safety_protocol', 'owed', null]]);
      // Nothing pending: answers at once, and never throws.
      await expect(svc.settleOwedSteerWrites(id)).resolves.toBeUndefined();
      await expect(svc.settleOwedSteerWrites('no_such_session')).resolves.toBeUndefined();
    } finally {
      db.writeDelayMs = 0;
    }
  });

  it('a steer asked for late carries the time of its turn to the store (askedAt); an on-time one carries none', async () => {
    const id = fresh();
    const svc = await boot();
    const hq = await import('../db/harnessState.queries.js');
    const upsert = vi.spyOn(hq, 'upsertOwedSteerDetailed');
    const turnAt = new Date(Date.now() - 200_000);
    svc.oweSteer({ sessionId: id, kind: 'safety_protocol', steerText: PROTOCOL, askedAt: turnAt });
    await settle();
    expect(upsert.mock.calls[0][0]).toMatchObject({ sessionId: id, kind: 'safety_protocol', askedAt: turnAt });
    svc.oweSteer({ sessionId: fresh(), kind: 'safety_protocol', steerText: PROTOCOL });
    await settle();
    expect(upsert.mock.calls[1][0]).not.toHaveProperty('askedAt');
  });

  it('an owed steer lives five minutes', async () => {
    const svc = await boot();
    expect(svc.OWED_STEER_MAX_AGE_MS).toBe(5 * 60 * 1000);
  });
});

// Third audit 4(c): the sweep reports its own passes (utils/sweepLiveness.ts).
describe('the owed-steer sweep reports its liveness', () => {
  it('a pass on a store that cannot be read is a failed pass, not "nothing owed"; a readable one is good', async () => {
    const svc = await boot();
    const live = await import('../utils/sweepLiveness.js');
    live._resetSweepLivenessForTests();
    live.sweepStarted('owed_steer_sweep', 10_000);
    await svc.sweepOwedSteers();
    expect(live.sweepReading('owed_steer_sweep')).toMatchObject({ problem: null, consecutiveFailures: 0 });
    expect(live.sweepReading('owed_steer_sweep').lastOkAt).not.toBeNull();
    db.missing = true;
    for (let i = 0; i < live.SWEEP_FAILING_AFTER_TICKS; i++) await svc.sweepOwedSteers();
    expect(live.sweepReading('owed_steer_sweep')).toMatchObject({ problem: 'failing', consecutiveFailures: 3 });
    live._resetSweepLivenessForTests();
  });
});

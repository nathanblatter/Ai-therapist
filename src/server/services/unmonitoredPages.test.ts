// Review of PR 197, F3: the on-call page is a real person's phone. HOW MANY
// pages one unmonitored session sends, counted at the pager (sendCrisisAlert)
// through the real ending path (sidebandManager failClosedOrRetry and
// endUnmonitoredSession), with the watch row standing in for Postgres. Two app
// instances, and a restart, are two copies of the modules on one row. The same
// rules against the real SQL: db/unmonitoredEnd.queries.live.test.ts.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const h = await vi.hoisted(async () => {
  const { AsyncLocalStorage } = await import('node:async_hooks');
  const row = {
    exists: true,
    seenAt: 0,
    incidentAt: null as number | null,
    pagedAt: null as number | null,
    delivered: null as boolean | null,
    correctionAt: null as number | null,
    attempts: 0,
    firstFailedAt: null as number | null,
    nextAt: null as number | null,
  };
  return {
    /** Which app process this code runs in: its copy of the ending service. */
    process: new AsyncLocalStorage<typeof import('./unmonitoredEnding.service.js')>(),
    row,
    store: { available: true },
    kind: { value: 'participant' as 'participant' | 'not_participant' | 'unknown' },
    session: { status: 'active', endedBy: null as string | null, statusReadable: true },
    openedElsewhere: { value: false },
    sendCrisisAlert: vi.fn(),
    serverEndSession: vi.fn(),
    noteIntegrityEvent: vi.fn(),
    broadcast: vi.fn(async (..._a: unknown[]) => undefined),
  };
});

// The sideband manager imports the ending service when it needs it, and a
// dynamic import resolves in the NEWEST module registry: without this, every
// "instance" below would share one memory and the counts would prove nothing.
vi.mock('./unmonitoredEnding.service.js', () => {
  const mine = () => {
    const found = h.process.getStore();
    if (!found) throw new Error('called outside an instance');
    return found;
  };
  return {
    pageUnmonitoredOnce: (id: string, message: string) => mine().pageUnmonitoredOnce(id, message),
    handleSidebandEnding: (
      input: { sessionId: string; reason: string; outcome: unknown },
      end: Parameters<typeof import('./unmonitoredEnding.service.js').handleSidebandEnding>[1],
    ) => {
      const process = mine();
      return process.handleSidebandEnding(input, () => h.process.run(process, end));
    },
  };
});
vi.mock('ws', () => ({ default: vi.fn() }));
vi.mock('../config/db.js', () => ({ pool: { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) } }));
vi.mock('../db/index.js', () => ({
  getSessionOfferedToolNames: vi.fn(async () => null),
  getSessionAccessInfo: async () => {
    if (!h.session.statusReadable) throw new Error('db down');
    return { status: h.session.status };
  },
  getSession: async () => ({ ended_by: h.session.endedBy }),
}));
vi.mock('../db/liveUsage.queries.js', () => ({ recordLiveUsage: vi.fn() }));
vi.mock('./crisisPipeline.service.js', () => ({ runCrisisPipeline: vi.fn() }));
vi.mock('./toolRegistry.service.js', () => ({
  toolRegistry: { executeTool: vi.fn(), getEnabledToolDefinitions: vi.fn(async () => []) },
}));
vi.mock('../utils/adminBroadcast.js', () => ({ broadcastAdminEventForSession: h.broadcast }));
vi.mock('../utils/safetyIdentifier.js', () => ({ safetyIdentifierForSession: vi.fn() }));
vi.mock('../utils/sessionHelpers.js', () => ({ getSystemConfig: vi.fn(async () => ({})), getActiveModality: vi.fn() }));
vi.mock('./crisisDetection.service.js', () => ({ logInterventionAction: vi.fn(async () => undefined) }));
vi.mock('./crisisAlert.service.js', () => ({ sendCrisisAlert: h.sendCrisisAlert }));
vi.mock('./crisisPaging.service.js', () => ({ pageVendorTermination: vi.fn() }));
vi.mock('./sessionIntegrity.service.js', () => ({ noteIntegrityEvent: h.noteIntegrityEvent }));
vi.mock('./sessionLifecycle.service.js', () => ({ serverEndSession: h.serverEndSession }));
vi.mock('./crisisIntervention.service.js', () => ({ deliverPendingSteer: vi.fn(async () => false) }));
vi.mock('./sidebandGapWatch.service.js', () => ({ noteSidebandAttached: vi.fn(), noteSidebandCallOver: vi.fn() }));
vi.mock('../db/harnessState.queries.js', () => ({ sessionParticipation: async () => h.kind.value }));
// The rules of db/unmonitoredEnd.queries on one row.
vi.mock('../db/unmonitoredEnd.queries.js', () => {
  const r = h.row;
  // A demo, sandbox or red-team session has no watch row.
  const usable = () => h.store.available && r.exists && h.kind.value === 'participant';
  const current = () => r.incidentAt !== null && r.incidentAt >= r.seenAt;
  const open = () => {
    if (current()) return;
    Object.assign(r, {
      incidentAt: Date.now(),
      pagedAt: null,
      delivered: null,
      correctionAt: null,
      attempts: 0,
      firstFailedAt: null,
      nextAt: null,
    });
  };
  return {
    claimEndPage: async () => {
      if (!usable()) return { claim: 'unavailable' };
      open();
      if (r.pagedAt !== null) return { claim: 'already', delivered: r.delivered };
      r.pagedAt = Date.now();
      return { claim: 'taken', seenAgoMs: Date.now() - r.seenAt };
    },
    recordEndPage: async (_id: string, delivered: boolean) => {
      if (!usable()) return false;
      open();
      r.pagedAt ??= Date.now();
      r.delivered = r.delivered === true || delivered;
      return true;
    },
    claimEndCorrection: async () => {
      if (!usable() || !current() || r.delivered !== true || r.correctionAt !== null) return false;
      if (h.session.status !== 'active') return false;
      r.correctionAt = Date.now();
      return true;
    },
    recordEndFailure: async (_id: string, base: number, max: number) => {
      if (!usable()) return null;
      open();
      const retryInMs = Math.min(max, base * 2 ** r.attempts);
      r.attempts += 1;
      r.firstFailedAt ??= Date.now();
      r.nextAt = Date.now() + retryInMs;
      return { attempts: r.attempts, failingForMs: Date.now() - r.firstFailedAt, retryInMs };
    },
    claimEndAttempt: async (_id: string, lease: number) => {
      if (!usable() || r.incidentAt === null) return { claim: 'unavailable' };
      if (!current()) return { claim: 'back' };
      if (r.nextAt !== null && r.nextAt > Date.now()) return { claim: 'wait', ms: r.nextAt - Date.now() };
      r.nextAt = Date.now() + lease;
      return { claim: 'go' };
    },
    sidebandOpenedWithin: async () => h.openedElsewhere.value,
    readEndState: async () =>
      !usable()
        ? null
        : current()
          ? { attempts: r.attempts, paged: r.pagedAt !== null, delivered: r.delivered === true }
          : { attempts: 0, paged: false, delivered: false },
  };
});

const ID = 'sess_unmonitored_pages';
interface Instance {
  /** The sideband's own trigger: attach rejected, or reconnects exhausted. */
  trigger: (reason?: string) => Promise<void>;
  /** One attempt of the gap watch, as it makes it. */
  gapWatch: () => Promise<void>;
  ending: unknown;
  /** The process dies: its timers and its memory are gone. */
  die: () => void;
}
const alive: Instance[] = [];

/** One app process: its own copy of every module. */
async function instance(): Promise<Instance> {
  vi.resetModules();
  const { sidebandManager } = await import('./sidebandManager.service.js');
  const ending = await vi.importActual<typeof import('./unmonitoredEnding.service.js')>(
    './unmonitoredEnding.service.js',
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = sidebandManager as any;
  const made: Instance = {
    ending,
    trigger: (reason = 'sideband reconnect exhausted after 3 attempts') =>
      h.process.run(ending, () => sb.failClosedOrRetry(ID, reason)),
    gapWatch: async () => {
      const outcome = await h.process.run(ending, () =>
        sidebandManager.endUnmonitoredSession(ID, 'no monitoring connection for 41 s'),
      );
      await ending.settleUnmonitoredEnd({ sessionId: ID, outcome, what: 'w', source: 'gap_watch' });
    },
    die: () => ending._resetUnmonitoredEndingsForTests(),
  };
  alive.push(made);
  return made;
}

/** A heartbeat of any instance: monitoring is back. */
const beat = () => {
  h.row.seenAt = Date.now();
};
const texts = () => h.sendCrisisAlert.mock.calls.map((c) => String(c[0]));
/** What the phone got: [first pages, corrections]. */
const pages = () => [
  texts().filter((t) => /was ended automatically/.test(t)).length,
  texts().filter((t) => /CORRECTION/.test(t)).length,
];
const notices = () =>
  h.broadcast.mock.calls
    .filter((c) => c[1] === 'session:crisis-harness-state')
    .map((c) => c[2] as { status: string; message: string });
const reasons = () => h.noteIntegrityEvent.mock.calls.map((c) => (c[0] as { reason: string }).reason);
const run = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const endingWorks = () =>
  h.serverEndSession.mockImplementation(async () => {
    if (h.session.status !== 'active') return false;
    h.session.status = 'ended';
    h.session.endedBy = 'system';
    return true;
  });

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  alive.length = 0;
  (global as unknown as { io: unknown }).io = {};
  Object.assign(h.row, {
    exists: true,
    seenAt: Date.now() - 40_000,
    incidentAt: null,
    pagedAt: null,
    delivered: null,
    correctionAt: null,
    attempts: 0,
    firstFailedAt: null,
    nextAt: null,
  });
  h.store.available = true;
  h.kind.value = 'participant';
  h.openedElsewhere.value = false;
  Object.assign(h.session, { status: 'active', endedBy: null, statusReadable: true });
  h.sendCrisisAlert.mockResolvedValue(true);
  h.serverEndSession.mockRejectedValue(new Error('update failed'));
  for (const k of ['log', 'warn', 'error'] as const) vi.spyOn(console, k).mockImplementation(() => undefined);
});
afterEach(() => {
  for (const i of alive) i.die();
  (global as unknown as { io: unknown }).io = undefined;
  vi.useRealTimers();
});

describe('one process', () => {
  it('the ending works at once: 1 page, no correction (as main)', async () => {
    endingWorks();
    const a = await instance();
    await a.trigger();
    await run(60 * 60_000);
    expect(pages()).toEqual([1, 0]);
    expect(notices()).toEqual([]);
  });

  it('the ending works on the retry 10 s later: 1 page, NO correction', async () => {
    const a = await instance();
    await a.trigger();
    endingWorks();
    await run(60 * 60_000);
    expect(pages()).toEqual([1, 0]);
    expect(notices().map((n) => n.status)).toEqual(['unmonitored_end_failed', 'unmonitored_ended']);
  });

  it('it keeps failing: 1 page, 1 correction, and not before it has failed for 60 s', async () => {
    const a = await instance();
    await a.trigger();
    await run(59_000);
    expect(pages()).toEqual([1, 0]);
    await run(15_000);
    expect(pages()).toEqual([1, 1]);
    expect(texts()[1]).toMatch(/The server keeps trying; end it from Live Monitoring/);
    await run(3 * 60 * 60_000);
    expect(pages()).toEqual([1, 1]);
    expect(notices().at(-1)!.message).toMatch(/The server has stopped trying/);
  });

  it('a second trigger while the retry runs: no second page, and what became of it is recorded', async () => {
    const a = await instance();
    await a.trigger();
    await run(2_000);
    await a.trigger('sideband attach rejected (404)');
    expect(pages()).toEqual([1, 0]);
    expect(reasons()).toEqual(['unmonitored_end_failed', 'unmonitored_end_failed']);
    expect(notices().at(-1)!.message).toMatch(/attach rejected \(404\).*attempt 2.*The on-call was paged/);
    await run(3 * 60 * 60_000);
    expect(pages()).toEqual([1, 1]);
  });

  it('two triggers at the same moment: 1 page', async () => {
    const a = await instance();
    await Promise.all([a.trigger(), a.trigger('sideband attach rejected (404)')]);
    expect(pages()).toEqual([1, 0]);
    expect(notices().every((n) => /The on-call was paged/.test(n.message))).toBe(true);
  });

  it('a second gap after monitoring came back is a new incident: its own page', async () => {
    const a = await instance();
    await a.trigger();
    await run(3_000);
    beat();
    await run(10_000);
    expect(notices().at(-1)).toMatchObject({ status: 'monitoring_back' });
    await run(40_000);
    endingWorks();
    await a.trigger();
    expect(pages()).toEqual([2, 0]);
  });
});

describe('two instances', () => {
  it('(the test itself: they do not share a memory)', async () => {
    expect((await instance()).ending).not.toBe((await instance()).ending);
  });

  it('both go to end the same gap, and both keep failing: 1 page, 1 correction together', async () => {
    const a = await instance();
    const b = await instance();
    await Promise.all([a.trigger(), b.trigger()]);
    await run(3 * 60 * 60_000);
    expect(pages()).toEqual([1, 1]);
  });

  it('the gap watch of one and the reconnect of the other: 1 page, and the backoff is shared', async () => {
    const a = await instance();
    const b = await instance();
    await a.trigger();
    await b.gapWatch();
    expect(h.row.attempts).toBe(2);
    h.serverEndSession.mockClear();
    // The second failure set 20 s for everybody: A's own timer (10 s) waits.
    await run(15_000);
    expect(h.serverEndSession).not.toHaveBeenCalled();
    await run(6_000);
    expect(h.serverEndSession).toHaveBeenCalledTimes(1);
    expect(pages()).toEqual([1, 0]);
  });

  it('the OTHER instance re-attached meanwhile: not ended, and the alarming notice is replaced', async () => {
    const a = await instance();
    await instance();
    await a.trigger();
    await run(2_000);
    beat();
    endingWorks();
    await run(60 * 60_000);
    expect(h.session.status).toBe('active');
    expect(h.serverEndSession).toHaveBeenCalledTimes(1);
    expect(pages()).toEqual([1, 0]);
    expect(reasons()).toEqual(['unmonitored_end_failed', 'monitoring_back']);
    expect(notices().at(-1)!.message).toMatch(
      /Monitoring is back.*stopped trying to end it.*paged that it had been ended: it was not/,
    );
  });
});

describe('a restart in the middle of the incident', () => {
  it('the new process goes to end the same gap: no second page; one correction for the incident', async () => {
    const a = await instance();
    await a.trigger();
    await run(5_000);
    a.die();
    const b = await instance();
    await b.trigger();
    await run(3 * 60 * 60_000);
    expect(pages()).toEqual([1, 1]);
  });

  it('after the correction went out: the new process sends neither again', async () => {
    const a = await instance();
    await a.trigger();
    await run(80_000);
    expect(pages()).toEqual([1, 1]);
    a.die();
    const b = await instance();
    await b.trigger();
    await run(3 * 60 * 60_000);
    expect(pages()).toEqual([1, 1]);
  });
});

describe('every channel fails', () => {
  it.each([
    ['reports not delivered', () => h.sendCrisisAlert.mockResolvedValue(false)],
    ['throws', () => h.sendCrisisAlert.mockRejectedValue(new Error('sms down'))],
  ])('the pager %s: tried ONCE, not once per attempt, and no correction of a page nobody got', async (_n, arrange) => {
    arrange();
    const a = await instance();
    await a.trigger();
    await run(3 * 60 * 60_000);
    expect(h.sendCrisisAlert).toHaveBeenCalledTimes(1);
    expect(notices().every((n) => /The on-call page was NOT delivered/.test(n.message))).toBe(true);
  });
});

describe('a session that is not a participant (demo, sandbox, red-team)', () => {
  it('the ending keeps failing: the one first page main sends, no correction, no notice, no integrity event', async () => {
    h.kind.value = 'not_participant';
    const a = await instance();
    await a.trigger();
    await run(3 * 60 * 60_000);
    expect(pages()).toEqual([1, 0]);
    expect(notices()).toEqual([]);
    expect(h.noteIntegrityEvent).not.toHaveBeenCalled();
  });
});

describe('the row is not available (migration 154 or 159 not applied)', () => {
  beforeEach(() => {
    h.store.available = false;
  });

  it('it keeps failing: 1 page (main: 1), no correction at all', async () => {
    const a = await instance();
    await a.trigger();
    await a.trigger();
    await run(3 * 60 * 60_000);
    expect(pages()).toEqual([1, 0]);
    expect(notices().at(-1)!.message).toMatch(/The server has stopped trying/);
  });

  it('two instances: one page per trigger, which is what main sends', async () => {
    const a = await instance();
    const b = await instance();
    await a.trigger();
    await b.trigger();
    await run(3 * 60 * 60_000);
    expect(pages()).toEqual([2, 0]);
  });

  it('a sideband opened on another instance since: the retry does not end the session', async () => {
    const a = await instance();
    await a.trigger();
    h.openedElsewhere.value = true;
    await run(60_000);
    expect(h.serverEndSession).toHaveBeenCalledTimes(1);
    expect(notices().at(-1)).toMatchObject({ status: 'monitoring_back' });
  });
});

describe('somebody else ended it', () => {
  it.each([
    ['user', 'by the participant'],
    ['system', 'by another path of the server'],
    ['41', 'by a member of staff'],
    [null, 'by whom is not known'],
  ])('ended_by %s, found on the retry: said truthfully, in place of the alarming notice', async (by, words) => {
    const a = await instance();
    await a.trigger();
    Object.assign(h.session, { status: 'ended', endedBy: by });
    await run(60 * 60_000);
    expect(pages()).toEqual([1, 0]);
    expect(reasons()).toEqual(['unmonitored_end_failed', 'unmonitored_already_ended']);
    const last = notices().at(-1)!;
    expect(last.status).toBe('unmonitored_already_ended');
    expect(last.message).toContain(`It had already ended (${words}) when the server went to end it`);
    expect(last.message).not.toMatch(/It was ended as an unmonitored session/);
  });

  it('between the page and the ending (serverEndSession false): not "ended by the server"', async () => {
    h.serverEndSession.mockImplementation(async () => {
      Object.assign(h.session, { status: 'ended', endedBy: 'user' });
      return false;
    });
    const a = await instance();
    await a.trigger();
    expect(pages()).toEqual([1, 0]);
    expect(notices()).toEqual([expect.objectContaining({ status: 'unmonitored_already_ended' })]);
    expect(notices()[0].message).toMatch(/\(by the participant\).*The on-call was paged/);
  });
});

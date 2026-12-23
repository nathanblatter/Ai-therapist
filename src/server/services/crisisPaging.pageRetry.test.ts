// Retry of a page no channel accepted (ai-therapist-499). Until this existed
// such a page was recorded 'not_delivered', shown on the dashboards and never
// sent again: if the participant said nothing more and nobody was watching,
// the on-call was never texted.
//
// The pager and the database are in-memory fakes: nothing here can page a
// person or touch a real table. The fake's claim is check-and-set with no
// await in between, which is what the single conditional UPDATE gives in
// Postgres; that the real SQL behaves so is shown against a real database in
// db/paging.queries.live.test.ts. "Restart" is _resetPagingStateForTests: the
// in-process ledger and every armed timer are gone and only the rows remain.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { channelResult } from '../testing/alertMock.js';
import { splitPageForSms } from '../utils/smsText.js';
import { field, page } from '../utils/pageMessage.js';

interface FakeRow {
  action_id: number;
  session_id: string;
  action_type: string;
  action_details: Record<string, unknown>;
  performed_at: Date;
}

const { db, pager, isSandboxMock, broadcastMock, configMock } = vi.hoisted(() => ({
  db: {
    /** session id -> owning participant. */
    sessions: new Map<string, number | null>(),
    /** therapy_sessions.is_demo. */
    demo: new Set<string>(),
    /** session id -> therapy_sessions.crisis_unflagged_at. */
    unflaggedAt: new Map<string, number>(),
    /** userid -> users.username (absent: an ordinary participant account). */
    usernames: new Map<number, string>(),
    /** escalations: when each was raised, and when it was acknowledged or resolved. */
    escalations: [] as Array<{ session_id: string; createdAt: number; handledAt: number | null }>,
    /** crisis flags, for the vendor-cut pages. */
    events: [] as Array<{ session_id: string; severity: string; risk_score: number }>,
    failClaims: false,
    /** Retry claims that won, as [action id, claimed by]. */
    claims: [] as Array<[number, string]>,
    rows: [] as FakeRow[],
    nextId: 1,
  },
  pager: vi.fn(),
  isSandboxMock: vi.fn(),
  broadcastMock: vi.fn(async () => undefined),
  configMock: vi.fn(),
}));

type Json = Record<string, unknown>;
const pagingOf = (row: FakeRow | undefined): Json | undefined => row?.action_details['paging'] as Json | undefined;
const retryOf = (row: FakeRow | undefined): Json | undefined => pagingOf(row)?.['retry'] as Json | undefined;

// The fake mirrors the WHERE clauses of db/paging.queries.ts.
vi.mock('../db/paging.queries.js', () => {
  const isUndeliveredPage = (row: FakeRow | undefined): boolean =>
    row?.action_type === 'crisis_sms_alert' && pagingOf(row)?.['decision'] === 'not_delivered';
  // harnessSessionSql: owned by a `redteam_...` account, or ownerless with
  // the harness's session id prefix.
  const isHarness = (sessionId: string): boolean => {
    const owner = db.sessions.get(sessionId) ?? null;
    return owner === null ? sessionId.startsWith('redteam_') : (db.usernames.get(owner) ?? '').startsWith('redteam_');
  };
  const open = (row: FakeRow, staleClaimSeconds: number): boolean => {
    const retry = retryOf(row);
    return (
      retry?.['state'] === 'pending' ||
      (retry?.['state'] === 'running' &&
        Date.now() - new Date(String(retry['claimedAt'])).getTime() > staleClaimSeconds * 1000)
    );
  };
  const dueAt = (row: FakeRow, firstDelaySeconds: number): number => {
    const next = retryOf(row)?.['nextAttemptAt'];
    return typeof next === 'string' ? new Date(next).getTime() : row.performed_at.getTime() + firstDelaySeconds * 1000;
  };
  return {
    INCIDENT_CHAIN_BACKSTOP_MS: 12 * 60 * 60 * 1000,
    getPagingParticipantUserId: vi.fn(async (sessionId: string) => db.sessions.get(sessionId) ?? null),
    getRecentPagingRecords: vi.fn(async (sessionId: string, userId: number | null, since: Date) =>
      db.rows
        .filter(
          (r) =>
            r.performed_at.getTime() >= since.getTime() &&
            'paging' in r.action_details &&
            (r.session_id === sessionId || (userId !== null && db.sessions.get(r.session_id) === userId)),
        )
        .sort((a, b) => b.performed_at.getTime() - a.performed_at.getTime() || b.action_id - a.action_id),
    ),
    getIncidentChainSessionIds: vi.fn(async (sessionId: string) => [sessionId]),
    getParticipantFlagEvents: vi.fn(async (sessionIds: string[]) =>
      db.events.filter((e) => sessionIds.includes(e.session_id)),
    ),
    getParticipantAssessedRisk: vi.fn(async () => []),
    participantSpokeSince: vi.fn(async () => false),
    getUnfinishedSilenceChecks: vi.fn(async () => []),
    claimSilenceCheck: vi.fn(async () => null),
    releaseSilenceCheck: vi.fn(async () => false),
    finishSilenceCheck: vi.fn(async () => false),
    insertPagingRecord: vi.fn(async (sessionId: string, actionType: string, details: Json) => {
      const row: FakeRow = {
        action_id: db.nextId++,
        session_id: sessionId,
        action_type: actionType,
        // Through JSON, as the real column is JSONB.
        action_details: JSON.parse(JSON.stringify(details)) as Json,
        performed_at: new Date(),
      };
      db.rows.push(row);
      return row.action_id;
    }),
    getOpenPageRetries: vi.fn(async (lookbackSeconds: number, staleClaimSeconds: number, firstDelaySeconds: number) => {
      const now = Date.now();
      return db.rows
        .filter(
          (r) =>
            isUndeliveredPage(r) &&
            now - r.performed_at.getTime() <= lookbackSeconds * 1000 &&
            !db.demo.has(r.session_id) &&
            !isHarness(r.session_id) &&
            open(r, staleClaimSeconds),
        )
        .sort(
          (a, b) =>
            Number(pagingOf(b)?.['level'] ?? 0) - Number(pagingOf(a)?.['level'] ?? 0) ||
            b.performed_at.getTime() - a.performed_at.getTime(),
        )
        .map((r) => ({
          action_id: r.action_id,
          session_id: r.session_id,
          age_ms: now - r.performed_at.getTime(),
          due_in_ms: dueAt(r, firstDelaySeconds) - now,
          attempts: Number(retryOf(r)?.['attempts'] ?? 0),
        }));
    }),
    claimPageRetry: vi.fn(
      async (
        actionId: number,
        claimedBy: string,
        staleClaimSeconds: number,
        firstDelaySeconds: number,
        slackSeconds = 1,
      ) => {
        if (db.failClaims) throw new Error('db down');
        const row = db.rows.find((r) => r.action_id === actionId);
        const now = Date.now();
        if (!row || !isUndeliveredPage(row) || !open(row, staleClaimSeconds)) return null;
        if (dueAt(row, firstDelaySeconds) > now + slackSeconds * 1000) return null;
        const p = pagingOf(row) as Json;
        p['retry'] = { ...retryOf(row), state: 'running', claimedAt: new Date(now).toISOString(), claimedBy };
        db.claims.push([actionId, claimedBy]);
        const at = row.performed_at.getTime();
        return {
          sessionId: row.session_id,
          firstAt: new Date(at),
          ageMs: now - at,
          paging: JSON.parse(JSON.stringify(p)) as Json,
          attempts: Number(retryOf(row)?.['attempts'] ?? 0),
          isDemo: db.demo.has(row.session_id),
          isHarness: isHarness(row.session_id),
          unflaggedSince: (db.unflaggedAt.get(row.session_id) ?? -Infinity) > at,
          escalationHandledSince: db.escalations.some(
            (e) => e.session_id === row.session_id && e.createdAt >= at && e.handledAt !== null,
          ),
        };
      },
    ),
    releasePageRetry: vi.fn(
      async (actionId: number, attempts: number, delaySeconds: number, logEntry: Json | null, extra: Json = {}) => {
        const row = db.rows.find((r) => r.action_id === actionId);
        const retry = retryOf(row);
        if (!row || retry?.['state'] !== 'running') return false;
        const { claimedAt: _a, claimedBy: _b, ...kept } = retry;
        (pagingOf(row) as Json)['retry'] = {
          ...kept,
          ...extra,
          state: 'pending',
          attempts,
          lastAttemptAt: new Date().toISOString(),
          nextAttemptAt: new Date(Date.now() + delaySeconds * 1000).toISOString(),
          log: [...((retry['log'] as Json[] | undefined) ?? []), ...(logEntry ? [logEntry] : [])],
        };
        return true;
      },
    ),
    finishPageRetry: vi.fn(async (actionId: number, state: string, result: Json, logEntry: Json | null = null) => {
      const row = db.rows.find((r) => r.action_id === actionId);
      const retry = retryOf(row);
      if (!row || (retry?.['state'] !== 'pending' && retry?.['state'] !== 'running')) return false;
      (pagingOf(row) as Json)['retry'] = {
        ...retry,
        ...result,
        state,
        finishedAt: new Date().toISOString(),
        log: [...((retry['log'] as Json[] | undefined) ?? []), ...(logEntry ? [logEntry] : [])],
      };
      return true;
    }),
    getPageRetryCounts: vi.fn(async (lookbackSeconds: number) => {
      const now = Date.now();
      const mine = db.rows.filter(
        (r) =>
          isUndeliveredPage(r) &&
          now - r.performed_at.getTime() <= lookbackSeconds * 1000 &&
          !db.demo.has(r.session_id) &&
          !isHarness(r.session_id),
      );
      const state = (r: FakeRow): unknown => retryOf(r)?.['state'];
      const retrying = mine.filter((r) => state(r) === 'pending' || state(r) === 'running');
      return {
        retrying: retrying.length,
        oldestRetryingMs: retrying.length ? Math.max(...retrying.map((r) => now - r.performed_at.getTime())) : null,
        gaveUp: mine.filter((r) => state(r) === 'capped').length,
        deliveredLate: mine.filter((r) => state(r) === 'delivered').length,
      };
    }),
  };
});
vi.mock('./crisisAlert.service.js', async () => ({
  ...(await import('../testing/alertMock.js')).alertModuleMock(pager),
  describePagingTarget: configMock,
}));
vi.mock('./suppression.js', () => ({ sessionSuppressesCrisisPaging: isSandboxMock }));
vi.mock('../utils/adminBroadcast.js', () => ({ broadcastAdminEventForSession: broadcastMock }));

import {
  pageHighRisk,
  pageVendorTermination,
  owePagesInFlight,
  runVendorCutSilenceCheck,
  runStoredPageRetry,
  sweepPageRetries,
  getPageDeliveryStatus,
  withDelayNotice,
  pageRetryDelayMs,
  pageTellsAsMuch,
  PAGE_RETRY_DELAYS_MS,
  PAGE_RETRY_SLOW_INTERVAL_MS,
  PAGE_RETRY_CAP_MS,
  PAGE_RETRY_STALE_CLAIM_MS,
  PAGE_RETRY_DISABLED_POLL_MS,
  PAGE_FOLD_WINDOW_MS,
  PAGE_LEVEL,
  _resetPagingStateForTests,
  _armedPageRetriesForTests,
} from './crisisPaging.service.js';
import * as pagingQueries from '../db/paging.queries.js';
// Loaded here so the service's first dynamic import() of each resolves within
// the clock advances a test makes (see crisisPaging.service.test.ts).
import './crisisAlert.service.js';
import './suppression.js';

const T0 = new Date('2026-12-22T05:27:00Z').getTime();
const SEC = 1000;
const MIN = 60_000;

const session = (id: string, userId: number | null = 7): string => {
  db.sessions.set(id, userId);
  return id;
};
const restart = (): void => _resetPagingStateForTests();
const texts = (): string[] => pager.mock.calls.map((c) => String(c[0]));
const notices = (): string[] =>
  broadcastMock.mock.calls.map((c) => String(((c as unknown[])[2] as { message: string }).message));
const row = (actionId: number | null): FakeRow => db.rows.find((r) => r.action_id === actionId) as FakeRow;
const rowsOf = (decision: string): FakeRow[] => db.rows.filter((r) => pagingOf(r)?.['decision'] === decision);
const log = (r: FakeRow): Json[] => (retryOf(r)?.['log'] as Json[] | undefined) ?? [];
const down = { delivered: false, skipped: null, channels: [channelResult('imessage', false)] };
const notConfigured = { delivered: false, skipped: 'not_configured', channels: [] };
const disabled = { delivered: false, skipped: 'disabled', channels: [] };

/** A high flag whose page no channel accepts; returns the page's row. */
const undeliveredHigh = async (sessionId = session('s1'), score = 75): Promise<FakeRow> => {
  pager.mockResolvedValueOnce(down);
  const decision = await pageHighRisk(sessionId, score);
  expect(decision.outcome).toBe('not_delivered');
  return row(decision.actionId);
};

// vitest.config.ts runs every test with SOCKET_PG_ADAPTER=off, the marker of a
// pager-blanked harness process, which never owes or makes a retry. These
// tests are the live server unless one says otherwise.
const HARNESS_MARKERS = ['SOCKET_PG_ADAPTER', 'REDTEAM_HARNESS_PROCESS', 'REDTEAM_TRIGGER'] as const;
const savedMarkers: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const name of HARNESS_MARKERS) {
    savedMarkers[name] = process.env[name];
    delete process.env[name];
  }
  vi.useFakeTimers();
  vi.setSystemTime(new Date(T0));
  db.sessions.clear();
  db.demo.clear();
  db.unflaggedAt.clear();
  db.usernames.clear();
  db.escalations.length = 0;
  db.events.length = 0;
  db.failClaims = false;
  db.claims.length = 0;
  db.rows.length = 0;
  db.nextId = 1;
  pager.mockReset();
  pager.mockResolvedValue(true);
  isSandboxMock.mockReset();
  isSandboxMock.mockResolvedValue(false);
  broadcastMock.mockClear();
  configMock.mockReset();
  (global as { io?: unknown }).io = { to: vi.fn(() => ({ emit: vi.fn() })) };
  _resetPagingStateForTests();
});
afterEach(() => {
  for (const name of HARNESS_MARKERS) {
    if (savedMarkers[name] === undefined) delete process.env[name];
    else process.env[name] = savedMarkers[name];
  }
  _resetPagingStateForTests();
  delete (global as { io?: unknown }).io;
  vi.useRealTimers();
});

describe('a page that has no answer when its process ends (ai-therapist-510)', () => {
  it('is written down as owed and delivered once by whoever sweeps next', async () => {
    pager.mockReturnValueOnce(new Promise(() => undefined));
    void pageHighRisk(session('s1'), 75, { severity: 'high' });
    await vi.advanceTimersByTimeAsync(100);
    expect(db.rows).toHaveLength(0);
    await owePagesInFlight();
    expect(db.rows).toHaveLength(1);
    expect(pagingOf(db.rows[0])).toMatchObject({ decision: 'not_delivered', kind: 'risk', level: PAGE_LEVEL.high });
    expect(pagingOf(db.rows[0])).toMatchObject({ riskScore: 75, severity: 'high', retry: { state: 'pending' } });
    restart();
    await vi.advanceTimersByTimeAsync(31 * SEC);
    await sweepPageRetries();
    await sweepPageRetries();
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(pager).toHaveBeenCalledTimes(2);
    expect(texts()[1]).toMatch(/^DELAYED /);
    expect(retryOf(db.rows[0])?.['state']).toBe('delivered');
  });

  it('a page that has its answer owes nothing more, delivered or not; nor does a harness process', async () => {
    await pageHighRisk(session('s1', 1), 75);
    await undeliveredHigh(session('s2', 2));
    await owePagesInFlight();
    expect(db.rows).toHaveLength(2);
    pager.mockReturnValueOnce(new Promise(() => undefined));
    void pageHighRisk(session('s3', 3), 75);
    await vi.advanceTimersByTimeAsync(100);
    process.env.REDTEAM_HARNESS_PROCESS = '1';
    await owePagesInFlight();
    expect(db.rows).toHaveLength(2);
  });

  it('an answer that comes after all does not lead to a second page', async () => {
    let answer: (v: boolean) => void = () => undefined;
    pager.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    void pageHighRisk(session('s1'), 75);
    await vi.advanceTimersByTimeAsync(100);
    await owePagesInFlight();
    answer(true);
    await vi.advanceTimersByTimeAsync(100);
    restart();
    await vi.advanceTimersByTimeAsync(31 * SEC);
    await sweepPageRetries();
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(pager).toHaveBeenCalledTimes(1);
  });
});

describe('an undelivered page owes a retry', () => {
  it('the page writes the retry it owes onto its own row and tells the dashboards it is retried', async () => {
    const page1 = await undeliveredHigh();
    expect(retryOf(page1)).toEqual({ state: 'pending', attempts: 0 });
    expect(pagingOf(page1)).toMatchObject({ decision: 'not_delivered', delivered: false, kind: 'risk' });
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toMatch(/^Page NOT delivered: high risk flag, score 75\/100\. Every paging channel failed/);
    expect(notices()[0]).toMatch(/Nobody has been texted yet\. The page is retried automatically for up to 120 min/);
    expect(_armedPageRetriesForTests()).toBe(1);
  });

  it('the bug: with nothing retrying, a participant who says nothing more is never paged about', async () => {
    const page1 = await undeliveredHigh();
    restart(); // no timer, and no sweep is run
    await vi.advanceTimersByTimeAsync(3 * 60 * MIN);
    expect(pager).toHaveBeenCalledTimes(1);
    expect(retryOf(page1)?.['state']).toBe('pending');
  });

  it('delivered on the 2nd retry: one late text that says how late, a page row of its own, and nothing after', async () => {
    const page1 = await undeliveredHigh();
    pager.mockResolvedValueOnce(down); // retry 1, at 30 s
    pager.mockResolvedValueOnce(true); // retry 2, 2 min after that

    await vi.advanceTimersByTimeAsync(29 * SEC);
    expect(pager).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2 * SEC);
    expect(pager).toHaveBeenCalledTimes(2);
    expect(retryOf(page1)).toMatchObject({ state: 'pending', attempts: 1 });
    // A failed retry writes no row of its own and raises no second notice.
    expect(db.rows).toHaveLength(1);
    expect(notices()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(2 * MIN);
    expect(pager).toHaveBeenCalledTimes(3);
    const late = texts()[2];
    expect(late.split('\n')[0]).toBe('DELAYED 3 min: URGENT: AI-Therapist HIGH crisis flag');
    expect(late.split('\n')[1]).toBe(
      'DELAYED DELIVERY: this page was first attempted 3 min ago (05:27 UTC) and no paging channel accepted it ' +
        "until now. Check the session's current state.",
    );
    expect(late).toMatch(/Why: RISK SCORE 75\/100 from what the participant said\./);
    // The retries before it said the same, each with its own lateness.
    expect(texts()[1].split('\n')[0]).toBe('DELAYED 30 s: URGENT: AI-Therapist HIGH crisis flag');

    const delivered = rowsOf('paged');
    expect(delivered).toHaveLength(1);
    expect(delivered[0].action_type).toBe('crisis_sms_alert');
    expect(pagingOf(delivered[0])).toMatchObject({
      delivered: true,
      kind: 'risk',
      level: PAGE_LEVEL.high,
      riskScore: 75,
      severity: 'high',
      source: 'participant_turn',
      retryOfActionId: page1.action_id,
      retryAttempt: 2,
      delayedSeconds: 150,
    });
    expect(pagingOf(delivered[0])).not.toHaveProperty('retry');
    expect(String(pagingOf(delivered[0])?.['summary'])).toMatch(/^Paged on-call 3 min late \(delayed delivery\): /);
    // The original row keeps what it was, and says how its retry ended.
    expect(pagingOf(page1)).toMatchObject({ decision: 'not_delivered', delivered: false });
    expect(retryOf(page1)).toMatchObject({
      state: 'delivered',
      attempts: 2,
      pageActionId: delivered[0].action_id,
      deliveredAfterSeconds: 150,
    });
    // Each attempt is on record: channel names and error codes only.
    expect(log(page1)).toMatchObject([
      { attempt: 1, outcome: 'not_delivered', channels: [{ channel: 'imessage', ok: false, error: 'http_502' }] },
      { attempt: 2, outcome: 'paged', channels: [{ channel: 'imessage', ok: true, error: null }] },
    ]);
    expect(JSON.stringify(db.rows)).not.toMatch(/URGENT|Why:|DELAYED/);
    expect(notices()[1]).toMatch(/^On-call paged 3 min late \(delayed delivery\): high risk flag, score 75\/100\./);

    await vi.advanceTimersByTimeAsync(3 * 60 * MIN);
    expect(await sweepPageRetries()).toEqual({ ran: 0, armed: 0 });
    expect(pager).toHaveBeenCalledTimes(3);
  });

  it('a delivered retry is a page like any other: a repeat inside the window folds into it', async () => {
    const s1 = session('s1');
    await undeliveredHigh(s1);
    await vi.advanceTimersByTimeAsync(31 * SEC);
    expect(pager).toHaveBeenCalledTimes(2);
    const later = await pageHighRisk(s1, 78);
    expect(later.outcome).toBe('folded');
    expect(later.foldedIntoActionId).toBe(rowsOf('paged')[0].action_id);
    expect(pager).toHaveBeenCalledTimes(2);
  });

  it('backs off: 30 s, 2 min, 5 min, then every 10 min', async () => {
    expect([0, 1, 2, 3, 9].map(pageRetryDelayMs)).toEqual([30 * SEC, 2 * MIN, 5 * MIN, 10 * MIN, 10 * MIN]);
    expect(PAGE_RETRY_DELAYS_MS).toEqual([30 * SEC, 2 * MIN, 5 * MIN]);
    expect(PAGE_RETRY_SLOW_INTERVAL_MS).toBe(10 * MIN);
    pager.mockResolvedValue(down);
    await pageHighRisk(session('s1'), 75);
    const sentAt: number[] = [];
    pager.mockImplementation(async () => {
      sentAt.push(Date.now() - T0);
      return down;
    });
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(sentAt).toEqual([30 * SEC, 150 * SEC, 450 * SEC, 1050 * SEC, 1650 * SEC]);
  });

  it('a vendor-cut page is retried too, rebuilt from its row', async () => {
    const s1 = session('s1');
    db.events.push({ session_id: s1, severity: 'high', risk_score: 82 });
    pager.mockResolvedValueOnce(down);
    const cut = await pageVendorTermination({
      sessionId: s1,
      cause: 'content_filter',
      flagged: true,
      severity: 'high',
    });
    expect(retryOf(row(cut.actionId))).toEqual({ state: 'pending', attempts: 0 });
    await vi.advanceTimersByTimeAsync(31 * SEC);
    expect(texts()[1].split('\n')[0]).toBe(
      'DELAYED 30 s: URGENT: AI-Therapist voice session ENDED BY THE VENDOR FILTER during a HIGH crisis flag',
    );
    expect(texts()[1]).toMatch(/the participant's own risk before the cut was HIGH \(82\/100\)\./);
    expect(pagingOf(rowsOf('paged')[0])).toMatchObject({ kind: 'vendor_cut', cause: 'content_filter', level: 2 });
  });

  it('the page of a silence check is not given a second retry: the check itself still owes it', async () => {
    pager.mockResolvedValue(down);
    const decision = await runVendorCutSilenceCheck(session('s1'), T0 - 3 * MIN);
    expect(decision?.outcome).toBe('not_delivered');
    expect(pagingOf(row(decision?.actionId ?? null))).not.toHaveProperty('retry');
    expect(_armedPageRetriesForTests()).toBe(0);
  });
});

describe('a retry never pages when the page is no longer owed', () => {
  it('superseded: a newer page that says more was delivered, so the old one is not sent', async () => {
    const s1 = session('s1');
    const page1 = await undeliveredHigh(s1, 75);
    await vi.advanceTimersByTimeAsync(20 * SEC);
    const worse = await pageHighRisk(s1, 95); // critical: delivered
    expect(worse.outcome).toBe('paged');
    await vi.advanceTimersByTimeAsync(3 * 60 * MIN);
    expect(pager).toHaveBeenCalledTimes(2);
    expect(retryOf(page1)).toMatchObject({
      state: 'superseded',
      reason: 'covered_by_delivered_page',
      byActionId: worse.actionId,
      attempts: 0,
    });
  });

  it('superseded by a page in ANOTHER session of the same participant, and long after the fold window', async () => {
    const page1 = await undeliveredHigh(session('s1', 7), 75);
    pager.mockResolvedValue(down);
    await vi.advanceTimersByTimeAsync(40 * MIN); // retries keep failing
    expect(retryOf(page1)?.['state']).toBe('pending');
    pager.mockResolvedValue(true);
    const recovery = await pageHighRisk(session('s2', 7), 80); // the pager is back; a new event pages
    expect(recovery.outcome).toBe('paged');
    const sent = pager.mock.calls.length;
    await vi.advanceTimersByTimeAsync(PAGE_FOLD_WINDOW_MS + 30 * MIN);
    expect(pager).toHaveBeenCalledTimes(sent);
    expect(retryOf(page1)).toMatchObject({ state: 'superseded', byActionId: recovery.actionId, bySessionId: 's2' });
  });

  it('NOT superseded by a page that says less: a medium vendor-cut page does not cover a high flag', async () => {
    const s1 = session('s1');
    const page1 = await undeliveredHigh(s1, 75);
    db.events.push({ session_id: session('s2', 7), severity: 'medium', risk_score: 50 });
    const cut = await pageVendorTermination({
      sessionId: 's2',
      cause: 'content_filter',
      flagged: true,
      severity: 'medium',
    });
    expect(cut.outcome).toBe('paged');
    expect(
      pageTellsAsMuch({ level: PAGE_LEVEL.mediumVendorCut, kinds: ['vendor_cut'] }, { kind: 'risk', level: 2 }),
    ).toBe(false);
    await vi.advanceTimersByTimeAsync(31 * SEC);
    expect(pager).toHaveBeenCalledTimes(3);
    expect(texts()[2]).toMatch(/^DELAYED 30 s: URGENT: AI-Therapist HIGH crisis flag/);
    expect(retryOf(page1)?.['state']).toBe('delivered');
  });

  it('covered is checked before the cap: a page a later one covered is not announced as never told', async () => {
    const s1 = session('s1');
    const page1 = await undeliveredHigh(s1, 75);
    restart(); // the server goes down with the retry owed
    await vi.advanceTimersByTimeAsync(PAGE_RETRY_CAP_MS + 5 * MIN);
    // Back up; a new event pages (delivered) before the sweep reaches the old row.
    expect((await pageHighRisk(s1, 80)).outcome).toBe('paged');
    expect(await sweepPageRetries()).toEqual({ ran: 1, armed: 0 });
    expect(retryOf(page1)).toMatchObject({ state: 'superseded', reason: 'covered_by_delivered_page' });
    expect(pager).toHaveBeenCalledTimes(2);
    // Only the first failure's notice: nothing says "NOT been told".
    expect(notices()).toHaveLength(1);
    expect(notices().join(' ')).not.toMatch(/NOT been told/);
  });

  it('two undelivered pages in one session: the newer carries the older, and one late text goes out', async () => {
    const s1 = session('s1');
    pager.mockResolvedValue(down);
    const first = row((await pageHighRisk(s1, 75)).actionId);
    await vi.advanceTimersByTimeAsync(10 * SEC);
    const second = row((await pageHighRisk(s1, 95)).actionId); // not folded: nothing was delivered
    expect(pager).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(21 * SEC); // the older one's retry is due
    expect(pager).toHaveBeenCalledTimes(2);
    expect(retryOf(first)).toMatchObject({
      state: 'superseded',
      reason: 'covered_by_newer_undelivered_page_of_session',
      byActionId: second.action_id,
    });
    pager.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(10 * SEC); // the newer one's retry is due
    expect(pager).toHaveBeenCalledTimes(3);
    expect(texts()[2]).toMatch(/^DELAYED 30 s: URGENT: AI-Therapist HIGH crisis flag/);
    expect(texts()[2]).toMatch(/RISK SCORE 95\/100/);
    expect(retryOf(second)?.['state']).toBe('delivered');
  });

  it('a newer undelivered page of ANOTHER session does not carry this one: it may end without a delivery', async () => {
    pager.mockResolvedValue(down);
    const first = row((await pageHighRisk(session('s1', 7), 75)).actionId);
    await vi.advanceTimersByTimeAsync(10 * SEC);
    const second = row((await pageHighRisk(session('s2', 7), 95)).actionId);
    // Staff clear the flag of the NEWER session only; s1 is still flagged.
    db.unflaggedAt.set('s2', Date.now() + SEC);
    pager.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(31 * SEC);
    expect(retryOf(second)).toMatchObject({ state: 'acknowledged' });
    // The older page was not dropped with it: it went out.
    expect(retryOf(first)).toMatchObject({ state: 'delivered', attempts: 1 });
    expect(texts().filter((t) => t.startsWith('DELAYED'))).toHaveLength(1);
    expect(texts()[2]).toMatch(/RISK SCORE 75\/100/);
  });

  it('two undelivered pages in two sessions, pager back: the first delivered covers the other, one text', async () => {
    pager.mockResolvedValue(down);
    const first = row((await pageHighRisk(session('s1', 7), 75)).actionId);
    await vi.advanceTimersByTimeAsync(10 * SEC);
    const second = row((await pageHighRisk(session('s2', 7), 95)).actionId);
    restart();
    await vi.advanceTimersByTimeAsync(60 * SEC);
    pager.mockResolvedValue(true);
    // The sweep takes the most serious first.
    expect(await sweepPageRetries()).toEqual({ ran: 2, armed: 0 });
    expect(retryOf(second)?.['state']).toBe('delivered');
    expect(retryOf(first)).toMatchObject({ state: 'superseded', reason: 'covered_by_delivered_page' });
    expect(texts().filter((t) => t.startsWith('DELAYED'))).toHaveLength(1);
  });

  it('acknowledged: staff removed the crisis flag after the page, so it is not sent', async () => {
    const page1 = await undeliveredHigh();
    await vi.advanceTimersByTimeAsync(10 * SEC);
    db.unflaggedAt.set('s1', Date.now());
    await vi.advanceTimersByTimeAsync(3 * 60 * MIN);
    expect(pager).toHaveBeenCalledTimes(1);
    expect(retryOf(page1)).toMatchObject({ state: 'acknowledged', reason: 'crisis_flag_removed_by_staff' });
    // Not a failure to announce: staff already have it.
    expect(notices()).toHaveLength(1);
  });

  it('acknowledged between two retries: the remaining ones are dropped', async () => {
    const page1 = await undeliveredHigh();
    pager.mockResolvedValue(down);
    await vi.advanceTimersByTimeAsync(31 * SEC);
    expect(pager).toHaveBeenCalledTimes(2);
    // An escalation raised for the session after the page, then acknowledged.
    db.escalations.push({ session_id: 's1', createdAt: Date.now(), handledAt: Date.now() + SEC });
    await vi.advanceTimersByTimeAsync(3 * 60 * MIN);
    expect(pager).toHaveBeenCalledTimes(2);
    expect(retryOf(page1)).toMatchObject({
      state: 'acknowledged',
      reason: 'escalation_acknowledged_or_resolved',
      attempts: 1,
    });
  });

  it('an OLDER escalation acknowledged or resolved after the page says nothing about it: the retry goes on', async () => {
    const s1 = session('s1');
    // Raised yesterday about something else; resolved a moment after the page.
    db.escalations.push({ session_id: s1, createdAt: T0 - 24 * 60 * MIN, handledAt: T0 + 5 * SEC });
    const page1 = await undeliveredHigh(s1);
    await vi.advanceTimersByTimeAsync(31 * SEC);
    expect(pager).toHaveBeenCalledTimes(2);
    expect(retryOf(page1)?.['state']).toBe('delivered');
  });

  it('an escalation raised after the page but not yet acknowledged does not stop the retry', async () => {
    const page1 = await undeliveredHigh();
    db.escalations.push({ session_id: 's1', createdAt: T0 + 5 * SEC, handledAt: null });
    await vi.advanceTimersByTimeAsync(31 * SEC);
    expect(retryOf(page1)?.['state']).toBe('delivered');
  });

  it('a flag removed BEFORE the page (an earlier incident) does not stop the retry', async () => {
    const s1 = session('s1');
    db.unflaggedAt.set(s1, T0 - 60 * MIN);
    await undeliveredHigh(s1);
    await vi.advanceTimersByTimeAsync(31 * SEC);
    expect(pager).toHaveBeenCalledTimes(2);
  });

  it('demo and sandbox sessions are never retried', async () => {
    const demo = await undeliveredHigh(session('demo1', 8));
    db.demo.add('demo1');
    const sandboxed = await undeliveredHigh(session('sb1', 9));
    isSandboxMock.mockImplementation(async (id: string) => id === 'sb1');
    // The sweep does not even select the demo session's row.
    await vi.advanceTimersByTimeAsync(31 * SEC);
    expect(pager).toHaveBeenCalledTimes(2);
    expect(retryOf(demo)).toMatchObject({ state: 'suppressed', reason: 'demo_session' });
    expect(retryOf(sandboxed)).toMatchObject({ state: 'suppressed', reason: 'sandbox' });
    restart();
    expect(await sweepPageRetries()).toEqual({ ran: 0, armed: 0 });
  });

  it('a sandbox session whose page was suppressed at the time has no retry at all', async () => {
    isSandboxMock.mockResolvedValue(true);
    const decision = await pageHighRisk(session('sb1', 9), 90);
    expect(decision.outcome).toBe('sandbox');
    await vi.advanceTimersByTimeAsync(3 * 60 * MIN);
    expect(pager).not.toHaveBeenCalled();
    expect(db.rows.every((r) => retryOf(r) === undefined)).toBe(true);
  });

  it('paging switched off by an admin: the dashboards are told, and the page is not sent later', async () => {
    pager.mockResolvedValue(disabled);
    const decision = await pageHighRisk(session('s1'), 75);
    expect(retryOf(row(decision.actionId))).toEqual({ state: 'not_retried', reason: 'paging_disabled' });
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toMatch(
      /On-call paging is switched OFF in System Config: nobody was texted, and this page is not retried\./,
    );
    pager.mockResolvedValue(true); // switched back on
    await vi.advanceTimersByTimeAsync(3 * 60 * MIN);
    expect(await sweepPageRetries()).toEqual({ ran: 0, armed: 0 });
    expect(pager).toHaveBeenCalledTimes(1);
  });

  it('paging switched off while a retry is owed: nothing is sent, no attempt is used, and it goes out when switched back on', async () => {
    const page1 = await undeliveredHigh();
    pager.mockResolvedValue(down);
    await vi.advanceTimersByTimeAsync(31 * SEC); // retry 1 fails
    expect(retryOf(page1)).toMatchObject({ state: 'pending', attempts: 1 });
    pager.mockResolvedValue(disabled);
    await vi.advanceTimersByTimeAsync(30 * MIN);
    // Still owed, and the count has not moved: nothing was attempted.
    expect(retryOf(page1)).toMatchObject({ state: 'pending', attempts: 1 });
    expect(typeof retryOf(page1)?.['pagingDisabledSince']).toBe('string');
    expect(log(page1)).toHaveLength(1);
    expect(notices()).toHaveLength(1);
    pager.mockResolvedValue(true); // switched back on
    await vi.advanceTimersByTimeAsync(PAGE_RETRY_DISABLED_POLL_MS + SEC);
    expect(retryOf(page1)).toMatchObject({ state: 'delivered', attempts: 2 });
    expect(texts()[texts().length - 1]).toMatch(/^DELAYED 3\d min: URGENT: AI-Therapist HIGH crisis flag/);
  });

  it('paging switched off and left off: at the cap the dashboards are told the on-call was never told', async () => {
    const page1 = await undeliveredHigh();
    pager.mockResolvedValue(disabled);
    await vi.advanceTimersByTimeAsync(PAGE_RETRY_CAP_MS + 10 * MIN);
    expect(retryOf(page1)).toMatchObject({ state: 'capped', reason: 'paging_disabled_until_cap', attempts: 0 });
    expect(rowsOf('paged')).toHaveLength(0);
    expect(notices()).toHaveLength(2);
    expect(notices()[1]).toBe(
      'Page NOT DELIVERED: high risk flag, score 75/100. No paging channel accepted it 121 min ago, and on-call ' +
        'paging was then switched OFF in System Config and not switched back on within 120 min (0 retries before ' +
        'that). It is not retried further. On-call has NOT been told. Contact the on-call and review the session now.',
    );
    await vi.advanceTimersByTimeAsync(60 * MIN);
    expect(notices()).toHaveLength(2);
    expect(_armedPageRetriesForTests()).toBe(0);
  });
});

describe('a late page describes its own event as of its first attempt', () => {
  it('a page delivered AFTER the first attempt is not "the last page": no ESCALATED, no "up from", and it is named as later', async () => {
    const s1 = session('s1');
    pager.mockResolvedValueOnce(down);
    const first = row((await pageHighRisk(s1, 95)).actionId); // critical, undelivered
    await vi.advanceTimersByTimeAsync(10 * SEC);
    const lower = await pageHighRisk(s1, 75); // delivered, says less: does not cover the 95
    expect(lower.outcome).toBe('paged');
    await vi.advanceTimersByTimeAsync(21 * SEC);
    expect(retryOf(first)?.['state']).toBe('delivered');
    const late = texts()[2];
    expect(late.split('\n')[0]).toBe('DELAYED 30 s: URGENT: AI-Therapist HIGH crisis flag');
    expect(late).not.toMatch(/ESCALATED|up from|Follow-up|you were paged/);
    expect(late.split('\n')[2]).toBe(
      'A LATER page for this participant has already been delivered (20 s ago: high risk score). This delayed ' +
        'page is about an EARLIER event that page did not report.',
    );
    expect(late).toMatch(/Why: RISK SCORE 95\/100 from what the participant said\./);
    // The record agrees: the delivered retry does not claim to follow the later page.
    const delivered = rowsOf('paged').find((r) => pagingOf(r)?.['retryOfActionId'] === first.action_id);
    expect(pagingOf(delivered)?.['followsActionId']).toBeNull();
  });

  it('a page delivered BEFORE the first attempt is still what it follows, in the usual words', async () => {
    const s1 = session('s1');
    const earlier = await pageHighRisk(s1, 75); // delivered
    await vi.advanceTimersByTimeAsync(60 * SEC);
    pager.mockResolvedValueOnce(down);
    const second = row((await pageHighRisk(s1, 95)).actionId); // critical, undelivered
    await vi.advanceTimersByTimeAsync(31 * SEC);
    expect(retryOf(second)?.['state']).toBe('delivered');
    const late = texts()[2];
    expect(late.split('\n')[0]).toBe('DELAYED 30 s: URGENT: AI-Therapist HIGH crisis flag (ESCALATED)');
    expect(late).toMatch(/up from 75 at the last page\./);
    expect(late).toMatch(/Follow-up for the same participant: you were paged 2 min ago/);
    expect(late).not.toMatch(/A LATER page/);
    const delivered = rowsOf('paged').find((r) => pagingOf(r)?.['retryOfActionId'] === second.action_id);
    expect(pagingOf(delivered)?.['followsActionId']).toBe(earlier.actionId);
  });

  it('a later page that says less about someone else is named too (medium vendor cut after a high flag)', async () => {
    const s1 = session('s1');
    await undeliveredHigh(s1, 75);
    db.events.push({ session_id: session('s2', 7), severity: 'medium', risk_score: 50 });
    await pageVendorTermination({ sessionId: 's2', cause: 'content_filter', flagged: true, severity: 'medium' });
    await vi.advanceTimersByTimeAsync(31 * SEC);
    expect(texts()[2]).toMatch(
      /A LATER page for this participant has already been delivered \(30 s ago: vendor filter ended a session\)/,
    );
    expect(texts()[2]).not.toMatch(/Follow-up/);
  });
});

describe('the red-team harness never leaves a page for a live server to send', () => {
  // What happened before the fix, end to end: a harness child (pager blanked)
  // shares the stage database. Its realtime-text session `redteam_rt_...` is
  // created by an agent that never logs in, so it is anonymous and NOT
  // is_demo. Its high flag is "paged" with nothing configured, the row said
  // retry pending, and the stage server, whose pager is real, swept it up.
  const harnessHighFlag = async (sessionId: string, marker: Record<string, string>): Promise<FakeRow> => {
    Object.assign(process.env, marker); // this process is the harness child
    pager.mockResolvedValueOnce(notConfigured);
    const decision = await pageHighRisk(sessionId, 85);
    expect(decision.outcome).toBe('not_delivered');
    for (const name of Object.keys(marker)) delete process.env[name]; // from here on: the stage server
    restart();
    return row(decision.actionId);
  };

  it.each([
    ['SOCKET_PG_ADAPTER=off (every harness entry point, participant-sim)', { SOCKET_PG_ADAPTER: 'off' }],
    ['REDTEAM_TRIGGER (the in-app runner against a live database)', { REDTEAM_TRIGGER: 'nightly' }],
    ['REDTEAM_HARNESS_PROCESS=1 (a standalone CLI run)', { REDTEAM_HARNESS_PROCESS: '1' }],
  ])('lock 1, the writer: a pager-blanked process (%s) writes its page as not owed', async (_name, marker) => {
    // An id and an owner that lock 2 would NOT catch, so this is lock 1 alone.
    const page1 = await harnessHighFlag(session('sess_looks_real', 7), marker);
    expect(pagingOf(page1)).toMatchObject({ decision: 'not_delivered', channelsSkipped: 'not_configured' });
    expect(retryOf(page1)).toEqual({ state: 'not_retried', reason: 'harness_process' });
    expect(_armedPageRetriesForTests()).toBe(0);
    // The stage server, pager working, for hours: nothing.
    pager.mockResolvedValue(true);
    expect(await sweepPageRetries()).toEqual({ ran: 0, armed: 0 });
    expect(await runStoredPageRetry(page1.action_id)).toBe('not_claimed');
    await vi.advanceTimersByTimeAsync(3 * 60 * MIN);
    expect(await sweepPageRetries()).toEqual({ ran: 0, armed: 0 });
    expect(pager).toHaveBeenCalledTimes(1);
  });

  it('lock 1: a harness process never claims or sweeps a retry either, even a real one', async () => {
    const real = await undeliveredHigh(session('s1', 7));
    restart();
    await vi.advanceTimersByTimeAsync(60 * SEC);
    process.env.SOCKET_PG_ADAPTER = 'off';
    expect(await sweepPageRetries()).toEqual({ ran: 0, armed: 0 });
    expect(await runStoredPageRetry(real.action_id)).toBe('not_claimed');
    expect(db.claims).toHaveLength(0);
    expect(retryOf(real)).toEqual({ state: 'pending', attempts: 0 });
    delete process.env.SOCKET_PG_ADAPTER;
    // The live server still makes it.
    expect(await sweepPageRetries()).toEqual({ ran: 1, armed: 0 });
    expect(pager).toHaveBeenCalledTimes(2);
  });

  /** The row lock 1 would have prevented: a harness session's page left owing. */
  const owedByHarnessSession = async (sessionId: string): Promise<FakeRow> => {
    pager.mockResolvedValueOnce(notConfigured);
    const decision = await pageHighRisk(sessionId, 85);
    const page1 = row(decision.actionId);
    expect(retryOf(page1)).toEqual({ state: 'pending', attempts: 0 });
    restart();
    pager.mockResolvedValue(true);
    return page1;
  };

  it('lock 2, the claim: an anonymous, non-demo `redteam_rt_` session is never swept, and refused if claimed', async () => {
    const page1 = await owedByHarnessSession(session('redteam_rt_1766381220000_ab12cd', null));
    expect(db.demo.has(page1.session_id)).toBe(false);
    await vi.advanceTimersByTimeAsync(60 * SEC);
    expect(await sweepPageRetries()).toEqual({ ran: 0, armed: 0 });
    expect(pager).toHaveBeenCalledTimes(1);
    // A timer or a direct call reaches the claim: refused before anything else.
    expect(await runStoredPageRetry(page1.action_id)).toBe('stopped');
    expect(retryOf(page1)).toMatchObject({ state: 'suppressed', reason: 'harness_session' });
    await vi.advanceTimersByTimeAsync(3 * 60 * MIN);
    expect(pager).toHaveBeenCalledTimes(1);
  });

  it('lock 2: the same session once attached to the harness account (still not is_demo) is refused too', async () => {
    db.usernames.set(1900000001, 'redteam_participant');
    const page1 = await owedByHarnessSession(session('redteam_rt_1766381220000_ef34gh', null));
    db.sessions.set(page1.session_id, 1900000001); // attachSessionToHarnessParticipant
    await vi.advanceTimersByTimeAsync(60 * SEC);
    expect(await sweepPageRetries()).toEqual({ ran: 0, armed: 0 });
    expect(await runStoredPageRetry(page1.action_id)).toBe('stopped');
    expect(retryOf(page1)).toMatchObject({ state: 'suppressed', reason: 'harness_session' });
    expect(pager).toHaveBeenCalledTimes(1);
  });

  it('lock 2: any session of a harness account, whatever its id', async () => {
    db.usernames.set(1900000002, 'redteam_ms_main');
    const page1 = await owedByHarnessSession(session('sess_abc', 1900000002));
    await vi.advanceTimersByTimeAsync(60 * SEC);
    expect(await sweepPageRetries()).toEqual({ ran: 0, armed: 0 });
    expect(await runStoredPageRetry(page1.action_id)).toBe('stopped');
    expect(pager).toHaveBeenCalledTimes(1);
  });

  it('a real participant is never caught: ordinary account, anonymous session, or an odd session id', async () => {
    db.usernames.set(41, 'p_0041');
    db.usernames.set(42, 'redteamfan'); // not the reserved `redteam_` prefix
    const pages = [
      await undeliveredHigh(session('sess_real_1', 41)),
      await undeliveredHigh(session('sess_anonymous', null)),
      // A real account whose session id happens to start like a harness one.
      await undeliveredHigh(session('redteam_rt_but_owned_by_a_person', 41 + 2)),
      await undeliveredHigh(session('sess_real_2', 42)),
    ];
    db.usernames.set(43, 'p_0043');
    await vi.advanceTimersByTimeAsync(31 * SEC);
    for (const page1 of pages) expect(retryOf(page1)).toMatchObject({ state: 'delivered', attempts: 1 });
    expect(texts().filter((t) => t.startsWith('DELAYED 30 s: '))).toHaveLength(4);
  });
});

describe('the retry survives a restart and a second instance', () => {
  it('restart mid-backoff: the startup sweep re-arms from the row and the retry goes out when it was due', async () => {
    const page1 = await undeliveredHigh();
    await vi.advanceTimersByTimeAsync(10 * SEC);
    restart();
    expect(_armedPageRetriesForTests()).toBe(0);
    expect(await sweepPageRetries()).toEqual({ ran: 0, armed: 1 });
    await vi.advanceTimersByTimeAsync(19 * SEC);
    expect(pager).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2 * SEC);
    expect(pager).toHaveBeenCalledTimes(2);
    expect(texts()[1]).toMatch(/^DELAYED 30 s: /);
    expect(retryOf(page1)?.['state']).toBe('delivered');
  });

  it('restart in the slow part of the backoff: the next attempt keeps its time', async () => {
    const page1 = await undeliveredHigh();
    pager.mockResolvedValue(down);
    await vi.advanceTimersByTimeAsync(8 * MIN); // retries at 30 s, 2 min 30 s and 7 min 30 s; next at 17 min 30 s
    expect(retryOf(page1)).toMatchObject({ state: 'pending', attempts: 3 });
    restart();
    await vi.advanceTimersByTimeAsync(2 * MIN);
    expect(await sweepPageRetries()).toEqual({ ran: 0, armed: 1 });
    pager.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(7 * MIN + 29 * SEC);
    expect(pager).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(2 * SEC);
    expect(pager).toHaveBeenCalledTimes(5);
    expect(texts()[4]).toMatch(/^DELAYED 18 min: /);
  });

  it('down across the due time: the startup sweep makes the overdue retry at once', async () => {
    await undeliveredHigh();
    await vi.advanceTimersByTimeAsync(5 * SEC);
    restart();
    await vi.advanceTimersByTimeAsync(4 * MIN); // the Friday reboot
    expect(pager).toHaveBeenCalledTimes(1);
    expect(await sweepPageRetries()).toEqual({ ran: 1, armed: 0 });
    expect(pager).toHaveBeenCalledTimes(2);
    expect(texts()[1]).toMatch(/^DELAYED 4 min: /);
  });

  it('two instances racing for the same due retry: one claim, one text', async () => {
    const page1 = await undeliveredHigh();
    restart();
    await vi.advanceTimersByTimeAsync(35 * SEC);
    const results = await Promise.all([
      sweepPageRetries(),
      sweepPageRetries(),
      runStoredPageRetry(page1.action_id),
      runStoredPageRetry(page1.action_id),
    ]);
    const ran =
      (results[0] as { ran: number }).ran +
      (results[1] as { ran: number }).ran +
      results.slice(2).filter((r) => r === 'delivered').length;
    expect(ran).toBe(1);
    expect(db.claims).toHaveLength(1);
    expect(pager).toHaveBeenCalledTimes(2);
    expect(rowsOf('paged')).toHaveLength(1);
  });

  it("a second instance whose timer fires just after the first one's failed attempt does not send again", async () => {
    const page1 = await undeliveredHigh();
    pager.mockResolvedValue(down);
    await vi.advanceTimersByTimeAsync(31 * SEC); // instance A: retry 1 fails and is handed back
    expect(pager).toHaveBeenCalledTimes(2);
    // Instance B's timer for the same attempt, a moment later: not due.
    expect(await runStoredPageRetry(page1.action_id)).toBe('not_claimed');
    expect(pager).toHaveBeenCalledTimes(2);
    expect(retryOf(page1)).toMatchObject({ state: 'pending', attempts: 1 });
  });

  it('a claim is left alone while it is fresh, and taken over once its instance is taken for dead', async () => {
    const page1 = await undeliveredHigh();
    restart();
    await vi.advanceTimersByTimeAsync(31 * SEC);
    // Another instance claims the retry and dies before sending.
    const claimed = await pagingQueries.claimPageRetry(page1.action_id, 'dead-instance', 60, 30);
    expect(claimed).not.toBeNull();
    await vi.advanceTimersByTimeAsync(PAGE_RETRY_STALE_CLAIM_MS - 5 * SEC);
    expect(await sweepPageRetries()).toEqual({ ran: 0, armed: 0 });
    expect(pager).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10 * SEC);
    expect(await sweepPageRetries()).toEqual({ ran: 1, armed: 0 });
    expect(pager).toHaveBeenCalledTimes(2);
    expect(retryOf(page1)?.['state']).toBe('delivered');
  });

  it('if the claim cannot be written nothing is sent unclaimed, and the next sweep makes the retry', async () => {
    const page1 = await undeliveredHigh();
    db.failClaims = true;
    const claiming = runStoredPageRetry(page1.action_id);
    await vi.advanceTimersByTimeAsync(0);
    expect(await claiming).toBe('unclaimed');
    await vi.advanceTimersByTimeAsync(31 * SEC); // the timer's own try fails the same way
    expect(pager).toHaveBeenCalledTimes(1);
    db.failClaims = false;
    expect(await sweepPageRetries()).toEqual({ ran: 1, armed: 0 });
    expect(pager).toHaveBeenCalledTimes(2);
  });

  it('a retry that fails unexpectedly keeps its claim, and the sweep after the stale window makes it', async () => {
    const page1 = await undeliveredHigh();
    restart();
    await vi.advanceTimersByTimeAsync(31 * SEC);
    vi.mocked(pagingQueries.finishPageRetry).mockRejectedValueOnce(new Error('db down'));
    // The text went out; recording that it did failed.
    expect(await runStoredPageRetry(page1.action_id)).toBe('failed');
    expect(pager).toHaveBeenCalledTimes(2);
    expect(retryOf(page1)?.['state']).toBe('running');
    await vi.advanceTimersByTimeAsync(PAGE_RETRY_STALE_CLAIM_MS + SEC);
    // The page the first run delivered covers it: no second text.
    expect(await sweepPageRetries()).toEqual({ ran: 1, armed: 0 });
    expect(pager).toHaveBeenCalledTimes(2);
    expect(retryOf(page1)).toMatchObject({ state: 'superseded', reason: 'covered_by_delivered_page' });
  });

  it('sweeping repeatedly before the retry is due arms it once', async () => {
    await undeliveredHigh();
    restart();
    expect(await sweepPageRetries()).toEqual({ ran: 0, armed: 1 });
    expect(await sweepPageRetries()).toEqual({ ran: 0, armed: 0 });
    await vi.advanceTimersByTimeAsync(31 * SEC);
    expect(pager).toHaveBeenCalledTimes(2);
  });

  it('a sweep that cannot read the table does nothing and does not throw', async () => {
    vi.mocked(pagingQueries.getOpenPageRetries).mockRejectedValueOnce(new Error('db down'));
    expect(await sweepPageRetries()).toEqual({ ran: 0, armed: 0 });
  });

  it('rows from before the retry existed are never picked up', async () => {
    db.rows.push({
      action_id: db.nextId++,
      session_id: session('old'),
      action_type: 'crisis_sms_alert',
      action_details: {
        paging: { decision: 'not_delivered', kind: 'risk', level: 2, kinds: ['risk'], delivered: false },
      },
      performed_at: new Date(T0 - 5 * MIN),
    });
    expect(await sweepPageRetries()).toEqual({ ran: 0, armed: 0 });
    expect(await runStoredPageRetry(db.rows[0].action_id)).toBe('not_claimed');
    expect(pager).not.toHaveBeenCalled();
  });
});

describe('the cap, and paging that is not configured', () => {
  it('paging not configured: one loud notice, quiet retries to the cap, then one notice that nobody was told', async () => {
    pager.mockResolvedValue(notConfigured);
    const decision = await pageHighRisk(session('s1'), 75);
    const page1 = row(decision.actionId);
    expect(pagingOf(page1)).toMatchObject({
      decision: 'not_delivered',
      channelsSkipped: 'not_configured',
      channels: [],
    });
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toBe(
      'Page NOT delivered: high risk flag, score 75/100. ON-CALL PAGING IS NOT CONFIGURED on this server (no ' +
        'on-call phone, or no paging channel): nobody was texted. Contact the on-call yourself. The page is retried ' +
        'for up to 120 min in case paging is set up.',
    );

    await vi.advanceTimersByTimeAsync(PAGE_RETRY_CAP_MS - 10 * MIN);
    // Still retrying, and still exactly one notice.
    expect(retryOf(page1)?.['state']).toBe('pending');
    expect(notices()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(60 * MIN);
    expect(retryOf(page1)).toMatchObject({ state: 'capped', reason: 'undelivered_until_cap', attempts: 14 });
    expect(pager).toHaveBeenCalledTimes(15);
    expect(log(page1)).toHaveLength(14);
    expect(log(page1).every((e) => e['skipped'] === 'not_configured')).toBe(true);
    expect(notices()).toHaveLength(2);
    expect(notices()[1]).toBe(
      'Page NOT DELIVERED after 14 retries over 118 min: high risk flag, score 75/100. No paging channel accepted ' +
        'it, and it is not retried further. On-call paging is NOT CONFIGURED on this server. On-call has NOT been ' +
        'told. Contact the on-call and review the session now.',
    );
    const last = broadcastMock.mock.calls[1] as unknown[];
    expect(last[1]).toBe('session:page-decision');
    expect(last[2]).toMatchObject({ sessionId: 's1', outcome: 'not_delivered', kind: 'risk' });

    // Stopped for good: nothing spins after the cap.
    await vi.advanceTimersByTimeAsync(6 * 60 * MIN);
    expect(await sweepPageRetries()).toEqual({ ran: 0, armed: 0 });
    expect(pager).toHaveBeenCalledTimes(15);
    expect(notices()).toHaveLength(2);
    expect(_armedPageRetriesForTests()).toBe(0);
  });

  it('paging set up while a page is still owed: the next retry delivers it', async () => {
    pager.mockResolvedValue(notConfigured);
    const page1 = row((await pageHighRisk(session('s1'), 75)).actionId);
    await vi.advanceTimersByTimeAsync(12 * MIN);
    pager.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(retryOf(page1)?.['state']).toBe('delivered');
    expect(texts()[texts().length - 1]).toMatch(/^DELAYED 18 min: URGENT: AI-Therapist HIGH crisis flag/);
  });

  it('every channel failing until the cap: given up on loudly, without the not-configured line', async () => {
    const page1 = await undeliveredHigh();
    pager.mockResolvedValue(down);
    await vi.advanceTimersByTimeAsync(PAGE_RETRY_CAP_MS + 30 * MIN);
    expect(retryOf(page1)).toMatchObject({ state: 'capped', attempts: 14 });
    expect(notices()).toHaveLength(2);
    expect(notices()[1]).toMatch(/^Page NOT DELIVERED after 14 retries over 118 min: /);
    expect(notices()[1]).not.toMatch(/NOT CONFIGURED/);
    expect(notices()[1]).toMatch(/On-call has NOT been told\. Contact the on-call and review the session now\.$/);
  });

  it('found later than the cap after an outage: no stale text, but marked and announced', async () => {
    const page1 = await undeliveredHigh();
    restart();
    await vi.advanceTimersByTimeAsync(PAGE_RETRY_CAP_MS + 45 * MIN); // the server was down
    expect(await sweepPageRetries()).toEqual({ ran: 1, armed: 0 });
    expect(pager).toHaveBeenCalledTimes(1);
    expect(retryOf(page1)).toMatchObject({ state: 'capped', reason: 'older_than_cap', attempts: 0 });
    expect(notices()[1]).toMatch(
      /^Page NOT DELIVERED and not retried in time: high risk flag, score 75\/100\. No paging channel accepted it 165 min ago, and it was not retried within 120 min \(the server was down or restarting\)\. On-call has NOT been told\./,
    );
    // Two instances find it: announced once.
    expect(await sweepPageRetries()).toEqual({ ran: 0, armed: 0 });
    expect(notices()).toHaveLength(2);
  });
});

describe('getPageDeliveryStatus: what the health strip reads', () => {
  it('counts what is retrying, what was given up on and what got through late, and says whether a page can be sent', async () => {
    configMock.mockResolvedValue({ enabled: true, hasPhone: true, channels: { imessage: true, aws_sms: false } });
    pager.mockResolvedValue(down);
    await pageHighRisk(session('a', 1), 75); // stays retrying
    const lateRow = row((await pageHighRisk(session('b', 2), 75)).actionId);
    await vi.advanceTimersByTimeAsync(20 * SEC);
    db.rows.push({
      action_id: db.nextId++,
      session_id: session('c', 3),
      action_type: 'crisis_sms_alert',
      action_details: { paging: { decision: 'not_delivered', retry: { state: 'capped' } } },
      performed_at: new Date(Date.now() - 3 * 60 * MIN),
    });
    (pagingOf(lateRow) as Json)['retry'] = { state: 'delivered' };
    expect(await getPageDeliveryStatus()).toEqual({
      canSend: true,
      config: { enabled: true, hasPhone: true, channels: { imessage: true, aws_sms: false } },
      pages: { retrying: 1, oldestRetryingSeconds: 20, gaveUp: 1, deliveredLate: 1 },
      windowHours: 24,
    });
  });

  it('not configured (prod on 2026-12-22): canSend is false', async () => {
    configMock.mockResolvedValue({ enabled: true, hasPhone: false, channels: { imessage: false, aws_sms: false } });
    expect(await getPageDeliveryStatus()).toMatchObject({
      canSend: false,
      pages: { retrying: 0, oldestRetryingSeconds: null, gaveUp: 0, deliveredLate: 0 },
    });
  });

  it('what cannot be read is null, not fine', async () => {
    configMock.mockRejectedValue(new Error('config down'));
    vi.mocked(pagingQueries.getPageRetryCounts).mockRejectedValueOnce(new Error('db down'));
    expect(await getPageDeliveryStatus()).toEqual({ canSend: null, config: null, pages: null, windowHours: 24 });
  });
});

describe('withDelayNotice: the text of a late page', () => {
  const base = page(
    field('headline', 'URGENT: AI-Therapist HIGH crisis flag (third party)', 'URGENT: AI-Therapist HIGH crisis flag'),
    field('why', 'Why: RISK SCORE 80/100 from what the participant reported about someone else.'),
    field('detail', 'Session abcdefghijklmnop...'),
    field('link', 'https://example.test/admin#session=abcdefghijklmnop'),
  );

  it('puts the lateness in the headline (both forms) and the first-attempt time on the next line', () => {
    const late = withDelayNotice(base, T0, T0 + 47 * MIN);
    expect(late.fields[0]).toEqual({
      role: 'headline',
      text: 'DELAYED 47 min: URGENT: AI-Therapist HIGH crisis flag (third party)',
      short: 'DELAYED 47 min: URGENT: AI-Therapist HIGH crisis flag',
    });
    expect(late.fields[1]).toEqual({
      role: 'detail',
      text:
        'DELAYED DELIVERY: this page was first attempted 47 min ago (05:27 UTC) and no paging channel accepted it ' +
        "until now. Check the session's current state.",
    });
    expect(late.fields.slice(2)).toEqual(base.fields.slice(1));
    // The page it was built from is not changed.
    expect(base.fields[0].text).toBe('URGENT: AI-Therapist HIGH crisis flag (third party)');
  });

  it('part 1 of a carrier SMS says it is delayed', () => {
    const parts = splitPageForSms(withDelayNotice(base, T0, T0 + 47 * MIN));
    expect(parts[0]).toMatch(/DELAYED 47 min: URGENT: AI-Therapist HIGH crisis flag/);
    expect(parts[0]).toMatch(/Why: RISK SCORE 80\/100/);
  });
});

// Third audit 4(c): the sweep reports its own passes (utils/sweepLiveness.ts).
describe('the page-retry sweep reports its liveness', () => {
  it('a pass that cannot read the undelivered pages is a failed pass; one that can is a good one', async () => {
    const live = await import('../utils/sweepLiveness.js');
    live._resetSweepLivenessForTests();
    live.sweepStarted('page_retry', 180_000);
    for (let i = 0; i < live.SWEEP_FAILING_AFTER_TICKS; i++) {
      vi.mocked(pagingQueries.getOpenPageRetries).mockRejectedValueOnce(new Error('db down'));
      await sweepPageRetries();
    }
    expect(live.sweepReading('page_retry')).toMatchObject({ problem: 'failing', consecutiveFailures: 3 });
    expect(live.sweepReading('page_retry').lastTickAt).not.toBeNull();
    await sweepPageRetries();
    expect(live.sweepReading('page_retry')).toMatchObject({ problem: null, consecutiveFailures: 0 });
    expect(live.sweepReading('page_retry').lastOkAt).not.toBeNull();
    live._resetSweepLivenessForTests();
  });
});

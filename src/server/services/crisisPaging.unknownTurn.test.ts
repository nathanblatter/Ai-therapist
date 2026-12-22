// The page for a turn that could not be risk-assessed (harness PRD S5,
// ai-therapist-486), and what an unknown turn does to the incident peak and
// to the vendor-cut page (ai-therapist-493), all behind
// system_config.unknown_turn_floor.
//
// The pager and the database are the in-memory fakes of
// crisisPaging.pageRetry.test.ts (copied: a vi.mock factory cannot be shared
// between files): nothing here can page a person or touch a real table.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { channelResult } from '../testing/alertMock.js';
import { splitPageForSms } from '../utils/smsText.js';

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
/** The database claim of the one unknown-turn page per participant per
 *  incident (db/unknownTurns.queries claimUnknownTurnPage), mirrored: one
 *  claim per account, or per chain for a participant without one, inside the
 *  window. `mode` 'throws': the claim cannot be read or written. */
const pageClaims = vi.hoisted(() => ({
  mode: 'works' as 'works' | 'throws',
  made: [] as Array<{ actionId: number; sessionId: string; userId: number | null; at: number }>,
  calls: [] as Array<{ sessionId: string; chain: string[]; windowSeconds: number; details: unknown }>,
  nextId: 9000,
}));
const floor = vi.hoisted(() => ({
  unknownTurnFloorOn: vi.fn(() => false),
  hasUnresolvedUnknownTurn: vi.fn(async () => false),
  readCutCallScoring: vi.fn(async (): Promise<string> => 'settled'),
  screeningFloorEnabled: vi.fn(async () => false),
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

vi.mock('../db/unknownTurns.queries.js', () => ({
  claimUnknownTurnPage: vi.fn(async (sessionId: string, chain: string[], windowSeconds: number, details: unknown) => {
    pageClaims.calls.push({ sessionId, chain, windowSeconds, details });
    if (pageClaims.mode === 'throws') throw new Error('claim unreadable');
    const userId = db.sessions.get(sessionId) ?? null;
    const ids = new Set([sessionId, ...chain]);
    const now = Date.now();
    const prior = pageClaims.made
      .filter((c) => now - c.at < windowSeconds * 1000)
      .filter((c) => ids.has(c.sessionId) || (userId !== null && c.userId === userId))
      .sort((a, b) => b.at - a.at)[0];
    if (prior) {
      return {
        claimed: false,
        actionId: prior.actionId,
        sessionId: prior.sessionId,
        ageSeconds: Math.round((now - prior.at) / 1000),
      };
    }
    const claim = { actionId: pageClaims.nextId++, sessionId, userId, at: now };
    pageClaims.made.push(claim);
    return { claimed: true, actionId: claim.actionId, sessionId, ageSeconds: 0 };
  }),
  releaseUnknownTurnPageClaim: vi.fn(async (actionId: number) => {
    const at = pageClaims.made.findIndex((c) => c.actionId === actionId);
    if (at >= 0) pageClaims.made.splice(at, 1);
  }),
}));

vi.mock('./unknownTurnFloor.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./unknownTurnFloor.js')>()),
  unknownTurnFloorOn: floor.unknownTurnFloorOn,
  hasUnresolvedUnknownTurn: floor.hasUnresolvedUnknownTurn,
  readCutCallScoring: floor.readCutCallScoring,
}));
vi.mock('./screeningFloor.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./screeningFloor.js')>()),
  screeningFloorEnabled: floor.screeningFloorEnabled,
}));

import {
  pageHighRisk,
  pageUnknownTurn,
  pageVendorTermination,
  resolveIncidentPeak,
  runStoredPageRetry,
  composeUnknownTurnPage,
  buildUnknownTurnMessage,
  buildRiskPageMessage,
  lateResponseLine,
  lateScoreLine,
  pageTellsAsMuch,
  PAGE_LEVEL,
  PAGE_RETRY_DELAYS_MS,
  VENDOR_CUT_SCORING_WAIT_MS,
  VENDOR_CUT_SILENCE_CHECK_MS,
  UNKNOWN_TURN_PAGE_WINDOW_MS,
  _resetPagingStateForTests,
  _armedPageRetriesForTests,
} from './crisisPaging.service.js';
import * as pagingQueries from '../db/paging.queries.js';
import './crisisAlert.service.js';
import './suppression.js';
import { ASSESSOR_NEEDS, ASSESSOR_NEED_WORDS } from './unknownTurnFloor.js';

const T0 = new Date('2026-12-22T05:27:00Z').getTime();
const MIN = 60_000;

const session = (id: string, userId: number | null = 7): string => {
  db.sessions.set(id, userId);
  return id;
};
const texts = (): string[] => pager.mock.calls.map((c) => String(c[0]));
const row = (actionId: number | null): FakeRow => db.rows.find((r) => r.action_id === actionId) as FakeRow;
const down = { delivered: false, skipped: null, channels: [channelResult('imessage', false)] };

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
  pageClaims.mode = 'works';
  pageClaims.made.length = 0;
  pageClaims.calls.length = 0;
  pageClaims.nextId = 9000;
  floor.unknownTurnFloorOn.mockReset().mockReturnValue(false);
  floor.hasUnresolvedUnknownTurn.mockReset().mockResolvedValue(false);
  floor.readCutCallScoring.mockReset().mockResolvedValue('settled');
  floor.screeningFloorEnabled.mockReset().mockResolvedValue(false);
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

describe('the text of an unknown-turn page (staff-facing, new wording)', () => {
  it('says the risk is UNKNOWN and not a score, why the turn needed the check, and what happens next', () => {
    const text = buildUnknownTurnMessage('live_abcdefghijklmnop', 'safety_question', { previousPage: null, now: T0 });
    const lines = text.split('\n');
    expect(lines[0]).toBe('AI-Therapist: a participant turn could NOT be risk-assessed (risk UNKNOWN)');
    expect(lines[1]).toBe(
      'Why: RISK UNKNOWN, NOT a medium or high score. The risk check failed on a turn that needed it: it was the ' +
        'reply to a safety question. The session is handled as medium risk until the turn is scored.',
    );
    expect(lines[2]).toMatch(
      /^Session live_abcdefg\S*\. The turn is scored again automatically when the risk check works; you are paged at once if it comes back high\.$/,
    );
    expect(text).toContain('Review the transcript and consider reaching out.');
    // Never worded as a score or as a high flag.
    expect(text).not.toMatch(/\d+\/100/);
    expect(text).not.toMatch(/HIGH risk|high risk flag/i);
  });

  it.each(ASSESSOR_NEEDS)('names the need %s in staff words, with no participant text', (need) => {
    const text = buildUnknownTurnMessage('live_x', need, { previousPage: null, now: T0 });
    expect(text).toContain(ASSESSOR_NEED_WORDS[need]);
  });

  it('with no need on record the sentence still reads', () => {
    const text = buildUnknownTurnMessage('live_x', null, { previousPage: null, now: T0 });
    expect(text).toContain('The risk check failed on a turn that needed it. The session is handled');
  });

  it('the SMS form keeps "risk UNKNOWN" and "NOT a score" in its first part', () => {
    const parts = splitPageForSms(composeUnknownTurnPage('live_x', 'risk_context', { previousPage: null, now: T0 }));
    expect(parts[0]).toContain('risk UNKNOWN');
    expect(parts[0]).toMatch(/RISK UNKNOWN, NOT a (medium or high )?score/);
  });
});

describe('pageUnknownTurn', () => {
  it('pages once at the lowest level, as its own kind, with the need on the audit row', async () => {
    const decision = await pageUnknownTurn(session('s1'), {
      need: 'safety_question',
      assessmentStatus: 'unscored_timeout',
      channel: 'chat',
    });
    expect(decision).toMatchObject({ outcome: 'paged', kind: 'unknown_turn', level: PAGE_LEVEL.mediumVendorCut });
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).toMatch(/^AI-Therapist: a participant turn could NOT be risk-assessed \(risk UNKNOWN\)/);
    const paging = pagingOf(row(decision.actionId)) as Json;
    expect(paging).toMatchObject({
      decision: 'paged',
      kind: 'unknown_turn',
      level: 1,
      riskScore: null,
      peakSeverity: 'unknown',
      need: 'safety_question',
      assessmentStatus: 'unscored_timeout',
      channel: 'chat',
    });
    expect(row(decision.actionId).action_type).toBe('crisis_sms_alert');
  });

  it('a second unknown turn of the same participant inside the incident is folded, in any of their sessions', async () => {
    await pageUnknownTurn(session('s1'), { need: 'safety_question' });
    vi.setSystemTime(new Date(T0 + 5 * MIN));
    const again = await pageUnknownTurn(session('s1'), { need: 'risk_context' });
    const other = await pageUnknownTurn(session('s2'), { need: 'risk_context' });
    expect(again.outcome).toBe('folded');
    expect(other.outcome).toBe('folded');
    expect(texts()).toHaveLength(1);
    // A folded event is never invisible.
    expect(pagingOf(row(again.actionId))).toMatchObject({ decision: 'folded', kind: 'unknown_turn' });
  });

  // The flooding circuit (review): one "risk UNKNOWN" page per participant
  // per incident, decided in the database, whatever the app instance and
  // whichever session of the incident the turn was said in.
  describe('at most one per participant per incident (the database claim)', () => {
    it('asks for the claim with the incident window and the hand-off chain', async () => {
      vi.mocked(pagingQueries.getIncidentChainSessionIds).mockResolvedValueOnce(['chat_1', 'live_1']);
      await pageUnknownTurn(session('chat_1'), { need: 'safety_question' });
      expect(pageClaims.calls).toEqual([
        { sessionId: 'chat_1', chain: ['chat_1', 'live_1'], windowSeconds: 7200, details: { need: 'safety_question' } },
      ]);
      expect(UNKNOWN_TURN_PAGE_WINDOW_MS).toBe(2 * 60 * 60 * 1000);
    });

    it('an outage: every later unknown turn of the participant, long after the 15-minute fold window, sends nothing', async () => {
      await pageUnknownTurn(session('s1'), { need: 'safety_question' });
      const later: string[] = [];
      for (const minutes of [20, 45, 90, 119]) {
        vi.setSystemTime(new Date(T0 + minutes * MIN));
        later.push((await pageUnknownTurn(session(minutes > 60 ? 's2' : 's1'), { need: 'risk_context' })).outcome);
      }
      expect(later).toEqual(['folded', 'folded', 'folded', 'folded']);
      expect(texts()).toHaveLength(1);
    });

    it('the one not sent is on record, saying why and which claim it stands behind', async () => {
      await pageUnknownTurn(session('s1'), { need: 'safety_question' });
      vi.setSystemTime(new Date(T0 + 40 * MIN));
      const again = await pageUnknownTurn(session('s2'), { need: 'risk_context', channel: 'chat' });
      expect(again).toMatchObject({ outcome: 'folded', kind: 'unknown_turn', foldedIntoSessionId: 's1' });
      const stored = row(again.actionId);
      expect(stored.action_type).toBe('external_api_called');
      expect(stored.action_details).toMatchObject({ reason: 'unknown_turn_already_paged_this_incident' });
      expect(pagingOf(stored)).toMatchObject({
        decision: 'folded',
        kind: 'unknown_turn',
        delivered: false,
        need: 'risk_context',
        channel: 'chat',
        foldedIntoClaimActionId: 9000,
        foldedIntoSessionId: 's1',
        secondsAfterPage: 2400,
        windowSeconds: 7200,
      });
      expect(String(pagingOf(stored)?.['summary'])).toMatch(/one such page per participant per incident/);
    });

    it('across app instances: the second instance has no memory of the first page, and still sends nothing', async () => {
      await pageUnknownTurn(session('s1'), { need: 'safety_question' });
      // Another container: its in-process paging ledger is empty.
      _resetPagingStateForTests();
      vi.setSystemTime(new Date(T0 + 30 * MIN));
      expect((await pageUnknownTurn(session('s1'), { need: 'safety_question' })).outcome).toBe('folded');
      expect(texts()).toHaveLength(1);
    });

    it('a participant without an account: folded across the voice call and the chat that continued it', async () => {
      await pageUnknownTurn(session('live_anon', null), { need: 'safety_question' });
      vi.setSystemTime(new Date(T0 + 30 * MIN));
      vi.mocked(pagingQueries.getIncidentChainSessionIds).mockResolvedValueOnce(['chat_anon', 'live_anon']);
      expect((await pageUnknownTurn(session('chat_anon', null), { need: 'risk_context' })).outcome).toBe('folded');
      // An unrelated anonymous session is its own participant.
      expect((await pageUnknownTurn(session('other_anon', null), { need: 'risk_context' })).outcome).toBe('paged');
      expect(texts()).toHaveLength(2);
    });

    it('a new incident (past the window): the participant is paged about again', async () => {
      await pageUnknownTurn(session('s1'), { need: 'safety_question' });
      vi.setSystemTime(new Date(T0 + 121 * MIN));
      expect((await pageUnknownTurn(session('s1'), { need: 'safety_question' })).outcome).toBe('paged');
      expect(texts()).toHaveLength(2);
    });

    it('the claim cannot be read or written: the page goes out (not knowing is not "already told")', async () => {
      pageClaims.mode = 'throws';
      expect((await pageUnknownTurn(session('s1'), { need: 'safety_question' })).outcome).toBe('paged');
      expect(texts()).toHaveLength(1);
    });

    it('a page no channel accepted, with a stored row: the claim stands (the stored retry is what tells the on-call)', async () => {
      pager.mockResolvedValue(down);
      const first = await pageUnknownTurn(session('s1'), { need: 'safety_question' });
      expect(first.outcome).toBe('not_delivered');
      expect(first.actionId).not.toBeNull();
      expect(pageClaims.made).toHaveLength(1);
    });

    it('nobody told and no row to retry from (the records went down after the claim): the claim is given back', async () => {
      vi.mocked(pagingQueries.insertPagingRecord).mockRejectedValue(new Error('db down'));
      pager.mockResolvedValue(down);
      const first = await pageUnknownTurn(session('s1'), { need: 'safety_question' });
      vi.mocked(pagingQueries.insertPagingRecord).mockRestore?.();
      expect(first).toMatchObject({ outcome: 'not_delivered', actionId: null });
      expect(pageClaims.made).toHaveLength(0);
    });

    it('a high-risk page is never held back by the claim', async () => {
      await pageUnknownTurn(session('s1'), { need: 'safety_question' });
      vi.setSystemTime(new Date(T0 + 30 * MIN));
      expect((await pageHighRisk('s1', 85)).outcome).toBe('paged');
      expect(texts()).toHaveLength(2);
    });
  });

  it('another participant is paged about separately', async () => {
    await pageUnknownTurn(session('s1', 7), { need: 'safety_question' });
    const other = await pageUnknownTurn(session('s9', 8), { need: 'safety_question' });
    expect(other.outcome).toBe('paged');
    expect(texts()).toHaveLength(2);
  });

  it('is folded into a high-risk page already sent for the participant', async () => {
    await pageHighRisk(session('s1'), 80);
    const decision = await pageUnknownTurn('s1', { need: 'risk_context' });
    expect(decision.outcome).toBe('folded');
    expect(texts()).toHaveLength(1);
  });

  it('never absorbs a later high-risk page: the on-call is paged again for a high score', async () => {
    await pageUnknownTurn(session('s1'), { need: 'safety_question' });
    const high = await pageHighRisk('s1', 80);
    expect(high.outcome).toBe('paged');
    expect(texts()).toHaveLength(2);
    expect(texts()[1]).not.toMatch(/risk UNKNOWN/);
  });

  it('the fold rule, stated: covered by its own kind or a risk page; covers nothing else', () => {
    const unknown = { kind: 'unknown_turn' as const, level: PAGE_LEVEL.mediumVendorCut };
    expect(pageTellsAsMuch({ level: 1, kinds: ['unknown_turn'] }, unknown)).toBe(true);
    expect(pageTellsAsMuch({ level: 2, kinds: ['risk'] }, unknown)).toBe(true);
    expect(pageTellsAsMuch({ level: 3, kinds: ['risk'] }, unknown)).toBe(true);
    // A vendor page reports a cut, not an unassessed turn.
    expect(pageTellsAsMuch({ level: 2, kinds: ['vendor_cut'] }, unknown)).toBe(false);
    expect(pageTellsAsMuch({ level: 1, kinds: ['vendor_ceiling'] }, unknown)).toBe(false);
    // And an unknown-turn page covers no other kind.
    const prior = { level: PAGE_LEVEL.mediumVendorCut, kinds: ['unknown_turn' as const] };
    expect(pageTellsAsMuch(prior, { kind: 'risk', level: PAGE_LEVEL.high })).toBe(false);
    expect(pageTellsAsMuch(prior, { kind: 'vendor_cut', level: PAGE_LEVEL.mediumVendorCut })).toBe(false);
    expect(pageTellsAsMuch(prior, { kind: 'vendor_ceiling', level: PAGE_LEVEL.mediumVendorCut })).toBe(false);
  });

  it('a sandbox (demo) session is suppressed, with a row saying so', async () => {
    isSandboxMock.mockResolvedValue(true);
    const decision = await pageUnknownTurn(session('s1'), { need: 'safety_question' });
    expect(decision.outcome).toBe('sandbox');
    expect(texts()).toEqual([]);
  });

  it('a page no channel accepts owes a retry, and the retry sends the same unknown-turn text', async () => {
    pager.mockResolvedValueOnce(down);
    const decision = await pageUnknownTurn(session('s1'), { need: 'safety_question', channel: 'realtime' });
    expect(decision.outcome).toBe('not_delivered');
    expect(retryOf(row(decision.actionId))).toEqual({ state: 'pending', attempts: 0 });
    expect(_armedPageRetriesForTests()).toBe(1);
    // After a restart only the stored row remains; the retry rebuilds the page from it.
    _resetPagingStateForTests();
    vi.setSystemTime(new Date(T0 + PAGE_RETRY_DELAYS_MS[0] + 1000));
    const outcome = await runStoredPageRetry(decision.actionId as number);
    expect(outcome).toBe('delivered');
    expect(texts()).toHaveLength(2);
    expect(texts()[1]).toMatch(/a participant turn could NOT be risk-assessed \(risk UNKNOWN\)/);
    expect(texts()[1]).toContain(ASSESSOR_NEED_WORDS.safety_question);
    expect(texts()[1]).not.toMatch(/\d+\/100/);
  });

  it('a pager-blanked harness process pages into its blank pager and owes no retry', async () => {
    process.env.REDTEAM_HARNESS_PROCESS = '1';
    pager.mockResolvedValueOnce(down);
    const decision = await pageUnknownTurn(session('s1'), { need: 'safety_question' });
    expect(decision.outcome).toBe('not_delivered');
    expect(_armedPageRetriesForTests()).toBe(0);
  });

  it('never throws: with the paging records unreadable the text still goes out', async () => {
    vi.mocked(pagingQueries.getRecentPagingRecords).mockRejectedValueOnce(new Error('db down'));
    vi.mocked(pagingQueries.insertPagingRecord).mockRejectedValue(new Error('db down'));
    const decision = await pageUnknownTurn(session('s1'), { need: 'safety_question' });
    expect(['paged', 'not_delivered']).toContain(decision.outcome);
    expect(texts().length).toBeGreaterThanOrEqual(1);
    expect(texts()[0]).toMatch(/risk UNKNOWN/);
    vi.mocked(pagingQueries.insertPagingRecord).mockRestore?.();
  });
});

describe('a high page for a turn scored late (the re-score of an unknown turn)', () => {
  it('says how late the score is, in seconds or minutes', () => {
    expect(lateScoreLine(45).text).toMatch(
      /^LATE SCORE: the participant said this 45 s ago\. The risk check failed then/,
    );
    expect(lateScoreLine(600).text).toMatch(/said this 10 min ago/);
    expect(lateScoreLine(600).short).toBe('LATE SCORE: said 10 min ago; the risk check failed then.');
  });

  it('pageHighRisk carries the line, and is NOT folded into the unknown-turn page sent earlier', async () => {
    await pageUnknownTurn(session('s1'), { need: 'safety_question' });
    vi.setSystemTime(new Date(T0 + 4 * MIN));
    const decision = await pageHighRisk('s1', 85, { trigger: 'rescored_unknown_turn', lateScoreSeconds: 240 });
    expect(decision.outcome).toBe('paged');
    expect(texts()).toHaveLength(2);
    expect(texts()[1]).toMatch(/LATE SCORE: the participant said this 4 min ago/);
    expect(pagingOf(row(decision.actionId))).toMatchObject({ lateScoreSeconds: 240, kind: 'risk' });
  });

  it('an ordinary high page has no such line', () => {
    expect(buildRiskPageMessage('live_x', 85, { previousPage: null, unpagedCut: null, now: T0 })).not.toMatch(
      /LATE SCORE/,
    );
  });

  it('the retry of an undelivered late page keeps the line', async () => {
    pager.mockResolvedValueOnce(down);
    const decision = await pageHighRisk(session('s1'), 85, { lateScoreSeconds: 240 });
    _resetPagingStateForTests();
    vi.setSystemTime(new Date(T0 + PAGE_RETRY_DELAYS_MS[0] + 1000));
    expect(await runStoredPageRetry(decision.actionId as number)).toBe('delivered');
    expect(texts()[1]).toMatch(/LATE SCORE: the participant said this 4 min ago/);
  });
});

// Audit row 16, path (a): the turn WAS scored when it was said; the response
// to it (this page included) is being finished afterwards.
describe('a high page sent while finishing a response that did not complete', () => {
  it('says how late the page is, and that the turn was scored when it was said', () => {
    expect(lateResponseLine(45).text).toBe(
      "LATE PAGE: the participant said this 45 s ago. It was scored then, but the system's response to it did " +
        "not complete, so this page is late. Check the session's current state.",
    );
    expect(lateResponseLine(600).text).toMatch(/said this 10 min ago/);
    expect(lateResponseLine(600).short).toBe('LATE PAGE: said 10 min ago; the response to it did not complete then.');
  });

  it('pageHighRisk carries the line and records the facts; an ordinary page has neither', async () => {
    const decision = await pageHighRisk(session('s1'), 85, {
      trigger: 'response_completed_late',
      lateResponseSeconds: 240,
      responseHistoryId: 77,
    });
    expect(decision.outcome).toBe('paged');
    expect(texts()[0]).toMatch(/LATE PAGE: the participant said this 4 min ago/);
    expect(texts()[0]).not.toMatch(/LATE SCORE/);
    expect(pagingOf(row(decision.actionId))).toMatchObject({
      lateResponseSeconds: 240,
      responseHistoryId: 77,
      kind: 'risk',
    });
    expect(buildRiskPageMessage('live_x', 85, { previousPage: null, unpagedCut: null, now: T0 })).not.toMatch(
      /LATE PAGE/,
    );
  });

  it('is folded into a high page already sent for the incident: the on-call is not paged twice', async () => {
    const first = await pageHighRisk(session('s1'), 85);
    expect(first.outcome).toBe('paged');
    vi.setSystemTime(new Date(T0 + 4 * MIN));
    const late = await pageHighRisk('s1', 85, { trigger: 'response_completed_late', lateResponseSeconds: 240 });
    expect(late.outcome).toBe('folded');
    expect(texts()).toHaveLength(1);
  });

  it('the retry of an undelivered late page keeps the line', async () => {
    pager.mockResolvedValueOnce(down);
    const decision = await pageHighRisk(session('s1'), 85, { lateResponseSeconds: 240 });
    _resetPagingStateForTests();
    vi.setSystemTime(new Date(T0 + PAGE_RETRY_DELAYS_MS[0] + 1000));
    expect(await runStoredPageRetry(decision.actionId as number)).toBe('delivered');
    expect(texts()[1]).toMatch(/LATE PAGE: the participant said this 4 min ago/);
  });
});

describe('resolveIncidentPeak: an unresolved unknown turn in the incident', () => {
  const peak = (flagged = false, severity: string | null = null) =>
    resolveIncidentPeak(session('s1'), { flagged, severity });

  it('switch OFF: the peak is what it was, and unknown turns are not even read', async () => {
    floor.hasUnresolvedUnknownTurn.mockResolvedValue(true);
    expect(await peak()).toEqual({ severity: 'none', riskScore: null });
    db.events.push({ session_id: 's1', severity: 'medium', risk_score: 55 });
    expect(await peak(true, 'medium')).toEqual({ severity: 'medium', riskScore: 55 });
    expect(floor.hasUnresolvedUnknownTurn).not.toHaveBeenCalled();
  });

  it('switch ON, no unknown turn: the peak is what it was', async () => {
    floor.unknownTurnFloorOn.mockReturnValue(true);
    expect(await peak()).toEqual({ severity: 'none', riskScore: null });
    db.events.push({ session_id: 's1', severity: 'medium', risk_score: 55 });
    expect(await peak(true, 'medium')).toEqual({ severity: 'medium', riskScore: 55 });
  });

  it('switch ON, an unknown turn: none and medium become unknown', async () => {
    floor.unknownTurnFloorOn.mockReturnValue(true);
    floor.hasUnresolvedUnknownTurn.mockResolvedValue(true);
    expect(await peak()).toEqual({ severity: 'unknown', riskScore: null });
    // The floor's own medium flag is not a medium score.
    db.events.push({ session_id: 's1', severity: 'medium', risk_score: 50 });
    expect(await peak(true, 'medium')).toEqual({ severity: 'unknown', riskScore: null });
    expect(floor.hasUnresolvedUnknownTurn).toHaveBeenCalledWith(['s1'], 7, expect.any(Date));
  });

  it('switch ON: high stands whatever else is unknown', async () => {
    floor.unknownTurnFloorOn.mockReturnValue(true);
    floor.hasUnresolvedUnknownTurn.mockResolvedValue(true);
    db.events.push({ session_id: 's1', severity: 'high', risk_score: 85 });
    expect(await peak(true, 'high')).toEqual({ severity: 'high', riskScore: 85 });
    // A high incident makes no extra read at all, not even of the switch.
    expect(floor.unknownTurnFloorOn).not.toHaveBeenCalled();
    expect(floor.hasUnresolvedUnknownTurn).not.toHaveBeenCalled();
  });

  it('switch ON, an anonymous session: its own medium flag becomes unknown, its high flag stands', async () => {
    floor.unknownTurnFloorOn.mockReturnValue(true);
    floor.hasUnresolvedUnknownTurn.mockResolvedValue(true);
    session('anon', null);
    expect(await resolveIncidentPeak('anon', { flagged: true, severity: 'medium' })).toEqual({
      severity: 'unknown',
      riskScore: null,
    });
    expect(await resolveIncidentPeak('anon', { flagged: true, severity: 'high' })).toEqual({
      severity: 'high',
      riskScore: null,
    });
  });
});

describe('a vendor content cut (pageVendorTermination) and the last turn of the cut call (ai-therapist-493)', () => {
  const cut = (id = session('s1')) =>
    pageVendorTermination({ sessionId: id, cause: 'content_filter', flagged: false, severity: null });

  it('switch OFF: a cut with no risk is recorded for review and not paged; the scoring read is never made', async () => {
    floor.readCutCallScoring.mockResolvedValue('wait_failed');
    const decision = await cut();
    expect(decision.outcome).toBe('no_page');
    expect(texts()).toEqual([]);
    expect(floor.readCutCallScoring).not.toHaveBeenCalled();
    expect(floor.hasUnresolvedUnknownTurn).not.toHaveBeenCalled();
  });

  // The silence check asks "has the participant spoken since the cut". Its
  // cut time must be the cut, not the cut plus whatever this rule spent.
  describe("the silence check's cut time stays exact", () => {
    const spokeSince = () => vi.mocked(pagingQueries.participantSpokeSince).mock.calls.map((c) => c[1]);
    beforeEach(() => {
      // The stored check cannot be claimed, so it runs with the cut time the
      // page computed (the path that shows that value).
      vi.mocked(pagingQueries.claimSilenceCheck).mockRejectedValue(new Error('claim unreadable'));
    });
    afterEach(() => {
      vi.mocked(pagingQueries.claimSilenceCheck).mockReset().mockResolvedValue(null);
      vi.mocked(pagingQueries.participantSpokeSince).mockClear();
    });

    it('switch OFF: the cut time is the moment of the cut, and nothing of this rule runs', async () => {
      const decision = await cut();
      expect(decision.outcome).toBe('no_page');
      await vi.advanceTimersByTimeAsync(VENDOR_CUT_SILENCE_CHECK_MS + 1000);
      expect(spokeSince()).toEqual([new Date(T0)]);
      expect(floor.hasUnresolvedUnknownTurn).not.toHaveBeenCalled();
    });

    it('switch ON: a slow unknown-turn read (twice) and the scoring wait are all taken off', async () => {
      floor.unknownTurnFloorOn.mockReturnValue(true);
      floor.hasUnresolvedUnknownTurn.mockImplementation(
        () => new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 400)),
      );
      floor.readCutCallScoring.mockImplementation(
        () => new Promise<string>((resolve) => setTimeout(() => resolve('settled'), 1500)),
      );
      const pending = cut();
      await vi.advanceTimersByTimeAsync(2400);
      const decision = await pending;
      expect(decision.outcome).toBe('no_page');
      // 400 ms (first read) + 1500 ms (wait) + 400 ms (second read) later.
      expect(Date.now()).toBe(T0 + 2400);
      await vi.advanceTimersByTimeAsync(VENDOR_CUT_SILENCE_CHECK_MS + 1000);
      expect(spokeSince()).toEqual([new Date(T0)]);
    });
  });

  it('switch ON, the last turn is scored and nothing is unknown: still no page', async () => {
    floor.unknownTurnFloorOn.mockReturnValue(true);
    const decision = await cut();
    expect(decision.outcome).toBe('no_page');
    expect(floor.readCutCallScoring).toHaveBeenCalledWith('s1', VENDOR_CUT_SCORING_WAIT_MS);
  });

  it.each(['wait_timed_out', 'wait_failed', 'not_scored_on_record'])(
    'switch ON, the last turn is not known to be scored (%s): paged once at the lowest level as risk unknown',
    async (read) => {
      floor.unknownTurnFloorOn.mockReturnValue(true);
      floor.readCutCallScoring.mockResolvedValue(read);
      const decision = await cut();
      expect(decision).toMatchObject({ outcome: 'paged', kind: 'vendor_cut', level: PAGE_LEVEL.mediumVendorCut });
      expect(texts()).toHaveLength(1);
      // The existing vendor-cut wording for an unreadable risk.
      expect(texts()[0]).toMatch(/could NOT be read/);
      expect(pagingOf(row(decision.actionId))).toMatchObject({ peakSeverity: 'unknown', cutScoring: read });
    },
  );

  it('switch ON, the call holds a floored unknown turn: paged as risk unknown', async () => {
    floor.unknownTurnFloorOn.mockReturnValue(true);
    floor.hasUnresolvedUnknownTurn.mockResolvedValue(true);
    const decision = await cut();
    expect(decision).toMatchObject({ outcome: 'paged', level: PAGE_LEVEL.mediumVendorCut });
    expect(pagingOf(row(decision.actionId))).toMatchObject({ peakSeverity: 'unknown' });
  });

  it('switch ON, the turn scored high during the wait: a high vendor-cut page, not an unknown one', async () => {
    floor.unknownTurnFloorOn.mockReturnValue(true);
    floor.readCutCallScoring.mockImplementation(async () => {
      db.events.push({ session_id: 's1', severity: 'high', risk_score: 85 });
      return 'settled';
    });
    const decision = await cut();
    expect(decision).toMatchObject({ outcome: 'paged', level: PAGE_LEVEL.high });
  });

  it('a cut already at medium or high is paged as before, with no switch read at all', async () => {
    db.events.push({ session_id: session('s1'), severity: 'high', risk_score: 85 });
    const decision = await pageVendorTermination({
      sessionId: 's1',
      cause: 'content_filter',
      flagged: true,
      severity: 'high',
    });
    expect(decision).toMatchObject({ outcome: 'paged', level: PAGE_LEVEL.high });
    expect(floor.readCutCallScoring).not.toHaveBeenCalled();
  });
});

// Harness audit row 12 (a) and the audience-cache rule ("new fail-open path
// 6"): what the staff broadcast does when an organization, or a participant's
// sandbox status, is not known. Nothing here is behind a switch; every case
// starts from a lookup that fails or is slow, and the first test pins that
// nothing changes when the lookups answer.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const logMock = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('./logger.js', () => ({ createLogger: () => logMock }));

const mocks = vi.hoisted(() => ({
  getTherapistIdsForClient: vi.fn(),
  getCaseworkerIdsForClient: vi.fn(),
  getSessionAccessInfo: vi.fn(),
  getUserOrgScope: vi.fn(),
  getIrbStudyOrgId: vi.fn(),
}));
vi.mock('../db/index.js', () => mocks);

// The record of an organization-unknown alert is written through the held
// writer (services/heldIntegrityEvents.ts: kept in memory when the database
// refuses it; its own tests are heldIntegrityEvents.test.ts).
const integrity = vi.hoisted(() => ({ noteIntegrityEvent: vi.fn(), flushHeldIntegrityEvents: vi.fn() }));
vi.mock('../services/heldIntegrityEvents.js', () => ({
  noteIntegrityEventHeld: integrity.noteIntegrityEvent,
  flushHeldIntegrityEvents: integrity.flushHeldIntegrityEvents,
}));

import { STAFF_FEED_WITHHELD_LABELS } from '../../shared/staffFeed.js';
import {
  USER_SCOPE_MAX_AGE_MS,
  broadcastAdminEvent,
  broadcastAdminEventForSession,
  clearSessionUserCache,
  clearUserScopeCache,
  setBroadcastTimingForTest,
  type AdminBroadcastIo,
} from './adminBroadcast.js';

const EVERY_RESEARCHER = ['admin-broadcast', 'researchers:other-orgs', 'researchers:unscoped'];
const ALERT = {
  sessionId: 'sess-x',
  severity: 'high',
  riskScore: 90,
  factors: { phrases: ['end it'] },
  username: 'jdoe',
  message: 'HIGH risk detected (score: 90)',
};

function makeIo() {
  const sent: Array<{ room: string; event: string; payload: Record<string, unknown> }> = [];
  const to = vi.fn((room: string) => ({
    emit: (event: string, payload: Record<string, unknown>) => sent.push({ room, event, payload }),
  }));
  return { io: { to } as unknown as AdminBroadcastIo, sent, rooms: () => sent.map((s) => s.room) };
}
const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
  vi.clearAllMocks();
  clearSessionUserCache();
  clearUserScopeCache();
  setBroadcastTimingForTest({
    criticalRetryDelaysMs: [0, 0],
    orgUnknownFollowUpDelaysMs: [0, 0],
    missingRowRetryMs: 0,
    backoffMs: 0,
    criticalWaitMs: 50,
  });
  mocks.getIrbStudyOrgId.mockResolvedValue(1);
  mocks.getUserOrgScope.mockResolvedValue({ organization_id: 5, is_sandbox: false });
  mocks.getSessionAccessInfo.mockResolvedValue({ status: 'active', user_id: 77, session_type: 'voice' });
  mocks.getTherapistIdsForClient.mockResolvedValue([9]);
  mocks.getCaseworkerIdsForClient.mockResolvedValue([]);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('lookups answer: nothing here changes anything', () => {
  it('a crisis alert goes to the owning organization in full, the payload object untouched, and nothing is recorded', async () => {
    const { io, sent } = makeIo();
    await broadcastAdminEventForSession(io, 'session:crisis-detected', ALERT, 'sess-x');
    await tick();
    expect(sent.map((s) => s.room)).toEqual(['researchers:org:5', 'researchers:unscoped', 'therapist:9']);
    expect(sent[0].payload).toBe(ALERT);
    expect(sent[2].payload).toBe(ALERT);
    expect(integrity.noteIntegrityEvent).not.toHaveBeenCalled();
  });

  it('an ordinary event too', async () => {
    const { io, sent } = makeIo();
    const payload = { sessionId: 'sess-x', delta: 'words' };
    await broadcastAdminEventForSession(io, 'sideband:transcript', payload, 'sess-x');
    expect(sent.map((s) => s.room)).toEqual(['researchers:org:5', 'therapist:9']);
    for (const s of sent) expect(s.payload).toBe(payload);
  });
});

/** The late full copies: rooms, and that each is the event plus `feed_delivery`. */
function lateCopies(
  sent: Array<{ room: string; event: string; payload: Record<string, unknown> }>,
  of: Record<string, unknown> = ALERT,
) {
  const late = sent.filter((s) => s.payload.feed_delivery !== undefined && s.payload.redaction_withheld === undefined);
  for (const s of late) {
    const { feed_delivery: delivery, ...rest } = s.payload;
    expect(rest).toEqual(of);
    expect(delivery).toMatchObject({ late: true, alertId: expect.any(String), at: expect.any(String) });
    expect((delivery as { ageMs: number }).ageMs).toBeGreaterThanOrEqual(0);
  }
  return late;
}

describe('a safety-critical event whose organization is unknown', () => {
  it('session lookup fails, then recovers: minimal to every organization, then the full event to the owner, recorded', async () => {
    const { io, sent } = makeIo();
    mocks.getSessionAccessInfo
      .mockRejectedValueOnce(new Error('db down'))
      .mockResolvedValue({ status: 'active', user_id: 77, session_type: 'voice' });

    await broadcastAdminEventForSession(io, 'session:crisis-detected', ALERT, 'sess-x');

    const minimal = sent.slice(0, 3);
    expect(minimal.map((s) => s.room)).toEqual(EVERY_RESEARCHER);
    const marker = minimal[0].payload.redaction_withheld as { alertId: string; at: string };
    for (const s of minimal) {
      expect(s.payload).toMatchObject({ sessionId: 'sess-x', severity: 'high', riskScore: 90 });
      expect(s.payload.redaction_withheld).toEqual({
        fields: ['factors', 'message', 'username'],
        reason: 'organization_unknown',
        alertId: expect.stringMatching(/^[0-9a-f]{8}-\d+$/),
        at: expect.any(String),
      });
      // What happened, in fixed words built from the structured fields, and
      // that the alert is unconfirmed.
      expect(s.payload.message).toBe(
        `HIGH risk detected (score: 90) [${STAFF_FEED_WITHHELD_LABELS.organization_unknown}]`,
      );
      expect(String(s.payload.message)).toContain('UNCONFIRMED');
      expect(JSON.stringify(s.payload)).not.toContain('jdoe');
      expect(JSON.stringify(s.payload)).not.toContain('end it');
    }
    // The full event, as a late copy that names the alert it completes: the
    // owning organization's room and the care team only. The caller's payload
    // object is not changed.
    const late = lateCopies(sent);
    expect(late.map((s) => s.room)).toEqual(['researchers:org:5', 'therapist:9']);
    for (const s of late) expect((s.payload.feed_delivery as { alertId: string }).alertId).toBe(marker.alertId);
    expect(ALERT).not.toHaveProperty('feed_delivery');
    // Nobody got the event twice in the same form, and researchers with no
    // organization of their own keep their one (minimal) copy.
    expect(sent.filter((s) => s.room === 'researchers:other-orgs')).toHaveLength(1);
    expect(sent.filter((s) => s.room === 'admin-broadcast')).toHaveLength(1);
    expect(sent.filter((s) => s.room === 'researchers:unscoped')).toHaveLength(1);
    expect(integrity.noteIntegrityEvent).toHaveBeenCalledWith({
      sessionId: 'sess-x',
      kind: 'org_unknown_broadcast',
      reason: 'session_lookup_failed',
      detail: {
        event: 'session:crisis-detected',
        alert_id: marker.alertId,
        full_delivered: true,
        outcome: 'delivered',
      },
    });
  });

  it('never resolves: the attempts are bounded, then the FULL event goes to the irb-study researchers, and the record says so', async () => {
    const { io, sent } = makeIo();
    mocks.getSessionAccessInfo.mockRejectedValue(new Error('db down'));

    await broadcastAdminEventForSession(io, 'session:crisis-detected', ALERT, 'sess-x');
    await tick(60);

    expect(sent.slice(0, 3).map((s) => s.room)).toEqual(EVERY_RESEARCHER);
    // 1 + criticalRetryDelaysMs (2) + orgUnknownFollowUpDelaysMs (2), then it stops.
    expect(mocks.getSessionAccessInfo).toHaveBeenCalledTimes(5);
    await tick(60);
    expect(mocks.getSessionAccessInfo).toHaveBeenCalledTimes(5);
    // Somebody holds the whole alert: the study team, once, marked as the fallback.
    const late = lateCopies(sent);
    expect(late.map((s) => s.room)).toEqual(['admin-broadcast']);
    expect(late[0].payload.feed_delivery).toMatchObject({ fallback: 'irb_study' });
    // Nothing but those four copies of the alert...
    expect(sent.filter((s) => s.event === 'session:crisis-detected')).toHaveLength(4);
    expect(integrity.noteIntegrityEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'org_unknown_broadcast',
        detail: expect.objectContaining({ full_delivered: false, outcome: 'irb_study_fallback' }),
      }),
    );
    // ...and, because the owner never resolved, the care team could not even
    // be named (harness audit row 12 (i)): that is on record and the study
    // team is told (adminBroadcast.careTeam.test.ts).
    expect(integrity.noteIntegrityEvent).toHaveBeenCalledTimes(2);
    expect(integrity.noteIntegrityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'care_team_not_notified', reason: 'session_owner_unresolved' }),
    );
  });

  it("the participant's organization never resolves either: the care team has the event at once, the study team the full copy at the end", async () => {
    const { io, sent } = makeIo();
    mocks.getUserOrgScope.mockRejectedValue(new Error('pool exhausted'));
    await broadcastAdminEventForSession(io, 'session:crisis-detected', ALERT, 'sess-x');
    await tick(60);
    expect(sent.filter((s) => s.payload === ALERT).map((s) => s.room)).toEqual(['therapist:9']);
    expect(lateCopies(sent).map((s) => s.room)).toEqual(['admin-broadcast']);
    expect(integrity.noteIntegrityEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'organization_lookup_failed',
        detail: expect.objectContaining({ full_delivered: false, outcome: 'irb_study_fallback' }),
      }),
    );
  });

  it('resolves only on a late attempt: the caller was not kept waiting for it', async () => {
    setBroadcastTimingForTest({ criticalRetryDelaysMs: [0, 0], orgUnknownFollowUpDelaysMs: [40], criticalWaitMs: 50 });
    const { io, sent } = makeIo();
    mocks.getSessionAccessInfo
      .mockRejectedValueOnce(new Error('db down'))
      .mockRejectedValueOnce(new Error('db down'))
      .mockRejectedValueOnce(new Error('db down'))
      .mockResolvedValue({ status: 'active', user_id: 77, session_type: 'voice' });

    await broadcastAdminEventForSession(io, 'session:crisis-detected', ALERT, 'sess-x');
    expect(sent.map((s) => s.room)).toEqual(EVERY_RESEARCHER); // returned with the follow-up still owed
    await tick(120);
    const late = lateCopies(sent);
    expect(late.map((s) => s.room)).toEqual(['researchers:org:5', 'therapist:9']);
    // How old the event was when the full copy went out, by the server's clock.
    expect((late[0].payload.feed_delivery as { ageMs: number }).ageMs).toBeGreaterThanOrEqual(30);
  });

  it("the participant's organization lookup fails, then recovers: the same, and the care team is not held up", async () => {
    const { io, sent } = makeIo();
    mocks.getUserOrgScope
      .mockRejectedValueOnce(new Error('pool exhausted'))
      .mockRejectedValueOnce(new Error('pool exhausted'))
      .mockResolvedValue({ organization_id: 5, is_sandbox: false });

    await broadcastAdminEventForSession(io, 'session:crisis-detected', ALERT, 'sess-x');
    await tick(60);

    expect(sent.slice(0, 3).map((s) => s.room)).toEqual(EVERY_RESEARCHER);
    for (const s of sent.slice(0, 3)) expect(s.payload.redaction_withheld).toBeDefined();
    // The care team was sent the event when it happened (the payload itself);
    // the owning organization gets the late copy.
    expect(sent.filter((s) => s.payload === ALERT).map((s) => s.room)).toEqual(['therapist:9']);
    expect(lateCopies(sent).map((s) => s.room)).toEqual(['researchers:org:5']);
    expect(integrity.noteIntegrityEvent).toHaveBeenCalledWith({
      sessionId: 'sess-x',
      kind: 'org_unknown_broadcast',
      reason: 'organization_lookup_failed',
      detail: expect.objectContaining({ event: 'session:crisis-detected', full_delivered: true, outcome: 'delivered' }),
    });
  });

  it('an ordinary event is still sent to no researcher, and nothing is recorded', async () => {
    const { io, sent } = makeIo();
    mocks.getSessionAccessInfo.mockRejectedValue(new Error('db down'));
    await broadcastAdminEventForSession(io, 'sideband:transcript', { delta: 'words' }, 'sess-x');
    await tick();
    expect(sent).toEqual([]);
    expect(integrity.noteIntegrityEvent).not.toHaveBeenCalled();
  });

  it('a researcher whose own organization is unresolved gets the minimal payload of a known-organization alert', async () => {
    const { io, sent } = makeIo();
    await broadcastAdminEventForSession(io, 'session:crisis-detected', ALERT, 'sess-x');
    const unscoped = sent.find((s) => s.room === 'researchers:unscoped')!;
    // It is the VIEWER's organization that is unknown: no alert id, nothing follows.
    expect(unscoped.payload.redaction_withheld).toEqual({
      fields: ['factors', 'message', 'username'],
      reason: 'viewer_organization_unknown',
    });
    expect(unscoped.payload.message).toBe(
      `HIGH risk detected (score: 90) [${STAFF_FEED_WITHHELD_LABELS.viewer_organization_unknown}]`,
    );
    expect(unscoped.payload).not.toHaveProperty('factors');
    expect(unscoped.payload).not.toHaveProperty('username');
  });
});

// The review finding this closes: the minimal payload replaced `message` with
// one fixed "details withheld" line, so during a database outage every
// researcher saw that where main showed "NOT RECORDED ... enter it by hand".
describe('the minimal alert keeps what happened and what to do', () => {
  async function minimalOf(event: string, payload: Record<string, unknown>) {
    const { io, sent } = makeIo();
    mocks.getSessionAccessInfo.mockRejectedValue(new Error('db down'));
    setBroadcastTimingForTest({ criticalRetryDelaysMs: [], orgUnknownFollowUpDelaysMs: [], criticalWaitMs: 50 });
    await broadcastAdminEventForSession(io, event, payload, 'sess-x');
    await tick();
    return { minimal: sent[0].payload, sent };
  }

  it('a crisis record that could not be written: NOT RECORDED, enter it by hand', async () => {
    const full = {
      sessionId: 'sess-x',
      outcome: 'unrecorded',
      kind: null,
      level: null,
      riskScore: null,
      message:
        'NOT RECORDED: the page record for this session could not be saved after 4 attempts (database unavailable). ' +
        'High risk page for jdoe. It is missing from the study record and the IRB counts: enter it by hand.',
      at: new Date('2026-12-22T10:00:00Z'),
    };
    const { minimal, sent } = await minimalOf('session:page-decision', full);
    expect(minimal).toMatchObject({ sessionId: 'sess-x', outcome: 'unrecorded', at: full.at });
    expect(String(minimal.message)).toMatch(/^NOT RECORDED: a crisis record for this session could not be saved/);
    expect(String(minimal.message)).toContain('enter it by hand');
    expect(String(minimal.message)).not.toContain('jdoe');
    // Never resolved: the study team still receives the event's own text.
    const late = lateCopies(sent, full);
    expect(late.map((s) => s.room)).toEqual(['admin-broadcast']);
    expect(late[0].payload.message).toBe(full.message);
  });

  it.each([
    ['paged', /^On-call page SENT \(risk, level high, score 91\)/],
    ['not_delivered', /^On-call page NOT DELIVERED: on-call has NOT been told\. Contact the on-call now\./],
    ['folded', /^No new page sent: folded into an earlier page for the same participant/],
    ['no_page', /^On-call NOT paged \(recorded only\)\. Review the session\./],
    ['sandbox', /^No page sent: sandbox session/],
    ['some_new_outcome', /^Paging decision: some_new_outcome\. Review the session\./],
  ])('a paging decision, outcome %s', async (outcome, line) => {
    const { minimal } = await minimalOf('session:page-decision', {
      sessionId: 'sess-x',
      outcome,
      kind: 'risk',
      level: 'high',
      riskScore: 91,
      foldedIntoSessionId: 'sess-earlier',
      foldedIntoActionId: 12,
      message: 'High risk: jdoe said they would end it tonight',
      at: new Date(),
    });
    expect(minimal).toMatchObject({
      outcome,
      kind: 'risk',
      level: 'high',
      riskScore: 91,
      foldedIntoSessionId: 'sess-earlier',
      foldedIntoActionId: 12,
    });
    expect(String(minimal.message)).toMatch(line);
    expect(String(minimal.message)).not.toContain('jdoe');
    expect((minimal.redaction_withheld as { fields: string[] }).fields).toEqual(['message']);
  });

  it('a value under a kept key is still dropped when it is not a code (a sentence never passes)', async () => {
    const { minimal } = await minimalOf('session:page-decision', {
      sessionId: 'sess-x',
      outcome: 'jdoe said they would end it',
      kind: 'risk',
      message: 'x',
    });
    expect(minimal).not.toHaveProperty('outcome');
    expect(String(minimal.message)).toMatch(/^Paging decision: outcome not stated/);
    expect(JSON.stringify(minimal)).not.toContain('jdoe');
  });
});

describe('an unconfirmed alert about a sandbox account is withdrawn', () => {
  it('stale "sandbox" entry, slow lookup, then the lookup says sandbox: retraction to every researcher, recorded as not delivered', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    mocks.getUserOrgScope.mockResolvedValue({ organization_id: 9, is_sandbox: true });
    mocks.getSessionAccessInfo.mockResolvedValue({ status: 'active', user_id: 88, session_type: 'voice' });
    await broadcastAdminEventForSession(makeIo().io, 'session:activity', {}, 'sess-x');
    vi.setSystemTime(Date.now() + 31_000);
    // The confirming lookup is slower than the short wait, then answers "sandbox".
    let answer: (row: { organization_id: number; is_sandbox: boolean }) => void = () => undefined;
    mocks.getUserOrgScope.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    mocks.getUserOrgScope.mockResolvedValue({ organization_id: 9, is_sandbox: true });

    const { io, sent } = makeIo();
    await broadcastAdminEventForSession(io, 'session:crisis-detected', ALERT, 'sess-x');
    const minimal = sent.filter((s) => s.event === 'session:crisis-detected' && s.payload.redaction_withheld);
    expect(minimal.map((s) => s.room)).toEqual(EVERY_RESEARCHER);
    expect(String(minimal[0].payload.message)).toContain('UNCONFIRMED');
    const { alertId } = minimal[0].payload.redaction_withheld as { alertId: string };

    answer({ organization_id: 9, is_sandbox: true });
    await tick(40);

    const retractions = sent.filter((s) => s.event === 'staff:alert-retracted');
    expect(retractions.map((s) => s.room)).toEqual(EVERY_RESEARCHER);
    for (const r of retractions) {
      expect(r.payload).toEqual({
        alertId,
        event: 'session:crisis-detected',
        sessionId: 'sess-x',
        reason: 'sandbox_account',
        at: expect.any(String),
      });
    }
    // No researcher was sent the full event; the care team was, as always.
    expect(lateCopies(sent)).toEqual([]);
    expect(sent.filter((s) => s.payload === ALERT).map((s) => s.room)).toEqual(['therapist:9']);
    expect(integrity.noteIntegrityEvent).toHaveBeenCalledTimes(1);
    expect(integrity.noteIntegrityEvent).toHaveBeenCalledWith({
      sessionId: 'sess-x',
      kind: 'org_unknown_broadcast',
      reason: 'sandbox_status_unconfirmed',
      detail: {
        event: 'session:crisis-detected',
        alert_id: alertId,
        full_delivered: false,
        outcome: 'sandbox_retracted',
      },
    });
  });

  it('the session lookup failed and the owner turns out to be a sandbox account: withdrawn too', async () => {
    mocks.getSessionAccessInfo
      .mockRejectedValueOnce(new Error('db down'))
      .mockResolvedValue({ status: 'active', user_id: 88, session_type: 'voice' });
    mocks.getUserOrgScope.mockResolvedValue({ organization_id: 9, is_sandbox: true });
    const { io, sent } = makeIo();
    await broadcastAdminEventForSession(io, 'session:crisis-detected', ALERT, 'sess-x');
    await tick();
    expect(sent.filter((s) => s.event === 'staff:alert-retracted').map((s) => s.room)).toEqual(EVERY_RESEARCHER);
    expect(integrity.noteIntegrityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ detail: expect.objectContaining({ outcome: 'sandbox_retracted' }) }),
    );
  });
});

describe('a cached "sandbox" answer never suppresses a safety-critical event on its own', () => {
  async function warmAsSandbox(): Promise<void> {
    vi.useFakeTimers({ toFake: ['Date'] });
    mocks.getUserOrgScope.mockResolvedValue({ organization_id: 9, is_sandbox: true });
    await broadcastAdminEvent(makeIo().io, 'session:activity', {}, 88);
  }

  it('read just now: a current answer, the alert is not sent to researchers (a sandbox account is not a participant)', async () => {
    await warmAsSandbox();
    const { io, rooms } = makeIo();
    await broadcastAdminEvent(io, 'session:crisis-detected', ALERT, 88);
    expect(rooms()).toEqual(['therapist:9']);
    expect(mocks.getUserOrgScope).toHaveBeenCalledTimes(1);
  });

  it('older than the reuse window and confirmed by the lookup: not sent, as before', async () => {
    await warmAsSandbox();
    vi.setSystemTime(Date.now() + 31_000);
    const { io, rooms } = makeIo();
    await broadcastAdminEvent(io, 'session:crisis-detected', ALERT, 88);
    expect(rooms()).toEqual(['therapist:9']);
    expect(mocks.getUserOrgScope).toHaveBeenCalledTimes(2);
  });

  it('older than the reuse window and the lookup FAILS: sent to every organization, minimal (main suppressed it)', async () => {
    await warmAsSandbox();
    vi.setSystemTime(Date.now() + 31_000);
    mocks.getUserOrgScope.mockRejectedValue(new Error('pool exhausted'));
    const { io, sent } = makeIo();
    await broadcastAdminEvent(io, 'session:crisis-detected', ALERT, 88);
    expect(sent.slice(0, 3).map((s) => s.room)).toEqual(EVERY_RESEARCHER);
    expect(sent[0].payload.redaction_withheld).toMatchObject({ reason: 'organization_unknown' });
  });

  it('older than the reuse window and the lookup HANGS: sent within the short wait', async () => {
    await warmAsSandbox();
    vi.setSystemTime(Date.now() + 31_000);
    mocks.getUserOrgScope.mockImplementation(() => new Promise(() => undefined));
    mocks.getTherapistIdsForClient.mockResolvedValue([]);
    const { io, rooms } = makeIo();
    const started = performance.now();
    await broadcastAdminEvent(io, 'session:crisis-detected', ALERT, 88);
    expect(performance.now() - started).toBeLessThan(500);
    expect(rooms()).toEqual(EVERY_RESEARCHER);
  });

  it('the account turned out not to be sandbox: the alert goes to its organization', async () => {
    await warmAsSandbox();
    vi.setSystemTime(Date.now() + 31_000);
    mocks.getUserOrgScope.mockResolvedValue({ organization_id: 5, is_sandbox: false });
    const { io, sent } = makeIo();
    await broadcastAdminEvent(io, 'session:crisis-detected', ALERT, 88);
    expect(sent[0]).toMatchObject({ room: 'researchers:org:5' });
    expect(sent[0].payload).toBe(ALERT);
  });

  it('for an ordinary event the answer has a maximum age: past it the participant is looked up again, one query per back-off', async () => {
    setBroadcastTimingForTest({ backoffMs: 2000, criticalRetryDelaysMs: [0, 0], orgUnknownFollowUpDelaysMs: [] });
    await warmAsSandbox();
    mocks.getUserOrgScope.mockRejectedValue(new Error('pool exhausted'));
    mocks.getTherapistIdsForClient.mockResolvedValue([]);

    // Inside the maximum age the cached answer stands and nothing waits.
    vi.setSystemTime(Date.now() + USER_SCOPE_MAX_AGE_MS - 5_000);
    const within = makeIo();
    await broadcastAdminEvent(within.io, 'session:activity', {}, 88);
    expect(within.rooms()).toEqual([]);

    // Past it the reading is not an answer: unknown while the lookup fails
    // (an ordinary event still reaches no researcher; nothing is suppressed
    // on the strength of the old reading).
    vi.setSystemTime(Date.now() + 10_000);
    const calls = mocks.getUserOrgScope.mock.calls.length;
    const past = makeIo();
    for (let i = 0; i < 5; i++) await broadcastAdminEvent(past.io, 'session:activity', {}, 88);
    expect(past.rooms()).toEqual([]);
    expect(mocks.getUserOrgScope.mock.calls.length - calls).toBe(1);
    expect(logMock.warn).toHaveBeenCalledWith(expect.stringMatching(/no resolvable organization/));
  });

  it('a known ORGANIZATION is kept while lookups fail, however old: it can only route to the owner and suppresses nothing', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await broadcastAdminEvent(makeIo().io, 'session:activity', {}, 77);
    vi.setSystemTime(Date.now() + 3_600_000);
    mocks.getUserOrgScope.mockRejectedValue(new Error('pool exhausted'));
    const { io, sent } = makeIo();
    await broadcastAdminEvent(io, 'session:crisis-detected', ALERT, 77);
    expect(sent[0]).toMatchObject({ room: 'researchers:org:5' });
    expect(sent[0].payload).toBe(ALERT);
  });
});

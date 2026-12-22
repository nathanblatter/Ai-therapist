// mayAccessSession: who may act on a therapy session through the PARTICIPANT
// routes (chat, sessions, logs, the Grok upgrade, hand-off transcript
// seeding). Before ai-therapist-498 any therapist or researcher passed for
// any session; now a member of staff who does not own the session passes
// only under the admin side's organization / caseload rule.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request } from 'express';

const logMock = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('./logger.js', () => ({ createLogger: () => logMock }));

const db = vi.hoisted(() => ({
  isAssigned: vi.fn(),
  getOrganizationIdForUser: vi.fn(),
  getIrbStudyOrgId: vi.fn(),
}));
vi.mock('../db/index.js', () => db);

import { mayAccessSession, isAdminRole, recordSessionOwnership } from './sessionOwnership.js';

const IRB_ORG = 1;
const PRACTICE_ORG = 5;
const SID = 'sess_under_test';

/** userId -> organization, for owners whose row did not carry it. */
const ORG_OF: Record<number, number | null> = { 42: IRB_ORG, 77: PRACTICE_ORG, 99: null };

interface Caller {
  userId?: number;
  userRole?: string;
  orgId?: number;
  ownedSessions?: string[];
}
function reqOf(caller: Caller | null): Request {
  return { session: caller === null ? undefined : { ...caller } } as unknown as Request;
}

const RESEARCHER_IRB: Caller = { userId: 3, userRole: 'researcher', orgId: IRB_ORG };
const RESEARCHER_PRACTICE: Caller = { userId: 4, userRole: 'researcher', orgId: PRACTICE_ORG };
const THERAPIST: Caller = { userId: 7, userRole: 'therapist', orgId: IRB_ORG };
const CASEWORKER: Caller = { userId: 21, userRole: 'caseworker', orgId: IRB_ORG };
const PARTICIPANT: Caller = { userId: 42, userRole: 'participant', orgId: IRB_ORG };

beforeEach(() => {
  vi.clearAllMocks();
  db.getIrbStudyOrgId.mockResolvedValue(IRB_ORG);
  db.getOrganizationIdForUser.mockImplementation(async (userId: number) => ORG_OF[userId] ?? null);
  // Therapist 7 has participant 42 on caseload, nobody else.
  db.isAssigned.mockImplementation(async (memberId: number, clientId: number) => memberId === 7 && clientId === 42);
});

describe('owners', () => {
  it('the cookie owner passes without any lookup (anonymous participant)', async () => {
    await expect(mayAccessSession(reqOf({ ownedSessions: [SID] }), { user_id: null }, SID)).resolves.toBe(true);
    expect(db.isAssigned).not.toHaveBeenCalled();
    expect(db.getOrganizationIdForUser).not.toHaveBeenCalled();
  });

  it('the logged-in owner passes by user_id; another participant does not', async () => {
    await expect(mayAccessSession(reqOf(PARTICIPANT), { user_id: 42 }, SID)).resolves.toBe(true);
    await expect(mayAccessSession(reqOf({ ...PARTICIPANT, userId: 43 }), { user_id: 42 }, SID)).resolves.toBe(false);
    expect(db.isAssigned).not.toHaveBeenCalled();
  });

  it('a participant never passes for an anonymous session they do not hold the cookie for', async () => {
    await expect(mayAccessSession(reqOf(PARTICIPANT), { user_id: null }, SID)).resolves.toBe(false);
  });

  it('a request with no session at all is denied', async () => {
    await expect(mayAccessSession(reqOf(null), { user_id: 42 }, SID)).resolves.toBe(false);
    await expect(mayAccessSession(reqOf({}), { user_id: null }, SID)).resolves.toBe(false);
  });

  it('staff who started the session themselves pass as its owner, whatever the organization rule says', async () => {
    // A therapist trying the product: their own session, no caseload edge.
    await expect(mayAccessSession(reqOf(THERAPIST), { user_id: 7 }, SID)).resolves.toBe(true);
    await expect(
      mayAccessSession(reqOf({ ...RESEARCHER_PRACTICE, ownedSessions: [SID] }), { user_id: null }, SID),
    ).resolves.toBe(true);
  });
});

describe('staff who do not own the session: the admin organization / caseload rule', () => {
  // [caller, session row, allowed]
  const matrix: Array<
    [string, Caller, { user_id: number | string | null; owner_organization_id?: number | null }, boolean]
  > = [
    [
      'researcher, same organization (joined row)',
      RESEARCHER_IRB,
      { user_id: 42, owner_organization_id: IRB_ORG },
      true,
    ],
    ['researcher, same organization (looked up)', RESEARCHER_IRB, { user_id: 42 }, true],
    ['researcher, same organization, string user_id', RESEARCHER_IRB, { user_id: '42' }, true],
    [
      'researcher, other organization (joined row)',
      RESEARCHER_IRB,
      { user_id: 77, owner_organization_id: PRACTICE_ORG },
      false,
    ],
    ['researcher, other organization (looked up)', RESEARCHER_IRB, { user_id: 77 }, false],
    [
      'practice researcher, irb-study participant',
      RESEARCHER_PRACTICE,
      { user_id: 42, owner_organization_id: IRB_ORG },
      false,
    ],
    ['practice researcher, own participant', RESEARCHER_PRACTICE, { user_id: 77 }, true],
    ['irb-study researcher, anonymous session (IRB-study custody)', RESEARCHER_IRB, { user_id: null }, true],
    ['practice researcher, anonymous session', RESEARCHER_PRACTICE, { user_id: null }, false],
    [
      'researcher, owner with no organization (joined row says null)',
      RESEARCHER_IRB,
      { user_id: 99, owner_organization_id: null },
      false,
    ],
    ['researcher, owner with no organization (looked up)', RESEARCHER_IRB, { user_id: 99 }, false],
    ['researcher, owner id is not a number', RESEARCHER_IRB, { user_id: 'abc' }, false],
    ['therapist, client on caseload', THERAPIST, { user_id: 42 }, true],
    [
      'therapist, same organization but NOT on caseload',
      THERAPIST,
      { user_id: 43, owner_organization_id: IRB_ORG },
      false,
    ],
    ['therapist, other organization', THERAPIST, { user_id: 77, owner_organization_id: PRACTICE_ORG }, false],
    ['therapist, anonymous session', THERAPIST, { user_id: null }, false],
    ['caseworker, client on their caseload (not a full-tier role here)', CASEWORKER, { user_id: 42 }, false],
    ['caseworker, anonymous session', CASEWORKER, { user_id: null }, false],
    ['participant, somebody else', PARTICIPANT, { user_id: 77 }, false],
    ['demo account, somebody else', { userId: 60, userRole: 'demo', orgId: IRB_ORG }, { user_id: 42 }, false],
  ];

  it.each(matrix)('%s', async (_label, caller, row, allowed) => {
    await expect(mayAccessSession(reqOf(caller), row, SID)).resolves.toBe(allowed);
  });

  it('a researcher whose own organization is not on the session yet is resolved by lookup, then judged the same way', async () => {
    ORG_OF[3] = IRB_ORG;
    const caller = { userId: 3, userRole: 'researcher' };
    await expect(mayAccessSession(reqOf(caller), { user_id: 42, owner_organization_id: IRB_ORG }, SID)).resolves.toBe(
      true,
    );
    await expect(
      mayAccessSession(reqOf(caller), { user_id: 77, owner_organization_id: PRACTICE_ORG }, SID),
    ).resolves.toBe(false);
    delete ORG_OF[3];
  });
});

describe('a lookup error denies', () => {
  it('researcher: the owner organization lookup throws', async () => {
    db.getOrganizationIdForUser.mockRejectedValue(new Error('db down'));
    await expect(mayAccessSession(reqOf(RESEARCHER_IRB), { user_id: 42 }, SID)).resolves.toBe(false);
    expect(logMock.error).toHaveBeenCalled();
  });

  it("researcher: the caller's own organization lookup throws", async () => {
    db.getOrganizationIdForUser.mockRejectedValue(new Error('db down'));
    await expect(
      mayAccessSession(
        reqOf({ userId: 3, userRole: 'researcher' }),
        { user_id: 42, owner_organization_id: IRB_ORG },
        SID,
      ),
    ).resolves.toBe(false);
  });

  it('researcher: the irb-study lookup throws (anonymous session)', async () => {
    db.getIrbStudyOrgId.mockRejectedValue(new Error('db down'));
    await expect(mayAccessSession(reqOf(RESEARCHER_IRB), { user_id: null }, SID)).resolves.toBe(false);
  });

  it('researcher: the irb-study organization does not exist (anonymous session)', async () => {
    db.getIrbStudyOrgId.mockResolvedValue(null);
    await expect(mayAccessSession(reqOf(RESEARCHER_IRB), { user_id: null }, SID)).resolves.toBe(false);
  });

  it('therapist: the caseload lookup throws', async () => {
    db.isAssigned.mockRejectedValue(new Error('db down'));
    await expect(mayAccessSession(reqOf(THERAPIST), { user_id: 42 }, SID)).resolves.toBe(false);
    expect(logMock.error).toHaveBeenCalled();
  });

  it('the owner still passes while every lookup is failing', async () => {
    db.isAssigned.mockRejectedValue(new Error('db down'));
    db.getOrganizationIdForUser.mockRejectedValue(new Error('db down'));
    await expect(mayAccessSession(reqOf(PARTICIPANT), { user_id: 42 }, SID)).resolves.toBe(true);
    await expect(mayAccessSession(reqOf({ ownedSessions: [SID] }), { user_id: null }, SID)).resolves.toBe(true);
  });
});

describe('a single-organization deployment', () => {
  // Every account in the irb-study organization, as deployed today.
  it('a researcher still reaches every session: any participant, and anonymous ones', async () => {
    for (const row of [{ user_id: 42, owner_organization_id: IRB_ORG }, { user_id: 42 }, { user_id: null }]) {
      await expect(mayAccessSession(reqOf(RESEARCHER_IRB), row, SID)).resolves.toBe(true);
    }
  });

  it('a therapist now reaches their caseload only (the rule the admin side already applied)', async () => {
    await expect(
      mayAccessSession(reqOf(THERAPIST), { user_id: 42, owner_organization_id: IRB_ORG }, SID),
    ).resolves.toBe(true);
    await expect(
      mayAccessSession(reqOf(THERAPIST), { user_id: 43, owner_organization_id: IRB_ORG }, SID),
    ).resolves.toBe(false);
  });
});

describe('helpers', () => {
  it('isAdminRole: therapist and researcher only', () => {
    expect(isAdminRole('therapist')).toBe(true);
    expect(isAdminRole('researcher')).toBe(true);
    for (const role of ['caseworker', 'participant', 'demo', undefined, null]) expect(isAdminRole(role)).toBe(false);
  });

  it('recordSessionOwnership appends once and caps the list at 20', () => {
    const req = reqOf({});
    for (let i = 0; i < 25; i++) recordSessionOwnership(req, `s${i}`);
    recordSessionOwnership(req, 's24');
    expect(req.session.ownedSessions).toHaveLength(20);
    expect(req.session.ownedSessions?.at(-1)).toBe('s24');
    expect(req.session.ownedSessions?.[0]).toBe('s5');
  });
});

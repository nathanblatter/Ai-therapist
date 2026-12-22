// Contract tests for orgIdFor (red-team round 3, finding 1): null ONLY for
// unauthenticated callers; legacy null-org users resolve to the irb-study
// default; a failed lookup THROWS instead of failing open to "unscoped".
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request } from 'express';

const mocks = vi.hoisted(() => ({
  getOrganizationIdForUser: vi.fn(),
  getIrbStudyOrgId: vi.fn(),
  getUserOrgScope: vi.fn(),
  logDataAccess: vi.fn(),
}));

vi.mock('../db/index.js', () => ({
  getOrganizationIdForUser: mocks.getOrganizationIdForUser,
  getIrbStudyOrgId: mocks.getIrbStudyOrgId,
  getUserOrgScope: mocks.getUserOrgScope,
  logDataAccess: mocks.logDataAccess,
}));

import { orgIdFor, AccountGoneError, isAccountGone, _resetOrgFallbackNotesForTests } from './org.js';

function reqWith(session: Record<string, unknown> | undefined): Request {
  return { session } as unknown as Request;
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.logDataAccess.mockResolvedValue(undefined);
  _resetOrgFallbackNotesForTests();
});

describe('orgIdFor', () => {
  it('returns null only for unauthenticated sessions, without any lookup', async () => {
    await expect(orgIdFor(reqWith(undefined))).resolves.toBeNull();
    await expect(orgIdFor(reqWith({}))).resolves.toBeNull();
    expect(mocks.getOrganizationIdForUser).not.toHaveBeenCalled();
  });

  it('short-circuits on a session-stamped orgId', async () => {
    await expect(orgIdFor(reqWith({ userId: 7, orgId: 3 }))).resolves.toBe(3);
    expect(mocks.getOrganizationIdForUser).not.toHaveBeenCalled();
  });

  it('resolves and writes back the org for pre-069 sessions', async () => {
    mocks.getOrganizationIdForUser.mockResolvedValue(5);
    const session: Record<string, unknown> = { userId: 7 };
    await expect(orgIdFor(reqWith(session))).resolves.toBe(5);
    expect(session.orgId).toBe(5);
    expect(mocks.getIrbStudyOrgId).not.toHaveBeenCalled();
  });

  // Harness audit row 12 (ii). "No organisation" used to mean two things and
  // both were served, and cached, as the study organisation.
  it('an account whose ROW IS GONE is refused: AccountGoneError (403), nothing cached, no fallback', async () => {
    mocks.getOrganizationIdForUser.mockResolvedValue(null);
    mocks.getUserOrgScope.mockResolvedValue(null);
    mocks.getIrbStudyOrgId.mockResolvedValue(1);
    const session: Record<string, unknown> = { userId: 7, userRole: 'researcher' };
    const err = await orgIdFor(reqWith(session)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AccountGoneError);
    expect(isAccountGone(err)).toBe(true);
    // What the error handler sends: a denial, never a 500, and no user id.
    expect((err as AccountGoneError).status).toBe(403);
    expect((err as AccountGoneError).message).toBe('Access denied');
    expect(session.orgId).toBeUndefined();
    expect(mocks.getIrbStudyOrgId).not.toHaveBeenCalled();
    expect(mocks.logDataAccess).not.toHaveBeenCalled();
  });

  it('a row with NO organisation is served as irb-study, audited, and NOT cached on the session', async () => {
    mocks.getOrganizationIdForUser.mockResolvedValue(null);
    mocks.getUserOrgScope.mockResolvedValue({ organization_id: null });
    mocks.getIrbStudyOrgId.mockResolvedValue(1);
    const session: Record<string, unknown> = { userId: 7, userRole: 'researcher' };
    await expect(orgIdFor(reqWith(session))).resolves.toBe(1);
    expect(session.orgId).toBeUndefined();
    expect(mocks.logDataAccess).toHaveBeenCalledTimes(1);
    expect(mocks.logDataAccess).toHaveBeenCalledWith({
      accessedBy: 7,
      role: 'researcher',
      action: 'organization_fallback',
      detail: { reason: 'no_organization_on_user_row', served_as_org: 1, slug: 'irb-study' },
    });
    // Not cached: the next request reads again (and is not audited twice
    // inside the interval).
    await expect(orgIdFor(reqWith(session))).resolves.toBe(1);
    expect(mocks.getOrganizationIdForUser).toHaveBeenCalledTimes(2);
    expect(mocks.logDataAccess).toHaveBeenCalledTimes(1);
    // An organisation set on the row afterwards takes effect at once.
    mocks.getOrganizationIdForUser.mockResolvedValue(4);
    await expect(orgIdFor(reqWith(session))).resolves.toBe(4);
    expect(session.orgId).toBe(4);
  });

  it('the organisation appearing between the two reads is used and cached', async () => {
    mocks.getOrganizationIdForUser.mockResolvedValue(null);
    mocks.getUserOrgScope.mockResolvedValue({ organization_id: 6 });
    const session: Record<string, unknown> = { userId: 7 };
    await expect(orgIdFor(reqWith(session))).resolves.toBe(6);
    expect(session.orgId).toBe(6);
    expect(mocks.logDataAccess).not.toHaveBeenCalled();
  });

  it('THROWS (not AccountGoneError) when the second read fails: a failed lookup is never "row gone"', async () => {
    mocks.getOrganizationIdForUser.mockResolvedValue(null);
    mocks.getUserOrgScope.mockRejectedValue(new Error('db down'));
    const session: Record<string, unknown> = { userId: 7 };
    const err = await orgIdFor(reqWith(session)).catch((e: unknown) => e);
    expect(isAccountGone(err)).toBe(false);
    expect((err as Error).message).toBe('db down');
    expect(session.orgId).toBeUndefined();
  });

  it('THROWS when the user lookup fails (never fails open to unscoped)', async () => {
    mocks.getOrganizationIdForUser.mockRejectedValue(new Error('db down'));
    await expect(orgIdFor(reqWith({ userId: 7 }))).rejects.toThrow('db down');
  });

  it('THROWS when neither the user org nor the irb-study org resolves', async () => {
    mocks.getOrganizationIdForUser.mockResolvedValue(null);
    mocks.getUserOrgScope.mockResolvedValue({ organization_id: null });
    mocks.getIrbStudyOrgId.mockResolvedValue(null);
    const session: Record<string, unknown> = { userId: 7 };
    await expect(orgIdFor(reqWith(session))).rejects.toThrow(/Could not resolve an organization/);
    expect(session.orgId).toBeUndefined();
    expect(mocks.logDataAccess).not.toHaveBeenCalled();
  });
});

// Caseload-RBAC scoping coverage for getAllUsers (ai-therapist-119): when a
// therapist scope is set, the roster is caseload participants plus the
// caller's own row; unscoped (researchers) is exactly today's query.
import { describe, it, expect, beforeEach, vi } from 'vitest';

const { queryMock } = vi.hoisted(() => ({ queryMock: vi.fn() }));
vi.mock('../config/db.js', () => ({
  pool: { query: queryMock, connect: vi.fn(), on: vi.fn() },
}));

import {
  getAllUsers,
  createUser,
  updateUser,
  getOrgResearcherIds,
  ResearchOrgCaseworkerError,
  ReservedUsernameError,
} from './users.queries.js';

beforeEach(() => {
  queryMock.mockReset().mockResolvedValue({ rows: [] });
});

describe('getAllUsers caseload scoping', () => {
  it("unscoped (undefined) issues today's SQL: no WHERE, no therapist_clients", async () => {
    await getAllUsers();
    const [sql, params] = queryMock.mock.calls[0];
    expect(sql).toBe(
      'SELECT userid, username, role, email, preferred_voice, preferred_language, mfa_enabled, mfa_enabled_at, risk_context_share_enabled, memory_enabled, created_at, updated_at FROM users ORDER BY created_at DESC',
    );
    expect(params).toEqual([]);
  });

  it('null scope behaves identically to undefined (researcher path)', async () => {
    await getAllUsers(null);
    const [sqlNull, paramsNull] = queryMock.mock.calls[0];
    await getAllUsers();
    const [sqlUndef, paramsUndef] = queryMock.mock.calls[1];
    expect(sqlNull).toBe(sqlUndef);
    expect(paramsNull).toEqual(paramsUndef);
  });

  it("scoped restricts to caseload clients OR the caller's own row via $1", async () => {
    await getAllUsers(7);
    const [sql, params] = queryMock.mock.calls[0];
    expect(sql).toContain(
      'WHERE (userid = $1 OR EXISTS (SELECT 1 FROM therapist_clients tc WHERE tc.therapist_id = $1 AND tc.client_id = userid))',
    );
    expect(sql).toContain('ORDER BY created_at DESC');
    expect(params).toEqual([7]);
  });
});

describe('createUser research-org caseworker invariant', () => {
  it('throws ResearchOrgCaseworkerError when the target org kind is research', async () => {
    queryMock.mockReset().mockResolvedValueOnce({ rows: [{ kind: 'research' }] });
    await expect(createUser('cw1', 'twelvechars!', 'caseworker')).rejects.toBeInstanceOf(ResearchOrgCaseworkerError);
    // Fails closed before the INSERT.
    expect(queryMock).toHaveBeenCalledTimes(1);
  });

  it('fails closed when the org cannot be resolved at all', async () => {
    queryMock.mockReset().mockResolvedValueOnce({ rows: [] });
    await expect(createUser('cw1', 'twelvechars!', 'caseworker', { orgId: 999 })).rejects.toBeInstanceOf(
      ResearchOrgCaseworkerError,
    );
  });

  it('creates a caseworker in a non-research org', async () => {
    queryMock
      .mockReset()
      .mockResolvedValueOnce({ rows: [{ kind: 'practice' }] })
      .mockResolvedValueOnce({
        rows: [{ userid: 9, username: 'cw1', role: 'caseworker', organization_id: 2, is_sandbox: false }],
      });
    const user = await createUser('cw1', 'twelvechars!', 'caseworker', { orgId: 2 });
    expect(user.userid).toBe(9);
    expect(queryMock).toHaveBeenCalledTimes(2);
    expect(queryMock.mock.calls[1][0]).toMatch(/INSERT INTO users/);
  });

  it('does not run the org-kind check for non-caseworker roles', async () => {
    queryMock.mockReset().mockResolvedValueOnce({
      rows: [{ userid: 10, username: 'p1', role: 'participant', organization_id: 1, is_sandbox: false }],
    });
    await createUser('p1', 'twelvechars!', 'participant');
    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(queryMock.mock.calls[0][0]).toMatch(/INSERT INTO users/);
  });
});

describe('getOrgResearcherIds', () => {
  it('is scoped to one organization and leaves sandbox accounts out', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ userid: '90' }, { userid: 91 }] });
    await expect(getOrgResearcherIds(5)).resolves.toEqual([90, 91]);
    const [sql, params] = queryMock.mock.calls[0];
    expect(sql).toContain(`role = 'researcher' AND organization_id = $1 AND is_sandbox = FALSE`);
    expect(params).toEqual([5]);
  });
});

// Harness audit row 22: db/paging.queries harnessSessionSql classes every
// session of an account named `redteam_...` as harness output (never paged,
// never re-scored, left out of the integrity filters and the dataset export).
// Nothing stopped a real participant from registering under that prefix.
describe('the red-team harness username prefix is reserved', () => {
  it.each(['redteam_x', 'redteam_participant', 'RedTeam_Anna', ' redteam_x '])(
    'createUser refuses %j before anything is read or written, as a taken name',
    async (username) => {
      const err = await createUser(username, 'twelvechars!', 'participant').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ReservedUsernameError);
      // The message every sign-up route already maps to 409 "Username already
      // exists": no new status, no new wording, nothing about the harness.
      expect((err as Error).message).toBe('Username already exists');
      expect(queryMock).not.toHaveBeenCalled();
    },
  );

  it.each(['participant', 'therapist', 'researcher', 'caseworker'])('whatever the role (%s)', async (role) => {
    await expect(createUser('redteam_staff', 'twelvechars!', role, { orgId: 5 })).rejects.toBeInstanceOf(
      ReservedUsernameError,
    );
    expect(queryMock).not.toHaveBeenCalled();
  });

  it('a name that only contains the word is not reserved', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ userid: 9, username: 'my_redteam_fan', role: 'participant' }] });
    await expect(createUser('my_redteam_fan', 'twelvechars!', 'participant')).resolves.toMatchObject({ userid: 9 });
  });

  it('updateUser refuses a RENAME into the prefix, and writes nothing', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ username: 'alice' }] });
    await expect(updateUser(9, { username: 'redteam_alice' })).rejects.toBeInstanceOf(ReservedUsernameError);
    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(String(queryMock.mock.calls[0][0])).toContain('SELECT username FROM users');
  });

  it('a harness account keeps its name through an update that repeats it', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ username: 'redteam_participant' }] })
      .mockResolvedValueOnce({ rows: [{ userid: 9, username: 'redteam_participant', role: 'participant' }] });
    await expect(updateUser(9, { username: 'redteam_participant', role: 'participant' })).resolves.toMatchObject({
      userid: 9,
    });
    expect(String(queryMock.mock.calls[1][0])).toContain('UPDATE users');
  });

  it('an update that does not touch the name reads nothing extra', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ userid: 9, username: 'alice', role: 'therapist' }] });
    await updateUser(9, { role: 'therapist' });
    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(String(queryMock.mock.calls[0][0])).toContain('UPDATE users');
  });
});

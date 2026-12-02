// Account lifecycle against the sign-in provider (auth-service-33 Squawk,
// ai-therapist-396 Cognito): which provider is written, in what order, and
// what a provider failure leaves behind. The db, both providers and the pool
// admin client are mocked: no database, no network.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const db = vi.hoisted(() => ({
  createUser: vi.fn(),
  updateUser: vi.fn(),
  deleteUser: vi.fn(),
  getUserById: vi.fn(),
  setSquawkUserId: vi.fn(),
  getSquawkUserId: vi.fn(),
  setCognitoSub: vi.fn(),
  replaceCognitoSub: vi.fn(),
  getCognitoPasskeyEnrolledAt: vi.fn(),
  setCognitoPasskeyEnrolledAt: vi.fn(),
  getUserByUsernameForCognito: vi.fn(),
  deleteSessionsForUser: vi.fn(),
  activeSessionIdsForUser: vi.fn(),
}));
vi.mock('../db/index.js', () => db);

const lifecycle = vi.hoisted(() => ({ serverEndSession: vi.fn() }));
vi.mock('./sessionLifecycle.service.js', () => lifecycle);

const squawk = vi.hoisted(() => {
  class SquawkError extends Error {
    constructor(
      public readonly status: number,
      public readonly code: string,
    ) {
      super(`squawk ${status} ${code}`);
    }
  }
  return {
    SquawkError,
    enabled: vi.fn(() => false),
    createPasswordUser: vi.fn(),
    setPassword: vi.fn(),
    setRole: vi.fn(),
    deleteUser: vi.fn(),
  };
});
vi.mock('./squawk.service.js', () => squawk);

const cognito = vi.hoisted(() => ({ enabled: vi.fn(() => false) }));
vi.mock('./cognito.service.js', () => cognito);

const pool = vi.hoisted(() => {
  class CognitoAdminError extends Error {
    constructor(
      public readonly code: string,
      public readonly operation = 'Op',
      public readonly awsName = 'SomeException',
    ) {
      super(`cognito ${operation} ${awsName}`);
      this.name = 'CognitoAdminError';
    }
  }
  return {
    CognitoAdminError,
    createUser: vi.fn(),
    setPassword: vi.fn(),
    setRole: vi.fn(),
    deleteUser: vi.fn(),
    getUserSub: vi.fn(),
    globalSignOut: vi.fn(),
  };
});
vi.mock('./cognitoAdmin.service.js', () => pool);

const email = vi.hoisted(() => ({ clearEmailIfIneligible: vi.fn() }));
vi.mock('./researcherEmail.service.js', () => email);

const {
  registerAccount,
  updateAccount,
  removeAccount,
  completePasskeyEnrolment,
  passwordSetResetsPasskey,
  PASSWORD_REJECTED_MESSAGE,
  NOT_IN_POOL_MESSAGE,
} = await import('./accounts.service.js');

const ROW = { userid: 7, username: 'p_one', role: 'participant' };

function expectNoPoolCalls(): void {
  expect(pool.createUser).not.toHaveBeenCalled();
  expect(pool.setPassword).not.toHaveBeenCalled();
  expect(pool.setRole).not.toHaveBeenCalled();
  expect(pool.deleteUser).not.toHaveBeenCalled();
}

function expectNoSquawkCalls(): void {
  expect(squawk.createPasswordUser).not.toHaveBeenCalled();
  expect(squawk.setPassword).not.toHaveBeenCalled();
  expect(squawk.setRole).not.toHaveBeenCalled();
  expect(squawk.deleteUser).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.resetAllMocks();
  cognito.enabled.mockReturnValue(false);
  squawk.enabled.mockReturnValue(false);
  db.createUser.mockResolvedValue({ ...ROW });
  db.updateUser.mockResolvedValue({ ...ROW });
  db.deleteUser.mockResolvedValue({ userid: 7, username: 'p_one' });
  db.getUserById.mockResolvedValue({ ...ROW });
  db.setCognitoSub.mockResolvedValue(undefined);
  db.replaceCognitoSub.mockResolvedValue(undefined);
  db.getCognitoPasskeyEnrolledAt.mockResolvedValue(null);
  db.setCognitoPasskeyEnrolledAt.mockResolvedValue(undefined);
  db.getUserByUsernameForCognito.mockResolvedValue(null);
  db.deleteSessionsForUser.mockResolvedValue(0);
  db.activeSessionIdsForUser.mockResolvedValue([]);
  lifecycle.serverEndSession.mockResolvedValue(true);
  pool.getUserSub.mockResolvedValue(null);
  pool.globalSignOut.mockResolvedValue(undefined);
  db.setSquawkUserId.mockResolvedValue(undefined);
  db.getSquawkUserId.mockResolvedValue(null);
  email.clearEmailIfIneligible.mockResolvedValue(undefined);
  pool.createUser.mockResolvedValue({ sub: 'sub-123' });
  pool.setPassword.mockResolvedValue(undefined);
  pool.setRole.mockResolvedValue(undefined);
  pool.deleteUser.mockResolvedValue(undefined);
});

describe('no provider configured', () => {
  it('only writes the local row', async () => {
    await expect(registerAccount('p_one', 'a long passphrase', 'participant')).resolves.toEqual(ROW);
    await updateAccount(7, { password: 'another passphrase', role: 'therapist', username: 'renamed' });
    await removeAccount(7);
    expect(db.createUser).toHaveBeenCalledWith('p_one', 'a long passphrase', 'participant');
    expect(db.updateUser).toHaveBeenCalledTimes(1);
    expect(db.deleteUser).toHaveBeenCalledTimes(1);
    // One read, for the role comparison that decides whether sessions end
    // (getUserById selects no provider column, so it is safe on a database
    // without migrations 106, 129 or 131). An update that sends no role reads nothing.
    expect(db.getUserById).toHaveBeenCalledTimes(1);
    db.getUserById.mockClear();
    await updateAccount(7, { password: 'another passphrase' });
    expect(db.getUserById).not.toHaveBeenCalled();
    // The Squawk link column does not exist on a legacy-mode database.
    expect(db.getSquawkUserId).not.toHaveBeenCalled();
    expectNoPoolCalls();
    expectNoSquawkCalls();
  });
});

describe('Cognito configured', () => {
  beforeEach(() => cognito.enabled.mockReturnValue(true));

  describe('registerAccount', () => {
    it('writes the row, then the pool user, then the subject', async () => {
      const order: string[] = [];
      db.createUser.mockImplementation(async () => {
        order.push('row');
        return { ...ROW };
      });
      pool.createUser.mockImplementation(async () => {
        order.push('pool');
        return { sub: 'sub-123' };
      });
      const user = await registerAccount('p_one', 'a long passphrase', 'participant', { orgId: 3 });
      expect(order).toEqual(['row', 'pool']);
      expect(db.createUser).toHaveBeenCalledWith('p_one', 'a long passphrase', 'participant', { orgId: 3 });
      expect(pool.createUser).toHaveBeenCalledWith('p_one', 'a long passphrase', 'participant');
      expect(db.setCognitoSub).toHaveBeenCalledWith(7, 'sub-123');
      expect(user).toEqual({ ...ROW, cognito_sub: 'sub-123' });
      expect(db.deleteUser).not.toHaveBeenCalled();
    });

    it('rolls the row back and says the username is taken when the pool has it', async () => {
      pool.createUser.mockRejectedValue(new pool.CognitoAdminError('username_taken'));
      const err = await registerAccount('p_one', 'a long passphrase', 'participant').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe('Username already exists');
      expect((err as Error).name).toBe('Error');
      expect(db.deleteUser).toHaveBeenCalledWith(7);
      expect(db.setCognitoSub).not.toHaveBeenCalled();
    });

    it('rolls the row back with a clean error when the pool refuses the password', async () => {
      pool.createUser.mockRejectedValue(new pool.CognitoAdminError('password_rejected'));
      await expect(registerAccount('p_one', 'a long passphrase', 'participant')).rejects.toMatchObject({
        name: 'AccountSyncError',
        code: 'password_rejected',
        message: PASSWORD_REJECTED_MESSAGE,
      });
      expect(db.deleteUser).toHaveBeenCalledWith(7);
    });

    it('rolls the row back on any other pool failure', async () => {
      pool.createUser.mockRejectedValue(new pool.CognitoAdminError('failed'));
      await expect(registerAccount('p_one', 'a long passphrase', 'participant')).rejects.toMatchObject({
        name: 'AccountSyncError',
        message: 'Sign-in service rejected the new account',
        code: undefined,
      });
      expect(db.deleteUser).toHaveBeenCalledWith(7);
    });

    it('still surfaces the pool failure when the local rollback fails too', async () => {
      pool.createUser.mockRejectedValue(new Error('socket hang up'));
      db.deleteUser.mockRejectedValue(new Error('db down'));
      await expect(registerAccount('p_one', 'a long passphrase', 'participant')).rejects.toMatchObject({
        name: 'AccountSyncError',
      });
    });

    it('does not call the pool when the local row cannot be created', async () => {
      db.createUser.mockRejectedValue(new Error('Username already exists'));
      await expect(registerAccount('p_one', 'a long passphrase', 'participant')).rejects.toThrow(
        'Username already exists',
      );
      expectNoPoolCalls();
    });

    it('keeps the finished account when the subject is missing or cannot be stored', async () => {
      pool.createUser.mockResolvedValueOnce({ sub: null });
      await expect(registerAccount('p_one', 'a long passphrase', 'participant')).resolves.toEqual(ROW);
      expect(db.setCognitoSub).not.toHaveBeenCalled();

      db.setCognitoSub.mockRejectedValue(new Error('db down'));
      await expect(registerAccount('p_one', 'a long passphrase', 'participant')).resolves.toEqual(ROW);
      expect(db.deleteUser).not.toHaveBeenCalled();
      expect(pool.deleteUser).not.toHaveBeenCalled();
    });
  });

  describe('updateAccount', () => {
    it('writes the row, then the password, then the role, by username', async () => {
      const order: string[] = [];
      db.updateUser.mockImplementation(async () => {
        order.push('row');
        return { ...ROW, role: 'therapist' };
      });
      pool.setPassword.mockImplementation(async () => void order.push('password'));
      pool.setRole.mockImplementation(async () => void order.push('role'));
      const updated = await updateAccount(7, { password: 'another passphrase', role: 'therapist' });
      expect(order).toEqual(['row', 'password', 'role']);
      expect(pool.setPassword).toHaveBeenCalledWith('p_one', 'another passphrase');
      expect(pool.setRole).toHaveBeenCalledWith('p_one', 'therapist');
      expect(email.clearEmailIfIneligible).toHaveBeenCalledWith(7, 'therapist');
      expect(updated.role).toBe('therapist');
    });

    it('mirrors only what changed', async () => {
      await updateAccount(7, { role: 'researcher' });
      expect(pool.setRole).toHaveBeenCalledWith('p_one', 'researcher');
      expect(pool.setPassword).not.toHaveBeenCalled();
    });

    it('refuses a rename before anything is written', async () => {
      await expect(updateAccount(7, { username: 'renamed' })).rejects.toThrow('Username cannot be changed');
      expect(db.updateUser).not.toHaveBeenCalled();
      expectNoPoolCalls();
    });

    it('lets an unchanged username through without a pool call', async () => {
      await updateAccount(7, { username: 'p_one' });
      expect(db.updateUser).toHaveBeenCalledTimes(1);
      expectNoPoolCalls();
    });

    it('surfaces a pool failure and leaves the local change in place', async () => {
      pool.setRole.mockRejectedValue(new pool.CognitoAdminError('failed'));
      await expect(updateAccount(7, { role: 'therapist' })).rejects.toMatchObject({
        name: 'AccountSyncError',
        message: 'Sign-in service rejected the change',
      });
      expect(db.updateUser).toHaveBeenCalledTimes(1);
      expect(db.deleteUser).not.toHaveBeenCalled();
    });

    it('does not change the role in the pool when the password was refused', async () => {
      pool.setPassword.mockRejectedValue(new pool.CognitoAdminError('password_rejected'));
      await expect(updateAccount(7, { password: 'another passphrase', role: 'therapist' })).rejects.toMatchObject({
        name: 'AccountSyncError',
        code: 'password_rejected',
        message: PASSWORD_REJECTED_MESSAGE,
      });
      expect(pool.setRole).not.toHaveBeenCalled();
    });

    describe('an account the pool does not have', () => {
      beforeEach(() => {
        pool.setPassword.mockRejectedValue(new pool.CognitoAdminError('user_not_found'));
        pool.setRole.mockRejectedValue(new pool.CognitoAdminError('user_not_found'));
      });

      it("a new password moves it into the pool with the row's role and links the row", async () => {
        db.updateUser.mockResolvedValue({ ...ROW, role: 'therapist', cognito_sub: 'stale-sub' });
        const updated = await updateAccount(7, { password: 'another passphrase' });
        expect(pool.createUser).toHaveBeenCalledWith('p_one', 'another passphrase', 'therapist');
        expect(db.replaceCognitoSub).toHaveBeenCalledWith(7, 'sub-123');
        expect(updated.cognito_sub).toBe('sub-123');
        // Created with its role: no separate role call, and the row is kept.
        expect(pool.setRole).not.toHaveBeenCalled();
        expect(db.deleteUser).not.toHaveBeenCalled();
      });

      it('a new password and a new role together create it with the new role', async () => {
        db.updateUser.mockResolvedValue({ ...ROW, role: 'researcher' });
        await updateAccount(7, { password: 'another passphrase', role: 'researcher' });
        expect(pool.createUser).toHaveBeenCalledWith('p_one', 'another passphrase', 'researcher');
        expect(pool.setRole).not.toHaveBeenCalled();
      });

      it('a role change alone cannot move it: says how to', async () => {
        await expect(updateAccount(7, { role: 'therapist' })).rejects.toMatchObject({
          name: 'AccountSyncError',
          message: NOT_IN_POOL_MESSAGE,
        });
        expect(pool.createUser).not.toHaveBeenCalled();
      });

      it('a refused password or a failed creation is surfaced, and the row is kept', async () => {
        pool.createUser.mockRejectedValueOnce(new pool.CognitoAdminError('password_rejected'));
        await expect(updateAccount(7, { password: 'another passphrase' })).rejects.toMatchObject({
          code: 'password_rejected',
        });
        pool.createUser.mockRejectedValueOnce(new pool.CognitoAdminError('failed'));
        await expect(updateAccount(7, { password: 'another passphrase' })).rejects.toMatchObject({
          name: 'AccountSyncError',
          message: 'Sign-in service rejected the change',
        });
        expect(db.deleteUser).not.toHaveBeenCalled();
        expect(db.replaceCognitoSub).not.toHaveBeenCalled();
      });

      it('keeps the account when the link cannot be stored (the first sign-in links by username)', async () => {
        db.replaceCognitoSub.mockRejectedValue(new Error('db down'));
        await expect(updateAccount(7, { password: 'another passphrase' })).resolves.toMatchObject({ userid: 7 });
      });
    });

    it('does not call the pool when the row does not exist', async () => {
      db.getUserById.mockResolvedValue(null);
      db.updateUser.mockRejectedValue(new Error('User not found'));
      await expect(updateAccount(99, { role: 'therapist' })).rejects.toThrow('User not found');
      expectNoPoolCalls();
    });
  });

  describe('removeAccount', () => {
    it('deletes the row, then the pool user by username', async () => {
      const order: string[] = [];
      db.deleteUser.mockImplementation(async () => {
        order.push('row');
        return { userid: 7, username: 'p_one' };
      });
      pool.deleteUser.mockImplementation(async () => void order.push('pool'));
      await expect(removeAccount(7)).resolves.toEqual({ userid: 7, username: 'p_one' });
      expect(order).toEqual(['row', 'pool']);
      expect(pool.deleteUser).toHaveBeenCalledWith('p_one');
    });

    it('treats an account the pool never had as deleted', async () => {
      pool.deleteUser.mockRejectedValue(new pool.CognitoAdminError('user_not_found'));
      await expect(removeAccount(7)).resolves.toEqual({ userid: 7, username: 'p_one' });
    });

    it('surfaces a pool failure; the row is already gone', async () => {
      pool.deleteUser.mockRejectedValue(new pool.CognitoAdminError('failed'));
      await expect(removeAccount(7)).rejects.toMatchObject({ name: 'AccountSyncError' });
      expect(db.deleteUser).toHaveBeenCalledWith(7);
    });

    it('does not call the pool when the row does not exist', async () => {
      db.deleteUser.mockRejectedValue(new Error('User not found'));
      await expect(removeAccount(99)).rejects.toThrow('User not found');
      expectNoPoolCalls();
    });
  });
});

describe('a password set under Cognito is the passkey reset', () => {
  const STAFF = { userid: 7, username: 'dr_one', role: 'therapist' };
  const ENROLLED = new Date('2026-12-01T10:00:00Z');
  beforeEach(() => {
    cognito.enabled.mockReturnValue(true);
    db.getUserById.mockResolvedValue({ ...STAFF });
    db.updateUser.mockResolvedValue({ ...STAFF });
    db.getCognitoPasskeyEnrolledAt.mockResolvedValue(ENROLLED);
  });

  it('staff: forgets the passkey setup before the pool gets the password, then revokes tokens and ends sessions', async () => {
    await expect(updateAccount(7, { password: 'a one-time passphrase' })).resolves.toMatchObject({ userid: 7 });
    expect(db.setCognitoPasskeyEnrolledAt).toHaveBeenCalledExactlyOnceWith(7, null);
    expect(pool.setPassword).toHaveBeenCalledWith('dr_one', 'a one-time passphrase');
    expect(db.setCognitoPasskeyEnrolledAt.mock.invocationCallOrder[0]).toBeLessThan(
      pool.setPassword.mock.invocationCallOrder[0],
    );
    expect(pool.globalSignOut).toHaveBeenCalledExactlyOnceWith('dr_one');
    expect(db.deleteSessionsForUser).toHaveBeenCalledExactlyOnceWith(7);
  });

  it.each(['therapist', 'researcher', 'caseworker'])('applies to %s', async (role) => {
    db.getUserById.mockResolvedValue({ ...STAFF, role });
    db.updateUser.mockResolvedValue({ ...STAFF, role });
    await updateAccount(7, { password: 'a one-time passphrase' });
    expect(db.setCognitoPasskeyEnrolledAt).toHaveBeenCalledWith(7, null);
    expect(pool.globalSignOut).toHaveBeenCalledWith('dr_one');
  });

  it('participant: the setup record is cleared too, but nobody is signed out', async () => {
    db.getUserById.mockResolvedValue({ ...ROW });
    db.updateUser.mockResolvedValue({ ...ROW });
    await updateAccount(7, { password: 'another passphrase' });
    expect(db.setCognitoPasskeyEnrolledAt).toHaveBeenCalledExactlyOnceWith(7, null);
    expect(pool.globalSignOut).not.toHaveBeenCalled();
    expect(db.deleteSessionsForUser).not.toHaveBeenCalled();
  });

  it('a participant promoted to staff with a new password in one save is reset as staff', async () => {
    db.getUserById.mockResolvedValue({ ...ROW });
    db.updateUser.mockResolvedValue({ ...ROW, role: 'therapist' });
    await updateAccount(7, { role: 'therapist', password: 'a one-time passphrase' });
    expect(db.setCognitoPasskeyEnrolledAt).toHaveBeenCalledWith(7, null);
    expect(pool.globalSignOut).toHaveBeenCalledWith('p_one');
    // The role change already ended the app sessions: not a second time.
    expect(db.deleteSessionsForUser).toHaveBeenCalledTimes(1);
  });

  it('a save without a password leaves the passkey setup alone', async () => {
    db.updateUser.mockResolvedValue({ ...STAFF, role: 'researcher' });
    await updateAccount(7, { role: 'researcher' });
    expect(db.setCognitoPasskeyEnrolledAt).not.toHaveBeenCalled();
    expect(db.getCognitoPasskeyEnrolledAt).not.toHaveBeenCalled();
    expect(pool.globalSignOut).not.toHaveBeenCalled();
  });

  it('a password the pool refuses puts the setup record back: the passkey still stands', async () => {
    pool.setPassword.mockRejectedValue(new pool.CognitoAdminError('password_rejected'));
    await expect(updateAccount(7, { password: 'a one-time passphrase' })).rejects.toThrow(PASSWORD_REJECTED_MESSAGE);
    expect(db.setCognitoPasskeyEnrolledAt.mock.calls).toEqual([
      [7, null],
      [7, ENROLLED],
    ]);
    expect(pool.globalSignOut).not.toHaveBeenCalled();
    expect(db.deleteSessionsForUser).not.toHaveBeenCalled();
  });

  it('any other pool failure leaves the record cleared (the password may have been set)', async () => {
    pool.setPassword.mockRejectedValue(new pool.CognitoAdminError('failed'));
    await expect(updateAccount(7, { password: 'a one-time passphrase' })).rejects.toMatchObject({
      name: 'AccountSyncError',
    });
    expect(db.setCognitoPasskeyEnrolledAt.mock.calls).toEqual([[7, null]]);
  });

  it('if the record cannot be cleared, the pool is never given the password', async () => {
    db.setCognitoPasskeyEnrolledAt.mockRejectedValue(new Error('db down'));
    await expect(updateAccount(7, { password: 'a one-time passphrase' })).rejects.toMatchObject({
      name: 'AccountSyncError',
    });
    expect(pool.setPassword).not.toHaveBeenCalled();
  });

  it('a failure after the password is set (token revocation, session cleanup) does not fail the reset', async () => {
    pool.globalSignOut.mockRejectedValue(new pool.CognitoAdminError('failed'));
    db.deleteSessionsForUser.mockRejectedValue(new Error('db down'));
    await expect(updateAccount(7, { password: 'a one-time passphrase' })).resolves.toMatchObject({ userid: 7 });
  });

  it('a staff account the pool does not have is moved there, and reset the same way', async () => {
    pool.setPassword.mockRejectedValue(new pool.CognitoAdminError('user_not_found'));
    await updateAccount(7, { password: 'a one-time passphrase' });
    expect(pool.createUser).toHaveBeenCalledWith('dr_one', 'a one-time passphrase', 'therapist');
    expect(db.setCognitoPasskeyEnrolledAt.mock.calls).toEqual([[7, null]]);
    expect(pool.globalSignOut).toHaveBeenCalledWith('dr_one');
    expect(db.deleteSessionsForUser).toHaveBeenCalledWith(7);
  });

  it('creating a staff account records no passkey setup', async () => {
    db.createUser.mockResolvedValue({ ...STAFF });
    await registerAccount('dr_one', 'a long passphrase', 'therapist');
    expect(pool.createUser).toHaveBeenCalledWith('dr_one', 'a long passphrase', 'therapist');
    expect(db.setCognitoPasskeyEnrolledAt).not.toHaveBeenCalled();
  });

  it('without Cognito (legacy, Squawk) a password set touches no passkey record', async () => {
    cognito.enabled.mockReturnValue(false);
    await updateAccount(7, { password: 'another passphrase' });
    squawk.enabled.mockReturnValue(true);
    db.getSquawkUserId.mockResolvedValue('sq-1');
    await updateAccount(7, { password: 'another passphrase' });
    expect(db.setCognitoPasskeyEnrolledAt).not.toHaveBeenCalled();
    expect(db.getCognitoPasskeyEnrolledAt).not.toHaveBeenCalled();
    expect(pool.globalSignOut).not.toHaveBeenCalled();
  });
});

describe('passwordSetResetsPasskey', () => {
  it('is true for staff roles under Cognito only', () => {
    expect(passwordSetResetsPasskey('therapist')).toBe(false);
    squawk.enabled.mockReturnValue(true);
    expect(passwordSetResetsPasskey('researcher')).toBe(false);
    cognito.enabled.mockReturnValue(true);
    for (const role of ['therapist', 'researcher', 'caseworker']) expect(passwordSetResetsPasskey(role)).toBe(true);
    for (const role of ['participant', 'demo', undefined, null]) expect(passwordSetResetsPasskey(role)).toBe(false);
  });
});

describe('completePasskeyEnrolment', () => {
  const STAFF = { userid: 7, username: 'dr_one' };
  beforeEach(() => cognito.enabled.mockReturnValue(true));

  it('replaces the pool password with a long random value, then records the setup, then revokes tokens', async () => {
    await completePasskeyEnrolment(STAFF);
    expect(pool.setPassword).toHaveBeenCalledTimes(1);
    const [username, password] = pool.setPassword.mock.calls[0] as [string, string];
    expect(username).toBe('dr_one');
    expect(password.length).toBeGreaterThanOrEqual(64);
    expect(password.length).toBeLessThanOrEqual(256);
    expect(password).not.toMatch(/\s/);
    expect(db.setCognitoPasskeyEnrolledAt).toHaveBeenCalledExactlyOnceWith(7, expect.any(Date));
    expect(pool.setPassword.mock.invocationCallOrder[0]).toBeLessThan(
      db.setCognitoPasskeyEnrolledAt.mock.invocationCallOrder[0],
    );
    expect(pool.globalSignOut).toHaveBeenCalledExactlyOnceWith('dr_one');
    // The local row is not written: no hash of a password nobody knows.
    expect(db.updateUser).not.toHaveBeenCalled();
  });

  it('uses a different password every time', async () => {
    await completePasskeyEnrolment(STAFF);
    await completePasskeyEnrolment(STAFF);
    expect(pool.setPassword.mock.calls[0][1]).not.toBe(pool.setPassword.mock.calls[1][1]);
  });

  it('records nothing when the pool will not take the password', async () => {
    pool.setPassword.mockRejectedValue(new pool.CognitoAdminError('failed'));
    await expect(completePasskeyEnrolment(STAFF)).rejects.toMatchObject({ code: 'failed' });
    expect(db.setCognitoPasskeyEnrolledAt).not.toHaveBeenCalled();
    expect(pool.globalSignOut).not.toHaveBeenCalled();
  });

  it('fails when the setup cannot be recorded (the account is then refused, not left half set up)', async () => {
    db.setCognitoPasskeyEnrolledAt.mockRejectedValue(new Error('db down'));
    await expect(completePasskeyEnrolment(STAFF)).rejects.toThrow('db down');
  });

  it('a failed token revocation does not fail the setup', async () => {
    pool.globalSignOut.mockRejectedValue(new pool.CognitoAdminError('failed'));
    await expect(completePasskeyEnrolment(STAFF)).resolves.toBeUndefined();
    expect(db.setCognitoPasskeyEnrolledAt).toHaveBeenCalled();
  });

  it('is refused when Cognito is not the provider', async () => {
    cognito.enabled.mockReturnValue(false);
    await expect(completePasskeyEnrolment(STAFF)).rejects.toMatchObject({ name: 'AccountSyncError' });
    expect(pool.setPassword).not.toHaveBeenCalled();
  });
});

describe('app sessions end with the account change that outdates them (review C5)', () => {
  const modes: [string, () => void][] = [
    ['no provider', () => {}],
    ['Cognito', () => cognito.enabled.mockReturnValue(true)],
  ];

  it.each(modes)("a role change ends the account's sessions (%s)", async (_label, setUp) => {
    setUp();
    db.updateUser.mockResolvedValue({ ...ROW, role: 'therapist' });
    await updateAccount(7, { role: 'therapist' });
    expect(db.deleteSessionsForUser).toHaveBeenCalledWith(7);
  });

  // The User Management form sends the role with every save. Ending sessions
  // whenever a role was SENT signed a researcher out for fixing their own
  // email, and a participant out mid-session for a corrected username.
  it.each(modes)('saving the same role again ends nothing (%s)', async (_label, setUp) => {
    setUp();
    await updateAccount(7, { username: 'p_one', role: 'participant' });
    await updateAccount(7, { role: 'participant', password: 'another passphrase' });
    expect(db.deleteSessionsForUser).not.toHaveBeenCalled();
  });

  it.each(modes)("a deletion ends the account's sessions (%s)", async (_label, setUp) => {
    setUp();
    await removeAccount('07');
    // By the row's id, not the route parameter: "07" matches no stored session.
    expect(db.deleteSessionsForUser).toHaveBeenCalledWith(7);
  });

  it('a password change alone does not', async () => {
    cognito.enabled.mockReturnValue(true);
    await updateAccount(7, { password: 'another passphrase' });
    expect(db.deleteSessionsForUser).not.toHaveBeenCalled();
  });

  it('a failed session cleanup does not fail the change', async () => {
    db.deleteSessionsForUser.mockRejectedValue(new Error('db down'));
    db.updateUser.mockResolvedValue({ ...ROW, role: 'therapist' });
    await expect(updateAccount(7, { role: 'therapist' })).resolves.toMatchObject({ userid: 7 });
    await expect(removeAccount(7)).resolves.toMatchObject({ userid: 7 });
  });

  it("also closes the account's open sockets, which hold the role they connected with", async () => {
    const disconnectSockets = vi.fn();
    const inRoom = vi.fn(() => ({ disconnectSockets }));
    const g = globalThis as unknown as { io?: unknown };
    const before = g.io;
    g.io = { in: inRoom };
    try {
      db.updateUser.mockResolvedValue({ ...ROW, role: 'therapist' });
      await updateAccount(7, { role: 'therapist' });
      expect(inRoom).toHaveBeenCalledWith('user:7');
      // This fake room has no emit: the notice failing must not stop the close.
      expect(disconnectSockets).toHaveBeenCalledWith(true);
    } finally {
      g.io = before;
    }
  });
});

// A researcher changes a participant's role, or deletes the account, while
// that participant is in a chat or voice session. The sockets used to be
// closed under them with no word, and the session stayed 'active' until the
// abandoned-session sweep.
describe('an account changed in the middle of a therapy session', () => {
  const END = { endedBy: 'account_changed', reason: 'account_changed' };
  const modes: [string, () => void][] = [
    ['no provider', () => {}],
    ['Cognito', () => cognito.enabled.mockReturnValue(true)],
    [
      'Squawk',
      () => {
        squawk.enabled.mockReturnValue(true);
        db.getSquawkUserId.mockResolvedValue('sq-1');
      },
    ],
  ];

  /** A fake io whose user room records the order of the notice and the close. */
  function fakeIo() {
    const emit = vi.fn();
    const disconnectSockets = vi.fn();
    const inRoom = vi.fn(() => ({ emit, disconnectSockets }));
    return { io: { in: inRoom }, inRoom, emit, disconnectSockets };
  }

  async function withIo<T>(io: unknown, run: () => Promise<T>): Promise<T> {
    const g = globalThis as unknown as { io?: unknown };
    const before = g.io;
    g.io = io;
    try {
      return await run();
    } finally {
      g.io = before;
    }
  }

  it.each(modes)(
    'a role change says why, closes the sockets, then ends the session cleanly (%s)',
    async (_l, setUp) => {
      setUp();
      db.activeSessionIdsForUser.mockResolvedValue(['sess_a']);
      db.updateUser.mockResolvedValue({ ...ROW, role: 'therapist' });
      const fake = fakeIo();
      await withIo(fake.io, () => updateAccount(7, { role: 'therapist' }));

      expect(db.activeSessionIdsForUser).toHaveBeenCalledWith(7);
      expect(lifecycle.serverEndSession).toHaveBeenCalledExactlyOnceWith('sess_a', {
        ...END,
        message: expect.stringContaining('signed out'),
      });
      expect(fake.inRoom).toHaveBeenCalledWith('user:7');
      expect(fake.emit).toHaveBeenCalledExactlyOnceWith('account:signed-out', {
        reason: 'role_changed',
        message: expect.stringContaining('sign in again'),
      });
      expect(fake.disconnectSockets).toHaveBeenCalledWith(true);
      // Order (review of #147): access first. The app sessions go, the
      // account's sockets are told and closed, and only then is the therapy
      // session ended, which can wait seconds for a voice connection.
      const signedOut = db.deleteSessionsForUser.mock.invocationCallOrder[0];
      const told = fake.emit.mock.invocationCallOrder[0];
      const closed = fake.disconnectSockets.mock.invocationCallOrder[0];
      const ended = lifecycle.serverEndSession.mock.invocationCallOrder[0];
      expect(signedOut).toBeLessThan(told);
      expect(told).toBeLessThan(closed);
      expect(closed).toBeLessThan(ended);
    },
  );

  it.each(modes)(
    'a deletion reads the open sessions before the row goes, and ends them after (%s)',
    async (_l, setUp) => {
      setUp();
      db.activeSessionIdsForUser.mockResolvedValue(['sess_a', 'sess_b']);
      const fake = fakeIo();
      await withIo(fake.io, () => removeAccount('07'));

      // Deleting the user unlinks its sessions (user_id becomes NULL): a read
      // after it would find none.
      expect(db.activeSessionIdsForUser).toHaveBeenCalledExactlyOnceWith(7);
      expect(db.activeSessionIdsForUser.mock.invocationCallOrder[0]).toBeLessThan(
        db.deleteUser.mock.invocationCallOrder[0],
      );
      expect(lifecycle.serverEndSession.mock.calls.map((c) => c[0])).toEqual(['sess_a', 'sess_b']);
      expect(db.deleteUser.mock.invocationCallOrder[0]).toBeLessThan(
        lifecycle.serverEndSession.mock.invocationCallOrder[0],
      );
      expect(lifecycle.serverEndSession).toHaveBeenCalledWith('sess_a', { ...END, message: expect.any(String) });
      expect(fake.emit).toHaveBeenCalledExactlyOnceWith('account:signed-out', {
        reason: 'account_deleted',
        message: expect.stringContaining('removed this account'),
      });
      expect(fake.disconnectSockets).toHaveBeenCalledWith(true);
      expect(fake.disconnectSockets.mock.invocationCallOrder[0]).toBeLessThan(
        lifecycle.serverEndSession.mock.invocationCallOrder[0],
      );
    },
  );

  // Review of #147. Each end can wait 5 s for the voice sideband; a demoted
  // researcher with several stale active sessions kept their admin socket for
  // all of that.
  it('sessions that are slow to end never hold the sockets open', async () => {
    db.activeSessionIdsForUser.mockResolvedValue(['sess_a', 'sess_b', 'sess_c']);
    db.updateUser.mockResolvedValue({ ...ROW, role: 'therapist' });
    const release: Array<(ended: boolean) => void> = [];
    lifecycle.serverEndSession.mockImplementation(() => new Promise<boolean>((resolve) => release.push(resolve)));
    const fake = fakeIo();
    await withIo(fake.io, async () => {
      let saved = false;
      const save = updateAccount(7, { role: 'therapist' }).then(() => {
        saved = true;
      });
      await vi.waitFor(() => expect(release).toHaveLength(3));
      // None of the three has ended, and the account is already out.
      expect(db.deleteSessionsForUser).toHaveBeenCalledWith(7);
      expect(fake.emit).toHaveBeenCalledTimes(1);
      expect(fake.disconnectSockets).toHaveBeenCalledWith(true);
      expect(saved).toBe(false);
      // Side by side, not one after another: all three were started.
      expect(lifecycle.serverEndSession.mock.calls.map((c) => c[0])).toEqual(['sess_a', 'sess_b', 'sess_c']);
      release.forEach((resolve) => resolve(true));
      await save;
    });
  });

  it('a step that fails never prevents the others', async () => {
    db.activeSessionIdsForUser.mockResolvedValue(['sess_a']);
    db.updateUser.mockResolvedValue({ ...ROW, role: 'therapist' });
    db.deleteSessionsForUser.mockRejectedValue(new Error('db down'));
    const fake = fakeIo();
    fake.emit.mockImplementation(() => {
      throw new Error('adapter closed');
    });
    fake.disconnectSockets.mockImplementation(() => {
      throw new Error('adapter closed');
    });
    lifecycle.serverEndSession.mockRejectedValue(new Error('db down'));
    await expect(withIo(fake.io, () => updateAccount(7, { role: 'therapist' }))).resolves.toMatchObject({ userid: 7 });
    expect(db.deleteSessionsForUser).toHaveBeenCalledTimes(1);
    expect(fake.emit).toHaveBeenCalledTimes(1);
    expect(fake.disconnectSockets).toHaveBeenCalledTimes(1);
    expect(lifecycle.serverEndSession).toHaveBeenCalledTimes(1);
  });

  // Review of #147: serverEndSession checks the status and then updates it,
  // so two saves at once would both end the session and run redaction,
  // insights and evaluation twice.
  it('two role saves at once end the session once', async () => {
    db.activeSessionIdsForUser.mockResolvedValue(['sess_a']);
    db.updateUser.mockResolvedValue({ ...ROW, role: 'therapist' });
    let release: (ended: boolean) => void = () => {};
    lifecycle.serverEndSession.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          release = resolve;
        }),
    );
    const fake = fakeIo();
    await withIo(fake.io, async () => {
      const first = updateAccount(7, { role: 'therapist' });
      await vi.waitFor(() => expect(lifecycle.serverEndSession).toHaveBeenCalledTimes(1));
      // The second save finds the same session open and leaves it to the first.
      await updateAccount(7, { role: 'researcher' });
      expect(lifecycle.serverEndSession).toHaveBeenCalledTimes(1);
      // It still signed the account out and closed its sockets.
      expect(db.deleteSessionsForUser).toHaveBeenCalledTimes(2);
      expect(fake.disconnectSockets).toHaveBeenCalledTimes(2);
      release(true);
      await first;
      // Nothing is remembered once the end is over.
      lifecycle.serverEndSession.mockResolvedValue(false);
      await updateAccount(7, { role: 'therapist' });
      expect(lifecycle.serverEndSession).toHaveBeenCalledTimes(2);
    });
  });

  it('a session listed twice is ended once', async () => {
    db.activeSessionIdsForUser.mockResolvedValue(['sess_a', 'sess_a']);
    db.updateUser.mockResolvedValue({ ...ROW, role: 'therapist' });
    await withIo(fakeIo().io, () => updateAccount(7, { role: 'therapist' }));
    expect(lifecycle.serverEndSession).toHaveBeenCalledTimes(1);
  });

  // Review of #147: a reset is not an account change. It ends the app
  // sessions and closes the sockets, and it must not end a therapy session in
  // progress or show the "account changed" screen.
  it('a passkey reset ends app sessions and sockets only: no therapy session ended, no notice', async () => {
    cognito.enabled.mockReturnValue(true);
    db.getUserById.mockResolvedValue({ userid: 7, username: 'dr_one', role: 'therapist' });
    db.updateUser.mockResolvedValue({ userid: 7, username: 'dr_one', role: 'therapist' });
    db.activeSessionIdsForUser.mockResolvedValue(['sess_a']);
    const fake = fakeIo();
    await withIo(fake.io, () => updateAccount(7, { password: 'a one-time passphrase' }));
    expect(db.deleteSessionsForUser).toHaveBeenCalledExactlyOnceWith(7);
    expect(fake.inRoom).toHaveBeenCalledWith('user:7');
    expect(fake.disconnectSockets).toHaveBeenCalledExactlyOnceWith(true);
    expect(fake.emit).not.toHaveBeenCalled();
    expect(db.activeSessionIdsForUser).not.toHaveBeenCalled();
    expect(lifecycle.serverEndSession).not.toHaveBeenCalled();
  });

  it('an account in no session: nothing is ended, the sockets are still told and closed', async () => {
    db.updateUser.mockResolvedValue({ ...ROW, role: 'therapist' });
    const fake = fakeIo();
    await withIo(fake.io, () => updateAccount(7, { role: 'therapist' }));
    expect(lifecycle.serverEndSession).not.toHaveBeenCalled();
    expect(fake.emit).toHaveBeenCalledTimes(1);
    expect(fake.disconnectSockets).toHaveBeenCalledWith(true);
  });

  it('saving the same role, or only a password, ends no session and tells no one', async () => {
    db.activeSessionIdsForUser.mockResolvedValue(['sess_a']);
    const fake = fakeIo();
    await withIo(fake.io, async () => {
      await updateAccount(7, { username: 'p_one', role: 'participant' });
      await updateAccount(7, { password: 'another passphrase' });
    });
    expect(db.activeSessionIdsForUser).not.toHaveBeenCalled();
    expect(lifecycle.serverEndSession).not.toHaveBeenCalled();
    expect(fake.emit).not.toHaveBeenCalled();
    expect(fake.disconnectSockets).not.toHaveBeenCalled();
  });

  it('a deletion that fails ends nothing', async () => {
    db.activeSessionIdsForUser.mockResolvedValue(['sess_a']);
    db.deleteUser.mockRejectedValue(new Error('User not found'));
    const fake = fakeIo();
    await expect(withIo(fake.io, () => removeAccount(7))).rejects.toThrow('User not found');
    expect(lifecycle.serverEndSession).not.toHaveBeenCalled();
    expect(fake.emit).not.toHaveBeenCalled();
    expect(fake.disconnectSockets).not.toHaveBeenCalled();
  });

  it('one session that cannot be ended does not stop the next, the notice, the close or the change', async () => {
    db.activeSessionIdsForUser.mockResolvedValue(['sess_a', 'sess_b']);
    lifecycle.serverEndSession.mockRejectedValueOnce(new Error('db down'));
    db.updateUser.mockResolvedValue({ ...ROW, role: 'therapist' });
    const fake = fakeIo();
    await expect(withIo(fake.io, () => updateAccount(7, { role: 'therapist' }))).resolves.toMatchObject({ userid: 7 });
    expect(lifecycle.serverEndSession.mock.calls.map((c) => c[0])).toEqual(['sess_a', 'sess_b']);
    expect(fake.emit).toHaveBeenCalledTimes(1);
    expect(fake.disconnectSockets).toHaveBeenCalledWith(true);
  });

  it('the open sessions cannot be read: the change stands, the sockets are still told and closed', async () => {
    db.activeSessionIdsForUser.mockRejectedValue(new Error('db down'));
    const fake = fakeIo();
    await expect(withIo(fake.io, () => removeAccount(7))).resolves.toMatchObject({ userid: 7 });
    expect(lifecycle.serverEndSession).not.toHaveBeenCalled();
    expect(fake.emit).toHaveBeenCalledTimes(1);
    expect(fake.disconnectSockets).toHaveBeenCalledWith(true);
  });

  it('a notice that cannot be sent does not stop the close', async () => {
    db.updateUser.mockResolvedValue({ ...ROW, role: 'therapist' });
    const fake = fakeIo();
    fake.emit.mockImplementation(() => {
      throw new Error('adapter closed');
    });
    await withIo(fake.io, () => updateAccount(7, { role: 'therapist' }));
    expect(fake.disconnectSockets).toHaveBeenCalledWith(true);
  });
});

describe('the provider is told about a role only when it changed', () => {
  // The edit form sends the role with every save. A needless provider call
  // would fail every edit (and drop the email step after it) while the
  // provider is down.
  it('Squawk: same role sent again makes no role call; a new one does', async () => {
    squawk.enabled.mockReturnValue(true);
    db.getSquawkUserId.mockResolvedValue('sq-1');
    await updateAccount(7, { username: 'p_one', role: 'participant' });
    expect(squawk.setRole).not.toHaveBeenCalled();
    await updateAccount(7, { role: 'therapist' });
    expect(squawk.setRole).toHaveBeenCalledWith('sq-1', 'therapist');
  });

  it('Cognito: same role sent again makes no role call; a new one does', async () => {
    cognito.enabled.mockReturnValue(true);
    await updateAccount(7, { username: 'p_one', role: 'participant' });
    expect(pool.setRole).not.toHaveBeenCalled();
    await updateAccount(7, { role: 'therapist' });
    expect(pool.setRole).toHaveBeenCalledWith('p_one', 'therapist');
  });
});

describe('a pool user re-created under the same username (review C7)', () => {
  beforeEach(() => cognito.enabled.mockReturnValue(true));

  it('a password reset relinks the row to the new subject and forgets the old passkey setup', async () => {
    pool.getUserSub.mockResolvedValue('sub-new');
    db.getUserByUsernameForCognito.mockResolvedValue({ ...ROW, cognito_sub: 'sub-old' });
    await updateAccount(7, { password: 'another passphrase' });
    expect(db.replaceCognitoSub).toHaveBeenCalledWith(7, 'sub-new');
    expect(db.setCognitoPasskeyEnrolledAt).toHaveBeenCalledWith(7, null);
  });

  it('leaves a row alone when the subject matches, or the pool reports none', async () => {
    pool.getUserSub.mockResolvedValue('sub-same');
    db.getUserByUsernameForCognito.mockResolvedValue({ ...ROW, cognito_sub: 'sub-same' });
    await updateAccount(7, { password: 'another passphrase' });
    pool.getUserSub.mockResolvedValue(null);
    await updateAccount(7, { password: 'another passphrase' });
    expect(db.replaceCognitoSub).not.toHaveBeenCalled();
  });

  it('a failed check does not fail the password change', async () => {
    pool.getUserSub.mockRejectedValue(new pool.CognitoAdminError('failed'));
    await expect(updateAccount(7, { password: 'another passphrase' })).resolves.toMatchObject({ userid: 7 });
  });
});

describe('both providers configured', () => {
  beforeEach(() => {
    cognito.enabled.mockReturnValue(true);
    squawk.enabled.mockReturnValue(true);
    db.getUserById.mockResolvedValue({ ...ROW, squawk_user_id: 'sq-1' });
  });

  it('mirrors to the pool only', async () => {
    await registerAccount('p_one', 'a long passphrase', 'participant');
    await updateAccount(7, { password: 'another passphrase', role: 'therapist' });
    await removeAccount(7);
    expect(pool.createUser).toHaveBeenCalledTimes(1);
    expect(pool.setPassword).toHaveBeenCalledTimes(1);
    expect(pool.setRole).toHaveBeenCalledTimes(1);
    expect(pool.deleteUser).toHaveBeenCalledTimes(1);
    expect(db.setSquawkUserId).not.toHaveBeenCalled();
    expect(db.getSquawkUserId).not.toHaveBeenCalled();
    expectNoSquawkCalls();
  });
});

describe('only Squawk configured', () => {
  beforeEach(() => {
    squawk.enabled.mockReturnValue(true);
    // As in the real database layer: getUserById does not return the link
    // (it selects no provider column); the link has its own query. The tests
    // used to put squawk_user_id on the getUserById row, which hid that
    // nothing was ever mirrored (ai-therapist-408).
    db.getUserById.mockResolvedValue({ ...ROW });
    db.getSquawkUserId.mockResolvedValue('sq-1');
    squawk.createPasswordUser.mockResolvedValue({ id: 'sq-1' });
  });

  it('creates, updates and deletes in Squawk and never in the pool', async () => {
    const user = await registerAccount('p_one', 'a long passphrase', 'participant');
    expect(squawk.createPasswordUser).toHaveBeenCalledWith('p_one', 'a long passphrase', 'participant');
    expect(db.setSquawkUserId).toHaveBeenCalledWith(7, 'sq-1');
    expect(user).toEqual({ ...ROW, squawk_user_id: 'sq-1' });

    await updateAccount(7, { password: 'another passphrase', role: 'therapist' });
    expect(squawk.setPassword).toHaveBeenCalledWith('sq-1', 'another passphrase');
    expect(squawk.setRole).toHaveBeenCalledWith('sq-1', 'therapist');

    await removeAccount(7);
    expect(squawk.deleteUser).toHaveBeenCalledWith('sq-1');

    expect(db.setCognitoSub).not.toHaveBeenCalled();
    expectNoPoolCalls();
  });

  it('rolls the row back and maps a taken identity', async () => {
    squawk.createPasswordUser.mockRejectedValue(new squawk.SquawkError(409, 'identity_taken'));
    await expect(registerAccount('p_one', 'a long passphrase', 'participant')).rejects.toThrow(
      'Username already exists',
    );
    expect(db.deleteUser).toHaveBeenCalledWith(7);
  });

  it('an account with no Squawk link is changed locally only, and can be renamed', async () => {
    db.getSquawkUserId.mockResolvedValue(null);
    await updateAccount(7, { username: 'renamed', password: 'another passphrase', role: 'therapist' });
    await removeAccount(7);
    expectNoSquawkCalls();
  });

  it('refuses a rename of a linked account and swallows a failed Squawk delete', async () => {
    await expect(updateAccount(7, { username: 'renamed' })).rejects.toThrow('Username cannot be changed');
    squawk.deleteUser.mockRejectedValue(new squawk.SquawkError(500, 'server_error'));
    await expect(removeAccount(7)).resolves.toEqual({ userid: 7, username: 'p_one' });
  });
});

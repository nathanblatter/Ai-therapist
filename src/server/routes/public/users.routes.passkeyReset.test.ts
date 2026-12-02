// Under Cognito a password set for a staff account is the passkey reset
// (decided 2026-12-02): accounts.service.ts clears the recorded passkey setup
// with it. This pins what the route adds: the reset is written to the account
// audit trail as what it is, next to the password change, and only then.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const dbMocks = vi.hoisted(() => ({
  getUserById: vi.fn(),
  insertAccountAudit: vi.fn(),
}));
vi.mock('../../db/index.js', () => dbMocks);
vi.mock('../../utils/sessionHelpers.js', () => ({ getSystemConfig: vi.fn().mockResolvedValue({}) }));
vi.mock('../../services/researcherEmail.service.js', () => ({
  setAccountEmail: vi.fn(),
  validateAccountEmail: vi.fn(),
  provisionStudyAddress: vi.fn(),
  EmailAccountError: class EmailAccountError extends Error {},
}));

const accounts = vi.hoisted(() => ({
  registerAccount: vi.fn(),
  updateAccount: vi.fn(),
  removeAccount: vi.fn(),
  passwordSetResetsPasskey: vi.fn(),
}));
vi.mock('../../services/accounts.service.js', () => accounts);

const { default: usersRoutes } = await import('./users.routes.js');

const STAFF_ROLES = ['therapist', 'researcher', 'caseworker'];

function appAs(role: string, userId = 1) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.session = { userId, userRole: role, username: 'r1', orgId: 3 } as unknown as typeof req.session;
    next();
  });
  app.use(usersRoutes());
  return app;
}

const actions = () => dbMocks.insertAccountAudit.mock.calls.map((c) => (c[0] as { action: string }).action);
const auditOf = (action: string) =>
  dbMocks.insertAccountAudit.mock.calls.map((c) => c[0] as Record<string, unknown>).find((r) => r.action === action);

beforeEach(() => {
  vi.resetAllMocks();
  dbMocks.getUserById.mockResolvedValue({ userid: 7, username: 'dr_one', role: 'therapist', organization_id: 3 });
  dbMocks.insertAccountAudit.mockResolvedValue(undefined);
  accounts.updateAccount.mockResolvedValue({ userid: 7, username: 'dr_one', role: 'therapist' });
  // What accounts.service.ts answers on a Cognito deployment.
  accounts.passwordSetResetsPasskey.mockImplementation((role: string) => STAFF_ROLES.includes(role));
});

describe('PUT /api/users/:userid with a password, on a Cognito deployment', () => {
  it('5. a researcher setting a staff password goes through the account service and is audited as a passkey reset', async () => {
    const res = await request(appAs('researcher')).put('/api/users/7').send({ password: 'a one-time passphrase' });
    expect(res.status).toBe(200);
    expect(accounts.updateAccount).toHaveBeenCalledExactlyOnceWith('7', { password: 'a one-time passphrase' });
    expect(actions()).toEqual(['password_changed', 'passkey_reset']);
    expect(auditOf('passkey_reset')).toMatchObject({
      targetUserId: 7,
      targetUsername: 'dr_one',
      actorUserId: 1,
      actorUsername: 'r1',
      detail: { role: 'therapist' },
    });
    // The password is in no audit row.
    expect(JSON.stringify(dbMocks.insertAccountAudit.mock.calls)).not.toContain('a one-time passphrase');
  });

  it('a participant password is a password change and nothing more', async () => {
    dbMocks.getUserById.mockResolvedValue({ userid: 7, username: 'p_one', role: 'participant', organization_id: 3 });
    const res = await request(appAs('researcher')).put('/api/users/7').send({ password: 'another passphrase' });
    expect(res.status).toBe(200);
    expect(actions()).toEqual(['password_changed']);
  });

  it('a save without a password is not a reset', async () => {
    const res = await request(appAs('researcher')).put('/api/users/7').send({ role: 'caseworker' });
    expect(res.status).toBe(200);
    expect(actions()).toEqual(['role_changed']);
  });

  it('the role the save leaves decides: promoted with a password is a reset, demoted with one is not', async () => {
    dbMocks.getUserById.mockResolvedValue({ userid: 7, username: 'p_one', role: 'participant', organization_id: 3 });
    await request(appAs('researcher'))
      .put('/api/users/7')
      .send({ role: 'therapist', password: 'a one-time passphrase' });
    expect(actions()).toEqual(['role_changed', 'password_changed', 'passkey_reset']);
    expect(auditOf('passkey_reset')).toMatchObject({ detail: { role: 'therapist' } });

    dbMocks.insertAccountAudit.mockClear();
    dbMocks.getUserById.mockResolvedValue({ userid: 7, username: 'dr_one', role: 'therapist', organization_id: 3 });
    await request(appAs('researcher'))
      .put('/api/users/7')
      .send({ role: 'participant', password: 'another passphrase' });
    expect(actions()).toEqual(['role_changed', 'password_changed']);
  });

  it('a staff member setting their own password resets their own passkey, and the row says so', async () => {
    const res = await request(appAs('therapist', 7)).put('/api/users/7').send({ password: 'a one-time passphrase' });
    expect(res.status).toBe(200);
    expect(auditOf('passkey_reset')).toMatchObject({ actorUserId: 7, detail: { role: 'therapist', self: true } });
  });

  it('a reset the sign-in service did not take is still recorded, marked as not synced', async () => {
    accounts.updateAccount.mockRejectedValue(Object.assign(new Error('nope'), { name: 'AccountSyncError' }));
    const res = await request(appAs('researcher')).put('/api/users/7').send({ password: 'a one-time passphrase' });
    expect(res.status).toBe(502);
    expect(auditOf('passkey_reset')).toMatchObject({ detail: { role: 'therapist', signInServiceSynced: false } });
  });

  it('a staff account in another organisation cannot be reset', async () => {
    dbMocks.getUserById.mockResolvedValue({ userid: 7, username: 'dr_one', role: 'therapist', organization_id: 4 });
    const res = await request(appAs('researcher')).put('/api/users/7').send({ password: 'a one-time passphrase' });
    expect(res.status).toBe(404);
    expect(accounts.updateAccount).not.toHaveBeenCalled();
    expect(dbMocks.insertAccountAudit).not.toHaveBeenCalled();
  });

  it("a therapist cannot set another account's password", async () => {
    const res = await request(appAs('therapist', 9)).put('/api/users/7').send({ password: 'a one-time passphrase' });
    expect(res.status).toBe(403);
    expect(accounts.updateAccount).not.toHaveBeenCalled();
  });
});

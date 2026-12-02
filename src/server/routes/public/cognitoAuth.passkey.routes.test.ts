// Staff sign in with a passkey under Cognito (decided 2026-12-02). The rule:
// a staff account gets an app session only from a sign-in whose verified ID
// token says a passkey was used, for a passkey set up through this app. A
// staff password sign-in is held for setup (or refused once a passkey is set
// up); the setup deletes old passkeys, sends the browser to the hosted page,
// and on the way back replaces the password with a random value.
//
// The token exchange, the verifier, the pool calls, the account service and
// the database are mocked: these tests pin what the routes decide.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import session from 'express-session';
import request from 'supertest';

vi.stubEnv('COGNITO_USER_POOL_ID', 'us-west-1_TestPool1');
vi.stubEnv('COGNITO_CLIENT_ID', 'client123');
vi.stubEnv('COGNITO_DOMAIN', 'https://study-test.auth.us-west-1.amazoncognito.com');
vi.stubEnv('APP_URL', 'https://app.test');

const dbMocks = vi.hoisted(() => ({
  getCognitoPasskeyEnrolledAt: vi.fn(),
  getUserByCognitoSub: vi.fn(),
  getUserById: vi.fn(),
  getUserByUsernameForCognito: vi.fn(),
  insertAccountAudit: vi.fn(),
  setCognitoSub: vi.fn(),
  syncRoleFromCognito: vi.fn(),
}));
vi.mock('../../db/index.js', () => dbMocks);

const cognitoMocks = vi.hoisted(() => ({
  exchangeCode: vi.fn(),
  verifyIdToken: vi.fn(),
}));
vi.mock('../../services/cognito.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/cognito.service.js')>();
  return { ...actual, ...cognitoMocks };
});

const adminMocks = vi.hoisted(() => ({ listPasskeys: vi.fn(), deletePasskeys: vi.fn() }));
vi.mock('../../services/cognitoAdmin.service.js', () => adminMocks);
const accountMocks = vi.hoisted(() => ({ completePasskeyEnrolment: vi.fn() }));
vi.mock('../../services/accounts.service.js', () => accountMocks);
vi.mock('../../services/researcherEmail.service.js', () => ({ clearEmailIfIneligible: vi.fn() }));

const { default: cognitoAuthRoutes, decideSignIn } = await import('./cognitoAuth.routes.js');

const SUB = '11111111-2222-3333-4444-555555555555';
const ENROLLED = new Date('2026-12-01T10:00:00Z');
const ENROL_PAGE = '/login?enrol=passkey';
const ADD_PAGE =
  'https://study-test.auth.us-west-1.amazoncognito.com/passkeys/add?client_id=client123&redirect_uri=https%3A%2F%2Fapp.test%2Fapi%2Fauth%2Fcognito%2Fpasskey%2Fdone';

const claims = (over: Record<string, unknown> = {}) => ({
  iss: 'x',
  sub: SUB,
  aud: 'client123',
  token_use: 'id',
  'cognito:username': 'dr_one',
  'cognito:groups': ['therapist'],
  amr: ['pwd'],
  iat: 0,
  exp: 0,
  ...over,
});
const row = (over: Record<string, unknown> = {}) => ({
  userid: 7,
  username: 'dr_one',
  role: 'therapist',
  organization_id: 3,
  is_sandbox: false,
  cognito_sub: SUB,
  ...over,
});

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use(session({ secret: 'test', resave: false, saveUninitialized: true }));
  app.get('/test/session', (req, res) => {
    res.json({
      userId: req.session.userId ?? null,
      userRole: req.session.userRole ?? null,
      mfaVerified: req.session.mfaVerified ?? null,
      enrol: req.session.cognitoEnrol ?? null,
      maxAge: req.session.cookie.originalMaxAge ?? null,
    });
  });
  app.use(cognitoAuthRoutes());
  return app;
}

/** One sign-in through /start and /callback, as the mocks currently describe it. */
async function signIn(agent = request.agent(makeApp())) {
  const start = await agent.get('/api/auth/cognito/start');
  const state = new URL(start.headers.location).searchParams.get('state')!;
  const res = await agent.get('/api/auth/cognito/callback').query({ code: 'c1', state });
  return { agent, res, session: (await agent.get('/test/session')).body };
}

/** A staff member who signed in with a password and is held for setup. */
async function held() {
  const out = await signIn();
  expect(out.res.headers.location).toBe(ENROL_PAGE);
  return out.agent;
}

beforeEach(() => {
  vi.resetAllMocks();
  cognitoMocks.exchangeCode.mockResolvedValue({ id_token: 'the.id.token', access_token: 'ACCESS-STAFF' });
  cognitoMocks.verifyIdToken.mockResolvedValue(claims());
  dbMocks.getUserByCognitoSub.mockResolvedValue(row());
  dbMocks.getUserByUsernameForCognito.mockResolvedValue(null);
  dbMocks.getUserById.mockResolvedValue(row());
  dbMocks.getCognitoPasskeyEnrolledAt.mockResolvedValue(null);
  dbMocks.insertAccountAudit.mockResolvedValue(undefined);
  adminMocks.listPasskeys.mockResolvedValue([]);
  adminMocks.deletePasskeys.mockResolvedValue(0);
  accountMocks.completePasskeyEnrolment.mockResolvedValue(undefined);
});

describe('decideSignIn', () => {
  const STAFF = ['therapist', 'researcher', 'caseworker'];
  it.each(STAFF)('%s: a passkey sign-in with a setup on record gets a session', (role) => {
    expect(decideSignIn({ role, usedPasskey: true, passkeyEnrolledAt: ENROLLED })).toBe('session');
  });
  it.each(STAFF)('%s: a password sign-in with no setup on record is held', (role) => {
    expect(decideSignIn({ role, usedPasskey: false, passkeyEnrolledAt: null })).toBe('hold');
  });
  it.each(STAFF)('%s: a password sign-in with a setup on record is refused', (role) => {
    expect(decideSignIn({ role, usedPasskey: false, passkeyEnrolledAt: ENROLLED })).toBe('passkey_required');
  });
  it.each(STAFF)('%s: a passkey sign-in with no setup on record is refused', (role) => {
    expect(decideSignIn({ role, usedPasskey: true, passkeyEnrolledAt: null })).toBe('passkey_setup_needed');
  });
  it.each(['participant', 'demo'])('%s: any sign-in gets a session', (role) => {
    for (const usedPasskey of [true, false]) {
      for (const passkeyEnrolledAt of [null, ENROLLED]) {
        expect(decideSignIn({ role, usedPasskey, passkeyEnrolledAt })).toBe('session');
      }
    }
  });
});

describe('callback: staff', () => {
  it.each([['swk'], ['hwk']])(
    '1. a passkey sign-in (amr %s) on a set-up account gets a normal session',
    async (amr) => {
      cognitoMocks.verifyIdToken.mockResolvedValue(claims({ amr: [amr] }));
      dbMocks.getCognitoPasskeyEnrolledAt.mockResolvedValue(ENROLLED);
      const { res, session: s } = await signIn();
      expect(res.headers.location).toBe('/admin');
      expect(s).toMatchObject({ userId: 7, userRole: 'therapist', mfaVerified: true, enrol: null });
      // The access token of an ordinary sign-in is kept nowhere and used for nothing.
      expect(adminMocks.listPasskeys).not.toHaveBeenCalled();
      expect(adminMocks.deletePasskeys).not.toHaveBeenCalled();
    },
  );

  it('2. a password sign-in with no passkey set up is held: no session, the access token kept server-side', async () => {
    const { res, session: s } = await signIn();
    expect(res.headers.location).toBe(ENROL_PAGE);
    expect(s.userId).toBeNull();
    expect(s.userRole).toBeNull();
    expect(s.mfaVerified).toBeNull();
    expect(s.enrol).toMatchObject({ userId: 7, username: 'dr_one', accessToken: 'ACCESS-STAFF' });
    // The hold's session row expires with the hold, not a day later.
    expect(s.maxAge).toBe(15 * 60 * 1000);
    // Nothing is deleted or changed until the person presses Continue.
    expect(adminMocks.deletePasskeys).not.toHaveBeenCalled();
    expect(accountMocks.completePasskeyEnrolment).not.toHaveBeenCalled();
  });

  it('2. a hold replaces whatever session the browser had', async () => {
    const app = makeApp();
    const agent = request.agent(app);
    // Someone else was signed in on this browser.
    cognitoMocks.verifyIdToken.mockResolvedValue(claims({ 'cognito:groups': ['participant'] }));
    dbMocks.getUserByCognitoSub.mockResolvedValue(row({ role: 'participant' }));
    expect((await signIn(agent)).session.userId).toBe(7);
    cognitoMocks.verifyIdToken.mockResolvedValue(claims());
    dbMocks.getUserByCognitoSub.mockResolvedValue(row());
    const { res, session: s } = await signIn(agent);
    expect(res.headers.location).toBe(ENROL_PAGE);
    expect(s.userId).toBeNull();
  });

  it('2. a password sign-in that came with no access token is refused, not held', async () => {
    cognitoMocks.exchangeCode.mockResolvedValue({ id_token: 'the.id.token' });
    const { res, session: s } = await signIn();
    expect(res.headers.location).toBe('/login?error=server_error');
    expect(s).toMatchObject({ userId: null, enrol: null });
  });

  it('4. a password sign-in on an account with a passkey set up is refused: no hold, no session', async () => {
    dbMocks.getCognitoPasskeyEnrolledAt.mockResolvedValue(ENROLLED);
    const { res, session: s } = await signIn();
    expect(res.headers.location).toBe('/login?error=passkey_required');
    expect(s).toMatchObject({ userId: null, userRole: null, enrol: null });
  });

  it('4. a password plus an authenticator code is still a password sign-in', async () => {
    // An account that still has TOTP on in the pool is asked for a code after
    // the password; the token then lists more methods, none of them a passkey.
    cognitoMocks.verifyIdToken.mockResolvedValue(claims({ amr: ['pwd', 'mfa', 'otp'] }));
    expect((await signIn()).res.headers.location).toBe(ENROL_PAGE);
    dbMocks.getCognitoPasskeyEnrolledAt.mockResolvedValue(ENROLLED);
    expect((await signIn()).res.headers.location).toBe('/login?error=passkey_required');
  });

  it('a passkey sign-in with no setup on record is refused: an old passkey does not outlive a reset', async () => {
    cognitoMocks.verifyIdToken.mockResolvedValue(claims({ amr: ['swk'] }));
    const { res, session: s } = await signIn();
    expect(res.headers.location).toBe('/login?error=passkey_setup_needed');
    expect(s).toMatchObject({ userId: null, userRole: null, enrol: null });
  });

  it.each([
    ['missing', undefined],
    ['a string', 'swk'],
    ['null', null],
    ['an object', { 0: 'swk' }],
    ['an empty list', []],
  ])('10. amr %s is treated as a password sign-in (fails closed)', async (_label, amr) => {
    cognitoMocks.verifyIdToken.mockResolvedValue(claims({ amr }));
    dbMocks.getCognitoPasskeyEnrolledAt.mockResolvedValue(ENROLLED);
    const { res, session: s } = await signIn();
    expect(res.headers.location).toBe('/login?error=passkey_required');
    expect(s.userId).toBeNull();
  });

  it('10. only the verified ID token is read: amr anywhere else in the token answer or the URL means nothing', async () => {
    cognitoMocks.exchangeCode.mockResolvedValue({
      id_token: 'the.id.token',
      access_token: 'ACCESS-STAFF',
      amr: ['swk'],
    });
    dbMocks.getCognitoPasskeyEnrolledAt.mockResolvedValue(ENROLLED);
    const agent = request.agent(makeApp());
    const start = await agent.get('/api/auth/cognito/start');
    const state = new URL(start.headers.location).searchParams.get('state')!;
    const res = await agent.get('/api/auth/cognito/callback').query({ code: 'c1', state, amr: 'swk' });
    expect(res.headers.location).toBe('/login?error=passkey_required');
  });

  it('refuses the sign-in when the setup record cannot be read (never in on a failed lookup)', async () => {
    cognitoMocks.verifyIdToken.mockResolvedValue(claims({ amr: ['swk'] }));
    dbMocks.getCognitoPasskeyEnrolledAt.mockRejectedValue(new Error('db down'));
    const { res, session: s } = await signIn();
    expect(res.headers.location).toBe('/login?error=server_error');
    expect(s).toMatchObject({ userId: null, enrol: null });
  });
});

describe('callback: role changes', () => {
  it('6. a participant promoted to staff in the pool is held at the next password sign-in', async () => {
    dbMocks.getUserByCognitoSub.mockResolvedValue(row({ role: 'participant' }));
    const { res, session: s } = await signIn();
    expect(dbMocks.syncRoleFromCognito).toHaveBeenCalledWith(7, 'therapist');
    expect(res.headers.location).toBe(ENROL_PAGE);
    expect(s.userId).toBeNull();
  });

  it('6. staff demoted to participant keep signing in with the passkey', async () => {
    cognitoMocks.verifyIdToken.mockResolvedValue(claims({ 'cognito:groups': ['participant'], amr: ['swk'] }));
    dbMocks.getCognitoPasskeyEnrolledAt.mockResolvedValue(ENROLLED);
    const { res, session: s } = await signIn();
    expect(dbMocks.syncRoleFromCognito).toHaveBeenCalledWith(7, 'participant');
    expect(res.headers.location).toBe('/');
    expect(s).toMatchObject({ userId: 7, userRole: 'participant' });
  });
});

describe('callback: participants and demo accounts (unchanged)', () => {
  it.each([
    ['participant', ['pwd']],
    ['participant', ['swk']],
    ['participant', ['hwk']],
    ['participant', undefined],
    ['demo', ['pwd']],
    ['demo', ['swk']],
  ])('7. %s with amr %j gets a session and no setup', async (role, amr) => {
    cognitoMocks.verifyIdToken.mockResolvedValue(claims({ 'cognito:groups': [role], amr }));
    dbMocks.getUserByCognitoSub.mockResolvedValue(row({ role }));
    const { res, session: s } = await signIn();
    expect(res.headers.location).toBe('/');
    expect(s).toMatchObject({ userId: 7, userRole: role, enrol: null });
    // The passkey column is a staff matter: not even read.
    expect(dbMocks.getCognitoPasskeyEnrolledAt).not.toHaveBeenCalled();
  });
});

describe('GET /api/auth/cognito/passkey/status', () => {
  it('says whether a sign-in is held, and for whom, never the token', async () => {
    expect((await request(makeApp()).get('/api/auth/cognito/passkey/status')).body).toEqual({ pending: false });
    const agent = await held();
    const res = await agent.get('/api/auth/cognito/passkey/status');
    expect(res.body).toEqual({ pending: true, username: 'dr_one' });
    expect(JSON.stringify(res.body)).not.toContain('ACCESS');
  });

  it('a hold ends after 15 minutes', async () => {
    const agent = await held();
    const real = Date.now();
    const spy = vi.spyOn(Date, 'now').mockReturnValue(real + 16 * 60 * 1000);
    try {
      expect((await agent.get('/api/auth/cognito/passkey/status')).body).toEqual({ pending: false });
      expect((await agent.post('/api/auth/cognito/passkey/begin').send({})).status).toBe(401);
      expect((await agent.get('/api/auth/cognito/passkey/done')).headers.location).toBe('/login?error=setup_expired');
    } finally {
      spy.mockRestore();
    }
    expect(adminMocks.deletePasskeys).not.toHaveBeenCalled();
    expect(accountMocks.completePasskeyEnrolment).not.toHaveBeenCalled();
  });
});

describe('POST /api/auth/cognito/passkey/begin', () => {
  it('deletes the passkeys already on the account with the held token, then names the hosted add page', async () => {
    adminMocks.deletePasskeys.mockResolvedValue(2);
    const agent = await held();
    const res = await agent.post('/api/auth/cognito/passkey/begin').send({});
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ redirect: ADD_PAGE });
    expect(adminMocks.deletePasskeys).toHaveBeenCalledExactlyOnceWith('ACCESS-STAFF');
    // Still held, still no session, nothing finished.
    expect((await agent.get('/test/session')).body).toMatchObject({ userId: null, enrol: { userId: 7 } });
    expect(accountMocks.completePasskeyEnrolment).not.toHaveBeenCalled();
  });

  it('answers 401 without a held sign-in, and deletes nothing', async () => {
    const res = await request(makeApp()).post('/api/auth/cognito/passkey/begin').send({});
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('enrol_expired');
    expect(adminMocks.deletePasskeys).not.toHaveBeenCalled();
  });

  it('answers 401 for a signed-in session that is not a hold', async () => {
    cognitoMocks.verifyIdToken.mockResolvedValue(claims({ amr: ['swk'] }));
    dbMocks.getCognitoPasskeyEnrolledAt.mockResolvedValue(ENROLLED);
    const { agent } = await signIn();
    expect((await agent.post('/api/auth/cognito/passkey/begin').send({})).status).toBe(401);
    expect(adminMocks.deletePasskeys).not.toHaveBeenCalled();
  });

  it.each([
    [
      'the account set up a passkey from another browser',
      () => dbMocks.getCognitoPasskeyEnrolledAt.mockResolvedValue(ENROLLED),
    ],
    ['the account was deleted', () => dbMocks.getUserById.mockResolvedValue(null)],
    ['the account was renamed', () => dbMocks.getUserById.mockResolvedValue(row({ username: 'someone_else' }))],
    ['the account is no longer staff', () => dbMocks.getUserById.mockResolvedValue(row({ role: 'participant' }))],
  ])('drops the hold and deletes nothing when %s', async (_label, change) => {
    const agent = await held();
    change();
    const res = await agent.post('/api/auth/cognito/passkey/begin').send({});
    expect(res.status).toBe(401);
    expect(adminMocks.deletePasskeys).not.toHaveBeenCalled();
    expect((await agent.get('/test/session')).body.enrol).toBeNull();
  });

  it('answers 502 and names no page when the old passkeys could not be deleted', async () => {
    adminMocks.deletePasskeys.mockRejectedValue(new Error('pool down'));
    const agent = await held();
    const res = await agent.post('/api/auth/cognito/passkey/begin').send({});
    expect(res.status).toBe(502);
    expect(res.body.redirect).toBeUndefined();
    // The hold is kept: the person can try again.
    expect((await agent.get('/test/session')).body.enrol).not.toBeNull();
  });
});

describe('GET /api/auth/cognito/passkey/done', () => {
  it('3. with a passkey in the pool: finishes the setup, clears the hold, audits, and sends the person to sign in', async () => {
    adminMocks.listPasskeys.mockResolvedValue(['cred-1']);
    const agent = await held();
    const res = await agent.get('/api/auth/cognito/passkey/done').query({ result: 'success' });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/login?passkey=ready');
    expect(adminMocks.listPasskeys).toHaveBeenCalledExactlyOnceWith('ACCESS-STAFF');
    expect(accountMocks.completePasskeyEnrolment).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ userid: 7, username: 'dr_one' }),
    );
    // No session comes out of the setup: the person signs in with the passkey.
    expect((await agent.get('/test/session')).body).toMatchObject({ userId: null, userRole: null, enrol: null });
    expect(dbMocks.insertAccountAudit).toHaveBeenCalledExactlyOnceWith({
      action: 'passkey_enrolled',
      targetUserId: 7,
      targetUsername: 'dr_one',
      organizationId: 3,
      actorUserId: 7,
      actorUsername: 'dr_one',
      detail: { role: 'therapist', self: true },
    });
  });

  it('3. does not need (or trust) result=success: the pool is what is asked', async () => {
    adminMocks.listPasskeys.mockResolvedValue(['cred-1']);
    const agent = await held();
    expect((await agent.get('/api/auth/cognito/passkey/done')).headers.location).toBe('/login?passkey=ready');
  });

  it('3. with no passkey in the pool, result=success changes nothing: the hold stays and the page says so', async () => {
    const agent = await held();
    const res = await agent.get('/api/auth/cognito/passkey/done').query({ result: 'success' });
    expect(res.headers.location).toBe('/login?enrol=passkey&setup=none');
    expect(accountMocks.completePasskeyEnrolment).not.toHaveBeenCalled();
    expect(dbMocks.insertAccountAudit).not.toHaveBeenCalled();
    expect((await agent.get('/test/session')).body).toMatchObject({ userId: null, enrol: { userId: 7 } });
  });

  it('3. "Not now" (no parameters, no passkey) keeps the hold too', async () => {
    const agent = await held();
    expect((await agent.get('/api/auth/cognito/passkey/done')).headers.location).toBe(
      '/login?enrol=passkey&setup=none',
    );
    expect((await agent.get('/api/auth/cognito/passkey/status')).body.pending).toBe(true);
  });

  it('without a held sign-in: nothing is asked of the pool and nothing changes', async () => {
    const res = await request(makeApp()).get('/api/auth/cognito/passkey/done').query({ result: 'success' });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/login?error=setup_expired');
    expect(adminMocks.listPasskeys).not.toHaveBeenCalled();
    expect(accountMocks.completePasskeyEnrolment).not.toHaveBeenCalled();
    expect(dbMocks.insertAccountAudit).not.toHaveBeenCalled();
  });

  it('a signed-in session is not a hold: done does nothing for it', async () => {
    cognitoMocks.verifyIdToken.mockResolvedValue(claims({ amr: ['swk'] }));
    dbMocks.getCognitoPasskeyEnrolledAt.mockResolvedValue(ENROLLED);
    const { agent } = await signIn();
    const res = await agent.get('/api/auth/cognito/passkey/done').query({ result: 'success' });
    expect(res.headers.location).toBe('/login?error=setup_expired');
    expect(accountMocks.completePasskeyEnrolment).not.toHaveBeenCalled();
    // And the session it had is untouched.
    expect((await agent.get('/test/session')).body.userId).toBe(7);
  });

  it('a hold whose account set up a passkey elsewhere is dropped, and the password is not touched again', async () => {
    adminMocks.listPasskeys.mockResolvedValue(['cred-1']);
    const agent = await held();
    dbMocks.getCognitoPasskeyEnrolledAt.mockResolvedValue(ENROLLED);
    const res = await agent.get('/api/auth/cognito/passkey/done');
    expect(res.headers.location).toBe('/login?error=setup_expired');
    expect(adminMocks.listPasskeys).not.toHaveBeenCalled();
    expect(accountMocks.completePasskeyEnrolment).not.toHaveBeenCalled();
    expect((await agent.get('/test/session')).body.enrol).toBeNull();
  });

  it('keeps the hold and says the setup failed when the pool cannot be asked', async () => {
    adminMocks.listPasskeys.mockRejectedValue(new Error('pool down'));
    const agent = await held();
    const res = await agent.get('/api/auth/cognito/passkey/done').query({ result: 'success' });
    expect(res.headers.location).toBe('/login?enrol=passkey&setup=failed');
    expect(accountMocks.completePasskeyEnrolment).not.toHaveBeenCalled();
    expect((await agent.get('/test/session')).body).toMatchObject({ userId: null, enrol: { userId: 7 } });
  });

  it('keeps the hold, writes no audit row and gives no "ready" when the setup cannot be finished', async () => {
    adminMocks.listPasskeys.mockResolvedValue(['cred-1']);
    accountMocks.completePasskeyEnrolment.mockRejectedValue(new Error('pool down'));
    const agent = await held();
    const res = await agent.get('/api/auth/cognito/passkey/done');
    expect(res.headers.location).toBe('/login?enrol=passkey&setup=failed');
    expect(dbMocks.insertAccountAudit).not.toHaveBeenCalled();
    expect((await agent.get('/test/session')).body).toMatchObject({ userId: null, enrol: { userId: 7 } });
  });

  it('never puts anything the hosted page sent into the URL it answers with', async () => {
    const agent = await held();
    const res = await agent.get('/api/auth/cognito/passkey/done').query({ result: '<script>', state: 'x' });
    expect(res.headers.location).toBe('/login?enrol=passkey&setup=none');
  });
});

describe('GET /api/auth/cognito/restart', () => {
  it('sends the browser through the hosted sign-out, which comes back to the login page', async () => {
    const res = await request(makeApp()).get('/api/auth/cognito/restart');
    expect(res.status).toBe(302);
    const url = new URL(res.headers.location);
    expect(url.origin + url.pathname).toBe('https://study-test.auth.us-west-1.amazoncognito.com/logout');
    expect(url.searchParams.get('logout_uri')).toBe('https://app.test/login');
  });
});

describe('the TOTP enrolment routes are gone', () => {
  it.each([
    ['get', '/api/auth/cognito/totp/status'],
    ['post', '/api/auth/cognito/totp/begin'],
    ['post', '/api/auth/cognito/totp/verify'],
  ] as const)('%s %s answers 404', async (method, path) => {
    const agent = await held();
    expect((await agent[method](path)).status).toBe(404);
  });
});

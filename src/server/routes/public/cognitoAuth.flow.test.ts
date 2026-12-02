// The whole Cognito sign-in path with only the network and the database
// replaced (ai-therapist-387, 396). The other route tests mock the token
// exchange and the ID-token verifier; this one runs them: a stand-in token
// endpoint signs a real RS256 ID token, the real verifier checks it against
// a stand-in JWKS, and a stand-in pool client answers the admin calls. It
// pins the seams between the modules: the nonce travels start -> token ->
// verifier, how the person signed in is read from the signed token's amr,
// the access token reaches the passkey calls and nothing else, and a staff
// account gets a session only from a passkey set up through this app.
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import express from 'express';
import session from 'express-session';
import request from 'supertest';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';

vi.stubEnv('COGNITO_USER_POOL_ID', 'us-west-1_FlowPool1');
vi.stubEnv('COGNITO_CLIENT_ID', 'flowclient');
vi.stubEnv('COGNITO_CLIENT_SECRET', '');
vi.stubEnv('COGNITO_DOMAIN', 'https://flow.auth.us-west-1.amazoncognito.com');
vi.stubEnv('APP_URL', 'https://app.test');

const users = new Map<number, Record<string, unknown>>();
const dbMocks = vi.hoisted(() => ({
  getCognitoPasskeyEnrolledAt: vi.fn(),
  setCognitoPasskeyEnrolledAt: vi.fn(),
  insertAccountAudit: vi.fn(),
  getUserByCognitoSub: vi.fn(),
  getUserById: vi.fn(),
  getUserByUsernameForCognito: vi.fn(),
  setCognitoSub: vi.fn(),
  syncRoleFromCognito: vi.fn(),
}));
vi.mock('../../db/index.js', () => dbMocks);
vi.mock('../../services/researcherEmail.service.js', () => ({ clearEmailIfIneligible: vi.fn() }));
// accounts.service.ts (the real one runs here) ends therapy sessions through this.
vi.mock('../../services/sessionLifecycle.service.js', () => ({ serverEndSession: vi.fn() }));

const cognito = await import('../../services/cognito.service.js');
const admin = await import('../../services/cognitoAdmin.service.js');
const { default: cognitoAuthRoutes } = await import('./cognitoAuth.routes.js');

const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const stranger = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = pair.publicKey.export({ format: 'jwk' }) as { kty: string; n: string; e: string };
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');

/** What the stand-in hosted page "signed in": set per test. */
let hosted: {
  username: string;
  group: string;
  nonce?: string;
  signWith?: typeof pair.privateKey;
  /** How the hosted page says the person signed in; default a password.
   *  `null` mints a token with no amr claim at all. */
  amr?: string[] | null;
};
let tokenBodies: URLSearchParams[] = [];
/** The pool: the passkeys each username holds, and the passwords set by admin calls. */
const passkeys = new Map<string, Set<string>>();
const passwordsSet = new Map<string, string>();
/** Access tokens the pool has revoked (AdminUserGlobalSignOut). */
const revoked = new Set<string>();
let poolCalls: { name: string; input: Record<string, unknown> }[] = [];

function mintIdToken(nonce: string): string {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: cognito.ISSUER,
    sub: `sub-${hosted.username}`,
    aud: 'flowclient',
    token_use: 'id',
    nonce: hosted.nonce ?? nonce,
    auth_time: now,
    ...(hosted.amr === null ? {} : { amr: hosted.amr ?? ['pwd'] }),
    'cognito:username': hosted.username,
    'cognito:groups': [hosted.group],
    iat: now,
    exp: now + 3600,
  };
  const input = `${b64({ alg: 'RS256', typ: 'JWT', kid: 'k1' })}.${b64(claims)}`;
  const sig = cryptoSign('RSA-SHA256', Buffer.from(input, 'ascii'), hosted.signWith ?? pair.privateKey);
  return `${input}.${sig.toString('base64url')}`;
}

/** The nonce the app sent to the hosted page, by the code handed back. */
const nonceByCode = new Map<string, string>();

beforeEach(() => {
  vi.clearAllMocks();
  users.clear();
  users.set(1, { userid: 1, username: 'dr_flow', role: 'therapist', organization_id: 3, is_sandbox: false });
  users.set(2, { userid: 2, username: 'p_flow', role: 'participant', organization_id: 3, is_sandbox: false });
  const byName = (name: string) => [...users.values()].find((u) => u.username === name) ?? null;
  dbMocks.getUserByCognitoSub.mockImplementation(
    async (sub: string) => [...users.values()].find((u) => u.cognito_sub === sub) ?? null,
  );
  dbMocks.getUserByUsernameForCognito.mockImplementation(async (name: string) => byName(name));
  dbMocks.getUserById.mockImplementation(async (id: number) => users.get(Number(id)) ?? null);
  dbMocks.setCognitoSub.mockImplementation(async (id: number, sub: string) => {
    const u = users.get(Number(id));
    if (u) u.cognito_sub = sub;
  });
  dbMocks.getCognitoPasskeyEnrolledAt.mockImplementation(
    async (id: number) => (users.get(Number(id))?.cognito_passkey_enrolled_at as Date | undefined) ?? null,
  );
  dbMocks.setCognitoPasskeyEnrolledAt.mockImplementation(async (id: number, at: Date | null) => {
    const u = users.get(Number(id));
    if (u) u.cognito_passkey_enrolled_at = at;
  });
  dbMocks.insertAccountAudit.mockResolvedValue(undefined);
  hosted = { username: 'dr_flow', group: 'therapist' };
  tokenBodies = [];
  passkeys.clear();
  passwordsSet.clear();
  revoked.clear();
  poolCalls = [];
  nonceByCode.clear();
  cognito._resetJwks();
  cognito._setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === `${cognito.ISSUER}/.well-known/jwks.json`) {
      return new Response(JSON.stringify({ keys: [{ ...jwk, kid: 'k1', alg: 'RS256', use: 'sig' }] }), { status: 200 });
    }
    if (url === 'https://flow.auth.us-west-1.amazoncognito.com/oauth2/token') {
      const body = new URLSearchParams(String(init?.body));
      tokenBodies.push(body);
      const nonce = nonceByCode.get(body.get('code') ?? '');
      if (nonce === undefined) return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
      return new Response(
        JSON.stringify({ id_token: mintIdToken(nonce), access_token: `access-for-${hosted.username}` }),
        { status: 200 },
      );
    }
    return new Response('{"error":"not_found"}', { status: 404 });
  }) as typeof fetch);
  admin._setClient({
    send: async (command: unknown) => {
      const c = command as { constructor: { name: string }; input: Record<string, unknown> };
      const name = c.constructor.name.replace(/Command$/, '');
      poolCalls.push({ name, input: c.input });
      // The two passkey calls are the signed-in user's own: the pool knows
      // whose they are from the access token.
      if (name === 'ListWebAuthnCredentials' || name === 'DeleteWebAuthnCredential') {
        const token = String(c.input.AccessToken);
        if (revoked.has(token)) throw Object.assign(new Error('revoked'), { name: 'NotAuthorizedException' });
        const mine = passkeys.get(token.replace(/^access-for-/, '')) ?? new Set<string>();
        if (name === 'ListWebAuthnCredentials') return { Credentials: [...mine].map((id) => ({ CredentialId: id })) };
        mine.delete(String(c.input.CredentialId));
        return {};
      }
      if (name === 'AdminSetUserPassword') passwordsSet.set(String(c.input.Username), String(c.input.Password));
      if (name === 'AdminUserGlobalSignOut') revoked.add(`access-for-${String(c.input.Username)}`);
      return {};
    },
  });
});

afterAll(() => admin._setClient(null));

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use(session({ secret: 'test', resave: false, saveUninitialized: true }));
  app.get('/test/session', (req, res) => {
    res.json({
      userId: req.session.userId ?? null,
      userRole: req.session.userRole ?? null,
      held: Boolean(req.session.cognitoEnrol),
    });
  });
  app.use(cognitoAuthRoutes());
  return app;
}

/** Browser leg: /start, the hosted page "signs in" and hands back a code, /callback. */
async function signIn(agent: ReturnType<typeof request.agent>, code = 'code-1') {
  const start = await agent.get('/api/auth/cognito/start');
  const authorize = new URL(start.headers.location);
  expect(authorize.searchParams.get('scope')).toBe('openid aws.cognito.signin.user.admin');
  nonceByCode.set(code, authorize.searchParams.get('nonce')!);
  return agent.get('/api/auth/cognito/callback').query({ code, state: authorize.searchParams.get('state') });
}

describe('Cognito sign-in, end to end over the real token verifier', () => {
  it('a participant signs in: code exchanged with the PKCE verifier, token verified, row linked', async () => {
    hosted = { username: 'p_flow', group: 'participant' };
    const agent = request.agent(makeApp());
    const res = await signIn(agent);
    expect(res.headers.location).toBe('/');
    expect((await agent.get('/test/session')).body).toEqual({ userId: 2, userRole: 'participant', held: false });
    expect(tokenBodies).toHaveLength(1);
    expect(tokenBodies[0].get('grant_type')).toBe('authorization_code');
    expect(tokenBodies[0].get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
    expect(users.get(2)?.cognito_sub).toBe('sub-p_flow');
    // No pool call for a role that signs in with a password.
    expect(poolCalls).toEqual([]);
  });

  /** What the hosted "add a passkey" page does when the person goes through with it. */
  const hostedPageAddsPasskey = (username: string, id: string) => {
    if (!passkeys.has(username)) passkeys.set(username, new Set());
    passkeys.get(username)!.add(id);
  };
  const HELD = { userId: null, userRole: null, held: true };
  const NOBODY = { userId: null, userRole: null, held: false };

  it('a staff member signs in with a password, sets up a passkey, and from then on only the passkey works', async () => {
    // A passkey left over from before a reset: the setup removes it.
    hostedPageAddsPasskey('dr_flow', 'old-device');
    const agent = request.agent(makeApp());
    expect((await signIn(agent)).headers.location).toBe('/login?enrol=passkey');
    expect((await agent.get('/test/session')).body).toEqual(HELD);
    // Nothing has been asked of the pool yet.
    expect(poolCalls).toEqual([]);

    const begin = await agent.post('/api/auth/cognito/passkey/begin').send({});
    expect(begin.status).toBe(200);
    const add = new URL(begin.body.redirect);
    expect(add.origin + add.pathname).toBe('https://flow.auth.us-west-1.amazoncognito.com/passkeys/add');
    expect(add.searchParams.get('client_id')).toBe('flowclient');
    expect(add.searchParams.get('redirect_uri')).toBe('https://app.test/api/auth/cognito/passkey/done');
    expect([...(passkeys.get('dr_flow') ?? [])]).toEqual([]);

    hostedPageAddsPasskey('dr_flow', 'new-device');
    const done = await agent.get('/api/auth/cognito/passkey/done').query({ result: 'success' });
    expect(done.headers.location).toBe('/login?passkey=ready');
    // The setup signs nobody in.
    expect((await agent.get('/test/session')).body).toEqual(NOBODY);
    expect(users.get(1)?.cognito_passkey_enrolled_at).toBeInstanceOf(Date);

    // The access token of that sign-in went to the passkey calls only.
    const withToken = poolCalls.filter((c) => 'AccessToken' in c.input);
    expect(withToken.map((c) => c.name)).toEqual([
      'ListWebAuthnCredentials',
      'DeleteWebAuthnCredential',
      'ListWebAuthnCredentials',
    ]);
    expect(withToken.every((c) => c.input.AccessToken === 'access-for-dr_flow')).toBe(true);
    // The password was replaced, permanently, with a value this test never chose, and the tokens revoked.
    expect(poolCalls.slice(-2)).toMatchObject([
      { name: 'AdminSetUserPassword', input: { Username: 'dr_flow', Permanent: true } },
      { name: 'AdminUserGlobalSignOut', input: { Username: 'dr_flow' } },
    ]);
    expect(passwordsSet.get('dr_flow')).toMatch(/^\S{64,256}$/);
    expect(dbMocks.insertAccountAudit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ action: 'passkey_enrolled', targetUserId: 1, actorUserId: 1 }),
    );
    // Neither the password nor the token reached the audit row.
    expect(JSON.stringify(dbMocks.insertAccountAudit.mock.calls)).not.toContain(passwordsSet.get('dr_flow'));
    expect(JSON.stringify(dbMocks.insertAccountAudit.mock.calls)).not.toContain('access-for');

    // The passkey signs in.
    hosted = { username: 'dr_flow', group: 'therapist', amr: ['swk'] };
    const withPasskey = request.agent(makeApp());
    expect((await signIn(withPasskey, 'code-2')).headers.location).toBe('/admin');
    expect((await withPasskey.get('/test/session')).body).toEqual({ userId: 1, userRole: 'therapist', held: false });

    // A password does not, even one somebody set in the AWS console.
    hosted = { username: 'dr_flow', group: 'therapist', amr: ['pwd'] };
    const withPassword = request.agent(makeApp());
    expect((await signIn(withPassword, 'code-3')).headers.location).toBe('/login?error=passkey_required');
    expect((await withPassword.get('/test/session')).body).toEqual(NOBODY);
  });

  it('"Not now" on the hosted page: no passkey, so the password stays and the sign-in stays held', async () => {
    const agent = request.agent(makeApp());
    await signIn(agent);
    await agent.post('/api/auth/cognito/passkey/begin').send({});
    // The hosted page claims success; the pool has nothing.
    const done = await agent.get('/api/auth/cognito/passkey/done').query({ result: 'success' });
    expect(done.headers.location).toBe('/login?enrol=passkey&setup=none');
    expect((await agent.get('/test/session')).body).toEqual(HELD);
    expect(users.get(1)?.cognito_passkey_enrolled_at ?? null).toBeNull();
    expect(poolCalls.some((c) => c.name === 'AdminSetUserPassword')).toBe(false);
  });

  it('a password sign-in held before the owner set up a passkey can do nothing afterwards', async () => {
    // Someone who knew the first password is held in one browser.
    const other = request.agent(makeApp());
    await signIn(other, 'other-code');
    // The owner sets up a passkey in another.
    const owner = request.agent(makeApp());
    await signIn(owner, 'owner-code');
    await owner.post('/api/auth/cognito/passkey/begin').send({});
    hostedPageAddsPasskey('dr_flow', 'owner-device');
    expect((await owner.get('/api/auth/cognito/passkey/done')).headers.location).toBe('/login?passkey=ready');
    const callsAfterOwner = poolCalls.length;

    // The first browser's hold is over: it cannot delete the owner's passkey or finish a setup.
    expect((await other.post('/api/auth/cognito/passkey/begin').send({})).status).toBe(401);
    expect((await other.get('/api/auth/cognito/passkey/done')).headers.location).toBe('/login?error=setup_expired');
    expect((await other.get('/test/session')).body).toEqual(NOBODY);
    expect(poolCalls).toHaveLength(callsAfterOwner);
    expect([...(passkeys.get('dr_flow') ?? [])]).toEqual(['owner-device']);
  });

  it('a passkey sign-in on a staff account with no setup on record is refused', async () => {
    // After a reset the old device still holds a passkey the pool accepts.
    hostedPageAddsPasskey('dr_flow', 'old-device');
    hosted = { username: 'dr_flow', group: 'therapist', amr: ['swk'] };
    const agent = request.agent(makeApp());
    expect((await signIn(agent)).headers.location).toBe('/login?error=passkey_setup_needed');
    expect((await agent.get('/test/session')).body).toEqual(NOBODY);
    expect(poolCalls).toEqual([]);
  });

  it('a staff token with no amr claim is a password sign-in', async () => {
    users.get(1)!.cognito_passkey_enrolled_at = new Date();
    hosted = { username: 'dr_flow', group: 'therapist', amr: null };
    const agent = request.agent(makeApp());
    expect((await signIn(agent)).headers.location).toBe('/login?error=passkey_required');
    expect((await agent.get('/test/session')).body).toEqual(NOBODY);
  });

  it('a participant who somehow has a passkey signs in with it like with a password', async () => {
    hosted = { username: 'p_flow', group: 'participant', amr: ['swk'] };
    const agent = request.agent(makeApp());
    expect((await signIn(agent)).headers.location).toBe('/');
    expect((await agent.get('/test/session')).body).toEqual({ userId: 2, userRole: 'participant', held: false });
    expect(poolCalls).toEqual([]);
  });

  it('refuses a token minted for another sign-in attempt (nonce) and one signed by another key', async () => {
    hosted = { username: 'p_flow', group: 'participant', nonce: 'someone-elses-nonce' };
    let agent = request.agent(makeApp());
    expect((await signIn(agent)).headers.location).toBe('/login?error=invalid_token');
    expect((await agent.get('/test/session')).body.userId).toBeNull();

    hosted = { username: 'p_flow', group: 'participant', signWith: stranger.privateKey };
    agent = request.agent(makeApp());
    expect((await signIn(agent, 'code-2')).headers.location).toBe('/login?error=invalid_token');
    expect((await agent.get('/test/session')).body.userId).toBeNull();
  });

  it('refuses a code the hosted page never issued', async () => {
    const agent = request.agent(makeApp());
    const start = await agent.get('/api/auth/cognito/start');
    const state = new URL(start.headers.location).searchParams.get('state');
    const res = await agent.get('/api/auth/cognito/callback').query({ code: 'made-up', state });
    expect(res.headers.location).toBe('/login?error=sign_in_failed');
  });

  it('a pool account promoted to staff is held even though the local row still says participant', async () => {
    hosted = { username: 'p_flow', group: 'researcher' };
    const agent = request.agent(makeApp());
    expect((await signIn(agent)).headers.location).toBe('/login?enrol=passkey');
    expect(dbMocks.syncRoleFromCognito).toHaveBeenCalledWith(2, 'researcher');
    expect((await agent.get('/test/session')).body.userId).toBeNull();
  });
});

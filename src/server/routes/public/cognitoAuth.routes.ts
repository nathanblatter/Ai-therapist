// Sign-in through Amazon Cognito (ai-therapist-387).
//
//   GET /api/auth/cognito/config     {enabled}
//   GET /api/auth/cognito/start      302 → the pool's hosted sign-in page (PKCE, state, nonce)
//   GET /api/auth/cognito/callback   ?code&state → exchange, verify, establish the session
//   GET /api/auth/cognito/restart    302 → the hosted page's sign-out, which comes back to /login
//
// Staff sign in with a passkey (decided 2026-12-02). A staff account gets an
// app session only from a sign-in whose verified ID token says a passkey was
// used (`amr` has `swk` or `hwk`) AND whose passkey was set up through this
// app. A password alone never opens a staff session: a staff password sign-in
// gets a short-lived setup state instead, and these finish it:
//
//   GET  /api/auth/cognito/passkey/status   {pending, username?}
//   POST /api/auth/cognito/passkey/begin    deletes the account's old passkeys → {redirect}: the hosted "add a passkey" page
//   GET  /api/auth/cognito/passkey/done     the hosted page comes back here; if the pool now holds a passkey the
//                                           password is replaced with a random value and the person signs in with the passkey
//
// Sign-out stays POST /api/auth/logout (auth.routes.ts), which with Cognito
// configured also returns the hosted page's logout URL for the browser to visit.
//
// The app keeps its express session exactly as before: the callback stamps the
// same fields the legacy login did, after regenerating the session id. The
// password is typed on Cognito's page and never reaches this app.
import { Router, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import { createHash, randomBytes } from 'node:crypto';
import {
  getCognitoPasskeyEnrolledAt,
  getUserByCognitoSub,
  getUserById,
  getUserByUsernameForCognito,
  insertAccountAudit,
  setCognitoSub,
  syncRoleFromCognito,
  type UserRow,
} from '../../db/index.js';
import * as cognito from '../../services/cognito.service.js';
import * as cognitoAdmin from '../../services/cognitoAdmin.service.js';
import { completePasskeyEnrolment } from '../../services/accounts.service.js';
import { clearEmailIfIneligible } from '../../services/researcherEmail.service.js';
import { requiresSecondFactor } from '../../../shared/roles.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('cognitoAuth');

const LOGIN_PAGE = '/login';
const STATE_TTL_MS = 10 * 60 * 1000;
/** How long a staff member has to finish setting up a passkey. Well inside
 *  the access token's 60 minutes. */
const ENROL_TTL_MS = 15 * 60 * 1000;
const ENROL_PAGE = `${LOGIN_PAGE}?enrol=passkey`;
/** The hosted page saved no passkey (the person chose "Not now", or it failed). */
const ENROL_PAGE_NONE = `${ENROL_PAGE}&setup=none`;
/** A passkey may be saved, but the setup could not be finished. */
const ENROL_PAGE_FAILED = `${ENROL_PAGE}&setup=failed`;
const READY_PAGE = `${LOGIN_PAGE}?passkey=ready`;

function destinationFor(role?: string): string {
  return role === 'therapist' || role === 'caseworker' || role === 'researcher' ? '/admin' : '/';
}

function loginError(res: Response, code: string): void {
  res.redirect(302, `${LOGIN_PAGE}?error=${encodeURIComponent(code)}`);
}

function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString('base64url'); // 64 chars, within RFC 7636's 43–128
  const challenge = createHash('sha256').update(verifier, 'ascii').digest('base64url');
  return { verifier, challenge };
}

function requireCognito(_req: Request, res: Response, next: () => void): void {
  if (!cognito.enabled()) {
    res.status(404).json({ error: 'Cognito sign-in is not configured', code: 'not_configured' });
    return;
  }
  next();
}

export type ResolveResult = { user: UserRow } | { error: 'no_role' | 'no_account' };

/** Resolve the local account for verified Cognito claims. The pool holds the
 *  role (exactly one role group, or the sign-in is refused); the local row is
 *  found by the stored Cognito subject, or on the first sign-in by username
 *  (and is linked for next time). The pool has no self-sign-up, so a username
 *  in it was put there by this app or by study staff. */
export async function resolveLocalUser(claims: cognito.CognitoClaims): Promise<ResolveResult> {
  const role = cognito.roleFromGroups(claims['cognito:groups']);
  if (!role) {
    log.warn({ sub: claims.sub, groups: claims['cognito:groups'] }, 'account has no single role group');
    return { error: 'no_role' };
  }
  let user = await getUserByCognitoSub(claims.sub);
  const username = claims['cognito:username'];
  if (!user && username) {
    user = await getUserByUsernameForCognito(username);
    if (user && !user.cognito_sub) {
      await setCognitoSub(user.userid, claims.sub);
      user = { ...user, cognito_sub: claims.sub };
    } else if (user) {
      log.warn({ username: user.username }, 'username matches a row linked to another Cognito subject');
      return { error: 'no_account' };
    }
  }
  if (!user) return { error: 'no_account' };
  // The pool username is this account's address for every later pool call
  // (the password replaced at passkey setup, a reset). A row found by its
  // subject whose username no longer matches would address another pool
  // user, or none: refuse it.
  if (username && username !== user.username) {
    log.warn({ userid: user.userid }, 'pool username differs from the linked local username');
    return { error: 'no_account' };
  }
  if (role !== user.role) {
    await syncRoleFromCognito(user.userid, role);
    // The same rule a role change in User Management applies: a role that may
    // not hold a study address loses it.
    await clearEmailIfIneligible(user.userid, role);
    user = { ...user, role };
  }
  return { user };
}

/** What the callback does with a verified sign-in, once the account and its
 *  role are known. Pure, so every branch is tested by name.
 *
 *   session        establish the app session
 *   hold           staff, password, no passkey set up through this app yet:
 *                  no session, hold the sign-in for passkey setup
 *   passkey_required      staff, password, passkey already set up: refused.
 *                  After setup nobody knows the password, so this is someone
 *                  who set one outside the app (the AWS console).
 *   passkey_setup_needed  staff, passkey, but no setup recorded by this app
 *                  (the account was reset and this is the old passkey, the
 *                  setup never came back to the app, or the passkey was added
 *                  to the pool by another route): refused. Only a password
 *                  sign-in starts a setup, and the setup deletes old passkeys.
 *
 *  Participants and demo accounts get a session however they signed in. */
export type SignInDecision = 'session' | 'hold' | 'passkey_required' | 'passkey_setup_needed';

export function decideSignIn(input: {
  role: string;
  usedPasskey: boolean;
  passkeyEnrolledAt: Date | null;
}): SignInDecision {
  if (!requiresSecondFactor(input.role)) return 'session';
  if (input.usedPasskey) return input.passkeyEnrolledAt ? 'session' : 'passkey_setup_needed';
  return input.passkeyEnrolledAt ? 'passkey_required' : 'hold';
}

/** Establish the app session for a user, the same way the legacy login does:
 *  a fresh session id, browser-scoped state carried over, account fields stamped. */
function establishSession(req: Request, user: UserRow): Promise<void> {
  const carried = {
    ownedSessions: req.session.ownedSessions,
    consentAccepted: req.session.consentAccepted,
    consentVersion: req.session.consentVersion,
    consentAcceptedAt: req.session.consentAcceptedAt,
  };
  return new Promise((resolve, reject) => {
    req.session.regenerate((regenErr) => {
      if (regenErr) return reject(regenErr);
      Object.assign(req.session, carried);
      req.session.userId = user.userid;
      req.session.username = user.username;
      req.session.userRole = user.role;
      req.session.mfaVerified = true;
      if (typeof user.organization_id === 'number') req.session.orgId = user.organization_id;
      req.session.isSandbox = user.is_sandbox === true;
      req.session.save((err) => (err ? reject(err) : resolve()));
    });
  });
}

/** Replace whatever the browser session held with the setup state alone.
 *  Nothing that marks a signed-in session (userId, userRole) is set. */
function establishEnrolment(req: Request, user: UserRow, accessToken: string): Promise<void> {
  return new Promise((resolve, reject) => {
    req.session.regenerate((regenErr) => {
      if (regenErr) return reject(regenErr);
      req.session.cognitoEnrol = {
        userId: user.userid,
        username: user.username,
        accessToken,
        startedAt: Date.now(),
      };
      // The row holds an access token: let the store drop it when the hold
      // ends, not a day later.
      req.session.cookie.maxAge = ENROL_TTL_MS;
      req.session.save((err) => (err ? reject(err) : resolve()));
    });
  });
}

type Hold = NonNullable<Request['session']['cognitoEnrol']>;

function pendingEnrolment(req: Request): Hold | null {
  const e = req.session.cognitoEnrol;
  if (!e) return null;
  if (Date.now() - e.startedAt > ENROL_TTL_MS) {
    delete req.session.cognitoEnrol;
    return null;
  }
  return e;
}

/** A hold is for a staff account with no passkey set up through this app. If
 *  the account has one by now (the owner finished from another browser), was
 *  removed, renamed or is no longer staff, the hold is over: it must not be
 *  able to delete the owner's passkey or finish a setup. Returns the account,
 *  or null when the hold was dropped. Throws if the database cannot be asked. */
async function holdStillValid(req: Request, pending: Hold): Promise<UserRow | null> {
  const user = await getUserById(pending.userId);
  if (user && user.username === pending.username && requiresSecondFactor(user.role)) {
    if (!(await getCognitoPasskeyEnrolledAt(user.userid))) return user;
    log.warn({ userid: pending.userId }, 'held sign-in dropped: the account set up a passkey elsewhere');
  }
  delete req.session.cognitoEnrol;
  return null;
}

/** End a hold for good: a fresh, empty browser session. */
function dropSession(req: Request): Promise<void> {
  return new Promise((resolve, reject) => {
    req.session.regenerate((err) => (err ? reject(err) : resolve()));
  });
}

const ENROL_EXPIRED = { error: 'Sign in again to set up your passkey.', code: 'enrol_expired' };

/** Sign-in starts and callbacks per address in 15 minutes. Generous: a
 *  campus or a clinic can sit behind one address, and every sign-in is one
 *  start and one callback. It bounds a script, not a classroom. Each start
 *  writes a session row, which is what an unbounded caller would fill. */
export const SIGN_IN_LIMIT = 300;
/** Passkey setup calls per address in 15 minutes: each reaches the pool. A
 *  setup is one begin and one done; this bounds how many holds one address
 *  can work through. */
export const ENROL_LIMIT = 40;

function limiter(limit: number, onLimit: (req: Request, res: Response) => void) {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res) => {
      log.warn({ path: req.path }, 'Cognito sign-in rate limit reached for one address');
      onLimit(req, res);
    },
  });
}

export default function cognitoAuthRoutes(): Router {
  const router = Router();
  // Browser navigations: answer with the login page and a reason, not JSON.
  // One counter each: a sign-in is one start and one callback, and sharing a
  // counter would halve the room a campus behind one address has.
  const signInLimiter = limiter(SIGN_IN_LIMIT, (_req, res) => loginError(res, 'too_many_attempts'));
  const callbackLimiter = limiter(SIGN_IN_LIMIT, (_req, res) => loginError(res, 'too_many_attempts'));
  const restartLimiter = limiter(SIGN_IN_LIMIT, (_req, res) => loginError(res, 'too_many_attempts'));
  const enrolLimiter = limiter(ENROL_LIMIT, (_req, res) =>
    res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.', code: 'too_many_attempts' }),
  );
  const enrolDoneLimiter = limiter(ENROL_LIMIT, (_req, res) => loginError(res, 'too_many_attempts'));

  router.get('/api/auth/cognito/config', (_req, res) => {
    res.json({ enabled: cognito.enabled() });
  });

  // Start: stash PKCE verifier, state and nonce on the session, send the
  // browser to the hosted sign-in page.
  router.get('/api/auth/cognito/start', requireCognito, signInLimiter, (req, res) => {
    const { verifier, challenge } = pkcePair();
    const state = randomBytes(24).toString('base64url');
    const nonce = randomBytes(24).toString('base64url');
    req.session.cognitoAuth = { state, verifier, nonce, startedAt: Date.now() };
    req.session.save((err) => {
      if (err) {
        log.error({ err }, 'session save before Cognito start failed');
        return loginError(res, 'server_error');
      }
      res.redirect(302, cognito.authorizeUrl({ state, challenge, nonce }));
    });
  });

  // Sign in afresh: end the hosted page's own session first. It comes back to
  // /login, which starts a new sign-in. Without this a browser the hosted page
  // still remembers is signed in again the same way without being asked, so
  // someone told "use your passkey" would never be offered it.
  router.get('/api/auth/cognito/restart', requireCognito, restartLimiter, (_req, res) => {
    res.redirect(302, cognito.logoutUrl());
  });

  // Callback: exchange the code, verify the ID token, map to the local account.
  router.get('/api/auth/cognito/callback', requireCognito, callbackLimiter, async (req, res) => {
    const { code, state, error } = req.query as Record<string, unknown>;
    const stashed = req.session.cognitoAuth;
    delete req.session.cognitoAuth;
    if (typeof error === 'string' && error) {
      log.warn({ error }, 'Cognito returned an error to the callback');
      return loginError(res, 'sign_in_failed');
    }
    if (
      typeof code !== 'string' ||
      typeof state !== 'string' ||
      !code ||
      !state ||
      !stashed ||
      stashed.state !== state ||
      Date.now() - stashed.startedAt > STATE_TTL_MS
    ) {
      return loginError(res, 'state_mismatch');
    }
    let claims: cognito.CognitoClaims | null;
    let accessToken = '';
    try {
      const tokens = await cognito.exchangeCode(code, stashed.verifier);
      claims = await cognito.verifyIdToken(String(tokens.id_token ?? ''), stashed.nonce);
      accessToken = typeof tokens.access_token === 'string' ? tokens.access_token : '';
    } catch (err) {
      if (err instanceof cognito.CognitoError) {
        log.warn({ err: err.message }, 'Cognito code exchange failed');
        return loginError(res, 'sign_in_failed');
      }
      log.error({ err }, 'Cognito code exchange error');
      return loginError(res, 'server_error');
    }
    if (!claims) return loginError(res, 'invalid_token');
    let resolved: ResolveResult;
    try {
      resolved = await resolveLocalUser(claims);
    } catch (err) {
      log.error({ err }, 'local account lookup failed');
      return loginError(res, 'server_error');
    }
    if ('error' in resolved) {
      log.warn({ sub: claims.sub, username: claims['cognito:username'] }, `Cognito sign-in refused: ${resolved.error}`);
      return loginError(res, resolved.error);
    }
    const { user } = resolved;
    // How the person signed in comes from the verified ID token and nothing
    // else. A token that does not say "passkey" is a password sign-in.
    const usedPasskey = cognito.usedPasskey(claims);
    let passkeyEnrolledAt: Date | null = null;
    if (requiresSecondFactor(user.role)) {
      // If the setup record cannot be read, the sign-in is refused: staff are
      // never let in because a lookup failed.
      try {
        passkeyEnrolledAt = await getCognitoPasskeyEnrolledAt(user.userid);
      } catch (err) {
        log.error({ err, userid: user.userid }, 'could not read the passkey setup of a staff account');
        return loginError(res, 'server_error');
      }
    }
    const decision = decideSignIn({ role: user.role, usedPasskey, passkeyEnrolledAt });
    if (decision === 'passkey_required' || decision === 'passkey_setup_needed') {
      log.warn({ userid: user.userid, role: user.role, usedPasskey }, `staff sign-in refused: ${decision}`);
      return loginError(res, decision);
    }
    if (decision === 'hold') {
      if (!accessToken) {
        log.error({ userid: user.userid }, 'staff password sign-in returned no access token');
        return loginError(res, 'server_error');
      }
      try {
        await establishEnrolment(req, user, accessToken);
      } catch (err) {
        log.error({ err }, 'passkey setup session establish failed');
        return loginError(res, 'server_error');
      }
      log.info({ userid: user.userid, role: user.role }, 'staff password sign-in held for passkey setup');
      return res.redirect(302, ENROL_PAGE);
    }
    try {
      await establishSession(req, user);
    } catch (err) {
      log.error({ err }, 'session establish failed');
      return loginError(res, 'server_error');
    }
    log.info({ userid: user.userid, role: user.role, usedPasskey }, 'signed in via Cognito');
    res.redirect(302, destinationFor(user.role));
  });

  // ── Passkey setup for staff ───────────────────────────────────────────────

  router.get('/api/auth/cognito/passkey/status', requireCognito, (req, res) => {
    const pending = pendingEnrolment(req);
    res.json(pending ? { pending: true, username: pending.username } : { pending: false });
  });

  // The "Continue" button. Deletes every passkey the account already has (this
  // is what makes a reset real: the old device's passkey stops working before
  // a new one is added), then names the hosted page that adds one. JSON, so
  // the page navigates itself; the session cookie is SameSite=Lax, so another
  // site cannot make this POST for a held sign-in.
  router.post('/api/auth/cognito/passkey/begin', requireCognito, enrolLimiter, async (req, res) => {
    const pending = pendingEnrolment(req);
    if (!pending) return res.status(401).json(ENROL_EXPIRED);
    try {
      if (!(await holdStillValid(req, pending))) return res.status(401).json(ENROL_EXPIRED);
      const removed = await cognitoAdmin.deletePasskeys(pending.accessToken);
      if (removed > 0) log.warn({ userid: pending.userId, removed }, 'old passkeys deleted before a passkey setup');
      res.json({ redirect: cognito.passkeyAddUrl() });
    } catch (err) {
      log.error({ err, userid: pending.userId }, 'passkey setup could not start');
      res.status(502).json({ error: 'The sign-in service could not start the setup. Sign in again.' });
    }
  });

  // The hosted "add a passkey" page comes back here. What it says in the URL
  // (`result=success`) is not trusted: the pool is asked whether the account
  // now has a passkey.
  router.get('/api/auth/cognito/passkey/done', requireCognito, enrolDoneLimiter, async (req, res) => {
    const pending = pendingEnrolment(req);
    if (!pending) return loginError(res, 'setup_expired');
    let user: UserRow | null;
    let passkeys: number;
    try {
      user = await holdStillValid(req, pending);
      if (!user) return loginError(res, 'setup_expired');
      passkeys = (await cognitoAdmin.listPasskeys(pending.accessToken)).length;
    } catch (err) {
      log.error({ err, userid: pending.userId }, 'could not check for a passkey after the hosted page');
      return res.redirect(302, ENROL_PAGE_FAILED);
    }
    if (passkeys === 0) {
      log.info({ userid: user.userid }, 'passkey setup came back without a passkey; the sign-in stays held');
      return res.redirect(302, ENROL_PAGE_NONE);
    }
    try {
      await completePasskeyEnrolment(user);
    } catch (err) {
      // The hold stays: "Continue" starts the setup over.
      log.error({ err, userid: user.userid }, 'passkey setup could not be finished');
      return res.redirect(302, ENROL_PAGE_FAILED);
    }
    // From here the account signs in with its passkey. A failure below leaves
    // only a stale hold, which holdStillValid refuses.
    try {
      await dropSession(req);
    } catch (err) {
      log.error({ err, userid: user.userid }, 'could not clear the held sign-in after a passkey setup');
    }
    await insertAccountAudit({
      action: 'passkey_enrolled',
      targetUserId: user.userid,
      targetUsername: user.username,
      organizationId: user.organization_id ?? null,
      actorUserId: user.userid,
      actorUsername: user.username,
      detail: { role: user.role, self: true },
    });
    log.info({ userid: user.userid, role: user.role }, 'passkey set up; the pool password was replaced');
    res.redirect(302, READY_PAGE);
  });

  return router;
}

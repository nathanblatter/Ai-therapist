// Account lifecycle with the sign-in provider in the loop (auth-service-33 for
// Squawk, ai-therapist-396 for Cognito). Every flow that creates, re-passwords,
// re-roles or deletes a user goes through here so the provider's copy of the
// account never drifts from the local row. With no provider configured (local
// dev, tests, CI) these are thin wrappers over the db module.
//
// One provider is mirrored to, never both: Cognito when its variables are set,
// otherwise Squawk when its are (the login page makes the same choice).
//
// Ordering: the local row is written first and the provider call second; a
// provider failure on creation rolls the local row back so the person can
// retry, while a failure on update/delete is logged and surfaced (the local
// change stands, and the next login re-syncs the role from the provider).
//
// The two providers find an account differently. Squawk accounts are found by
// users.squawk_user_id. Pool accounts are found by username: a pool user and
// its row share one, and the row's cognito_sub is only filled in at creation
// or on the first sign-in.
import { randomBytes } from 'node:crypto';
import {
  createUser,
  updateUser,
  deleteUser,
  getUserById,
  setSquawkUserId,
  getSquawkUserId,
  setCognitoSub,
  replaceCognitoSub,
  getCognitoPasskeyEnrolledAt,
  setCognitoPasskeyEnrolledAt,
  getUserByUsernameForCognito,
  deleteSessionsForUser,
  activeSessionIdsForUser,
  type CreateUserOptions,
  type UserRow,
} from '../db/index.js';
import * as squawk from './squawk.service.js';
import * as cognito from './cognito.service.js';
import * as cognitoAdmin from './cognitoAdmin.service.js';
import { clearEmailIfIneligible } from './researcherEmail.service.js';
import { serverEndSession } from './sessionLifecycle.service.js';
import {
  ACCOUNT_CHANGED_END_REASON,
  ACCOUNT_SIGNED_OUT_EVENT,
  accountSignedOutMessage,
  type AccountSignedOutReason,
} from '../../shared/accountSignedOut.js';
import { requiresSecondFactor } from '../../shared/roles.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('accounts');

export class AccountSyncError extends Error {
  constructor(
    message: string,
    public readonly cause?: unknown,
    /** Set when the provider refused the password itself (the person can fix
     *  that by choosing another); routes answer 400 instead of 502. */
    public readonly code?: 'password_rejected',
  ) {
    super(message);
    this.name = 'AccountSyncError';
  }
}

export const NOT_IN_POOL_MESSAGE =
  'This account is not in the sign-in service yet. Set a new password for it to move it there.';

export const PASSWORD_REJECTED_MESSAGE = 'The sign-in service did not accept this password. Choose a different one.';

/** Which provider account changes are mirrored to. Cognito wins when both are
 *  configured; they are never both written. */
function provider(): 'cognito' | 'squawk' | null {
  if (cognito.enabled()) return 'cognito';
  if (squawk.enabled()) return 'squawk';
  return null;
}

/** The therapy sessions (chat or voice) the account has open right now. For a
 *  deletion this is read BEFORE the row goes: deleting a user sets
 *  therapy_sessions.user_id to NULL, and the session could no longer be found
 *  by its owner. Never throws; a failed read is logged and the abandoned-session
 *  sweep ends the session later, as it did before. */
async function liveTherapySessions(userid: number | string): Promise<string[]> {
  const id = Number(userid);
  if (!Number.isInteger(id)) return [];
  try {
    return await activeSessionIdsForUser(id);
  } catch (err) {
    log.error({ err, userid: id }, 'could not read the therapy sessions an account has open');
    return [];
  }
}

/** End the therapy sessions an account was in the middle of, the way any
 *  server-side end does (serverEndSession: status, sideband and chat state
 *  released, redaction, recording, insights, and the notice to the session's
 *  own socket room). Without this the participant's sockets were closed under
 *  them and the session stayed 'active' until the abandoned-session sweep.
 *  The sessions are ended side by side (each can wait seconds for its voice
 *  connection to close), and one that fails never stops another. Never throws. */
async function endLiveTherapySessions(sessionIds: string[], userid: number, message: string): Promise<void> {
  await Promise.all(
    [...new Set(sessionIds)].map(async (sessionId) => {
      // Two saves of the same account at once (a double click, two staff
      // members) both read the session as open. serverEndSession checks the
      // status and then updates it, so both would pass the check and run
      // redaction, insights and evaluation twice: the second one stands down.
      if (endingForAccountChange.has(sessionId)) return;
      endingForAccountChange.add(sessionId);
      try {
        const ended = await serverEndSession(sessionId, {
          endedBy: ACCOUNT_CHANGED_END_REASON,
          reason: ACCOUNT_CHANGED_END_REASON,
          message,
        });
        if (ended) log.info({ userid, sessionId }, 'therapy session ended: the account changed during it');
      } catch (err) {
        log.error({ err, userid, sessionId }, 'could not end a therapy session after an account change');
      } finally {
        endingForAccountChange.delete(sessionId);
      }
    }),
  );
}

/** Therapy sessions this process is ending right now because their account
 *  changed (see endLiveTherapySessions). In memory, so it covers this path in
 *  this process only. */
const endingForAccountChange = new Set<string>();

/** End the app sessions an account holds. A session keeps the role it was
 *  given at sign-in for up to a day, so an account that was deleted, changed
 *  role or had its passkey reset must not keep one.
 *
 *  `accountChange` is given for a real role change or a deletion, and only
 *  then: the browser is told why before its sockets close, and a therapy
 *  session the account was in the middle of is ended cleanly afterwards
 *  (`liveSessionIds`: the open therapy sessions when they had to be read
 *  earlier, for a deletion). A passkey reset gives none: it ends the
 *  app sessions and closes the sockets, and nothing else.
 *
 *  The order matters. Access goes first: app sessions, then the notice, then
 *  the sockets (a demoted researcher's socket sits in the admin broadcast
 *  room). Ending a therapy session can wait seconds for its voice connection
 *  to close, so it comes last and never holds a socket open. Each step runs
 *  whatever happened to the ones before it. Never throws: the account change
 *  it follows has already happened. */
async function endSessions(
  userid: number | string,
  why: string,
  accountChange?: { reason: AccountSignedOutReason; liveSessionIds?: string[] },
): Promise<void> {
  // The stored session holds the numeric id; a route parameter such as "05"
  // would match nothing.
  const id = Number(userid);
  if (!Number.isInteger(id)) return;
  try {
    const ended = await deleteSessionsForUser(id);
    if (ended > 0) log.info({ userid: id, ended }, `app sessions ended: ${why}`);
  } catch (err) {
    log.error({ err, userid: id }, `could not end app sessions after: ${why}`);
  }
  const message = accountChange ? accountSignedOutMessage(accountChange.reason) : null;
  // Tell the page why, then close. The event is written to each socket before
  // the close, and the transport flushes what is queued before it shuts.
  if (accountChange) {
    try {
      globalThis.io?.in(`user:${id}`).emit(ACCOUNT_SIGNED_OUT_EVENT, { reason: accountChange.reason, message });
    } catch (err) {
      log.warn({ err, userid: id }, 'could not tell the sockets of an account why its sessions ended');
    }
  }
  // A socket copies the role at its handshake and keeps its rooms (the admin
  // broadcast room for a researcher) for as long as it lives: close them. A
  // server-side disconnect is final for that page (socket.io-client does not
  // reconnect from it); the person's next request is unauthenticated anyway
  // and sends them to sign in.
  try {
    globalThis.io?.in(`user:${id}`).disconnectSockets(true);
  } catch (err) {
    log.warn({ err, userid: id }, 'could not close the sockets of an account whose sessions ended');
  }
  if (!accountChange || message === null) return;
  try {
    await endLiveTherapySessions(accountChange.liveSessionIds ?? (await liveTherapySessions(id)), id, message);
  } catch (err) {
    log.error({ err, userid: id }, `could not end therapy sessions after: ${why}`);
  }
}

/** Did this update change the account's role? The User Management form sends
 *  the role with every save, so "a role was sent" is not "the role changed";
 *  ending sessions on every save signed people out for fixing an email. */
function roleChanged(before: { role?: string } | null, updates: AccountUpdates): boolean {
  return updates.role !== undefined && before !== null && before.role !== updates.role;
}

function isPoolError(err: unknown, code: cognitoAdmin.CognitoAdminErrorCode): boolean {
  return err instanceof cognitoAdmin.CognitoAdminError && err.code === code;
}

/** Create the pool user for a row that was just inserted. Any failure removes
 *  the row again (cognitoAdmin.createUser has already removed a half-made pool
 *  user), so the same username can be tried again. */
async function registerInPool(user: UserRow, username: string, password: string, role: string): Promise<UserRow> {
  let sub: string | null;
  try {
    ({ sub } = await cognitoAdmin.createUser(username, password, role));
  } catch (err) {
    log.error({ err, username }, 'Cognito account creation failed; rolling back the local row');
    await deleteUser(user.userid).catch((e: unknown) =>
      log.error({ err: e, userid: user.userid }, 'local rollback failed'),
    );
    if (isPoolError(err, 'username_taken')) throw new Error('Username already exists');
    if (isPoolError(err, 'password_rejected')) {
      throw new AccountSyncError(PASSWORD_REJECTED_MESSAGE, err, 'password_rejected');
    }
    throw new AccountSyncError('Sign-in service rejected the new account', err);
  }
  if (!sub) return user;
  try {
    await setCognitoSub(user.userid, sub);
  } catch (err) {
    // Both accounts exist and match by username; the first sign-in records
    // the link. Undoing a finished account over it would be worse.
    log.warn({ err, userid: user.userid }, 'could not record the pool subject; the first sign-in will');
    return user;
  }
  return { ...user, cognito_sub: sub };
}

/** Create the local row and, when a provider is on, the matching password
 *  account there (same username, same password; the role as its Squawk role
 *  or its Cognito role group). */
export async function registerAccount(
  username: string,
  password: string,
  role: string,
  options?: CreateUserOptions,
): Promise<UserRow> {
  const user = options
    ? await createUser(username, password, role, options)
    : await createUser(username, password, role);
  const via = provider();
  if (via === null) return user;
  if (via === 'cognito') return registerInPool(user, username, password, role);
  try {
    const remote = await squawk.createPasswordUser(username, password, role);
    await setSquawkUserId(user.userid, remote.id);
    return { ...user, squawk_user_id: remote.id };
  } catch (err) {
    log.error({ err, username }, 'Squawk account creation failed; rolling back the local row');
    await deleteUser(user.userid).catch((e: unknown) =>
      log.error({ err: e, userid: user.userid }, 'local rollback failed'),
    );
    if (err instanceof squawk.SquawkError && err.code === 'identity_taken') {
      throw new Error('Username already exists');
    }
    throw new AccountSyncError('Sign-in service rejected the new account', err);
  }
}

export interface AccountUpdates {
  username?: string;
  password?: string;
  role?: string;
}

/** Under Cognito, does setting a password for an account with this role reset
 *  its passkey? Staff sign in with a passkey and have no password anyone
 *  knows, so a password set for one is the reset: the person signs in once
 *  with it and sets up a new passkey (cognitoAuth.routes.ts). */
export function passwordSetResetsPasskey(role: string | undefined | null): boolean {
  return provider() === 'cognito' && requiresSecondFactor(role);
}

/** A pool password nobody knows: 64 random characters, plus one of each
 *  character class in case a pool's policy is ever tightened. Never logged,
 *  never stored. */
function unknowablePassword(): string {
  return `${randomBytes(48).toString('base64url')}aA1!`;
}

/** Finish a staff member's passkey setup (the hosted page has saved at least
 *  one passkey for the account: the caller checked). The pool password is
 *  replaced with a random value, so from here the passkey is the only way in,
 *  and only then is the setup recorded: if the record fails the account is
 *  refused, never left with a recorded passkey and a password someone knows.
 *  The local hash is left alone: nothing reads it under Cognito, and it is
 *  what a rollback to the legacy login falls back to. */
export async function completePasskeyEnrolment(user: Pick<UserRow, 'userid' | 'username'>): Promise<void> {
  if (provider() !== 'cognito') {
    throw new AccountSyncError('Passkeys are not managed by the sign-in service in this deployment');
  }
  await cognitoAdmin.setPassword(user.username, unknowablePassword());
  await setCognitoPasskeyEnrolledAt(user.userid, new Date());
  // Ends the hosted page's tokens from the password sign-in, and any other
  // held sign-in for this account. Setup is complete either way.
  await cognitoAdmin
    .globalSignOut(user.username)
    .catch((err: unknown) =>
      log.error({ err, userid: user.userid }, 'could not revoke the pool tokens after a passkey setup'),
    );
}

/** Update the local row, then mirror password and role changes to the pool.
 *  A pool user's username can never change, so a rename is refused while the
 *  pool is the provider. An account the pool does not have (one that existed
 *  before the pool and was never moved, a demo or seeded account) cannot be
 *  mirrored: that is surfaced, not hidden, because the password just set will
 *  not sign anyone in.
 *
 *  A password set is also the passkey reset. It clears the recorded passkey
 *  setup BEFORE the pool is given the password (whatever the role: the two
 *  can then never both be true, a password someone knows and a recorded
 *  passkey), and for a staff account it then revokes the pool tokens and ends
 *  the app sessions, as the old authenticator reset did. */
async function updateInPool(userid: number | string, updates: AccountUpdates): Promise<UserRow> {
  const current = await getUserById(userid);
  if (current && updates.username !== undefined && updates.username !== current.username) {
    throw new Error('Username cannot be changed');
  }
  const updated = await updateUser(userid, updates as Record<string, string>);
  if (updates.role !== undefined) await clearEmailIfIneligible(userid, updates.role);
  if (roleChanged(current, updates)) await endSessions(updated.userid, 'role change', { reason: 'role_changed' });
  if (updates.password === undefined && updates.role === undefined) return updated;
  const username = current?.username ?? updated.username;
  let result = updated;
  try {
    // The account predates the pool. A new password is all a pool user needs,
    // so this is how such an account moves: it is created there now, with the
    // role the row holds after this update.
    let moved = false;
    if (updates.password !== undefined) {
      const enrolledAt = await getCognitoPasskeyEnrolledAt(updated.userid);
      await setCognitoPasskeyEnrolledAt(updated.userid, null);
      try {
        await cognitoAdmin.setPassword(username, updates.password);
      } catch (err) {
        if (isPoolError(err, 'password_rejected') && enrolledAt) {
          // The pool said no, so its password is what it was: the passkey
          // still stands. (Any other failure may have set the password, and
          // the record stays cleared.)
          await setCognitoPasskeyEnrolledAt(updated.userid, enrolledAt).catch((e: unknown) =>
            log.error({ err: e, userid }, 'could not restore the passkey setup time after a refused password'),
          );
        }
        if (!isPoolError(err, 'user_not_found')) throw err;
        result = await moveIntoPool(updated, username, updates.password);
        moved = true;
      }
      if (!moved) await relinkIfPoolUserChanged(updated.userid, username);
    }
    if (!moved && roleChanged(current, updates)) await cognitoAdmin.setRole(username, updates.role!);
    if (updates.password !== undefined && requiresSecondFactor(updated.role)) {
      await afterPasskeyReset(updated, roleChanged(current, updates));
    }
  } catch (err) {
    log.error({ err, userid }, 'Cognito account update failed; the local change stands');
    if (isPoolError(err, 'password_rejected')) {
      throw new AccountSyncError(PASSWORD_REJECTED_MESSAGE, err, 'password_rejected');
    }
    if (isPoolError(err, 'user_not_found')) {
      throw new AccountSyncError(NOT_IN_POOL_MESSAGE, err);
    }
    throw new AccountSyncError('Sign-in service rejected the change', err);
  }
  return result;
}

/** A pool user that was deleted and made again under the same username has a
 *  new subject, and sign-in refuses a row linked to the old one. A password
 *  reset is how a researcher repairs an account, so repair the link then.
 *  Never throws: the password change it follows has succeeded. */
async function relinkIfPoolUserChanged(userid: number | string, username: string): Promise<void> {
  try {
    const [sub, row] = await Promise.all([cognitoAdmin.getUserSub(username), getUserByUsernameForCognito(username)]);
    if (sub && row && row.cognito_sub !== sub) {
      await replaceCognitoSub(userid, sub);
      log.info({ userid }, 'local row relinked to a re-created pool user');
    }
  } catch (err) {
    log.warn({ err, userid }, 'could not check the pool subject after a password change');
  }
}

/** Create the pool user for a row that existed before the pool (or whose pool
 *  user is gone), from a password that was just set for it, and link the row.
 *  Errors propagate to updateInPool's handler; the local row is never removed
 *  here, unlike a failed registration: the account is older than this call. */
async function moveIntoPool(user: UserRow, username: string, password: string): Promise<UserRow> {
  const { sub } = await cognitoAdmin.createUser(username, password, user.role);
  log.info({ userid: user.userid, role: user.role }, 'account created in the Cognito pool on a password change');
  if (!sub) return user;
  try {
    // Any subject the row held is of a pool user that no longer exists.
    await replaceCognitoSub(user.userid, sub);
  } catch (err) {
    log.warn({ err, userid: user.userid }, 'could not record the pool subject of a moved account');
    return user;
  }
  return { ...user, cognito_sub: sub };
}

/** What follows a password set for a staff account (the passkey reset): the
 *  old passkey's owner must not keep a pool token or an app session. The
 *  password is set by now; a failure here is logged, not surfaced as "the
 *  change failed". App sessions and sockets only: a reset is not an account
 *  change, and must not end a therapy session or show the "account changed"
 *  screen (a role change in the same save has already ended them). */
async function afterPasskeyReset(user: UserRow, sessionsAlreadyEnded: boolean): Promise<void> {
  await cognitoAdmin
    .globalSignOut(user.username)
    .catch((err: unknown) =>
      log.warn({ err, userid: user.userid }, 'could not revoke the pool tokens of a reset account'),
    );
  if (!sessionsAlreadyEnded) await endSessions(user.userid, 'passkey reset');
}

/** Update the local row, then mirror password and role changes to the
 *  provider. Usernames cannot change once an account lives in Squawk (they
 *  are its identity): refused up front rather than left to drift. */
export async function updateAccount(userid: number | string, updates: AccountUpdates): Promise<UserRow> {
  const via = provider();
  if (via === 'cognito') return updateInPool(userid, updates);
  // The row as it is now: the name a rename is compared with, and the role a
  // sent role is compared with. Squawk's link is read by its own query:
  // getUserById does not select it (prod has no such column), and reading it
  // from that row is why nothing was mirrored before (ai-therapist-408).
  const current = via === 'squawk' || updates.role !== undefined ? await getUserById(userid) : null;
  const linked = via === 'squawk' ? await getSquawkUserId(userid) : null;
  if (linked && updates.username !== undefined && updates.username !== current?.username) {
    throw new Error('Username cannot be changed');
  }
  const updated = await updateUser(userid, updates as Record<string, string>);
  // Leaving the staff roles drops the account's email (participants are
  // anonymous; ai-therapist-283).
  if (updates.role !== undefined) await clearEmailIfIneligible(userid, updates.role);
  if (roleChanged(current, updates)) await endSessions(updated.userid, 'role change', { reason: 'role_changed' });
  if (!linked) return updated;
  try {
    if (updates.password !== undefined) await squawk.setPassword(linked, updates.password);
    // Only a real change: the form sends the role with every save, and a
    // needless call would fail every edit while the provider is down.
    if (roleChanged(current, updates)) await squawk.setRole(linked, updates.role!);
  } catch (err) {
    log.error({ err, userid }, 'Squawk account update failed');
    throw new AccountSyncError('Sign-in service rejected the change', err);
  }
  return updated;
}

/** Delete locally, then in the pool. A pool user that could not be deleted is
 *  surfaced: it would keep its password and block the username from being
 *  registered again. An account the pool never had is not an error. */
async function removeFromPool(userid: number | string): Promise<UserRow> {
  const live = await liveTherapySessions(userid);
  const deleted = await deleteUser(userid);
  await endSessions(deleted.userid ?? userid, 'account deleted', { reason: 'account_deleted', liveSessionIds: live });
  try {
    await cognitoAdmin.deleteUser(deleted.username);
  } catch (err) {
    if (isPoolError(err, 'user_not_found')) return deleted;
    log.error({ err, userid, username: deleted.username }, 'Cognito account deletion failed; the local row is gone');
    throw new AccountSyncError(
      'The account was deleted here, but its sign-in could not be removed from the sign-in service',
      err,
    );
  }
  return deleted;
}

/** Delete locally, then at the provider (in Squawk its refresh tokens stop
 *  working). */
export async function removeAccount(userid: number | string): Promise<UserRow> {
  const via = provider();
  if (via === 'cognito') return removeFromPool(userid);
  // Read the link before the row goes (its own query: see updateAccount).
  const linked = via === 'squawk' ? await getSquawkUserId(userid) : null;
  // Read before the row goes too: the delete unlinks the account's sessions.
  const live = await liveTherapySessions(userid);
  const deleted = await deleteUser(userid);
  await endSessions(deleted.userid ?? userid, 'account deleted', { reason: 'account_deleted', liveSessionIds: live });
  if (linked) {
    try {
      await squawk.deleteUser(linked);
    } catch (err) {
      if (!(err instanceof squawk.SquawkError && err.status === 404)) {
        log.error({ err, userid, squawkUserId: linked }, 'Squawk account deletion failed; the local row is gone');
      }
    }
  }
  return deleted;
}

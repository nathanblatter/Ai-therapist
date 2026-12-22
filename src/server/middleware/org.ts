// Organization scoping helper (caseworker portal foundation, migration 069).
// Login stamps req.session.orgId; sessions established before 069 shipped get
// a lazy lookup + session write-back here so org scoping works without
// forcing a re-login.
import type { Request } from 'express';
import { getOrganizationIdForUser, getIrbStudyOrgId, getUserOrgScope, logDataAccess } from '../db/index.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('org');

/**
 * The signed-in account has no row any more (deleted while its login session
 * was still alive). Carries status 403 so the error handler denies the request
 * rather than answering 500; routes with their own catch use isAccountGone.
 */
export class AccountGoneError extends Error {
  readonly status = 403;
  readonly code = 'account_not_found';
  constructor() {
    // The text the error handler sends for a non-500 status: no user id.
    super('Access denied');
    this.name = 'AccountGoneError';
  }
}

/** Did orgIdFor refuse because the caller's account row no longer exists? */
export function isAccountGone(err: unknown): err is AccountGoneError {
  return err instanceof AccountGoneError || (err as { code?: string } | null)?.code === 'account_not_found';
}

// One log line and one audit row per account per interval for the
// no-organisation fallback: the answer is not cached, so every request of
// such an account comes through here.
const NO_ORG_NOTE_EVERY_MS = 10 * 60_000;
const NO_ORG_NOTED_MAX = 500;
const noOrgNoted = new Map<number, number>();

/** Test hook: forget which accounts the fallback was noted for. */
export function _resetOrgFallbackNotesForTests(): void {
  noOrgNoted.clear();
}

function noteNoOrganization(userId: number, role: string | null | undefined, irbOrgId: number): void {
  const now = Date.now();
  if (now - (noOrgNoted.get(userId) ?? 0) < NO_ORG_NOTE_EVERY_MS) return;
  if (noOrgNoted.size >= NO_ORG_NOTED_MAX) noOrgNoted.clear();
  noOrgNoted.set(userId, now);
  log.error(
    `User ${userId} has NO organization on its row; served as the study organization (irb-study). ` +
      'Set users.organization_id for this account: nothing else should ever reach this line (migration 069 backfilled every row).',
  );
  // Fire-and-forget, like every row of the data-access audit (it counts its
  // own lost write).
  void logDataAccess({
    accessedBy: userId,
    role: role ?? null,
    action: 'organization_fallback',
    detail: { reason: 'no_organization_on_user_row', served_as_org: irbOrgId, slug: 'irb-study' },
  });
}

/**
 * The caller's organization id.
 *
 * Contract (fail-closed, red-team round 3; tightened by harness audit row 12):
 *   - Unauthenticated request (no session userId): returns null. This is the
 *     ONLY case that returns null.
 *   - User has an organization_id: returns it (cached on the session).
 *   - The user's ROW IS GONE (the account was deleted and this login session
 *     outlived it): THROWS AccountGoneError (status 403). It used to be served
 *     as the irb-study organization, the widest researcher scope there is.
 *   - User has NO organization_id (a legacy row from before the 069 backfill;
 *     the column is NOT NULL wherever 069 ran, so this is not expected):
 *     served as the irb-study default org, the org 069 backfills every pre-org
 *     user into, but never silently: an error-level log line and a row in the
 *     data-access audit (`organization_fallback`), and the answer is NOT
 *     cached on the session, so it is re-decided on the next request.
 *   - Lookup FAILED (db error, or the irb-study org cannot be resolved):
 *     THROWS. Callers must let the error reach their catch/error handler so
 *     the request is refused. A transient failure must never widen a
 *     researcher's org-scoped read to all organizations: consumers must not
 *     treat a thrown error as "unscoped".
 * Nothing is written to the session from any of the failing branches.
 */
export async function orgIdFor(req: Request): Promise<number | null> {
  const session = req.session;
  if (!session?.userId) return null;
  if (typeof session.orgId === 'number') return session.orgId;

  // Any throw below is a resolution FAILURE and must propagate (fail closed).
  const orgId = await getOrganizationIdForUser(session.userId);
  if (typeof orgId === 'number') {
    session.orgId = orgId; // lazy write-back for pre-069 sessions
    return orgId;
  }

  // Null is two different things: no such row, or a row with no organization.
  // One more read tells them apart (a rare path: every login stamps orgId).
  const row = await getUserOrgScope(session.userId);
  if (!row) {
    log.error(`User ${session.userId} has a login session but no account row; request refused`);
    throw new AccountGoneError();
  }
  if (typeof row.organization_id === 'number') {
    // The organization appeared between the two reads.
    session.orgId = row.organization_id;
    return row.organization_id;
  }

  // No org on the row: legacy (pre-backfill) user, irb-study default. Loud,
  // audited, and not cached.
  const irbOrgId = await getIrbStudyOrgId();
  if (typeof irbOrgId === 'number') {
    noteNoOrganization(session.userId, session.userRole, irbOrgId);
    return irbOrgId;
  }

  throw new Error(
    `[org] Could not resolve an organization for user ${session.userId}: ` +
      'no organization_id on the user row and no irb-study org (pre-069 schema?)',
  );
}

/**
 * The organization a client-scoped write should land in: the client's own
 * organization_id when set, otherwise (legacy pre-069 client rows) the
 * caller's org via orgIdFor — with orgIdFor's fail-closed contract (throws on
 * lookup failure; null only for unauthenticated callers). Shared by the
 * escalation/note create paths.
 */
export async function resolveClientOrgId(
  client: { organization_id?: number | null },
  req: Request,
): Promise<number | null> {
  return client.organization_id ?? (await orgIdFor(req));
}

// Ownership checks for therapy sessions. Participants may be anonymous, so a
// session's creator is remembered in their express-session cookie
// (ownedSessions) at creation time; logged-in users are additionally matched
// against the session row's user_id. Staff who do not own the session pass
// only under the organization / caseload rule the admin side applies.
import type { Request } from 'express';
import { canAdminAccessSessionLive } from '../middleware/caseload.js';
import { orgIdFor } from '../middleware/org.js';
import { createLogger } from './logger.js';

const log = createLogger('sessionOwnership');

// Cap the cookie list so long-lived anonymous sessions don't grow unbounded.
const MAX_OWNED = 20;

export function isAdminRole(role?: string | null): boolean {
  return role === 'therapist' || role === 'researcher';
}

/** Remember that the requester created this therapy session. */
export function recordSessionOwnership(req: Request, sessionId: string): void {
  if (!req.session) return;
  const owned = req.session.ownedSessions ?? [];
  if (owned.includes(sessionId)) return;
  req.session.ownedSessions = [...owned.slice(-(MAX_OWNED - 1)), sessionId];
}

/** The session columns the check reads. `owner_organization_id` is the
 *  owner's users.organization_id when the row was loaded with it
 *  (getSessionAccessInfo); leave the property out to have it looked up. */
export interface SessionOwnershipRow {
  // user_id is number | null in practice; SessionAccessInfo types it loosely.
  user_id: number | string | null;
  owner_organization_id?: number | null;
}

/**
 * May this request act on the given therapy session?
 *
 * - The owner always may: matched by the ownedSessions list in their cookie
 *   (anonymous participants, and anyone who started the session in this
 *   browser) or by user_id (logged in).
 * - A researcher who is not the owner may only when the session's owner is in
 *   their organization (an anonymous session: the irb-study organization
 *   only); a therapist only when the owner is on their caseload. This is the
 *   admin side's live-access rule (canAdminAccessSessionLive), so a member of
 *   staff reaches exactly the sessions here that they can open there
 *   (ai-therapist-498; before it, any therapist or researcher passed for any
 *   session).
 * - Everyone else may not. A lookup that fails denies.
 *
 * Asynchronous: ALWAYS await it. (It replaced the synchronous
 * canAccessSession under a new name so that a call written for the old one
 * fails to compile instead of treating a pending promise as "allowed".)
 */
export async function mayAccessSession(
  req: Request,
  session: SessionOwnershipRow,
  sessionId: string,
): Promise<boolean> {
  if ((req.session?.ownedSessions ?? []).includes(sessionId)) return true;
  if (session.user_id != null && session.user_id === req.session?.userId) return true;

  const role = req.session?.userRole;
  if (!isAdminRole(role)) return false;
  try {
    const ownerId = session.user_id == null ? null : Number(session.user_id);
    if (ownerId !== null && !Number.isInteger(ownerId)) return false;
    const callerOrgId = role === 'researcher' ? await orgIdFor(req) : null;
    const ownerOrgId = 'owner_organization_id' in session ? (session.owner_organization_id ?? null) : undefined;
    return await canAdminAccessSessionLive(role ?? undefined, req.session?.userId, ownerId, callerOrgId, ownerOrgId);
  } catch (err) {
    log.error({ err }, `Staff access check failed for session ${sessionId.substring(0, 12)}...; denied`);
    return false;
  }
}

/**
 * Is this request from the session's own participant: the browser that
 * created it, or the logged-in user it belongs to? Staff never pass, whatever
 * their organization. For a write only the participant's browser may make.
 */
export function isSessionOwner(req: Request, session: SessionOwnershipRow, sessionId: string): boolean {
  if ((req.session?.ownedSessions ?? []).includes(sessionId)) return true;
  return session.user_id != null && session.user_id === req.session?.userId;
}

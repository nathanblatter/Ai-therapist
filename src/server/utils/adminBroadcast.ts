// Organization- and caseload-aware admin event fan-out (docs/caseload-rbac.md,
// HIGH-1; organization rooms since ai-therapist-498).
//
// Who receives a participant-linked live event:
//   - researchers of the participant's OWN organization, through that
//     organization's researcher room (researcherRoomForOrg). A session with no
//     owner (anonymous) is IRB-study custody, the same rule the by-id gates
//     apply (middleware/caseload.ts researcherOrgAllows);
//   - therapists with the participant on their caseload (`therapist:<id>`);
//   - for tier='summary' only, the participant's caseworkers.
//
// Researcher rooms (src/server/utils/staffSocketRooms.ts joins them):
//   - 'admin-broadcast': researchers of the irb-study organization. The name
//     predates organizations and is kept on purpose: a deployment whose only
//     researchers are the IRB study team has exactly the room, the members
//     and the events it had before, and two containers running different
//     releases during a blue-green overlap still agree on it. It also carries
//     the system:* health alerts (no participant data), which belong to the
//     study team that operates the platform.
//   - `researchers:org:<id>`: researchers of any other organization.
//   - 'researchers:other-orgs': every researcher socket that is NOT in the
//     irb-study room, whatever its organization. Reached only by the
//     safety-critical fallback and by system alerts.
//   - 'researchers:unscoped': a researcher socket whose organization has not
//     been resolved (yet, or because the lookup is failing). It receives
//     safety-critical events only, until its organization resolves.
//   A researcher socket is in exactly one of 'admin-broadcast',
//   'researchers:other-orgs' and 'researchers:unscoped', so emitting to all
//   three reaches every researcher once.
//
// When the organization of an event CANNOT be determined (the session or user
// lookup failed, the row is missing, the user has no organization):
//   - an ordinary event goes to no researcher at all (isolation wins);
//   - a safety-critical event (isSafetyCriticalEvent: a crisis flag, a page
//     decision, a monitoring failure) goes to EVERY researcher, and the lookup
//     is retried so the participant's own care team is still reached. An
//     isolation failure must never silence a crisis alert; the cost is that,
//     in that failure case only, another organization's researchers see the
//     alert (they still cannot open the session: the by-id gates deny them).
import type { Server as SocketIOServer } from 'socket.io';
import {
  getSessionAccessInfo,
  getTherapistIdsForClient,
  getCaseworkerIdsForClient,
  getUserOrgScope,
  getIrbStudyOrgId,
} from '../db/index.js';

import { createLogger } from './logger.js';
import {
  ADMIN_BROADCAST_ROOM,
  OTHER_ORG_RESEARCHERS_ROOM,
  UNSCOPED_RESEARCHERS_ROOM,
  ALL_RESEARCHER_ROOMS,
  researcherOrgRoom,
  broadcastSystemAlert,
} from './researcherRooms.js';

const log = createLogger('adminBroadcast');

/** The slice of a socket.io Server we need (keeps tests trivial to mock). */
export type AdminBroadcastIo = Pick<SocketIOServer, 'to'>;

export {
  ADMIN_BROADCAST_ROOM,
  OTHER_ORG_RESEARCHERS_ROOM,
  UNSCOPED_RESEARCHERS_ROOM,
  ALL_RESEARCHER_ROOMS,
  researcherOrgRoom,
  broadcastSystemAlert,
};

/**
 * The room holding the researchers of `orgId`: 'admin-broadcast' for the
 * irb-study organization, `researchers:org:<id>` for any other. Throws when
 * the irb-study organization cannot be resolved (database error, pre-069
 * schema): without it an organization cannot be told apart from the study's,
 * so the caller must treat the organization as unknown.
 */
export async function researcherRoomForOrg(orgId: number): Promise<string> {
  const irbOrgId = await getIrbStudyOrgId();
  if (typeof irbOrgId !== 'number') throw new Error('irb-study organization not found');
  return orgId === irbOrgId ? ADMIN_BROADCAST_ROOM : researcherOrgRoom(orgId);
}

/** Per-therapist room a therapist socket joins on connect. */
export function therapistRoom(therapistId: number): string {
  return `therapist:${therapistId}`;
}

/** Per-caseworker room a caseworker socket joins on connect (summary tier). */
export function caseworkerRoom(caseworkerId: number): string {
  return `caseworker:${caseworkerId}`;
}

/**
 * Data tier of an emitted event (docs/caseworker-portal.md section 5).
 * 'full' (the default — fail closed) reaches researcher + therapist rooms
 * only; 'summary' additionally fans out to the client's caseworkers'
 * `caseworker:<id>` rooms. Only call sites whose payloads are transcript-free
 * by construction may pass 'summary'.
 */
export type BroadcastTier = 'full' | 'summary';

// Events a member of staff must see to keep a participant safe: a crisis
// flag or detection, an escalation, a decision about paging, or a failure of
// the monitoring that would raise those. Every `session:crisis-*` and
// `message:crisis-*` event counts, so a crisis event added later is covered
// without being listed here.
const SAFETY_CRITICAL_EVENTS: ReadonlySet<string> = new Set([
  'session:page-decision',
  'session:escalation-requested',
  'session:risk-check-required',
  'session:risk-assessment-degraded',
  'session:moderation-terminated',
  'session:text-handoff',
  'sideband:unmonitored',
  'sideband:attach-failed',
  'sideband:transcript-unverified',
]);

/**
 * Is this a safety-critical event? Such an event is never dropped for want
 * of an organization: see the file header.
 */
export function isSafetyCriticalEvent(event: string): boolean {
  return (
    event.startsWith('session:crisis-') || event.startsWith('message:crisis-') || SAFETY_CRITICAL_EVENTS.has(event)
  );
}

// Participant -> { organization, sandbox } cache, so high-frequency emitters
// (live transcript deltas) do not hit the database per fragment. is_sandbox
// never changes (spec C3); organization_id can (a consumed invite moves a
// participant into the inviter's organization), so entries expire quickly.
// Bounded FIFO. Failures are never cached.
interface CachedScope {
  organizationId: number | null;
  isSandbox: boolean;
  expiresAt: number;
}
const userScopeCache = new Map<number, CachedScope>();
const USER_SCOPE_CACHE_MAX = 1000;
const USER_SCOPE_TTL_MS = 30_000;

/** Test hook: clear the participant organization cache. */
export function clearUserScopeCache(): void {
  userScopeCache.clear();
}

/** Whose event this is, as far as it could be established. */
type EventOwner =
  | { kind: 'user'; userId: number }
  /** A session with no owner (anonymous participant) or a study-level event. */
  | { kind: 'ownerless' }
  | { kind: 'unknown'; reason: string };

/** Which researchers an event goes to. */
type ResearcherAudience =
  | { kind: 'room'; room: string }
  /** A sandbox participant: never streamed to researchers (C13). */
  | { kind: 'none' }
  | { kind: 'unknown'; reason: string };

async function resolveResearcherAudience(owner: EventOwner): Promise<ResearcherAudience> {
  if (owner.kind === 'unknown') return owner;
  // IRB-study custody, like the by-id gates (researcherOrgAllows). No lookup:
  // the room is the irb-study researchers' by construction of its joins.
  if (owner.kind === 'ownerless') return { kind: 'room', room: ADMIN_BROADCAST_ROOM };
  try {
    const cached = userScopeCache.get(owner.userId);
    let scope: { organizationId: number | null; isSandbox: boolean };
    if (cached && cached.expiresAt > Date.now()) {
      scope = cached;
    } else {
      const row = await getUserOrgScope(owner.userId);
      if (!row) return { kind: 'unknown', reason: `user ${owner.userId} not found` };
      scope = { organizationId: row.organization_id, isSandbox: row.is_sandbox };
      userScopeCache.delete(owner.userId);
      if (userScopeCache.size >= USER_SCOPE_CACHE_MAX) {
        const oldest = userScopeCache.keys().next().value;
        if (oldest !== undefined) userScopeCache.delete(oldest);
      }
      userScopeCache.set(owner.userId, { ...scope, expiresAt: Date.now() + USER_SCOPE_TTL_MS });
    }
    if (scope.isSandbox) return { kind: 'none' };
    if (typeof scope.organizationId !== 'number') {
      return { kind: 'unknown', reason: `user ${owner.userId} has no organization` };
    }
    return { kind: 'room', room: await researcherRoomForOrg(scope.organizationId) };
  } catch (err) {
    log.error({ err }, 'Organization lookup failed for an admin event');
    return { kind: 'unknown', reason: 'organization lookup failed' };
  }
}

// One warning per (event, subject) for ordinary events dropped because their
// organization is unknown: a live transcript stream would otherwise write a
// line per fragment. Bounded; cleared wholesale when full.
const droppedLogged = new Set<string>();
const DROPPED_LOG_MAX = 500;

function emitToResearchers(
  io: AdminBroadcastIo,
  event: string,
  payload: unknown,
  audience: ResearcherAudience,
  subject: string,
): void {
  if (audience.kind === 'none') return;
  const critical = isSafetyCriticalEvent(event);
  if (audience.kind === 'room') {
    io.to(audience.room).emit(event, payload);
    // A researcher whose own organization has not resolved is in no
    // organization room; they still get every safety-critical event.
    if (critical) io.to(UNSCOPED_RESEARCHERS_ROOM).emit(event, payload);
    return;
  }
  if (critical) {
    log.error(
      `Safety-critical event ${event} for ${subject} has no resolvable organization (${audience.reason}); ` +
        'sent to every researcher',
    );
    for (const room of ALL_RESEARCHER_ROOMS) io.to(room).emit(event, payload);
    return;
  }
  const key = `${event}|${subject}`;
  if (!droppedLogged.has(key)) {
    if (droppedLogged.size >= DROPPED_LOG_MAX) droppedLogged.clear();
    droppedLogged.add(key);
    log.warn(
      `Event ${event} for ${subject} has no resolvable organization (${audience.reason}); not sent to researchers`,
    );
  }
}

// Pauses between attempts of a lookup that a safety-critical event depends
// on. Ordinary events are never retried.
let criticalRetryDelaysMs: readonly number[] = [250, 1000];

/** Test hook: shorten (or remove) the safety-critical lookup retries. */
export function setCriticalRetryDelaysForTest(delays: readonly number[]): void {
  criticalRetryDelaysMs = delays;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Run a care-team lookup; retried for a safety-critical event only. */
async function lookupForEvent<T>(critical: boolean, lookup: () => Promise<T>): Promise<T> {
  const delays = critical ? criticalRetryDelaysMs : [];
  for (let attempt = 0; ; attempt++) {
    try {
      return await lookup();
    } catch (err) {
      if (attempt >= delays.length) throw err;
      await sleep(delays[attempt]);
    }
  }
}

/** The therapist (and, for tier='summary', caseworker) rooms of a client. */
async function emitToCareTeam(
  io: AdminBroadcastIo,
  event: string,
  payload: unknown,
  participantUserId: number,
  tier: BroadcastTier,
): Promise<void> {
  const critical = isSafetyCriticalEvent(event);
  let therapistIds: number[];
  try {
    therapistIds = await lookupForEvent(critical, () => getTherapistIdsForClient(participantUserId));
  } catch (err) {
    log.error({ err }, `Caseload lookup failed for user ${participantUserId} (event ${event}); therapists skipped`);
    therapistIds = [];
  }
  for (const therapistId of therapistIds) {
    io.to(therapistRoom(therapistId)).emit(event, payload);
  }

  if (tier !== 'summary') return;
  let caseworkerIds: number[];
  try {
    caseworkerIds = await lookupForEvent(critical, () => getCaseworkerIdsForClient(participantUserId));
  } catch (err) {
    log.error({ err }, `Caseworker lookup failed for user ${participantUserId} (event ${event}); caseworkers skipped`);
    return;
  }
  for (const caseworkerId of caseworkerIds) {
    io.to(caseworkerRoom(caseworkerId)).emit(event, payload);
  }
}

async function deliver(
  io: AdminBroadcastIo,
  event: string,
  payload: unknown,
  owner: EventOwner,
  tier: BroadcastTier,
  subject: string,
): Promise<void> {
  emitToResearchers(io, event, payload, await resolveResearcherAudience(owner), subject);
  if (owner.kind === 'user') await emitToCareTeam(io, event, payload, owner.userId, tier);
}

function ownerFromUserId(participantUserId: number | null | undefined): EventOwner {
  if (participantUserId === null || participantUserId === undefined) return { kind: 'ownerless' };
  if (typeof participantUserId !== 'number' || !Number.isFinite(participantUserId)) {
    return { kind: 'unknown', reason: 'participant id is not a number' };
  }
  return { kind: 'user', userId: participantUserId };
}

/**
 * Emit an admin monitoring event for a participant (see the file header for
 * the routing rules).
 *
 * - `participantUserId` a finite number: the researchers of that
 *   participant's organization (none for a sandbox participant, C13), every
 *   therapist with the participant on caseload and, only when
 *   tier='summary', the participant's caseworkers.
 * - `participantUserId` null/undefined: an ownerless event (an anonymous
 *   participant's session, or a study-level notice). IRB-study custody: the
 *   irb-study researchers only, and no care team.
 * - Organization not resolvable: no researcher receives an ordinary event;
 *   every researcher receives a safety-critical one.
 * - A care-team lookup that fails skips those rooms (retried first for a
 *   safety-critical event). Lookup failures are logged, never thrown: an
 *   emit must not crash a service.
 */
export async function broadcastAdminEvent(
  io: AdminBroadcastIo,
  event: string,
  payload: unknown,
  participantUserId: number | null | undefined,
  tier: BroadcastTier = 'full',
): Promise<void> {
  const owner = ownerFromUserId(participantUserId);
  await deliver(io, event, payload, owner, tier, owner.kind === 'user' ? `user ${owner.userId}` : 'an ownerless event');
}

/**
 * Fire-and-forget summary-tier emit for a client-linked event, using the
 * process-global io (no-op before socket setup). The wrapper exists so
 * summary-surface emitters (escalations, signed notes) cannot forget the
 * 'summary' tier and silently drop the client's caseworkers — or, worse,
 * be "fixed" later into a full-tier emit that leaks full-tier payload shapes
 * to caseworker rooms.
 */
export function emitSummaryEvent(event: string, clientId: number, payload: unknown): void {
  if (!global.io) return;
  void broadcastAdminEvent(global.io, event, payload, clientId, 'summary');
}

// Session -> participant user_id cache. A session's user_id is fixed at
// creation, so resolved values never go stale. Bounded FIFO to keep the map
// from growing forever on a long-lived process.
const sessionUserCache = new Map<string, number | null>();
const SESSION_USER_CACHE_MAX = 1000;

/** Test hook: clear the session->user cache. */
export function clearSessionUserCache(): void {
  sessionUserCache.clear();
}

async function resolveSessionOwner(sessionId: string, event: string): Promise<EventOwner> {
  if (sessionUserCache.has(sessionId)) {
    const cached = sessionUserCache.get(sessionId) ?? null;
    return cached === null ? { kind: 'ownerless' } : { kind: 'user', userId: cached };
  }
  try {
    const session = await getSessionAccessInfo(sessionId);
    // A missing row (insert raced or deferred to the logs/batch endpoint) is
    // NOT an anonymous session: nothing says whose it is. It also stays
    // uncached, or every later event for the session, crisis alerts included,
    // would be permanently misrouted.
    if (!session) return { kind: 'unknown', reason: 'session row not found' };
    const raw = session.user_id;
    let userId = raw === null || raw === undefined ? null : Number(raw);
    if (userId !== null && !Number.isFinite(userId)) userId = null;
    if (sessionUserCache.size >= SESSION_USER_CACHE_MAX) {
      const oldest = sessionUserCache.keys().next().value;
      if (oldest !== undefined) sessionUserCache.delete(oldest);
    }
    sessionUserCache.set(sessionId, userId);
    return userId === null ? { kind: 'ownerless' } : { kind: 'user', userId };
  } catch (err) {
    log.error({ err }, `Session owner lookup failed for ${sessionId} (event ${event})`);
    return { kind: 'unknown', reason: 'session lookup failed' }; // do not cache failures
  }
}

/**
 * Like broadcastAdminEvent, but resolves the participant from the session
 * row (therapy_sessions.user_id), with an in-memory cache so high-frequency
 * emitters (live transcript deltas) don't hit the DB per fragment.
 *
 * - Anonymous session (the row exists, user_id NULL): IRB-study custody, the
 *   irb-study researchers only.
 * - Session row missing or the lookup failed: the owner, and so the
 *   organization, is unknown. An ordinary event reaches nobody. A
 *   safety-critical event goes to every researcher at once, and the lookup is
 *   then retried so the participant's therapists (and caseworkers, for
 *   tier='summary') still receive it when the database answers.
 */
export async function broadcastAdminEventForSession(
  io: AdminBroadcastIo,
  event: string,
  payload: unknown,
  sessionId: string,
  tier: BroadcastTier = 'full',
): Promise<void> {
  const subject = `session ${sessionId.substring(0, 12)}`;
  let owner = await resolveSessionOwner(sessionId, event);
  if (owner.kind !== 'unknown' || !isSafetyCriticalEvent(event)) {
    await deliver(io, event, payload, owner, tier, subject);
    return;
  }
  // Safety-critical, owner unknown: every researcher first, without waiting.
  emitToResearchers(io, event, payload, owner, subject);
  for (const delay of criticalRetryDelaysMs) {
    await sleep(delay);
    owner = await resolveSessionOwner(sessionId, event);
    if (owner.kind !== 'unknown') break;
  }
  // Researchers already have it; only the care team is still owed.
  if (owner.kind === 'user') await emitToCareTeam(io, event, payload, owner.userId, tier);
}

/**
 * Kick a therapist's live sockets out of a client's session rooms after an
 * unassignment (docs/caseload-rbac.md revocation semantics): future emits
 * already re-resolve the caseload per event, but session-room membership
 * (live unredacted transcripts) is only checked at join time.
 */
export async function revokeTherapistSessionRooms(
  io: {
    in: (room: string) => { fetchSockets: () => Promise<Array<{ rooms: Set<string>; leave: (room: string) => void }>> };
  },
  therapistId: number,
  clientId: number,
): Promise<void> {
  try {
    const sockets = await io.in(therapistRoom(therapistId)).fetchSockets();
    for (const socket of sockets) {
      for (const room of socket.rooms) {
        if (!room.startsWith('session:')) continue;
        const sessionId = room.slice('session:'.length);
        try {
          const session = await getSessionAccessInfo(sessionId);
          const ownerId = session && session.user_id != null ? Number(session.user_id) : null;
          if (ownerId === clientId) socket.leave(room);
        } catch (err) {
          log.error({ err }, `revoke lookup failed for ${sessionId}`);
        }
      }
    }
  } catch (err) {
    log.error({ err }, 'revokeTherapistSessionRooms failed');
  }
}

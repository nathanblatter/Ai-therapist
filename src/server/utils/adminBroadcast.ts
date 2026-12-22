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
//     is retried so the participant's own care team is still reached. It
//     never waits on a slow or failing lookup for more than a moment
//     (`criticalWaitMs`), and a participant already seen keeps their last
//     known organization while lookups fail (see the cache below). An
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
  'sideband:error',
  'sideband:disconnected',
  'session:eligibility-violation',
  // A safety tool (escalate_to_human, the crisis card, the risk check) the
  // model called outside what it was offered, or unreadably (ai-therapist-497).
  'session:safety-tool-anomaly',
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

/** Whose event this is, as far as it could be established. */
type EventOwner =
  | { kind: 'user'; userId: number }
  /** A session with no owner (anonymous participant) or a study-level event. */
  | { kind: 'ownerless' }
  | { kind: 'unknown'; reason: string };

/** Which researchers an event goes to. */
type KnownAudience =
  | { kind: 'room'; room: string }
  /** A sandbox participant: never streamed to researchers (C13). */
  | { kind: 'none' };
type UnknownAudience = { kind: 'unknown'; reason: string };
type ResearcherAudience = KnownAudience | UnknownAudience;

// How the lookups behind an emit are timed. A test shortens them.
const timing = {
  /** How long a safety-critical event waits for a lookup it has no cached
   *  answer for, before it goes to every researcher instead. Long enough for
   *  a healthy database to answer (so a crisis alert is not sent to every
   *  organization merely because the process just started), far shorter than
   *  a failing lookup takes to give up (seconds). */
  criticalWaitMs: 250,
  /** After a lookup fails, or finds nothing, it is not issued again for the
   *  same participant or session for this long: a transcript stream must not
   *  put a query per fragment on a struggling pool. */
  backoffMs: 2000,
  /** An ordinary event for a session whose row is not there yet (the insert
   *  raced the first event) looks once more after this long. */
  missingRowRetryMs: 400,
  /** Pauses between further attempts for a safety-critical event. */
  criticalRetryDelaysMs: [250, 1000] as readonly number[],
};
const DEFAULT_TIMING = { ...timing };

/** Test hook: shorten (or restore, with no argument) the lookup timings. */
export function setBroadcastTimingForTest(overrides?: Partial<typeof timing>): void {
  Object.assign(timing, DEFAULT_TIMING, overrides ?? {});
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** `pending`, or `fallback` if it has not settled within `ms`. */
function within<T>(pending: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    void pending.then((value) => {
      clearTimeout(timer);
      resolve(value);
    });
  });
}

// Participant -> researcher audience (their organization's room, or none for
// a sandbox account), so high-frequency emitters (live transcript deltas) do
// not hit the database per fragment.
//
// - An entry older than 30 seconds is still USED, and refreshed in the
//   background: an emit never waits on a refresh.
// - If the refresh fails, the last known entry stays in use, however old
//   (stale-while-error): a database problem must not blind the researchers
//   of sessions already in progress. Only a participant with no entry at all
//   is "unknown" while the lookup fails.
// - One lookup per participant at a time (single flight), and after a failure
//   none for `backoffMs`.
// Nothing in the application changes users.organization_id after the account
// is created (an invite creates the account in the inviter's organization);
// invalidateUserOrgScope is there for anything that ever does.
interface ScopeEntry {
  audience: KnownAudience;
  fetchedAt: number;
  /** No background refresh before this time (set when one fails). */
  refreshAfter: number;
}
const userScopeCache = new Map<number, ScopeEntry>();
const userScopeInflight = new Map<number, Promise<ResearcherAudience>>();
const userScopeUnknown = new Map<number, { audience: UnknownAudience; until: number }>();
const USER_SCOPE_CACHE_MAX = 1000;
const USER_SCOPE_TTL_MS = 30_000;

/** Test hook: clear the participant organization cache. */
export function clearUserScopeCache(): void {
  userScopeCache.clear();
  userScopeInflight.clear();
  userScopeUnknown.clear();
}

/**
 * Forget what is cached about a participant's organization. Call it from any
 * code that changes users.organization_id, so the participant's next event is
 * routed by the new organization and not the old one.
 */
export function invalidateUserOrgScope(userId: number): void {
  userScopeCache.delete(userId);
  userScopeUnknown.delete(userId);
}

function rememberUnknown<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.size >= USER_SCOPE_CACHE_MAX) map.clear();
  map.set(key, value);
}

/** Read a participant's audience from the database (single flight). */
function fetchUserAudience(userId: number): Promise<ResearcherAudience> {
  const inflight = userScopeInflight.get(userId);
  if (inflight) return inflight;
  const lookup = (async (): Promise<ResearcherAudience> => {
    try {
      const row = await getUserOrgScope(userId);
      let audience: ResearcherAudience;
      if (!row) audience = { kind: 'unknown', reason: `user ${userId} not found` };
      else if (row.is_sandbox) audience = { kind: 'none' };
      else if (typeof row.organization_id !== 'number') {
        audience = { kind: 'unknown', reason: `user ${userId} has no organization` };
      } else audience = { kind: 'room', room: await researcherRoomForOrg(row.organization_id) };

      if (audience.kind === 'unknown') {
        // A definite answer, not a failure: nothing older is trusted over it.
        userScopeCache.delete(userId);
        rememberUnknown(userScopeUnknown, userId, { audience, until: Date.now() + timing.backoffMs });
        return audience;
      }
      userScopeUnknown.delete(userId);
      userScopeCache.delete(userId);
      if (userScopeCache.size >= USER_SCOPE_CACHE_MAX) {
        const oldest = userScopeCache.keys().next().value;
        if (oldest !== undefined) userScopeCache.delete(oldest);
      }
      userScopeCache.set(userId, { audience, fetchedAt: Date.now(), refreshAfter: 0 });
      return audience;
    } catch (err) {
      log.error({ err }, `Organization lookup failed for user ${userId}`);
      const audience: UnknownAudience = { kind: 'unknown', reason: 'organization lookup failed' };
      const entry = userScopeCache.get(userId);
      if (entry) entry.refreshAfter = Date.now() + timing.backoffMs;
      else rememberUnknown(userScopeUnknown, userId, { audience, until: Date.now() + timing.backoffMs });
      return audience;
    } finally {
      userScopeInflight.delete(userId);
    }
  })();
  userScopeInflight.set(userId, lookup);
  return lookup;
}

/**
 * The researchers an owner's event goes to. Never waits when the participant
 * has a cached entry. Without one, an ordinary event waits for the lookup; a
 * safety-critical event waits `criticalWaitMs` at most and is otherwise
 * "unknown" (which sends it to every researcher).
 */
async function resolveResearcherAudience(owner: EventOwner, critical: boolean): Promise<ResearcherAudience> {
  if (owner.kind === 'unknown') return owner;
  // IRB-study custody, like the by-id gates (researcherOrgAllows). No lookup:
  // the room is the irb-study researchers' by construction of its joins.
  if (owner.kind === 'ownerless') return { kind: 'room', room: ADMIN_BROADCAST_ROOM };

  const now = Date.now();
  const entry = userScopeCache.get(owner.userId);
  if (entry) {
    if (now - entry.fetchedAt > USER_SCOPE_TTL_MS && now >= entry.refreshAfter) void fetchUserAudience(owner.userId);
    return entry.audience;
  }
  const unknown = userScopeUnknown.get(owner.userId);
  if (unknown && unknown.until > now) return unknown.audience;
  const pending = fetchUserAudience(owner.userId);
  if (!critical) return pending;
  return within(pending, timing.criticalWaitMs, { kind: 'unknown', reason: 'organization lookup still pending' });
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

/** Run a care-team lookup; retried for a safety-critical event only. */
async function lookupForEvent<T>(critical: boolean, lookup: () => Promise<T>): Promise<T> {
  const delays = critical ? timing.criticalRetryDelaysMs : [];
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
  const audience = await resolveResearcherAudience(owner, isSafetyCriticalEvent(event));
  emitToResearchers(io, event, payload, audience, subject);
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
// from growing forever on a long-lived process. A session that could not be
// resolved (lookup failed, row not there) is remembered as unknown for
// `backoffMs`, and one lookup runs per session at a time.
const sessionUserCache = new Map<string, number | null>();
const sessionInflight = new Map<string, Promise<EventOwner>>();
const sessionUnknown = new Map<string, { owner: EventOwner; until: number }>();
const SESSION_USER_CACHE_MAX = 1000;
const SESSION_ROW_MISSING = 'session row not found';

/** Test hook: clear the session->user cache. */
export function clearSessionUserCache(): void {
  sessionUserCache.clear();
  sessionInflight.clear();
  sessionUnknown.clear();
}

function cachedSessionOwner(sessionId: string): EventOwner | null {
  if (!sessionUserCache.has(sessionId)) return null;
  const cached = sessionUserCache.get(sessionId) ?? null;
  return cached === null ? { kind: 'ownerless' } : { kind: 'user', userId: cached };
}

/** One read of the session row. */
async function readSessionOwner(sessionId: string, event: string): Promise<EventOwner> {
  try {
    const session = await getSessionAccessInfo(sessionId);
    // A missing row (insert raced or deferred to the logs/batch endpoint) is
    // NOT an anonymous session: nothing says whose it is. It is never cached
    // as resolved, or every later event for the session, crisis alerts
    // included, would be permanently misrouted.
    if (!session) return { kind: 'unknown', reason: SESSION_ROW_MISSING };
    const raw = session.user_id;
    let userId = raw === null || raw === undefined ? null : Number(raw);
    if (userId !== null && !Number.isFinite(userId)) userId = null;
    if (sessionUserCache.size >= SESSION_USER_CACHE_MAX) {
      const oldest = sessionUserCache.keys().next().value;
      if (oldest !== undefined) sessionUserCache.delete(oldest);
    }
    sessionUserCache.set(sessionId, userId);
    sessionUnknown.delete(sessionId);
    return userId === null ? { kind: 'ownerless' } : { kind: 'user', userId };
  } catch (err) {
    log.error({ err }, `Session owner lookup failed for ${sessionId} (event ${event})`);
    return { kind: 'unknown', reason: 'session lookup failed' };
  }
}

/**
 * Whose session this is: from the cache, else one shared lookup. A row that
 * is not there yet is looked for once more after `missingRowRetryMs`; a
 * lookup that fails is not repeated here (the pool is struggling).
 */
function resolveSessionOwner(sessionId: string, event: string): Promise<EventOwner> {
  const cached = cachedSessionOwner(sessionId);
  if (cached) return Promise.resolve(cached);
  const unknown = sessionUnknown.get(sessionId);
  if (unknown && unknown.until > Date.now()) return Promise.resolve(unknown.owner);
  const inflight = sessionInflight.get(sessionId);
  if (inflight) return inflight;
  const lookup = (async (): Promise<EventOwner> => {
    try {
      let owner = await readSessionOwner(sessionId, event);
      if (owner.kind === 'unknown' && owner.reason === SESSION_ROW_MISSING) {
        await sleep(timing.missingRowRetryMs);
        owner = await readSessionOwner(sessionId, event);
      }
      if (owner.kind === 'unknown') {
        rememberUnknown(sessionUnknown, sessionId, { owner, until: Date.now() + timing.backoffMs });
      }
      return owner;
    } finally {
      sessionInflight.delete(sessionId);
    }
  })();
  sessionInflight.set(sessionId, lookup);
  return lookup;
}

/**
 * Like broadcastAdminEvent, but resolves the participant from the session
 * row (therapy_sessions.user_id), with an in-memory cache so high-frequency
 * emitters (live transcript deltas) don't hit the DB per fragment.
 *
 * - Anonymous session (the row exists, user_id NULL): IRB-study custody, the
 *   irb-study researchers only.
 * - Session row missing or the lookup failed: the owner, and so the
 *   organization, is unknown. An ordinary event waits for one more look at a
 *   missing row and then reaches nobody. A safety-critical event waits
 *   `criticalWaitMs` at most, then goes to every researcher; the lookup is
 *   retried so the participant's therapists (and caseworkers, for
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
  const pending = resolveSessionOwner(sessionId, event);
  if (!isSafetyCriticalEvent(event)) {
    await deliver(io, event, payload, await pending, tier, subject);
    return;
  }
  let owner = await within<EventOwner>(pending, timing.criticalWaitMs, {
    kind: 'unknown',
    reason: 'session lookup still pending',
  });
  if (owner.kind !== 'unknown') {
    await deliver(io, event, payload, owner, tier, subject);
    return;
  }
  // Safety-critical, owner unknown: every researcher now, without waiting.
  emitToResearchers(io, event, payload, owner, subject);
  owner = await pending;
  for (const delay of timing.criticalRetryDelaysMs) {
    if (owner.kind !== 'unknown') break;
    await sleep(delay);
    owner = cachedSessionOwner(sessionId) ?? (await readSessionOwner(sessionId, event));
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

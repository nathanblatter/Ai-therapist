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
//     safety-critical events only, as the minimal payload (below), until its
//     organization resolves.
//   A researcher socket is in exactly one of 'admin-broadcast',
//   'researchers:other-orgs' and 'researchers:unscoped', so emitting to all
//   three reaches every researcher once.
//
// When the organization of an event CANNOT be determined (the session or user
// lookup failed, the row is missing, the user has no organization):
//   - an ordinary event goes to no researcher at all (isolation wins);
//   - a safety-critical event (isSafetyCriticalEvent: a crisis flag, a page
//     decision, a monitoring failure) goes to EVERY researcher at once, so
//     nobody who must act is blinded, but as a MINIMAL payload
//     (utils/staffEventClasses.ts minimalPayload): every operational fact is
//     kept (which session, the outcome of a paging decision, severity, score,
//     level, times) and `message` says what happened and what to do in fixed
//     words built from those fields, so "page NOT delivered" and "NOT
//     RECORDED: enter it by hand" still reach whoever must act. Identity and
//     content are removed (usernames, user ids, transcript text, factors,
//     free text), and the alert is marked UNCONFIRMED (`redaction_withheld`,
//     reason 'organization_unknown', with an `alertId`). The lookup is then
//     retried (bounded: `criticalRetryDelaysMs` then
//     `orgUnknownFollowUpDelaysMs`) and the alert ends in exactly one of
//     three ways, recorded as an `org_unknown_broadcast` integrity event on
//     the session:
//       delivered            the organization resolved: the FULL event goes to
//                            its researchers and the participant's care team,
//                            as a late copy (`feed_delivery`: which alert it
//                            completes and how old the event is, so a
//                            receiver does not let it overwrite newer state);
//       sandbox_retracted    the participant is a sandbox account, whose
//                            events are never streamed: every researcher is
//                            sent 'staff:alert-retracted' for that `alertId`
//                            and the admin client removes the alert;
//       irb_study_fallback   nothing resolved after the last attempt: the FULL
//                            event goes to the irb-study researchers, so that
//                            somebody holds the whole alert. The study team is
//                            the fallback because it already has custody of
//                            every session with no owner, operates the
//                            platform (it receives the system alerts and
//                            carries the on-call pager), and is the one
//                            organization every deployment has. The cost is
//                            that the study team may see the content of one
//                            safety-critical event of another organization's
//                            participant during a database outage; the
//                            alternative is that nobody does.
//     An event never waits on a slow or failing lookup for more than a moment
//     (`criticalWaitMs`), and a participant already seen keeps their last
//     known organization while lookups fail (see the cache below; a cached
//     "sandbox" answer is not kept the same way). An isolation failure must
//     never silence a crisis alert, and it no longer shows another
//     organization's researchers who it is about or what was said.
//
// The `org_unknown_broadcast` record is written through
// services/heldIntegrityEvents.ts: the lookup that failed and the write share
// a database, so a write the database refuses is counted as a lost safety
// write at once, held in memory and written when the database answers.
//
// THE CARE TEAM (therapists; caseworkers for tier='summary') is looked up per
// event. When that lookup fails for a safety-critical event, or the session's
// owner never resolves (so the care team cannot be named at all), the care
// team was NOT notified, and that is no longer a log line only:
//   - the lookup is retried in the background (`orgUnknownFollowUpDelaysMs`);
//     if it then answers, the care team gets the event as a late copy;
//   - the outcome is a `care_team_not_notified` integrity event on the session
//     (reason caseload_lookup_failed or session_owner_unresolved; detail
//     outcome delivered_late or not_delivered), written the same held way;
//   - when it was not delivered, the researchers who hold the alert (the
//     participant's organization; the study team when the organization never
//     resolved) get a staff notice on the session saying so
//     (`session:crisis-harness-state`, status care_team_not_notified).
// An ordinary event whose care-team lookup fails is still skipped for the
// care team (a transcript stream must not queue retries on a failing pool);
// it is recorded once per session per ten minutes.
//
// The researcher redaction gate (system_config.researcher_redaction_gate,
// docs/data-access-boundary.md section 8) applies to session events sent to a
// researcher room: see utils/staffFeedGate.ts. With the gate OFF nothing in
// this file consults it and delivery is what it was. With it ON a
// content-bearing event (utils/staffEventClasses.ts) reaches a researcher in
// full only when the transcript route would serve that researcher raw content
// of that session now; otherwise the same event arrives with its content
// fields removed and a `redaction_withheld` marker. No event is ever dropped
// by the gate, and therapist and caseworker rooms are never touched by it.
import { randomBytes } from 'node:crypto';
import type { Server as SocketIOServer } from 'socket.io';
import {
  getSessionAccessInfo,
  getTherapistIdsForClient,
  getCaseworkerIdsForClient,
  getUserOrgScope,
  getIrbStudyOrgId,
} from '../db/index.js';

import { createLogger } from './logger.js';
import { flushHeldIntegrityEvents, noteIntegrityEventHeld } from '../services/heldIntegrityEvents.js';
import { noteUnconfirmedDutyDelivery } from '../services/gateStateOutage.js';
import {
  gateAltersPayload,
  lateCopy,
  minimalPayload,
  setUnclassifiedFieldReporter,
  withheldPayload,
  type MinimalAlert,
} from './staffEventClasses.js';
import { STAFF_ALERT_RETRACTED_EVENT, type StaffAlertRetraction } from '../../shared/staffFeed.js';
import { HARNESS_STATE_EVENT, harnessStateLine } from '../../shared/harnessStateNotice.js';
import { isHarnessReservedName } from './harnessReservedNames.js';
import { isPagerBlankedHarnessProcess } from './pagerBlankedProcess.js';
import {
  FEED_STATE_READ_TIMEOUT_MS,
  contentRoom,
  dutyKnownNoWithheldRoom,
  dutyKnownRoom,
  expireDueMemberships,
  feedPlanForSession,
  noWithheldRoom,
  noteCrisisSignalForFeed,
  staffFeedGateOn,
  unconfirmedDutyHolds,
  type FeedPlan,
} from './staffFeedGate.js';
import {
  ADMIN_BROADCAST_ROOM,
  OTHER_ORG_RESEARCHERS_ROOM,
  UNSCOPED_RESEARCHERS_ROOM,
  ALL_RESEARCHER_ROOMS,
  researcherOrgRoom,
  broadcastSystemAlert,
} from './researcherRooms.js';

const log = createLogger('adminBroadcast');

// A payload field no classification lists is withheld from a researcher the
// gate would not serve (utils/staffEventClasses.ts): say so once per field, so
// an operational field added without a classification is found.
setUnclassifiedFieldReporter((event, field) =>
  log.warn(
    `Staff event ${event}: field "${field}" has no classification and is withheld from researchers not on ` +
      'safety-monitoring duty. Classify it in utils/staffEventClasses.ts.',
  ),
);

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
  /** After those, further pauses before the last attempts to find the
   *  organization of a safety-critical event that was sent to every
   *  organization as a minimal payload, so the owning organization still
   *  gets the full event. Bounded: after the last one the event stays
   *  minimal and the integrity event says so. */
  orgUnknownFollowUpDelaysMs: [5000, 15_000] as readonly number[],
};
const DEFAULT_TIMING = { ...timing };

/** Test hook: shorten (or restore, with no argument) the lookup timings. */
export function setBroadcastTimingForTest(overrides?: Partial<typeof timing>): void {
  Object.assign(timing, DEFAULT_TIMING, overrides ?? {});
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    // Never keeps the process alive: the longest of these is a follow-up.
    setTimeout(resolve, ms).unref?.();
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
// - If the refresh fails, the last known ORGANIZATION stays in use, however
//   old (stale-while-error): a database problem must not blind the
//   researchers of sessions already in progress. That is safe to keep without
//   an age limit because it can only ever send an event to the organization
//   that owned the participant when it was read (nothing changes a user's
//   organization), and it never suppresses anything.
// - A cached "sandbox" (audience none) is the answer that SUPPRESSES events,
//   so it is not trusted the same way:
//     * It never suppresses a safety-critical event on its own. Read within
//       USER_SCOPE_TTL_MS it is a current answer and the event is not sent (a
//       sandbox account is not a participant). Older than that, the event
//       waits `criticalWaitMs` for the lookup to confirm it; unconfirmed, the
//       participant is "not known to be sandbox, organization unknown" and
//       the event is sent (minimal, to every organization: the alerting
//       direction).
//     * For any event it stops being an answer USER_SCOPE_MAX_AGE_MS after it
//       was last read successfully: the participant is then looked up like
//       one never seen, and is "unknown" while the lookup fails.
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
/** How long a "sandbox" entry whose refresh keeps failing is still believed. */
export const USER_SCOPE_MAX_AGE_MS = 10 * 60_000;

// Bumped by the test hooks that clear the caches, so a background follow-up
// started by one test does not deliver into the next.
let cacheEpoch = 0;

/** Test hook: clear the participant organization cache. */
export function clearUserScopeCache(): void {
  cacheEpoch += 1;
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
      // The database answers: anything held for it can be written now.
      void flushHeldIntegrityEvents();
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
      // With no entry, or a "sandbox" one too old to be believed, the
      // participant is unknown for `backoffMs` (no lookup per event on a
      // struggling pool).
      if (!entry || (entry.audience.kind === 'none' && Date.now() - entry.fetchedAt > USER_SCOPE_MAX_AGE_MS)) {
        rememberUnknown(userScopeUnknown, userId, { audience, until: Date.now() + timing.backoffMs });
      }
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
    const age = now - entry.fetchedAt;
    const stale = age > USER_SCOPE_TTL_MS;
    const believed = entry.audience.kind === 'room' || age <= USER_SCOPE_MAX_AGE_MS;
    if (entry.audience.kind === 'none' && stale && critical) {
      // Never suppress a safety-critical event on a cached negative alone.
      return within(fetchUserAudience(owner.userId), timing.criticalWaitMs, {
        kind: 'unknown',
        reason: 'sandbox status could not be confirmed',
      });
    }
    if (believed) {
      if (stale && now >= entry.refreshAfter) void fetchUserAudience(owner.userId);
      return entry.audience;
    }
    // A "sandbox" reading older than USER_SCOPE_MAX_AGE_MS is not an answer
    // any more: the participant is looked up like one never seen.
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

/** What an emit to researchers knows beyond the event itself. */
interface ResearcherEmitOptions {
  /** The gate's session half (utils/staffFeedGate.ts). null: the gate does
   *  not apply to this emit (switch off, no session, no content fields), and
   *  the event is sent exactly as it was before the gate existed. */
  plan: FeedPlan | null;
  /** Names the organization-unknown alert this emit is (when the audience is
   *  unknown) or follows. */
  alert?: MinimalAlert | null;
  /** This is the full event following a minimal one: if the organization is
   *  still unknown, do not send the minimal payload a second time, and do not
   *  send researchers with no organization of their own a second copy. */
  afterMinimal?: boolean;
  /** The session the event is about, when it names one. */
  sessionId?: string;
}

// Names an organization-unknown alert across every process: this process's
// boot nonce and a counter (the sequence within the process).
const ALERT_BOOT = randomBytes(4).toString('hex');
let alertSeq = 0;
function newAlert(): MinimalAlert {
  alertSeq += 1;
  return { alertId: `${ALERT_BOOT}-${alertSeq}`, at: Date.now() };
}

/** The slice of socket.io's BroadcastOperator a gated emit uses. */
interface ExceptEmitter {
  except: (room: string | string[]) => { emit: (event: string, payload: unknown) => unknown };
}

/**
 * A session event with the gate on, some field of which a researcher the gate
 * would not serve may not have. Every researcher who received the event
 * before still receives it; who gets the content is decided by `plan` and,
 * for 'duty' and 'responder', by the duty rooms.
 */
function emitGated(
  io: AdminBroadcastIo,
  event: string,
  payload: unknown,
  room: string,
  plan: FeedPlan,
  afterMinimal: boolean,
  sessionId: string | undefined,
): void {
  const withheld = withheldPayload(event, payload);
  if (plan === 'open') {
    io.to(room).emit(event, payload);
  } else if (plan === 'duty' || plan === 'responder') {
    // One synchronous block, withheld copy first: see staffFeedGate.ts for
    // why this order and these rooms cannot lose the event for a socket.
    expireDueMemberships();
    if (plan === 'duty') {
      (io.to(room) as unknown as ExceptEmitter).except(noWithheldRoom(room)).emit(event, withheld);
      io.to(contentRoom(room)).emit(event, payload);
    } else {
      // The session's state is unreadable and the event is safety-critical:
      // full to researchers on duty AND to those read as not on duty
      // recently; withheld from a researcher whose duty is unknown.
      (io.to(room) as unknown as ExceptEmitter)
        .except([noWithheldRoom(room), dutyKnownNoWithheldRoom(room)])
        .emit(event, withheld);
      io.to([contentRoom(room), dutyKnownRoom(room)]).emit(event, payload);
    }
    // Content went to the duty room while some socket of this process sits
    // there on a duty reading that could not be confirmed: on record, once
    // per session (services/gateStateOutage.ts).
    if (sessionId !== undefined) {
      const holds = unconfirmedDutyHolds();
      if (holds.sockets > 0) noteUnconfirmedDutyDelivery(sessionId, holds.sockets, holds.oldestReadingAgeMs);
    }
  } else {
    io.to(room).emit(event, withheld);
  }
  // A researcher whose own organization has not resolved: the minimal
  // payload, as without the gate (nothing says they belong to this
  // organization, and the by-id gates would not let them open the session).
  // (After a minimal alert they already hold their copy of this event.)
  if (isSafetyCriticalEvent(event) && !afterMinimal) {
    io.to(UNSCOPED_RESEARCHERS_ROOM).emit(event, minimalPayload(event, payload));
  }
}

function emitToResearchers(
  io: AdminBroadcastIo,
  event: string,
  payload: unknown,
  audience: ResearcherAudience,
  subject: string,
  options: ResearcherEmitOptions = { plan: null },
): void {
  if (audience.kind === 'none') return;
  const critical = isSafetyCriticalEvent(event);
  if (audience.kind === 'room') {
    if (options.plan !== null) {
      emitGated(io, event, payload, audience.room, options.plan, options.afterMinimal === true, options.sessionId);
      return;
    }
    io.to(audience.room).emit(event, payload);
    // A researcher whose own organization has not resolved is in no
    // organization room; they still get every safety-critical event, as the
    // minimal payload: nothing says they belong to this organization. (After
    // a minimal alert they already hold their copy of this event.)
    if (critical && !options.afterMinimal) {
      io.to(UNSCOPED_RESEARCHERS_ROOM).emit(event, minimalPayload(event, payload));
    }
    return;
  }
  if (critical) {
    if (options.afterMinimal) {
      log.error(
        `Safety-critical event ${event} for ${subject} still has no resolvable organization (${audience.reason}); ` +
          'every researcher has the minimal alert; still looking for the owning organization',
      );
      return;
    }
    log.error(
      `Safety-critical event ${event} for ${subject} has no resolvable organization (${audience.reason}); ` +
        'sent to every researcher with identifying and content fields removed',
    );
    const minimal = minimalPayload(event, payload, options.alert ?? newAlert());
    for (const room of ALL_RESEARCHER_ROOMS) io.to(room).emit(event, minimal);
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

/** session_integrity_events.reason for an org_unknown_broadcast. */
function orgUnknownReason(reason: string): string {
  if (reason === SESSION_ROW_MISSING) return 'session_row_missing';
  if (reason === 'session lookup failed') return 'session_lookup_failed';
  if (reason === 'session lookup still pending') return 'session_lookup_slow';
  if (reason === 'organization lookup failed') return 'organization_lookup_failed';
  if (reason === 'organization lookup still pending') return 'organization_lookup_slow';
  if (reason === 'sandbox status could not be confirmed') return 'sandbox_status_unconfirmed';
  return 'no_organization';
}

/**
 * How an organization-unknown alert ended (see the file header). 'abandoned'
 * is a test hook clearing the caches under a follow-up: nothing more is done.
 */
type FollowOutcome = 'delivered' | 'sandbox' | 'unresolved' | 'abandoned';

/**
 * Close an organization-unknown alert (harness audit row 12): withdraw it if
 * it was about a sandbox account, send the full event to the irb-study
 * researchers if nothing resolved, and record what happened as an
 * `org_unknown_broadcast` integrity event. Only an event that names a session
 * can be recorded (the table is per session); every case is in the error log.
 * Never throws.
 */
async function finishOrgUnknown(
  io: AdminBroadcastIo,
  event: string,
  payload: unknown,
  alert: MinimalAlert,
  outcome: FollowOutcome,
  reason: string,
  subject: string,
  sessionId: string | undefined,
): Promise<void> {
  if (outcome === 'abandoned') return;
  try {
    if (outcome === 'sandbox') {
      // Never streamed to researchers (C13), and every one of them was just
      // shown an alert about it: take it back.
      const retraction: StaffAlertRetraction = {
        alertId: alert.alertId,
        event,
        ...(sessionId ? { sessionId } : {}),
        reason: 'sandbox_account',
        at: new Date().toISOString(),
      };
      for (const room of ALL_RESEARCHER_ROOMS) io.to(room).emit(STAFF_ALERT_RETRACTED_EVENT, retraction);
      log.warn(
        `Unconfirmed alert ${event} for ${subject} was about a sandbox account; withdrawn from every researcher`,
      );
    } else if (outcome === 'unresolved') {
      log.error(
        `Safety-critical event ${event} for ${subject}: the organization did not resolve; ` +
          'the full event goes to the irb-study researchers',
      );
      const plan = await gatePlan(event, payload, sessionId, true);
      emitToResearchers(
        io,
        event,
        lateCopy(payload, alert, 'irb_study'),
        { kind: 'room', room: ADMIN_BROADCAST_ROOM },
        subject,
        { plan, alert, afterMinimal: true, sessionId },
      );
    }
  } catch (err) {
    log.error({ err }, `Could not close the organization-unknown alert ${event} for ${subject}`);
  }
  if (!sessionId) return;
  // Held, not fire-and-forget: the organization did not resolve because the
  // database was failing, and this row is the only durable record that the
  // study team was sent another organization's event in full.
  void noteIntegrityEventHeld({
    sessionId,
    kind: 'org_unknown_broadcast',
    reason: orgUnknownReason(reason),
    detail: {
      event,
      alert_id: alert.alertId,
      // The owning organization received the full event. False for a sandbox
      // account (nothing is owed) and for the irb-study fallback.
      full_delivered: outcome === 'delivered',
      outcome:
        outcome === 'delivered' ? 'delivered' : outcome === 'sandbox' ? 'sandbox_retracted' : 'irb_study_fallback',
    },
  });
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

/** The two kinds of care-team member an event can go to. */
type CareRole = 'therapist' | 'caseworker';

/**
 * One care-team role of a client: look its members up and emit to their
 * rooms. False when the lookup failed (nobody of that role was sent the
 * event); true when it answered, with or without members.
 */
async function emitToCareRole(
  io: AdminBroadcastIo,
  event: string,
  payload: unknown,
  participantUserId: number,
  role: CareRole,
  retry: boolean,
): Promise<boolean> {
  let ids: number[];
  try {
    ids = await lookupForEvent(retry, () =>
      role === 'therapist' ? getTherapistIdsForClient(participantUserId) : getCaseworkerIdsForClient(participantUserId),
    );
  } catch (err) {
    log.error(
      { err },
      role === 'therapist'
        ? `Caseload lookup failed for user ${participantUserId} (event ${event}); therapists skipped`
        : `Caseworker lookup failed for user ${participantUserId} (event ${event}); caseworkers skipped`,
    );
    return false;
  }
  for (const id of ids) io.to(role === 'therapist' ? therapistRoom(id) : caseworkerRoom(id)).emit(event, payload);
  return true;
}

/**
 * The therapist (and, for tier='summary', caseworker) rooms of a client.
 * Returns the roles whose lookup failed: they were NOT sent the event.
 */
async function emitToCareTeam(
  io: AdminBroadcastIo,
  event: string,
  payload: unknown,
  participantUserId: number,
  tier: BroadcastTier,
): Promise<CareRole[]> {
  const critical = isSafetyCriticalEvent(event);
  const missed: CareRole[] = [];
  if (!(await emitToCareRole(io, event, payload, participantUserId, 'therapist', critical))) missed.push('therapist');
  if (tier !== 'summary') return missed;
  if (!(await emitToCareRole(io, event, payload, participantUserId, 'caseworker', critical))) missed.push('caseworker');
  return missed;
}

/** session_integrity_events.reason for a care_team_not_notified. */
type CareTeamMissReason = 'caseload_lookup_failed' | 'session_owner_unresolved';

// An ordinary event whose care-team lookup failed is recorded once per session
// per interval, not once per transcript fragment. Bounded; cleared when full.
const ORDINARY_CARE_MISS_EVERY_MS = 10 * 60_000;
const ordinaryCareMissAt = new Map<string, number>();

function recordCareTeamMiss(
  sessionId: string | undefined,
  reason: CareTeamMissReason,
  detail: Record<string, string | number | boolean | null>,
): void {
  if (!sessionId) return;
  void noteIntegrityEventHeld({ sessionId, kind: 'care_team_not_notified', reason, detail });
}

/**
 * Tell the researchers who hold a safety-critical alert that the
 * participant's care team did NOT get it. A notice on the session, in the
 * harness-state list of the dashboards (its own list: it never replaces a
 * paging notice). Codes and a fixed sentence only. Sent to `audience`: the
 * participant's organization, or the study team when it never resolved.
 * Never throws.
 */
function emitCareTeamNotice(
  io: AdminBroadcastIo,
  sessionId: string | undefined,
  event: string,
  reason: CareTeamMissReason,
  roles: readonly CareRole[],
  audience: ResearcherAudience,
  subject: string,
): boolean {
  // The dashboards key the notice by session; an event that names none
  // (a thread-origin crisis alert) is in the error log only.
  if (!sessionId || audience.kind === 'none') return false;
  // A red-team harness session never raises a staff alert: not from the
  // harness's own process (which may share its database, and one day its
  // adapter, with a live server), and not for a session under the harness's
  // reserved id prefix. Its faults are injected on purpose.
  if (isPagerBlankedHarnessProcess() || isHarnessReservedName(sessionId)) return false;
  try {
    const status = 'care_team_not_notified';
    const payload = {
      sessionId,
      status,
      message: harnessStateLine(status),
      riskScore: null,
      event,
      reason,
      roles: [...roles],
      at: new Date().toISOString(),
    };
    const room = audience.kind === 'room' ? audience.room : ADMIN_BROADCAST_ROOM;
    io.to(room).emit(HARNESS_STATE_EVENT, payload);
    return true;
  } catch (err) {
    log.error({ err }, `Could not tell researchers that the care team was not notified of ${event} for ${subject}`);
    return false;
  }
}

/** What deliver() knows when a care-team lookup has failed. */
interface CareTeamMiss {
  event: string;
  payload: unknown;
  userId: number;
  roles: CareRole[];
  subject: string;
  sessionId: string | undefined;
  /** Names the late copy (the organization-unknown alert, when there is one). */
  alert: MinimalAlert | null;
}

/**
 * The care team's lookup failed for this event (after the in-line retries of
 * a safety-critical one). Safety-critical: keep trying in the background,
 * bounded; deliver late if it answers; record the outcome; tell the
 * researchers if it never did. Ordinary: recorded, throttled. Never throws,
 * never awaited by the emit.
 */
function followUpCareTeam(io: AdminBroadcastIo, miss: CareTeamMiss): void {
  const { event, userId, subject, sessionId } = miss;
  if (!isSafetyCriticalEvent(event)) {
    if (!sessionId) return;
    const now = Date.now();
    if (now - (ordinaryCareMissAt.get(sessionId) ?? 0) < ORDINARY_CARE_MISS_EVERY_MS) return;
    if (ordinaryCareMissAt.size >= USER_SCOPE_CACHE_MAX) ordinaryCareMissAt.clear();
    ordinaryCareMissAt.set(sessionId, now);
    recordCareTeamMiss(sessionId, 'caseload_lookup_failed', {
      event,
      outcome: 'not_delivered',
      roles: miss.roles.join('+'),
      safety_critical: false,
    });
    return;
  }
  const startedIn = cacheEpoch;
  const startedAt = Date.now();
  const stamp = miss.alert ?? newAlert();
  void (async () => {
    let pending = [...miss.roles];
    for (const delay of timing.orgUnknownFollowUpDelaysMs) {
      await sleep(delay);
      if (startedIn !== cacheEpoch) return;
      const still: CareRole[] = [];
      for (const role of pending) {
        if (!(await emitToCareRole(io, event, lateCopy(miss.payload, stamp), userId, role, false))) still.push(role);
      }
      pending = still;
      if (pending.length === 0) break;
    }
    if (startedIn !== cacheEpoch) return;
    if (pending.length === 0) {
      log.warn(`Care team of ${subject} received ${event} late (${Date.now() - startedAt} ms after the event)`);
      recordCareTeamMiss(sessionId, 'caseload_lookup_failed', {
        event,
        outcome: 'delivered_late',
        roles: miss.roles.join('+'),
        delay_ms: Date.now() - startedAt,
        safety_critical: true,
      });
      return;
    }
    log.error(
      `Care team of ${subject} was NOT notified of safety-critical event ${event}: the caseload lookup kept failing ` +
        `(${pending.join(', ')})`,
    );
    // Whoever holds the alert on the researcher side is told. Resolved again
    // now (from the cache when there is one): 20 s have passed.
    const audience = await resolveResearcherAudience({ kind: 'user', userId }, true);
    if (startedIn !== cacheEpoch) return;
    const noticed = emitCareTeamNotice(io, sessionId, event, 'caseload_lookup_failed', pending, audience, subject);
    recordCareTeamMiss(sessionId, 'caseload_lookup_failed', {
      event,
      outcome: 'not_delivered',
      roles: pending.join('+'),
      safety_critical: true,
      staff_notice_sent: noticed,
    });
  })().catch((err: unknown) => log.error({ err }, `Care-team follow-up of ${event} for ${subject} failed`));
}

/**
 * The session's owner never resolved, so the care team of a safety-critical
 * event cannot be named and was not notified (every attempt to find the
 * owner has been made by the caller). Recorded, and the study team, which is
 * sent the full event in that case, is told. Never throws.
 */
function careTeamUnreachable(io: AdminBroadcastIo, event: string, sessionId: string, subject: string): void {
  log.error(
    `Care team of ${subject} was NOT notified of safety-critical event ${event}: the session's owner never resolved`,
  );
  const noticed = emitCareTeamNotice(
    io,
    sessionId,
    event,
    'session_owner_unresolved',
    [],
    { kind: 'room', room: ADMIN_BROADCAST_ROOM },
    subject,
  );
  recordCareTeamMiss(sessionId, 'session_owner_unresolved', {
    event,
    outcome: 'not_delivered',
    safety_critical: true,
    staff_notice_sent: noticed,
  });
}

/** Thread-origin severities that open an event the way a crisis flag or a
 *  recent high score opens a session's. */
const OPENING_SEVERITIES: ReadonlySet<string> = new Set(['high', 'critical']);

/**
 * The gate's decision for an event that names NO session (a thread-origin
 * crisis alert): there is no session state to read, so it is decided on duty
 * alone, and opened to every researcher of the organization only by what the
 * event itself says (a high or critical severity, or
 * requiresImmediateIntervention): the same two things that open a session's
 * events. Synchronous: nothing is read.
 */
function userEventPlan(payload: unknown): FeedPlan {
  const p = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
  if (typeof p.severity === 'string' && OPENING_SEVERITIES.has(p.severity)) return 'open';
  if (p.requiresImmediateIntervention === true) return 'open';
  return 'duty';
}

/**
 * The gate's decision for this event; null when the gate does not apply: the
 * switch is off, or no field of this payload would be withheld from anybody
 * (utils/staffEventClasses.ts gateAltersPayload).
 */
async function gatePlan(
  event: string,
  payload: unknown,
  sessionId: string | undefined,
  critical: boolean,
): Promise<FeedPlan | null> {
  if (!staffFeedGateOn() || !gateAltersPayload(event, payload)) return null;
  if (sessionId === undefined) return userEventPlan(payload);
  return feedPlanForSession(sessionId, critical ? timing.criticalWaitMs : FEED_STATE_READ_TIMEOUT_MS, critical);
}

/**
 * A safety-critical event went to every organization as a minimal payload
 * because the participant's organization was unknown. Keep looking (bounded)
 * and deliver the full event, as a late copy, to the owning organization's
 * researchers when it resolves.
 */
async function followUpUserAudience(
  io: AdminBroadcastIo,
  event: string,
  payload: unknown,
  userId: number,
  subject: string,
  sessionId: string | undefined,
  alert: MinimalAlert,
): Promise<FollowOutcome> {
  const delays = [0, ...timing.criticalRetryDelaysMs, ...timing.orgUnknownFollowUpDelaysMs];
  const startedIn = cacheEpoch;
  for (const delay of delays) {
    if (delay > 0) await sleep(delay);
    if (startedIn !== cacheEpoch) return 'abandoned';
    const cached = userScopeCache.get(userId);
    const audience: ResearcherAudience =
      cached && Date.now() - cached.fetchedAt <= USER_SCOPE_TTL_MS ? cached.audience : await fetchUserAudience(userId);
    if (startedIn !== cacheEpoch) return 'abandoned';
    if (audience.kind === 'unknown') continue;
    if (audience.kind === 'none') return 'sandbox';
    const plan = await gatePlan(event, payload, sessionId, true);
    emitToResearchers(io, event, lateCopy(payload, alert), audience, subject, {
      plan,
      alert,
      afterMinimal: true,
      sessionId,
    });
    return 'delivered';
  }
  return 'unresolved';
}

/**
 * Send one event to its researchers and care team. `prior` names the
 * organization-unknown alert this delivery follows (the caller sent the
 * minimal payload and closes the alert with the outcome returned here);
 * without it, an alert opened here is closed here, in the background.
 */
async function deliver(
  io: AdminBroadcastIo,
  event: string,
  payload: unknown,
  owner: EventOwner,
  tier: BroadcastTier,
  subject: string,
  sessionId?: string,
  prior: MinimalAlert | null = null,
): Promise<FollowOutcome> {
  const critical = isSafetyCriticalEvent(event);
  const audience = await resolveResearcherAudience(owner, critical);
  // What is sent now: the payload itself, or (after a minimal alert) a late
  // copy that says so.
  const out = prior ? lateCopy(payload, prior) : payload;
  // Read from memory, never awaited: with the gate off there is no await
  // here and the emit below is the one this function always made. (A session
  // event awaits its state read, bounded; an event with no session does not.)
  const gated = audience.kind === 'room' && staffFeedGateOn() && gateAltersPayload(event, payload);
  const plan = gated ? await gatePlan(event, payload, sessionId, critical) : null;
  const alert = prior ?? (audience.kind === 'unknown' && critical ? newAlert() : null);
  emitToResearchers(io, event, out, audience, subject, { plan, alert, afterMinimal: prior !== null, sessionId });
  // Researchers everywhere have the minimal alert (sent just now, or by the
  // caller): keep looking for the owning organization. The care team below is
  // not held up by it.
  const followUp: Promise<FollowOutcome> | null =
    audience.kind === 'unknown' && critical && alert
      ? owner.kind === 'user'
        ? followUpUserAudience(io, event, payload, owner.userId, subject, sessionId, alert)
        : Promise.resolve<FollowOutcome>('unresolved')
      : null;
  if (owner.kind === 'user') {
    const missed = await emitToCareTeam(io, event, out, owner.userId, tier);
    if (missed.length > 0) {
      followUpCareTeam(io, { event, payload, userId: owner.userId, roles: missed, subject, sessionId, alert });
    }
  }
  if (!followUp || !alert) {
    return audience.kind === 'room' ? 'delivered' : audience.kind === 'none' ? 'sandbox' : 'unresolved';
  }
  if (prior) return followUp;
  const reason = audience.kind === 'unknown' ? audience.reason : '';
  void followUp
    .then((outcome) => finishOrgUnknown(io, event, payload, alert, outcome, reason, subject, sessionId))
    .catch((err: unknown) => log.error({ err }, `Follow-up of ${event} for ${subject} failed`));
  return 'unresolved';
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
 *   every researcher receives a safety-critical one as a minimal payload, and
 *   the owning organization's the full event once the lookup resolves.
 * - A care-team lookup that fails skips those rooms (retried first for a
 *   safety-critical event, then again in the background, and recorded: see
 *   the file header). Lookup failures are logged, never thrown: an emit must
 *   not crash a service.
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
 * Emit a notice about an organization's own records, tied to no participant
 * (counts only), to that organization's researchers. An organization whose
 * room cannot be resolved gets nothing and the call throws: never widened to
 * another organization.
 */
export async function broadcastAdminEventForOrg(
  io: AdminBroadcastIo,
  event: string,
  payload: unknown,
  orgId: number,
): Promise<void> {
  io.to(await researcherRoomForOrg(orgId)).emit(event, payload);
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
  cacheEpoch += 1;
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
 *   `criticalWaitMs` at most, then goes to every researcher as a minimal
 *   payload; the lookup is retried so the owning organization's researchers
 *   and the participant's therapists (and caseworkers, for tier='summary')
 *   receive the full event when the database answers.
 */
export async function broadcastAdminEventForSession(
  io: AdminBroadcastIo,
  event: string,
  payload: unknown,
  sessionId: string,
  tier: BroadcastTier = 'full',
): Promise<void> {
  const subject = `session ${sessionId.substring(0, 12)}`;
  const critical = isSafetyCriticalEvent(event);
  // A crisis event changes what the gate would serve of this session
  // (flagged, unflagged, a new detection): the feed's reading of its state is
  // stale from now, whether or not THIS event carries content, in this process
  // and (for the crisis events) the others. Memory only; nothing is awaited.
  if (critical && staffFeedGateOn()) noteCrisisSignalForFeed(sessionId, event.startsWith('session:crisis-'));
  const pending = resolveSessionOwner(sessionId, event);
  if (!critical) {
    await deliver(io, event, payload, await pending, tier, subject, sessionId);
    return;
  }
  let owner = await within<EventOwner>(pending, timing.criticalWaitMs, {
    kind: 'unknown',
    reason: 'session lookup still pending',
  });
  if (owner.kind !== 'unknown') {
    await deliver(io, event, payload, owner, tier, subject, sessionId);
    return;
  }
  // Safety-critical, owner unknown: every researcher now, without waiting,
  // with identity and content removed (the session may belong to any
  // organization).
  const unknownReason = owner.reason;
  const alert = newAlert();
  emitToResearchers(io, event, payload, owner, subject, { plan: null, alert });
  owner = await pending;
  for (const delay of timing.criticalRetryDelaysMs) {
    if (owner.kind !== 'unknown') break;
    await sleep(delay);
    owner = cachedSessionOwner(sessionId) ?? (await readSessionOwner(sessionId, event));
  }
  // Resolved: the full event to the owning organization's researchers and to
  // the care team.
  if (owner.kind !== 'unknown') {
    const outcome = await deliver(io, event, payload, owner, tier, subject, sessionId, alert);
    await finishOrgUnknown(io, event, payload, alert, outcome, unknownReason, subject, sessionId);
    return;
  }
  // Still unknown. The caller is not held any longer (it never was, beyond
  // the attempts above); the last attempts run in the background.
  const startedIn = cacheEpoch;
  void (async () => {
    let late: EventOwner = { kind: 'unknown', reason: unknownReason };
    for (const delay of timing.orgUnknownFollowUpDelaysMs) {
      await sleep(delay);
      if (startedIn !== cacheEpoch) return;
      late = cachedSessionOwner(sessionId) ?? (await readSessionOwner(sessionId, event));
      if (late.kind !== 'unknown') break;
    }
    if (startedIn !== cacheEpoch) return;
    // The session owner never resolved: the care team cannot be named either
    // (finishOrgUnknown sends the full event to the irb-study researchers,
    // and careTeamUnreachable records it and tells them).
    const outcome: FollowOutcome =
      late.kind !== 'unknown' ? await deliver(io, event, payload, late, tier, subject, sessionId, alert) : 'unresolved';
    await finishOrgUnknown(io, event, payload, alert, outcome, unknownReason, subject, sessionId);
    if (late.kind === 'unknown') careTeamUnreachable(io, event, sessionId, subject);
  })().catch((err: unknown) => log.error({ err }, `Follow-up of ${event} for ${subject} failed`));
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

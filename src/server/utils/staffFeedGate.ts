// The researcher redaction gate on the staff live feed (harness audit row 14).
//
// utils/adminBroadcast.ts sends every participant-linked live event. Until
// this module it never consulted the gate, so with the gate ON live transcript
// text, raw tool arguments and crisis factors still reached every in-org
// researcher. This module is the three things the broadcast needs to close
// that. While the gate is OFF delivery is what it was: no emit is altered and
// no duty room is joined. What still RUNS with the gate off, so that switching
// it on takes effect without a restart: the safety switch substrate's
// background refresh (one `system_config` read per GATE_REFRESH_MS for every
// switch together), and one timer per connected researcher socket that reads the switch every
// DUTY_RECHECK_MS (15 s) and, finding it off, does nothing else (no duty read).
//
// 1. THE SWITCH, READ FROM MEMORY (staffFeedGateOn). An emit never awaits a
//    switch read: a crisis alert is behind it. Since harness wave 3 the value
//    is the safety switch substrate's (utils/safetySwitches.ts), the memory
//    researcherRedactionGateEnabled() itself answers from: read before the
//    server listens, refreshed in the background, and a value read as ON
//    stays ON through read failures and a restart (last known good). Only a
//    process with nothing ever read and no last known good is OFF.
//
// 2. THE SESSION HALF OF THE DECISION (feedPlanForSession). The transcript
//    route decides per researcher and per session
//    (services/researcherRedactionGate.service.ts decideResearcherView). The
//    session half is the same for every researcher, so it is decided once per
//    event:
//      'open'      crisis_response (the session carries a crisis flag) or
//                  recent_high_risk (active, high risk in the last
//                  RECENT_HIGH_RISK_MINUTES): every in-org researcher is
//                  served the full event, as before the gate.
//      'duty'      active, none of the above: full to researchers on
//                  safety-monitoring duty, content withheld from the others.
//      'closed'    not active, or nothing is known about the session: content
//                  withheld from every researcher (the route gates them too).
//      'responder' only when the state could NOT be read: see below.
//    The state is read with getSessionGateStates, the query the route uses,
//    cached FEED_STATE_TTL_MS per session (a transcript stream must not put a
//    query per fragment on the pool) and re-read at once when a crisis event
//    for the session passes through (in every server process: the crisis
//    events are announced to the others, see 4). A safety-critical event waits
//    for that read no longer than the broadcast's `criticalWaitMs`.
//
//    WHEN THE STATE CANNOT BE READ (failed, or too slow for this event), the
//    event goes out on the last reading this process has, used in the one
//    direction the route uses it: a flag it saw still stands ('open'); "not
//    flagged" a moment ago is "unknown". For an unknown state (harness audit
//    row 14):
//      - an ORDINARY content-bearing event (live transcript, tool arguments)
//        is never opened by the failure. It is 'duty' while the session was
//        active at a reading no older than FEED_STATE_MAX_AGE_MS: researchers
//        on duty keep it, everybody else gets it with the content withheld.
//        After that, or with no reading at all, 'closed'. (It used to be
//        'open' to every in-org researcher for the whole allowance.)
//      - a SAFETY-CRITICAL event never loses its content for a researcher ON
//        DUTY: the plan is at least 'duty'. For a session that is live as far
//        as anything says (active at the last reading, or no reading at all:
//        the event itself comes from a live session) it is 'responder' inside
//        the bounded allowance of services/gateStateOutage.ts, 'duty' after
//        it. 'responder' is the route's responder-first rule narrowed by what
//        is known about the RECIPIENT: full to a researcher on duty and to one
//        READ as not on duty no longer ago than DUTY_READING_MAX_AGE_MS;
//        withheld (every operational field kept, section 3) from a researcher
//        whose duty is unknown. The first such event of a session in an
//        outage is an integrity event at once, not only on recovery.
//
// 3. THE RESEARCHER HALF: DUTY ROOMS (DutyMembership). A researcher socket on
//    declared duty sits in two rooms beside its organisation's room R:
//      C = contentRoom(R)        receives the FULL copy of a 'duty' event
//      X = noWithheldRoom(R)     is EXCLUDED from the withheld copy
//    and a 'duty' event is sent as two emits in one synchronous block:
//      io.to(R).except(X).emit(withheld);  io.to(C).emit(full);
//    Why two rooms and not one. With a socket.io adapter the two emits reach
//    another server process as two messages, and a socket of that process can
//    change rooms between them. With one room a socket leaving it between the
//    two would get NEITHER copy, and one of the events is a crisis alert. So
//    the rooms are changed in an order that can only ever duplicate:
//      going on duty:   join C, and ROOM_STEP_MS later join X
//      coming off duty: leave X, and ROOM_STEP_MS later leave C
//    In either window the socket is in C and not in X and receives both
//    copies; there is no moment at which it is in X and not in C, which is
//    the only state that receives nothing. Every exit goes through the same
//    rule (C is not left until one step after X was), including a late lapse
//    timer and the gate being switched off; the one exception is a
//    declaration whose lapse time itself has passed, which is out at once. The admin client shows the full
//    copy when it has both.
//
//    What cannot leak:
//    - A socket is in C only after a duty read made for THAT socket said "on
//      duty", and the duty is read again after the join: a declaration that
//      ended while the first read was in flight takes the socket out again.
//    - LAPSE needs no read and no message from anywhere: the read returns the
//      time the declaration lapses, and the socket leaves X at
//      (lapse - LAPSE_MARGIN_MS - ROOM_STEP_MS) and C at
//      (lapse - LAPSE_MARGIN_MS), on its own timers, in the process that owns
//      it. The margin (5 s) is larger than any clock difference between this
//      host and the database that computed the lapse time, and than a late
//      timer; expireDueMemberships() also runs before every gated emit of
//      this process, so a timer that is late cannot outlive the next event.
//    - ENDING duty (DELETE /admin/api/monitoring-duty) takes the account's
//      sockets out of X and then C in every process BEFORE the end is
//      recorded (endDutyMemberships). Each process does it to its OWN sockets,
//      through their memberships, on being asked (see 4): a process never
//      removes another's sockets from a room over the adapter, because the
//      owning process's pending "join X" timer would not know and could put
//      the socket in X just as C was taken away (found by the two-process
//      test). A membership that was asked to end is BLOCKED from re-entering
//      until the route announces that the end is on record (or
//      END_BLOCK_MS), so a re-check that raced the end cannot put it back.
//    - A duty read that FAILS never puts a socket IN the content room. A
//      socket already there, on a successful reading whose declaration has
//      not lapsed, STAYS until that lapse (its own timers, no read needed;
//      an end of duty still takes it out first): the database being down
//      with the gate on must not leave nobody on the researcher side with
//      the content of a crisis alert. Logged at error level, and the first
//      content delivered that way per session is an integrity event
//      (gateStateOutage.ts noteUnconfirmedDutyDelivery).
//    - DUTY KNOWN. Beside C and X each researcher socket has a second pair,
//      K = dutyKnownRoom(R) and KX = dutyKnownNoWithheldRoom(R), which it is in
//      while its duty has been READ (on or off) no longer ago than
//      DUTY_READING_MAX_AGE_MS. A 'responder' event is
//        io.to(R).except([X, KX]).emit(withheld);  io.to([C, K]).emit(full);
//      so a socket whose duty was never read, or was read too long ago, gets
//      the withheld copy without anything having to happen to it. K and KX
//      are entered and left in the same two steps as C and X.
//    - Each socket's duty is re-read every DUTY_RECHECK_MS, which is how the
//      gate being switched on reaches it, and the fallback for a declaration
//      made in another process when the announcement below does not arrive.
//
// 4. BETWEEN SERVER PROCESSES (registerFeedClusterSync). A declaration is
//    recorded by whichever process served the request; the researcher's
//    sockets may be on another. The declaring process announces it with the
//    socket.io adapter's serverSideEmit ('feed:duty-changed', the account id)
//    and waits, bounded, for every other process to answer that it has put
//    that account's sockets where the duty says (announceDutyChange), before
//    the request is answered. Ending duty asks first ('feed:duty-ending') and
//    waits for every process to answer that the account's sockets are out of
//    both rooms. A process that does not answer inside
//    DUTY_ANNOUNCE_TIMEOUT_MS is not waited for: its sockets follow at its
//    next re-check, within DUTY_RECHECK_MS. A crisis event announces
//    'feed:crisis-signal' the same way (not waited for), so every process
//    reads that session's state again. With one process, or no cluster
//    adapter, nothing is sent.
//    When a socket comes off duty, lapses, or the gate is found on while it
//    is not on duty, it also leaves every `session:<id>` room (the raw
//    `messages:new` stream) whose session is not open for crisis response.
//
// Therapists and caseworkers are not subject to the gate and never pass
// through any of this: their rooms and payloads are untouched.
import { getMonitoringDuty, getSessionGateStates, type SessionGateState } from '../db/index.js';
import { researcherRedactionGateEnabled } from '../services/researcherRedactionGate.service.js';
import {
  FEED_VIEWER,
  allowStateUnknownView,
  noteGateStateReadFailed,
  noteGateStateReadOk,
} from '../services/gateStateOutage.js';
import { createLogger } from './logger.js';
import { SAFETY_SWITCH_REFRESH_MS, safetySwitchOn } from './safetySwitches.js';
import { RESEARCHER_REDACTION_GATE_CONFIG_KEY } from '../../shared/researcherRedactionGate.js';

const log = createLogger('staffFeedGate');

// ---- 1. the switch, from memory ---------------------------------------------

/** How often the in-memory switch value is refreshed in the background (the
 *  safety switch substrate's interval; this module no longer re-reads). */
export const GATE_REFRESH_MS = SAFETY_SWITCH_REFRESH_MS;

// Unit tests: the gate is OFF unless a test sets it (setStaffFeedGateForTest),
// as before (most suites leave the pool unmocked or mock the barrel
// partially). Keyed on VITEST (which only the test runner sets), NOT on
// NODE_ENV, as services/sessionIntegrity.service.ts is: the red-team harness
// runs the real app in process with NODE_ENV=test, and there the gate must be
// read like anywhere else, or a run "with the gate on" passes for code that
// never ran (harness audit row 14, path 17). No effect outside a Vitest run.
const gateReadsEnabled = !process.env.VITEST;
let gateOverride: boolean | null = null;

/** Start the first switch read (boot). Resolves when it has landed. The
 *  server has already read every switch before it listens (index.ts); a
 *  process that has not waits here for the substrate's one bounded boot read. */
export function primeStaffFeedGate(): Promise<void> {
  if (!gateReadsEnabled || gateOverride !== null) return Promise.resolve();
  return researcherRedactionGateEnabled()
    .then(() => undefined)
    .catch((err: unknown) => {
      // The reader does not throw; if it ever does, the value in memory stands.
      log.error({ err }, 'researcher redaction gate read failed; keeping the last value');
    });
}

/**
 * Is the researcher redaction gate on, as it is in force? Synchronous on
 * purpose (see the file header): answered from the safety switch substrate
 * (utils/safetySwitches.ts), the same memory researcherRedactionGateEnabled()
 * answers from, so the feed and the transcript route cannot disagree. A value
 * read as ON stays ON through read failures and a restart.
 */
export function staffFeedGateOn(): boolean {
  if (gateOverride !== null) return gateOverride;
  if (!gateReadsEnabled) return false;
  return safetySwitchOn(RESEARCHER_REDACTION_GATE_CONFIG_KEY);
}

/** Test hook: force the gate on or off for the feed; null restores reading. */
export function setStaffFeedGateForTest(value: boolean | null): void {
  gateOverride = value;
}

// ---- 2. the session half ------------------------------------------------------

/**
 * 'responder' is the one plan an UNREADABLE state can still open (see
 * planFromMemory): a safety-critical event of a session that is live as far
 * as anything says, inside the bounded state_unknown allowance. Full to every
 * researcher whose duty is KNOWN (on duty, or read as not on duty no longer
 * ago than DUTY_READING_MAX_AGE_MS); content withheld from a researcher whose
 * duty is unknown.
 */
export type FeedPlan = 'open' | 'duty' | 'responder' | 'closed';

/** How long one session-state reading is reused for the feed. */
export const FEED_STATE_TTL_MS = 3_000;
/** How old a reading may be and still stand in for a read that failed
 *  (the route's SESSION_STATE_MAX_AGE_MS). */
export const FEED_STATE_MAX_AGE_MS = 10 * 60_000;
/** Longest an ordinary event waits for the state read. */
export const FEED_STATE_READ_TIMEOUT_MS = 1_000;
const FEED_STATE_CACHE_MAX = 2_000;

interface FeedReading {
  /** null: the read worked and there is no such session. */
  state: SessionGateState | null;
  at: number;
}
const feedStates = new Map<string, FeedReading>();
const feedReads = new Map<string, Promise<FeedReading | 'failed'>>();

/** Test hook: forget every session reading. */
export function clearStaffFeedStateForTest(): void {
  feedStates.clear();
  feedReads.clear();
}

function markFeedStateStale(sessionId: string): void {
  const hit = feedStates.get(sessionId);
  // Keep the reading (it may be needed as the fallback) but make it stale.
  if (hit) hit.at = Math.min(hit.at, Date.now() - FEED_STATE_TTL_MS - 1);
}

/**
 * A safety-critical event for this session is passing through: read its state
 * again before the next gated emit. `announce`: tell the other server
 * processes too (the crisis events: a flag set or cleared, a detection).
 * Memory and one fire-and-forget message; never throws.
 */
export function noteCrisisSignalForFeed(sessionId: string, announce = false): void {
  markFeedStateStale(sessionId);
  if (!announce || !clusterIo) return;
  try {
    clusterIo.serverSideEmit(CRISIS_SIGNAL_EVENT, sessionId);
  } catch (err) {
    log.error({ err }, 'could not announce a crisis signal to the other server processes');
  }
}

function readFeedState(sessionId: string): Promise<FeedReading | 'failed'> {
  const inflight = feedReads.get(sessionId);
  if (inflight) return inflight;
  const read = (async (): Promise<FeedReading | 'failed'> => {
    try {
      const states = await getSessionGateStates([sessionId]);
      const reading: FeedReading = { state: states.get(sessionId) ?? null, at: Date.now() };
      feedStates.delete(sessionId);
      feedStates.set(sessionId, reading);
      if (feedStates.size > FEED_STATE_CACHE_MAX) {
        const oldest = feedStates.keys().next().value;
        if (oldest !== undefined) feedStates.delete(oldest);
      }
      noteGateStateReadOk();
      return reading;
    } catch (err) {
      noteGateStateReadFailed();
      log.error({ err }, `could not read the gate state of session ${sessionId.substring(0, 12)}... for the live feed`);
      return 'failed';
    } finally {
      feedReads.delete(sessionId);
    }
  })();
  feedReads.set(sessionId, read);
  return read;
}

function planFromState(state: SessionGateState | null): FeedPlan {
  if (!state) return 'closed';
  if (state.crisisFlagged === true) return 'open';
  if (state.status !== 'active') return 'closed';
  return state.recentHighRisk === true ? 'open' : 'duty';
}

/**
 * The plan when the state could not be read now (failed or too slow).
 * `critical`: the event is safety-critical, so an unreadable state must not
 * take its content away from a researcher on duty (see the file header).
 *
 * Harness audit row 14: an unreadable state no longer opens ORDINARY content
 * (live transcript, tool arguments) to anybody who is not on duty. It is
 * 'duty' for a session that was live at the last reading: researchers on duty
 * keep the content, everybody else gets the event with the content withheld.
 * Only a safety-critical event can still be opened by an unreadable state,
 * and then as 'responder', not 'open' (see FeedPlan).
 */
function planFromMemory(sessionId: string, critical: boolean): FeedPlan {
  const hit = feedStates.get(sessionId);
  const known = hit && Date.now() - hit.at <= FEED_STATE_MAX_AGE_MS ? hit : null;
  if (known) {
    // The last read worked and found no such session.
    if (!known.state) return critical ? 'duty' : 'closed';
    // A flag this process saw still stands (crisis response, not
    // state_unknown); anything else it saw is unknown now.
    if (known.state.crisisFlagged === true) return 'open';
    if (known.state.status !== 'active') return critical ? 'duty' : 'closed';
  } else if (!critical) {
    // Nothing is known about the session and nothing says it is live.
    return 'closed';
  }
  // Live as far as anything says (active at the last reading, or a
  // safety-critical event with no reading), crisis state unknown.
  if (!critical) return 'duty';
  // The route's responder-first rule, bounded (services/gateStateOutage.ts).
  // The first such view of the session in an outage is written to the
  // integrity record there, at once.
  return allowStateUnknownView(FEED_VIEWER, sessionId) ? 'responder' : 'duty';
}

/**
 * The session half of the gate decision for one event (see the file header).
 * Never throws. `maxWaitMs` bounds how long the caller waits for a state read.
 */
export async function feedPlanForSession(sessionId: string, maxWaitMs: number, critical = false): Promise<FeedPlan> {
  const hit = feedStates.get(sessionId);
  if (hit && Date.now() - hit.at <= FEED_STATE_TTL_MS) return planFromState(hit.state);
  const pending = readFeedState(sessionId);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const result = await Promise.race([
    pending,
    new Promise<'slow'>((resolve) => {
      timer = setTimeout(() => resolve('slow'), maxWaitMs);
    }),
  ]);
  clearTimeout(timer);
  if (result === 'slow') {
    // The read goes on and fills the cache for the next event. Too slow for
    // this one is treated like a failure: the state is unknown now.
    noteGateStateReadFailed();
    return planFromMemory(sessionId, critical);
  }
  if (result === 'failed') return planFromMemory(sessionId, critical);
  return planFromState(result.state);
}

// ---- 3. the researcher half: duty rooms ---------------------------------------

/** Room that receives the FULL copy of a 'duty' event (C in the header). */
export function contentRoom(orgRoom: string): string {
  return `researchers:content:${orgRoom}`;
}

/** Room EXCLUDED from the withheld copy of a 'duty' event (X in the header). */
export function noWithheldRoom(orgRoom: string): string {
  return `researchers:no-withheld:${orgRoom}`;
}

/**
 * The "duty known" pair, the same two-room arrangement as C and X, for the
 * 'responder' plan: a researcher socket whose duty has been READ (on or off)
 * no longer ago than DUTY_READING_MAX_AGE_MS sits in
 *   K  = dutyKnownRoom(R)        receives the FULL copy of a 'responder' event
 *   KX = dutyKnownNoWithheldRoom(R)   is EXCLUDED from its withheld copy
 * and a socket whose duty is unknown (never read, or read too long ago) is in
 * neither, so it gets the withheld copy: unknown is the default, and nothing
 * has to happen for a socket to be treated as unknown. Entered K first and KX
 * one step later, left KX first and K one step later, so a socket changing
 * state between the two emits of one event gets both copies, never neither.
 */
export function dutyKnownRoom(orgRoom: string): string {
  return `researchers:duty-known:${orgRoom}`;
}
export function dutyKnownNoWithheldRoom(orgRoom: string): string {
  return `researchers:duty-known-no-withheld:${orgRoom}`;
}

/** How old a socket's last successful duty reading may be and still count as
 *  "duty known" for the 'responder' plan. */
export const DUTY_READING_MAX_AGE_MS = 10 * 60_000;

const dutyTiming = {
  /** Gap between the two room changes of one transition. Longer than the gap
   *  between the two messages of one event on another server process. */
  roomStepMs: 500,
  /** A socket leaves the content room this long before its duty lapses. */
  lapseMarginMs: 5_000,
  /** How often each researcher socket's duty is read again (DUTY_RECHECK_MS). */
  recheckMs: 15_000,
};
const DEFAULT_DUTY_TIMING = { ...dutyTiming };

/** Test hook: shorten (or restore, with no argument) the duty-room timings. */
export function setDutyTimingForTest(overrides?: Partial<typeof dutyTiming>): void {
  Object.assign(dutyTiming, DEFAULT_DUTY_TIMING, overrides ?? {});
}

/** The slice of a socket.io Socket a membership uses. */
export interface DutySocket {
  id: string;
  userId?: number;
  connected: boolean;
  rooms: Set<string>;
  join: (room: string) => unknown;
  leave: (room: string) => unknown;
  emit: (event: string, payload: unknown) => unknown;
}

function unrefTimer(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
  const timer = setTimeout(fn, Math.max(0, ms));
  timer.unref?.();
  return timer;
}

const memberships = new Map<string, DutyMembership>();

/** One (content, excluded) room pair of one socket: see dutyKnownRoom. */
class RoomPair {
  private stepTimer: ReturnType<typeof setTimeout> | null = null;
  private excludedLeftAt = 0;

  constructor(
    private readonly socket: DutySocket,
    readonly content: string,
    readonly excluded: string,
  ) {}

  get entered(): boolean {
    return this.socket.rooms.has(this.content);
  }

  private clear(): void {
    if (this.stepTimer) clearTimeout(this.stepTimer);
    this.stepTimer = null;
  }

  /** In: the content room now, the excluded room one step later. */
  enter(): void {
    this.clear();
    if (!this.socket.rooms.has(this.content)) this.socket.join(this.content);
    if (this.socket.rooms.has(this.excluded)) return;
    this.stepTimer = unrefTimer(() => {
      this.stepTimer = null;
      if (this.socket.rooms.has(this.content)) this.socket.join(this.excluded);
    }, dutyTiming.roomStepMs);
  }

  /** Out: the excluded room now, the content room one full step after it. */
  leaveInSteps(): void {
    this.clear();
    if (this.socket.rooms.has(this.excluded)) {
      this.socket.leave(this.excluded);
      this.excludedLeftAt = Date.now();
    }
    if (!this.socket.rooms.has(this.content)) return;
    const wait = Math.min(dutyTiming.roomStepMs, Math.max(0, this.excludedLeftAt + dutyTiming.roomStepMs - Date.now()));
    if (wait === 0) this.socket.leave(this.content);
    else {
      this.stepTimer = unrefTimer(() => {
        this.stepTimer = null;
        this.socket.leave(this.content);
      }, wait);
    }
  }

  stop(): void {
    this.clear();
  }
}

/** One researcher socket's place in the duty rooms of its organisation. */
export class DutyMembership {
  private readonly c: string;
  private readonly x: string;
  /** When this socket must be out of C (lapse - margin), or 0 when off. */
  private deadline = 0;
  /** Bumped by every transition, so a read that was in flight is discarded. */
  private generation = 0;
  private stepTimer: ReturnType<typeof setTimeout> | null = null;
  private lapseTimers: Array<ReturnType<typeof setTimeout>> = [];
  private recheckTimer: ReturnType<typeof setTimeout> | null = null;
  /** When this socket last left X (ms); 0 when it never has. */
  private xLeftAt = 0;
  /** Not to re-enter before this time: duty is being ended (see block). */
  private blockedUntil = 0;
  private stopped = false;
  /** When this socket's duty was last READ (ms), whatever it said; 0: never. */
  private dutyReadAt = 0;
  /** The duty read is failing and this socket is kept in the content room on
   *  its last successful reading (see refresh); since when (ms), or 0. */
  private heldSince = 0;
  private readonly known: RoomPair;

  constructor(
    private readonly socket: DutySocket,
    orgRoom: string,
  ) {
    this.c = contentRoom(orgRoom);
    this.x = noWithheldRoom(orgRoom);
    this.known = new RoomPair(socket, dutyKnownRoom(orgRoom), dutyKnownNoWithheldRoom(orgRoom));
  }

  /** Is this socket in the content room on a duty reading that could not be
   *  confirmed at the last re-check? */
  get heldOnLastReading(): boolean {
    return this.heldSince > 0 && this.socket.rooms.has(this.c);
  }

  /** Age of the last successful duty reading (ms); null when never read. */
  dutyReadingAgeMs(now: number): number | null {
    return this.dutyReadAt > 0 ? Math.max(0, now - this.dutyReadAt) : null;
  }

  /** Is this socket's duty known (read recently enough), on or off? */
  dutyKnown(now: number): boolean {
    return this.dutyReadAt > 0 && now - this.dutyReadAt <= DUTY_READING_MAX_AGE_MS;
  }

  /** Put the socket in or out of the "duty known" pair as its reading says. */
  private syncKnown(now: number): void {
    if (this.dutyKnown(now)) this.known.enter();
    else this.known.leaveInSteps();
  }

  get userId(): number | undefined {
    return this.socket.userId;
  }

  /** Is the socket in the content room right now? */
  get inContentRoom(): boolean {
    return this.socket.rooms.has(this.c);
  }

  /**
   * The lapse has passed and a timer is late. Still in two steps while the
   * margin allows it (a socket that left X and C in one tick could miss an
   * event another process emitted in between); in one step once the
   * declaration itself has lapsed.
   */
  expireIfDue(now: number): void {
    // A duty reading too old to count: out of the "duty known" pair (in two
    // steps, like every exit).
    if (this.known.entered && !this.dutyKnown(now)) this.known.leaveInSteps();
    if (this.deadline <= 0 || now < this.deadline) return;
    if (now >= this.deadline + dutyTiming.lapseMarginMs) this.leaveNow('duty lapsed');
    else this.leaveInSteps('duty lapsed');
  }

  /**
   * Duty is being ended for this account: out, in two steps, and no re-entry
   * until unblock() (the end is on record) or END_BLOCK_MS has passed (the
   * record was not written: the researcher is still on duty and the socket
   * comes back at a later re-check).
   */
  block(): void {
    this.blockedUntil = Date.now() + END_BLOCK_MS;
    this.leaveInSteps('duty ended');
  }

  unblock(): void {
    this.blockedUntil = 0;
  }

  /** Leave X, remembering when: C may not be left for one step after it. */
  private leaveX(): void {
    if (!this.socket.rooms.has(this.x)) return;
    this.socket.leave(this.x);
    this.xLeftAt = Date.now();
  }

  private clearTransitionTimers(): void {
    if (this.stepTimer) clearTimeout(this.stepTimer);
    this.stepTimer = null;
    for (const t of this.lapseTimers) clearTimeout(t);
    this.lapseTimers = [];
  }

  roomNames(): { c: string; x: string } {
    return { c: this.c, x: this.x };
  }

  /** Out of both rooms in one step: the second step of a two-step leave, and
   *  the lapse itself (X was left one step earlier by its own timer, or the
   *  lapse time has already passed). */
  leaveNow(why: string, quiet = false): void {
    const was = this.socket.rooms.has(this.c) || this.socket.rooms.has(this.x);
    this.generation += 1;
    this.clearTransitionTimers();
    this.deadline = 0;
    this.heldSince = 0;
    this.leaveX();
    this.socket.leave(this.c);
    if (was && !quiet) {
      log.info(`researcher socket ${this.socket.id} left the live content room (${why})`);
      void this.leaveGatedSessionRooms();
    }
  }

  /**
   * Off duty: leave X now, and C one full step after X was left (see the file
   * header). Calling it again does not postpone the second step. `quiet`: the
   * gate went off, so no session room is touched.
   */
  leaveInSteps(why: string, quiet = false): void {
    const lapse = this.deadline > 0 ? this.deadline + dutyTiming.lapseMarginMs : 0;
    this.generation += 1;
    this.clearTransitionTimers();
    this.leaveX();
    if (!this.socket.rooms.has(this.c)) {
      this.deadline = 0;
      return;
    }
    const now = Date.now();
    // One step after X was left, and by the lapse of the declaration at the
    // latest, whatever the step.
    // (Never more than one step: a clock set back must not hold the socket in.)
    let wait = Math.min(dutyTiming.roomStepMs, Math.max(0, this.xLeftAt + dutyTiming.roomStepMs - now));
    if (lapse > 0) wait = Math.min(wait, Math.max(0, lapse - now));
    if (wait === 0) this.leaveNow(why, quiet);
    else this.stepTimer = unrefTimer(() => this.leaveNow(why, quiet), wait);
  }

  private enter(lapseAt: number): void {
    const now = Date.now();
    this.deadline = lapseAt - dutyTiming.lapseMarginMs;
    this.clearTransitionTimers();
    if (!this.socket.rooms.has(this.c)) {
      this.socket.join(this.c);
      log.info(`researcher socket ${this.socket.id} joined the live content room (on safety-monitoring duty)`);
    }
    if (!this.socket.rooms.has(this.x)) {
      this.stepTimer = unrefTimer(() => {
        this.stepTimer = null;
        if (this.socket.rooms.has(this.c) && Date.now() < this.deadline - dutyTiming.roomStepMs) {
          this.socket.join(this.x);
        }
      }, dutyTiming.roomStepMs);
    }
    this.lapseTimers = [
      unrefTimer(() => this.leaveX(), this.deadline - dutyTiming.roomStepMs - now),
      unrefTimer(() => this.leaveNow('duty lapsed'), this.deadline - now),
    ];
  }

  /**
   * Read the gate and this researcher's duty and put the socket where they
   * say. Never throws.
   *
   * A duty read that FAILS (harness audit row 14, path 11):
   *   - a socket that is NOT in the content room stays out: an unreadable duty
   *     never opens content, and after DUTY_READING_MAX_AGE_MS the socket's
   *     duty is "unknown" (out of the duty-known pair);
   *   - a socket that IS in the content room, put there by a successful
   *     reading whose declaration has not lapsed, STAYS until that lapse. It
   *     used to be taken out, which meant a database outage with the gate on
   *     left nobody on the researcher side with the content of a crisis alert.
   *     The stay is bounded by the same local lapse timers as ever (no read is
   *     needed to leave), an end of duty still takes the socket out first
   *     (endDutyMemberships, no read either), and it is recorded: an error
   *     line here, and an integrity event on the first session whose content
   *     is delivered that way (noteUnconfirmedDutyDelivery).
   */
  async refresh(): Promise<void> {
    if (this.stopped) return;
    if (!this.socket.connected) {
      this.stop();
      return;
    }
    const generation = this.generation;
    try {
      const gateOn = gateOverride !== null ? gateOverride : await researcherRedactionGateEnabled();
      if (!gateOn || typeof this.socket.userId !== 'number') {
        // Gate off: the rooms are not used and nobody is removed from a
        // session room. Leave quietly so a later switch-on starts clean.
        if (generation === this.generation) this.leaveInSteps('gate off', true);
        this.known.leaveInSteps();
        return;
      }
      const read = await this.readLapse();
      if (generation !== this.generation || this.stopped) return;
      const now = Date.now();
      if (read.ok) this.dutyReadAt = now;
      this.syncKnown(now);
      // Being ended: stay out whatever was read (the end may not be on record yet).
      if (now < this.blockedUntil) return;
      if (!read.ok) {
        if (this.socket.rooms.has(this.c) && this.deadline > now) {
          if (this.heldSince === 0) {
            this.heldSince = now;
            log.error(
              `safety-monitoring duty of researcher socket ${this.socket.id} could not be read; it STAYS in the live ` +
                `content room on its last reading until that declaration lapses (${new Date(this.deadline).toISOString()})`,
            );
          }
          return;
        }
        this.leaveInSteps('duty unreadable');
        void this.leaveGatedSessionRooms();
        return;
      }
      this.heldSince = 0;
      const lapseAt = read.lapseAt;
      if (lapseAt === null || lapseAt - dutyTiming.lapseMarginMs - dutyTiming.roomStepMs <= now) {
        this.leaveInSteps(lapseAt === null ? 'not on duty' : 'duty about to lapse');
        // Not on duty with the gate on: no gated session room either, however
        // the socket came to be in one (joined before the gate was on).
        void this.leaveGatedSessionRooms();
        return;
      }
      const joined = !this.socket.rooms.has(this.c);
      this.enter(lapseAt);
      if (joined) {
        // Verify after the join: a declaration that ended while the first
        // read was in flight is seen by this one, and one that ends after it
        // started removes the socket itself (endDutyMemberships). A read that
        // fails here changes nothing: the reading a moment ago stands.
        const entered = this.generation;
        const again = await this.readLapse();
        if (entered === this.generation && again.ok && again.lapseAt === null) {
          this.leaveInSteps('duty ended during the join');
        }
      }
    } catch (err) {
      log.error({ err }, `duty re-check failed for researcher socket ${this.socket.id}; treated as not on duty`);
      this.leaveInSteps('duty re-check failed');
    }
  }

  /** When the declaration lapses (ms; null: not on duty), or `ok: false` when
   *  the duty could not be read. */
  private async readLapse(): Promise<{ ok: true; lapseAt: number | null } | { ok: false }> {
    try {
      const duty = await getMonitoringDuty(this.socket.userId as number);
      if (!duty.onDuty || !duty.expiresAt) return { ok: true, lapseAt: null };
      const lapseAt = new Date(duty.expiresAt).getTime();
      return { ok: true, lapseAt: Number.isFinite(lapseAt) ? lapseAt : null };
    } catch (err) {
      log.error({ err }, 'could not read safety-monitoring duty for the live feed');
      return { ok: false };
    }
  }

  /**
   * Leave every `session:<id>` room whose session the gate would not serve
   * this researcher now: kept only when the session is open for crisis
   * response, or (state unreadable) inside the bounded state_unknown
   * allowance. Only ever called with the gate on and the researcher off duty.
   */
  private async leaveGatedSessionRooms(): Promise<void> {
    try {
      const rooms = [...this.socket.rooms].filter((r) => r.startsWith('session:'));
      if (rooms.length === 0) return;
      const ids = rooms.map((r) => r.slice('session:'.length));
      let states: Map<string, SessionGateState> | null = null;
      try {
        states = await getSessionGateStates(ids);
        noteGateStateReadOk();
      } catch (err) {
        noteGateStateReadFailed();
        log.error({ err }, 'could not read session states to re-check live rooms after duty');
      }
      // Back on duty while that was read: nothing to remove.
      if (this.socket.rooms.has(this.c)) return;
      for (const sessionId of ids) {
        const state = states?.get(sessionId);
        const keep = states
          ? state?.crisisFlagged === true || (state?.status === 'active' && state.recentHighRisk === true)
          : typeof this.socket.userId === 'number' && allowStateUnknownView(this.socket.userId, sessionId);
        if (keep) continue;
        this.socket.leave(`session:${sessionId}`);
        this.socket.emit('session:join-denied', { sessionId, reason: 'monitoring_duty_required' });
      }
    } catch (err) {
      log.error({ err }, 'could not remove live session rooms after safety-monitoring duty');
    }
  }

  /** Begin: first read now, then every recheckMs until the socket is gone. */
  start(): void {
    const tick = (): void => {
      if (this.stopped) return;
      void this.refresh().finally(() => {
        if (this.stopped) return;
        this.recheckTimer = unrefTimer(tick, dutyTiming.recheckMs);
      });
    };
    tick();
  }

  stop(): void {
    this.stopped = true;
    this.generation += 1;
    this.clearTransitionTimers();
    if (this.recheckTimer) clearTimeout(this.recheckTimer);
    this.recheckTimer = null;
    this.deadline = 0;
    this.heldSince = 0;
    this.known.stop();
    memberships.delete(this.socket.id);
  }
}

/**
 * Track a researcher socket that has joined its organisation's room. Idempotent
 * per socket. The caller stops it on disconnect (stopDutyMembership).
 */
export function trackDutyMembership(socket: DutySocket, orgRoom: string): DutyMembership {
  const existing = memberships.get(socket.id);
  if (existing) return existing;
  const membership = new DutyMembership(socket, orgRoom);
  memberships.set(socket.id, membership);
  membership.start();
  return membership;
}

export function stopDutyMembership(socketId: string): void {
  memberships.get(socketId)?.stop();
}

/** Before a gated emit: any membership whose lapse has passed is out now. */
export function expireDueMemberships(): void {
  if (memberships.size === 0) return;
  const now = Date.now();
  for (const membership of memberships.values()) membership.expireIfDue(now);
}

/**
 * How many researcher sockets of THIS process are in the content room on a
 * duty reading that could not be confirmed, and how old the oldest such
 * reading is. Zero when the duty reads are working.
 */
export function unconfirmedDutyHolds(now: number = Date.now()): { sockets: number; oldestReadingAgeMs: number } {
  let sockets = 0;
  let oldest = 0;
  for (const m of memberships.values()) {
    if (!m.heldOnLastReading) continue;
    sockets += 1;
    oldest = Math.max(oldest, m.dutyReadingAgeMs(now) ?? 0);
  }
  return { sockets, oldestReadingAgeMs: oldest };
}

/** Put this account's sockets IN THIS PROCESS where its duty says, now.
 *  Called when a duty change is on record: lifts the block of an ending. */
export async function refreshDutyMemberships(userId: number): Promise<void> {
  const mine = [...memberships.values()].filter((m) => m.userId === userId);
  for (const m of mine) m.unblock();
  await Promise.all(mine.map((m) => m.refresh()));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Take this account's sockets IN THIS PROCESS out of the duty rooms: X now,
 *  C one step later, and no re-entry until the end is announced as recorded. */
async function endLocalMemberships(userId: number): Promise<void> {
  const mine = [...memberships.values()].filter((m) => m.userId === userId);
  if (mine.length === 0) return;
  for (const m of mine) m.block();
  await sleep(dutyTiming.roomStepMs);
  // (leaveInSteps has its own timer for this; done here too so the caller
  // can rely on it when this resolves.)
  for (const m of mine) m.leaveNow('duty ended');
}

// ---- 4. between server processes -----------------------------------------------

const DUTY_CHANGED_EVENT = 'feed:duty-changed';
const DUTY_ENDING_EVENT = 'feed:duty-ending';
const CRISIS_SIGNAL_EVENT = 'feed:crisis-signal';
/** Longest a request waits for the other processes to answer an announcement. */
export const DUTY_ANNOUNCE_TIMEOUT_MS = 2_000;
/** How long a membership asked to end stays out when no "recorded" follows. */
const END_BLOCK_MS = 10_000;

/** The slice of a socket.io Server the cluster messages use. */
export interface FeedClusterIo {
  on: (event: string, listener: (...args: never[]) => void) => unknown;
  serverSideEmit: (event: string, ...args: unknown[]) => unknown;
  of: (nsp: string) => { adapter: { serverCount?: () => Promise<number> | number } };
}

/** How the other server processes answered an announcement. */
export type AnnounceOutcome = 'single' | 'applied' | 'timeout' | 'failed';

let clusterIo: FeedClusterIo | null = null;

/**
 * Listen for the other server processes' announcements, and remember `io` to
 * announce this one's. Called once at socket setup. Idempotent per server.
 */
export function registerFeedClusterSync(io: FeedClusterIo): void {
  if (clusterIo === io) return;
  clusterIo = io;
  const forAccount = (what: string, apply: (userId: number) => Promise<void>) =>
    ((userId: unknown, done?: unknown) => {
      const answer = typeof done === 'function' ? (done as (reply: string) => void) : null;
      if (typeof userId !== 'number') {
        answer?.('ignored');
        return;
      }
      void apply(userId)
        .catch((err: unknown) => log.error({ err }, `could not apply ${what} announced by another process`))
        .finally(() => answer?.('applied'));
    }) as (...args: never[]) => void;
  io.on(DUTY_CHANGED_EVENT, forAccount('a duty change', refreshDutyMemberships));
  io.on(DUTY_ENDING_EVENT, forAccount('the end of a duty', endLocalMemberships));
  io.on(CRISIS_SIGNAL_EVENT, ((sessionId: unknown) => {
    if (typeof sessionId === 'string') markFeedStateStale(sessionId);
  }) as (...args: never[]) => void);
}

/** Test hook: forget the server (a test that builds several). */
export function clearFeedClusterSyncForTest(): void {
  clusterIo = null;
}

/** Ask every OTHER server process to apply `event` for this account, and wait
 *  (bounded) for all of them to answer. Never throws. */
async function askOtherProcesses(event: string, userId: number, extraWaitMs = 0): Promise<AnnounceOutcome> {
  const io = clusterIo;
  if (!io) return 'single';
  try {
    const count = await io.of('/').adapter.serverCount?.();
    if (typeof count !== 'number' || count <= 1) return 'single';
    const outcome = await new Promise<AnnounceOutcome>((resolve) => {
      // The adapter answers the callback itself when its own (longer) request
      // timeout passes; this timer is what bounds the wait.
      const timer = setTimeout(() => resolve('timeout'), DUTY_ANNOUNCE_TIMEOUT_MS + extraWaitMs);
      timer.unref?.();
      io.serverSideEmit(event, userId, (err: unknown) => {
        clearTimeout(timer);
        resolve(err ? 'timeout' : 'applied');
      });
    });
    if (outcome !== 'applied') {
      log.warn(
        `${event} for account ${userId} was not confirmed by every server process; ` +
          'the others follow at their next duty re-check',
      );
    }
    return outcome;
  } catch (err) {
    log.error({ err }, `could not announce ${event} to the other server processes`);
    return 'failed';
  }
}

/**
 * This account's duty changed and the change is ON RECORD (declared, renewed,
 * ended): put its sockets where the duty says in EVERY server process, and
 * resolve when all of them have (or DUTY_ANNOUNCE_TIMEOUT_MS has passed: a
 * process that did not answer catches up at its next re-check, within
 * DUTY_RECHECK_MS). Returns how the other processes answered. Never throws.
 */
export async function announceDutyChange(userId: number): Promise<AnnounceOutcome> {
  const local = refreshDutyMemberships(userId).catch((err: unknown) =>
    log.error({ err }, 'could not apply the duty change to live sockets'),
  );
  const others = await askOtherProcesses(DUTY_CHANGED_EVENT, userId);
  await local;
  return others;
}

/**
 * Duty is about to be ended for this account: take every socket of it out of
 * the duty rooms, in every server process (each its own: see the file
 * header), X first and C one step later, and keep them out until the end is
 * announced as recorded (announceDutyChange). Resolves when this process's
 * are out and every other process has answered that its are (bounded). The
 * monitoring-duty route calls it BEFORE it records the end. Never throws.
 */
export async function endDutyMemberships(userId: number): Promise<AnnounceOutcome> {
  const local = endLocalMemberships(userId).catch((err: unknown) =>
    log.error({ err }, 'could not take live sockets out of the duty rooms'),
  );
  const others = await askOtherProcesses(DUTY_ENDING_EVENT, userId, dutyTiming.roomStepMs);
  await local;
  return others;
}

/** Test hook: forget every membership. */
export function clearDutyMembershipsForTest(): void {
  for (const m of [...memberships.values()]) m.stop();
  memberships.clear();
}

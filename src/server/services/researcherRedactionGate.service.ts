// Researcher redaction gate (harness PRD R3, ai-therapist-491): who gets
// which view of a session.
//
// THE SWITCH is system_config.researcher_redaction_gate: on only for a
// literal {"enabled": true}. It is read through a short in-memory cache
// (SWITCH_TTL_MS, one read in flight at a time), so a change applies within
// that many milliseconds in each server process. What a read that fails or
// takes longer than GATE_READ_TIMEOUT_MS means depends on what this process
// last read successfully:
//   - it has never read the switch: off (every researcher surface is what it
//     was before this module existed);
//   - it last read it as on: it STAYS ON. A privacy gate must not fall open
//     because the database was slow for a moment;
//   - it last read it as off: it stays off.
// An absent row and a malformed value are successful reads of "off".
//
// With the switch ON, a RESEARCHER's view of one session is decided by
// decideResearcherView, in this order:
//
//   1. The session carries a crisis flag that no member of staff has removed
//      (therapy_sessions.crisis_flagged), active or ended -> the view as it
//      was before the gate ('crisis_response'). Removing the flag is the
//      staff acknowledgement the database already records (docs/crisis.md).
//   2. The session is ACTIVE and a high-severity risk score or crisis event
//      was recorded for it in the last RECENT_HIGH_RISK_MINUTES, newer than
//      any staff unflag -> the same view ('recent_high_risk'). A high alert
//      is sent whether or not the flag row was written (the flag write is
//      retried in the background), so a researcher following a page must not
//      meet the gated view while the flag is still on its way.
//   3. The session is ACTIVE and the researcher has declared safety-monitoring
//      duty (db/redactionGate.queries.ts) -> the same view ('on_duty').
//   4. The session is ACTIVE and rule 1 or 2 could not be evaluated: the read
//      failed and this process holds no reading of the session from the last
//      SESSION_STATE_MAX_AGE_MS -> the same view ('state_unknown'). Stated
//      precisely: when it is known that a session is live but not known
//      whether it is in crisis, a researcher entitled to open it is served as
//      a responder, and the audit row says on what basis. The alternative is
//      a gate that blinds a crisis response whenever a read fails. It is
//      bounded: only while the read is failing, for at most
//      STATE_UNKNOWN_MAX_MINUTES per researcher per session, with one
//      integrity event per outage per session (services/gateStateOutage.ts).
//   5. Otherwise -> the gated view ('gated'): message text only where
//      redaction succeeded and was checked (db/redactionVerifiedSql.ts), and
//      raw-derived free text withheld (utils/researcherGateScrub.ts). This
//      includes an active session opened by a researcher who is not on duty,
//      an ended session whose state could not be read, and a session whose
//      status is not known at all.
//
// A failed session-state read falls back to the last reading this process
// made of that session (within SESSION_STATE_MAX_AGE_MS): a session it last
// knew as crisis-flagged stays open for response (rule 1), and one it last
// knew as active is "known to be live" for rule 4. A remembered "not flagged"
// is never used to gate: it is treated as unknown. A failed duty read is
// "not on duty" and touches none of rules 1, 2 and 4.
//
// Therapists and every other role are not subject to the gate. Who may open a
// session at all (organisation, caseload) is decided before this, by
// requireSessionClientAccess / mayAccessSession; this module never widens it.
//
// Exports (bulk or single-session) are research use: they are always gated
// when the switch is on, whatever the session's state or the caller's duty.
import { createLogger } from '../utils/logger.js';
// Through the db barrel, like the routes: a test that replaces the barrel
// with a mock gets a switch that reads as off, and never a real connection.
import {
  MONITORING_DUTY_END,
  MONITORING_DUTY_START,
  getMonitoringDuty,
  getSessionGateStates,
  getSystemConfigByKey,
  recordMonitoringDuty,
  type SessionGateState,
} from '../db/index.js';
import {
  MONITORING_DUTY_HOURS,
  RESEARCHER_REDACTION_GATE_CONFIG_KEY,
  type MonitoringDutyState,
  type ResearcherViewBasis,
} from '../../shared/researcherRedactionGate.js';

import { allowStateUnknownView, noteGateStateReadFailed, noteGateStateReadOk } from './gateStateOutage.js';

const log = createLogger('researcherRedactionGate');

/** Longest the switch read may take; a slower one counts as a failed read. */
export const GATE_READ_TIMEOUT_MS = 1_000;
/** How long one successful switch read is reused. */
export const SWITCH_TTL_MS = 5_000;
/** How old a remembered session state may be and still stand in for a read
 *  that failed. */
export const SESSION_STATE_MAX_AGE_MS = 10 * 60_000;
const SESSION_STATE_CACHE_MAX = 5_000;

// The unit suite runs one module instance across many cases that each set
// the switch differently, so the caches are off under NODE_ENV=test unless a
// test turns them on (configureGateCachesForTest). Everywhere else they are
// on.
let cachesEnabled = process.env.NODE_ENV !== 'test';
let switchReading: { value: boolean; readAt: number } | null = null;
let switchInFlight: Promise<boolean> | null = null;
const sessionStates = new Map<string, { state: SessionGateState; at: number }>();

/** Tests only: turn the caches on or off, and forget everything they hold. */
export function configureGateCachesForTest(enabled: boolean): void {
  cachesEnabled = enabled;
  switchReading = null;
  switchInFlight = null;
  sessionStates.clear();
}

function valueIsOn(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (value as { enabled?: unknown }).enabled === true
  );
}

/** One read of the row. Throws when the database does not answer in time; a
 *  row that is absent or not the expected shape is a successful "off". */
async function readSwitchRow(): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const row = await Promise.race([
      getSystemConfigByKey(RESEARCHER_REDACTION_GATE_CONFIG_KEY),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`switch read timed out after ${GATE_READ_TIMEOUT_MS} ms`)),
          GATE_READ_TIMEOUT_MS,
        );
      }),
    ]);
    const value = row?.config_value;
    if (typeof value !== 'string') return valueIsOn(value);
    try {
      return valueIsOn(JSON.parse(value) as unknown);
    } catch {
      return false;
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Is the researcher redaction gate on? Never throws. See the file header for
 * what a failed read means: off if this process has never read the switch,
 * otherwise whatever it last read.
 */
export async function researcherRedactionGateEnabled(): Promise<boolean> {
  if (cachesEnabled && switchReading && Date.now() - switchReading.readAt < SWITCH_TTL_MS) {
    return switchReading.value;
  }
  if (cachesEnabled && switchInFlight) return switchInFlight;
  const read = (async () => {
    try {
      const value = await readSwitchRow();
      if (cachesEnabled) switchReading = { value, readAt: Date.now() };
      return value;
    } catch (err) {
      if (cachesEnabled && switchReading) {
        log.warn(
          { err },
          `could not read ${RESEARCHER_REDACTION_GATE_CONFIG_KEY}; keeping the last value read (${switchReading.value ? 'on' : 'off'})`,
        );
        return switchReading.value;
      }
      log.warn({ err }, `could not read ${RESEARCHER_REDACTION_GATE_CONFIG_KEY}; never read by this process, so off`);
      return false;
    } finally {
      switchInFlight = null;
    }
  })();
  if (cachesEnabled) switchInFlight = read;
  return read;
}

/**
 * Is this researcher on declared safety-monitoring duty? Never throws: a read
 * that fails is "not on duty" (deny by default), logged at error level. The
 * crisis-response rules do not come through here.
 */
export async function isOnMonitoringDuty(userId: number | null | undefined): Promise<boolean> {
  if (typeof userId !== 'number') return false;
  try {
    return (await getMonitoringDuty(userId)).onDuty;
  } catch (err) {
    log.error({ err }, 'could not read safety-monitoring duty; treating the researcher as not on duty');
    return false;
  }
}

export interface ResearcherViewDecision {
  basis: ResearcherViewBasis;
  /** True for every basis but 'gated': serve what was served before the gate. */
  legacy: boolean;
}

const LEGACY = (basis: ResearcherViewBasis): ResearcherViewDecision => ({ basis, legacy: true });

/**
 * The pure rule (see the file header). `session` null means nothing is known
 * about the session, not even whether it is live: gated. Inside a state,
 * `crisisFlagged` / `recentHighRisk` null mean that fact could not be read.
 */
export function decideResearcherView(input: {
  gateOn: boolean;
  role: string | null | undefined;
  onDuty: boolean;
  session: SessionGateState | null;
}): ResearcherViewDecision {
  if (!input.gateOn) return LEGACY('gate_off');
  if (input.role !== 'researcher') return LEGACY('not_researcher');
  const s = input.session;
  if (s?.crisisFlagged === true) return LEGACY('crisis_response');
  if (s?.status === 'active') {
    if (s.recentHighRisk === true) return LEGACY('recent_high_risk');
    if (input.onDuty) return LEGACY('on_duty');
    if (s.crisisFlagged === null || s.recentHighRisk === null) return LEGACY('state_unknown');
  }
  return { basis: 'gated', legacy: false };
}

/** Who is asking. Built from the express session (or a socket's). */
export interface GateCaller {
  role: string | null | undefined;
  userId: number | null | undefined;
}

/**
 * Everything needed to decide many sessions for one caller: the switch and,
 * only when it is on and the caller is a researcher, their duty. One switch
 * read and at most one duty read per request.
 */
export interface GateContext {
  gateOn: boolean;
  role: string | null | undefined;
  onDuty: boolean;
  /** False when the caller's view can never be gated (switch off, or not a
   *  researcher): callers skip every gate query. */
  applies: boolean;
}

export async function loadGateContext(caller: GateCaller): Promise<GateContext> {
  const gateOn = await researcherRedactionGateEnabled();
  const applies = gateOn && caller.role === 'researcher';
  const onDuty = applies ? await isOnMonitoringDuty(caller.userId) : false;
  return { gateOn, role: caller.role, onDuty, applies };
}

export function decideForSession(ctx: GateContext, session: SessionGateState | null): ResearcherViewDecision {
  return decideResearcherView({ gateOn: ctx.gateOn, role: ctx.role, onDuty: ctx.onDuty, session });
}

function rememberState(sessionId: string, state: SessionGateState): void {
  if (!cachesEnabled) return;
  sessionStates.delete(sessionId);
  sessionStates.set(sessionId, { state, at: Date.now() });
  if (sessionStates.size > SESSION_STATE_CACHE_MAX) {
    const oldest = sessionStates.keys().next().value;
    if (oldest !== undefined) sessionStates.delete(oldest);
  }
}

function recallState(sessionId: string): SessionGateState | null {
  const hit = sessionStates.get(sessionId);
  if (!hit) return null;
  if (Date.now() - hit.at > SESSION_STATE_MAX_AGE_MS) {
    sessionStates.delete(sessionId);
    return null;
  }
  return hit.state;
}

/**
 * Read the gate state of some sessions. When the read fails, a session this
 * process read in the last SESSION_STATE_MAX_AGE_MS is answered from that
 * reading, used in one direction only: a crisis flag it saw still stands (so
 * the session stays open for response), and the status it saw still stands;
 * but "not flagged, no high risk" a few minutes ago says nothing about now,
 * so those come back as unknown (null). The other sessions are absent, and
 * `failed` says the absence means "unknown", not "no such session".
 */
async function readSessionStates(
  sessionIds: string[],
): Promise<{ states: Map<string, SessionGateState>; failed: boolean }> {
  try {
    const states = await getSessionGateStates(sessionIds);
    for (const [id, state] of states) rememberState(id, state);
    noteGateStateReadOk();
    return { states, failed: false };
  } catch (err) {
    noteGateStateReadFailed();
    const states = new Map<string, SessionGateState>();
    for (const id of sessionIds) {
      const remembered = recallState(id);
      if (!remembered) continue;
      states.set(
        id,
        remembered.crisisFlagged === true
          ? remembered
          : { status: remembered.status, crisisFlagged: null, recentHighRisk: null },
      );
    }
    log.error(
      { err },
      `could not read session states for the redaction gate; ${states.size} of ${sessionIds.length} served from the last reading`,
    );
    return { states, failed: true };
  }
}

/** What a route already knows about the session from the row it loaded. */
export interface KnownSessionState {
  status?: string | null;
  crisisFlagged?: boolean;
}

/**
 * Decide one session for one caller. When the gate does not apply nothing
 * about the session is read. `known` is what the route already has from the
 * session row it loaded; the rest is read here, once, and only when the
 * answer can depend on it.
 */
export async function researcherViewOfSession(
  caller: GateCaller,
  sessionId: string,
  known: KnownSessionState = {},
): Promise<ResearcherViewDecision> {
  const ctx = await loadGateContext(caller);
  if (!ctx.applies) return decideForSession(ctx, null);

  // Settled without another read: a flag the route has already seen, or a
  // session the route knows is unflagged and that duty already opens or that
  // is not live (recent high risk only ever opens a live session).
  if (known.crisisFlagged === true) {
    return decideForSession(ctx, { status: known.status ?? null, crisisFlagged: true, recentHighRisk: false });
  }
  if (known.crisisFlagged === false && known.status !== undefined && (known.status !== 'active' || ctx.onDuty)) {
    return decideForSession(ctx, { status: known.status, crisisFlagged: false, recentHighRisk: false });
  }

  const { states, failed } = await readSessionStates([sessionId]);
  const read = states.get(sessionId);
  // No row and the read worked: no such session. Nothing is known: gated.
  if (!read && !failed && known.status === undefined) return decideForSession(ctx, null);
  return boundStateUnknown(
    caller,
    sessionId,
    decideForSession(ctx, {
      status: known.status !== undefined ? known.status : (read?.status ?? null),
      crisisFlagged: known.crisisFlagged ?? (read ? read.crisisFlagged : failed ? null : false),
      recentHighRisk: read ? (read.recentHighRisk ?? false) : failed ? null : false,
    }),
  );
}

/**
 * Rule 4 is bounded (services/gateStateOutage.ts): `state_unknown` stands only
 * inside the caller's allowance for this session, and is the gated view after
 * it. Every other decision passes through unchanged.
 */
function boundStateUnknown(
  caller: GateCaller,
  sessionId: string,
  decision: ResearcherViewDecision,
): ResearcherViewDecision {
  if (decision.basis !== 'state_unknown') return decision;
  if (typeof caller.userId === 'number' && allowStateUnknownView(caller.userId, sessionId)) return decision;
  return { basis: 'gated', legacy: false };
}

/**
 * Decide a list of rows that each belong to a session (crisis events, risk
 * scores). Returns a function answering "is this session's view gated for
 * the caller?". A row with no session id is never gated here (thread-origin
 * crisis events are outside this gate: they have no session to end). When the
 * session states cannot be read, a session this process read recently keeps
 * that reading (so one it knew as flagged stays open) and every other session
 * is gated: for a list nothing says which of them are live.
 */
export async function gatedSessionPredicate(
  caller: GateCaller,
  sessionIds: Array<string | null | undefined>,
): Promise<{ applies: boolean; isGated: (sessionId: string | null | undefined) => boolean }> {
  const ctx = await loadGateContext(caller);
  if (!ctx.applies) return { applies: false, isGated: () => false };
  const { states } = await readSessionStates(sessionIds.filter((id): id is string => typeof id === 'string'));
  // One answer per session per call: the state_unknown allowance counts views.
  const decided = new Map<string, boolean>();
  return {
    applies: true,
    isGated: (sessionId) => {
      if (typeof sessionId !== 'string' || !sessionId) return false;
      let gated = decided.get(sessionId);
      if (gated === undefined) {
        gated = !boundStateUnknown(caller, sessionId, decideForSession(ctx, states.get(sessionId) ?? null)).legacy;
        decided.set(sessionId, gated);
      }
      return gated;
    },
  };
}

// ---- safety-monitoring duty ------------------------------------------------

/** What GET /admin/api/monitoring-duty answers. Throws on a duty read error. */
export async function getMonitoringDutyState(userId: number): Promise<MonitoringDutyState> {
  const [gateOn, duty] = await Promise.all([researcherRedactionGateEnabled(), getMonitoringDuty(userId)]);
  return { gate_enabled: gateOn, on_duty: duty.onDuty, since: duty.since, expires_at: duty.expiresAt };
}

/** Declare (or renew) duty. The audit row is the state; throws if not written. */
export async function startMonitoringDuty(userId: number, role: string | null): Promise<MonitoringDutyState> {
  await recordMonitoringDuty(userId, role, MONITORING_DUTY_START, {
    declared: 'I am on safety-monitoring duty',
    lapses_after_hours: MONITORING_DUTY_HOURS,
  });
  return getMonitoringDutyState(userId);
}

/** End duty. Throws if the audit row was not written. */
export async function endMonitoringDuty(userId: number, role: string | null): Promise<MonitoringDutyState> {
  await recordMonitoringDuty(userId, role, MONITORING_DUTY_END, {});
  return getMonitoringDutyState(userId);
}

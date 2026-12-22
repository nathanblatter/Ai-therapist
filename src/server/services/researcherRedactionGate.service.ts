// Researcher redaction gate (harness PRD R3, ai-therapist-491): who gets
// which view of a session.
//
// The switch is system_config.researcher_redaction_gate, read fail-safe: on
// only for a literal {"enabled": true}. An absent row, a malformed value, a
// read that fails or hangs: off, and every researcher surface is exactly what
// it was before this module existed. Read uncached, so a change applies to
// the next request whichever container serves it.
//
// With the switch ON, a RESEARCHER's view of one session is decided here
// (decideResearcherView), from two facts about the session and one about the
// researcher:
//
//   1. The session carries a crisis flag that no member of staff has removed
//      (therapy_sessions.crisis_flagged). -> the view as it was before the
//      gate ('crisis_response'). Removing the flag is the staff
//      acknowledgement the database already records (docs/crisis.md); until
//      someone does that, anyone entitled to open the session can read what
//      they need to respond, whether it is still active or has ended. This
//      rule does not depend on the duty read below, so nothing that can fail
//      in this module can blind a crisis response.
//   2. The session is active AND the researcher has declared safety-monitoring
//      duty (db/redactionGate.queries.ts, rows in the data-access audit).
//      -> the view as it was before the gate ('on_duty'): raw content, live.
//   3. Otherwise -> the gated view ('gated'): message text only where
//      redaction succeeded and was checked (db/redactionVerifiedSql.ts), and
//      raw-derived free text withheld (utils/researcherGateScrub.ts). This
//      includes an ACTIVE session opened by a researcher who is not on duty:
//      deny by default.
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

const log = createLogger('researcherRedactionGate');

/** Longest the switch read may take; a slower one is off. */
export const GATE_READ_TIMEOUT_MS = 1_000;

function valueIsOn(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (value as { enabled?: unknown }).enabled === true
  );
}

/** Is the researcher redaction gate on? Never throws; anything but a literal
 *  {"enabled": true} read in time is off. */
export async function researcherRedactionGateEnabled(): Promise<boolean> {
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
    const parsed = typeof value === 'string' ? (JSON.parse(value) as unknown) : value;
    return valueIsOn(parsed);
  } catch (err) {
    log.warn({ err }, `could not read ${RESEARCHER_REDACTION_GATE_CONFIG_KEY}; treating it as off`);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Is this researcher on declared safety-monitoring duty? Never throws: a read
 * that fails is "not on duty" (deny by default), logged at error level. The
 * crisis-response rule does not come through here.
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
 * The pure rule (see the file header). `session` null means the session's
 * state could not be established: gated, because unknown is not open.
 */
export function decideResearcherView(input: {
  gateOn: boolean;
  role: string | null | undefined;
  onDuty: boolean;
  session: SessionGateState | null;
}): ResearcherViewDecision {
  if (!input.gateOn) return LEGACY('gate_off');
  if (input.role !== 'researcher') return LEGACY('not_researcher');
  if (input.session?.crisisFlagged === true) return LEGACY('crisis_response');
  if (input.session?.status === 'active' && input.onDuty) return LEGACY('on_duty');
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

/**
 * Decide one session for one caller. When the gate does not apply the
 * session's state is not read at all. `known` is the state when the route has
 * the session row already; otherwise it is read here, and a failed read is
 * gated (never open).
 */
export async function researcherViewOfSession(
  caller: GateCaller,
  sessionId: string,
  known?: SessionGateState | null,
): Promise<ResearcherViewDecision> {
  const ctx = await loadGateContext(caller);
  if (!ctx.applies) return decideForSession(ctx, null);
  let state = known ?? null;
  if (known === undefined) {
    try {
      state = (await getSessionGateStates([sessionId])).get(sessionId) ?? null;
    } catch (err) {
      log.error({ err }, 'could not read the session state for the redaction gate; serving the gated view');
      state = null;
    }
  }
  return decideForSession(ctx, state);
}

/**
 * Decide a list of rows that each belong to a session (crisis events, risk
 * scores). Returns a function answering "is this session's view gated for
 * the caller?". A row with no session id is never gated here (thread-origin
 * crisis events are outside this gate: they have no session to end). When the
 * session states cannot be read, every session is gated.
 */
export async function gatedSessionPredicate(
  caller: GateCaller,
  sessionIds: Array<string | null | undefined>,
): Promise<{ applies: boolean; isGated: (sessionId: string | null | undefined) => boolean }> {
  const ctx = await loadGateContext(caller);
  if (!ctx.applies) return { applies: false, isGated: () => false };
  let states: Map<string, SessionGateState> | null;
  try {
    states = await getSessionGateStates(sessionIds.filter((id): id is string => typeof id === 'string'));
  } catch (err) {
    log.error({ err }, 'could not read session states for the redaction gate; gating every session in the list');
    states = null;
  }
  return {
    applies: true,
    isGated: (sessionId) => {
      if (typeof sessionId !== 'string' || !sessionId) return false;
      return !decideForSession(ctx, states?.get(sessionId) ?? null).legacy;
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

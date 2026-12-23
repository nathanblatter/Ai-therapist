// Health of the stage-2 LLM risk assessor, and the staff-facing signal when it
// is down (ai-therapist-190).
//
// When an assessment fails, detection degrades to the keyword screen. That is
// the designed fallback and it holds, but until this module existed the only
// trace was `method: 'keyword_fallback'` inside risk_score_history.score_factors:
// an audit trail, not a signal. Staff watching a session had no way to know its
// turns were being scored without the assessor, and an outage that was not a
// billing cap (a mistyped crisis.risk_model, an expired key, an OpenAI
// incident) reached nobody.
//
// Two signals, both deduplicated:
//
//   per session   The first failed assessment in a session writes ONE
//                 intervention_actions row and emits ONE
//                 `session:risk-assessment-degraded` event, so the session
//                 record says its scoring was degraded. Which individual turns
//                 were affected is on each risk_score_history row
//                 (`assessment_degraded`, `llm_error`).
//   per incident  SUSTAINED_FAILURES failed assessments in a row, with no
//                 success between them, is an incident: one error log, one
//                 `system:risk-assessment-degraded` event to the researcher
//                 room and one page to the on-call (crisisAlert throttles it).
//                 The next success closes the incident.
//
// A "failed assessment" has already exhausted its own retry budget
// (utils/openaiErrors), so two in a row is not a blip. Billing-cap rejections
// count toward the incident but are paged by reportOpenAIQuotaExhausted, which
// carries the instruction that fixes them; they are not paged twice.
//
// State is in-process, like the quota throttle: a restart forgets an open
// incident and the next two failures report it again, which is the safe
// direction. Nothing here throws, and nothing here is awaited on a path that
// produces a participant's score except the one small per-session insert.
import { randomUUID } from 'crypto';
import { createLogger } from '../utils/logger.js';
import type { OpenAIErrorInfo } from '../utils/openaiErrors.js';
import { broadcastSystemAlert } from '../utils/researcherRooms.js';
import { safetySwitchOnSince } from '../utils/safetySwitches.js';
import { knownTestSession } from '../utils/sessionAccounts.js';
import { readWithin } from '../utils/readDeadline.js';
import { trackBackground } from '../utils/backgroundWork.js';
import { ROUTINE_CHECKS_EVENT, type RoutineChecksPayload } from '../../shared/routineChecksNotice.js';

const log = createLogger('riskAssessorHealth');

/** Failed assessments in a row that make an incident. */
export const SUSTAINED_FAILURES = 2;

/**
 * How long the assessor must have been failing for participants before staff
 * are told that calm sessions' routine risk checks failed
 * (noteRoutineCheckFailed; only with unknown_turn_floor on).
 *
 * Three minutes, because everything that ends a blip has had its chance by
 * then: one call's own patient retries are over (three 10 s attempts and at
 * most 120 s of waiting, CRISIS_PATIENT_RETRY_POLICY), and so are the first
 * two re-scores of the first failed turn (made within about a minute of it),
 * either of which would have ended the outage by succeeding. Not every failed
 * turn can be re-scored (no stored words, a lost row, test traffic this
 * process does not know as such), so the clock does not rely on that alone:
 * OUTAGE_EVIDENCE_GAP_MS. Much longer than three minutes would leave staff
 * not knowing for a good part of a session.
 */
export const SUSTAINED_OUTAGE_MS = 3 * 60 * 1000;

/**
 * The longest silence between two failures that still counts as ONE outage.
 * After a longer one nobody knows what the assessor did meanwhile, so the next
 * failure is a first failure again.
 *
 * Twelve minutes: in a quiet period the only evidence is the re-score of the
 * failed turns, whose slowest step is ten minutes
 * (unknownTurnRescore RESCORE_RETRY_SLOW_MS), plus the call's own retries. A
 * shorter gap would restart the clock in the middle of a real outage that
 * nobody is typing in; a longer one would join unrelated failures.
 */
export const OUTAGE_EVIDENCE_GAP_MS = 12 * 60 * 1000;

/** The switch the outage clock serves (unknownTurnFloor
 *  UNKNOWN_TURN_FLOOR_CONFIG_KEY; that module is not imported here so that
 *  this one stays a leaf). */
const FLOOR_SWITCH_KEY = 'unknown_turn_floor';

/** intervention_actions.action_type has a CHECK constraint (migration 118); a
 *  degraded-assessor row rides the existing 'external_api_called' type with a
 *  detail payload, the same way a sandbox paging suppression does, so no
 *  migration is needed. */
const DEGRADED_ACTION_TYPE = 'external_api_called';

let consecutiveFailures = 0;
let firstFailureAt: number | null = null;
let incidentReported = false;
let incidentPaged = false;
// For the health strip (PRD S3): class of the latest failure, and when the
// assessor was last seen working. `okSince` is the success that established
// the current run of successes (the first since start, or the one that closed
// an incident).
let lastError: { kind: OpenAIErrorInfo['kind']; status: number | null; code: string | null } | null = null;
let lastSuccessAt: number | null = null;
let okSince: number | null = null;
const startedAt = Date.now();
// The clock of a sustained outage AS PARTICIPANTS SEE IT: the first failed
// assessment of a participant's session turn since one last succeeded, or
// null. Separate from the incident above, which counts every caller, because
// this one decides whether staff hear about participants' sessions:
//   - a session known to be test traffic (demo, sandbox, harness) neither
//     starts nor ends it (utils/sessionAccounts knownTestSession; a session
//     this process knows nothing about counts as a participant's);
//   - nor does an assessment with no session (a scanned thread message);
//   - a failed re-score does not start it, and a successful one ends it. One
//     that fails the way an outage fails (noteRescoreFailure) says that an
//     outage already being timed goes on.
//   - it needs CONTINUOUS evidence: a failure more than
//     OUTAGE_EVIDENCE_GAP_MS after the last sign of the outage starts it again;
//   - it runs only while the floor is on, and never counts time from before
//     the switch went on (nothing is re-scored while it is off, so nothing
//     would have ended an old blip).
// null is "no outage seen by THIS process", not "the assessor works": a
// process that has just started, or has seen no call, does not know.
let participantOutageSince: number | null = null;
/** The latest sign that the outage above goes on. */
let participantOutageSeenAt: number | null = null;
/** The outage above as staff were told of it (noteRoutineCheckFailed):
 *  `asked`, the sessions looked at; `sessions`, how many the notice counts. */
let routineOutage: { asked: Set<string>; sessions: number } | null = null;
/** Names this process on the notice, so that two servers do not overwrite
 *  each other's. */
const SERVER_ID = randomUUID();
// Sessions already marked during the current run of failures.
const markedSessions = new Set<string>();
const MARKED_SESSIONS_MAX = 2000;

// Told when an assessment succeeds after at least one failure (harness PRD
// S5): the turns that could not be scored meanwhile can be scored now
// (unknownTurnRescore.service registers itself here, and only once the
// unknown-turn floor has marked a turn). Empty otherwise.
const recoveryListeners = new Set<() => void>();

/** Call `listener` whenever the assessor is seen working again after a
 *  failure. It must not throw and must not block. */
export function onAssessorRecovered(listener: () => void): void {
  recoveryListeners.add(listener);
}

/** True while the assessor is known to be down (an incident is open). Callers
 *  use it to stop spending patient retries on a call that keeps failing. */
export function assessorIncidentOpen(): boolean {
  return consecutiveFailures >= SUSTAINED_FAILURES;
}

const isParticipantTurn = (sessionId: string | null | undefined): boolean =>
  typeof sessionId === 'string' && sessionId !== '' && !knownTestSession(sessionId);

/**
 * Has the assessor been failing for participants, with no success between, for
 * at least SUSTAINED_OUTAGE_MS? Synchronous, from this process's memory.
 * False also means "not known": see participantOutageSince. Asked right after
 * a turn's own failure was noted, so a single failure is never an outage (its
 * clock reads zero).
 */
export function assessorOutageSustained(now: number = Date.now()): boolean {
  return (
    participantOutageSince !== null && outageStillCurrent(now) && now - participantOutageSince >= SUSTAINED_OUTAGE_MS
  );
}

/** Is the outage being timed one that may still be going on: seen recently
 *  enough, and all of it since the floor was switched on? */
function outageStillCurrent(now: number): boolean {
  const floorOnSince = safetySwitchOnSince(FLOOR_SWITCH_KEY);
  return (
    participantOutageSince !== null &&
    participantOutageSeenAt !== null &&
    floorOnSince !== null &&
    participantOutageSince >= floorOnSince &&
    now - participantOutageSeenAt <= OUTAGE_EVIDENCE_GAP_MS
  );
}

/** A participant's turn could not be assessed: the outage goes on, or a new
 *  one starts here. */
function noteParticipantOutage(now: number): void {
  if (!outageStillCurrent(now)) {
    participantOutageSince = now;
    routineOutage = null;
  }
  participantOutageSeenAt = now;
}

/**
 * A re-score of a participant's turn failed. Never counted as a failed
 * assessment (that turn already was), and never the start of an outage. It
 * only says that one already being timed goes on, and only when the failure is
 * the service's (busy, unreachable, timed out, over quota): a turn the
 * assessor refuses fails every time it is asked, outage or not.
 * Synchronous; never throws.
 */
export function noteRescoreFailure(sessionId: string | null, info: OpenAIErrorInfo): void {
  const now = Date.now();
  if (info.kind === 'other' || !isParticipantTurn(sessionId) || !outageStillCurrent(now)) return;
  participantOutageSeenAt = now;
}

/**
 * A turn that ONLY the periodic sweep sent to the assessor could not be
 * assessed (services/unknownTurnFloor SWEEP_ONLY_NEED; the caller has the
 * floor on). In a sustained outage staff are told on ONE dashboard notice for
 * the whole outage, which counts the sessions and says when an assessment
 * completed again (shared/routineChecksNotice.ts). Nothing reaches the
 * participant or the model, and nobody is paged or flagged: the turn carried
 * no sign of risk, and the outage has its own page. Test traffic is not
 * counted; a session that cannot be identified counts as a participant's.
 *
 * Decides synchronously, sends in the background, never throws.
 */
export function noteRoutineCheckFailed(sessionId: string): void {
  if (!isParticipantTurn(sessionId) || !assessorOutageSustained()) return;
  const outage = (routineOutage ??= { asked: new Set(), sessions: 0 });
  if (outage.asked.has(sessionId)) return;
  outage.asked.add(sessionId);
  trackBackground(
    (async () => {
      // The memory above does not know a session started before a restart.
      const testSession = await readWithin(
        import('../db/crisisCardDelivery.queries.js').then((m) => m.isHarnessOrDemoSession(sessionId)),
        null,
        'audience read',
      ).catch((err: unknown) => {
        log.warn({ err }, '[risk] could not read whose session this is; counting it as a participant session');
        return null;
      });
      // Over, or another one, by now: this outage is not news any more.
      if (testSession === true || routineOutage !== outage) return;
      outage.sessions += 1;
      sendRoutineChecks('failing', outage.sessions, null);
    })().catch((err: unknown) => log.error({ err }, '[risk] the failing routine checks could not be told to staff')),
  );
}

/** Update the one notice. Counts and times only: every researcher gets it. */
function sendRoutineChecks(state: RoutineChecksPayload['state'], sessions: number, recoveredAt: number | null): void {
  if (!global.io || participantOutageSince === null || participantOutageSeenAt === null) return;
  const payload: RoutineChecksPayload = {
    server: SERVER_ID,
    state,
    sessions,
    since: new Date(participantOutageSince).toISOString(),
    lastFailureAt: new Date(participantOutageSeenAt).toISOString(),
    recoveredAt: recoveredAt === null ? null : new Date(recoveredAt).toISOString(),
  };
  broadcastSystemAlert(global.io, ROUTINE_CHECKS_EVENT, payload);
}

/** A participant's turn was assessed: the outage is over, and staff who were
 *  told of it are told that too. */
function endParticipantOutage(now: number): void {
  const told = routineOutage?.sessions ?? 0;
  try {
    if (told > 0) sendRoutineChecks('recovered', told, now);
  } catch (err) {
    log.error({ err }, '[risk] the end of the failing routine checks could not be told to staff');
  }
  participantOutageSince = null;
  routineOutage = null;
}

/** Test hook: forget all state. */
export function _resetAssessorHealthForTests(): void {
  participantOutageSince = null;
  participantOutageSeenAt = null;
  routineOutage = null;
  consecutiveFailures = 0;
  firstFailureAt = null;
  incidentReported = false;
  incidentPaged = false;
  lastError = null;
  lastSuccessAt = null;
  okSince = null;
  markedSessions.clear();
  recoveryListeners.clear();
}

export interface AssessorHealthSnapshot {
  /** 'unknown' until an assessment has succeeded in this process: the
   *  assessor only shows it works when a turn is assessed. */
  status: 'ok' | 'degraded' | 'unknown';
  /** When the current status began (ISO). */
  since: string;
  consecutiveFailures: number;
  /** Class of the most recent failure since the last success, or null. */
  lastError: { kind: OpenAIErrorInfo['kind']; status: number | null; code: string | null } | null;
  lastSuccessAt: string | null;
}

/** The current reading. Cheap and synchronous. State is in-process. */
export function assessorHealthSnapshot(): AssessorHealthSnapshot {
  const base = {
    consecutiveFailures,
    lastError,
    lastSuccessAt: lastSuccessAt ? new Date(lastSuccessAt).toISOString() : null,
  };
  if (assessorIncidentOpen()) {
    return { status: 'degraded', since: new Date(firstFailureAt ?? Date.now()).toISOString(), ...base };
  }
  if (okSince !== null) return { status: 'ok', since: new Date(okSince).toISOString(), ...base };
  return { status: 'unknown', since: new Date(startedAt).toISOString(), ...base };
}

/** An assessment succeeded: any open incident is over. `sessionId`: the
 *  session whose turn it was (a re-score included); absent for an assessment
 *  with no session. Never throws. */
export function noteAssessorSuccess(sessionId: string | null = null): void {
  try {
    const now = Date.now();
    if (isParticipantTurn(sessionId)) endParticipantOutage(now);
    lastSuccessAt = now;
    if (okSince === null) okSince = now;
    if (consecutiveFailures === 0) return;
    const wasIncident = assessorIncidentOpen();
    if (wasIncident) okSince = now;
    lastError = null;
    const failures = consecutiveFailures;
    const since = firstFailureAt;
    consecutiveFailures = 0;
    firstFailureAt = null;
    incidentReported = false;
    incidentPaged = false;
    markedSessions.clear();
    for (const listener of recoveryListeners) {
      try {
        listener();
      } catch (err) {
        log.error({ err }, '[risk] an assessor-recovery listener failed');
      }
    }
    if (!wasIncident) return;
    log.warn(
      { failures, downForMs: since ? Date.now() - since : null },
      '[risk] assessor restored: risk assessment is no longer degraded',
    );
    if (global.io) {
      broadcastSystemAlert(global.io, 'system:risk-assessment-restored', { failures, restoredAt: new Date() });
    }
  } catch (err) {
    log.error({ err }, '[risk] failed to record assessor recovery');
  }
}

/**
 * An assessment failed after its retries. Marks the session once, and reports
 * the incident once when the failures are sustained. Never throws.
 */
export async function noteAssessorFailure(sessionId: string | null, info: OpenAIErrorInfo): Promise<void> {
  try {
    consecutiveFailures += 1;
    firstFailureAt ??= Date.now();
    // Before anything is awaited: the scorer calls noteRoutineCheckFailed()
    // in the same tick.
    if (isParticipantTurn(sessionId)) noteParticipantOutage(Date.now());
    lastError = { kind: info.kind, status: info.status, code: info.code };

    if (sessionId && !markedSessions.has(sessionId)) {
      if (markedSessions.size >= MARKED_SESSIONS_MAX) {
        for (const id of markedSessions) {
          if (markedSessions.size <= MARKED_SESSIONS_MAX / 2) break;
          markedSessions.delete(id);
        }
      }
      markedSessions.add(sessionId);
      await markSessionDegraded(sessionId, info);
    }

    if (assessorIncidentOpen()) {
      if (!incidentReported) {
        incidentReported = true;
        reportIncident(info);
      }
      pageIncident(info);
    }
  } catch (err) {
    log.error({ err }, '[risk] failed to record an assessor failure');
  }
}

async function markSessionDegraded(sessionId: string, info: OpenAIErrorInfo): Promise<void> {
  try {
    const { logInterventionAction } = await import('./crisisDetection.service.js');
    await logInterventionAction(sessionId, DEGRADED_ACTION_TYPE, {
      degraded: 'risk_assessor',
      reason: info.kind,
      code: info.code,
      status: info.status,
      detail:
        'Risk assessment degraded: the AI risk assessor was unavailable, so turns in this session are scored by ' +
        'the keyword screen only until it recovers. Affected turns carry assessment_degraded in risk_score_history.',
    });
    if (global.io) {
      const { broadcastAdminEventForSession } = await import('../utils/adminBroadcast.js');
      void broadcastAdminEventForSession(
        global.io,
        'session:risk-assessment-degraded',
        {
          sessionId,
          component: 'risk_assessor',
          reason: info.kind,
          message: 'Risk assessment degraded: assessor unavailable, keyword screen only',
          at: new Date(),
        },
        sessionId,
        'summary',
      );
    }
  } catch (err) {
    log.error({ err }, `[risk] failed to mark session ${sessionId} as assessed in degraded mode`);
  }
}

function reportIncident(info: OpenAIErrorInfo): void {
  log.error(
    { kind: info.kind, code: info.code, status: info.status, failures: consecutiveFailures },
    '[risk] SUSTAINED ASSESSOR OUTAGE: crisis detection is degraded to the keyword screen',
  );
  try {
    if (global.io) {
      broadcastSystemAlert(global.io, 'system:risk-assessment-degraded', {
        component: 'risk_assessor',
        reason: info.kind,
        code: info.code,
        failures: consecutiveFailures,
        since: firstFailureAt ? new Date(firstFailureAt) : new Date(),
        message: 'Risk assessment degraded: the AI risk assessor is failing, crisis detection is keyword-only',
      });
    }
  } catch (err) {
    log.error({ err }, '[risk] failed to broadcast the assessor outage');
  }
}

/**
 * Page the on-call about the open incident, once. Called on every failure
 * while the incident is open so that a page that could not be delivered (a
 * pager blip, or the hourly throttle from a previous incident) is tried again
 * rather than lost; `incidentPaged` and crisisAlert's own claim-before-send
 * throttle keep that to a single delivered page.
 */
function pageIncident(info: OpenAIErrorInfo): void {
  // The billing cap has its own page (reportOpenAIQuotaExhausted), sent on the
  // first rejection and repeated hourly; do not page the same cause twice.
  if (incidentPaged || info.kind === 'quota') return;
  incidentPaged = true;
  const failures = consecutiveFailures;
  void import('./crisisAlert.service.js')
    .then((m) => m.reportRiskAssessorOutage(info.kind, info.code, failures))
    .then((delivered) => {
      if (!delivered) incidentPaged = false;
    })
    .catch((err) => {
      incidentPaged = false;
      log.error({ err }, '[risk] failed to page the assessor outage');
    });
}

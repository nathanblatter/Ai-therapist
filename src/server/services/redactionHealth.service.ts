// Health of the end-of-session redaction job, and the staff-facing signal when
// it keeps failing (ai-therapist-485).
//
// Why: from about 2026-12-11 every redaction call returned 404 (the pinned
// model was shut down, ai-therapist-481). redactSession caught the error,
// logged one line per session and marked the messages, and nothing else said
// so: content_redacted stayed NULL, sessions went unnamed, and it was found
// by accident in CI logs a week later.
//
// Modelled on riskAssessorHealth.service.ts, with two deliberate differences:
//   - Nothing here pages or texts a human. An incident is one error log line
//     and one `system:redaction-degraded` event to the researcher room; the
//     standing signal is the deep health reading and the banner on the admin
//     Data Retention page, which reads redactionHealthSnapshot() plus the
//     database count of ended sessions without a redacted transcript
//     (getRedactionBacklog). Whether a sustained redaction outage should also
//     reach the on-call phone is an owner decision, not made here.
//   - The incident counts DISTINCT failed sessions, not failed calls. The
//     15-minute gap sweep re-runs every stuck session, so one session whose
//     transcript the provider rejects would otherwise look like an outage
//     after two ticks. A single stuck session still shows, as backlog.
//
// A "failure" is a redaction job that threw (provider, network, auth, quota or
// database error after the SDK's own retries). Messages whose output failed
// validation are not failures of the job: they are marked for review as
// before and count as a success here, because the provider answered.
//
// Deduplication: SUSTAINED_FAILED_SESSIONS distinct sessions failing with no
// successful job between them opens ONE incident; later failures only update
// its counts; the next successful job closes it with ONE restored event. A
// week of failures is therefore one alert and one recovery notice per process.
// State is in-process, like the assessor's: a restart forgets an open incident
// and the sweep that runs at boot reopens it (one more log line), which is the
// safe direction. The database backlog does not depend on this state.
//
// Alerts carry the error class (kind, HTTP status, provider code) and counts.
// Never transcript text, never the provider's error message (it can quote
// input), never a session id in the system-wide event.
import { createLogger } from '../utils/logger.js';
import type { OpenAIErrorInfo } from '../utils/openaiErrors.js';
import { broadcastSystemAlert } from '../utils/researcherRooms.js';

const log = createLogger('redactionHealth');

/** Distinct sessions whose redaction job failed in a row that make an incident. */
export const SUSTAINED_FAILED_SESSIONS = 2;

/** Cap on remembered session ids while an incident runs (memory bound only). */
const FAILED_SESSIONS_MAX = 5000;

export interface RedactionErrorClass {
  kind: OpenAIErrorInfo['kind'];
  status: number | null;
  code: string | null;
}

export interface RedactionHealthSnapshot {
  status: 'ok' | 'degraded';
  /** Failed jobs (calls of redactSession that threw) since the last success. */
  consecutiveFailures: number;
  /** Distinct sessions among them. */
  failedSessions: number;
  /** When the current run of failures began (ISO), or null. */
  failingSince: string | null;
  /** Class of the most recent failure, or null. */
  lastError: RedactionErrorClass | null;
  /** When the last job succeeded in this process (ISO), or null. */
  lastSuccessAt: string | null;
  /** The success that began the current run of successes (the first since
   *  start, or the one that closed an incident), ISO; null while degraded or
   *  before any job has succeeded in this process (health strip, PRD S3). */
  okSince: string | null;
}

let consecutiveFailures = 0;
let firstFailureAt: number | null = null;
let lastError: RedactionErrorClass | null = null;
let lastSuccessAt: number | null = null;
let okSince: number | null = null;
let incidentReported = false;
const failedSessions = new Set<string>();

function incidentOpen(): boolean {
  return failedSessions.size >= SUSTAINED_FAILED_SESSIONS;
}

/** Test hook: forget all state. */
export function _resetRedactionHealthForTests(): void {
  consecutiveFailures = 0;
  firstFailureAt = null;
  lastError = null;
  lastSuccessAt = null;
  okSince = null;
  incidentReported = false;
  failedSessions.clear();
}

/** The current reading. Cheap and synchronous (the deep health check calls it). */
export function redactionHealthSnapshot(): RedactionHealthSnapshot {
  return {
    status: incidentOpen() ? 'degraded' : 'ok',
    consecutiveFailures,
    failedSessions: failedSessions.size,
    failingSince: firstFailureAt ? new Date(firstFailureAt).toISOString() : null,
    lastError,
    lastSuccessAt: lastSuccessAt ? new Date(lastSuccessAt).toISOString() : null,
    okSince: !incidentOpen() && okSince ? new Date(okSince).toISOString() : null,
  };
}

/** A redaction job finished (whatever validation said). Closes an open
 *  incident with one restored event. Never throws. */
export function noteRedactionSuccess(): void {
  try {
    lastSuccessAt = Date.now();
    if (okSince === null || incidentOpen()) okSince = lastSuccessAt;
    if (consecutiveFailures === 0) return;
    const wasIncident = incidentReported;
    const failures = consecutiveFailures;
    const sessions = failedSessions.size;
    const since = firstFailureAt;
    consecutiveFailures = 0;
    firstFailureAt = null;
    lastError = null;
    incidentReported = false;
    failedSessions.clear();
    if (!wasIncident) return;
    log.warn(
      { failures, failedSessions: sessions, downForMs: since ? Date.now() - since : null },
      '[redaction] session redaction restored: jobs are succeeding again',
    );
    if (global.io) {
      broadcastSystemAlert(global.io, 'system:redaction-restored', {
        component: 'session_redaction',
        failures,
        failedSessions: sessions,
        restoredAt: new Date(),
      });
    }
  } catch (err) {
    log.error({ err }, '[redaction] failed to record redaction recovery');
  }
}

/** A redaction job threw. Opens the incident once when failures span
 *  SUSTAINED_FAILED_SESSIONS sessions. Never throws. */
export function noteRedactionFailure(sessionId: string, info: OpenAIErrorInfo): void {
  try {
    consecutiveFailures += 1;
    firstFailureAt ??= Date.now();
    lastError = { kind: info.kind, status: info.status, code: info.code };
    if (failedSessions.size < FAILED_SESSIONS_MAX) failedSessions.add(sessionId);
    if (incidentOpen() && !incidentReported) {
      incidentReported = true;
      reportIncident();
    }
  } catch (err) {
    log.error({ err }, '[redaction] failed to record a redaction failure');
  }
}

function reportIncident(): void {
  const since = firstFailureAt ? new Date(firstFailureAt) : new Date();
  log.error(
    {
      kind: lastError?.kind,
      status: lastError?.status,
      code: lastError?.code,
      failures: consecutiveFailures,
      failedSessions: failedSessions.size,
      since: since.toISOString(),
    },
    '[redaction] SESSION REDACTION FAILING: ended sessions are not getting a redacted transcript',
  );
  try {
    if (global.io) {
      broadcastSystemAlert(global.io, 'system:redaction-degraded', {
        component: 'session_redaction',
        reason: lastError?.kind,
        status: lastError?.status,
        code: lastError?.code,
        failures: consecutiveFailures,
        failedSessions: failedSessions.size,
        since,
        message: 'Session redaction is failing: ended sessions are left without a redacted transcript',
      });
    }
  } catch (err) {
    log.error({ err }, '[redaction] failed to broadcast the redaction outage');
  }
}

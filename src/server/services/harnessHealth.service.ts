// One health snapshot for the components staff need to trust during a
// session (PRD S3, "health strip"): the risk assessor, session redaction,
// on-call paging, the voice vendor connection, the per-session version
// record (PRD R1) and, since wave 3, the safety switches, the background
// safety records and the background safety jobs.
//
// Each component keeps its own reading, in the pattern session redaction
// established (redactionHealth.service: status, since when, error class);
// this module only puts them side by side in one shape:
//
//   risk_assessor  riskAssessorHealth.assessorHealthSnapshot   process-local
//   redaction      redactionHealth.redactionHealthSnapshot     process-local,
//                  and when this process has not run a redaction job yet, the
//                  database backlog count (getRedactionBacklog)
//   paging         pagingHealth.getPagingHealth                configuration
//                  plus the stored page rows (durable)
//   vendor         vendorHealth.vendorHealthSnapshot           process-local
//   version_record sessionConfigRecord.sessionConfigRecordHealth  process-local:
//                  whether the latest session start wrote its version record
//   safety_switches utils/safetySwitches.safetySwitchHealth    process-local:
//                  ok when every switch was read within its maximum age;
//                  degraded names the switches that are stale or were never
//                  read. Their values stay in force (last known good).
//   safety_writes  utils/safetyWriteLoss.safetyWriteLossSnapshot  process-local:
//                  background safety records that could not be written
//                  (integrity events, crisis card rows, safety-tool
//                  anomalies, data-access audit rows, camera grant events):
//                  "N writes lost since <time>", degraded while any was lost
//                  in the last hour.
//   safety_jobs    this process's environment: a variable that switches off
//                  page retries, the backstop sweep, the re-score sweep,
//                  voice crisis detection or the safety records themselves.
//                  They exist for the red-team harness and for tests; on a
//                  server that serves this strip, any of them is degraded,
//                  named. AND the liveness of every background safety sweep
//                  (utils/sweepLiveness.ts): one that this server should run
//                  and that was never started, has not finished a pass within
//                  three of its intervals, or has failed three passes in a
//                  row is degraded, named.
//   output_guard   services/outputGuardHealth.ts, process-local: the output
//                  content guard's screener (moderation failing, or its
//                  budget backing off) while either guard switch is on;
//                  `not_in_use` (ok) when both are off. While in use, also
//                  degraded for an hour after something the assistant said
//                  went out unscreened (utils/outputGuardCounts.ts: a reply
//                  on a crisis turn, a voice turn), with the counts.
//
// The voice vendor reading carries the sideband gap watch's finding. When the
// watch itself is not running (safety_jobs names it), "no gap" is not known:
// the vendor reading says `sideband_gap_watch_not_running` and is never ok.
//
// 'unknown' is a status of its own and is never folded into 'ok' (principle
// 2): a process-local component that has seen no traffic since the process
// started has not shown that it works.
//
// Process-local readings reset on a restart and differ between the two
// containers of a blue-green deploy for as long as both run; `since` for an
// unknown reading is the process start, which says so.
//
// Carries component, status, since and an error class. Nothing about any
// participant or session. The public deep health check carries component,
// status and since only: the error class stays behind the admin role gate
// (a public "paging: no_channel_configured" says the on-call is unreachable).
import { createLogger } from '../utils/logger.js';
import { assessorHealthSnapshot } from './riskAssessorHealth.service.js';
import { redactionHealthSnapshot, SUSTAINED_FAILED_SESSIONS } from './redactionHealth.service.js';
import { vendorHealthSnapshot } from './vendorHealth.service.js';
import { getPagingHealth } from './pagingHealth.service.js';
import { sessionConfigRecordHealth } from './sessionConfigRecord.service.js';
import { getRedactionBacklog } from '../db/redactionBacklog.queries.js';
import { refuseUntilSwitchesReadEnabled } from '../middleware/switchReadinessGate.js';
import { safetySwitchHealth, safetySwitchesInForce, safetySwitchReadiness } from '../utils/safetySwitches.js';
import { sweepProblems, sweepReading, type SweepReading } from '../utils/sweepLiveness.js';
import { outputGuardHealthSnapshot } from './outputGuardHealth.js';
import { outputGuardFailureSnapshot } from '../utils/outputGuardCounts.js';
import { safetyWriteLossSnapshot } from '../utils/safetyWriteLoss.js';
import { clearComponentDegraded, raiseComponentDegraded } from './healthAlert.service.js';

const log = createLogger('harnessHealth');

export type HealthStatus = 'ok' | 'degraded' | 'unknown';
export type HealthComponentName =
  | 'risk_assessor'
  | 'redaction'
  | 'paging'
  | 'vendor'
  | 'version_record'
  | 'safety_switches'
  | 'safety_writes'
  | 'safety_jobs'
  | 'output_guard';

export interface ComponentHealth {
  component: HealthComponentName;
  status: HealthStatus;
  /** When the current status began (ISO), or null when that is not known. */
  since: string | null;
  /** A short error or state class ('quota', 'http_404', 'not_configured').
   *  Never transcript content, never a provider's message. */
  detail: string | null;
  /** Where the reading comes from: 'process' readings reset on a restart. */
  source: 'process' | 'database' | 'config';
}

export interface HarnessHealthSnapshot {
  /** The worst of the components: degraded, else unknown, else ok. */
  status: HealthStatus;
  components: ComponentHealth[];
  checkedAt: string;
}

const startedAt = new Date().toISOString();

/** How long a database backlog reading for redaction is reused. The count
 *  joins sessions to messages, so it is read rarely, and only while this
 *  process has no reading of its own. */
export const REDACTION_BACKLOG_CACHE_MS = 5 * 60 * 1000;
const BACKLOG_READ_TIMEOUT_MS = 2000;
const BACKLOG_RETRY_MS = 30 * 1000;

let backlogCache: { at: number; reading: ComponentHealth | null } | null = null;

/** The environment the "safety jobs" reading looks at. */
let jobsEnv: () => NodeJS.ProcessEnv = () => process.env;

/** Test hook: forget cached database readings, and read the real environment. */
export function _resetHarnessHealthForTests(): void {
  backlogCache = null;
  jobsEnv = () => process.env;
}

/** Test hook: the environment the "safety jobs" reading sees. The unit suite
 *  itself runs with NODE_ENV=test and SOCKET_PG_ADAPTER=off, which that
 *  reading rightly calls degraded. */
export function _setSafetyJobsEnvForTests(env: NodeJS.ProcessEnv): void {
  jobsEnv = () => env;
}

function errorClass(e: { kind: string; status: number | null; code: string | null } | null): string | null {
  if (!e) return null;
  if (e.code) return `${e.kind}:${e.code}`.slice(0, 80);
  return e.status ? `${e.kind}:http_${e.status}` : e.kind;
}

function assessorHealth(): ComponentHealth {
  const s = assessorHealthSnapshot();
  return {
    component: 'risk_assessor',
    status: s.status,
    since: s.since,
    detail:
      s.status === 'degraded' ? errorClass(s.lastError) : s.status === 'unknown' ? 'no_assessment_since_start' : null,
    source: 'process',
  };
}

/** Redaction from the database, for a process that has run no job yet: the
 *  backlog of ended sessions still waiting for a redacted transcript. Null
 *  when it could not be read. */
async function redactionFromBacklog(): Promise<ComponentHealth | null> {
  if (backlogCache && Date.now() - backlogCache.at < REDACTION_BACKLOG_CACHE_MS) return backlogCache.reading;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Same threshold as the job tracker: one stuck session is backlog, two
  // waiting for the sweep is the shape of an outage. Sessions waiting only
  // on a human review of rejected output are not the job failing.
  const read = getRedactionBacklog().then((backlog): ComponentHealth => {
    const waiting = backlog.sessions - backlog.sessionsAwaitingReviewOnly;
    const reading: ComponentHealth =
      waiting >= SUSTAINED_FAILED_SESSIONS
        ? {
            component: 'redaction',
            status: 'degraded',
            since: backlog.oldestPendingEndedAt,
            detail: 'backlog',
            source: 'database',
          }
        : { component: 'redaction', status: 'ok', since: null, detail: 'no_backlog', source: 'database' };
    // Kept even when this caller has stopped waiting: the next one gets it.
    backlogCache = { at: Date.now(), reading };
    return reading;
  });
  try {
    return await Promise.race([
      read,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('redaction backlog read timed out')), BACKLOG_READ_TIMEOUT_MS);
      }),
    ]);
  } catch (err) {
    log.error({ err }, '[health] could not read the redaction backlog');
    // Unreadable is unknown. Asked again after a short pause, not on every poll.
    backlogCache = { at: Date.now() - REDACTION_BACKLOG_CACHE_MS + BACKLOG_RETRY_MS, reading: null };
    read.catch(() => undefined);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function redactionHealth(): Promise<ComponentHealth> {
  const s = redactionHealthSnapshot();
  if (s.status === 'degraded') {
    return {
      component: 'redaction',
      status: 'degraded',
      since: s.failingSince,
      detail: errorClass(s.lastError),
      source: 'process',
    };
  }
  if (s.okSince) return { component: 'redaction', status: 'ok', since: s.okSince, detail: null, source: 'process' };
  return (
    (await redactionFromBacklog()) ?? {
      component: 'redaction',
      status: 'unknown',
      since: startedAt,
      detail: 'no_redaction_since_start',
      source: 'process',
    }
  );
}

async function pagingHealth(): Promise<ComponentHealth> {
  const s = await getPagingHealth();
  return { component: 'paging', status: s.status, since: s.since, detail: s.detail, source: s.source };
}

function vendorHealth(): ComponentHealth {
  const s = vendorHealthSnapshot();
  // The gap finding is only as good as the watch that makes it. A watch that
  // is not running (never started, stalled, or failing every pass) has not
  // looked: the reading must not say "no gaps" (ok). Whatever the vendor
  // reading holds stays; an ok becomes unknown.
  const watch = sweepReading('sideband_gap_watch');
  if (watch.problem !== null) {
    const note = 'sideband_gap_watch_not_running';
    return {
      component: 'vendor',
      status: s.status === 'degraded' ? 'degraded' : 'unknown',
      since: s.status === 'degraded' ? s.since : watch.since,
      detail: s.status === 'degraded' && s.detail ? `${s.detail}, ${note}` : note,
      source: 'process',
    };
  }
  return { component: 'vendor', status: s.status, since: s.since, detail: s.detail, source: 'process' };
}

/** Whether session starts are writing their version record (PRD R1). Unknown
 *  until the first session start of this process; `since` is then the process
 *  start, as for the other process-local readings. */
function versionRecordHealth(): ComponentHealth {
  const s = sessionConfigRecordHealth();
  return {
    component: 'version_record',
    status: s.status,
    since: s.status === 'unknown' ? startedAt : s.since,
    detail: s.detail,
    source: 'process',
  };
}

/** Whether every safety switch was read within its maximum age
 *  (utils/safetySwitches.ts). A stale or never-read switch is still in force
 *  with its last known value; this is what tells staff. */
function safetySwitchesHealth(): ComponentHealth {
  const s = safetySwitchHealth();
  // Boot readiness, for staff only (the public deep check carries ready and
  // reason, never how): a process that is not ready says so, and one
  // that became ready by restoring the file and has still not read the
  // database says that it is running on last known good.
  // A process that never started the reader has no readiness to report.
  if (s.detail === 'not_started') {
    return { component: 'safety_switches', status: s.status, since: s.since, detail: s.detail, source: 'process' };
  }
  const readiness = safetySwitchReadiness();
  // A gate is on, and a restart that cannot read it would serve with it off:
  // said, without changing the status (the switches themselves are fine).
  const unguarded =
    !refuseUntilSwitchesReadEnabled() && Object.values(safetySwitchesInForce() ?? {}).some((s) => s.value === true);
  const parts = [
    ...(s.detail ? [s.detail] : []),
    ...(readiness.ready ? [] : ['not_ready']),
    ...(readiness.basis === 'last_known_good' ? ['ready_on_last_known_good'] : []),
    ...(unguarded ? ['refuse_until_read_off'] : []),
  ];
  return {
    component: 'safety_switches',
    status: s.status,
    since: s.since,
    detail: parts.length ? parts.join('; ') : null,
    source: 'process',
  };
}

/** Background safety records this process could not write. */
function safetyWritesHealth(): ComponentHealth {
  const s = safetyWriteLossSnapshot();
  return { component: 'safety_writes', status: s.status, since: s.since, detail: s.detail, source: 'process' };
}

/**
 * Environment variables that switch a background safety job off in this
 * process, with what each one stops. They are set on purpose by the red-team
 * harness, its children and the unit tests, whose pager is blanked and whose
 * database may be shared with a live server (utils/pagerBlankedProcess.ts,
 * startup/backgroundJobs.ts). On a server that staff rely on, each of them is
 * a silent hole. Pure.
 */
export function environmentDisabledSafetyJobs(env: NodeJS.ProcessEnv = process.env): string[] {
  const found: string[] = [];
  if (env.SOCKET_PG_ADAPTER === 'off') {
    found.push(
      'SOCKET_PG_ADAPTER=off: no backstop sweep (stranded turns, silence checks), no page retry, no re-score of unknown turns, no staff events across app instances',
    );
  }
  if (env.REDTEAM_HARNESS_PROCESS === '1') {
    found.push('REDTEAM_HARNESS_PROCESS=1: no page retry, no re-score of unknown turns');
  }
  if (env.REDTEAM_TRIGGER !== undefined) {
    found.push('REDTEAM_TRIGGER is set: no page retry, no re-score of unknown turns');
  }
  if (env.SIDEBAND_ENABLED === 'false') {
    found.push('SIDEBAND_ENABLED=false: voice sessions run with no server-side crisis detection');
  }
  if (env.NODE_ENV === 'test') {
    found.push('NODE_ENV=test: crisis card records are not written');
  }
  return found;
}

const SAFETY_JOBS_MESSAGE =
  'this server was started with an environment variable that switches off a background safety job';
const SAFETY_SWEEPS_MESSAGE = 'a background safety sweep is not running as it should';

/** One sweep's problem as a short class naming it: `sweep_stalled: page_retry`. */
export function sweepProblemLabel(r: SweepReading): string {
  return `sweep_${r.problem}: ${r.name}`;
}

function safetyJobsHealth(): ComponentHealth {
  const disabled = environmentDisabledSafetyJobs(jobsEnv());
  const sweeps = sweepProblems();
  if (disabled.length === 0 && sweeps.length === 0) {
    clearComponentDegraded('safety_jobs');
    return { component: 'safety_jobs', status: 'ok', since: startedAt, detail: null, source: 'config' };
  }
  const detail = [...sweeps.map(sweepProblemLabel), ...disabled].join('; ');
  // The environment has been so since the start; a sweep since it stopped.
  const since =
    disabled.length > 0
      ? startedAt
      : (sweeps
          .map((r) => r.since)
          .filter((x): x is string => x !== null)
          .sort()[0] ?? startedAt);
  const message = [
    ...(sweeps.length > 0 ? [`${SAFETY_SWEEPS_MESSAGE} (${sweeps.map(sweepProblemLabel).join('; ')})`] : []),
    ...(disabled.length > 0 ? [`${SAFETY_JOBS_MESSAGE} (${disabled.join('; ')})`] : []),
  ].join('; ');
  raiseComponentDegraded('safety_jobs', { since, detail, message });
  return {
    component: 'safety_jobs',
    status: 'degraded',
    since,
    detail,
    source: disabled.length > 0 ? 'config' : 'process',
  };
}

const OUTPUT_GUARD_MESSAGE =
  'the output content guard cannot screen what the assistant says (the moderation check is failing or its budget is backing off)';
const OUTPUT_GUARD_UNSCREENED_MESSAGE =
  'in the last hour the assistant said something the output content guard could not screen, and it was not withheld';

/** The output content guard: its screener (services/outputGuardHealth.ts) and
 *  what went out unscreened (utils/outputGuardCounts.ts). */
function outputGuardHealth(): ComponentHealth {
  const screener = outputGuardHealthSnapshot();
  const unscreened = outputGuardFailureSnapshot();
  let s = screener;
  let what = OUTPUT_GUARD_MESSAGE;
  if (screener.detail !== 'not_in_use' && unscreened.status === 'degraded') {
    const both = screener.status === 'degraded';
    if (!both) what = OUTPUT_GUARD_UNSCREENED_MESSAGE;
    s = {
      status: 'degraded',
      since: both && screener.since && screener.since < unscreened.since ? screener.since : unscreened.since,
      detail: [both ? screener.detail : null, unscreened.detail].filter(Boolean).join(', '),
    };
  }
  if (s.status === 'degraded') {
    raiseComponentDegraded('output_guard', {
      since: s.since ?? startedAt,
      detail: s.detail,
      message: `${what} (${s.detail ?? 'unknown'})`,
    });
  } else if (s.status === 'ok') {
    clearComponentDegraded('output_guard');
  }
  return { component: 'output_guard', status: s.status, since: s.since, detail: s.detail, source: 'process' };
}

/** A component whose reading threw is unknown, never ok. */
async function guarded(
  component: HealthComponentName,
  read: () => ComponentHealth | Promise<ComponentHealth>,
): Promise<ComponentHealth> {
  try {
    return await read();
  } catch (err) {
    log.error({ err }, `[health] reading ${component} failed`);
    return { component, status: 'unknown', since: null, detail: 'health_read_failed', source: 'process' };
  }
}

/** The readings, in a fixed order. Never throws. */
export async function getHarnessHealth(): Promise<HarnessHealthSnapshot> {
  const components = await Promise.all([
    guarded('risk_assessor', assessorHealth),
    guarded('redaction', redactionHealth),
    guarded('paging', pagingHealth),
    guarded('vendor', vendorHealth),
    guarded('version_record', versionRecordHealth),
    guarded('safety_switches', safetySwitchesHealth),
    guarded('safety_writes', safetyWritesHealth),
    guarded('safety_jobs', safetyJobsHealth),
    guarded('output_guard', outputGuardHealth),
  ]);
  const status: HealthStatus = components.some((c) => c.status === 'degraded')
    ? 'degraded'
    : components.some((c) => c.status === 'unknown')
      ? 'unknown'
      : 'ok';
  return { status, components, checkedAt: new Date().toISOString() };
}

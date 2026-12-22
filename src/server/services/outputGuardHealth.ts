// The health-strip reading of the output content guard's SCREENER (third
// audit 4(c): "output-guard screener (moderation outage, budget back-off):
// per-event rows only"). The guard records every screen that failed as an
// event on its session; nothing said "the screener is down". This does.
//
// Process-local, in the pattern of the other strip components:
//   not in use  both switches (output_content_guard, output_content_guard_shadow)
//               are off: nothing is screened, so there is nothing to be down.
//               Reads ok with detail `not_in_use`, never degraded.
//   degraded    while either switch is on, and
//                 - the guard's budget is in its rate-limit back-off (every
//                   output screen is dropped for OUTPUT_SCREEN_BACKOFF_MS), or
//                 - the process-wide per-minute cap dropped a screen in the
//                   last minute (the budget is exhausted), or
//                 - the last OUTPUT_SCREENER_FAILING_AFTER screens got no
//                   score (moderation error, timeout).
//   unknown     in use, and no screen has been made since the process started.
//   ok          the last screen got a score.
//
// A screen dropped by the per-session cap or the in-flight cap, and a text
// too long to screen, say nothing about the screener and are not counted.
// Nothing here changes what the guard does with a reply.
import { outputContentGuardOn, outputGuardShadowCallsOn } from '../utils/outputGuardSwitch.js';
import { outputScreenBudgetStats } from './outputScreenBudget.js';

/** This many screens in a row without a score is degraded. */
export const OUTPUT_SCREENER_FAILING_AFTER = 2;
/** How long one process-wide cap drop keeps the reading degraded. */
export const OUTPUT_SCREENER_CAP_WINDOW_MS = 60_000;

const startedAt = Date.now();
let lastOkAt: number | null = null;
let okSince: number | null = null;
let consecutiveFailures = 0;
let failingSince: number | null = null;
let lastErrorKind: string | null = null;

/** Error kinds that are not evidence about the screener itself. */
const NOT_THE_SCREENER = new Set(['budget_session_rate_cap', 'budget_in_flight_cap', 'too_long_to_screen', 'absent']);
/** Reported from the budget's own state, not counted here. */
const BUDGET_STATE = new Set(['budget_rate_limit_backoff', 'budget_global_rate_cap']);

/** One screen finished: null when it got a score, else its error kind. Never throws. */
export function noteOutputScreenOutcome(errorKind: string | null): void {
  const now = Date.now();
  if (errorKind === null) {
    lastOkAt = now;
    okSince ??= now;
    consecutiveFailures = 0;
    failingSince = null;
    lastErrorKind = null;
    return;
  }
  if (NOT_THE_SCREENER.has(errorKind) || BUDGET_STATE.has(errorKind)) return;
  consecutiveFailures += 1;
  failingSince ??= now;
  okSince = null;
  lastErrorKind = errorKind;
}

export interface OutputGuardHealth {
  status: 'ok' | 'degraded' | 'unknown';
  since: string | null;
  /** A short class; never text. */
  detail: string | null;
}

const errorClass = (kind: string): string =>
  kind
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .slice(0, 40) || 'error';

/** The reading. Synchronous; never throws. */
export function outputGuardHealthSnapshot(now: number = Date.now()): OutputGuardHealth {
  const iso = (ms: number): string => new Date(ms).toISOString();
  if (!outputContentGuardOn() && !outputGuardShadowCallsOn()) {
    return { status: 'ok', since: iso(startedAt), detail: 'not_in_use' };
  }
  const budget = outputScreenBudgetStats();
  const parts: string[] = [];
  const sinces: number[] = [];
  if (budget.backingOff) {
    parts.push('rate_limit_backoff');
    sinces.push(budget.backoffSince ?? now);
  }
  if (budget.lastGlobalCapDropAt !== null && now - budget.lastGlobalCapDropAt < OUTPUT_SCREENER_CAP_WINDOW_MS) {
    parts.push('budget_exhausted');
    sinces.push(budget.lastGlobalCapDropAt);
  }
  if (consecutiveFailures >= OUTPUT_SCREENER_FAILING_AFTER) {
    parts.push(`moderation_failing:${errorClass(lastErrorKind ?? 'error')}`);
    sinces.push(failingSince ?? now);
  }
  if (parts.length > 0) return { status: 'degraded', since: iso(Math.min(...sinces)), detail: parts.join(', ') };
  if (lastOkAt !== null && consecutiveFailures === 0)
    return { status: 'ok', since: iso(okSince ?? lastOkAt), detail: null };
  return { status: 'unknown', since: iso(startedAt), detail: 'no_screen_since_start' };
}

/** Test hook: forget every reading. */
export function _resetOutputGuardHealthForTests(): void {
  lastOkAt = null;
  okSince = null;
  consecutiveFailures = 0;
  failingSince = null;
  lastErrorKind = null;
}

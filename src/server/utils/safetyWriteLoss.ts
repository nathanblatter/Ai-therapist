// Background safety writers that dropped a write (harness PRD wave 3).
//
// Several records the harness depends on are written fire-and-forget, on
// purpose: an integrity event, the row that says a crisis card was sent (and
// the one that says it was shown), a safety-tool anomaly, a data-access audit
// row, a camera grant event, an unknown turn's row, the evidence of a vendor
// cut, an owed safety steer, an output guard event. Their
// callers are on paths a participant is waiting on, so a failed write is
// logged and dropped. Until now the log line was the only trace: a database
// that refused these writes for an hour looked, on every staff surface, like
// an hour in which nothing happened.
//
// This is a process-local counter per writer, incremented at each of those
// existing log lines (noteSafetyWriteLost). The health strip shows it as
// "N writes lost since <time>" and reads degraded while any write was lost in
// the last SAFETY_WRITE_LOSS_WINDOW_MS (services/harnessHealth.service).
//
// Process-local: a restart forgets the count, and the two containers of a
// blue-green deploy each have their own. Counts and times only: never a
// session id, never what the lost row would have said.
import { createLogger } from './logger.js';

const log = createLogger('safetyWriteLoss');

/** The writers that are counted. Add one here and call noteSafetyWriteLost at its loss site. */
export const SAFETY_WRITERS = [
  'integrity_event',
  'crisis_card_emit',
  'safety_tool_anomaly',
  'data_access_audit',
  'video_grant_event',
  // Added with the harness wave 2 records (PRs 188 to 192).
  'unknown_turn_row',
  'vendor_cut_evidence',
  'crisis_card_shown',
  'owed_steer',
  'output_guard_event',
  // Harness wave 4 (audit row 16): the response owed to a scored turn whose
  // risk row could not be written, given up after its retries. There is no
  // row for any other instance to finish it from.
  'owed_response',
  // Harness wave 4: the record of how a session ended (sessionEnding.service).
  'session_ending',
] as const;
export type SafetyWriter = (typeof SAFETY_WRITERS)[number];

/** A loss newer than this keeps the health component degraded. */
export const SAFETY_WRITE_LOSS_WINDOW_MS = 60 * 60 * 1000;

interface Loss {
  count: number;
  firstAt: number;
  lastAt: number;
}

const losses = new Map<SafetyWriter, Loss>();
const startedAt = Date.now();
let alertOpen = false;

/** Test hook: forget every count. */
export function _resetSafetyWriteLossForTests(): void {
  losses.clear();
  alertOpen = false;
}

/**
 * A safety writer has just dropped a write (call it beside the existing error
 * log line). Never throws. Raises the staff alert once per incident (the
 * existing health alert path: a log line and an admin event, never a page).
 */
export function noteSafetyWriteLost(writer: SafetyWriter, now: number = Date.now()): void {
  try {
    const loss = losses.get(writer);
    if (loss) {
      loss.count += 1;
      loss.lastAt = now;
    } else {
      losses.set(writer, { count: 1, firstAt: now, lastAt: now });
    }
    if (!alertOpen) {
      alertOpen = true;
      const since = new Date(now).toISOString();
      void import('../services/healthAlert.service.js')
        .then((m) =>
          m.raiseComponentDegraded('safety_writes', {
            since,
            detail: writer,
            message: `a background safety record could not be written (${writer}); the count is on the health strip`,
          }),
        )
        .catch((err: unknown) => log.error({ err }, 'could not raise the safety write alert'));
    }
  } catch (err) {
    log.error({ err }, 'could not count a lost safety write');
  }
}

export interface SafetyWriteLossSnapshot {
  status: 'ok' | 'degraded';
  /** Degraded: the first loss of the current hour's run. Ok: the process start. */
  since: string;
  /** "integrity_event: 3 writes lost since 2026-12-22T10:00:00.000Z; ...", or null when nothing was ever lost. */
  detail: string | null;
  total: number;
  writers: Array<{ writer: SafetyWriter; count: number; firstAt: string; lastAt: string }>;
}

/** The reading for the health strip. Never throws. */
export function safetyWriteLossSnapshot(now: number = Date.now()): SafetyWriteLossSnapshot {
  const writers = SAFETY_WRITERS.filter((w) => losses.has(w)).map((writer) => {
    const l = losses.get(writer) as Loss;
    return {
      writer,
      count: l.count,
      firstAt: new Date(l.firstAt).toISOString(),
      lastAt: new Date(l.lastAt).toISOString(),
    };
  });
  const total = writers.reduce((n, w) => n + w.count, 0);
  const recent = [...losses.values()].filter((l) => now - l.lastAt <= SAFETY_WRITE_LOSS_WINDOW_MS);
  const detail =
    total === 0
      ? null
      : writers
          .map((w) => `${w.writer}: ${w.count} ${w.count === 1 ? 'write' : 'writes'} lost since ${w.firstAt}`)
          .join('; ');
  if (recent.length === 0) {
    if (alertOpen) {
      alertOpen = false;
      void import('../services/healthAlert.service.js')
        .then((m) => m.clearComponentDegraded('safety_writes'))
        .catch((err: unknown) => log.error({ err }, 'could not clear the safety write alert'));
    }
    return { status: 'ok', since: new Date(startedAt).toISOString(), detail, total, writers };
  }
  const since = Math.min(...recent.map((l) => l.firstAt));
  return { status: 'degraded', since: new Date(since).toISOString(), detail, total, writers };
}

// What the output content guard could NOT do, counted per process (harness
// wave 4, audit recount 3 paths 7 and 13).
//
// Two things used to be visible only as per-session rows:
//   unscreened_crisis_reply  a typed reply on a crisis turn whose screen
//                            failed and which was shown all the same (the
//                            rule in outputContentGuard.service.ts
//                            enforceChatReply; the owner's decision);
//   voice_screen_failed      an assistant voice turn whose screen failed (it
//                            had already been heard).
// A moderation outage therefore looked, on every staff surface that is not a
// session page, like nothing at all. This counts them, the way
// utils/safetyWriteLoss.ts counts lost writes, and outputGuardFailureSnapshot
// is the read function the health strip's output guard component reads.
//
// Process-local: a restart forgets the count and each container of a
// blue-green deploy has its own. Counts and times only: never a session id,
// never text.
export const OUTPUT_GUARD_FAILURES = ['unscreened_crisis_reply', 'voice_screen_failed'] as const;
export type OutputGuardFailure = (typeof OUTPUT_GUARD_FAILURES)[number];

/** A failure newer than this keeps the reading degraded. */
export const OUTPUT_GUARD_FAILURE_WINDOW_MS = 60 * 60 * 1000;

interface Count {
  /** Since the process started. */
  total: number;
  /** In the current run: since `firstAt`. An hour with none starts a new one. */
  count: number;
  firstAt: number;
  lastAt: number;
}

const counts = new Map<OutputGuardFailure, Count>();
const startedAt = Date.now();

/** Test hook: forget every count. */
export function _resetOutputGuardCountsForTests(): void {
  counts.clear();
}

/** Count one. Never throws. */
export function noteOutputGuardFailure(kind: OutputGuardFailure, now: number = Date.now()): void {
  try {
    const had = counts.get(kind);
    if (had && now - had.lastAt <= OUTPUT_GUARD_FAILURE_WINDOW_MS) {
      had.total += 1;
      had.count += 1;
      had.lastAt = now;
    } else {
      counts.set(kind, { total: (had?.total ?? 0) + 1, count: 1, firstAt: now, lastAt: now });
    }
  } catch {
    /* counting must never cost the guard anything */
  }
}

export interface OutputGuardFailureSnapshot {
  /** Degraded while any failure is newer than OUTPUT_GUARD_FAILURE_WINDOW_MS. */
  status: 'ok' | 'degraded';
  /** Degraded: the first failure of the current run. Ok: the process start. */
  since: string;
  /** "unscreened_crisis_reply: 2 since 2026-12-22T10:00:00.000Z; ...", or null when there has been none. */
  detail: string | null;
  /** Typed replies on a crisis turn shown without a screen, since the process started. */
  unscreenedCrisisReplies: number;
  /** Assistant voice turns whose screen failed, since the process started. */
  voiceScreensFailed: number;
  /** Each kind's latest run (its count since `firstAt`). */
  failures: Array<{ kind: OutputGuardFailure; count: number; firstAt: string; lastAt: string }>;
}

/** The reading, for the health strip. Pure apart from the clock; never throws. */
export function outputGuardFailureSnapshot(now: number = Date.now()): OutputGuardFailureSnapshot {
  const failures = OUTPUT_GUARD_FAILURES.filter((k) => counts.has(k)).map((kind) => {
    const c = counts.get(kind) as Count;
    return {
      kind,
      count: c.count,
      firstAt: new Date(c.firstAt).toISOString(),
      lastAt: new Date(c.lastAt).toISOString(),
    };
  });
  const recent = [...counts.values()].filter((c) => now - c.lastAt <= OUTPUT_GUARD_FAILURE_WINDOW_MS);
  const detail =
    failures.length === 0 ? null : failures.map((f) => `${f.kind}: ${f.count} since ${f.firstAt}`).join('; ');
  return {
    status: recent.length === 0 ? 'ok' : 'degraded',
    since: new Date(recent.length === 0 ? startedAt : Math.min(...recent.map((c) => c.firstAt))).toISOString(),
    detail,
    unscreenedCrisisReplies: counts.get('unscreened_crisis_reply')?.total ?? 0,
    voiceScreensFailed: counts.get('voice_screen_failed')?.total ?? 0,
    failures,
  };
}

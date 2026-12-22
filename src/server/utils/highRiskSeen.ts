// "This process has seen the session at HIGH risk": a small memory that does
// not depend on the database (harness PRD, audit recount 3, path 8).
//
// The ending record decides whether a session ended on the safety path from
// the session's flag in the database. When that read fails, the answer used
// to be "unknown", and an unknown ending was then worded as a calm one. This
// memory is the second source: the crisis card for our own high flag went out
// from this process (services/crisisResources.ts), or the participant's
// browser said, when it asked to end the session, that it had received the
// server's high-risk signal (it only echoes what a server told it).
//
// Consulted ONLY when the database could not say. It never lowers anything:
// there is no "not high" entry. Per process, bounded, and never cleared when
// a session ends (the ending is asked about after the end); entries expire.
const KEEP_MS = 12 * 60 * 60 * 1000;
const MAX_SESSIONS = 5000;

export type HighRiskSource = 'server_memory' | 'browser';

const seen = new Map<string, { source: HighRiskSource; at: number }>();

/** Note it. `server_memory` is never replaced by `browser`. Never throws. */
export function noteHighRiskSeen(sessionId: string, source: HighRiskSource, now: number = Date.now()): void {
  try {
    if (typeof sessionId !== 'string' || sessionId === '') return;
    const had = seen.get(sessionId);
    if (had && had.source === 'server_memory' && source === 'browser') return;
    seen.set(sessionId, { source, at: had?.at ?? now });
    if (seen.size > MAX_SESSIONS) {
      for (const [id, entry] of seen) {
        if (seen.size <= MAX_SESSIONS / 2) break;
        // Oldest first (insertion order), and anything already expired.
        if (id !== sessionId || now - entry.at > KEEP_MS) seen.delete(id);
      }
    }
  } catch {
    /* bookkeeping must never cost the caller anything */
  }
}

/** Where this process knows the session's high risk from, or null. */
export function highRiskSeenFrom(sessionId: string, now: number = Date.now()): HighRiskSource | null {
  const entry = seen.get(sessionId);
  if (!entry) return null;
  if (now - entry.at > KEEP_MS) {
    seen.delete(sessionId);
    return null;
  }
  return entry.source;
}

/** Test hook. */
export function _resetHighRiskSeenForTests(): void {
  seen.clear();
}

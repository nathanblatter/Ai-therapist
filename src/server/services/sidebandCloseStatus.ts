// Is the session over? Asked when a voice session's sideband has closed
// (ai-therapist-507). The answer decides whether the sideband is attached
// again, and monitoring does not wait for the database: every read and write
// on that path has a time limit, and a status that cannot be read is
// `unknown`, which is handled as a session that is still running. Only a row
// that reads as not active, or no row at all, is `over`.
import { pool } from '../config/db.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('sidebandCloseStatus');

export type StatusAtClose = 'active' | 'over' | 'unknown';

/** Longest the bookkeeping of a close (usage, the disconnected mark) is waited for, together. */
export const CLOSE_WRITES_MS = 1_000;
/** Longest after the close the status is waited for. The first reconnect is
 *  due at 2 s, so an unanswered read delays none. */
export const CLOSE_STATUS_MS = 1_900;
/** The status read before an unmonitored session is ended. Longer than the
 *  pool's own limits together (3 s for a connection, 10 s for a statement),
 *  so it only stops a read that those did not. */
export const END_STATUS_MS = 15_000;
/** How often a status that could not be read is looked at again, and for how long. */
const LOOK_AGAIN_MS = 5_000;
const LOOK_AGAIN_MAX_MS = 60 * 60 * 1000;

/** `work`, or a rejection once it has taken `ms`. It is not cancelled: it may still land later. */
export async function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), Math.max(0, ms));
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function readStatus(sessionId: string): Promise<'active' | 'over'> {
  const result = await pool.query<{ status: string }>('SELECT status FROM therapy_sessions WHERE session_id = $1', [
    sessionId,
  ]);
  return result.rows[0]?.status === 'active' ? 'active' : 'over';
}

/** Never throws, and answers within `ms`. */
export async function readStatusAtClose(sessionId: string, ms: number): Promise<StatusAtClose> {
  try {
    return await within(readStatus(sessionId), ms);
  } catch (err) {
    log.error({ err }, `the status of ${sessionId.substring(0, 12)}... could not be read; handled as still running`);
    return 'unknown';
  }
}

const looking = new Set<string>();

/**
 * The status was unknown and the session was handled as running. Look again
 * until it can be read, and call `onOver` when the session had in fact ended.
 * One look per session at a time; it stops when `isEnded` says this process
 * knows already. In the background; never throws.
 */
export function endQuietlyIfOver(sessionId: string, isEnded: () => boolean, onOver: () => Promise<unknown>): void {
  if (looking.has(sessionId)) return;
  looking.add(sessionId);
  const until = Date.now() + LOOK_AGAIN_MAX_MS;
  void (async () => {
    while (Date.now() < until) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, LOOK_AGAIN_MS).unref?.();
      });
      if (isEnded()) return;
      // Not time-limited: nothing waits for it, and a second read beside one
      // that hangs would only take another connection.
      const status = await readStatus(sessionId).catch(() => 'unknown' as const);
      if (status === 'unknown') continue;
      if (status === 'over' && !isEnded()) await onOver();
      return;
    }
  })()
    .catch((err: unknown) => log.error({ err }, `could not close the ended session ${sessionId.substring(0, 12)}...`))
    .finally(() => looking.delete(sessionId));
}

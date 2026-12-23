// Is the session over? Asked when a voice session's sideband has closed
// (ai-therapist-507). The answer decides whether the sideband is attached
// again, and monitoring does not wait for the database: every read and write
// on that path has a time limit, and a status that cannot be read is
// `unknown`, which is handled as a session that is still running. Only a row
// that reads as not active, or no row at all, is `over`.
import { pool } from '../config/db.js';
import { beatenElsewhereWithin } from '../db/unmonitoredEnd.queries.js';
import { createLogger } from '../utils/logger.js';
import { reasonFromClientCause } from '../../shared/sessionEnding.js';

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
/** A status that took this long is `slow`: the statements that end a session
 *  are as slow, and it may be ending although it still reads as active. */
export const STATUS_SLOW_MS = 500;
/** Longest one step after a sideband opens is waited for, all steps together. */
export const OPEN_STEPS_MS = 2_000;
/** A reconnect whose handshake is silent this long has failed. Longer than one
 *  try of the opening attach (4 s), whose own limit therefore always comes
 *  first and whose retry budget is untouched. Short enough that three silent
 *  reconnects (2 + 5 + 4 + 5 + 6 + 5 s) reach the failure path within the 30 s
 *  the gap watch allows. */
export const SIDEBAND_HANDSHAKE_MS = 5_000;
/** Longest the body of a refused attach is read (it is for the log only). */
export const REJECT_BODY_MS = 2_000;
/** The vendor does not know the call, and whether the session is ending was
 *  not known: its ending gets this long to show before it is judged. */
export const GONE_WAIT_MS = 15_000;
const GONE_LOOK_MS = 1_000;
const GONE_READ_MS = 3_000;
/** How long a request to end a session is remembered. */
const END_REQUEST_KEPT_MS = 10 * 60 * 1000;
/** Finishing a requested end: first try, longest pause between tries, and how long in all. */
const FINISH_END_FIRST_MS = 15_000;
const FINISH_END_EVERY_MS = 5 * 60 * 1000;
const FINISH_END_MAX_MS = 2 * 60 * 60 * 1000;
/** The new connection's mark is written at least 2 s after the close (the first
 *  reconnect delay), the old one's before it. Halfway between them allows the
 *  app's and the database's clocks to differ by a second either way. */
const MARK_MARGIN_MS = 1_000;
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

/**
 * The sideband that closed at `closedAt` is not connected. A late write must
 * not say so of the connection that followed, so a mark made since is left.
 */
export async function markSidebandDisconnected(sessionId: string, closedAt: number): Promise<void> {
  await pool.query(
    `UPDATE therapy_sessions
        SET sideband_connected = FALSE, sideband_disconnected_at = CURRENT_TIMESTAMP
      WHERE session_id = $1
        AND (sideband_connected_at IS NULL OR sideband_connected_at < $2::timestamptz)`,
    [sessionId, new Date(closedAt + MARK_MARGIN_MS)],
  );
}

/** When, and the cause the browser named (shared/sessionEnding vocabulary). */
const endRequests = new Map<string, { at: number; cause: unknown }>();

/**
 * The participant's browser asked this instance to end the session. Noted in
 * memory before the statements that do it, which may be slow or fail. It ends
 * nothing and stops no reconnect: it is asked only once the vendor has said
 * that the call is gone (endIsShown), and then no ending is owed a page.
 */
export function noteEndRequested(sessionId: string, cause?: unknown): void {
  const now = Date.now();
  for (const [id, { at }] of endRequests) {
    if (now - at < END_REQUEST_KEPT_MS && endRequests.size < 1000) break;
    endRequests.delete(id);
  }
  endRequests.delete(sessionId);
  endRequests.set(sessionId, { at: now, cause });
}

export function endRequested(sessionId: string): boolean {
  const request = endRequests.get(sessionId);
  return request !== undefined && Date.now() - request.at < END_REQUEST_KEPT_MS;
}

const finishing = new Set<string>();
/** Sessions finished at a time, one timer each. Past it the abandon sweep ends the row. */
const FINISHING_MAX = 500;

/**
 * The browser asked to end the session and the call is gone, but the row may
 * still say active because the statements of the request failed. End it as the
 * request would have, trying again until the row says it is over. The first
 * try waits for the request itself, which may only be slow. Nobody is paged.
 * A call that is monitored after all, here or by another instance, is left alone.
 * One at a time per session, in the background; never throws.
 */
export function finishRequestedEnd(sessionId: string, isConnected: () => boolean): void {
  if (finishing.has(sessionId) || finishing.size >= FINISHING_MAX) return;
  finishing.add(sessionId);
  const cause = endRequests.get(sessionId)?.cause;
  const since = Date.now();
  const until = since + FINISH_END_MAX_MS;
  void (async () => {
    for (let wait = FINISH_END_FIRST_MS; Date.now() + wait < until; wait = Math.min(wait * 2, FINISH_END_EVERY_MS)) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, wait).unref?.();
      });
      try {
        if (isConnected() || (await within(readStatus(sessionId), END_STATUS_MS)) === 'over') return;
        if (await within(beatenElsewhereWithin(sessionId, Date.now() - since), END_STATUS_MS)) return;
        if (isConnected()) return;
        const { serverEndSession } = await import('./sessionLifecycle.service.js');
        await serverEndSession(sessionId, { endedBy: 'user', reason: reasonFromClientCause(cause) });
        return;
      } catch (err) {
        log.error({ err }, `the end asked for ${sessionId.substring(0, 12)}... is not on its row yet`);
      }
    }
  })().finally(() => finishing.delete(sessionId));
}

/**
 * The vendor does not know the call any more. Does its session prove to have
 * ended (requested here, known to this process, or on the row) within
 * GONE_WAIT_MS? Nothing is left to monitor meanwhile. Never throws.
 */
export async function endIsShown(sessionId: string, isEnded: () => boolean): Promise<boolean> {
  const until = Date.now() + GONE_WAIT_MS;
  for (;;) {
    const known = () => endRequested(sessionId) || isEnded();
    if (known()) return true;
    const left = until - Date.now();
    if (left <= 0) return false;
    if ((await readStatusAtClose(sessionId, Math.min(left, GONE_READ_MS))) === 'over' || known()) return true;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, Math.max(0, Math.min(GONE_LOOK_MS, until - Date.now()))).unref?.();
    });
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

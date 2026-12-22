// The browser's batched transcript logger: App.tsx queues every turn and
// event here and the batcher posts them to /logs/batch (createLogBatcher,
// below). First, whether a batch that did not land is kept for the next flush
// (ai-therapist-369).
//
// The server stores a batch in one transaction and answers 200 only after it
// is stored; a 5xx means nothing in it was stored (the database could not be
// reached in time, for instance). Its participant turns were still screened
// for crisis on the server, but without a re-send they are missing from the
// transcript for good. A 4xx (not the owner, quiet hours, a malformed batch)
// will not succeed on a re-send and is dropped, as before.

/** `status`: the HTTP status, or null when the request itself failed. */
export function shouldRequeueLogBatch(status: number | null): boolean {
  return status === null || status >= 500;
}

/** Oldest-first: the batch that failed goes back in front of anything logged
 *  since, so turns are re-sent in the order they were spoken. */
export function requeueLogBatch<T>(failed: T[], since: T[]): T[] {
  return [...failed, ...since];
}

// ---- The batcher ----------------------------------------------------------
// One per page, created once and kept in a ref by App.tsx. Its functions close
// over the batcher's own state and never over a render, so a handler
// registered at session start (data channel, sockets, timers) can hold on to
// them for the life of the session.

export interface LogRecord {
  timestamp: string;
  sessionId: string | null;
  role: string;
  type: string;
  message: string | null;
  extras: unknown;
}

export interface LogConversationParams {
  sessionId: string | null;
  role: string;
  type: string;
  message: string;
  extras?: unknown;
  extra?: unknown;
}

/** A full buffer is sent at once instead of waiting for the timer. */
export const LOG_FLUSH_SIZE = 200;
export const LOG_FLUSH_INTERVAL_MS = 15000;

export interface LogBatcher {
  /** Queue one record. Dropped when there is no session id or no type. */
  log(params: LogConversationParams): void;
  /** Send what is queued. A no-op while a send is in flight or when empty. */
  flush(): Promise<void>;
  startPeriodicFlush(): void;
  stopPeriodicFlush(): void;
  /** What is queued and not yet sent: the page-unload beacon sends it. */
  pending(): LogRecord[];
}

export function createLogBatcher(): LogBatcher {
  let buffer: LogRecord[] = [];
  let flushInFlight = false;
  let flushTimer: ReturnType<typeof setInterval> | null = null;

  function log({ sessionId, role, type, message, extras }: LogConversationParams): void {
    if (!sessionId || !type) return;
    buffer.push({
      timestamp: new Date().toISOString(),
      sessionId,
      role: role || 'system',
      type,
      message: message ?? null,
      extras: extras ?? null,
    });
    if (buffer.length >= LOG_FLUSH_SIZE) void flush();
  }

  async function flush(): Promise<void> {
    if (flushInFlight) return;
    const batch = buffer;
    if (!batch.length) return;
    flushInFlight = true;
    buffer = [];
    try {
      const res = await fetch('/logs/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ records: batch }),
        keepalive: true,
      });
      // A 5xx stored nothing (ai-therapist-369): keep the batch for the next
      // flush rather than lose those turns from the transcript.
      if (shouldRequeueLogBatch(res.status)) {
        console.error(`Batch log not stored (${res.status}), re-queueing`);
        buffer = requeueLogBatch(batch, buffer);
      }
    } catch (err) {
      console.error('Failed to batch log, re-queueing:', err);
      buffer = requeueLogBatch(batch, buffer);
    } finally {
      flushInFlight = false;
    }
  }

  function startPeriodicFlush(): void {
    if (flushTimer) return;
    flushTimer = setInterval(() => void flush(), LOG_FLUSH_INTERVAL_MS);
  }

  function stopPeriodicFlush(): void {
    if (flushTimer) {
      clearInterval(flushTimer);
      flushTimer = null;
    }
  }

  return { log, flush, startPeriodicFlush, stopPeriodicFlush, pending: () => buffer };
}

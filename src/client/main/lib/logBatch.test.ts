import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  createLogBatcher,
  LOG_FLUSH_INTERVAL_MS,
  LOG_FLUSH_SIZE,
  requeueLogBatch,
  shouldRequeueLogBatch,
} from './logBatch';

describe('the browser keeps a transcript batch the server could not store (ai-therapist-369)', () => {
  it('re-sends after a network failure or any 5xx', () => {
    expect(shouldRequeueLogBatch(null)).toBe(true);
    expect(shouldRequeueLogBatch(500)).toBe(true);
    expect(shouldRequeueLogBatch(503)).toBe(true);
  });

  it('drops a batch the server accepted or refused for good', () => {
    expect(shouldRequeueLogBatch(200)).toBe(false);
    expect(shouldRequeueLogBatch(400)).toBe(false);
    expect(shouldRequeueLogBatch(403)).toBe(false);
  });

  it('puts the failed batch back in front, in order', () => {
    expect(requeueLogBatch(['a', 'b'], ['c'])).toEqual(['a', 'b', 'c']);
  });
});

describe('createLogBatcher', () => {
  const fetchMock = vi.fn();
  const turn = (message: string, sessionId: string | null = 'sess-1') => ({
    sessionId,
    role: 'user',
    type: 'transcript',
    message,
  });
  /** The `records` of the nth POST to /logs/batch. */
  const sent = (call: number) =>
    (JSON.parse(String(fetchMock.mock.calls[call][1].body)) as { records: Array<{ message: string }> }).records;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-22T12:00:00.000Z'));
    fetchMock.mockReset();
    fetchMock.mockResolvedValue({ status: 200 });
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('queues a record with a timestamp and null for what was not given', () => {
    const batcher = createLogBatcher();
    batcher.log(turn('hello'));
    expect(batcher.pending()).toEqual([
      {
        timestamp: '2026-12-22T12:00:00.000Z',
        sessionId: 'sess-1',
        role: 'user',
        type: 'transcript',
        message: 'hello',
        extras: null,
      },
    ]);
  });

  it('drops a record with no session id or no type, and defaults the role to system', () => {
    const batcher = createLogBatcher();
    batcher.log(turn('no session', null));
    batcher.log({ sessionId: 'sess-1', role: 'user', type: '', message: 'no type' });
    batcher.log({ sessionId: 'sess-1', role: '', type: 'session_end', message: 'Session ended', extras: { a: 1 } });
    expect(batcher.pending()).toHaveLength(1);
    expect(batcher.pending()[0]).toMatchObject({ role: 'system', type: 'session_end', extras: { a: 1 } });
  });

  it('posts the queue in one keepalive request and empties it', async () => {
    const batcher = createLogBatcher();
    batcher.log(turn('one'));
    batcher.log(turn('two'));
    await batcher.flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/logs/batch');
    expect(init).toMatchObject({ method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' } });
    expect(sent(0).map((r) => r.message)).toEqual(['one', 'two']);
    expect(batcher.pending()).toEqual([]);
  });

  it('sends nothing when the queue is empty', async () => {
    await createLogBatcher().flush();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps a batch the server could not store, ahead of what was logged meanwhile', async () => {
    let answer: (value: { status: number }) => void = () => undefined;
    fetchMock.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const batcher = createLogBatcher();
    batcher.log(turn('one'));
    const flushing = batcher.flush();
    batcher.log(turn('two'));
    answer({ status: 503 });
    await flushing;

    expect(batcher.pending().map((r) => r.message)).toEqual(['one', 'two']);
    await batcher.flush();
    expect(sent(1).map((r) => r.message)).toEqual(['one', 'two']);
    expect(batcher.pending()).toEqual([]);
  });

  it('keeps the batch when the request itself fails, and drops it on a 4xx', async () => {
    const batcher = createLogBatcher();
    fetchMock.mockRejectedValueOnce(new Error('offline'));
    batcher.log(turn('one'));
    await batcher.flush();
    expect(batcher.pending().map((r) => r.message)).toEqual(['one']);

    fetchMock.mockResolvedValueOnce({ status: 403 });
    await batcher.flush();
    expect(batcher.pending()).toEqual([]);
  });

  it('a second flush while one is in flight sends nothing; the next one sends the rest', async () => {
    let answer: (value: { status: number }) => void = () => undefined;
    fetchMock.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const batcher = createLogBatcher();
    batcher.log(turn('one'));
    const first = batcher.flush();
    batcher.log(turn('two'));
    await batcher.flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    answer({ status: 200 });
    await first;
    await batcher.flush();
    expect(sent(1).map((r) => r.message)).toEqual(['two']);
  });

  it('a full buffer is sent without waiting for the timer', async () => {
    const batcher = createLogBatcher();
    for (let i = 0; i < LOG_FLUSH_SIZE - 1; i++) batcher.log(turn(`m${i}`));
    expect(fetchMock).not.toHaveBeenCalled();
    batcher.log(turn('last'));
    await vi.advanceTimersByTimeAsync(0);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sent(0)).toHaveLength(LOG_FLUSH_SIZE);
  });

  it('the periodic flush runs on the interval, starts once, and stops', async () => {
    const batcher = createLogBatcher();
    batcher.startPeriodicFlush();
    batcher.startPeriodicFlush();
    batcher.log(turn('one'));
    await vi.advanceTimersByTimeAsync(LOG_FLUSH_INTERVAL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    batcher.stopPeriodicFlush();
    batcher.log(turn('two'));
    await vi.advanceTimersByTimeAsync(LOG_FLUSH_INTERVAL_MS * 3);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(batcher.pending().map((r) => r.message)).toEqual(['two']);
  });

  it('its functions work detached, as App.tsx holds them', async () => {
    const { log, flush, pending } = createLogBatcher();
    log(turn('one'));
    expect(pending()).toHaveLength(1);
    await flush();
    expect(pending()).toEqual([]);
  });
});

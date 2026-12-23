// A reconnect that the vendor refuses, with the REAL `ws` library: the refusal
// is acted on once, however the body of the answer goes on.
import net, { type AddressInfo } from 'node:net';
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  port: 0,
  /** The statements of a close and the status read take this long, in ms. */
  latency: 0,
  slowly: async <T>(value: T): Promise<T> => {
    if (h.latency > 0) await new Promise((resolve) => setTimeout(resolve, h.latency));
    return value;
  },
}));
vi.mock('ws', async (importActual) => {
  const { default: Real } = await importActual<typeof import('ws')>();
  /** The real client; only the address is the local server's. */
  class Local extends Real {
    constructor(_url: string, opts: import('ws').ClientOptions) {
      super(`ws://127.0.0.1:${h.port}`, opts);
    }
  }
  return { default: Local };
});
vi.mock('../config/db.js', () => ({
  pool: { query: vi.fn(() => h.slowly({ rows: [{ status: 'active' }], rowCount: 1 })) },
}));
vi.mock('../db/liveUsage.queries.js', () => ({ recordLiveUsage: vi.fn(() => h.slowly(undefined)) }));
vi.mock('../utils/safetyIdentifier.js', () => ({ safetyIdentifierForSession: vi.fn() }));

import { GONE_WAIT_MS, REJECT_BODY_MS } from './sidebandCloseStatus.js';
import { sidebandManager } from './sidebandManager.service.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sb = sidebandManager as any;
const held: net.Socket[] = [];
/** The status the vendor answers with. */
let status = 503;
let goOn: (socket: net.Socket) => void = () => undefined;
const server = net.createServer((socket) => {
  held.push(socket);
  socket.on('error', () => undefined);
  socket.once('data', () => {
    socket.write(`HTTP/1.1 ${status} Refused\r\nContent-Length: 100\r\n\r\nhalf of`);
    setTimeout(() => goOn(socket), 20);
  });
});
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  h.port = (server.address() as AddressInfo).port;
});
beforeEach(() => {
  status = 503;
  h.latency = 0;
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
});
afterAll(async () => {
  held.forEach((s) => s.destroy());
  await new Promise((resolve) => server.close(resolve));
  vi.restoreAllMocks();
});

const opts = { model: 'gpt-live-1.2', backendModel: 'm' };

describe('a refused reconnect', () => {
  it.each([
    ['is cut off', (s: net.Socket) => void s.destroy()],
    ['ends early', (s: net.Socket) => void s.end()],
    ['is complete', (s: net.Socket) => void s.write('x'.repeat(93))],
    ['never ends', () => undefined],
  ])('whose body %s: the failure path once, and the dead socket is not kept', async (name, then) => {
    goOn = then;
    const id = `sess_refused_${name.replaceAll(' ', '_')}`;
    const failed = vi.spyOn(sb, 'failClosedOrRetry').mockResolvedValue(undefined);
    failed.mockClear();
    const first = await sidebandManager.connect(id, 'live_1', 'sk-test', opts);
    await vi.waitFor(() => expect(failed).toHaveBeenCalled(), { timeout: REJECT_BODY_MS + 1_000 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(failed.mock.calls).toEqual([[id, 'attach rejected with HTTP 503']]);
    expect(sb.sessions.has(id)).toBe(false);
    expect(first.readyState).toBeGreaterThanOrEqual(2);
  });

  // ws reports a reset before the response does, so the close and the refusal
  // are two events. A close whose writes take time must not leave both to act.
  it.each([
    [503, 0, 'reset'],
    [503, 5, 'reset'],
    [503, 5, 'cut off'],
    [404, 0, 'reset'],
    [404, 5, 'reset'],
    [404, 600, 'reset'],
  ])(
    'HTTP %i, the database takes %i ms, the body is %s: refused once, and not dialled again',
    async (code, latency, how) => {
      status = code;
      goOn = (s) => void (how === 'reset' ? s.resetAndDestroy() : s.destroy());
      const id = `sess_refused_${code}_${latency}_${how}`;
      const failed = vi.spyOn(sb, 'failClosedOrRetry').mockResolvedValue(undefined);
      failed.mockClear();
      const dialled = held.length;
      // As handleClose passes it on: a slow status is one that is not sure.
      const statusUnsure = code === 404 && latency >= 500;
      h.latency = latency;
      await sidebandManager.connect(id, 'live_1', 'sk-test', { ...opts, statusUnsure });
      // Past the first reconnect (2 s), and past the wait for an ending to show.
      await new Promise((resolve) => setTimeout(resolve, statusUnsure ? GONE_WAIT_MS + 3_000 : 3_500));
      expect(failed.mock.calls).toEqual([[id, `attach rejected with HTTP ${code}`]]);
      expect(held.length - dialled).toBe(1);
      expect(sb.sessions.has(id)).toBe(false);
    },
    30_000,
  );

  it('HTTP 404 on an unsure status, and the call is connected when the wait is over: not ended, not paged', async () => {
    status = 404;
    h.latency = 600;
    goOn = (s) => void s.resetAndDestroy();
    const id = 'sess_refused_back';
    const failed = vi.spyOn(sb, 'failClosedOrRetry').mockResolvedValue(undefined);
    failed.mockClear();
    await sidebandManager.connect(id, 'live_1', 'sk-test', { ...opts, statusUnsure: true });
    await vi.waitFor(() => expect(sb.sessions.has(id)).toBe(false));
    const back = { ws: { readyState: 1 } };
    sb.sessions.set(id, back);
    await new Promise((resolve) => setTimeout(resolve, GONE_WAIT_MS + 1_500));
    expect(failed).not.toHaveBeenCalled();
    expect(sb.sessions.get(id)).toBe(back);
    sb.sessions.delete(id);
  }, 30_000);

  it('an opening attach given up while the body was still coming: the next try is left alone', async () => {
    goOn = () => undefined;
    const id = 'sess_refused_opening';
    const failed = vi.spyOn(sb, 'failClosedOrRetry').mockResolvedValue(undefined);
    failed.mockClear();
    const ws = await sidebandManager.connect(id, 'live_1', 'sk-test', { ...opts, initialAttach: true });
    await new Promise((resolve) => ws.once('unexpected-response', resolve));
    sb.abandonAttach(id, ws);
    const next = { ws: {} };
    sb.sessions.set(id, next);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sb.sessions.get(id)).toBe(next);
    expect(failed).not.toHaveBeenCalled();
    sb.sessions.delete(id);
  });
});

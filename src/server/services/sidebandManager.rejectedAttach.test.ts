// A reconnect that the vendor refuses, with the REAL `ws` library: the refusal
// is acted on once, however the body of the answer goes on.
import net, { type AddressInfo } from 'node:net';
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({ port: 0 }));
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
  pool: { query: vi.fn(async () => ({ rows: [{ status: 'active' }], rowCount: 1 })) },
}));
vi.mock('../utils/safetyIdentifier.js', () => ({ safetyIdentifierForSession: vi.fn() }));

import { REJECT_BODY_MS } from './sidebandCloseStatus.js';
import { sidebandManager } from './sidebandManager.service.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sb = sidebandManager as any;
const held: net.Socket[] = [];
let goOn: (socket: net.Socket) => void = () => undefined;
const server = net.createServer((socket) => {
  held.push(socket);
  socket.on('error', () => undefined);
  socket.once('data', () => {
    socket.write('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 100\r\n\r\nhalf of');
    setTimeout(() => goOn(socket), 20);
  });
});
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  h.port = (server.address() as AddressInfo).port;
});
beforeEach(() => {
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

  it('whose connection is reset during the body: acted on once, as a refusal or as a dropped socket (which is tried again)', async () => {
    goOn = (s) => void s.resetAndDestroy();
    const id = 'sess_refused_reset';
    const failed = vi.spyOn(sb, 'failClosedOrRetry').mockResolvedValue(undefined);
    failed.mockClear();
    const dialled = held.length;
    await sidebandManager.connect(id, 'live_1', 'sk-test', opts);
    await vi.waitFor(() => expect(failed.mock.calls.length + (held.length - dialled - 1)).toBe(1), { timeout: 3_000 });
    await sidebandManager.disconnect(id, { graceMs: 0 });
  });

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

// The opening attach against a server that accepts the connection and never
// answers, with the REAL `ws` library: a socket that is given up has its
// errors handled to the end.
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';

const h = vi.hoisted(() => ({ port: 0, terminated: 0 }));
vi.mock('ws', async (importActual) => {
  const { default: Real } = await importActual<typeof import('ws')>();
  /** The real client; only the address is the local server's. */
  class Local extends Real {
    constructor(_url: string, opts: import('ws').ClientOptions) {
      super(`ws://127.0.0.1:${h.port}`, opts);
    }
    override terminate(): void {
      h.terminated += 1;
      super.terminate();
    }
  }
  return { default: Local };
});
vi.mock('../config/db.js', () => ({ pool: { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) } }));
vi.mock('../utils/safetyIdentifier.js', () => ({ safetyIdentifierForSession: vi.fn() }));

import { sidebandManager } from './sidebandManager.service.js';

const held: net.Socket[] = [];
const server = net.createServer((socket) => {
  held.push(socket);
  socket.on('error', () => undefined);
});
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  h.port = (server.address() as AddressInfo).port;
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
});
afterAll(async () => {
  held.forEach((s) => s.destroy());
  await new Promise((resolve) => server.close(resolve));
  vi.restoreAllMocks();
});

describe('an opening attach that is given up while still connecting', () => {
  it('is refused to its caller, and nothing is left uncaught', async () => {
    const uncaught: Error[] = [];
    // The runner's own handlers would fail the run before this could be read.
    const others = process.listeners('uncaughtException');
    process.removeAllListeners('uncaughtException');
    process.on('uncaughtException', (err) => uncaught.push(err));
    try {
      await expect(
        sidebandManager.connectAndWait('sess_abandoned', 'live_1', 'sk-test', {
          model: 'gpt-live-1.2',
          backendModel: 'm',
          timeoutMs: 300,
          attempts: 1,
        }),
      ).rejects.toThrow(/did not open within/);
      await new Promise((resolve) => setTimeout(resolve, 100));
    } finally {
      process.removeAllListeners('uncaughtException');
      others.forEach((listener) => process.on('uncaughtException', listener));
    }
    expect(held).toHaveLength(1);
    expect(h.terminated).toBe(1);
    expect(uncaught).toEqual([]);
  });
});

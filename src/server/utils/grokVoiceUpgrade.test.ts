import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { describe, it, expect } from 'vitest';
import { attachGrokVoiceUpgrade, parseGrokVoicePath } from './grokVoiceUpgrade.js';

describe('parseGrokVoicePath', () => {
  const id = 'grok_5f48815a-74c7-444e-8469-94c8e04a0bfa';

  it('extracts a well-formed session id', () => {
    expect(parseGrokVoicePath(`/api/grok/voice/${id}`)).toBe(id);
    expect(parseGrokVoicePath(`/api/grok/voice/${id}?x=1`)).toBe(id);
    expect(parseGrokVoicePath(`/api/grok/voice/${encodeURIComponent(id)}`)).toBe(id);
  });

  it('ignores every other path so Socket.io and Vite keep their upgrades', () => {
    expect(parseGrokVoicePath('/socket.io/?EIO=4&transport=websocket')).toBeNull();
    expect(parseGrokVoicePath('/')).toBeNull();
    expect(parseGrokVoicePath(undefined)).toBeNull();
    expect(parseGrokVoicePath('/api/grok/voice/')).toBeNull();
  });

  it('rejects ids that are not ours (no path traversal, no foreign namespaces)', () => {
    expect(parseGrokVoicePath('/api/grok/voice/live_abc')).toBeNull();
    expect(parseGrokVoicePath(`/api/grok/voice/${id}/extra`)).toBeNull();
    expect(parseGrokVoicePath('/api/grok/voice/grok_%ZZ')).toBeNull();
    expect(parseGrokVoicePath('/api/grok/voice/grok_not-a-uuid')).toBeNull();
  });
});

describe('a client that is refused after the upgrade', () => {
  it('has its socket errors handled', async () => {
    const uncaught: Error[] = [];
    // The runner's own handlers would fail the run before this could be read.
    const others = process.listeners('uncaughtException');
    process.removeAllListeners('uncaughtException');
    process.on('uncaughtException', (err) => uncaught.push(err));
    const server = http.createServer();
    const wss = attachGrokVoiceUpgrade(server, {
      sessionMiddleware: (_req, _res, next) => next(),
      canAccess: async () => true,
      // As the voice manager refuses one: closed, with no listener of its own.
      onClient: async (_sessionId, ws) => ws.close(4409, 'refused'),
    });
    let client: net.Socket | undefined;
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;
      const id = 'grok_5f48815a-74c7-444e-8469-94c8e04a0bfa';
      const socket = net.connect(port, '127.0.0.1');
      client = socket;
      socket.on('error', () => undefined);
      // By hand, so that the client does not answer the close by itself.
      socket.write(
        `GET /api/grok/voice/${id} HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
          'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
      );
      const answer = await new Promise<Buffer>((resolve) => socket.once('data', resolve));
      expect(answer.toString()).toContain('101 Switching Protocols');
      // An invalid frame.
      socket.write(Buffer.from([0xf1, 0x80, 0, 0, 0, 0]));
      await new Promise((resolve) => setTimeout(resolve, 100));
    } finally {
      client?.destroy();
      wss.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      process.removeAllListeners('uncaughtException');
      others.forEach((listener) => process.on('uncaughtException', listener));
    }
    expect(uncaught).toEqual([]);
  });
});

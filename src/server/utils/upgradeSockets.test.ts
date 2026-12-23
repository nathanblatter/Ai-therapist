// Real sockets: the listener is on the raw upgrade socket.
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { describe, it, expect, afterEach } from 'vitest';
import { WebSocketServer } from 'ws';
import { guardUpgradeSockets } from './upgradeSockets.js';

const open: Array<{ server: http.Server; client?: net.Socket }> = [];
afterEach(async () => {
  for (const { server, client } of open.splice(0)) {
    client?.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

async function serve(answerMs: number): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer((_req, res) => res.end('hello'));
  guardUpgradeSockets(server, answerMs);
  open.push({ server });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: (server.address() as AddressInfo).port };
}
const upgradeOf = (path: string) =>
  `GET ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
  'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n';
function connect(port: number): { client: net.Socket; closed: Promise<void> } {
  const client = net.connect(port, '127.0.0.1');
  client.on('error', () => undefined);
  client.on('data', () => undefined);
  open.push({ server: open[0].server, client });
  open.shift();
  return { client, closed: new Promise((resolve) => client.once('close', () => resolve())) };
}

describe('guardUpgradeSockets', () => {
  it('closes an upgrade that nobody answers', async () => {
    const { port } = await serve(50);
    const { client, closed } = connect(port);
    client.write(upgradeOf('/nothing-here'));
    await closed;
  });

  it('also one on a connection that carried an ordinary answer before', async () => {
    const { port } = await serve(50);
    const { client, closed } = connect(port);
    client.write('GET / HTTP/1.1\r\nHost: localhost\r\n\r\n');
    await new Promise((resolve) => client.once('data', resolve));
    client.write(upgradeOf('/nothing-here'));
    await closed;
  });

  it('leaves an upgrade alone that a later listener takes', async () => {
    const { server, port } = await serve(50);
    const wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, () => undefined));
    const { client } = connect(port);
    client.write(upgradeOf('/taken'));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(client.destroyed).toBe(false);
    expect(client.readyState).toBe('open');
    wss.close();
  });
});

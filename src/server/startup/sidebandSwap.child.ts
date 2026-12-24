// One SERVER PROCESS of sidebandSwap.live.test.ts. Never imported by the
// application: the test forks two of these (node --import tsx) against a
// throwaway database, as the old and the new container of a deploy.
//
// Real: the sideband manager, the `ws` client, the gap watch with its
// heartbeats and the start-up re-attach, on their own timers. Stood in for:
// the vendor (a local server; the vendor's address is sent there) and every
// other outgoing request, which is refused.
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';

// A container has a host name of its own.
os.hostname = () => process.env.HOST_NAME ?? 'none';

const vendorPort = Number(process.env.VENDOR_PORT);
(https as { request: unknown }).request = (opts: http.RequestOptions) =>
  http.request({
    ...opts,
    protocol: 'http:',
    host: '127.0.0.1',
    port: vendorPort,
    createConnection: () => net.connect(vendorPort, '127.0.0.1'),
  });
const realFetch = globalThis.fetch;
// The one address that is let through is the test's own stand-in for the pager.
const pager = `${process.env.IMESSAGE_API_URL}/`;
if (!pager.startsWith('http://127.0.0.1:')) throw new Error('refusing a pager that is not the stand-in');
const VENDOR = 'https://api.openai.com/v1/live/sessions';
globalThis.fetch = (url, init) =>
  String(url).startsWith(VENDOR)
    ? realFetch(`http://127.0.0.1:${vendorPort}${String(url).slice(VENDOR.length)}`, init)
    : String(url).startsWith(pager)
      ? realFetch(url, init)
      : Promise.reject(new Error('stand-in: no network'));

async function main(): Promise<void> {
  if (!process.send) throw new Error('run by sidebandSwap.live.test.ts only');
  const dbName = new URL(process.env.DATABASE_URL ?? 'postgresql://x/none').pathname.replace(/^\//, '');
  if (!dbName.startsWith('rt_') && !dbName.includes('scratch')) throw new Error(`refusing database ${dbName}`);
  const { sidebandManager } = await import('../services/sidebandManager.service.js');
  const { bootSafetySwitches, startSafetySwitchRefresh } = await import('../utils/safetySwitches.js');
  // As src/server/index.ts does: a lost database connection does not end the process.
  (await import('../config/db.js')).pool.on('error', () => undefined);
  process.on('unhandledRejection', () => undefined);
  await bootSafetySwitches();
  startSafetySwitchRefresh();
  (await import('../services/sidebandGapWatch.service.js')).startSidebandGapWatch();
  const jobs = (await import('./backgroundJobs.js')) as { startSidebandReattach?: (lookAgainMs?: number) => void };
  const lookAgainMs = process.env.LOOK_AGAIN_MS ? Number(process.env.LOOK_AGAIN_MS) : undefined;
  if (jobs.startSidebandReattach) jobs.startSidebandReattach(lookAgainMs);
  else setTimeout(() => void sidebandManager.reattachActiveSessions('sk-test'), 5_000);
  process.on('message', (m: { start?: string; chat?: string; text?: string; sweep?: boolean }) => {
    if (m.sweep) void import('../services/crisisPaging.service.js').then((p) => p.sweepPageRetries());
    if (m.chat) {
      const turn = { sessionId: m.chat, messageId: null, content: m.text ?? '' };
      void import('../services/crisisPipeline.service.js').then((p) => p.runCrisisPipeline(turn, 'chat'));
    }
    if (!m.start) return;
    void sidebandManager
      .connect(m.start, m.start, 'sk-test', { model: 'gpt-live-1.2', backendModel: 'm' })
      .catch((err: unknown) => console.error(err));
  });
  // The route a browser starts a call through, for a participant who has consented.
  const express = (await import('express')).default;
  const { getActiveConsent } = await import('../utils/consent.js');
  const { default: liveSessionRoutes } = await import('../routes/public/liveSession.routes.js');
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    void getActiveConsent().then(({ version }) => {
      const session = { consentAccepted: true, consentVersion: version, userId: Number(req.headers['x-user']) };
      Object.assign(req, { session: { ...session, userRole: 'participant' } });
      next();
    }, next);
  });
  app.use(liveSessionRoutes());
  const server = app.listen(0, '127.0.0.1', () => {
    process.send?.({ port: (server.address() as net.AddressInfo).port });
  });
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});

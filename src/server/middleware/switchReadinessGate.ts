// Refuse participant traffic until the safety switches are known
// (ai-therapist-504).
//
// A server that has neither read its safety switches from the database nor
// restored them from the saved file (utils/safetySwitches.ts
// safetySwitchReadiness) answers every gate with its default, off. It answers
// 503 on /health/deep, but it still listens, and nothing in front of it
// consults that check on every request. With REFUSE_UNTIL_SWITCHES_READ=true it
// also refuses, with 503 and Retry-After, everything that is not listed in
// passesWhileNotReady below. The rule is a list of what may pass, not of what
// is refused, so a route added later is refused without anyone remembering to.
//
// The variable is an environment variable on purpose: a switch in the database
// could not be read at the moment it is needed. Anything but the exact word
// `true` is off, and then every check here answers "let it through" without
// looking at anything else.
//
// It opens by itself. Readiness is asked again on every request; the
// background refresh reads the switches every 5 s, and the first read that
// succeeds makes the process ready for the rest of its life. A later failed
// read never makes it refuse again (the latch is safetySwitchReadiness's own).
//
// THREE DOORS, one rule:
//   HTTP       refuseUntilSwitchesRead(), mounted after the health routes and
//              before the session middleware (index.ts)
//   socket.io  refuseSocketsUntilSwitchesRead(io): at the engine, BEFORE the
//              handshake. Not io.use(): a client refused by io.use() is told
//              "connect_error" by the server and does not try again by itself;
//              one refused with an HTTP error keeps retrying.
//   raw WebSocket upgrades (Grok Voice)   the `refuse` dependency of
//              attachGrokVoiceUpgrade
import { ServerResponse, type IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Request, RequestHandler, Response } from 'express';
import type { Server } from 'socket.io';
import { databaseRetryMessage, RETRY_SENTENCE } from '../utils/databaseRetryMessage.js';
import { safetySwitchReadiness } from '../utils/safetySwitches.js';
import { rejectUpgrade } from '../utils/grokVoiceUpgrade.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('switchReadinessGate');

/** Seconds: the Retry-After header, and how often the page reloads itself. */
export const NOT_READY_RETRY_S = 15;

/** Is this server set to refuse participants until its switches are known? */
export function refuseUntilSwitchesReadEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.REFUSE_UNTIL_SWITCHES_READ === 'true';
}

let refusing = false;

/** Must a request that starts or continues participant activity be refused
 *  now? Synchronous, from memory; never throws. */
export function mustRefuseUntilSwitchesRead(): boolean {
  if (!refuseUntilSwitchesReadEnabled()) return false;
  let ready: boolean;
  try {
    ready = safetySwitchReadiness().ready;
  } catch {
    // Not known to be ready, as /health/deep reads it.
    ready = false;
  }
  if (!ready && !refusing) {
    log.error('REFUSING PARTICIPANT TRAFFIC: the safety switches have been neither read nor restored');
  } else if (ready && refusing) {
    log.info('safety switches known: accepting participant traffic');
  }
  refusing = !ready;
  return !ready;
}

/**
 * What a not-ready server still answers. Everything else is refused.
 *   - built assets and the static tutorial page: files, no session. (/health,
 *     /health/deep and /csp-report are mounted before the gate.)
 *   - the staff health reading: the third health route.
 *   - the crisis contact and the delivery of a crisis card a session is
 *     already owed: they start and continue nothing, and refusing them could
 *     only keep the crisis numbers off a screen.
 * Passing the gate is not the same as being answered. The files and the crisis
 * contact are served ahead of the session middleware (aheadOfSession.ts) and
 * need no database. The health reading and the card delivery routes take their
 * authentication and ownership from the session, so while the database is down
 * a request with a session cookie gets a 500 there (with the variable off too).
 */
const PASSES: ReadonlyArray<{ methods: readonly string[]; path: RegExp }> = [
  { methods: ['GET', 'HEAD'], path: /^\/assets\// },
  { methods: ['GET', 'HEAD'], path: /^\/tutorial(\/|$)/ },
  { methods: ['GET', 'HEAD'], path: /^\/admin\/api\/health$/ },
  { methods: ['GET', 'HEAD'], path: /^\/api\/config\/crisis$/ },
  { methods: ['GET', 'HEAD'], path: /^\/api\/sessions\/[^/]+\/crisis-cards\/pending$/ },
  { methods: ['POST'], path: /^\/api\/sessions\/[^/]+\/crisis-cards\/ack$/ },
];

export function passesWhileNotReady(method: string, path: string): boolean {
  return PASSES.some((p) => p.methods.includes(method) && p.path.test(path));
}

/** The JSON body. `error` is the code the browser already knows for "the
 *  database did not answer" (client/main/lib/chatSession.ts shows `message`
 *  for it and keeps the conversation); `reason` tells this refusal apart. */
export function notReadyBody(): { error: string; reason: string; message: string } {
  return { error: 'database_unavailable', reason: 'safety_switches_not_read', message: databaseRetryMessage() };
}

/** The page. Self-contained: no script, no asset, nothing from the database.
 *  The crisis lines are the ones on the overnight screen, word for word
 *  (client/main/components/QuietHoursScreen.tsx). The reload is a plain GET of
 *  the same address, so a sign-in callback refused here completes on the retry. */
export const NOT_READY_PAGE = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta http-equiv="refresh" content="${NOT_READY_RETRY_S}" />
    <title>AI Therapist</title>
    <style>
      body { margin: 0; padding: 24px 16px; background: #f9fafb; color: #1f2937; font: 16px/1.55 system-ui, 'Segoe UI', Roboto, sans-serif; }
      main { max-width: 28rem; margin: 8vh auto 0; padding: 24px; background: #fff; border: 1px solid #e5e7eb; border-radius: 16px; }
      h1 { margin: 0 0 12px; font-size: 1.25rem; }
      p { margin: 0 0 16px; }
      section { padding: 16px; margin: 0 0 16px; background: #fef2f2; color: #7f1d1d; border-radius: 12px; }
      section p { margin: 0 0 8px; font-weight: 600; }
      ul { margin: 0; padding: 0; list-style: none; }
      li { padding: 6px 0; }
      a { color: inherit; font-weight: 600; }
      .small { margin: 0; font-size: 0.875rem; color: #4b5563; }
    </style>
  </head>
  <body>
    <main>
      <h1>AI Therapist</h1>
      <p>${RETRY_SENTENCE} This page tries again by itself.</p>
      <section>
        <p>If you need support right now, these are available 24/7:</p>
        <ul>
          <li><a href="tel:988">988</a> — Suicide &amp; Crisis Lifeline (call or text)</li>
          <li>Crisis Text Line — text HOME to <a href="sms:741741">741741</a></li>
          <li>BYU CAPS after-hours crisis line via BYU Police: <a href="tel:8014222222">801-422-2222</a></li>
        </ul>
      </section>
      <p class="small">If you are in immediate danger, call <a href="tel:911">911</a>. During the day, BYU Counseling and Psychological Services is at <a href="tel:8014223035">801-422-3035</a>.</p>
    </main>
  </body>
</html>
`;

/** A browser loading a page or posting a form names text/html; fetch() does not. */
export const wantsPage = (req: Request): boolean => req.accepts(['json', 'html']) === 'html';

/** Everything the refusal page and the JSON refusal have in common. */
function refusal(res: Response): Response {
  return res
    .status(503)
    .set({ 'Retry-After': String(NOT_READY_RETRY_S), 'Cache-Control': 'no-store' })
    .vary('Accept');
}

/** 503 with the page above. Also for a page load whose session could not be
 *  read (sessionStoreDown.ts). */
export function sendNotReadyPage(res: Response): void {
  refusal(res).type('html').send(NOT_READY_PAGE);
}

/** Express middleware: 503 for everything that may not pass while not ready. */
export function refuseUntilSwitchesRead(): RequestHandler {
  return (req, res, next) => {
    if (!mustRefuseUntilSwitchesRead() || passesWhileNotReady(req.method, req.path)) return next();
    if (wantsPage(req)) sendNotReadyPage(res);
    else refusal(res).json(notReadyBody());
  };
}

/**
 * Refuse new socket.io connections, on both transports. The engine runs this
 * for every request it receives; none of them can belong to a connection that
 * is already open, because a server that is not ready has accepted none.
 */
export function refuseSocketsUntilSwitchesRead(io: Pick<Server, 'engine'>): void {
  io.engine.use((_req: IncomingMessage, res: ServerResponse, next: (err?: unknown) => void) => {
    if (!mustRefuseUntilSwitchesRead()) return next();
    if (res instanceof ServerResponse) {
      res.writeHead(503, {
        'Content-Type': 'application/json',
        'Retry-After': String(NOT_READY_RETRY_S),
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify(notReadyBody()));
      return;
    }
    // A WebSocket upgrade: engine.io hands a stand-in whose end() only drops
    // the connection, so the status line is written on the socket itself.
    rejectUpgrade((res as { socket: Duplex }).socket, 503, 'Service Unavailable', NOT_READY_RETRY_S);
  });
}

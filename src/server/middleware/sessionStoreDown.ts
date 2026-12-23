// A page load while the session store cannot be read (ai-therapist-506).
//
// The session middleware reads Postgres for every request that carries a
// session cookie. When that read fails the request ends in the error handler,
// and a person loading a page was shown {"error":"Internal server error"}. A
// page load now gets the page the switch gate already uses
// (switchReadinessGate.ts): the crisis lines, and a reload of the same address
// every 15 s.
//
// WHICH FAILURES. Exactly those the store reported for a read of a session,
// marked where they happen (markSessionReadFailures). An error from anything
// else, a query in a route included, is not marked and stays a 500.
//
// WHICH REQUESTS. GET and HEAD that prefer HTML over JSON. fetch(), API
// clients and form posts keep the error handler's answer.
//
// THE RELOAD IS SAFE for an address that carries a one-time code (a sign-in
// callback, a join link): the failure is in front of every route, so the code
// has not been used yet, and the reload that gets through uses it once. No
// cookie is set or cleared here, so the session is there again when the
// database is.
//
// STAFF PAGES (/admin) keep the error handler's answer. The links staff are
// sent carry their target in the fragment (/admin#session=...), and a browser
// does not reload an address that has a fragment when a page asks for a
// refresh: it treats it as a jump within the page (seen in Chromium). Staff
// would wait on a page that says it tries again and does not. The server
// never sees the fragment, so it cannot tell those loads apart.
import type { ErrorRequestHandler } from 'express';
import type { Store } from 'express-session';
import { logUnhandledError } from './errorHandler.js';
import { sendNotReadyPage, wantsPage } from './switchReadinessGate.js';

const readFailures = new WeakSet<object>();

/** Remember every error this store reports for a read. Changes nothing else. */
export function markSessionReadFailures<S extends Store>(store: S): S {
  const get = store.get.bind(store);
  store.get = (sid, callback) =>
    get(sid, (err: unknown, session) => {
      if (err && typeof err === 'object') readFailures.add(err);
      callback(err, session);
    });
  return store;
}

/** Mounted right after the session middleware: anything it does not answer
 *  goes on to the error handler as before. */
export const sessionStoreDownPage: ErrorRequestHandler = (err, req, res, next) => {
  const unread = typeof err === 'object' && err !== null && readFailures.has(err);
  const pageLoad = (req.method === 'GET' || req.method === 'HEAD') && wantsPage(req);
  const staffPage = /^\/admin(\/|$)/i.test(req.path);
  if (!unread || !pageLoad || staffPage || res.headersSent) return next(err);
  logUnhandledError(err, req);
  sendNotReadyPage(res);
};

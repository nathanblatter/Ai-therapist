// What is answered before the session middleware (ai-therapist-506).
//
// The session middleware reads Postgres for every request that carries a
// session cookie, and answers 500 when it cannot. The built assets, the
// tutorial and the crisis contact use nothing from the session, so they are
// served ahead of it: a browser that is signed in still gets them while the
// database is down.
//
// They answer the same as they did behind it. The one thing between the
// session and these routes that reads the session is the US-only gate
// (middleware/ipFilter.ts), which lets staff in from any address. So a request
// is answered here only when the gate would let it through whoever sent it;
// any other request goes on through the session, the gate and the ordinary
// route, exactly as before.
//
// Skipping the session also skips extending its expiry in user_sessions. That
// signs nobody out early: the browser drops its cookie 24 hours after it was
// last SET, extending the row never re-sent the cookie, and the row is written
// whenever the cookie is set, so the row never expires before the cookie.
//
// Only what is listed here. A route that reads req.session must never be
// added: the admin health reading and the crisis card delivery routes take
// their authentication and ownership from it and stay behind it.
import express, { type Router } from 'express';
import { crisisContactHandler } from '../routes/public/config.routes.js';
import { passesUsGateWithoutSession } from './ipFilter.js';

const STATIC_PATH = /^\/(assets|tutorial)(\/|$)/;

/** `files`: the static router (staticFiles.ts), or null in development, where
 *  Vite serves them. */
export function aheadOfSession(files: Router | null): Router {
  const router = express.Router();
  router.use((req, _res, next) => (passesUsGateWithoutSession(req) ? next() : next('router')));
  router.get('/api/config/crisis', crisisContactHandler);
  if (files) router.use((req, res, next) => (STATIC_PATH.test(req.path) ? files(req, res, next) : next()));
  return router;
}

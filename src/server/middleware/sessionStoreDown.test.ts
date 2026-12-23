// Which failures become the retry page (ai-therapist-506). The page itself, in
// a real server process, is in readiness.process.test.ts; an outage that ends
// is in sessionStoreDown.live.test.ts.
import express, { type ErrorRequestHandler } from 'express';
import session, { MemoryStore } from 'express-session';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../config/db.js', () => ({ pool: { query: vi.fn(), on: vi.fn() } }));
const { markSessionReadFailures, sessionStoreDownPage } = await import('./sessionStoreDown.js');

const refused = () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });

let readFails = false;
class Store extends MemoryStore {
  get: MemoryStore['get'] = (sid, callback) => (readFails ? callback(refused()) : super.get(sid, callback));
}

const app = express();
app.use(session({ store: markSessionReadFailures(new Store()), secret: 's', resave: false, saveUninitialized: true }));
app.use(sessionStoreDownPage);
app.get('/ok', (req, res) => void res.send(req.sessionID));
app.get('/route-fails', () => {
  throw refused();
});
const last: ErrorRequestHandler = (_err, _req, res, _next) => void res.status(500).json({ error: 'last' });
app.use(last);

let cookie: string;
const page = (p: string) => request(app).get(p).set('Cookie', cookie).set('Accept', 'text/html');

beforeEach(async () => {
  readFails = false;
  cookie = (await request(app).get('/ok')).headers['set-cookie'][0].split(';')[0];
});

describe('sessionStoreDownPage', () => {
  it('answers only while the session cannot be read, and the session is there afterwards', async () => {
    const before = await page('/ok');
    expect(before.status).toBe(200);
    readFails = true;
    expect((await page('/ok')).status).toBe(503);
    readFails = false;
    expect((await page('/ok')).text).toBe(before.text);
  });

  it('the same database error from a route, with the session read, stays a 500', async () => {
    const res = await page('/route-fails');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'last' });
  });
});

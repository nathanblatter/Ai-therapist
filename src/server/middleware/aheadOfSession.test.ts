// What is served ahead of the session middleware, and that nothing else is
// (ai-therapist-506). The database-down case in a real server process is in
// readiness.process.test.ts.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CRISIS_CONTACT } from '../../shared/openingPrompt.js';

const query = vi.hoisted(() => vi.fn());
vi.mock('../config/db.js', () => ({ pool: { query, on: vi.fn() } }));

const { aheadOfSession } = await import('./aheadOfSession.js');
const { staticFiles } = await import('./staticFiles.js');
const { invalidateConfigCache } = await import('../utils/sessionHelpers.js');

let root: string;
const CONFIGURED = { hotline: 'Example Line', phone: '555-0100', text: 'HI to 55501', enabled: true };
const rows = { rows: [{ config_key: 'crisis_contact', config_value: CONFIGURED }] };

/** 418 = the request went on to the session middleware. */
function app() {
  const a = express();
  a.set('trust proxy', 1);
  a.use(aheadOfSession(staticFiles(root)));
  a.use((_req, res) => void res.sendStatus(418));
  return a;
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ahead-of-session-'));
  const write = (file: string, body: string) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), body);
  };
  write('dist/client/index.html', 'raw shell');
  write('dist/client/assets/index-AbCd1234.js', 'main');
  write('dist/admin-client/assets/admin-AbCd1234.js', 'admin');
  write('public/tutorial/index.html', 'tutorial');
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
  query.mockReset().mockResolvedValue(rows);
  invalidateConfigCache();
});

describe('aheadOfSession', () => {
  it('serves the built assets and the tutorial with their cache headers', async () => {
    for (const [file, body] of [
      ['/assets/index-AbCd1234.js', 'main'],
      ['/assets/admin-AbCd1234.js', 'admin'],
    ]) {
      const res = await request(app()).get(file);
      expect(res.status, file).toBe(200);
      expect(res.text ?? res.body.toString(), file).toBe(body);
      expect(res.headers['cache-control'], file).toBe('public, max-age=31536000, immutable');
    }
    const tutorial = await request(app()).get('/tutorial/');
    expect(tutorial.text).toBe('tutorial');
    expect(tutorial.headers['cache-control']).toBe('no-store, must-revalidate');
  });

  it('leaves everything else to the session middleware', async () => {
    for (const p of [
      '/',
      '/index.html',
      '/assets/missing.js',
      '/admin',
      '/admin/api/health',
      '/api/config/features',
      '/api/config/quiet-hours',
      '/api/sessions/s1/crisis-cards/pending',
    ]) {
      expect((await request(app()).get(p)).status, p).toBe(418);
    }
    expect((await request(app()).post('/api/sessions/s1/crisis-cards/ack')).status).toBe(418);
    expect((await request(app()).post('/api/config/crisis')).status).toBe(418);
  });

  it('from an address the US-only gate checks: only what that gate never checks', async () => {
    const abroad = (p: string) => request(app()).get(p).set('X-Forwarded-For', '81.2.69.142');
    expect((await abroad('/api/config/crisis')).status).toBe(418);
    expect((await abroad('/tutorial/')).status).toBe(418);
    expect((await abroad('/assets/index-AbCd1234.js')).status).toBe(200);
  });
});

describe('GET /api/config/crisis when the config cannot be read', () => {
  const crisis = async () => (await request(app()).get('/api/config/crisis')).body;

  it('serves the configured contact, and keeps serving it once the cache is stale and the read fails', async () => {
    expect(await crisis()).toEqual(CONFIGURED);
    query.mockRejectedValue(new Error('connect ECONNREFUSED'));
    const later = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 24 * 60 * 60_000);
    try {
      expect(await crisis()).toEqual(CONFIGURED);
      // It did try, so this is not the ten-minute cache.
      expect(query.mock.calls.filter(([sql]) => /FROM system_config$/.test(String(sql))).length).toBeGreaterThan(1);
    } finally {
      later.mockRestore();
    }
  });

  it('serves the built-in default when nothing was ever read', async () => {
    query.mockRejectedValue(new Error('connect ECONNREFUSED'));
    expect(await crisis()).toEqual(DEFAULT_CRISIS_CONTACT);
  });

  it.each([[{}], [[]], ['988'], [{ hotline: 'Example Line', phone: ' ' }], [{ hotline: 'Example Line' }]])(
    'serves the built-in default when what is stored is not a contact: %j',
    async (stored) => {
      query.mockResolvedValue({ rows: [{ config_key: 'crisis_contact', config_value: stored }] });
      expect(await crisis()).toEqual(DEFAULT_CRISIS_CONTACT);
      // And from the copy it keeps once the database is down.
      query.mockRejectedValue(new Error('connect ECONNREFUSED'));
      const later = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 24 * 60 * 60_000);
      try {
        expect(await crisis()).toEqual(DEFAULT_CRISIS_CONTACT);
      } finally {
        later.mockRestore();
      }
    },
  );

  it.each([
    ['a blank name', { hotline: '', phone: '801-555-0100' }, { hotline: 'Crisis Resources', phone: '801-555-0100' }],
    [
      'no name',
      { phone: '801-555-0100', enabled: true },
      { hotline: 'Crisis Resources', phone: '801-555-0100', enabled: true },
    ],
    ['a number', { hotline: 'Example Line', phone: 8015550100 }, { hotline: 'Example Line', phone: '8015550100' }],
    ['988 without a name', { hotline: '', phone: '988' }, { hotline: DEFAULT_CRISIS_CONTACT.hotline, phone: '988' }],
  ])('keeps the stored phone: %s', async (_case, stored, served) => {
    query.mockResolvedValue({ rows: [{ config_key: 'crisis_contact', config_value: stored }] });
    expect(await crisis()).toEqual(served);
  });

  it('does not wait for a read that never finishes', async () => {
    query.mockReturnValue(new Promise(() => undefined));
    // Without the limit this never answers and the test times out.
    expect(await crisis()).toEqual(DEFAULT_CRISIS_CONTACT);
  });
});

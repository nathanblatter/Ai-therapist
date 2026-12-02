import { afterEach, describe, it, expect, vi } from 'vitest';
import type { Request, Response } from 'express';

// Uses the real geoip-lite data files (no mock) so a dependency bump that
// changes the lookup API, the bundled data or IPv4-mapped IPv6 handling is
// caught here rather than on stage.
import { restrictParticipantsToUs } from './ipFilter.js';
import { setRelayListForTest } from '../services/privateRelay.service.js';

function mockReq(
  ip: string | undefined,
  opts: { path?: string; userRole?: string; accept?: string; method?: string } = {},
): Request {
  return {
    ip,
    method: opts.method ?? 'GET',
    headers: opts.accept ? { accept: opts.accept } : {},
    path: opts.path ?? '/api/chat',
    socket: { remoteAddress: undefined },
    session: opts.userRole ? { userRole: opts.userRole } : {},
  } as unknown as Request;
}

function mockRes() {
  const res: Partial<Response> = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  res.type = vi.fn().mockReturnValue(res);
  res.send = vi.fn().mockReturnValue(res);
  return res as Response;
}

function run(req: Request) {
  const res = mockRes();
  const next = vi.fn();
  restrictParticipantsToUs(req, res, next);
  return { res, next };
}

describe('restrictParticipantsToUs', () => {
  it.each([
    ['US IPv4', '8.8.8.8'],
    ['US IPv4-mapped IPv6', '::ffff:8.8.8.8'],
    ['US IPv6', '2001:4860:4860::8888'],
    ['loopback IPv4', '127.0.0.1'],
    ['loopback IPv6', '::1'],
  ])('allows a participant from %s', (_label, ip) => {
    const { res, next } = run(mockReq(ip));
    expect(next).toHaveBeenCalledOnce();
    expect(res.status).not.toHaveBeenCalled();
  });

  it.each([
    ['GB IPv4', '81.2.69.142'],
    ['JP IPv4', '133.242.0.3'],
    ['private (unresolvable) IPv4', '10.0.0.1'],
    ['malformed address', 'not-an-ip'],
  ])('blocks a participant from %s with 403', (_label, ip) => {
    const { res, next } = run(mockReq(ip));
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'Access Restricted' }));
  });

  // ai-therapist-325: the caseworker role was missing, so a caseworker abroad
  // got 403 on /api/auth/status and the admin app never loaded.
  it.each(['therapist', 'researcher', 'caseworker'])('lets a %s through from outside the US', (userRole) => {
    for (const path of ['/api/auth/status', '/api/admin/messaging/inbox']) {
      const { res, next } = run(mockReq('81.2.69.142', { userRole, path }));
      expect(next).toHaveBeenCalledOnce();
      expect(res.status).not.toHaveBeenCalled();
    }
  });

  it.each(['participant', 'demo'])('still blocks a signed-in %s from outside the US', (userRole) => {
    const { res, next } = run(mockReq('81.2.69.142', { userRole, path: '/api/auth/status' }));
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('skips the check for admin, login and static asset paths', () => {
    for (const path of ['/admin/dashboard', '/api/auth/login', '/api/auth/logout', '/assets/app.js']) {
      expect(run(mockReq('81.2.69.142', { path })).next).toHaveBeenCalledOnce();
    }
  });

  // ai-therapist-421: a researcher in California whose relay address the
  // database places in Sweden got 403 on /login, the page the 403 points
  // staff to. 146.75.154.193 is that address.
  it.each([
    '/login',
    '/api/auth/squawk/config',
    '/api/auth/squawk/start',
    '/api/auth/squawk/callback',
    '/api/auth/squawk/password',
    '/api/auth/squawk/passkey/begin',
    '/api/auth/cognito/config',
    '/api/auth/cognito/start',
    '/api/auth/cognito/callback',
  ])('lets a signed-out visitor outside the US reach the sign-in path %s', (path) => {
    const { res, next } = run(mockReq('146.75.154.193', { path }));
    expect(next).toHaveBeenCalledOnce();
    expect(res.status).not.toHaveBeenCalled();
  });

  it.each(['/', '/login/extra', '/loginx', '/api/auth/status', '/api/auth/squawk', '/api/consent/status'])(
    'does not widen the exemption to %s',
    (path) => {
      const { res, next } = run(mockReq('146.75.154.193', { path }));
      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(403);
    },
  );

  // ai-therapist-421, second half: the same researcher, signed out, was
  // refused on prod from 146.75.203.77. Apple lists that range as a Phoenix
  // relay address; the location database says Sweden.
  describe('iCloud Private Relay addresses', () => {
    const RELAY_LIST = [
      '146.75.203.0/24,US,US-AZ,PHOENIX,',
      '172.224.226.0/27,GB,GB-EN,London,',
      // A range the location database calls US but Apple assigns to Germany.
      '8.8.8.0/24,DE,DE-BE,Berlin,',
      '2a02:26f7:b000:4000::/64,US,US-AK,Anchorage,',
      '2a02:26f7:c000:4000::/64,DE,DE-BE,Berlin,',
    ].join('\n');

    afterEach(() => setRelayListForTest(null));

    it('refuses a US relay address while no list is loaded (location database only)', () => {
      const { res, next } = run(mockReq('146.75.203.77'));
      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(403);
    });

    it.each(['146.75.203.77', '::ffff:146.75.203.77', '2a02:26f7:b000:4000::12'])(
      'allows %s, which Apple assigns to a user in the US',
      (ip) => {
        setRelayListForTest(RELAY_LIST);
        const { res, next } = run(mockReq(ip));
        expect(next).toHaveBeenCalledOnce();
        expect(res.status).not.toHaveBeenCalled();
      },
    );

    it.each(['172.224.226.5', '8.8.8.8', '2a02:26f7:c000:4000::12'])(
      'refuses %s, which Apple assigns to a user outside the US',
      (ip) => {
        setRelayListForTest(RELAY_LIST);
        const { res, next } = run(mockReq(ip));
        expect(next).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(403);
      },
    );

    it('still uses the location database for addresses outside the relay list', () => {
      setRelayListForTest(RELAY_LIST);
      expect(run(mockReq('81.2.69.142')).next).not.toHaveBeenCalled();
      expect(run(mockReq('2001:4860:4860::8888')).next).toHaveBeenCalledOnce();
      // One address past the end of the US relay range.
      expect(run(mockReq('146.75.204.0')).next).not.toHaveBeenCalled();
    });
  });

  describe('what a refused visitor is shown', () => {
    const HTML = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';

    it.each(['/', '/profile', '/tutorial/'])('gives a browser opening %s a page with the staff sign-in', (path) => {
      const { res } = run(mockReq('81.2.69.142', { path, accept: HTML }));
      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.type).toHaveBeenCalledWith('html');
      const page = vi.mocked(res.send).mock.calls[0]![0] as string;
      expect(page).toContain('only available in the United States');
      expect(page).toContain('iCloud Private Relay');
      expect(page).toContain('href="/login"');
      expect(res.json).not.toHaveBeenCalled();
    });

    it.each([
      ['an API route asked for as a page', { path: '/api/auth/status', accept: HTML }],
      ['a script calling a page route', { path: '/', accept: '*/*' }],
      ['a request with no Accept header', { path: '/' }],
      ['a form post', { path: '/', accept: HTML, method: 'POST' }],
    ])('keeps the JSON body for %s', (_label, opts) => {
      const { res } = run(mockReq('81.2.69.142', opts));
      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'Access Restricted' }));
      expect(res.send).not.toHaveBeenCalled();
    });
  });
});

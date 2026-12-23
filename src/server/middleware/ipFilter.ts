// IP Geolocation filtering middleware
// Restricts participants to US-based access only
// Allows study staff (therapist, researcher, caseworker) to access from anywhere

import geoip from 'geoip-lite';
import type { Request, Response, NextFunction } from 'express';
import { canAccessAdmin } from './auth.js';
import { relayAddressIsUs } from '../services/privateRelay.service.js';

/**
 * Get client IP address from request.
 * Uses req.ip, which honours `trust proxy` (set to 1 for the Cloudflare
 * tunnel). Never read x-forwarded-for directly: its first hop is
 * client-supplied, so trusting it lets anyone spoof a US IP.
 */
function getClientIp(req: Request): string | undefined {
  return req.ip ?? req.socket.remoteAddress ?? undefined;
}

/**
 * Check if IP address is from the United States
 * @param {string} ip - IP address to check
 * @returns {boolean} - True if US-based, false otherwise
 */
function isUsBasedIp(ip: string | undefined): boolean {
  // Handle localhost/development IPs
  if (!ip || ip === '::1' || ip === '127.0.0.1' || ip.startsWith('::ffff:127.0.0.1')) {
    // In development, allow localhost
    return true;
  }

  // An iCloud Private Relay address: Apple's own list says which country its
  // user is in, and the location database is often wrong about these.
  const relayIsUs = relayAddressIsUs(ip);
  if (relayIsUs !== undefined) {
    return relayIsUs;
  }

  // Look up IP geolocation
  const geo = geoip.lookup(ip);

  if (!geo) {
    // If we can't determine location, deny for security
    return false;
  }

  // Check if country code is US
  return geo.country === 'US';
}

const RESTRICTED_MESSAGE =
  'This service is only available to users within the United States. If you are in the United States, turn off any VPN or privacy relay (such as iCloud Private Relay) for this site and reload. If you are study staff, please log in to access from any location.';

// Shown to a browser the gate refuses. Self-contained (no script, no asset
// requests): everything else on this origin is refused to this visitor too.
// The sign-in link is the override for study staff: /login and the sign-in
// routes are exempt above, and a staff session is exempt everywhere. /login
// signs in through whichever provider the environment uses, so on stage this
// is Squawk (including the owner passkey) and on prod it is Cognito.
const RESTRICTED_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Not available in your location</title>
<style>
:root{--bg:#f4f6f8;--card:#fff;--line:#dde2e8;--text:#1b2430;--muted:#56616f;--accent:#1f4fbf;--accent-text:#fff}
@media (prefers-color-scheme:dark){:root{--bg:#12161c;--card:#1b212a;--line:#2c3540;--text:#e8ecf1;--muted:#a3adb9;--accent:#7ea6ff;--accent-text:#0e1420}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:1.5rem;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;background:var(--bg);color:var(--text);line-height:1.55}
main{width:100%;max-width:33rem;padding:2.25rem;background:var(--card);border:1px solid var(--line);border-radius:14px}
svg{display:block;margin-bottom:1.25rem;color:var(--muted)}
h1{font-size:1.4rem;line-height:1.3;margin:0 0 .75rem}
p{margin:0 0 1rem;color:var(--muted)}
h2{font-size:1rem;margin:1.5rem 0 .5rem}
ol{margin:0 0 1rem;padding-left:1.25rem;color:var(--muted)}
li{margin-bottom:.35rem}
.staff{margin-top:1.75rem;padding-top:1.5rem;border-top:1px solid var(--line)}
.staff p{margin-bottom:.9rem}
a.button{display:inline-block;padding:.6rem 1.1rem;border-radius:8px;background:var(--accent);color:var(--accent-text);font-weight:600;text-decoration:none}
a.button:focus-visible{outline:3px solid var(--text);outline-offset:2px}
</style>
</head>
<body>
<main>
<svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg>
<h1>This study is only available in the United States</h1>
<p>Your connection appears to be coming from outside the United States, so we could not open this page.</p>
<h2>If you are in the United States</h2>
<p>A VPN or a privacy service may be hiding your location.</p>
<ol>
<li>Turn off any VPN for this site.</li>
<li>On an iPhone, iPad or Mac using Safari, turn off iCloud Private Relay for this site.</li>
<li>Reload this page.</li>
</ol>
<div class="staff">
<p>Study staff can sign in from any location.</p>
<a class="button" href="/login">Staff sign in</a>
</div>
</main>
</body>
</html>`;

/** A browser navigating to a page, as opposed to a script calling the API. */
function wantsPage(req: Request): boolean {
  if (req.method !== 'GET' || req.path.startsWith('/api/')) return false;
  const accept = req.headers?.accept;
  return typeof accept === 'string' && accept.includes('text/html');
}

const SIGN_IN_PATHS = new Set(['/login', '/api/auth/login', '/api/auth/logout']);
const SIGN_IN_PREFIXES = ['/api/auth/squawk/', '/api/auth/cognito/'];

function isSignInPath(path: string): boolean {
  return SIGN_IN_PATHS.has(path) || SIGN_IN_PREFIXES.some((prefix) => path.startsWith(prefix));
}

/** Paths this gate does not check, whoever asks. */
function isExemptPath(path: string): boolean {
  // Admin routes: staff roles handle their own auth.
  if (path.startsWith('/admin')) return true;
  // The sign-in page and the sign-in routes, so staff abroad can log in
  // (their role then exempts them below). The page and both providers' routes
  // have to be here, not only the legacy password route: /admin sends a
  // signed-out browser to /login, and the page signs in through
  // /api/auth/squawk/* or /api/auth/cognito/*. Until 2026-11-28 those were
  // refused, so the 403 told staff to log in on a page it also refused
  // (ai-therapist-421). Signing in grants a participant nothing here: every
  // other route still checks their address.
  if (isSignInPath(path)) return true;
  // Static assets.
  return path.startsWith('/assets') || path.startsWith('/dist');
}

/**
 * Would restrictParticipantsToUs let this request through whoever sent it? For
 * what is served before the session is known (middleware/aheadOfSession.ts).
 * False means the answer depends on the role, never that it is refused.
 */
export function passesUsGateWithoutSession(req: Request): boolean {
  return isExemptPath(req.path) || isUsBasedIp(getClientIp(req));
}

/**
 * Middleware to restrict participant access to US-based IPs only.
 * Staff roles (canAccessAdmin: therapist, researcher, caseworker) can access
 * from anywhere: the admin app calls routes outside /admin on load
 * (/api/auth/status, /api/admin/messaging/inbox), so a staff role missing
 * here is locked out of it abroad. Demo accounts are not staff and stay
 * restricted like participants.
 */
export function restrictParticipantsToUs(req: Request, res: Response, next: NextFunction): Response | void {
  if (isExemptPath(req.path)) return next();

  const clientIp = getClientIp(req);
  const userRole = req.session?.userRole;

  // If user is authenticated as study staff, allow from anywhere
  if (userRole && canAccessAdmin(userRole)) {
    return next();
  }

  // For participants (or unauthenticated users), check if IP is US-based
  if (!isUsBasedIp(clientIp)) {
    // A person opening a page gets a page; API callers keep the JSON body.
    if (wantsPage(req)) {
      return res.status(403).type('html').send(RESTRICTED_PAGE);
    }
    return res.status(403).json({
      error: 'Access Restricted',
      message: RESTRICTED_MESSAGE,
    });
  }

  // IP is US-based, allow access
  next();
}

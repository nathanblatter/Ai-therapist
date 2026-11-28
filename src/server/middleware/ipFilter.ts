// IP Geolocation filtering middleware
// Restricts participants to US-based access only
// Allows study staff (therapist, researcher, caseworker) to access from anywhere

import geoip from 'geoip-lite';
import type { Request, Response, NextFunction } from 'express';
import { canAccessAdmin } from './auth.js';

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

  // Look up IP geolocation
  const geo = geoip.lookup(ip);

  if (!geo) {
    // If we can't determine location, deny for security
    return false;
  }

  // Check if country code is US
  return geo.country === 'US';
}

const SIGN_IN_PATHS = new Set(['/login', '/api/auth/login', '/api/auth/logout']);
const SIGN_IN_PREFIXES = ['/api/auth/squawk/', '/api/auth/cognito/'];

function isSignInPath(path: string): boolean {
  return SIGN_IN_PATHS.has(path) || SIGN_IN_PREFIXES.some((prefix) => path.startsWith(prefix));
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
  // Skip IP check for admin routes - staff roles handle their own auth
  if (req.path.startsWith('/admin')) {
    return next();
  }

  // Skip IP check for the sign-in page and the sign-in routes so staff abroad
  // can log in (their role then exempts them below). The page and both
  // providers' routes have to be here, not only the legacy password route:
  // /admin sends a signed-out browser to /login, and the page signs in
  // through /api/auth/squawk/* or /api/auth/cognito/*. Until 2026-11-28 those
  // were refused, so the 403 told staff to log in on a page it also refused
  // (ai-therapist-421). Signing in grants a participant nothing here: every
  // other route still checks their address.
  if (isSignInPath(req.path)) {
    return next();
  }

  // Skip IP check for static assets
  if (req.path.startsWith('/assets') || req.path.startsWith('/dist')) {
    return next();
  }

  const clientIp = getClientIp(req);
  const userRole = req.session?.userRole;

  // If user is authenticated as study staff, allow from anywhere
  if (userRole && canAccessAdmin(userRole)) {
    return next();
  }

  // For participants (or unauthenticated users), check if IP is US-based
  if (!isUsBasedIp(clientIp)) {
    return res.status(403).json({
      error: 'Access Restricted',
      message:
        'This service is only available to users within the United States. If you are study staff, please log in to access from any location.',
    });
  }

  // IP is US-based, allow access
  next();
}

// The production build's static files, and the order they are served in.
//
// One router, mounted twice by index.ts: ahead of the session middleware for
// the requests that need no session (middleware/aheadOfSession.ts), and at the
// end of the stack, where it always was, for everything else.
import path from 'node:path';
import express, { type Response, type Router } from 'express';

// Cache policy: hashed build assets are content-addressed, so cache them
// forever (immutable); HTML must never be cached or browsers keep loading a
// stale bundle after a deploy.
function staticCache(res: Response, filePath: string): void {
  if (filePath.endsWith('.html')) {
    res.setHeader('Cache-Control', 'no-store, must-revalidate');
  } else if (/[.-][A-Za-z0-9_-]{8,}\.(js|css|woff2?|png|svg|jpe?g|gif|ico)$/.test(filePath)) {
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  } else {
    res.setHeader('Cache-Control', 'no-cache');
  }
}

/** `root` is the repository root (the directory that holds dist/ and public/). */
export function staticFiles(root: string): Router {
  const router = express.Router();

  // Serve static files from the client build directory. index: false — the
  // raw index.html must never be served directly, or requests to / bypass the
  // SSR catch-all (and its applyDemoBranding pass) entirely.
  router.use(express.static(path.join(root, 'dist/client'), { index: false, setHeaders: staticCache }));

  // Serve admin static assets (CSS, JS) - admin assets are prefixed with "admin-" so no conflicts
  router.use('/assets', express.static(path.join(root, 'dist/admin-client/assets'), { setHeaders: staticCache }));

  // Participant app tutorial (onboarding material): a self-contained static
  // page + narrated video at /tutorial. Public by design — participants need
  // it before/without logging in, and it contains no sensitive data. Serving
  // index.html here is fine (it is not the SPA shell; gotcha #6 concerns /).
  router.use(
    '/tutorial',
    express.static(path.join(root, 'public/tutorial'), { index: 'index.html', setHeaders: staticCache }),
  );

  return router;
}

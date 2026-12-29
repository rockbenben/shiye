import { serveStatic } from '@hono/node-server/serve-static';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Context, Hono } from 'hono';

// Ant Design uses inline styles. User-selected HTTP(S) service addresses,
// event streams and attachment URLs must remain usable. Executable code,
// unlike content, comes only from this app's own build.
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: http: https:",
  "connect-src 'self' http: https:",
  "font-src 'self' data:",
  "media-src 'self' data: blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-src 'none'",
  "frame-ancestors 'self'",
  "form-action 'self'",
].join('; ');

/** Mount the production SPA after API and design-preview routes. The dev server is independent. */
export function mountWebShell(app: Hono, webDist: string): void {
  // The HTML names fingerprinted assets; a stale shell could point at a removed build.
  const shell = (c: Context) =>
    c.html(readFileSync(join(webDist, 'index.html'), 'utf8'), 200, {
      'Cache-Control': 'no-store, must-revalidate',
      'Content-Security-Policy': CONTENT_SECURITY_POLICY,
    });
  // Direct and explicit index requests must precede the directory/file middleware.
  app.get('/', shell);
  app.get('/index.html', shell);
  app.use('/*', serveStatic({ root: webDist }));
  app.get('*', shell);
}

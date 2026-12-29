import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { expect, it } from 'vitest';
import { mountWebShell } from './webShell.js';

it('protects every production SPA shell without replacing assets or API responses', async () => {
  const root = mkdtempSync(join(tmpdir(), 'shiye-web-shell-'));
  try {
    writeFileSync(join(root, 'index.html'), '<html><script src="/main.js"></script></html>');
    writeFileSync(join(root, 'main.js'), 'console.log("asset");');
    const app = new Hono();
    app.all('/api/*', (c) => c.json({ error: 'not found' }, 404));
    app.get('/design-preview/*', (c) => c.text('preview missing', 404));
    mountWebShell(app, root);
    let policy: string | null = null;
    for (const path of ['/', '/index.html', '/synthetic/deep/link']) {
      const response = await app.request(path);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain('<script src="/main.js">');
      expect(response.headers.get('cache-control')).toBe('no-store, must-revalidate');
      const csp = response.headers.get('content-security-policy');
      expect(csp).toContain("script-src 'self';");
      expect(csp).toContain("style-src 'self' 'unsafe-inline';");
      expect(csp).toContain("connect-src 'self' http: https:;");
      expect(csp).toContain("img-src 'self' data: blob: http: https:;");
      if (policy !== null) expect(csp).toBe(policy);
      policy = csp;
    }
    expect(await (await app.request('/main.js')).text()).toBe('console.log("asset");');
    expect((await app.request('/api/unknown')).status).toBe(404);
    expect(await (await app.request('/api/unknown')).json()).toEqual({ error: 'not found' });
    expect((await app.request('/design-preview/missing')).status).toBe(404);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

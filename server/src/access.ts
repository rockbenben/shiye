import { timingSafeEqual } from 'node:crypto';
import type { Context, MiddlewareHandler } from 'hono';

export interface ApiAccessOptions {
  remoteAddress: (c: Context) => string | undefined;
  deviceToken?: string;
  adminToken?: string;
  instanceId?: string;
  dataRootId?: string;
}

const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const localHost = new Set(['127.0.0.1', '[::1]', 'localhost']);
const mobileOrigins = new Set(['http://localhost', 'capacitor://localhost']);
const adminPaths = new Set(['/api/settings/export', '/api/export', '/api/import', '/api/ai/test', '/api/desktop/notify-failed', '/api/worklog']);

function matches(token: string, saved?: string): boolean {
  if (!saved) return false;
  const left = Buffer.from(token);
  const right = Buffer.from(saved);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function requestAccess(c: Context, options: ApiAccessOptions) {
  const presented = c.req.header('authorization') ?? '';
  const token = presented.startsWith('Bearer ') ? presented.slice(7) : '';
  const local = loopback.has(options.remoteAddress(c) ?? '') && localHost.has(new URL(c.req.url).hostname);
  const adminToken = matches(token, options.adminToken);
  return { local, admin: local || adminToken, hasCredential: adminToken || matches(token, options.deviceToken) };
}

export function apiAccess(options: ApiAccessOptions): MiddlewareHandler {
  return async (c, next) => {
    const path = c.req.path;
    const method = c.req.method;
    if (path === '/api/health' && method === 'GET') return next();
    const origin = c.req.header('origin');
    const { admin, hasCredential } = requestAccess(c, options);
    let matchingOrigin = false;
    if (origin) {
      try {
        const parsed = new URL(origin);
        matchingOrigin = (parsed.protocol === 'http:' || parsed.protocol === 'https:')
          && parsed.host === new URL(c.req.url).host;
      } catch { /* 无法解析的来源按不受信任处理 */ }
    }
    if (origin && !matchingOrigin && (!mobileOrigins.has(origin) || !hasCredential)) {
      return c.json({ error: '请求来源不受信任' }, 403);
    }
    if (!admin && !hasCredential) return c.json({ error: '请在服务地址设置中填写配对凭据' }, 401);
    const needsAdmin = adminPaths.has(path)
      || (path === '/api/settings' && method !== 'GET')
      || (path === '/api/events' && c.req.query('client') === 'desktop');
    if (needsAdmin && !admin) return c.json({ error: '此操作需要管理员权限' }, 403);
    return next();
  };
}

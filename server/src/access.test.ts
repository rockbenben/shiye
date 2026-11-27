import { describe, expect, it } from 'vitest';
import { createApp } from './app.js';
import { Bus } from './events.js';

function appFor(address: string) {
  return createApp(new Bus(), undefined, undefined, {
    remoteAddress: () => address,
    deviceToken: 'test-device',
    adminToken: 'test-admin',
    dataRootId: 'data-root',
  });
}

describe('服务访问权限', () => {
  it('仅通过回环地址访问时才返回数据目录标识', async () => {
    const local = appFor('127.0.0.1');
    const remote = appFor('192.0.2.1');
    expect(await (await local.request('http://localhost/api/health')).json()).toMatchObject({ dataRootId: 'data-root' });
    expect(await (await remote.request('http://localhost/api/health', {
      headers: { authorization: 'Bearer test-admin' },
    })).json()).not.toHaveProperty('dataRootId');
  });

  it('健康检查可以探活, 私有接口需要配对, 配对设备可以读写任务', async () => {
    const app = appFor('192.0.2.1');
    const health = await app.request('/api/health');
    expect(await health.json()).toMatchObject({ ok: true, pairingRequired: true });
    for (const path of ['/api/tasks', '/api/events', '/api/tasks/item/attachments/file.txt']) {
      expect((await app.request(path)).status).toBe(401);
    }
    const headers = { authorization: 'Bearer test-device', origin: 'capacitor://localhost' };
    expect(await (await app.request('/api/health', { headers })).json()).not.toHaveProperty('pairingRequired');
    expect((await app.request('/api/tasks', { headers })).status).toBe(200);
    expect((await app.request('/api/tasks', {
      headers: { ...headers, 'content-type': 'application/json' },
      method: 'POST',
      body: JSON.stringify({ title: '配对后的任务' }),
    })).status).toBe(201);
  });

  it('设备凭据不能访问主机管理入口', async () => {
    const app = appFor('192.0.2.1');
    const headers = { authorization: 'Bearer test-device' };
    for (const [method, path] of [
      ['GET', '/api/settings/export'], ['GET', '/api/export'], ['PUT', '/api/settings'], ['POST', '/api/import'],
      ['POST', '/api/ai/test'], ['GET', '/api/events?client=desktop'], ['POST', '/api/desktop/notify-failed'],
    ]) {
      expect((await app.request(path, { method, headers })).status).toBe(403);
    }
    expect((await app.request('/api/settings/export', { headers: { authorization: 'Bearer test-admin' } })).status).toBe(200);
  });

  it('本机管理要求接收连接来自回环, 且浏览器请求来源可信', async () => {
    const app = appFor('127.0.0.1');
    expect((await app.request('http://localhost:30035/api/settings/export')).status).toBe(200);
    expect((await app.request('http://example.test/api/settings/export')).status).toBe(401);
    const response = await app.request('http://localhost:30035/api/expand', {
      method: 'POST', headers: { origin: 'https://example.test' },
    });
    expect(response.status).toBe(403);
  });
});

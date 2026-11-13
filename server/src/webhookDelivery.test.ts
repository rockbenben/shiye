import { describe, expect, it, vi } from 'vitest';
import { deliverWebhook, type WebhookStatus } from './webhookDelivery.js';
import { Bus } from './events.js';

const run = async (fetcher: ReturnType<typeof vi.fn>) => {
  const statuses: WebhookStatus[] = [];
  const sleep = vi.fn(async () => undefined);
  await deliverWebhook('https://example.test/hook?token=secret', { title: 'private' }, '提醒',
    (s) => statuses.push(s), fetcher as typeof fetch, sleep);
  return { statuses, sleep };
};

describe('Webhook 独立投递', () => {
  it('HTTP 500 后恢复，只重试 webhook；同一载荷和幂等标识保持稳定', async () => {
    const f = vi.fn().mockResolvedValueOnce(new Response('', { status: 500 })).mockResolvedValueOnce(new Response());
    const { statuses, sleep } = await run(f);
    expect(statuses.map((s) => s.state)).toEqual(['retrying', 'ok']);
    expect(sleep).toHaveBeenCalledWith(1000);
    expect(f).toHaveBeenCalledTimes(2);
    expect(f.mock.calls[0][1].body).toBe(f.mock.calls[1][1].body);
    expect(f.mock.calls[0][1].headers['Idempotency-Key']).toBe(f.mock.calls[1][1].headers['Idempotency-Key']);
  });
  it('401 不重试，不暴露 URL、响应体或任务内容', async () => {
    const f = vi.fn().mockResolvedValue(new Response('secret', { status: 401 }));
    const { statuses, sleep } = await run(f);
    expect(f).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(statuses[0]).toMatchObject({ state: 'failed', attempt: 1 });
    expect(statuses[0].message).toContain('HTTP 401');
    expect(JSON.stringify(statuses)).not.toMatch(/secret|private|https/);
  });
  it.each([408, 429, 503])('HTTP %s 最多尝试三次，退避一秒和三秒', async (status) => {
    const f = vi.fn().mockImplementation(async () => new Response('', { status }));
    const { statuses, sleep } = await run(f);
    expect(f).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls).toEqual([[1000], [3000]]);
    expect(statuses.at(-1)).toMatchObject({ state: 'failed', attempt: 3 });
  });
  it('网络异常也有限重试且隐藏异常中的敏感地址', async () => {
    const { statuses } = await run(vi.fn().mockRejectedValue(new Error('secret')));
    expect(statuses).toHaveLength(3);
    expect(statuses.at(-1)?.state).toBe('failed');
    expect(JSON.stringify(statuses)).not.toContain('secret');
  });
  it('未配置 webhook 不发送也不制造成功状态', async () => {
    const f = vi.fn(), report = vi.fn();
    await deliverWebhook('', {}, '提醒', report, f as typeof fetch);
    expect(f).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
  });
});

describe('Webhook 状态重放', () => {
  it('成功只清除同一投递，刷新仍可看到别的失败', () => {
    const bus = new Bus();
    const failed = { id: 'a', state: 'failed', attempt: 3, label: '提醒', message: '失败' };
    bus.emit('webhook-status', failed);
    bus.emit('webhook-status', { ...failed, id: 'b', state: 'ok' });
    const listener = vi.fn(); bus.subscribe(listener);
    expect(listener).toHaveBeenCalledWith('webhook-status', failed);
    bus.emit('webhook-status', { ...failed, state: 'ok' });
    const next = vi.fn(); bus.subscribe(next);
    expect(next).not.toHaveBeenCalled();
  });
  it('最多保留二十条，避免长期失败无限增长', () => {
    const bus = new Bus();
    for (let i = 0; i < 21; i++) bus.emit('webhook-status', { id: String(i), state: 'failed' });
    const listener = vi.fn(); bus.subscribe(listener);
    expect(listener).toHaveBeenCalledTimes(20);
    expect(listener.mock.calls[0][1].id).toBe('1');
  });
});

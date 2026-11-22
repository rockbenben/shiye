import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from './app.js';
import { analyzeWorklog, readWorklog, runWorklogSchedule, saveWorklogConfig } from './worklog.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'shiye-worklog-'));
  vi.stubEnv('USERPROFILE', dir);
  vi.stubEnv('DEVICE_CONFIG', join(dir, 'device.json'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function archive(root: string, date: string, content: unknown) {
  const file = join(root, date.slice(0, 4), date.slice(5, 7), `${date}.json`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, Buffer.isBuffer(content) ? content : JSON.stringify(content), 'utf8');
}

const commit = (repoId: string, repoName: string, hash: string, subject: string) =>
  ({ repoId, repoName, repoDir: repoId, hash, subject });

it('reads the default archive and summarizes projects across a year boundary', async () => {
  const root = join(dir, '.repo-radar', 'archive');
  archive(root, '2024-12-30', { commits: [commit('alpha', '文档', 'a1', '完善说明'), commit('beta', '界面', 'b1', '新增按钮')] });
  archive(root, '2024-12-31', { commits: [] });
  archive(root, '2025-01-01', { commits: [commit('alpha', '文档站', 'a2', '整理示例')], failed: ['其他项目'] });
  archive(root, '2025-01-02', Buffer.from([0xff]));
  const app = createApp();
  const res = await app.request('/api/worklog', { method: 'POST', body: JSON.stringify({ period: 'week', date: '2025-01-01' }) });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({
    since: '2024-12-30', until: '2025-01-05',
    days: [
      { status: 'available', count: 2 }, { status: 'available', count: 0 },
      { status: 'available', count: 1, failed: ['其他项目'] }, { status: 'invalid' },
      { status: 'missing' }, { status: 'missing' }, { status: 'missing' },
    ],
    projects: [
      { id: 'alpha', name: '文档站', commits: [{ subject: '完善说明' }, { subject: '整理示例' }] },
      { id: 'beta', commits: [{ subject: '新增按钮' }] },
    ],
  });
});

it('schedules the latest completed periods and persists each result once', async () => {
  const snapshot = join(dir, 'custom', 'snapshot.json');
  const root = join(dirname(snapshot), 'archive');
  archive(root, '2024-02-29', { commits: [commit('alpha', '文档', 'a1', '闰日提交')] });
  const config = { source: snapshot, schedule: { day: '08:00', week: '09:00', month: '10:00' } };
  saveWorklogConfig(config);
  await runWorklogSchedule(new Date(2024, 2, 1, 7, 59));
  expect(readWorklog().scheduled).toEqual({});
  await runWorklogSchedule(new Date(2024, 2, 1, 8, 15));
  expect(readWorklog().scheduled).toMatchObject({ day: { since: '2024-02-29', until: '2024-02-29' } });
  await runWorklogSchedule(new Date(2024, 2, 1, 10, 15));
  const { day, week, month } = readWorklog().scheduled;
  expect(week).toMatchObject({ since: '2024-02-19', until: '2024-02-25' });
  expect(month).toMatchObject({ since: '2024-02-01', until: '2024-02-29', projects: [{ commits: [{ subject: '闰日提交' }] }] });
  expect(month?.days).toHaveLength(29);
  expect(day?.generatedAt).toBe(new Date(2024, 2, 1, 8, 15).toISOString());
  await runWorklogSchedule(new Date(2024, 2, 1, 11));
  expect(readWorklog().scheduled).toEqual({ day, week, month });
  expect(saveWorklogConfig({ ...config, source: root }).scheduled).toEqual({ day, week, month });
  expect(saveWorklogConfig({ ...config, source: dir }).scheduled).toEqual({});
});

it('does not count future dates in the current week or month as missing', async () => {
  const today = '2024-02-07';
  const week = await analyzeWorklog(dir, 'week', today, today);
  const month = await analyzeWorklog(dir, 'month', today, today);
  expect(week).toMatchObject({ since: '2024-02-05', until: today });
  expect(week.days).toHaveLength(3);
  expect(month).toMatchObject({ since: '2024-02-01', until: today });
  expect(month.days).toHaveLength(7);
});

it('requires admin access and rejects invalid dates and archive configuration', async () => {
  const app = createApp(undefined, undefined, undefined, {
    remoteAddress: () => '192.0.2.1', deviceToken: 'device', adminToken: 'admin',
  });
  const request = (method: string, data?: unknown, token = 'admin') =>
    app.request('/api/worklog', {
      method, headers: { Authorization: `Bearer ${token}` },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
  expect((await request('GET', undefined, 'device')).status).toBe(403);
  expect((await request('POST', { period: 'day', date: '2025-02-29' })).status).toBe(400);
  const schedule = { day: '19:00', week: '', month: '' };
  expect((await request('PUT', { source: 'relative/archive', schedule })).status).toBe(400);
  expect((await request('PUT', { source: dir, schedule: { ...schedule, day: '24:00' } })).status).toBe(400);
  expect((await request('PUT', { source: dir, schedule })).status).toBe(200);
  expect(await (await request('GET')).json()).toMatchObject({ config: { source: dir, schedule } });
});

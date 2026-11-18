import { cpSync, mkdtempDisposableSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createApp } from './app.js';
import { saveAttachment } from './attachments.js';
import { ensureDataFiles, newTask, readInbox, readInsights, readProposals, readSettings, readTasks, readTrash, writeInbox, writeInsights, writeProposals, writeSettings, writeTasks, writeTrash } from './store.js';

it('能从隔离的文件快照恢复来源、已忽略记录、垃圾箱、附件和设备设置', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'shiye-restore-'));
  const data = join(root.path, 'data');
  const config = join(root.path, 'device.json');
  const restored = join(root.path, 'restored');
  const at = '2026-11-18T00:00:00.000Z';
  vi.stubEnv('DATA_DIR', data);
  vi.stubEnv('DEVICE_CONFIG', config);
  vi.stubEnv('AGENT_CWD', root.path);
  try {
    ensureDataFiles();
    const task = newTask({ title: '快照测试' });
    const name = saveAttachment(task.id, 'fixture.txt', Buffer.from('attachment fixture'));
    writeTasks([{ ...task, attachments: [name] }]);
    writeInbox([{ id: 'capture', text: '原文', createdAt: at, processed: true, taskIds: [task.id] }]);
    writeProposals([{ id: 'proposal', taskId: task.id, patch: { title: '建议' }, reason: '测试', createdAt: at, dismissed: true }]);
    writeInsights([{ id: 'insight', taskIds: [task.id], kind: 'note', text: '观察', createdAt: at, dismissedAt: at }]);
    writeTrash([{ ...newTask({ title: '已删除' }), deletedAt: at }]);
    writeSettings({ ...readSettings(), autoExpand: false, focusMinutes: 42 });
    const snapshot = () => ({
      tasks: readTasks(), inbox: readInbox(), proposals: readProposals(),
      insights: readInsights(), trash: readTrash(), settings: readSettings(),
    });
    const expected = snapshot();
    const restoredData = join(restored, 'data');
    const restoredConfig = join(restored, 'device.json');
    cpSync(data, restoredData, { recursive: true });
    cpSync(config, restoredConfig);
    writeTasks([]);
    vi.stubEnv('DATA_DIR', restoredData);
    vi.stubEnv('DEVICE_CONFIG', restoredConfig);
    ensureDataFiles();
    const app = createApp();
    expect((await app.request('/api/health')).status).toBe(200);
    expect(await (await app.request('/api/tasks')).json()).toEqual(expected.tasks);
    expect(await (await app.request('/api/export')).json()).toMatchObject(expected);
    expect(snapshot()).toEqual(expected);
    expect(readFileSync(join(restoredData, 'attachments', task.id, name), 'utf8')).toBe('attachment fixture');
  } finally {
    vi.unstubAllEnvs();
  }
});

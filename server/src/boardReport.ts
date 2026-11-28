
import { dueOverdueMs } from './dateOnly.js';
import type { Status, Task } from './model.js';
import { STATUSES } from './task.js';

const labels: Record<Status, string> = {
  todo: '待办', doing: '进行中', done: '已完成', later: '搁置', abandoned: '已放弃',
};

function elapsed(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return '不足 1 分钟';
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时`;
  const days = Math.floor(hours / 24);
  const rest = hours % 24;
  return rest ? `${days} 天 ${rest} 小时` : `${days} 天`;
}

export function boardFacts(tasks: readonly Task[], inboxCount: number, now: Date): string {
  const counts: Record<Status, number> = { todo: 0, doing: 0, done: 0, later: 0, abandoned: 0 };
  const overdue: string[] = [];
  const unknown: string[] = [];
  for (const task of tasks) {
    const statusLabel = Object.hasOwn(labels, task.status) ? labels[task.status] : undefined;
    if (statusLabel) {
      counts[task.status]++;
    } else {
      unknown.push(`- ${task.title}（${task.status}）`);
    }
    if (task.status !== 'done' && task.due) {
      const ms = dueOverdueMs(new Date(task.due), now);
      if (ms !== null) overdue.push(`- ${task.title}（${statusLabel ?? '异常状态'}） · 过期 ${elapsed(ms)}`);
    }
  }

  const lines = [
    `看板共 ${tasks.length} 条。`,
    STATUSES.map((status) => `${labels[status]} ${counts[status]} 条`).join('、') + '。',
    '',
    `已过期且未完成（${overdue.length} 条）`,
    ...overdue,
  ];
  if (unknown.length) lines.push('', `异常状态（${unknown.length} 条）`, ...unknown);
  for (const status of ['doing', 'later'] as const) {
    const longest = tasks
      .filter((task) => task.status === status)
      .map((task) => ({ title: task.title, updatedAt: Date.parse(task.updatedAt) }))
      .filter(({ updatedAt }) => Number.isFinite(updatedAt) && updatedAt <= now.getTime())
      .sort((a, b) => a.updatedAt - b.updatedAt)
      .slice(0, 3);
    if (longest.length === 0) continue;
    lines.push('', `${labels[status]}中最久未更新的任务`);
    lines.push(...longest.map(({ title, updatedAt }) => `- ${title} · ${elapsed(now.getTime() - updatedAt)}未更新`));
    if (status === 'later') lines.push('这些任务还要继续搁置，还是恢复待办或移除？');
  }
  lines.push('', `未处理收件箱（${inboxCount} 条）`);
  return lines.join('\n');
}

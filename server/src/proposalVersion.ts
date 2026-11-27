import { createHash } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { Task } from './model.js';
import { PROPOSABLE } from './task.js';

type ProposalTarget = Pick<Task, 'status'> & Partial<Task>;
const snapshotPath = (file: string): string => join(dirname(file), `.${basename(file)}.proposal-basis`);

/** 服务保存模型所见的字段，合并时按实际提议的字段计算版本。 */
export function writeProposalBasis(file: string, tasks: readonly Task[]): void {
  const targets = tasks.map((task) => [
    task.id,
    { status: task.status, ...Object.fromEntries(PROPOSABLE.map((key) => [key, task[key]])) },
  ]);
  writeFileSync(snapshotPath(file), JSON.stringify(targets), { flag: 'wx', mode: 0o600 });
}

export function readProposalBasis(file: string): Map<string, ProposalTarget> | undefined {
  try {
    const entries = JSON.parse(readFileSync(snapshotPath(file), 'utf8')) as Array<[string, ProposalTarget]>;
    const targets = new Map(entries);
    for (const [id, target] of targets) {
      if (typeof id !== 'string' || typeof target?.status !== 'string'
        || (target.reminders !== undefined && (!Array.isArray(target.reminders)
          || target.reminders.some((reminder) => typeof reminder?.at !== 'string')))) {
        throw new Error('任务版本格式不正确');
      }
    }
    return targets;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error(`${basename(file)}：无法读取建议所依据的任务版本`, { cause: error });
  }
}

export function removeProposalBasis(file: string): void {
  try {
    rmSync(snapshotPath(file), { force: true });
  } catch (error) {
    console.warn('[outbox] 清理建议版本登记失败：', (error as Error).message);
  }
}

export function taskPatchVersion(task: ProposalTarget, patch: Partial<Task>): string {
  const values = (Object.keys(patch) as Array<keyof Task>).sort()
    .map((key) => [key, key === 'reminders' ? task.reminders?.map(({ at }) => at) : task[key]]);
  return createHash('sha256').update(JSON.stringify([task.status, values])).digest('hex');
}

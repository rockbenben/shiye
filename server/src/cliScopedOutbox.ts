import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const scopedName = /^outbox-cli-(review|breakdown)-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.json$/i;

type ScopedKind = 'review' | 'breakdown';
type CliOutboxScope = { kind: ScopedKind; taskIds: ReadonlySet<string> };

const scopePath = (file: string): string => join(dirname(file), `.${basename(file)}.scope`);

/** 登记在进程启动前完成，服务重启后保留待合并文件原来的范围。 */
export function registerCliOutbox(dir: string, kind: ScopedKind, taskIds: readonly string[]): string {
  const file = join(dir, `outbox-cli-${kind}-${randomUUID()}.json`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(scopePath(file), JSON.stringify(taskIds), { flag: 'wx', mode: 0o600 });
  return file;
}

export function readCliOutboxScope(file: string): CliOutboxScope | undefined {
  const base = basename(file);
  const match = scopedName.exec(base);
  if (!match) return undefined;
  const kind = match[1].toLowerCase() === 'breakdown' ? 'breakdown' : 'review';
  const label = kind === 'breakdown' ? '拆细' : '回顾';
  const error = `${base}：无法读取本次 CLI ${label}的范围登记，原文件保留待核对`;
  let ids: unknown;
  try {
    ids = JSON.parse(readFileSync(scopePath(file), 'utf8'));
  } catch (cause) {
    throw new Error(error, { cause });
  }
  if (!Array.isArray(ids) || (kind === 'breakdown' && ids.length !== 1)
    || ids.some((id) => typeof id !== 'string' || !id.trim())) throw new Error(error);
  return { kind, taskIds: new Set<string>(ids) };
}

export function removeCliOutboxScope(file: string): void {
  if (!scopedName.test(basename(file))) return;
  try {
    rmSync(scopePath(file), { force: true });
  } catch (error) {
    console.warn('[outbox] 清理 CLI 范围登记失败：', (error as Error).message);
  }
}

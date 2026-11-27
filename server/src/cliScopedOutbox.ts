import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { renameIntoPlace } from './entityStore.js';

const scopedName = /^outbox-cli-(review|breakdown)-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.json$/i;

type ScopedKind = 'review' | 'breakdown';
type CliOutboxScope = { kind: ScopedKind; taskIds: ReadonlySet<string>; requireBasis: boolean };

const scopePath = (file: string): string => join(dirname(file), `.${basename(file)}.scope`);
const deliveryRoot = (dir: string): string => join(dir, '.cli-deliveries');
export const cliDeliveryWorkspace = (file: string): string => join(deliveryRoot(dirname(file)), basename(file));
const readyPath = (file: string): string => join(cliDeliveryWorkspace(file), 'ready');
const readyInProcess = new Set<string>();

/** 登记在进程启动前完成，服务重启后保留待合并文件原来的范围。 */
export function registerCliOutbox(dir: string, kind: ScopedKind, taskIds: readonly string[]): string {
  const file = join(dir, `outbox-cli-${kind}-${randomUUID()}.json`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(scopePath(file), JSON.stringify({ taskIds, requireBasis: true }), { flag: 'wx', mode: 0o600 });
  return file;
}

export function readCliOutboxScope(file: string): CliOutboxScope | undefined {
  const base = basename(file);
  const match = scopedName.exec(base);
  if (!match) return undefined;
  const kind = match[1].toLowerCase() === 'breakdown' ? 'breakdown' : 'review';
  const label = kind === 'breakdown' ? '拆细' : '回顾';
  const error = `${base}：无法读取本次 CLI ${label}的范围登记，原文件保留待核对`;
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(scopePath(file), 'utf8'));
  } catch (cause) {
    throw new Error(error, { cause });
  }
  const record = value as { taskIds?: unknown; requireBasis?: unknown } | null;
  const requireBasis = record?.requireBasis === true;
  const ids = requireBasis ? record?.taskIds : value;
  if (!Array.isArray(ids) || (kind === 'breakdown' && ids.length !== 1)
    || ids.some((id) => typeof id !== 'string' || !id.trim())) throw new Error(error);
  return { kind, taskIds: new Set<string>(ids), requireBasis };
}

export function publishCliDelivery(file: string, markReady = false): void {
  if (markReady) readyInProcess.add(file);
  if (!existsSync(readyPath(file))) writeFileSync(readyPath(file), '', { flag: 'wx' });
  const result = join(cliDeliveryWorkspace(file), 'data', basename(file));
  renameIntoPlace(result, file);
  readyInProcess.delete(file);
}

export function pendingCliDeliveries(dir: string): string[] {
  const root = deliveryRoot(dir);
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && scopedName.test(entry.name))
    .map((entry) => join(dir, entry.name))
    .filter((file) => (readyInProcess.has(file) || existsSync(readyPath(file)))
      && existsSync(join(cliDeliveryWorkspace(file), 'data', basename(file))));
}

export function removeCliOutboxScope(file: string): void {
  if (!scopedName.test(basename(file))) return;
  try {
    rmSync(scopePath(file), { force: true });
  } catch (error) {
    console.warn('[outbox] 清理 CLI 范围登记失败：', (error as Error).message);
  }
}

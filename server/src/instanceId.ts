import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export function loadInstanceId(file: string): string {
  const created = randomUUID();
  mkdirSync(dirname(file), { recursive: true });
  try {
    writeFileSync(file, created, { flag: 'wx', mode: 0o600 });
    return created;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const saved = readFileSync(file, 'utf8').trim();
  if (!/^[a-f0-9-]{36}$/.test(saved)) throw new Error('服务实例标识文件损坏，请从备份恢复');
  return saved;
}

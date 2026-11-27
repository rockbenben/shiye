import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

function read(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8').trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

function readOrCreate(file: string, value: string): string {
  mkdirSync(dirname(file), { recursive: true });
  try {
    writeFileSync(file, value, { flag: 'wx', mode: 0o600 });
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  return readFileSync(file, 'utf8').trim();
}

function checkId(value: string): string {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)) {
    throw new Error('服务实例标识文件损坏，请从备份恢复');
  }
  return value;
}

export function loadInstanceId(dataDir: string, legacyFile: string): string {
  const file = join(dataDir, '.instance-id');
  const existing = read(file);
  if (existing !== undefined) return checkId(existing);

  const legacy = read(legacyFile);
  let initial: string = randomUUID();
  if (legacy !== undefined) {
    mkdirSync(dataDir, { recursive: true });
    const root = realpathSync(dataDir);
    const fingerprint = createHash('sha256').update(root).digest('hex');
    // Older versions shared a settings file across launchers. Let one data directory
    // claim that ID so a different dataset cannot inherit its offline writes.
    const owner = readOrCreate(`${legacyFile}.owner`, fingerprint);
    if (owner === fingerprint) initial = checkId(legacy);
  }
  return checkId(readOrCreate(file, initial));
}

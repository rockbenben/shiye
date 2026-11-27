import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { loadInstanceId } from './instanceId.js';

let root: string;
let data: string;
let legacy: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'shiye-instance-'));
  data = join(root, 'data');
  legacy = join(root, 'device.json.instance');
});

afterEach(() => rmSync(root, { force: true, recursive: true }));

it('keeps the original ID after migration and after losing or replacing the settings sidecar', () => {
  const original = randomUUID();
  writeFileSync(legacy, original);
  expect(loadInstanceId(data, legacy)).toBe(original);

  rmSync(legacy);
  expect(loadInstanceId(data, legacy)).toBe(original);
  writeFileSync(legacy, randomUUID());
  expect(loadInstanceId(data, legacy)).toBe(original);
  expect(loadInstanceId(data, join(root, 'new-config', 'device.json.instance'))).toBe(original);
});

it('only migrates the legacy ID to one dataset even if launchers share device settings', () => {
  const original = randomUUID();
  const otherData = join(root, 'other-data');
  writeFileSync(legacy, original);
  expect(loadInstanceId(data, legacy)).toBe(original);
  const other = loadInstanceId(otherData, legacy);
  expect(other).not.toBe(original);
  expect(loadInstanceId(otherData, legacy)).toBe(other);
});

it('persists fresh IDs and surfaces corruption instead of rotating the identity', () => {
  const id = loadInstanceId(data, legacy);
  expect(loadInstanceId(data, legacy)).toBe(id);
  writeFileSync(join(data, '.instance-id'), 'invalid');
  expect(() => loadInstanceId(data, legacy)).toThrow('服务实例标识文件损坏');
});

import { mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { registerLauncher, stopLauncher } from './launcherControl.js';

it('停止请求只由持有本次启动凭据的控制连接接收', async () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), 'shiye-launcher-'));
  const file = join(temp.path, 'launcher.json');
  const stop = vi.fn();
  registerLauncher(file, stop);
  const record = await vi.waitFor(() => JSON.parse(readFileSync(file, 'utf8')));
  const other = join(temp.path, 'other.json');
  writeFileSync(other, JSON.stringify({ ...record, token: 'a'.repeat(64) }));
  expect(await stopLauncher(other)).toBe(false);
  expect(stop).not.toHaveBeenCalled();
  expect(await stopLauncher(file)).toBe(true);
  expect(stop).toHaveBeenCalledOnce();
  expect(await stopLauncher(file)).toBe(false);
});

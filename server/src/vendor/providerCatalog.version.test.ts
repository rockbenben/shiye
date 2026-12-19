import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('Web 与 Server 使用同版的 Provider 生成物', () => {
  const readCatalog = (path: string) =>
    readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  expect(readCatalog('./providerCatalog.generated.ts'))
    .toBe(readCatalog('../../../web/src/vendor/providerCatalog.generated.ts'));
});

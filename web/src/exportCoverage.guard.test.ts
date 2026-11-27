import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { readBackupSnapshot } from '../../server/src/import.js';

describe('导出数据的覆盖面', () => {
  const storeSrc = readFileSync('server/src/store.ts', 'utf8');
  const modalSrc = readFileSync('web/src/components/SettingsModal.tsx', 'utf8');
  /** `paths()` 里那几个目录名，就是 `data/` 下的全部表。 */
  const tables = (): string[] => {
    const m = /export const paths = \(\) => \(\{([\s\S]*?)\n\}\)/.exec(storeSrc);
    if (!m) throw new Error('找不到 store.ts 的 paths()——改写了就把这条守卫的锚点一起改');
    return [...m[1].matchAll(/^\s{2}(\w+): join\(dataDir\(\)/gm)].map((x) => x[1]);
  };

  /** 导入侧认的那八张表——`server/src/import.ts` 里那行单行字面量。 */
  const importKeys = (): string[] => {
    let importSrc: string;
    try {
      importSrc = readFileSync('server/src/import.ts', 'utf8');
    } catch {
      throw new Error('server/src/import.ts 不存在——对账的导入侧没得比了');
    }
    const m = /export const IMPORT_KEYS = \[([^\]]*)\] as const;/.exec(importSrc);
    if (!m) throw new Error("找不到 `export const IMPORT_KEYS = […] as const;` 那一行——改成拼接或拆成多个常量了？那边注释专门写了别改，这条守卫的锚点也别动");
    return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
  };

  /** 「导入数据」在 web 侧认的键名单——`REQUIRED_KEYS` 派生自 `IMPORT_LABELS` 的字面量键。 */
  const requiredKeys = (): string[] => {
    const m = /const IMPORT_LABELS: Record<string, string> = \{([\s\S]*?)\n\};/.exec(modalSrc);
    if (!m) throw new Error('找不到 IMPORT_LABELS 的字面量——改写了就把这条守卫的锚点一起改');
    return [...m[1].matchAll(/([A-Za-z_]\w*) *:/g)].map((x) => x[1]);
  };

  const sorted = (xs: string[]) => [...xs].sort();

  it('IMPORT_KEYS 恰好就是 data/ 的八张表——导入侧跟磁盘表名单对不上，多出来的键是假表，少了的键整列悄悄丢', () => {
    expect(importKeys().length, 'IMPORT_KEYS 一个键都没抠到').toBeGreaterThan(4);
    expect(sorted(importKeys()), '导入侧的表名单跟 paths() 对不上（两边必须恰好一样多、一模一样）').toEqual(sorted(tables()));
  });

  it('导出与导入复用服务端表名单，导入界面确认所有字段', () => {
    const expected = sorted([...importKeys(), 'settings']);
    expect(sorted(Object.keys(readBackupSnapshot()))).toEqual(sorted([...expected, 'reviewHistory']));
    expect(sorted(requiredKeys()), 'REQUIRED_KEYS ≠ IMPORT_KEYS ∪ {settings}').toEqual(expected);
  });
});

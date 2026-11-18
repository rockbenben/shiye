// 双击启动器要不要重新构建：算 `server/dist` / `web/dist` 的产物是不是比输入旧。
// **退出码是唯一契约**（启动脚本按它分三档）：
//   0 = 产物是新的 → 直接 `npm start`
//   1 = 产物过期（git pull 改了源码、或者手工删过产物）→ 重建
//   2 = 从没构建过（两份产物任一不存在）→ 首跑文案，跟「过期」不是同一句
// 输入表要跟着真实的 import 关系走：web 的产物直接 import `server/src` 的共享类型/
// 逻辑，也 import `desktop/src/sse.ts`，所以 web 那一侧把它们都算进来——漏掉的话
// 改了共享代码、双击启动照旧跑旧包。这份名单跟 `npm run build` 各自维护，不会自动对齐。
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

function latest(path) {
  if (!existsSync(path)) return 0;
  const stat = statSync(path);
  if (!stat.isDirectory()) return stat.mtimeMs;
  return Math.max(stat.mtimeMs, ...readdirSync(path).map((entry) => latest(join(path, entry))));
}

const server = latest('server/dist/index.js');
const web = latest('web/dist/index.html');
if (!server || !web) {
  process.exitCode = 2;
} else {
  const shared = Math.max(latest('package.json'), latest('package-lock.json'));
  const serverInputs = ['server/src', 'server/package.json', 'server/tsconfig.json'];
  const webInputs = ['web/src', 'web/public', 'web/index.html', 'web/vite.config.ts', 'web/tsconfig.json', 'web/package.json', 'server/src', 'desktop/src/sse.ts'];
  const stale = Math.max(shared, ...serverInputs.map(latest)) > server
    || Math.max(shared, ...webInputs.map(latest)) > web;
  process.exitCode = stale ? 1 : 0;
}

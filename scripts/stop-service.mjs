// 「停止.cmd / 停止.sh / 停止.command」共用的实现：读服务启动时登记的本机控制记录
// （`server/src/launcherControl.ts`；只有 `SHIYE_SOURCE_LAUNCH=1` 的启动脚本那条路会登记），
// 对上 token 先发一句停止，服务端收下后关监听、以 0 退出。
// 读不到记录、连不上、token 不对 → 都按「无法确认本仓库启动的服务」处理，**不按端口
// 杀进程**——按端口杀会顺带带走编辑器和别的开发服务器。文案在 scripts/msg/ 下两份。
import { existsSync, readFileSync } from 'node:fs';

const modulePath = new URL('../server/dist/launcherControl.js', import.meta.url);
const record = new URL('../server/dist/.launcher.json', import.meta.url);
const stopped = existsSync(modulePath)
  && await (await import(modulePath.href)).stopLauncher(record);
const message = new URL(`msg/${stopped ? 'stop-done' : 'stop-none'}.txt`, import.meta.url);
process.stdout.write(readFileSync(message, 'utf8'));

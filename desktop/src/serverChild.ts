import { spawn as spawnNode, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import type { ResolvedPaths } from './paths.js';

/**
 * 「spawn 压根没起来」时的原因。
 *
 * **「起不来」和「起来了又退了」是两回事**，前者只有 errno 能说清：进程都没
 * 创建出来，没有退出码可看。而这一份原来被整个丢掉了（`child.on('error')` 只
 * 接了个空回调），用户看到的只有「进程退出码 未知」——**可「起不来」恰恰是
 * 最该说清楚的那一类**：文件不在（安装目录不完整）、系统不让建进程（多半被
 * 安全软件拦了）……每一种的处置法都不一样。
 *
 * Electron 45 在同一个方向上加了 `app` 的 `child-process-gone` 事件带
 * `systemErrorCode`——那条是给 renderer/utility 进程用的，**本仓这个服务是
 * `node:child_process` spawn 的，不走那条事件**；Node 侧这个 errno 一直都在。
 */
export interface LaunchError {
  /** errno 码：'ENOENT'（文件不在）/ 'EACCES'|'EPERM'（系统不让建进程）… */
  code?: string;
  /** 出错的那次系统调用。 */
  syscall?: string;
  /** 人话（Node 给的原始消息）。 */
  message: string;
}

/**
 * 一句话说清「为什么起不来」。
 *
 * **纯函数**：这句话会原样弹给用户，而 `EPERM` 那串 errno 谁都看不懂。
 * 只认两个真正常见的码，其余原样透出 Node 的消息——**不猜**：猜错了比不猜
 * 更坏（人会照着错的方向排查）。
 */
export function describeLaunchFailure(e: LaunchError): string {
  switch (e.code) {
    case 'ENOENT':
      return '找不到服务入口文件（安装目录可能不完整）';
    case 'EACCES':
    case 'EPERM':
      return '系统拒绝创建这个进程（多半被安全软件拦了）';
    default:
      return e.message;
  }
}

export interface ChildHandle {
  stop(): Promise<void>;
  /**
   * 子进程自己退出时回调：退出码、是不是我们杀的、**起不来时的原因**。
   * 第三个参数平时是 `null`——「起来了又退了」看退出码就够，「压根没起来」
   * 只有它说得清。
   */
  onExit(cb: (code: number | null, killedByUs: boolean, launchError: LaunchError | null) => void): void;
}

export interface StartOptions {
  paths: ResolvedPaths;
  port: number;
  /** 注入用；默认 node:child_process 的 spawn。照 expand.ts 的先例。 */
  spawnFn?: typeof spawnNode;
  /** 注入用；默认 globalThis.fetch。探「这个端口上是不是已经有一个我们自己」。 */
  fetchFn?: typeof fetch;
}

/** 跟 server/src/index.ts 的 `alreadyOurs()` 一个数——同一个探测超时。 */
const PROBE_TIMEOUT_MS = 1500;

async function probeServer(port: number, dataDir: string, fetchFn: typeof fetch): Promise<'unreachable' | 'match' | 'occupied'> {
  let response: Response;
  try {
    response = await fetchFn(`http://localhost:${port}/api/health`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
  } catch {
    return 'unreachable';
  }
  if (!response.ok) return 'occupied';
  try {
    const report = await response.json() as { ok?: unknown; dataRootId?: unknown };
    const expected = createHash('sha256').update(realpathSync.native(dataDir)).digest('hex');
    return report.ok === true && report.dataRootId === expected ? 'match' : 'occupied';
  } catch {
    return 'occupied';
  }
}

function occupiedPort(port: number): Error {
  return new Error(`端口 ${port} 上的服务无法确认使用同一个数据目录。请关闭占用端口的服务后重试。`);
}

export interface WaitOptions {
  fetchFn?: typeof fetch;
  /** 注入用；默认真的 setTimeout。 */
  sleepFn?: (ms: number) => Promise<void>;
  /** 注入用；默认 Date.now。测试靠它摆脱真实挂钟时间，不用真的等 10 秒。 */
  nowFn?: () => number;
  timeoutMs?: number;
  intervalMs?: number;
}

/**
 * 轮询 `/api/health` 直到通或者超过 `timeoutMs`。main.ts 在 `loadURL` 之前调用
 * 它：子进程刚 spawn 出来那一刻端口还没绑上，这中间直接 loadURL 只会看到
 * ERR_CONNECTION_REFUSED（白屏），等服务真的答应了再加载页面。
 *
 * 先探一次再决定要不要等：`startServer` 返回 `null`（端口上已经有一个健康的
 * 我们自己）时不该再白等一个 `intervalMs`。
 */
export async function waitUntilHealthy(port: number, dataDir: string, opts: WaitOptions = {}): Promise<boolean> {
  const fetchFn = opts.fetchFn ?? fetch;
  const sleepFn = opts.sleepFn ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const nowFn = opts.nowFn ?? Date.now;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const intervalMs = opts.intervalMs ?? 300;

  const deadline = nowFn() + timeoutMs;
  for (;;) {
    const probe = await probeServer(port, dataDir, fetchFn);
    if (probe === 'match') return true;
    if (probe === 'occupied') throw occupiedPort(port);
    if (nowFn() >= deadline) return false;
    await sleepFn(intervalMs);
  }
}

/** 端口上已经有一个健康的本应用时返回 null（不重复起），否则起一个。 */
export async function startServer(o: StartOptions): Promise<ChildHandle | null> {
  const spawnFn = o.spawnFn ?? spawnNode;
  const fetchFn = o.fetchFn ?? fetch;

  // 用户可能已经双击过 启动.cmd：旧进程占着这个端口时，新进程绑端口会
  // EADDRINUSE 悄悄死掉（server/src/index.ts 的 'error' 处理会 exit(1)），
  // 窗口一闪就没了。先探一下，是我们自己就直接复用，不重复起第二个。
  const probe = await probeServer(o.port, o.paths.dataDir, fetchFn);
  if (probe === 'match') return null;
  if (probe === 'occupied') throw occupiedPort(o.port);

  // process.execPath 而不是字面量 'node'：打包后用户机器上不一定装了 node，
  // 但 Electron 自带的那个二进制本身就是一份 Node 运行时——加
  // ELECTRON_RUN_AS_NODE=1 之后它会当纯 Node 跑（不当 Electron 起第二个
  // GUI 进程）。这条环境变量 brief 给的测试里没写，是本 Task 自己加的断言。
  const child = spawnFn(process.execPath, [o.paths.serverEntry], {
    env: {
      ...process.env,
      PORT: String(o.port),
      DATA_DIR: o.paths.dataDir,
      AGENT_CWD: o.paths.agentCwd,
      // 服务默认会开浏览器；Electron 自己有窗口，再弹一个浏览器是错的。
      NO_OPEN: '1',
      ELECTRON_RUN_AS_NODE: '1',
    },
    // 默认的 'pipe' 没人读的话，子进程写满缓冲区就会阻塞——server/src/expand.ts
    // 里 spawn 那个 AI CLI 的地方记录过同一件事：孙进程 claude 用
    // stdio:'inherit' spawn，写的东西
    // 直接进了这条没人排空的管道，十分钟后被超时杀掉。'inherit' 跟 expand.ts
    // 用同一个先例：打包后 GUI 进程没有控制台，写到无效句柄不阻塞；开发模式下
    // 还能在终端看到服务自己的输出。
    stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
    windowsHide: true,
  });

  // 闭包里的布尔量：stop() 先置位再 kill()，'exit'/'error' 回调靠它分清「崩了」
  // 还是「我们让它退的」——前者该告诉用户，后者不该。也拿它当 stop() 的幂等
  // 守卫，不用另开一个变量：两者本来就该同时置位，从不分叉。
  let killedByUs = false;
  let cb: ((code: number | null, killedByUs: boolean, launchError: LaunchError | null) => void) | undefined;
  // undefined = 还没退；退了之后存的是退出码，供 onExit() 晚注册时补发。
  let exited: number | null | undefined;
  // 「起不来」的原因：只有 'error' 那条路会填（进程压根没创建出来）。
  let launchError: LaunchError | null = null;
  let resolveExit!: () => void;
  const exit = new Promise<void>((resolve) => { resolveExit = resolve; });
  let stopping: Promise<void> | undefined;

  // 'exit' 和 'error' 都要在 spawn 之后立刻挂，不能等 onExit() 被调用才挂：
  // EventEmitter 不重放，晚挂的监听器会错过这中间已经发生的事件——调用方
  // 可能在 await startServer() 和挂 onExit() 之间还 await 了别的事（比如
  // win.loadURL()），子进程要是这段时间里退出，这条消息就永远没人收到了。
  const settle = (code: number | null, err?: NodeJS.ErrnoException) => {
    if (exited !== undefined) return; // 只处理一次：'error' 之后 Node 可能接着发 'exit'
    exited = code;
    launchError = err ? { code: err.code, syscall: err.syscall, message: err.message } : null;
    resolveExit();
    cb?.(code, killedByUs, launchError);
  };
  // **'exit' 的第二个参数是 signal（字符串），不是错误**——所以这里只接第一个
  // 参数，错误只从 'error' 那条路进来（'exit' 时把 signal 传成 err 会让
  // launchError 变成一个 signal 字符串）。
  child.on('exit', (code) => settle(code));
  // spawn 失败（比如被杀软拦截进程创建）发的是 'error' 不是 'exit'：没有监听者
  // 的话会变成 uncaughtException，在 Electron 主进程里就是一次崩溃对话框，
  // 而不是「告诉用户服务崩了」。
  child.on('error', (err: NodeJS.ErrnoException) => settle(null, err));

  return {
    stop() {
      if (stopping) return stopping;
      if (exited !== undefined) return Promise.resolve();
      killedByUs = true;
      stopping = (async () => {
        // 先让服务停自动任务、取消接口请求、清理自己的 CLI 进程组和快照。
        // Windows 的 child.kill() 只终止父进程；直接 kill 会把正在运行的 AI 留成孤儿。
        if (child.connected) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, 8000); });
          const sendFailed = new Promise<void>((resolve) => {
            try { child.send('shutdown', (error) => { if (error) resolve(); }); }
            catch { resolve(); }
          });
          await Promise.race([exit, timeout, sendFailed]);
          clearTimeout(timer);
        }
        if (exited !== undefined || child.exitCode != null || child.signalCode != null) return;
        // IPC 不响应时，也只清理由本实例启动、仍存活的进程树；不碰复用的独立服务。
        if (process.platform === 'win32' && child.pid && !child.killed) {
          const result = spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'],
            { stdio: 'ignore', windowsHide: true, timeout: 5000 });
          if (result.status === 0) return;
        }
        child.kill();
      })();
      return stopping;
    },
    onExit(f) {
      cb = f;
      if (exited !== undefined) f(exited, killedByUs, launchError); // 迟到也补发
    },
  };
}

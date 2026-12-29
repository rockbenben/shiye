import { execFile, type ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { ideaReviewInput, ideaReviewPrompt, saveIdeaReview } from './ideaReview.js';
import { redoPreviewPrompt, saveRedoPreview } from './redoPreview.js';
import type { InboxItem } from './model.js';
import { basename, isAbsolute, join, resolve } from 'node:path';
import crossSpawn from 'cross-spawn';
import type { Bus } from './events.js';
import { isSafeId } from './entityStore.js';
import { agentCwd, agentDataDir, aiSeesSameData, dataDir, readInbox, readInsights, readLastOutboxError, readLists, readProposals, readSettings, readTasks, takeBoardReport, writeOutboxFile, OUTBOX_RE } from './store.js';
import { cliDeliveryWorkspace, publishCliDelivery, registerCliOutbox, removeCliOutboxScope } from './cliScopedOutbox.js';
import { removeProposalBasis, writeProposalBasis } from './proposalVersion.js';
import { inboxVersion } from './inboxVersion.js';
import { chat, extractJson, configProblem, clockLine, captureClockLine, TransientAiError, runBoardViaApi, runViaApi, scopeLine, type AgentScope, type Fetcher, type ReviewScope } from './aiApi.js';
import { activeAi } from './aiEndpoints.js';

export type { AgentScope, ReviewScope };

export interface AgentStatus {
  // 'scheduled'：autoExpand.ts 排上了一次自动拆解，`at` 是绝对触发时间（ISO），
  // 前端拿它算倒计时。'idle'：排期被取消（设置关了自动拆解、这次不拆、或者
  // 排上的条目已经没有资格了）且没有别的状态接着说话——只用来把前端的倒计时
  // 收起来，不代表任何结果，见 autoExpand.ts 的 cancel()。
  //
  // 'skipped'：没有产出新任务，但不是错误——outbox.ts 的 mergeOutbox 在「条目
  // 全都已经处理过」「AI 判断都不是任务」「收件箱里压根没内容」几种情况下发
  // 这个状态；下面这个模块自己在「AI 进程正常退出、但期间没有任何合并发生」
  // 时也发一条（AI 什么都没写出来）。共同点是：不该用红色的失败吓人，但也
  // 不能假装绿色的成功——用户点了「立即整理」/「让 AI 回顾一遍」却看不到新卡片、
  // 看不到新建议，得知道为什么。
  state: 'scheduled' | 'running' | 'ok' | 'failed' | 'skipped' | 'idle';
  message?: string;
  actionCount?: number;
  /** 只有 state === 'scheduled' 时才有意义。 */
  at?: string;
  /**
   * 这条状态是这几件事里的哪一件跑出来的。前端按它选横幅标题——拆解、回顾、总览、
   * 拆细、想法回顾、重新拆解各有各的叫法（正本在 `web/src/lib/agentWord.ts`），
   * 标题写死成「拆解完成」会让别的几件顶着错名字；前端还靠它决定提示怎么收：总览的 ok 不自动消失
   * （汇报文本本身就是产物），拆解的 ok 因为多了一颗「查看任务」留 10 秒。
   * 其余成功/告知类仍按 6 秒收走。
   *
   * scheduled/idle 是 autoExpand 的排期信号、不挂 kind；mergeOutbox 在启动时
   * 补合并历史坏文件也没有 kind（那时候没有「这一次运行」）——缺省按拆解的
   * 通用文案回退，见 App.tsx 的标题映射。
   */
  kind?: AgentKind;
}

export function emitAgentStatus(bus: Bus | undefined, status: AgentStatus): void {
  bus?.emit('agent-status', status);
}

/**
 * 这个 runner 能叫起 AI 干的这几件事（`AgentKind`）：拆收件箱、回顾已有任务、
 * 汇总看板、拆细一条，另外还有走 JSON 交付那条路的想法回顾和重新拆解。
 *
 * **它们共用下面那把单飞锁，不是各锁各的**：读的是同一份 `data/`，前四件还写
 * 同一批 `outbox-*.json`，同时起两个 `claude` 对着同一个目录写，等于赌两次
 * `mergeOutbox` 不撞车。慢一件事，不赌。
 *
 * `breakdown`（「让 AI 拆细这条」）是这几件里唯一**必须带范围**的——它的范围就是
 * 它要处理的全部内容，没有范围就无从谈起。拆解、回顾、总览不带范围时都是「全量」。
 */
export type AgentKind = 'expand' | 'review' | 'board' | 'breakdown' | 'ideas' | 'redo';

/**
 * 服务端只指路，不抄规则。规则的正本在 `workflows/` 下那四份（`expand.md` /
 * `review.md` / `board.md` / `breakdown.md`，field 层的细则又转指 `AGENTS.md`）——
 * 两边都在提示词里写一遍，迟早有一边改了另一边忘了改。
 *
 * 这四句必须跟 `.claude/commands/` 下那四条斜杠命令说的是同一件事：界面上那四颗
 * 按钮，和他自己在终端里敲 `/expand`、`/review`、`/board`、`/breakdown`，该走同
 * 一条路——不然「按钮跑出来的」和「手敲跑出来的」是两个结果，而界面上没有任何
 * 地方会提示这种分叉。
 */
/**
 * 服务叫起 AI 时发的那几句话，**这里是正本**。
 *
 * 导出只为一件事：`AGENTS.md` 开头把这四句逐字抄了一遍（AI 靠它们认出「我这次
 * 被叫来拆解、回顾、总览还是拆细」），`agentsMd.guard.test.ts` 拿这份去比，两边飘了会红。
 * 产品代码只在下面 `start()` 里用。
 *
 * `breakdown` 那句说的是「指定的那一条」——**具体是哪一条由 `scopeLine` 接在后面**
 * （见 `aiApi.ts`），不写进这句：这句是四件事各自的固定开头，AGENTS.md 逐字抄的
 * 就是它，带上会变的部分就没法对账了。
 */
export const PROMPT: Record<Exclude<AgentKind, 'ideas' | 'redo'>, string> = {
  expand: '读 AGENTS.md 和 workflows/expand.md，处理收件箱里还没处理的条目。',
  review: '读 AGENTS.md 和 workflows/review.md，回顾一遍现有任务。',
  board: '读 AGENTS.md 和 workflows/board.md，汇总当前看板状态。',
  breakdown: '读 AGENTS.md 和 workflows/breakdown.md，把指定的那一条任务拆细。',
};



/** 报错和状态里怎么称呼这件事——这些字符串会原样出现在界面上，别把 'expand' 漏出去。 */
const WORD: Record<AgentKind, string> = { expand: '拆解', review: '回顾', board: '总览', breakdown: '拆细', ideas: '想法回顾', redo: '重新拆解' };

/** 跑完了却什么都没写出来时，各自该说的实话。见下面 'exit' 里那段长注释。 */
const NOTHING: Record<AgentKind, string> = {
  expand: 'AI 跑完了，但没有写出任何拆解结果（收件箱里可能没有要拆的内容）',
  review: 'AI 跑完了，但没有提出任何建议（现有的任务里可能没什么值得说的）',
  board: 'AI 跑完了，但没有产出任何汇报',
  ideas: 'AI 跑完了，未交付想法回顾',
  redo: 'AI 跑完了，未交付重新拆解预览',
  // 「没有建议」在这儿多半是好消息，不是坏消息——他点「拆细」是因为觉得这条
  // 太粗，而 AI 看完认为它已经够具体了。说成「失败」会让他以为白烧了一次额度。
  breakdown: 'AI 跑完了，但没有提出拆细建议（这条可能已经够具体了）',
};

const TEN_MINUTES = 10 * 60 * 1000;

/** 测试用换掉真的 spawn（默认是 cross-spawn 那个）。签名对得上，用到的只有 'error' / 'exit' 两个事件和 kill()。 */
export type Spawner = (command: string, args: string[], options: { cwd: string; stdio: 'inherit'; env?: NodeJS.ProcessEnv; detached?: boolean }) => ChildProcess;

/** 解析自定义 CLI 参数模板，按空格分词（保留单双引号），并将 {prompt} 替换为实际提示词。未显式写 {prompt} 时追加提示词。 */
export function parseCustomArgs(template: string, prompt: string): string[] {
  const trimmed = template.trim();
  if (!trimmed) return ['-p', prompt];

  const tokens: string[] = [];
  let current = '';
  let inDouble = false;
  let inSingle = false;
  let hasPrompt = false;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (/\s/.test(ch) && !inDouble && !inSingle) {
      if (current.length > 0) {
        if (current.includes('{prompt}')) {
          hasPrompt = true;
          current = current.replaceAll('{prompt}', prompt);
        }
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }

  if (current.length > 0) {
    if (current.includes('{prompt}')) {
      hasPrompt = true;
      current = current.replaceAll('{prompt}', prompt);
    }
    tokens.push(current);
  }

  if (!hasPrompt) {
    tokens.push(prompt);
  }

  return tokens;
}

export interface CliInvocation {
  command: string;
  args: string[];
  displayName: string;
}

/** 根据当前设置解析需要 spawn 的 CLI 命令与参数。 */
export function resolveCliInvocation(settings: { aiCli?: string; aiCliPath?: string; aiCliCustomArgs?: string }, prompt: string): CliInvocation {
  const cli = settings.aiCli ?? 'claude';
  const customPath = (settings.aiCliPath ?? '').trim();

  if (cli === 'agy') {
    const command = process.env.AGY_CLI || customPath || 'agy';
    return {
      command,
      args: ['-p', prompt, '--mode', 'accept-edits', '--dangerously-skip-permissions'],
      displayName: 'agy',
    };
  }

  if (cli === 'codex') {
    const command = process.env.CODEX_CLI || customPath || 'codex';
    return {
      command,
      args: ['exec', '--dangerously-bypass-approvals-and-sandbox', prompt],
      displayName: 'codex',
    };
  }

  if (cli === 'gemini') {
    const command = process.env.GEMINI_CLI || customPath || 'gemini';
    return {
      command,
      args: ['-p', prompt, '-y'],
      displayName: 'gemini',
    };
  }

  if (cli === 'aider') {
    const command = process.env.AIDER_CLI || customPath || 'aider';
    return {
      command,
      args: ['--message', prompt, '--yes-always'],
      displayName: 'aider',
    };
  }

  if (cli === 'custom') {
    // 留空就真的退回 'claude'——displayName 也得说 'claude'，不然 ENOENT 时那句
    // 「确认 CLI 在 PATH 里」指认的并不是实际去 spawn 的东西。
    const command = customPath || 'claude';
    return {
      command,
      args: parseCustomArgs(settings.aiCliCustomArgs ?? '', prompt),
      displayName: command,
    };
  }

  // 默认 'claude'
  const command = process.env.CLAUDE_CLI || customPath || 'claude';
  return {
    command,
    args: [
      '-p', prompt,
      '--allowedTools', 'Read,Edit,Write,Bash',
      '--permission-mode', 'acceptEdits',
      '--output-format', 'json',
    ],
    displayName: 'claude',
  };
}

/**
 * 单飞 + 超时 + 状态广播的 AI 触发器。拆解和回顾都从这里起。
 *
 * `child` 是这个闭包私有的一份状态——每次 `createAgentRunner()` 各自独立，
 * 测试建多份互不干扰；生产（`app.ts` 的 `createApp()`）只建一次，全进程也就一份，
 * 这就是「单飞」的全部实现：不是分布式锁，就是一个变量。
 */
/**
 * 默认用 cross-spawn 而不是 node:child_process 自带的 spawn——**Windows 上 npm 装的
 * CLI 全是 `.cmd` shim，自带 spawn 叫不起来**（2026-09 本机实测，Node 24）：
 *
 * - `spawn('codex')`：CreateProcess 不做 PATHEXT 补全，直接 ENOENT。`gemini` 同款。
 * - 给完整 `.cmd` 路径：CVE-2024-27980 之后 Node 20.12+ 直接 EINVAL，强制要求
 *   `shell: true`。
 * - `shell: true`：Node 不转义 argv（还有 DEP0190 警告），实测提示词里一个 `&` 就能
 *   注入任意命令。而提示词里拼了收件箱/任务原文——那不是可信字符串。
 *
 * cross-spawn 自己按 PATHEXT 解析出 `.cmd`、自己走 `cmd.exe` 并把每个 argv 按 cmd 的
 * 规则转义（`%`、`&`、引号），调用签名跟原生 spawn 一样。它本来就在依赖树里
 * （electron-builder、@capacitor/cli 都依赖它），加的是一条直接依赖。
 *
 * ⚠️ **cross-spawn 7.1.x 起，走 cmd.exe 的 argv 里不许再有换行。** 7.1.1 在
 * `lib/util/escape.js` 加了 `lineBreakRegExp`，四个转义出口都会抛 `TypeError`
 * （`cannot contain line breaks when executed through cmd.exe`）——那是修
 * GHSA-ghv9-86vm-4v8m 的命令注入。而这里的提示词（`PROMPT` 模板 + scope/delivery
 * 尾巴）天然多行，Windows 上的 npm CLI 又全是 `.cmd` shim（必须过 cmd.exe），
 * 所以**在过 cmd 之前要先把换行压成空格**，见 `flattenForCmd`。别用「钉回 7.0.6」
 * 绕过：7.0.6 在 Windows 批处理里遇到换行并不会安全地把它当普通字符，而是把
 * 命令行拆坏——提示词里拼着用户任务标题（`scopeLine`），那正是这条 GHSA 说的注入面。
 * 注意它的运行时依赖（path-key/shebang-command/shebang-regex/which/isexe）也得进
 * desktop/electron-builder.yml 的 extraResources，不然打包后 ERR_MODULE_NOT_FOUND。
 */
function spawnStaged(spawn: Spawner, invocation: CliInvocation, cwd: string, cli?: string): ChildProcess {
  const { args, command } = invocation;
  const path = !isAbsolute(command) && /[\\/]/.test(command) ? resolve(agentCwd(), command) : command;
  const stagedArgs = flattenForCmd(cli === 'codex' ? [args[0], '--skip-git-repo-check', ...args.slice(1)] : args);
  return spawn(path, stagedArgs, {
    cwd, stdio: 'inherit', detached: spawn === crossSpawn && process.platform !== 'win32',
    env: { ...process.env, AGENT_CWD: cwd, DATA_DIR: join(cwd, 'data'), DEVICE_CONFIG: join(cwd, 'device.json') },
  });
}

/**
 * Windows 上「要经过 cmd.exe 的 argv」把换行压成空格。纯函数、平台可注入，
 * 只为了让 expand.test.ts 能直接钉住这条规则（真跑一遍 cmd 的用例太重）。
 *
 * 为什么必须压平：npm 装的 CLI 是 `.cmd` shim，cross-spawn 只能经 cmd.exe 落地，
 * 而 cmd.exe 的命令行容不下换行——7.1.x 直接拒绝（抛 TypeError），7.0.6 及以前
 * 是静默把命令拆成两截（GHSA-ghv9-86vm-4v8m 说的注入面）。提示词天然多行，
 * 压成一行只是排版变化，词一个不丢；macOS/Linux 不动它。
 */
export function flattenForCmd(args: string[], platform: NodeJS.Platform = process.platform): string[] {
  if (platform !== 'win32') return args;
  return args.map((arg) => arg.replace(/[\r\n]+/g, ' '));
}

function stopCliTree(proc: ChildProcess, realSpawn: boolean): Promise<void> | undefined {
  const pid = proc.pid;
  if (!realSpawn || !pid) {
    proc.kill();
    return;
  }
  const closed = new Promise<void>((done) => proc.once('close', done));
  if (process.platform === 'win32') {
    const killed = new Promise<void>((done) => {
      execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, (error) => {
        if (error && proc.exitCode === null && proc.signalCode === null) {
          console.warn('[expand] 清理 Windows CLI 进程树失败：', error.message);
          proc.kill();
        }
        done();
      });
    });
    return Promise.all([closed, killed]).then(() => {});
  }
  try { process.kill(-pid, 'SIGKILL'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') console.warn('[expand] 清理 CLI 进程组失败：', error);
    proc.kill();
  }
  return closed;
}

function isTransientLaunchError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EAGAIN' || code === 'EINTR' || code === 'EBUSY' || code === 'ETIMEDOUT';
}

export function createAgentRunner(bus?: Bus, spawnFn: Spawner = crossSpawn as Spawner, timeoutMs = TEN_MINUTES, fetchFn: Fetcher = fetch) {
  // 存着 kind 而不只是进程：单飞被拒时要说清「正在跑的是哪件事」——「上一次回顾
  // 还在跑」和「上一次拆解还在跑」，对着一颗刚点的按钮是两种完全不同的解释。
  //
  // 存的是 `stop` 而不是进程本身：两条路（CLI 子进程 / HTTP 请求）中止的方式
  // 不一样，一个 kill、一个 abort，但**单飞锁必须是同一把**——两条路读写的是
  // 同一份 `data/`、同一批 outbox 文件，各锁各的等于没锁。
  let child: { kind: AgentKind; stop: () => void | Promise<void> } | null = null;
  let onSettled: ((transient?: boolean) => void) | undefined;
  let disposed = false;
  let disposing: Promise<void> | undefined;
  // 这次（或最近一次）运行是三件事里的哪一件。runner 自己的每条状态都经
  // `emit()` 发出、自动带上它；mergeOutbox 拿不到 runner 闭包，走的是另一条
  // 路：它在文件监听器里触发时 `bus.lastStatus` 还是这条运行的 running（带着
  // kind），直接从那儿读，见 outbox.ts。启动时补合并历史坏文件时没有正在进行
  // 的运行，kind 缺省、前端回退到通用文案。
  let activeKind: AgentKind | null = null;
  const emit = (status: AgentStatus): void => emitAgentStatus(bus, { ...status, kind: status.kind ?? (activeKind ?? undefined) });

  /**
   * 设置里选了「调接口」时走这条。**只换「谁去想」，别的全不变**：单飞锁、
   * 十分钟超时、agent-status 的六种状态、outbox 文件的校验与合并，跟 CLI
   * 那条路共用同一套，见 `aiApi.ts` 顶上的分工那节。
   *
   * **写出 outbox 文件之后什么状态都不发**，这跟 CLI 那条路的收尾是同一条
   * 规矩（见下面 'exit' 里那段长注释）：合并结果是 `mergeOutbox` 自己广播的，
   * 这里再补一句「完成了」就是拿一句过时的话去盖掉真实结论——合并说校验没过，
   * 用户看到的却是绿色的成功。
   *
   * **也不在这里直接调 `mergeOutbox`**（那样确实能让状态早 200 毫秒到）：
   * `outbox.ts` 已经 import 了这个文件的 `emitAgentStatus`，反过来 import 它
   * 就是一个真的运行时循环依赖。让文件监听器去触发，跟 AI 自己写文件时走的是
   * 同一条路，一个分支都不多。
   */
  function startApi(kind: Exclude<AgentKind, 'ideas' | 'redo'>, scope?: AgentScope, inboxIds?: ReadonlySet<string>): { ok: true } | { ok: false; error: string } {
    const s = readSettings();
    // 当前选中那条记录解析成一次调用要的那几项（地址、密钥、模型名，以及记录里
    // 设了的思考强度）。没选中就是全空，下面 `configProblem` 会如实说「接口地址还没填」。
    const cfg = activeAi(s);

    // 配置有毛病就明确说是哪一格、毛病在哪。不这样的话请求会带着空 model
    // 或者一个含中文的请求头打出去，拿回一句各家措辞都不同的 400、或者 undici
    // 那句 ByteString 异常——用户对着那些话猜不出要去设置里改什么。
    const bad = configProblem(cfg);
    if (bad) {
      const message = `设置里的 AI ${bad}，改好再${WORD[kind]}`;
      emit({ state: 'failed', message });
      return { ok: false, error: message };
    }

    emit({ state: 'running' });
    const ac = new AbortController();
    child = { kind, stop: () => ac.abort() };

    let settled = false;
    const finish = (emitStatus?: () => void, transient = false): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child = null;
      emitStatus?.();
      onSettled?.(transient);
    };

    const timer = setTimeout(() => {
      if (settled) return;
      ac.abort();
      finish(() => emit({ state: 'failed', message: `${WORD[kind]}超过 10 分钟没结束，已经中止` }), true);
    }, timeoutMs);
    timer.unref?.();

    // board 不写 outbox——它回的是一段汇报文本，不是 outbox JSON。走单独的
    // `runBoardViaApi`，拿到文本直接 emit agent-status{ok, message: 文本}。
    // expand/review 走 `runViaApi`：写 outbox 文件、交给 mergeOutbox 判断。
    const run = kind === 'board'
      ? runBoardViaApi(cfg, fetchFn, ac.signal, (msg) => emit({ state: 'ok', message: msg }))
      : runViaApi(kind, cfg, fetchFn, ac.signal, scope, inboxIds);
    void run
      // wrote === false：模型明确回了空数组，等价于 CLI 那条路「跑完了什么都
      // 没写出来」。true 的话一个字都不发，等合并去说。board 路的 runBoardViaApi
      // 内部已经 emit 完了，这里 wrote 恒为 true、不重复发。
      .then((wrote) => finish(wrote ? undefined : () => emit({ state: 'skipped', message: NOTHING[kind] })))
      // 超时那条已经自己发过 failed 了，`finish` 的幂等挡住第二次。
      .catch((e: Error) => finish(() => emit({ state: 'failed', message: `${WORD[kind]}失败：${e.message}` }), e instanceof TransientAiError));

    return { ok: true };
  }

  // `kind` 默认 'expand'：`autoExpand.ts` 只会排拆解，它那条调用不必写这个参数。
  // 回顾没有自动触发，只会从路由上带着显式的 'review' 进来。
  // `scope` 只有回顾和拆细用得上（拆解的对象是收件箱、总览是全局，两者都不属于
  // 任何清单/单条任务）。默认 undefined 就是老行为：扫全部任务。
  // 拆细那条路上 `scope` 是**必须**的——没有它就没有要拆的对象，路由保证一定带上。
  function start(kind: Exclude<AgentKind, 'ideas' | 'redo'> = 'expand', scope?: AgentScope, inboxIds?: ReadonlySet<string>): { ok: true } | { ok: false; error: string } {
    if (disposed) return { ok: false, error: '服务正在退出' };
    if (child) {
      return { ok: false, error: `上一次${WORD[child.kind]}还在跑，等它跑完或者超时（最多 10 分钟）再试一次` };
    }
    // **拆细是四条里唯一必须有范围的**，所以没带范围时**在起进程之前就拒绝**。
    // 不拦的话两边都是坏的：CLI 那条路白起一个进程烧一次额度，接口那条路发一份
    // 空任务表、拿回一句「没有拆细建议」——**而那句话是误导**，他读到的是
    // 「这条可能已经够具体了」，实际是压根没说是哪一条。
    // 路由那一层已经拦了（`/api/breakdown` 的 `taskId` 必填，缺了 400），
    // 这里是第二道，防的是绕过路由直接调 `start('breakdown')`。
    if (kind === 'breakdown' && (scope === undefined || !('taskId' in scope))) {
      return { ok: false, error: '拆细得指名是哪一条任务——这次没带范围，不跑' };
    }
    // 放在任何分流/失败之前——哪怕下一行就因配置或数据目录不一致而 failed，
    // 那条横幅也得带对 kind（「回顾失败」不是「拆解失败」）。
    activeKind = kind;

    // **排在下面 aiSeesSameData 那道守卫之前，是有意的。** 那道守卫是起 CLI
    // 进程之前的一致性门（文档从 agentCwd() 读、数据快照从 dataDir() 读）——
    // 只有 CLI 那条路存在这个岔口（AI 是另一个进程，AGENTS.md 和 workflows/
    // 不在服务的 data/ 里）。调接口这条路上没有第二个目录：模型没有文件系统，
    // 读盘写盘从头到尾都是这个服务自己干的，压根不存在「规则和数据来自两处」
    // 这回事，拿那道守卫拦它是拦错了对象。
    if (readSettings().aiMode === 'api') return startApi(kind, scope, inboxIds);

    // spawnFn 还是默认那个真 `spawn` 的时候，接下来会真的起一个 claude 进程。
    // 它已经不直接读 `agentCwd()` 下的 `data/` 了：那一轮的 `AGENTS.md`、本轮
    // `workflows/<kind>.md` 和数据快照都在起进程之前拷进了临时工作目录（见下面
    // tables 那段）。所以这道闸是一道**起进程之前的一致性门**——文档从
    // `agentCwd()` 读、数据快照从 `dataDir()` 读，两个目录指到不同地方时，这一轮
    // 拿到的是「A 的规则 + B 的数据」，**宁可大声拒绝，也不要交出一份混搭的结果**，
    // 见 store.ts 的 aiSeesSameData 注释里那次真实事故。
    // 测试注入的假 spawner 不受影响：它压根不读磁盘，而所有服务端测试都会把
    // DATA_DIR 指到临时目录，一刀切会把它们全拦下来。
    if (spawnFn === crossSpawn && !aiSeesSameData()) {
      const message = `服务在读 ${dataDir()}，而 AI 会去读 ${agentDataDir()}——两边不是同一份数据，不能${WORD[kind]}。把 DATA_DIR 和 AGENT_CWD 指到同一处再试。`;
      emit({ state: 'failed', message });
      return { ok: false, error: message };
    }

    emit({ state: 'running' });
    // 拿到「running 这条本身」的引用，不是拷贝一份快照——退出时拿它跟
    // `bus.lastStatus` 做引用比较，用来判断「这期间有没有别的 agent-status
    // 落地过」。见下面 'exit' 里的注释：这是 C 的一处回归修复。
    const statusAtStart = bus?.lastStatus;

    const s = readSettings();
    // 和接口模式一样，拆解按本轮各条记录的写入时间解释相对时间。
    const versions = kind === 'expand' ? readInbox().filter((item) => !item.processed && (!inboxIds || inboxIds.has(item.id))) : [];
    const revisionLine = versions.length
      ? `\n本轮仅处理这些收件箱 ID，每项 tasks 必须写与 ID 对应的 inboxVersion：${JSON.stringify(
        Object.fromEntries(versions.map((item) => [item.id, inboxVersion(item)])),
      )}`
      : '';
    const clock = kind === 'expand' ? captureClockLine(versions) : clockLine();
    const tail = `\n${clock}\n${readLastOutboxError() ?? ''}${revisionLine}`;
    let scopedFile: string | undefined;
    let staging: string | undefined;
    let delivered = false;
    let pendingDelivery = false;
    const cleanStaging = () => {
      if (pendingDelivery) return;
      if (scopedFile && !delivered) {
        removeCliOutboxScope(scopedFile);
        removeProposalBasis(scopedFile);
      }
      if (!staging) return;
      try { rmSync(staging, { recursive: true, force: true, maxRetries: 3 }); }
      catch (e) { console.warn('[expand] 清理临时工作目录失败', (e as Error).message); }
    };
    let invocation: CliInvocation;
    let proc: ChildProcess;
    try {
      const tasks = kind === 'expand' ? [] : readTasks();
      const listId = kind === 'review' && scope && 'listId' in scope ? scope.listId : undefined;
      const taskId = kind === 'breakdown' && scope && 'taskId' in scope ? scope.taskId : undefined;
      const visibleTasks = listId !== undefined ? tasks.filter((task) => task.listId === listId)
        : taskId !== undefined ? tasks.filter((task) => task.id === taskId || task.parentId === taskId)
          : tasks;
      if (kind === 'review' || kind === 'breakdown') {
        const proposalTargets = taskId === undefined ? visibleTasks : visibleTasks.filter((task) => task.id === taskId);
        scopedFile = registerCliOutbox(dataDir(), kind, taskId === undefined ? proposalTargets.map((task) => task.id) : [taskId]);
        writeProposalBasis(scopedFile, proposalTargets);
      }
      const delivery = scopedFile
        ? `\n本轮唯一交付路径是 data/${basename(scopedFile)}。按工作流先写该路径加 .tmp，再原子改名。服务会按本轮启动时登记的任务范围校验结果。没有结果时可以不写。`
        : '';

      staging = scopedFile ? cliDeliveryWorkspace(scopedFile) : mkdtempSync(join(tmpdir(), `shiye-${kind}-`));
      mkdirSync(staging, { recursive: true });
      mkdirSync(join(staging, 'workflows'));
      copyFileSync(join(agentCwd(), 'AGENTS.md'), join(staging, 'AGENTS.md'));
      copyFileSync(join(agentCwd(), 'workflows', `${kind}.md`), join(staging, 'workflows', `${kind}.md`));
      const visibleIds = new Set(visibleTasks.map((task) => task.id));
      const tables: Array<[string, Array<{ id: string }>]> = [
        ['inbox', kind === 'expand' ? versions : kind === 'board' ? readInbox().filter((item) => !item.processed) : []],
        ['lists', kind === 'board' ? [] : readLists()],
        ['tasks', visibleTasks],
        ['proposals', scopedFile ? readProposals().filter((item) => visibleIds.has(item.taskId)) : []],
        ['insights', kind === 'review' ? readInsights().filter((item) => listId === undefined
          || (item.taskIds.length > 0 && item.taskIds.every((id) => visibleIds.has(id)))) : []],
      ];
      for (const [table, rows] of tables) {
        const dir = join(staging, 'data', table);
        mkdirSync(dir, { recursive: true });
        for (const row of rows) {
          if (!isSafeId(row.id)) throw new Error('无法复制带有无效 ID 的记录');
          writeFileSync(join(dir, `${row.id}.json`), JSON.stringify(row));
        }
      }
      const prompt = `${scope ? `${PROMPT[kind]}${scopeLine(scope)}` : PROMPT[kind]}${tail}${delivery}`
        + '\n本轮在临时工作目录运行。只读取当前目录里的快照，实际数据由服务管理。';
      invocation = resolveCliInvocation(s, prompt);
      // stdio: 'inherit'，不是默认的 'pipe'——子进程写满管道缓冲区会被阻塞，
      // 'inherit' 把子进程的输出直接接到这个服务自己的控制台（启动器窗口）上。
      proc = spawnStaged(spawnFn, invocation, staging, s.aiCli);
    } catch (e) {
      cleanStaging();
      const message = `没能启动 AI：${(e as Error).message}——命令行工具路径对不对、登录着没有，都在设置「AI 拆解」那页`;
      emit({ state: 'failed', message });
      onSettled?.(isTransientLaunchError(e));
      return { ok: false, error: message };
    }

    let settled = false;
    let stopping: Promise<void> | undefined;
    const stop = (timeout: boolean): void | Promise<void> => {
      if (stopping || settled) return stopping;
      settled = true;
      clearTimeout(timer);
      const finish = () => {
        cleanStaging();
        child = null;
        if (timeout) {
          emit({ state: 'failed', message: `${WORD[kind]}超过 10 分钟没结束，已经中止` });
          onSettled?.(true);
        }
      };
      const stopped = stopCliTree(proc, spawnFn === crossSpawn);
      if (stopped) return stopping = stopped.then(finish);
      finish();
    };
    child = { kind, stop: () => stop(false) };
    const timer = setTimeout(() => { void stop(true); }, timeoutMs);
    timer.unref?.();

    // spawn 本身失败（比如 cli 工具不在 PATH）走 'error' 事件，不是同步抛异常——
    // Node 的 child_process 文档明确这一点，上面 try/catch 只挡得住参数错误那一类。
    proc.on('error', (e: NodeJS.ErrnoException) => {
      if (settled) return;
      cleanStaging();
      settled = true;
      clearTimeout(timer);
      child = null;
      // 这是「没装对应 CLI」最常见的现场。**得把另一条路说出来**：设置里
      // 改成「调接口」就不需要这个命令行了，而光看这句报错的人不会知道有这个选项。
      const message = e.code === 'ENOENT'
        ? `AI 命令行工具没找到，确认 ${invocation.displayName} 在 PATH 里；或者去设置 → AI 拆解，改成「调接口」。不想配 AI 的话，收件箱每条下面的「变成任务」也能直接建任务。`
        : `启动 AI 失败：${e.message}`;
      emit({ state: 'failed', message });
      onSettled?.(isTransientLaunchError(e));
    });

    proc.on('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child = null;

      if (code !== 0) {
        emit({ state: 'failed', message: `AI 进程退出码 ${code}——多半是命令行工具的登录或额度问题；也可以换「调接口」那条路` });
      } else if (kind === 'board' && staging) {
        const report = takeBoardReport(join(staging, 'data'));
        if (report) emit({ state: 'ok', message: report });
        else emit({ state: 'skipped', message: NOTHING[kind] });
      } else if (scopedFile && staging) {
        try {
          const dir = join(staging, 'data');
          const name = basename(scopedFile);
          const files = readdirSync(dir, { withFileTypes: true })
            .filter((file) => file.isFile() && OUTBOX_RE.test(file.name));
          if (files.some((file) => file.name !== name)) throw new Error(`AI 使用了错误的交付文件名，本轮只接收 data/${name}`);
          if (files.length) {
            pendingDelivery = true;
            publishCliDelivery(scopedFile, true);
            delivered = true;
            pendingDelivery = false;
          } else if (bus?.lastStatus === statusAtStart) emit({ state: 'skipped', message: NOTHING[kind] });
        } catch (e) {
          const message = (e as Error).message;
          emit({ state: 'failed', message: pendingDelivery ? `交付发布失败，原结果已保留：${message}` : message });
        }
      } else if (staging) {
        try {
          const dir = join(staging, 'data');
          const snapshot = new Map(versions.map((item) => [item.id, inboxVersion(item)]));
          const seen = new Set<string>();
          const entries = readdirSync(dir, { withFileTypes: true })
            .filter((file) => file.isFile() && OUTBOX_RE.test(file.name))
            .sort((a, b) => a.name.localeCompare(b.name))
            .flatMap(({ name }) => extractJson(readFileSync(join(dir, name), 'utf8')));
          for (const raw of entries) {
            const entry = raw as Record<string, unknown> | null;
            const id = entry?.inboxId;
            if (!entry || typeof id !== 'string' || seen.has(id) || !snapshot.has(id)
              || entry?.inboxVersion !== snapshot.get(id) || !Array.isArray(entry.tasks)
              || 'updates' in entry || 'insights' in entry) {
              throw new Error('拆解结果重复或超出了本轮提交的记录范围');
            }
            seen.add(id);
          }
          if (entries.length) writeOutboxFile(entries);
          else if (bus?.lastStatus === statusAtStart) emit({ state: 'skipped', message: NOTHING.expand });
        } catch (e) {
          emit({ state: 'failed', message: (e as Error).message });
        }
      }
      // 不管上面发没发、发了哪一条：这次运行到此彻底结束了，单飞锁也已经解开
      // （`child = null` 在上面）。这是 autoExpand.ts 用来判断「要不要重新算一次
      // 排期」的唯一可靠信号——`agent-status` 的 ok/failed/skipped 不够：合并
      // 成功时 mergeOutbox 在子进程还没退出、`isRunning()` 还是 true 的时候就
      // 广播了 ok，autoExpand 那时候看到「还在跑」直接放弃评估；等到子进程真的
      // 退出，上面这段逻辑因为「已经有别的状态说过话了」什么都不发，如果没有这个
      // 钩子，运行期间冒出来的新条目就再也没有任何东西触发重新排期，一直卡到
      // 下一次凑巧的收件箱变化。
      cleanStaging();
      onSettled?.();
    });

    return { ok: true };
  }

  function startJsonJob(
    kind: 'ideas' | 'redo', data: unknown, prompt: string, save: (value: unknown) => Pick<AgentStatus, 'message' | 'actionCount'>,
  ): { ok: true } | { ok: false; error: string } {
    if (disposed) return { ok: false, error: '服务正在退出' };
    if (child) return { ok: false, error: 'AI 正在运行，请稍后再试' };
    activeKind = kind;
    const settings = readSettings();
    const cfg = activeAi(settings);
    const bad = settings.aiMode === 'api' && configProblem(cfg);
    if (bad) return { ok: false, error: `设置里的 AI ${bad}` };
    const ac = new AbortController();
    let temp: string | undefined;
    let settled = false;
    let timingOut = false;
    let stopping: Promise<void> | undefined;
    const finish = (result: () => void, timedOut = false) => {
      if (settled || (timingOut && !timedOut)) return;
      settled = true;
      clearTimeout(timer);
      child = null;
      try { result(); }
      catch (e) { emit({ state: 'failed', message: (e as Error).message }); }
      finally {
        // The directory was created for this run by mkdtempSync.
        if (temp) {
          try { rmSync(temp, { recursive: true, force: true, maxRetries: 3 }); }
          catch (e) { console.warn('[ideaReview] 清理临时工作目录失败', (e as Error).message); }
        }
        onSettled?.();
      }
    };
    const complete = (raw: string) => {
      emit({ state: 'ok', ...save(extractJson(raw)) });
    };
    const stop = (terminate: () => void | Promise<void>, timeout: boolean): void | Promise<void> => {
      if (stopping || settled) return stopping;
      timingOut = true;
      clearTimeout(timer);
      const completeStop = () => finish(() => {
        if (timeout) emit({ state: 'failed', message: `${WORD[kind]}超过 10 分钟，已经中止` });
      }, true);
      const stopped = terminate();
      if (stopped) return stopping = stopped.then(completeStop);
      completeStop();
    };
    let terminate: () => void | Promise<void> = () => ac.abort();
    const timer = setTimeout(() => { void stop(terminate, true); }, timeoutMs);
    timer.unref?.();
    emit({ state: 'running' });

    if (settings.aiMode === 'api') {
      child = { kind, stop: () => stop(terminate, false) };
      void chat(cfg, [
        { role: 'system', content: prompt },
        { role: 'user', content: JSON.stringify(data) },
      ], fetchFn, ac.signal)
        .then((raw) => finish(() => complete(raw)))
        .catch((e: Error) => finish(() => { throw e; }));
    } else {
      try {
        temp = mkdtempSync(join(tmpdir(), 'shiye-analysis-'));
        writeFileSync(join(temp, 'records.json'), JSON.stringify(data));
        const invocation = resolveCliInvocation(settings,
          `${prompt} 读取当前目录的 records.json，把 JSON 数组写到当前目录的 review.json。`);
        const proc = spawnStaged(spawnFn, invocation, temp, settings.aiCli);
        terminate = () => stopCliTree(proc, spawnFn === crossSpawn);
        child = { kind, stop: () => stop(terminate, false) };
        const report = join(temp, 'review.json');
        proc.once('error', (e) => finish(() => { throw e; }));
        proc.once('exit', (code) => finish(() => {
          if (code !== 0) throw new Error(`AI 进程退出码 ${code}`);
          if (!existsSync(report)) emit({ state: 'skipped', message: NOTHING[kind] });
          else complete(readFileSync(report, 'utf8'));
        }));
      } catch (e) {
        finish(() => { throw e; });
        return { ok: false, error: (e as Error).message };
      }
    }
    return { ok: true };
  }

  function startIdeas(weekly = false) {
    if (disposed) return { ok: false as const, error: '服务正在退出' };
    if (child) return { ok: false as const, error: 'AI 正在运行，请稍后再试' };
    const input = ideaReviewInput(weekly);
    if (!input) return weekly ? { ok: true as const } : { ok: false as const, error: '没有新增或修改的记录' };
    const { changed, context, previous } = input;
    return startJsonJob('ideas', { changed, context, previous }, ideaReviewPrompt, (value) => {
      saveIdeaReview(input, value);
      return { message: '已保存到「回顾 → 想法回顾」' };
    });
  }

  function startRedo(source: InboxItem, note: string) {
    const tasks = readTasks().filter(({ id }) => source.taskIds.includes(id));
    const actions = source.actions?.filter(({ dismissed, preview }) => !dismissed && !preview)
      .map(({ title, reason }) => ({ title, reason })) ?? [];
    const currentTasks = tasks.map(({ id, title, notes, status, due, startAt, endAt, plannedOn, reminders, subtasks }) =>
      ({ id, title, notes, status, due, startAt, endAt, plannedOn, reminders, subtasks }));
    return startJsonJob('redo', {
      record: { id: source.id, createdAt: source.createdAt, text: source.text, analysisNotes: source.analysisNotes ?? [] },
      note, tasks: currentTasks, actions,
    }, `${redoPreviewPrompt}\n${captureClockLine([source])}`, (value) => {
      const count = saveRedoPreview(source, tasks, note, value);
      return count
        ? { message: `有 ${count} 项重新拆解预览待确认`, actionCount: count }
        : { message: '这一轮没有新的拆解建议' };
    });
  }

  return {
    start,
    startIdeas,
    startRedo,
    dispose: () => {
      if (disposing) return disposing;
      disposed = true;
      onSettled = undefined;
      disposing = Promise.resolve(child?.stop()).then(() => {});
      return disposing;
    },
    isRunning: () => child !== null,
    /** autoExpand.ts 用来在「这次运行彻底结束」（正常退出/非零退出/spawn 报错/
     * 超时被杀，四种情况都算）时重新评估要不要排下一次——见上面 'exit' 里的
     * 长注释。只需要最后设置的这一个回调，不用支持多个订阅者。 */
    setOnSettled: (fn: (transient?: boolean) => void) => { onSettled = fn; },
  };
}

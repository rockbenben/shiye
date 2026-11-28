import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentKind } from './expand.js';
import { inboxVersion } from './inboxVersion.js';
import { localDay } from './dateOnly.js';
import type { AiThinkingLevel, InboxItem, Task } from './model.js';
import {
  agentCwd, nowIso, readInbox, readInsights, readLastOutboxError, readLists, readProposals, readTasks, writeOutboxFile,
} from './store.js';

/**
 * 「这次只回顾某一份清单」。一个项目一份清单，所以这就是「只看这个项目」。
 *
 * 为什么值得有：回顾默认扫全部任务，而 `aiMode: 'api'` 那条路是把**任务全文塞进
 * 提示词**的（见 `aiApi.ts` 的 `buildMessages`）——任务攒到几百条之后，每问一次
 * 「035 这摊怎么样了」都要为另外几百条不相干的任务付一次 token。筛一道，快也便宜。
 */
export interface ReviewScope {
  listId: string;
  /** 清单名。只用来把话说清楚（提示词里、界面上），判据一律用 `listId`。 */
  listName: string;
}

/**
 * 「这次只拆细这一条」。**跟 `ReviewScope` 是两件事，不是它的一个特例**——
 * 那边收窄的是「看哪一批任务」（一份清单，一个项目），这边收窄的是「只处理
 * 这一条」。产出的形状也不一样：拆细只提 `subtasks` 一个字段，不产 `insights`。
 *
 * 形状不同就写两个接口，不合成一个「一堆可选字段」的袋子——那种袋子里
 * 「两个都填了」和「一个都没填」都是能表达出来的状态，而两种都没有意义。
 */
export interface BreakdownScope {
  taskId: string;
  /** 任务标题。只用来把话说清楚（提示词里），判据一律用 `taskId`。 */
  taskTitle: string;
}

/** 叫起 AI 时收窄到的范围。不给就是全量。 */
export type AgentScope = ReviewScope | BreakdownScope;

/**
 * 范围那句话**只写这一份**，CLI 和 API 两条路共用。
 *
 * 两边各写一句的话，措辞迟早分叉：一边说「只看」一边说「优先看」，而模型对这两个
 * 词的服从度差得远——那种分叉在界面上没有任何地方看得出来，只会表现成「有时候
 * 它还是提了别的清单的建议」。
 *
 * 接口模式先按范围读取任务，写 outbox 前用本次发送的任务 ID 核对回顾结果。
 * CLI 进程按提示词自行读取文件，指定清单回顾通过专用 outbox 交付并核对范围。
 *
 * ## 判据是 `'taskId' in scope`
 *
 * 两个形状的必填键互不相交，TypeScript 收得窄，不需要额外的标签字段。
 * **代价写在这儿：给 `ReviewScope` 加字段时别加 `taskId`**——加了这个判据会静默
 * 反过来（清单范围被说成单条任务的范围），而表现只是「模型收到一句错的范围说明」，
 * 没有任何东西会报错。`aiApi.test.ts` 里有一条盯着这句话两半都对。
 */
export function scopeLine(scope: AgentScope): string {
  if ('taskId' in scope) {
    return `这次只处理任务「${scope.taskTitle}」（id 为 ${scope.taskId}）这一条，`
      + '别的任务这次一概不看，也不要对它们提建议或观察。';
  }
  return `这次只回顾清单「${scope.listName}」（listId 为 ${scope.listId}）里的任务，`
    + '别的清单和不属于任何清单的这次一概不看，也不要对它们提建议或观察。';
}

/**
 * 「不装 Claude Code 也能用 AI」的那条路：调一次 OpenAI 兼容的对话接口。
 *
 * ## 为什么一个客户端就够，不用 subtitle-translator 那种 provider 注册表
 *
 * 那边那份 provider 注册表是因为它还要接 DeepL、Azure Translate、Yandex 这些
 * **各说各话的机翻协议**。这边要的全是 LLM，而现在但凡是个 LLM 服务都提供
 * OpenAI 兼容端点——**Google AI Studio / Gemini 也有**
 * （`generativelanguage.googleapis.com/v1beta/openai/`），DeepSeek、通义、
 * 智谱、OpenRouter、硅基流动、以及本机的 Ollama / LM Studio 同理。所以这里
 * 只写一份 `fetch`，「支持哪几家」退化成界面上几个预置地址，而地址框本来就
 * 能自己填，填什么都行。
 *
 * ## 跟 `expand.ts` 那条 CLI 路的分工
 *
 * CLI 那条起的是一个 **agent**：它自己读 `AGENTS.md`、自己读 `data/inbox/`、
 * 自己写 `data/outbox-*.json`。纯对话接口读不了文件也写不了文件，所以这条路
 * 把两头的活儿接过来——**服务读盘、服务写盘，模型只负责中间那一步想**。
 * `workflows/expand.md` 的三步里，Step 1 和 Step 3 本来就是机械的，能接。
 *
 * 接过来之后，outbox 的校验、合并、SSE 状态、单飞锁、超时**一个字都不用改**：
 * 这条路写出来的文件跟 AI 自己写的长得一模一样，走的是同一个文件监听器。
 *
 * ## 规则不在这个文件里
 *
 * 提示词是**当场读 `AGENTS.md` 和 `workflows/*.md` 原文**拼的，不在这里抄一份
 * 精简版。抄一份的话，两条路（CLI / API）就会因为「有一边改了另一边忘了改」
 * 慢慢给出不同的拆解结果，而界面上没有任何地方会提示这种分叉。
 */

/** 一次调用要的配置。`apiKey` 空串 = 不带 Authorization 头（本机 Ollama 那类不要钥匙）。 */
export interface AiConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  thinking?: AiThinkingLevel;
  thinkingParams?: Record<string, unknown>;
}

/** 构造合并到对话请求体里的思考强度参数（核心字段仍在调用处兜底覆盖）。 */
export function thinkingPayload(cfg: AiConfig): Record<string, unknown> {
  if (cfg.thinkingParams && Object.keys(cfg.thinkingParams).length > 0) {
    return cfg.thinkingParams;
  }
  if (cfg.thinking) {
    return { reasoning_effort: cfg.thinking === 'off' ? 'none' : cfg.thinking };
  }
  return {};
}

/** 测试用换掉真的 `fetch`。 */
export type Fetcher = typeof fetch;

const CHAT_PATH = '/chat/completions';

/**
 * 把用户填的地址补成能 POST 的那个。
 *
 * 三种填法都得认：完整地址（`…/v1/chat/completions`）、base（`…/v1`）、
 * 光一个域名。**光域名时补的是 `/v1/chat/completions` 而不是
 * `/chat/completions`**——`https://api.openai.com` 是最常见的一种手滑，补错了
 * 会 404，而 404 的报错里看不出少的是哪一段。
 */
export function chatUrl(baseUrl: string): string {
  const u = baseUrl.trim().replace(/\/+$/, '');
  if (u.endsWith(CHAT_PATH)) return u;
  // 有没有路径：`https://host` / `https://host/` 之外都算有。
  const path = u.replace(/^https?:\/\/[^/]+/i, '');
  return path === '' ? `${u}/v1${CHAT_PATH}` : u + CHAT_PATH;
}

/**
 * 从回复正文里抠出那段 JSON。
 *
 * **不用 `response_format: json_object`**：一来不是每家都支持（本机跑的
 * llama.cpp、部分中转都不认，报的还是 400 而不是忽略），二来 outbox 的形状是
 * 一个**数组**，而 `json_object` 模式按规范只能回对象——为了迁就它得让模型包
 * 一层 `{"entries": […]}`，那就在 `AGENTS.md` 说的形状和实际要的形状之间多了
 * 一层只有这个文件知道的翻译。宁可在这儿多写十行容错。
 *
 * 容三件事：三反引号围栏、JSON 前后多说的两句话、以及包了一层单键对象
 * （模型即使没被要求也爱包 `{"entries": …}` / `{"tasks": …}`）。
 */
export function extractJson(text: string): unknown[] {
  const stripped = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(stripped);
  const body = (fenced ? fenced[1] : stripped).trim();

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    // 前后有闲话：从第一个方括号/花括号截到最后一个。
    const from = body.search(/[[{]/);
    const to = Math.max(body.lastIndexOf(']'), body.lastIndexOf('}'));
    if (from < 0 || to <= from) throw new Error('AI 的回复里没有 JSON——多半是它多说了几句闲话；再拆一次，还不行就把模型换回设置里默认的');
    parsed = JSON.parse(body.slice(from, to + 1));
  }

  if (Array.isArray(parsed)) return parsed;
  // 包了一层：只认「有且仅有一个键，值是数组」，多个键说不清该拆哪个。
  if (parsed && typeof parsed === 'object') {
    const vals = Object.values(parsed as Record<string, unknown>);
    if (vals.length === 1 && Array.isArray(vals[0])) return vals[0];
  }
  throw new Error('AI 回的 JSON 不是数组——外面那层得只有一个键、值是数组（比如 {"tasks": [...]}）');
}

/** 读一份规则原文。缺文件时回空串而不是抛——少一份规则该由模型的产出去暴露，不该让整次调用死在读盘上。 */
const rules = (file: string): string => {
  const p = join(agentCwd(), file);
  return existsSync(p) ? readFileSync(p, 'utf8') : '';
};

/**
 * 这条路专属的收尾指令：把 `workflows/*.md` 里「你自己写 outbox 文件」那步改口。
 *
 * 上面两份规则是**原文照贴**的，里面明确写着让 AI 自己写
 * `data/outbox-<unique>.json`。这次它没有文件系统，所以必须在最后显式说清楚
 * 谁来写——不说的话模型会回一句「我已经写好了 outbox-20260830.json」然后什么
 * 都没有，而这种失败在界面上跟「AI 判断没什么好拆的」长得一模一样。
 */
const HANDOFF = `
---

# 这次调用的特殊之处（覆盖上面关于写文件的部分）

你这次**没有文件系统**，也没有任何工具可用。上面规则里说的「读 \`data/…\`」，
需要的内容已经原样贴在下面的用户消息里了；说的「写 \`data/outbox-<unique>.json\`」
这一步由服务代劳。

所以你要做的只有一件事：**把那个 JSON 数组作为回复正文直接发回来。**

- 只回 JSON，不要有任何开场白、解释、总结
- 不要用三反引号围栏包起来
- 数组本身的形状、每个对象的字段规则，完全照上面的规则来，一个字都不要改
- 没有任何东西可产出时回空数组 \`[]\`，不要凭空造
`;

/** 未引用随手记的工作流以服务的本地时钟为准。 */
export const clockLine = (): string => {
  const d = new Date();
  const week = '日一二三四五六'[d.getDay()];
  return `现在是 ${nowIso()}（本地时间 ${d.toLocaleString('zh-CN')}，周${week}）。所有相对日期以此为准。`;
};

export function captureClockLine(records: Pick<InboxItem, 'id' | 'createdAt'>[]): string {
  const anchors = records.map(({ id, createdAt }) => {
    const at = new Date(createdAt);
    if (!Number.isFinite(at.getTime())) return { id, createdAt };
    const tomorrow = new Date(at.getFullYear(), at.getMonth(), at.getDate() + 1);
    return {
      id,
      createdAt,
      本地记录时间: at.toLocaleString('zh-CN'),
      明天: localDay(tomorrow),
      半小时后: new Date(at.getTime() + 30 * 60_000).toISOString(),
    };
  });
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return [
    '每条随手记的相对日期和时刻都以该条记录自己的 createdAt 为准。跨天处理、重试和重新拆解也使用同一个记录时间。',
    '按记录 ID 查找以下时间基准。明天从记录所在的本地日期进一天，半小时后从记录时刻加 30 分钟。',
    '下面的时刻只供解释原文中的相对时间。记录时间无效时，保留原话，省略无法确定的时间字段。',
    `本地时区：${zone}。时间基准：${JSON.stringify(anchors)}`,
  ].join('\n');
}

type ChatMessage = { role: 'system' | 'user'; content: string };

/** 组装本次模型请求，同时记录指定清单回顾实际发送的任务范围。 */
function prepareMessages(kind: Exclude<AgentKind, 'ideas' | 'redo'>, scope?: AgentScope, pendingInbox?: InboxItem[]): {
  messages: ChatMessage[];
  reviewTaskIds?: ReadonlySet<string>;
  proposalTargets?: Task[];
} {
  const workflow = kind === 'expand' ? 'workflows/expand.md'
    : kind === 'board' ? 'workflows/board.md'
      : kind === 'breakdown' ? 'workflows/breakdown.md'
        : 'workflows/review.md';
  // board 的 HANDOFF 跟 expand/review 不一样：它不写 outbox，要的是一段汇报文本。
  // 必须把「不写文件」说死：board.md 的 Step 3 默认让命令行路把汇报写进
  // `data/.board-report.md`，接口路模型也读得到那一段，不压住它就可能照着写，
  // 而这边没人会去读那个文件（runBoardViaApi 只认返回文本）。
  const handoff = kind === 'board'
    ? '\n\n---\n\n你这次走的是接口路、没有文件系统：不要写任何文件（尤其不要写 `data/.board-report.md`——那是命令行路的交付方式，写了这边没人读）、不写任何 outbox。把 [workflows/board.md](./workflows/board.md) Step 3 那段「汇报」直接作为消息内容返回，不要包 JSON、不要包 markdown 代码块——纯文本就行。\n'
    : HANDOFF;
  const system = `${rules('AGENTS.md')}\n\n---\n\n${rules(workflow)}${handoff}`;

  const j = (label: string, v: unknown): string => `## ${label}\n\n${JSON.stringify(v, null, 2)}`;
  const records = kind === 'expand' ? pendingInbox ?? readInbox().filter((x) => !x.processed) : [];
  const parts = [kind === 'expand' ? captureClockLine(records) : clockLine(), ''];
  let reviewTaskIds: ReadonlySet<string> | undefined;
  let proposalTargets: Task[] | undefined;
  // 上次 outbox 校验失败的提示——跟 CLI 路对齐，两路都让 AI 看得到上次的错，
  // self-correcting 才闭合。`readLastOutboxError` 在 store.ts。
  const lastError = readLastOutboxError();
  if (lastError) parts.push(lastError, '');

  if (kind === 'expand') {
    parts.push(j('data/inbox/ 里 processed: false 的条目', records));
    parts.push('', j('data/lists/（填 listId 用，对不上就写 null）', readLists()));
  } else if (kind === 'board') {
    // board 只看 tasks 和 inbox（见 workflows/board.md Step 1），不读
    // proposals/insights——它是只读总览，不需要那些。不收 scope：board 是全局总览。
    parts.push(j('data/tasks/', readTasks()));
    parts.push('', j('data/inbox/ 里 processed: false 的条目', readInbox().filter((x) => !x.processed)));
  } else if (kind === 'breakdown') {
    // **这一支的全部意义就是「只发这一条」**：拆细问的是「这件事的第一步是什么」，
    // 答案只取决于这一条任务的标题、备注和现有的子任务——把另外几百条塞进来，
    // 既贵又会让模型开始做跨任务的判断（那是回顾的活儿，不是拆细的）。
    //
    // 直接子任务（`parentId` 指着它的那些）**要带上**：一条项目型的任务，它的
    // 「下一步」可能已经以子任务的形式躺在下面了，不带的话模型会提一条已经存在
    // 的步骤；而且哪些步骤已经carved off 了，正是「还差哪一步」的前提。
    const tasks = readTasks();
    const id = scope && 'taskId' in scope ? scope.taskId : null;
    // `id === null`（**压根没带范围**）跟「带了个查不到的 id」一样落成空数组，
    // 不退回全量。唯一的合法调用方是 `POST /api/breakdown`，它保证 `taskId` 一定
    // 在（`app.ts` 那条路由上写着「不做『不带就扫全部』那种退路」）；真走到这儿
    // 说明有人绕开路由直接调了——这时候把全部任务发出去，等于给模型一次
    // 「随便挑一条改」的机会（`updates` 里带着 id，挑错了建议就真提在别的任务上），
    // 而拆细恰恰是四条里唯一「没有宾语就不成立」的那一件。
    const mine = id === null ? [] : tasks.filter((t) => t.id === id || t.parentId === id);
    proposalTargets = mine.filter((t) => t.id === id);
    if (scope && 'taskId' in scope) {
      parts.push(scopeLine(scope), '', '（下面这份 data/tasks/ 已经按这个范围筛过了——只有这一条，加上它现有的子任务。）', '');
    }
    parts.push(j('data/tasks/（这一条，以及它现有的子任务）', mine));
    parts.push('', j('data/lists/', readLists()));
    // proposals 照发：AGENTS.md 说「已经挂着待决建议的任务直接跳过」，而拆细这一条
    // 尤其要紧——同一张卡上摆两条「加子任务」的建议，他得先分辨哪条是哪条。
    // **insights 不发**：拆细不产观察（见 workflows/breakdown.md），模型不需要
    // 为了「别重复说过的话」去读一份它这一轮既不会写、也用不上的东西。
    const proposals = readProposals().filter((p) => !p.dismissed && mine.some((t) => t.id === p.taskId));
    parts.push('', j(`data/proposals/（这条任务上你以前提过、他还没处理的建议）${proposals.length === 0 ? '（无）' : ''}`, proposals));
  } else {
    // **范围既要说、也要真的筛掉。** 只说不筛，那几百条不相干的任务照样进提示词，
    // 省钱那一半就没了；只筛不说，模型看到的是一份「全部任务」，会拿一份残缺的
    // 数据去下「你手上只有三件事」这种跨任务判断。
    const tasks = readTasks();
    // 发送内容和验收范围取同一次快照。请求期间移入的任务未提交给模型。
    const list = scope && 'listId' in scope ? scope : null;
    const mine = list ? tasks.filter((t) => t.listId === list.listId) : tasks;
    proposalTargets = mine;
    if (list) {
      parts.push(scopeLine(list), '', `（下面这份 data/tasks/ 已经按这个范围筛过了、全部 ${tasks.length} 条里的 ${mine.length} 条；proposals 和 insights 同样按这个范围筛过了。）`, '');
      // 保留本清单已忽略的历史，按状态区分待决建议与已否决的意见。
      const scopeTaskIds = new Set(mine.map((t) => t.id));
      reviewTaskIds = scopeTaskIds;
      const proposals = readProposals().filter((p) => scopeTaskIds.has(p.taskId));
      const insights = readInsights().filter((i) =>
        i.taskIds.length > 0 && i.taskIds.every((id) => scopeTaskIds.has(id)));
      parts.push(j('data/tasks/', mine));
      parts.push('', j('data/lists/', readLists()));
      const propNote = proposals.length === 0 ? '（按范围筛过后无）' : '';
      parts.push('', j(`data/proposals/（按清单筛选，dismissed: true 表示已忽略，其余为待决）${propNote}`, proposals));
      const insNote = insights.length === 0 ? '（按范围筛过后无）' : '';
      parts.push('', j(`data/insights/（按清单筛选，dismissedAt 非空表示已忽略）${insNote}`, insights));
    } else {
      parts.push(j('data/tasks/', mine));
      parts.push('', j('data/lists/', readLists()));
      parts.push('', j('data/proposals/（你以前提过、他还没处理的建议）', readProposals()));
      parts.push('', j('data/insights/（你以前提过的跨任务观察）', readInsights()));
    }
  }

  return {
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: parts.join('\n') },
    ],
    reviewTaskIds,
    proposalTargets,
  };
}

export function buildMessages(kind: Exclude<AgentKind, 'ideas' | 'redo'>, scope?: AgentScope, pendingInbox?: InboxItem[]): ChatMessage[] {
  return prepareMessages(kind, scope, pendingInbox).messages;
}

/** 接口回来的形状，只取用得上的两处。 */
interface ChatResponse {
  choices?: Array<{ message?: { content?: unknown } }>;
  error?: { message?: unknown };
}

/**
 * 调一次接口，回模型说的那段文本。
 *
 * 报错**带上响应正文的前 300 字**：OpenAI 兼容的各家在钥匙错、模型名错、余额
 * 不足时回的都是 4xx + 一段各不相同的 JSON，只报状态码的话用户在界面上看到
 * 「AI 失败：401」，既不知道是钥匙错还是没充值，也不知道该改哪一格。
 */
export class TransientAiError extends Error {}

export async function chat(cfg: AiConfig, messages: ChatMessage[], fetchFn: Fetcher, signal: AbortSignal): Promise<string> {
  const url = chatUrl(cfg.baseUrl);
  let res: Response;
  try {
    res = await fetchFn(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}),
      },
      body: JSON.stringify({ ...thinkingPayload(cfg), model: cfg.model, messages, stream: false }),
      signal,
    });
  } catch (e) {
    // **连不上时 undici 只说一句 `fetch failed`**，这句话对着一个填错的地址等于
    // 什么都没说。跟上面 ByteString 那条同一类：不翻译的话，用户拿到的是运行时
    // 的内部措辞，而不是「我该改哪一格」。地址原样报出来——他能一眼看出是不是
    // 少了 `/v1`、端口写错了，或者本机那个模型压根没起。
    const name = (e as Error).name;
    const code = (e as { cause?: { code?: string } })?.cause?.code;
    const Failure = code === 'ENOTFOUND' || code === 'ERR_INVALID_ARG_VALUE' || code?.includes('CERT')
      ? Error : TransientAiError;
    if (name === 'TimeoutError' || name === 'AbortError') throw new Failure(`连 ${url} 超时了——确认那个地址上的服务还活着；本机跑的模型先看它是不是没启动`);
    throw new Failure(`连不上 ${url}（${(e as Error).message}）——检查地址有没有写错；本机跑的模型确认它已经启动`);
  }

  const retryableStatus = res.status === 408 || res.status === 429 || res.status >= 500;
  let raw: string;
  try {
    raw = await res.text();
  } catch (e) {
    const Failure = res.ok || retryableStatus ? TransientAiError : Error;
    throw new Failure('读取 AI 接口响应失败：' + (e as Error).message);
  }
  if (!res.ok) {
    const Failure = retryableStatus ? TransientAiError : Error;
    throw new Failure(`接口回了 ${res.status}——先看模型名、密钥和地址对不对；下面是它的原文：${raw.slice(0, 300)}`);
  }

  let data: ChatResponse;
  try {
    data = JSON.parse(raw) as ChatResponse;
  } catch {
    throw new Error(`接口回的不是 JSON——地址是不是指到网页首页了？OpenAI 兼容接口要带 /v1；下面是它的原文：${raw.slice(0, 300)}`);
  }
  if (typeof data.error?.message === 'string') throw new Error(`接口回了一个错误：${data.error.message}——多半是模型名或密钥的问题，先看设置里那两格`);

  const content = data.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) throw new Error('接口回的内容是空的——这个模型可能不接这套指令，换一个模型或换回默认的试试');
  return content;
}

/**
 * 走一遍完整的一次：读盘拼提示词 → 调接口 → 把结果写成 outbox 文件。
 *
 * 回 `false` 表示模型明确说「没什么可产出」（空数组）——那是 `skipped`，不是
 * 失败，跟 CLI 那条路「跑完了但没写出任何文件」是同一件事，界面上不该标红。
 */
export async function runViaApi(kind: Exclude<AgentKind, 'ideas' | 'redo'>, cfg: AiConfig, fetchFn: Fetcher, signal: AbortSignal, scope?: AgentScope, inboxIds?: ReadonlySet<string>): Promise<boolean> {
  const pending = kind === 'expand' ? readInbox().filter((item) => !item.processed && (!inboxIds || inboxIds.has(item.id))) : undefined;
  const versions = new Map(pending?.map((item) => [item.id, inboxVersion(item)]));
  const { messages, reviewTaskIds, proposalTargets } = prepareMessages(kind, scope, pending);
  const entries = extractJson(await chat(cfg, messages, fetchFn, signal));
  signal.throwIfAborted();
  if (entries.length === 0) return false;
  const checked = entries.map((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('AI 返回的条目必须是对象');
    const entry = raw as Record<string, unknown>;
    if (kind === 'expand') {
      const version = typeof entry.inboxId === 'string' ? versions.get(entry.inboxId) : undefined;
      if (!version || !Array.isArray(entry.tasks)) throw new Error('AI 拆解指向了本次未提交的收件箱条目');
      return { ...entry, inboxVersion: version };
    }
    if (kind === 'breakdown') {
      const valid = scope && 'taskId' in scope && Object.keys(entry).length === 1 && Array.isArray(entry.updates)
        && entry.updates.every((item) => item?.id === scope.taskId && item.patch
          && Object.keys(item.patch).length === 1 && Array.isArray(item.patch.subtasks));
      if (!valid) throw new Error('拆细结果只能建议修改目标任务的子任务');
    }
    if (kind === 'review' && ('tasks' in entry || 'inboxId' in entry)) throw new Error('回顾结果只能提交建议和观察');
    if (reviewTaskIds) {
      if (Array.isArray(entry.updates) && entry.updates.some((update) => !reviewTaskIds.has(update?.id))) {
        throw new Error(`回顾结果第 ${index + 1} 项的建议目标不在本次清单范围内`);
      }
      if (Array.isArray(entry.insights) && entry.insights.some((insight) =>
        Array.isArray(insight?.taskIds) && insight.taskIds.some((id: unknown) => typeof id !== 'string' || !reviewTaskIds.has(id)))) {
        throw new Error(`回顾结果第 ${index + 1} 项的观察引用了本次清单范围外的任务`);
      }
    }
    return entry;
  });
  writeOutboxFile(checked, proposalTargets);
  return true;
}

/**
 * board 走 API 路：跟 `runViaApi` 不一样，它不写 outbox——board 回的是一段汇报
 * 文本（见 `workflows/board.md` Step 3），直接当 agent-status 的 message 广播。
 *
 * `emitAgentStatus` 从 `expand.ts` 拿——`runBoardViaApi` 在 `startApi` 里被调用，
 * 那边有 `bus`，通过参数传进来；不在 aiApi.ts 里 import expand.ts（会循环）。
 */
export async function runBoardViaApi(
  cfg: AiConfig, fetchFn: Fetcher, signal: AbortSignal,
  emit: (msg: string) => void,
): Promise<true> {
  // 空白内容 chat() 自己会抛「接口回的内容是空的」（跟 expand/review 同一条
  // 契约），这里不另设兜底——空汇报按失败走，由 runner 的 catch 发 failed，
  // 不假装绿色成功。
  const text = await chat(cfg, buildMessages('board'), fetchFn, signal);
  emit(text.trim());
  return true;
}

/**
 * 当前选中那一条记录里的三样能不能跑。回一句能直接贴进提示的话，不是一个字段名——
 * 「配置不完整」那种说法让人得挨个去猜是哪一格。
 *
 * ## 第三条是端到端跑出来的
 *
 * 密钥要拼进 `Authorization` 头，而 HTTP 头是 ByteString——**一个中文字符就会让
 * `fetch` 抛异常**，抛的还是一句
 * `Cannot convert argument to a ByteString because the character at index 10 has
 * a value of 27979`。用户看到这句只能干瞪眼：它没说是哪一格、更没说「你粘贴密钥
 * 的时候带进了中文标点」。而这恰恰是最容易发生的一种——从聊天软件或网页上复制
 * 密钥，很容易顺手带上一个全角空格或者中文引号。
 *
 * 判据是「可打印 ASCII 之外的一律拦」，不是「> 255 才拦」：控制字符（换行最典型，
 * 复制时带上的那个）同样会把请求头搞坏，而且带换行的头是响应拆分那一类问题的
 * 入口。空格也拦——`aiKeyFrom` 已经去过首尾空白，中间还有空格的多半是选多了。
 *
 * **不悄悄替用户清洗**：把非法字符抹掉再发出去，等于拿一把他没输入过的钥匙去认证，
 * 401 之后他会对着一格看起来没问题的密钥查半天。
 */
export function configProblem(cfg: AiConfig): string | null {
  if (!cfg.baseUrl.trim()) return '接口地址还没填';
  if (!cfg.model.trim()) return '模型名还没填';
  // 三条都是**半句**，不带收尾的动作——调用方会接一句「，改好再拆解 / 回顾」。
  if (/[^!-~]/.test(cfg.apiKey)) return '密钥里有中文、空格或者换行（粘贴的时候多半会带进来）';
  return null;
}

/**
 * 密钥回给浏览器时长什么样：`••••` 加后四位；短到看不出后四位就全打码。
 *
 * 不全打成一串 `••••`：界面上得能认出「存着的是哪一把」，否则换钥匙、
 * 对着两个账号排查的时候只能盲改。后四位不足以还原任何东西。
 */
export function maskKey(key: string): string {
  if (!key) return '';
  return key.length <= 8 ? '••••' : `••••${key.slice(-4)}`;
}

/**
 * 这个字符串是不是一串打码（`••••` 打头）。
 *
 * **打码不是密钥。** 认它是为了不把它**当成**一把密钥存下去。
 *
 * 界面读回来的就是打码，正常情况下服务器手上有真值、认得出「没动过」那一条。
 * 但**手上没有真值**的时候（换机、导入一份别的机器导出的文件、这个 id 是新加的），
 * 那一串打码就只剩「它长得像打码」这一条线索了——而它长得**确实**像打码。
 * 照收的话，落盘的就是 `••••ijkl` 这种字符串，第一次调接口就 401，
 * 而报错说的是「密钥无效」，人只会反复重填、看不出真相。
 */
export function looksMasked(value: string): boolean {
  return value.startsWith('••••');
}

/**
 * **一条记录里**的密钥该落成什么（`stored` 就是这条记录自己存着的那把，不是全应用
 * 共用的一把）。三种走法：
 *
 * - 请求体里没这个字段 → 保持这条记录原来的密钥。别的客户端只想改番茄钟时长，
 *   不该顺手把某家的密钥清掉。
 * - 收到的正是 `GET` 回去的那串打码 → 保持这条记录原来的密钥。界面读回来的就是
 *   打码，不认它的话用户在设置页改一下别的格子再保存，密钥就被 `••••abcd` 覆盖了，
 *   而且这次覆盖悄无声息，要等下一次拆解报 401 才现形。
 * - 别的字符串（含空串）→ 照收。空串就是「清掉」，得留这条路。
 *
 * ## 「手上没有真值，而来的是一串打码」→ 落成空
 *
 * 上面第二条认的是「打码 == 这把钥匙的打码」。可要是**手上根本没有这把钥匙**
 * （换机、导入别处导出的文件、新加的一个 id），就没有可比对的真值了——那一串
 * 打码只剩「长得像打码」这一条线索。照收的话落盘的就是 `••••ijkl`，
 * **第一次调接口就 401**，而报错说的是「密钥无效」，人只会反复重填。
 *
 * 所以：没有存着的密钥、收到的又确实是一串打码 → 当成「没给密钥」，落空串。
 * 真的想填一把新密钥，那串东西是用户自己敲的，不带 `••••` 打头。
 *
 * ## 这里**不再**管「地址换了密钥要不要跟着走」
 *
 * 以前 `aiKeyFrom` 还有第三个参数（进出两个 `baseUrl`），只有地址没变才允许沿用存着的
 * 密钥——因为那时全应用只有一把 `aiKey`，「陌生地址 + 不给密钥」就是一条把真密钥送到
 * 任意地址的路（第三方网页发得出这种请求：`c.req.json()` 不看 Content-Type，
 * `text/plain` 的简单请求没有预检；CORS 拦的是读响应，可攻击者不需要读响应）。
 *
 * 密钥搬进记录之后这条路本身不存在了：`stored` 只能是**同一个 id 那条记录**的密钥，
 * 而新地址要么是个新 id（没有存着的密钥可沿用）、要么就是这条记录自己。
 * 「同一条记录里把地址改到别的主机」这一种仍然会带着原密钥，判据由
 * `settings.ts` 的 `mergeEndpoint()` 把——它两边都看得见记录，主机换了就要求重填。
 *
 * **而「调接口」那条测试按钮现在也走 `mergeEndpoint`**（`app.ts` 的 `POST
 * /api/ai/test`），所以那条路上同样有主机变更这道判据：带打码串去测一个陌生
 * 主机，拿不到存着的密钥（实测：出站请求的 `Authorization` 是 `null`）。
 * 上一版这里写着「这条路上没有主机变更那道判据」——那是旧形状留下的说法，
 * 现在已经不成立，照着它会以为这里还有个洞。
 */
export function aiKeyFrom(incoming: unknown, stored: string): string {
  if (typeof incoming !== 'string') return stored;
  const v = incoming.trim();
  if (stored && v === maskKey(stored)) return stored;
  // 手上没有真值，而来的是一串打码：那不是一把钥匙，是一段「我这儿有这把钥匙的
  // 回显」。存下去等于把星号串当成真密钥，第一次调接口就 401。
  if (!stored && looksMasked(v)) return '';
  return v;
}

/**
 * 「测试连接」那颗按钮：拿一次**最便宜的调用**验这一家填对没有。
 *
 * 存在的理由是一个真实的缺口：服务地址那一格早就有「测试连接」，而 AI 这一栏
 * 填完之后**唯一的验证方式是真跑一次拆解**——要等一两分钟、烧一次额度，而且
 * 失败是以看板顶上一条红横幅的形式出现的，离他刚填的那三个框十万八千里。
 *
 * 提示词故意只有一句话，不走 `buildMessages`：那份要贴进 `AGENTS.md` 全文加
 * 整个收件箱（现场量到 18KB 的 system），拿它来「试一下通不通」是荒唐的。
 * 这里只想知道四件事——地址对不对、密钥认不认、模型名存不存在、回的是不是
 * JSON——一句「回一个字」全都能验到。
 *
 * 回 `null` = 通了；回字符串 = 那句话直接显示给用户，已经是人话
 * （`configProblem` 的三句，或者接口自己回的那段，见 `chat` 里为什么带上正文）。
 */
export async function testAi(cfg: AiConfig, fetchFn: Fetcher, signal: AbortSignal): Promise<string | null> {
  const bad = configProblem(cfg);
  if (bad) return bad;
  try {
    await chat(cfg, [{ role: 'user', content: '回一个字：好' }], fetchFn, signal);
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

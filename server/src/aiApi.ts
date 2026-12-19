import { randomUUID } from 'node:crypto';
import { catalogThinkingPayloadEquals, findCatalogEndpointMatch, findCatalogThinkingPolicy } from './vendor/providerCatalog.generated.js';
import { apiPrompts } from './aiPrompts.js';
import { boardFacts } from './boardReport.js';
import type { AgentKind } from './expand.js';
import { inboxVersion } from './inboxVersion.js';
import { localDay } from './dateOnly.js';
import type { AiThinkingLevel, InboxItem, Task } from './model.js';
import {
  nowIso, readInbox, readInsights, readLastOutboxError, readLists, readProposals, readTasks, writeOutboxFile,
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
 * CLI 的范围说明和 API 的清单范围说明共用这一份。API 拆细直接提供目标任务对象。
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
 * CLI 那条起的是一个 **agent**：服务把 `AGENTS.md`、本轮 `workflows/<kind>.md` 和
 * 一份数据快照拷进临时工作目录，agent 在那个目录里自己读文件、自己写一份
 * `outbox-*.json`，退出后由服务校验并合并进真实 `data/`。纯对话接口既读不了文件
 * 也写不了文件，所以这条路把「读盘、写盘、校验、合并」全部收到服务这一侧——
 * 模型只负责中间那一步想。`workflows/expand.md` 的三步里，Step 1 和 Step 3
 * 本来就是机械的，能接。
 *
 * 接过来之后，outbox 的校验、合并、SSE 状态、单飞锁、超时**一个字都不用改**：
 * 这条路写出来的 outbox 跟 CLI 路交付的那份形状一样，走的也是同一个文件监听器。
 */

/** 一次调用要的配置。`apiKey` 空串 = 不带 Authorization 头（本机 Ollama 那类不要钥匙）。 */
export interface AiConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  thinking?: AiThinkingLevel;
  thinkingParams?: Record<string, unknown>;
  sessionId?: string;
}

function resolveChatTarget(baseUrl: string) {
  const endpoint = chatUrl(baseUrl);
  return { endpoint, provider: findCatalogEndpointMatch(endpoint, 'openai')?.provider };
}

/** 只合并已核实的厂商思考参数；自定义网关保留用户显式配置。 */
function thinkingPayload(cfg: AiConfig, { endpoint, provider }: ReturnType<typeof resolveChatTarget>): Record<string, unknown> {
  if (provider && provider.key !== 'llm') {
    if (!cfg.thinking) return {};
    const wire = findCatalogThinkingPolicy(provider, cfg.model.trim(), endpoint)?.thinkingWire;
    if (!wire) return {};
    if (wire[cfg.thinking]) return wire[cfg.thinking]!;
    if (cfg.thinking === 'off' && !provider.models.some(model => model.id === cfg.model.trim())) return {};
    if (cfg.thinking !== 'off' && wire.on) return wire.on;
    // A removed preference may still describe an exact current payload. Otherwise
    // retain the recorded choice on disk but send the lowest confirmed tier.
    const levels = ['low', 'medium', 'high'] as const;
    const saved = cfg.thinkingParams && levels.find(l => wire[l] && catalogThinkingPayloadEquals(wire[l], cfg.thinkingParams));
    if (cfg.thinking !== 'off' && saved) return wire[saved]!;
    return levels.map(l => wire[l]).find(Boolean) ?? {};
  }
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
function parseJsonReply(text: string, breakdown = false): unknown {
  const stripped = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(stripped);
  const body = (fenced ? fenced[1] : stripped).trim();

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    // 拆细旧格式有时只漏最外层的 ]。补上后仍需通过严格解析和后续范围校验。
    if (breakdown && /^\[\s*\{/.test(body) && body.endsWith('}')) {
      parsed = JSON.parse(body + ']');
    } else {
      // 前后有闲话：从第一个方括号/花括号截到最后一个。
      const from = body.search(/[[{]/);
      const to = Math.max(body.lastIndexOf(']'), body.lastIndexOf('}'));
      if (from < 0 || to <= from) throw new Error('AI 的回复里没有 JSON——多半是它多说了几句闲话；再拆一次，还不行就把模型换回设置里默认的');
      parsed = JSON.parse(body.slice(from, to + 1));
    }
  }

  return parsed;
}

function replyEntries(parsed: unknown): unknown[] {
  if (Array.isArray(parsed)) return parsed;
  // 包了一层：只认「有且仅有一个键，值是数组」，多个键说不清该拆哪个。
  if (parsed && typeof parsed === 'object') {
    const vals = Object.values(parsed as Record<string, unknown>);
    if (vals.length === 1 && Array.isArray(vals[0])) return vals[0];
  }
  throw new Error('AI 回的 JSON 不是数组——外面那层得只有一个键、值是数组（比如 {"tasks": [...]}）');
}

export function extractJson(text: string): unknown[] {
  return replyEntries(parseJsonReply(text));
}

function breakdownEntries(text: string, target?: Task): unknown[] {
  const reply = parseJsonReply(text, true);
  if (!reply || typeof reply !== 'object' || Array.isArray(reply)) return replyEntries(reply);
  const entry = reply as Record<string, unknown>;
  const fields = Object.keys(entry);
  if (fields.length === 1 && Array.isArray(entry.updates)) {
    return entry.updates.length ? [entry] : [];
  }
  if (!('steps' in entry)) return replyEntries(reply);

  const { steps, reason } = entry;
  if (!Array.isArray(steps) || fields.some((key) => key !== 'steps' && key !== 'reason')
    || !steps.every((step) => typeof step === 'string' && step.trim().length > 0)) {
    throw new Error('拆细结果只能提供新增步骤和理由');
  }
  if (steps.length === 0) return [];
  if (!target || typeof reason !== 'string' || !reason.trim()) {
    throw new Error('拆细结果缺少目标任务或建议理由');
  }
  // 用生成请求时的完整快照。建议过期检查仍能拦住请求期间的勾选或编辑。
  const subtasks = [...target.subtasks, ...steps.map((text: string) => ({ text: text.trim(), done: false }))];
  return [{ updates: [{ id: target.id, patch: { subtasks }, reason }] }];
}

function newSubtasks(steps: unknown): Task['subtasks'] {
  if (!Array.isArray(steps) || !steps.every((step) => typeof step === 'string' && step.trim())) {
    throw new Error('AI 新增步骤必须是非空字符串数组');
  }
  return steps.map((text: string) => ({ text: text.trim(), done: false }));
}

function expandTaskFields(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const { steps, reminders, ...task } = raw as Record<string, unknown>;
  if (steps !== undefined && 'subtasks' in task) throw new Error('拆解结果不能同时提供 steps 和 subtasks');
  return {
    ...task,
    ...(steps === undefined ? {} : { subtasks: newSubtasks(steps) }),
    ...(reminders === undefined ? {} : {
      reminders: Array.isArray(reminders) ? reminders.map((value: unknown) =>
        typeof value === 'string' ? { at: value, firedAt: null } : value) : reminders,
    }),
  };
}

function reviewUpdateFields(raw: unknown, targets: ReadonlyMap<string, Task>): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const update = raw as Record<string, unknown>;
  const patch = update.patch as Record<string, unknown> | undefined;
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)
    || (!('appendNotes' in patch) && !('appendSubtasks' in patch))) return raw;

  const target = typeof update.id === 'string' ? targets.get(update.id) : undefined;
  if (!target) throw new Error('回顾的追加建议必须指向本次提交的任务');
  const { appendNotes, appendSubtasks, ...fields } = patch;
  if ('appendNotes' in patch) {
    if ('notes' in fields || typeof appendNotes !== 'string' || !appendNotes.trim()) {
      throw new Error('回顾备注时只能提供一段非空的追加内容');
    }
    fields.notes = target.notes ? target.notes + '\n\n' + appendNotes.trim() : appendNotes.trim();
  }
  if ('appendSubtasks' in patch) {
    if ('subtasks' in fields) throw new Error('回顾结果不能同时提供 appendSubtasks 和 subtasks');
    const added = newSubtasks(appendSubtasks);
    if (added.length === 0) throw new Error('回顾追加步骤不能为空');
    fields.subtasks = [...target.subtasks, ...added];
  }
  // 沿用提交给模型的任务快照和服务现有的建议版本校验。
  return { ...update, patch: fields };
}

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

function prepareBoard(): { messages: ChatMessage[]; facts: string } {
  const now = new Date();
  const tasks = readTasks();
  const inbox = readInbox().filter((item) => !item.processed);
  const topics = tasks.map(({ title, notes, repeat }) => ({
    title, ...(notes ? { notes } : {}), ...(repeat ? { repeat } : {}),
  }));
  const captures = inbox.map(({ text, analysisNotes }) => ({ text, analysisNotes }));
  return {
    messages: [
      { role: 'system', content: apiPrompts.board },
      { role: 'user', content: `任务：${JSON.stringify(topics)}\n未处理收件箱：${JSON.stringify(captures)}` },
    ],
    facts: boardFacts(tasks, inbox.length, now),
  };
}

/** 组装本次模型请求，同时保留完整的任务快照供建议版本校验。 */
function prepareMessages(kind: Exclude<AgentKind, 'ideas' | 'redo' | 'board'>, scope?: AgentScope, pendingInbox?: InboxItem[]): {
  messages: ChatMessage[];
  reviewTaskIds?: ReadonlySet<string>;
  proposalTargets?: Task[];
} {
  const parts: string[] = [];
  const add = (label: string, data: unknown): void => {
    parts.push(`${label}：${JSON.stringify(data)}`);
  };
  const lastError = readLastOutboxError();
  if (lastError) parts.push(lastError);

  let reviewTaskIds: ReadonlySet<string> | undefined;
  let proposalTargets: Task[] | undefined;
  if (kind === 'expand') {
    const records = pendingInbox ?? readInbox().filter((record) => !record.processed);
    parts.push(captureClockLine(records));
    // createdAt 已按记录 ID 附在时间基准里。
    add('待拆解记录', records.map(({ id, text, analysisNotes }) => ({ id, text, analysisNotes })));
    add('清单', readLists().map(({ id, name }) => ({ id, name })));
  } else if (kind === 'breakdown') {
    const tasks = readTasks();
    const target = scope && 'taskId' in scope ? tasks.find((task) => task.id === scope.taskId) : undefined;
    proposalTargets = target ? [target] : [];
    if (target) {
      const { id, title, notes, status, subtasks, habit } = target;
      add('目标任务', { id, title, notes, status, subtasks, habit });
      add('直接子任务', tasks.filter((task) => task.parentId === id && task.id !== id)
        .map(({ title, notes, status, subtasks }) => ({ title, notes, status, subtasks })));
      add('目标已有待决建议', readProposals().some((proposal) => proposal.taskId === id && !proposal.dismissed));
    } else {
      add('目标任务', null);
    }
  } else {
    parts.push(clockLine());
    const tasks = readTasks();
    const list = scope && 'listId' in scope ? scope : null;
    const mine = list ? tasks.filter((task) => task.listId === list.listId) : tasks;
    proposalTargets = mine;
    const taskIds = new Set(mine.map((task) => task.id));
    if (list) {
      reviewTaskIds = taskIds;
      parts.push(scopeLine(list), `已筛选：全部 ${tasks.length} 条里的 ${mine.length} 条。`);
    }
    add('任务', mine.map(({
      id, title, notes, status, due, startAt, endAt, plannedOn, updatedAt, createdAt, completedAt, reminders, subtasks,
      listId, tags, priority, repeat, repeatOf, postponeCount, waitingFor, context, habit, parentId,
    }) => ({
      id, title, notes, status, due, startAt, endAt, plannedOn, updatedAt, createdAt, completedAt, reminders, subtasks,
      listId, tags, priority, repeat, repeatOf, postponeCount, waitingFor, context, habit, parentId,
    })));
    add('清单', readLists().map(({ id, name }) => ({ id, name })));
    const proposals = readProposals().filter((proposal) => taskIds.has(proposal.taskId));
    add('已有待决建议的任务 ID', [...new Set(proposals.filter((proposal) => !proposal.dismissed).map(({ taskId }) => taskId))]);
    add('已忽略建议', proposals.filter((proposal) => proposal.dismissed).map(({ taskId, patch, reason }) => ({ taskId, patch, reason })));
    const insights = readInsights().filter((insight) =>
      !list || (insight.taskIds.length > 0 && insight.taskIds.every((id) => taskIds.has(id))));
    add('历史观察', insights.map(({ kind, text, taskIds, dismissedAt }) => ({ kind, text, taskIds, dismissedAt })));
  }

  return {
    messages: [
      { role: 'system', content: apiPrompts[kind] },
      { role: 'user', content: parts.join('\n') },
    ],
    reviewTaskIds,
    proposalTargets,
  };
}

export function buildMessages(kind: Exclude<AgentKind, 'ideas' | 'redo'>, scope?: AgentScope, pendingInbox?: InboxItem[]): ChatMessage[] {
  return kind === 'board' ? prepareBoard().messages : prepareMessages(kind, scope, pendingInbox).messages;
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

// Mistral's official Chat Completions route alternates between string answers and
// typed chunks. Only top-level text chunks are answers; never use nested thinking.
// https://docs.mistral.ai/inference/conversations/reasoning#handling-thinking-chunks
function mistralAnswer(url: string, content: unknown): string | undefined {
  if (!Array.isArray(content) || !URL.canParse(url)) return;
  const endpoint = new URL(url);
  if (endpoint.origin !== 'https://api.mistral.ai' || endpoint.pathname !== '/v1/chat/completions') return;
  const parts: string[] = [];
  for (const chunk of content as unknown[]) {
    if (!chunk || typeof chunk !== 'object') return;
    const { type, text } = chunk as { type?: unknown; text?: unknown };
    if (type === 'thinking') continue;
    if (type !== 'text' || typeof text !== 'string') return;
    parts.push(text);
  }
  return parts.join('');
}

export async function chat(cfg: AiConfig, messages: ChatMessage[], fetchFn: Fetcher, signal: AbortSignal): Promise<string> {
  const target = resolveChatTarget(cfg.baseUrl);
  const url = target.endpoint;
  const sessionHeader = target.provider?.sessionHeader;
  let res: Response;
  try {
    res = await fetchFn(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': 'shiye/1.0',
        ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}),
        ...(sessionHeader ? { [sessionHeader]: cfg.sessionId?.trim() || randomUUID() } : {}),
      },
      body: JSON.stringify({ ...thinkingPayload(cfg, target), model: cfg.model, messages, stream: false }),
      signal,
    });
  } catch (e) {
    // **连不上时 undici 只说一句 `fetch failed`**，这句话对着一个填错的地址等于
    // 什么都没说。跟下面 `configProblem()` 里 ByteString 那条同一类：不翻译的话，用户拿到的是运行时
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

  const rawContent = data.choices?.[0]?.message?.content;
  const content = typeof rawContent === 'string' ? rawContent : mistralAnswer(url, rawContent);
  if (!content?.trim()) throw new Error('接口回的内容是空的——这个模型可能不接这套指令，换一个模型或换回默认的试试');
  return content;
}

/**
 * 走一遍完整的一次：读盘拼提示词 → 调接口 → 把结果写成 outbox 文件。
 *
 * 回 `false` 表示模型明确说「没什么可产出」（空数组）——那是 `skipped`，不是
 * 失败，跟 CLI 那条路「跑完了但没写出任何文件」是同一件事，界面上不该标红。
 */
export async function runViaApi(kind: Exclude<AgentKind, 'ideas' | 'redo' | 'board'>, cfg: AiConfig, fetchFn: Fetcher, signal: AbortSignal, scope?: AgentScope, inboxIds?: ReadonlySet<string>): Promise<boolean> {
  const pending = kind === 'expand' ? readInbox().filter((item) => !item.processed && (!inboxIds || inboxIds.has(item.id))) : undefined;
  const versions = new Map(pending?.map((item) => [item.id, inboxVersion(item)]));
  const { messages, reviewTaskIds, proposalTargets } = prepareMessages(kind, scope, pending);
  const text = await chat(cfg, messages, fetchFn, signal);
  const target = kind === 'breakdown' ? proposalTargets?.[0] : undefined;
  const entries = kind === 'breakdown' ? breakdownEntries(text, target) : extractJson(text);
  signal.throwIfAborted();
  if (entries.length === 0) return false;
  const reviewTargets = kind === 'review' ? new Map(proposalTargets?.map((task) => [task.id, task])) : undefined;
  const checked = entries.map((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('AI 返回的条目必须是对象');
    const entry = raw as Record<string, unknown>;
    if (kind === 'expand') {
      const version = typeof entry.inboxId === 'string' ? versions.get(entry.inboxId) : undefined;
      if (!version || !Array.isArray(entry.tasks)) throw new Error('AI 拆解指向了本次未提交的收件箱条目');
      return { ...entry, inboxVersion: version, tasks: entry.tasks.map(expandTaskFields) };
    }
    if (kind === 'breakdown') {
      const valid = target && Object.keys(entry).length === 1 && Array.isArray(entry.updates)
        && entries.length === 1 && entry.updates.length === 1
        && entry.updates.every((item) => item?.id === target.id && item.patch
          && Object.keys(item.patch).length === 1 && Array.isArray(item.patch.subtasks));
      if (!valid) throw new Error('拆细结果只能建议修改目标任务的子任务');
      const proposed = (entry.updates as { patch: { subtasks: Task['subtasks'] } }[])[0].patch.subtasks;
      if (!target.subtasks.every(({ text, done }, i) => proposed[i]?.text === text && proposed[i]?.done === done)) {
        throw new Error('拆细结果必须保留已有子任务的文字、顺序和勾选状态');
      }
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
    return reviewTargets && Array.isArray(entry.updates)
      ? { ...entry, updates: entry.updates.map((update) => reviewUpdateFields(update, reviewTargets)) }
      : entry;
  });
  writeOutboxFile(checked, proposalTargets);
  return true;
}

/**
 * board 走 API 路：跟 `runViaApi` 不一样，它不写 outbox——board 回的是一段汇报
 * 文本（见 `workflows/board.md` Step 3），直接当 agent-status 的 message 广播。
 *
 * `emitAgentStatus` 从 `expand.ts` 拿——`runBoardViaApi` 在 `startApi` 里被调用，
 * 那边有 `bus`，通过参数传进来；不在 aiApi.ts 里 import `expand.ts` 的运行时值
 * （会循环；上面那个 `AgentKind` 是 `import type`，不进运行时）。
 */
export async function runBoardViaApi(
  cfg: AiConfig, fetchFn: Fetcher, signal: AbortSignal,
  emit: (msg: string) => void,
): Promise<true> {
  // 空白内容 chat() 自己会抛「接口回的内容是空的」（跟 expand/review 同一条
  // 契约），这里不另设兜底——空汇报按失败走，由 runner 的 catch 发 failed，
  // 不假装绿色成功。
  const { messages, facts } = prepareBoard();
  const text = await chat(cfg, messages, fetchFn, signal);
  signal.throwIfAborted();
  emit(facts + '\n' + text.trim());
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
 * 提示词故意只有一句话。连接测试只需要确认所配置的模型能返回文本。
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

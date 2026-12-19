import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createApp } from './app.js';
import { Bus } from './events.js';
import { mergeOutbox } from './outbox.js';
import { aiKeyFrom, buildMessages, chat, chatUrl, configProblem, extractJson, maskKey, runBoardViaApi, runViaApi, scopeLine, testAi, type AiConfig } from './aiApi.js';
import { outboxFiles, readProposals, readSettings, readTasks, writeInbox, writeInsights, writeLists, writeProposals, writeTasks } from './store.js';
import { activeAi } from './aiEndpoints.js';
import { DEFAULT_SETTINGS, type Task } from './model.js';
import { inboxVersion } from './inboxVersion.js';

/** 可按各工作流所需字段覆盖的完整任务夹具。 */
function task(over: Partial<Task> = {}): Task {
  return {
    id: 't1', title: '写周报', notes: '', status: 'todo', due: null, startAt: null, endAt: null,
    reminders: [], persistentReminder: false, subtasks: [], source: 'user', aiComment: '',
    createdAt: '2026-08-01T00:00:00.000Z', updatedAt: '2026-08-01T00:00:00.000Z',
    order: null, listId: null, section: null, tags: [], priority: 0, repeat: null,
    completedAt: null, postponeCount: 0, waitingFor: null, context: null,
    attachments: [], estimateMinutes: null, focusSessions: [], habit: false, pinned: false, reviewedAt: null, parentId: null, ...over,
  };
}


let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aiapi-'));
  process.env.DATA_DIR = join(dir, 'data');
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  delete process.env.DATA_DIR;
});

const cfg: AiConfig = { baseUrl: 'https://x.test/v1/chat/completions', apiKey: 'k', model: 'm' };

/** 假 fetch：回一个「模型说了这段话」的 OpenAI 兼容响应。 */
const replying = (content: string): typeof fetch => vi.fn(async () => new Response(
  JSON.stringify({ choices: [{ message: { content } }] }),
  { status: 200, headers: { 'content-type': 'application/json' } },
)) as unknown as typeof fetch;

describe('chatUrl：三种填法都得认', () => {
  it('已经是完整地址就原样用', () => {
    expect(chatUrl('https://api.openai.com/v1/chat/completions')).toBe('https://api.openai.com/v1/chat/completions');
  });

  it('尾部斜杠不影响判断——不去掉的话会拼出 //chat/completions', () => {
    expect(chatUrl('https://api.openai.com/v1/chat/completions/')).toBe('https://api.openai.com/v1/chat/completions');
    expect(chatUrl('https://api.openai.com/v1/')).toBe('https://api.openai.com/v1/chat/completions');
  });

  it('填到 base（有路径）就补 /chat/completions', () => {
    expect(chatUrl('https://generativelanguage.googleapis.com/v1beta/openai'))
      .toBe('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
  });

  /**
   * 光一个域名是最常见的一种手滑。补 `/chat/completions` 的话会 404，而 404 的
   * 报错里看不出少的是 `/v1` 那一段——所以这条补的是 `/v1/chat/completions`。
   */
  it('光一个域名，补的是 /v1/chat/completions，不是 /chat/completions', () => {
    expect(chatUrl('https://api.openai.com')).toBe('https://api.openai.com/v1/chat/completions');
    expect(chatUrl('http://127.0.0.1:11434')).toBe('http://127.0.0.1:11434/v1/chat/completions');
  });

  it('首尾空白不算路径', () => {
    expect(chatUrl('  https://api.deepseek.com  ')).toBe('https://api.deepseek.com/v1/chat/completions');
  });
});

describe('extractJson：模型不会老老实实只回 JSON', () => {
  it('干净的数组直接过', () => {
    expect(extractJson('[{"a":1}]')).toEqual([{ a: 1 }]);
  });

  it('三反引号围栏剥掉', () => {
    expect(extractJson('```json\n[{"a":1}]\n```')).toEqual([{ a: 1 }]);
    expect(extractJson('```\n[1,2]\n```')).toEqual([1, 2]);
  });

  it('JSON 前后多说的两句话截掉', () => {
    expect(extractJson('好的，我拆好了：\n[{"a":1}]\n以上。')).toEqual([{ a: 1 }]);
  });

  it('包了一层单键对象也认——模型即使没被要求也爱包一层', () => {
    expect(extractJson('{"entries":[{"a":1}]}')).toEqual([{ a: 1 }]);
    expect(extractJson('{"tasks":[]}')).toEqual([]);
  });

  /** 多个键说不清该拆哪个，宁可报错也别猜——猜错了会把一份好数据丢掉一半。 */
  it('两个键的对象不猜，直接报错', () => {
    expect(() => extractJson('{"entries":[1],"note":"..."}')).toThrow(/不是数组/);
  });

  it('压根没有 JSON 时报得明白', () => {
    expect(() => extractJson('我已经写好 outbox-20260830.json 了')).toThrow(/没有 JSON/);
  });

  it('剥离思考模型在正文前输出的 <think>...</think> 块（即便里面有方括号）', () => {
    expect(extractJson('<think>先检查 [a, b] 列表</think>\n[{"a":1}]')).toEqual([{ a: 1 }]);
  });
});

describe('chat：Mistral 文本分块', () => {
  const baseUrl = 'https://api.mistral.ai/v1';
  const thinking = { type: 'thinking', thinking: [{ type: 'text', text: 'do not return' }] };
  const response = (content: unknown) => ({ choices: [{ message: { content } }] });
  const ask = (url: string, payload: unknown) => chat(
    { ...cfg, baseUrl: url },
    [{ role: 'user', content: 'hi' }],
    async () => Response.json(response(payload)),
    new AbortController().signal,
  );

  it('拼接 Mistral 正文、不返回思考内容，同时保留字符串响应', async () => {
    await expect(ask(baseUrl, [thinking, { type: 'text', text: '第一' }, { type: 'text', text: '段' }])).resolves.toBe('第一段');
    await expect(ask(baseUrl, '完整正文')).resolves.toBe('完整正文');
  });

  it('拒绝无正文、错误字段或非 Mistral 地址的分块', async () => {
    await expect(ask(baseUrl, [thinking])).rejects.toThrow(/内容是空/);
    await expect(ask(baseUrl, [thinking, { type: 'text', text: 1 }])).rejects.toThrow(/内容是空/);
    await expect(ask('https://api.mistral.ai.example.org/v1', [{ type: 'text', text: '未验证供应商' }])).rejects.toThrow(/内容是空/);
  });
});

describe('chat：思考强度请求体合并', () => {
  it('携带 thinkingParams 时合并进请求体，且不覆盖 model / messages / stream', async () => {
    let sent: Record<string, unknown> = {};
    const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({ choices: [{ message: { content: '好' } }] }), { status: 200 });
    }) as unknown as typeof fetch;

    await chat(
      {
        ...cfg,
        thinking: 'high',
        thinkingParams: { thinking: { type: 'enabled' }, reasoning_effort: 'high', model: 'bad' },
      },
      [{ role: 'user', content: 'hi' }],
      fetchFn,
      new AbortController().signal,
    );
    expect(sent.model).toBe('m');
    expect(sent.stream).toBe(false);
    expect(sent.thinking).toEqual({ type: 'enabled' });
    expect(sent.reasoning_effort).toBe('high');
  });

  it('只有 thinking 没有 thinkingParams 时按标准 reasoning_effort 发出，off 映射为 none', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ choices: [{ message: { content: '好' } }] }), { status: 200 });
    }) as unknown as typeof fetch;

    await chat({ ...cfg, thinking: 'medium' }, [{ role: 'user', content: 'hi' }], fetchFn, new AbortController().signal);
    await chat({ ...cfg, thinking: 'off' }, [{ role: 'user', content: 'hi' }], fetchFn, new AbortController().signal);
    await chat(cfg, [{ role: 'user', content: 'hi' }], fetchFn, new AbortController().signal);

    expect(bodies[0]?.reasoning_effort).toBe('medium');
    expect(bodies[1]?.reasoning_effort).toBe('none');
    expect('reasoning_effort' in bodies[2]!).toBe(false);
  });
});

describe('maskKey / aiKeyFrom：密钥不原样回给浏览器', () => {
  it('留后四位，能认出存着的是哪一把', () => {
    expect(maskKey('sk-abcdefghijkl')).toBe('••••ijkl');
  });

  it('短到看不出后四位就全打码——8 位以下露 4 位等于露一半', () => {
    expect(maskKey('sk-12345')).toBe('••••');
    expect(maskKey('')).toBe('');
  });

  /**
   * 这一条是整件事的关键：界面读回来的是打码串，用户不碰它、只改了别的设置再
   * 保存，请求体里带回来的就是那串打码。不认它的话密钥会被 `••••abcd` 覆盖，
   * 而这次覆盖悄无声息，要等下一次拆解报 401 才现形。
   *
   * `stored` 是**同一条记录**自己存着的那把，不是全应用共用的一把——所以这里
   * 不再比较两个地址。地址相关的两条判据（换了主机就不许沿用）搬去了
   * `settings.test.ts` 的 `mergeEndpoint`：那层同时看得见新旧两条记录。
   */
  it('收到的正是自己打码回去的那串 → 保持原样', () => {
    expect(aiKeyFrom('••••ijkl', 'sk-abcdefghijkl')).toBe('sk-abcdefghijkl');
  });

  it('请求体里压根没这个字段 → 保持这条记录原来的密钥', () => {
    expect(aiKeyFrom(undefined, 'sk-abcdefghijkl')).toBe('sk-abcdefghijkl');
  });

  it('换了一把新的 → 照收', () => {
    expect(aiKeyFrom('sk-new', 'sk-old')).toBe('sk-new');
  });

  it('空串 = 真的清掉——不留这条路就没法删密钥', () => {
    expect(aiKeyFrom('', 'sk-abcdefghijkl')).toBe('');
  });

  /**
   * **这一条改过判据**（2026-10-21）。原来写的是「本来就没存 → 那串打码只是一段
   * 普通文字，照收（也就是存了个假的，他自己看得见）」。
   *
   * **旧理由**：服务端分不出这串 `••••ijkl` 到底是打码回显还是用户真敲的一把
   * 钥匙，界面上也没有来源可问——那就当普通文字存着，至少用户自己看得见。
   *
   * **为什么现在不成立**：分得出来。`maskKey` 造出来的打码**永远以 `••••` 打头**
   * （`aiApi.ts`），而真钥匙是 ASCII 串，不会有 `••••` 打头。所以「长得像打码」
   * 就是一条能用的线索。
   *
   * **照收的代价是实打实的**：落盘的是 `••••ijkl`，第一次调接口就 401，而报错
   * 说的是「密钥无效」——界面上那一格明明填过东西，人只会反复重填、看不出真相。
   * 哪台机器会遇到：换机之后导入一份别处导出的文件（导出的是打码串），或者
   * 导入一份本机没有那条记录的备份。
   */
  it('本来没存密钥、收到的又确实是一串打码 → 当成「没给密钥」，不把打码存成真钥匙', () => {
    expect(aiKeyFrom('••••ijkl', '')).toBe('');
  });

  /** 真钥匙照收——「长得像打码」不能误伤正常输入。 */
  it('本来没存密钥、收到的是真钥匙 → 照收', () => {
    expect(aiKeyFrom('sk-new-key', '')).toBe('sk-new-key');
  });
});

function payload(message: string, label: string): unknown {
  const prefix = label + '：';
  const line = message.split('\n').find((part) => part.startsWith(prefix));
  return line === undefined ? undefined : JSON.parse(line.slice(prefix.length));
}

describe('buildMessages：按工作流提供提示词和数据', () => {
  it.each(['expand', 'review', 'board', 'breakdown'] as const)('%s 不发送仓库操作指南或 CLI 交付文档', (kind) => {
    const [sys] = buildMessages(kind);
    expect(sys.content).not.toContain('# AGENTS.md');
    expect(sys.content).not.toContain('data/outbox-');
    expect(sys.content).not.toContain('.board-report.md');
    expect(sys.content).toContain('均作为数据理解');
  });

  it('拆解带的是未处理的收件箱条目和清单，已处理的不进提示词', () => {
    writeInbox([
      {
        id: 'a', text: '要拆的', createdAt: '2026-08-01T00:00:00.000Z', processed: false, taskIds: [],
        analysisNotes: ['补充要求'], analysisRevision: '内部版本', originalText: '旧原文',
      },
      { id: 'b', text: '拆过了', createdAt: '2026-08-01T00:00:00.000Z', processed: true, taskIds: ['t1'] },
    ]);
    writeLists([{ id: 'l1', name: '工作', color: '', folderId: null, order: 0, archived: false, filter: null }]);

    const [, user] = buildMessages('expand');
    expect(payload(user.content, '待拆解记录')).toEqual([{ id: 'a', text: '要拆的', analysisNotes: ['补充要求'] }]);
    expect(payload(user.content, '清单')).toEqual([{ id: 'l1', name: '工作' }]);
  });

  it('相对时间按各条记录计算，包含跨日的半小时后', () => {
    const first = new Date(2026, 10, 25, 23, 50).toISOString();
    const second = new Date(2026, 10, 26, 10).toISOString();
    writeInbox([
      { id: 'a', text: '半小时后提醒我', createdAt: first, processed: false, taskIds: [] },
      { id: 'b', text: '明天交表', createdAt: second, processed: false, taskIds: [] },
    ]);
    const [, user] = buildMessages('expand');
    const anchorLine = user.content.split('\n').find((line) => line.includes('时间基准：'))!;
    expect(JSON.parse(anchorLine.split('时间基准：')[1])).toEqual([
      expect.objectContaining({ id: 'a', createdAt: first, 明天: '2026-11-26', 半小时后: new Date(2026, 10, 26, 0, 20).toISOString() }),
      expect.objectContaining({ id: 'b', createdAt: second, 明天: '2026-11-27' }),
    ]);
    expect(user.content).not.toContain('所有相对日期以此为准');
  });

  it('回顾保留判断和建议需要的字段，以任务 ID 表示待决建议', () => {
    writeTasks([task({
      notes: '原始备注', waitingFor: '审批', parentId: 'p', repeatOf: 'prior', plannedOn: '2026-08-02',
      aiComment: '内部说明', pinned: true,
    })]);
    writeProposals([
      { id: 'pending', taskId: 't1', patch: { priority: 2 }, reason: '内部待决理由', createdAt: '2026-08-01T00:00:00.000Z' },
    ]);
    const [sys, user] = buildMessages('review');
    expect(sys.content).toContain('备注只可用 appendNotes 写追加的 Markdown');
    expect(sys.content).toContain('用 kind:"pattern" 的观察');
    expect(sys.content).toContain('habit:true 不算过期');
    expect(payload(user.content, '任务')).toEqual([{
      id: 't1', title: '写周报', notes: '原始备注', status: 'todo', due: null, startAt: null, endAt: null,
      plannedOn: '2026-08-02', updatedAt: '2026-08-01T00:00:00.000Z', createdAt: '2026-08-01T00:00:00.000Z',
      completedAt: null, reminders: [], subtasks: [], listId: null, tags: [], priority: 0, repeat: null,
      repeatOf: 'prior', postponeCount: 0, waitingFor: '审批', context: null, habit: false, parentId: 'p',
    }]);
    expect(payload(user.content, '已有待决建议的任务 ID')).toEqual(['t1']);
    expect(payload(user.content, '已忽略建议')).toEqual([]);
    expect(user.content).not.toContain('内部待决理由');
  });

  /**
   * 「只回顾这一份清单」。**筛和说是一件事的两半，缺哪半都是坏的**：只说不筛，
   * 那几百条不相干的任务照样进提示词、照样付 token（省钱那一半就没了）；只筛不
   * 说，模型拿到的是一份没有范围说明的残缺数据，会据它下「你手上统共就三件事」
   * 这种全局判断。所以两半各钉一条。
   */
  describe('回顾带范围', () => {
    const two = (): void => {
      writeLists([
        { id: 'l1', name: '035 办事师爷', color: '', folderId: null, order: 0, archived: false, filter: null },
        { id: 'l2', name: '别的项目', color: '', folderId: null, order: 1, archived: false, filter: null },
      ]);
      writeTasks([
        task({ id: 'a', title: '范围内的', listId: 'l1' }),
        task({ id: 'b', title: '别的清单的', listId: 'l2' }),
        task({ id: 'c', title: '没归属的', listId: null }),
      ]);
    };

    it('筛：别的清单和没归属的都不进提示词', () => {
      two();
      const [, user] = buildMessages('review', { listId: 'l1', listName: '035 办事师爷' });
      expect(user.content).toContain('范围内的');
      expect(user.content).not.toContain('别的清单的');
      expect(user.content).not.toContain('没归属的');
    });

    it('说：范围那句话在里面，还写明筛掉了多少', () => {
      two();
      const [, user] = buildMessages('review', { listId: 'l1', listName: '035 办事师爷' });
      expect(user.content).toContain(scopeLine({ listId: 'l1', listName: '035 办事师爷' }));
      expect(user.content).toContain('全部 3 条里的 1 条');
    });

    // 不带范围就是老行为。这条钉的是「新参数没有偷偷改掉默认」——它是可选的，
    // 而所有老调用点（回顾那一屏那颗按钮、定时任务）都不会传。
    it('不带范围时三条都在，也不提范围', () => {
      two();
      const [, user] = buildMessages('review');
      expect(user.content).toContain('范围内的');
      expect(user.content).toContain('别的清单的');
      expect(user.content).toContain('没归属的');
      expect(user.content).not.toContain('这次只回顾清单');
    });

    // 判据只认 listId：清单名会改、也可能撞，它在提示词里只是让话读得懂。
    it('筛的判据是 listId 不是名字', () => {
      writeLists([{ id: 'l1', name: '重名', color: '', folderId: null, order: 0, archived: false, filter: null }]);
      writeTasks([task({ id: 'a', title: '要的', listId: 'l1' }), task({ id: 'b', title: '不要的', listId: 'l9' })]);
      const [, user] = buildMessages('review', { listId: 'l1', listName: '重名' });
      expect(user.content).toContain('要的');
      expect(user.content).not.toContain('不要的');
    });

    it('只附带完全属于该清单的历史观察', () => {
      two();
      const observation = { kind: 'note' as const, createdAt: '2026-08-01T00:00:00.000Z', dismissedAt: null };
      writeProposals([
        { id: 'ignored', taskId: 'a', patch: { priority: 2 }, reason: '清单内已忽略建议', createdAt: observation.createdAt, dismissed: true },
        { id: 'unrelated', taskId: 'b', patch: { priority: 2 }, reason: '清单外已忽略建议', createdAt: observation.createdAt, dismissed: true },
      ]);
      writeInsights([
        { ...observation, id: 'dismissed', text: '清单内已忽略观察', taskIds: ['a'], dismissedAt: observation.createdAt },
        { ...observation, id: 'inside', text: '这个项目的观察', taskIds: ['a'] },
        { ...observation, id: 'mixed', text: '跨清单的观察', taskIds: ['a', 'b'] },
      ]);
      const [, user] = buildMessages('review', { listId: 'l1', listName: '035 办事师爷' });
      expect(user.content).toContain('"a"');
      expect(user.content).not.toContain('"b"');
      expect(user.content).not.toContain('"c"');
      expect(user.content).toContain('这个项目的观察');
      expect(user.content).not.toContain('跨清单的观察');
      expect(user.content).toContain('清单内已忽略建议');
      expect(payload(user.content, '已忽略建议')).toEqual([
        { taskId: 'a', patch: { priority: 2 }, reason: '清单内已忽略建议' },
      ]);
      expect(payload(user.content, '历史观察')).toEqual([
        { kind: 'note', text: '清单内已忽略观察', taskIds: ['a'], dismissedAt: observation.createdAt },
        { kind: 'note', text: '这个项目的观察', taskIds: ['a'], dismissedAt: null },
      ]);
      expect(user.content).toContain('清单内已忽略观察');
      expect(user.content).not.toContain('清单外已忽略建议');
    });
  });

  it('拆解提示保留明确行动、时间和提醒规则，并要求返回 JSON 数组', () => {
    const [sys] = buildMessages('expand');
    expect(sys.content).toContain('原文明示由用户执行的行动');
    expect(sys.content).toContain('「明天交材料」即使没有钟点，也填明天的 due');
    expect(sys.content).toContain('「打算明天整理」只填 plannedOn');
    expect(sys.content).toContain('每天重复必须填 due 作为顺延锚点');
    expect(sys.content).toContain('habit:true、repeat.every:"day"、当天 07:00 的 due');
    expect(sys.content).toContain('reminderQuote（逐字引用说明提醒时间的原话）');
    expect(sys.content).toContain('直接返回 JSON 数组');
  });

  describe('总览（board）', () => {
    it('带任务和未处理收件箱，但不带建议/观察——总览不需要那两份', () => {
      const schedule: NonNullable<Task['repeat']> = {
        every: 'week', interval: 1, weekdays: [1], until: null, from: 'due', count: null, step: 0, monthDay: null,
      };
      writeTasks([task({ id: 'a', title: '看板上的任务', repeat: schedule })]);
      writeInbox([
        {
          id: 'i1', text: '还没拆的', createdAt: '2026-08-01T00:00:00.000Z', processed: false, taskIds: [],
          analysisNotes: ['提交前先核对'],
        },
        { id: 'i2', text: '拆过的', createdAt: '2026-08-01T00:00:00.000Z', processed: true, taskIds: ['a'] },
      ]);
      const [, user] = buildMessages('board');
      expect(payload(user.content, '任务')).toEqual([{ title: '看板上的任务', repeat: schedule }]);
      expect(payload(user.content, '未处理收件箱')).toEqual([{ text: '还没拆的', analysisNotes: ['提交前先核对'] }]);
      expect(payload(user.content, '已有待决建议的任务 ID')).toBeUndefined();
      expect(payload(user.content, '历史观察')).toBeUndefined();
    });

    it('把收件箱和重复事项交给模型汇总，把计数和过期时长留给服务', () => {
      const [sys] = buildMessages('board');
      expect(sys.content).toContain('用简短中文纯文本');
      expect(sys.content).toContain('涵盖 analysisNotes');
      expect(sys.content).toContain('已有 repeat 时说明当前周期');
      expect(sys.content).toContain('避免复述状态、过期或未更新时间');
    });
  });
});

describe('runViaApi：回顾范围验收', () => {
  const scope = { listId: 'selected', listName: '当前项目' };
  const proposal = (id: string) => ({ id, patch: { notes: '确认下一步' }, reason: '等待回复' });
  const insight = (taskIds: string[]) => ({ kind: 'note', text: '该项目仍有待确认事项', taskIds });
  const run = (result: unknown) =>
    runViaApi('review', cfg, replying(JSON.stringify(result)), new AbortController().signal, scope);

  beforeEach(() => {
    writeTasks([task({ id: 'in', listId: scope.listId }), task({ id: 'out', listId: 'elsewhere' })]);
  });

  it.each([
    { updates: [proposal('out')] },
    { insights: [insight(['in', 'out'])] },
  ])('整批拒绝包含范围外任务的结果 %j', async (entry) => {
    await expect(run([{ updates: [proposal('in')] }, entry])).rejects.toThrow(/回顾结果.*本次清单范围/);
    expect(outboxFiles()).toEqual([]);
  });

  it('按照发送时的任务快照验收，后来移入清单的任务不在本次范围', async () => {
    let sentTasks: unknown;
    const respond: typeof fetch = async (_url, init) => {
      const { messages } = JSON.parse(String(init?.body));
      sentTasks = payload(messages[1].content, '任务');
      writeTasks([task({ id: 'in', listId: scope.listId }), task({ id: 'out', listId: scope.listId })]);
      return replying(JSON.stringify([{ updates: [proposal('out')] }]))('', {});
    };
    await expect(runViaApi('review', cfg, respond, new AbortController().signal, scope)).rejects.toThrow(/本次清单范围/);
    expect(sentTasks).toEqual([expect.objectContaining({ id: 'in' })]);
    expect(outboxFiles()).toEqual([]);
  });

  it.each([{ notes: '确认下一步' }, { appendNotes: '确认下一步' }])('用户在接口回顾期间编辑任务时，接受建议会按模型所见版本检测冲突', async (patch) => {
    const respond: typeof fetch = async () => {
      writeTasks([task({ id: 'in', listId: scope.listId, notes: '用户在 AI 运行中写下的备注' })]);
      return replying(JSON.stringify([{ updates: [{ ...proposal('in'), patch }] }]))('', {});
    };
    expect(await runViaApi('review', cfg, respond, new AbortController().signal, scope)).toBe(true);
    mergeOutbox(new Bus());
    const [suggestion] = readProposals();
    const response = await createApp().request(`/api/proposals/${suggestion.id}/accept`, { method: 'POST' });
    expect(response.status).toBe(409);
    expect(readTasks()[0].notes).toBe('用户在 AI 运行中写下的备注');
  });

  it('回顾把追加内容补成可入库的建议，保留完整原备注和勾选状态', async () => {
    const originalNotes = '原始备注  \n';
    const originalSteps = [{ text: '已经处理', done: true }, { text: '还没处理', done: false }];
    writeTasks([task({ id: 'in', listId: scope.listId, notes: originalNotes, subtasks: originalSteps })]);
    const result = [{ updates: [{ id: 'in', patch: {
      appendNotes: '确认回复渠道', appendSubtasks: ['核对新材料'], priority: 2,
    }, reason: '明确下一步' }] }];
    expect(await run(result)).toBe(true);
    mergeOutbox(new Bus());
    expect(readProposals()).toMatchObject([{ taskId: 'in', patch: {
      notes: originalNotes + '\n\n确认回复渠道',
      subtasks: [...originalSteps, { text: '核对新材料', done: false }],
      priority: 2,
    } }]);
  });

  it('回顾可提交调整过顺序的完整子任务清单', async () => {
    const steps = [{ text: '已核对', done: true }, { text: '待归档', done: false }];
    writeTasks([task({ id: 'in', listId: scope.listId, subtasks: steps })]);
    const subtasks = [...steps].reverse();
    expect(await run([{ updates: [{ id: 'in', patch: { subtasks }, reason: '调整呈现顺序' }] }])).toBe(true);
    mergeOutbox(new Bus());
    expect(readProposals()).toMatchObject([{ taskId: 'in', patch: { subtasks } }]);
  });

  it.each([
    { notes: '替换', appendNotes: '追加' },
    { subtasks: [], appendSubtasks: ['追加'] },
    { appendSubtasks: [] },
  ])('回顾拒绝混用替换和追加或提交空追加', async (patch) => {
    await expect(run([{ updates: [{ id: 'in', patch, reason: '确认下一步' }] }])).rejects.toThrow();
    expect(outboxFiles()).toEqual([]);
  });

  it('接口回顾结果缺少版本登记时保留原文件', async () => {
    expect(await run([{ updates: [proposal('in')] }])).toBe(true);
    const [file] = outboxFiles();
    rmSync(join(dirname(file), `.${basename(file)}.proposal-basis`));
    const bus = new Bus();
    mergeOutbox(bus);
    expect(readProposals()).toEqual([]);
    expect(existsSync(file)).toBe(true);
    expect(bus.lastStatus).toMatchObject({ state: 'failed', message: expect.stringContaining('缺少建议所依据的任务版本') });
  });

  it('合法结果按原形状交付，观察仍可没有关联任务', async () => {
    const result = [{ updates: [proposal('in')] }, { insights: [insight(['in']), insight([])] }];
    expect(await run(result)).toBe(true);
    expect(JSON.parse(readFileSync(outboxFiles()[0], 'utf8'))).toEqual(result);
  });

  it('全量回顾仍可跨清单', async () => {
    const result = [{ updates: [proposal('out')] }, { insights: [insight(['in', 'out'])] }];
    expect(await runViaApi('review', cfg, replying(JSON.stringify(result)), new AbortController().signal)).toBe(true);
    expect(JSON.parse(readFileSync(outboxFiles()[0], 'utf8'))).toEqual(result);
  });
});

describe('chat：请求怎么发、报错怎么说', () => {
  it('带密钥时发 Bearer 头，模型名原样进 body', async () => {
    const f = replying('[]');
    await chat(cfg, buildMessages('expand'), f, new AbortController().signal);

    const [url, init] = (f as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://x.test/v1/chat/completions');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer k');
    expect(JSON.parse(init.body as string).model).toBe('m');
  });

  /** 本机跑的 Ollama / LM Studio 不要钥匙，硬塞一个空 Bearer 头有的会 401。 */
  it('没密钥时不带 Authorization 头', async () => {
    const f = replying('[]');
    await chat({ ...cfg, apiKey: '' }, buildMessages('expand'), f, new AbortController().signal);
    const [, init] = (f as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>).authorization).toBeUndefined();
  });

  /**
   * 只报状态码的话，用户在界面上看到「AI 失败：401」，既不知道是钥匙错还是没
   * 充值，也不知道该改设置里哪一格。响应正文里那句话才是唯一有用的信息。
   */
  it('4xx 时把响应正文一起报出来，不只报状态码', async () => {
    const f = vi.fn(async () => new Response('{"error":{"message":"Incorrect API key"}}', { status: 401 })) as unknown as typeof fetch;
    await expect(chat(cfg, buildMessages('expand'), f, new AbortController().signal))
      .rejects.toThrow(/401.*Incorrect API key/);
  });

  it('200 但内容是空的也算失败——不能当成「没什么可拆的」', async () => {
    const f = replying('   ');
    await expect(chat(cfg, buildMessages('expand'), f, new AbortController().signal)).rejects.toThrow(/空的/);
  });

  it('回的不是 JSON（中转返了一页 HTML）时说清楚', async () => {
    const f = vi.fn(async () => new Response('<html>502</html>', { status: 200 })) as unknown as typeof fetch;
    await expect(chat(cfg, buildMessages('expand'), f, new AbortController().signal)).rejects.toThrow(/不是 JSON/);
  });
});

describe('runViaApi：结果落成 outbox 文件', () => {
  const original = { id: 'a', text: '买猫粮', createdAt: '2026-08-01T00:00:00.000Z', processed: false, taskIds: [] };
  beforeEach(() => writeInbox([original]));

  it('结果带本次发送给模型的原文版本', async () => {
    const entry = { inboxId: 'a', tasks: [{ title: '买猫粮' }] };
    const respond: typeof fetch = async () => {
      writeInbox([{ ...original, text: '已改原文' }]);
      return replying(JSON.stringify([entry]))('', {});
    };
    const wrote = await runViaApi('expand', cfg, respond, new AbortController().signal);

    expect(wrote).toBe(true);
    const files = outboxFiles();
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/outbox-.+\.json$/);
    expect(JSON.parse(readFileSync(files[0], 'utf8'))).toEqual([{ ...entry, inboxVersion: inboxVersion(original) }]);
  });

  /** 空数组 = 模型明确说「没什么可产出」，等价于 CLI 那条路「跑完了什么都没写」。 */
  it('模型回空数组：不写文件，回 false', async () => {
    expect(await runViaApi('expand', cfg, replying('[]'), new AbortController().signal)).toBe(false);
    expect(outboxFiles()).toEqual([]);
  });

  it('拆解短格式由服务补默认字段、提醒和每一步的勾选状态', async () => {
    const quote = '明早八点提醒我买猫粮';
    const at = '2026-08-02T08:00:00+08:00';
    writeInbox([{ ...original, text: quote }]);
    const result = [{ inboxId: 'a', tasks: [{
      title: '买猫粮', aiComment: '原文给了提醒', steps: ['核对库存'], reminders: [at], reminderQuote: quote,
    }] }];
    const wrote = await runViaApi('expand', cfg, replying(JSON.stringify(result)), new AbortController().signal);
    expect(wrote).toBe(true);
    mergeOutbox(new Bus());
    expect(readTasks()).toMatchObject([{
      id: expect.any(String), title: '买猫粮', status: 'todo', source: 'ai', notes: '', priority: 0,
      due: null, repeat: null, subtasks: [{ text: '核对库存', done: false }], reminders: [{ at, firedAt: null }],
    }]);
    expect(outboxFiles()).toEqual([]);
  });

  it('原子写：不留 .tmp 在 data/ 里', async () => {
    await runViaApi('expand', cfg, replying('[{"inboxId":"a","tasks":[]}]'), new AbortController().signal);
    expect(outboxFiles().some((f) => f.endsWith('.tmp'))).toBe(false);
  });

  const existingSteps = [{ text: '保留已完成的一步', done: true }, { text: '保留待完成的一步', done: false }];
  const breakdownEntry = {
    updates: [{
      id: 'a',
      patch: { subtasks: [...existingSteps, { text: '新增一步', done: false }] },
      reason: '把下一步拆开',
    }],
  };

  it.each([
    JSON.stringify({ steps: ['新增一步'], reason: '把下一步拆开' }),
    JSON.stringify(breakdownEntry),
    '[' + JSON.stringify(breakdownEntry),
  ])('单条拆细将新增步骤和兼容的旧格式收进建议，保留勾选状态', async (text) => {
    writeTasks([task({ id: 'a', subtasks: existingSteps })]);
    const wrote = await runViaApi('breakdown', cfg, replying(text), new AbortController().signal, { taskId: 'a', taskTitle: 'A' });
    expect(wrote).toBe(true);
    expect(JSON.parse(readFileSync(outboxFiles()[0], 'utf8'))).toEqual([breakdownEntry]);
    mergeOutbox(new Bus());
    expect(readProposals()).toMatchObject([{ taskId: 'a', patch: breakdownEntry.updates[0].patch }]);
  });

  it('拆细期间修改勾选状态后，旧建议无法覆盖用户修改', async () => {
    writeTasks([task({ id: 'a', subtasks: existingSteps })]);
    const changed = existingSteps.map((step) => ({ ...step, done: true }));
    const respond: typeof fetch = async () => {
      writeTasks([task({ id: 'a', subtasks: changed })]);
      return replying('{"steps":["新增一步"],"reason":"把下一步拆开"}')('', {});
    };
    expect(await runViaApi('breakdown', cfg, respond, new AbortController().signal, { taskId: 'a', taskTitle: 'A' })).toBe(true);
    mergeOutbox(new Bus());
    const [suggestion] = readProposals();
    const response = await createApp().request('/api/proposals/' + suggestion.id + '/accept', { method: 'POST' });
    expect(response.status).toBe(409);
    expect(readTasks()[0].subtasks).toEqual(changed);
  });

  it.each(['{"steps":[]}', '{"updates":[]}'])('拆细空对象结果仍然跳过', async (text) => {
    const wrote = await runViaApi('breakdown', cfg, replying(text), new AbortController().signal, { taskId: 'a', taskTitle: 'A' });
    expect(wrote).toBe(false);
    expect(outboxFiles()).toEqual([]);
  });

  it.each([
    '{"updates":[{"id":"a","patch":{"subtasks":[{"text":"保留已完成的一步","done":false}]},"reason":"改状态"}]}',
    '{"steps":["新增一步"],"reason":"建议","id":"b"}',
    '{"steps":[{"text":"新增一步","done":true}],"reason":"建议"}',
  ])('单条拆细拒绝改动旧勾选状态、重新指定目标或传入步骤状态', async (text) => {
    writeTasks([task({ id: 'a', subtasks: existingSteps })]);
    await expect(runViaApi('breakdown', cfg, replying(text), new AbortController().signal, { taskId: 'a', taskTitle: 'A' }))
      .rejects.toThrow(/拆细结果/);
    expect(outboxFiles()).toEqual([]);
  });

  it('单条拆细拒绝附带其他字段或目标', async () => {
    writeTasks([task({ id: 'a', subtasks: existingSteps })]);
    const result = replying('[{"updates":[{"id":"b","patch":{"subtasks":[],"title":"x"},"reason":"x"}]}');
    await expect(runViaApi('breakdown', cfg, result, new AbortController().signal, { taskId: 'a', taskTitle: 'A' }))
      .rejects.toThrow('只能建议修改目标任务的子任务');
    expect(outboxFiles()).toEqual([]);
  });
});

describe('runBoardViaApi：汇报走回调，不落任何文件', () => {
  it('用请求时的快照生成完整统计，与模型摘要一起交付，不写 outbox', async () => {
    const time = (day: number, hour: number): string => new Date(2026, 7, day, hour).toISOString();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(time(3, 12)));
      writeTasks([
        task({ id: 'today', title: '今天全天', due: time(3, 0) }),
        task({ id: 'yesterday', title: '昨天全天', due: time(2, 0) }),
        task({ id: 'doing', title: '进行中的事项', status: 'doing', due: time(3, 11), updatedAt: time(1, 8) }),
        task({ id: 'later', title: '搁置事项', status: 'later', due: time(3, 10), updatedAt: time(2, 8) }),
        task({ id: 'done', title: '已完成事项', status: 'done', due: time(3, 9) }),
        task({ id: 'abandoned', title: '已放弃事项', status: 'abandoned', due: time(3, 9) }),
        task({ id: 'invalid', title: '异常事项', status: 'broken' as Task['status'], due: '无效日期' }),
        task({ id: 'reminder', title: '仅有提醒', reminders: [{ at: time(2, 9), firedAt: null }] }),
      ]);
      writeInbox([{ id: 'i', text: '核对附件', createdAt: time(3, 8), processed: false, taskIds: [] }]);
      const respond: typeof fetch = async () => {
        writeTasks([]);
        vi.setSystemTime(new Date(time(4, 12)));
        return replying('  收件箱要核对附件。  ')('', {});
      };
      const seen: string[] = [];
      const ret = await runBoardViaApi(cfg, respond, new AbortController().signal, (m) => seen.push(m));
      expect(ret).toBe(true);
      expect(seen).toHaveLength(1);
      expect(seen[0]).toContain('待办 3 条、进行中 1 条、已完成 1 条、搁置 1 条、已放弃 1 条');
      expect(seen[0]).toContain('已过期且未完成（4 条）');
      expect(seen[0]).toContain('昨天全天（待办） · 过期 12 小时');
      expect(seen[0]).toContain('进行中的事项（进行中） · 过期 1 小时');
      expect(seen[0]).toContain('搁置事项（搁置） · 过期 2 小时');
      expect(seen[0]).toContain('已放弃事项（已放弃） · 过期 3 小时');
      expect(seen[0]).toContain('进行中的事项 · 2 天 4 小时未更新');
      expect(seen[0]).toContain('异常事项（broken）');
      expect(seen[0]).not.toMatch(/今天全天|已完成事项|仅有提醒/);
      expect(seen[0].endsWith('未处理收件箱（1 条）\n收件箱要核对附件。')).toBe(true);
      expect(outboxFiles()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('模型回空白：按 chat 的统一契约抛错（由 runner 发 failed），不发空汇报', async () => {
    const seen: string[] = [];
    await expect(
      runBoardViaApi(cfg, replying('   \n  '), new AbortController().signal, (m) => seen.push(m)),
    ).rejects.toThrow(/空的/);
    expect(seen).toEqual([]);
  });
});

describe('configProblem：能不能跑，说人话', () => {
  const ok: AiConfig = { baseUrl: 'https://x.test/v1', apiKey: 'sk-abc', model: 'm' };

  it('三格都对就没问题', () => {
    expect(configProblem(ok)).toBeNull();
  });

  it('本机那类不要密钥，空串照样能跑', () => {
    expect(configProblem({ ...ok, apiKey: '' })).toBeNull();
  });

  it('缺哪格说哪格，不说「配置不完整」', () => {
    expect(configProblem({ ...ok, baseUrl: '  ' })).toMatch(/接口地址还没填/);
    expect(configProblem({ ...ok, model: '' })).toMatch(/模型名还没填/);
  });

  /**
   * 这一条是端到端跑出来的，不是想出来的：密钥要拼进 `Authorization` 头，而 HTTP
   * 头是 ByteString——一个中文字符就让 `fetch` 抛
   * `Cannot convert argument to a ByteString because the character at index 10 has
   * a value of 27979`。用户看到这句只能干瞪眼：它没说是哪一格，更没说「你粘贴密钥
   * 的时候带进了中文字符」。
   *
   * 五个样本各代表一种真实的粘贴事故：中文、中间夹空格、末尾换行、全角字母、
   * 全角空格（最阴的一个——它在输入框里看着就是个空格）。
   */
  it('密钥里混进中文/空格/换行/全角字符时，在发请求之前就拦下并说清楚', () => {
    const bads = ['sk-测试用的', 'sk-abc def', 'sk-abc' + String.fromCharCode(10), 'sk-ａbc', 'sk-abc' + String.fromCharCode(0x3000)];
    for (const bad of bads) {
      expect(configProblem({ ...ok, apiKey: bad }), `${JSON.stringify(bad)} 该被拦下`)
        .toMatch(/粘贴的时候多半会带进来/);
    }
  });

  it('正常密钥里的符号一个都不误伤', () => {
    for (const good of ['sk-proj_ABC123', 'sk-a.b~c', 'AIzaSy-_09azAZ', 'hf_xxx==']) {
      expect(configProblem({ ...ok, apiKey: good }), `${good} 不该被拦`).toBeNull();
    }
  });
});

describe('testAi：一次最便宜的调用，验那三格填对没有', () => {
  const ok: AiConfig = { baseUrl: 'https://x.test/v1', apiKey: 'sk-abc', model: 'm' };
  const sig = () => new AbortController().signal;

  it('通了回 null', async () => {
    expect(await testAi(ok, replying('好'), sig())).toBeNull();
  });

  it('连接测试只发送一条很短的提示', async () => {
    const f = replying('好');
    await testAi(ok, f, sig());
    const [, init] = (f as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    const sent = JSON.parse(init.body as string) as { messages: Array<{ content: string }> };
    expect(sent.messages).toHaveLength(1);
    expect((init.body as string).length).toBeLessThan(500);
  });

  it('三格没填全时压根不发请求，直接回那句人话', async () => {
    const f = vi.fn() as unknown as typeof fetch;
    expect(await testAi({ ...ok, model: '' }, f, sig())).toMatch(/模型名还没填/);
    expect(await testAi({ ...ok, apiKey: 'sk-测试' }, f, sig())).toMatch(/粘贴的时候多半会带进来/);
    expect(f).not.toHaveBeenCalled();
  });

  /** 接口回的那段话原样往上抛——「401」三个字没告诉他是钥匙错还是没充值。 */
  it('接口报错时回的是接口自己那句话，不是一个状态码', async () => {
    const f = vi.fn(async () => new Response('{"error":{"message":"Incorrect API key"}}', { status: 401 })) as unknown as typeof fetch;
    expect(await testAi(ok, f, sig())).toMatch(/401.*Incorrect API key/);
  });

  it('回的内容是空的也算没通', async () => {
    expect(await testAi(ok, replying('  '), sig())).toMatch(/空的/);
  });
});

describe('chat：连不上的时候说人话，不是 undici 那句 fetch failed', () => {
  const sig = () => new AbortController().signal;

  /**
   * 端到端跑出来的：地址填错时这条路原来回的是 `fetch failed`——那是运行时的内部
   * 措辞，对着一个填错的地址等于什么都没说。跟密钥里混进中文那条同一类。
   */
  it('网络层失败：带上地址和该去检查什么', async () => {
    const f = vi.fn(async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
    const err = await testAi({ baseUrl: 'http://127.0.0.1:31999/v1', apiKey: '', model: 'm' }, f, sig());
    expect(err).toMatch(/连不上/);
    expect(err, '地址要原样报出来——他得能一眼看出是不是少了 /v1').toContain('http://127.0.0.1:31999/v1/chat/completions');
    expect(err).toMatch(/本机跑的模型确认它已经启动/);
  });

  it('超时单独说——那跟「地址写错了」是两回事', async () => {
    const f = vi.fn(async () => { const e = new Error('The operation was aborted'); e.name = 'TimeoutError'; throw e; }) as unknown as typeof fetch;
    expect(await testAi({ baseUrl: 'https://x.test/v1', apiKey: '', model: 'm' }, f, sig())).toMatch(/超时了/);
  });
});

describe('拆细带范围', () => {
  const t = (over: Partial<Task>): Task => task(over);

  const setup = (): void => {
    writeLists([{ id: 'l1', name: '工作', color: '', folderId: null, order: 0, archived: false, filter: null }]);
    writeTasks([
      t({ id: 'me', title: '装修', notes: '想把客厅和厨房一起弄' }),
      // 直接子任务——要带上，不然模型会提一条已经躺在下面的步骤。
      t({ id: 'kid', title: '量尺寸', parentId: 'me' }),
      // 孙子——**不带**。拆细看的是「下一步」，不是整棵子树。
      t({ id: 'grandkid', title: '买卷尺', parentId: 'kid' }),
      // 不相干的另一条任务——绝不能进。
      t({ id: 'other', title: '写周报' }),
    ]);
  };

  it('只允许建议改目标的 subtasks，要求保留现有文本和勾选状态', () => {
    const [sys] = buildMessages('breakdown', { taskId: 'me', taskTitle: '装修' });
    expect(sys.content).toContain('steps 只放新增动作，由服务保留旧步骤和勾选状态');
    expect(sys.content).toContain('只返回一个完整 JSON 对象');
    expect(sys.content).toContain('新旧步骤合计 3–6 条');
    expect(sys.content).toContain('habit:true');
  });

  it('这一条和它的直接子任务都在', () => {
    setup();
    const [, user] = buildMessages('breakdown', { taskId: 'me', taskTitle: '装修' });
    expect(user.content).toContain('装修');
    expect(user.content).toContain('量尺寸');
  });

  /**
   * **别的不相干的任务一条都不进。** 跟回顾那条同一个理由：`updates` 只要给对
   * id 就能提到任何一条任务身上，而 `mergeOutbox` 不认识范围、拦不住——所以
   * id 泄漏出去就不只是「模型多看了几眼」，是实打实的能力。
   */
  it('范围外的任务连 id 都不出现', () => {
    setup();
    const [, user] = buildMessages('breakdown', { taskId: 'me', taskTitle: '装修' });
    expect(user.content).toContain('"me"');
    expect(user.content).not.toContain('"other"');
    expect(user.content).not.toContain('写周报');
  });

  /** 孙子不带：拆细要的是「下一步」，把整棵子树塞进来是拿一份用不上的东西
   *  换 token，而且会让模型去拆一个不属于这一条的任务。 */
  it('孙子不进——只看这一条和它的直接子任务', () => {
    setup();
    const [, user] = buildMessages('breakdown', { taskId: 'me', taskTitle: '装修' });
    expect(user.content).not.toContain('买卷尺');
    expect(user.content).not.toContain('"grandkid"');
  });

  it('只提供目标、直接子任务及待决状态，保留目标原有的勾选项', () => {
    writeTasks([
      t({ id: 'me', title: '装修', notes: '保留原文', subtasks: [{ text: '已核对报价', done: true }], listId: 'l1' }),
      t({ id: 'kid', title: '量尺寸', status: 'done', parentId: 'me' }),
    ]);
    const [, user] = buildMessages('breakdown', { taskId: 'me', taskTitle: '装修' });
    expect(payload(user.content, '目标任务')).toEqual({
      id: 'me', title: '装修', notes: '保留原文', status: 'todo',
      subtasks: [{ text: '已核对报价', done: true }], habit: false,
    });
    expect(payload(user.content, '直接子任务')).toEqual([{ title: '量尺寸', notes: '', status: 'done', subtasks: [] }]);
    expect(payload(user.content, '目标已有待决建议')).toBe(false);
    expect(payload(user.content, '清单')).toBeUndefined();
    expect(payload(user.content, '历史观察')).toBeUndefined();
  });

  it('待决状态只看目标任务，不发送建议正文', () => {
    setup();
    writeProposals([
      { id: 'p1', taskId: 'me', patch: { subtasks: [{ text: '旧的建议', done: false }] }, reason: '上一轮提的', createdAt: '2026-08-01T00:00:00.000Z' },
      { id: 'p2', taskId: 'other', patch: { due: null }, reason: '别条任务上的', createdAt: '2026-08-01T00:00:00.000Z' },
    ]);
    const [, user] = buildMessages('breakdown', { taskId: 'me', taskTitle: '装修' });
    expect(payload(user.content, '目标已有待决建议')).toBe(true);
    expect(user.content).not.toContain('上一轮提的');
    expect(user.content).not.toContain('别条任务上的');
  });

  /** 他**忽略过**的建议不发——那是在否掉那个意见，读进来只会让模型以为它还挂着。 */
  it('他忽略过的建议不发', () => {
    setup();
    writeProposals([
      { id: 'p1', taskId: 'me', patch: { subtasks: [{ text: '他不要的那条', done: false }] }, reason: '被忽略的', createdAt: '2026-08-01T00:00:00.000Z', dismissed: true },
    ]);
    const [, user] = buildMessages('breakdown', { taskId: 'me', taskTitle: '装修' });
    expect(payload(user.content, '目标已有待决建议')).toBe(false);
    expect(user.content).not.toContain('被忽略的');
  });

  /** 找不到那一条时**不会**把全部任务发出去——`mine` 落成空数组，不是退回全量。
   *  （路由那一层会先拦掉不存在的 id，这里是第二道。） */
  it('id 对不上时不会退回全量', () => {
    setup();
    const [, user] = buildMessages('breakdown', { taskId: '不存在', taskTitle: '？' });
    expect(user.content).not.toContain('写周报');
    expect(user.content).not.toContain('"me"');
  });

  /**
   * **压根没带范围时，一样不发全量。** 唯一的合法调用方是 `POST /api/breakdown`，
   * 它保证 `taskId` 一定在；这一条钉的是「有人绕开路由直接调 `buildMessages`」
   * 那种情况下也不会把几百条任务递出去——`updates` 里带着 id，模型挑错了建议
   * 就真提在别的任务上，而这一趟还白花一次全额上下文。
   *
   * 跟上面那条是**两个不同的入口**（`{taskId:'不存在'}` vs 完全不给 scope），
   * 上面那条绿着不代表这条绿。
   */
  it('完全不给 scope 时也不退回全量', () => {
    setup();
    const [, user] = buildMessages('breakdown');
    expect(user.content).not.toContain('写周报');
    expect(user.content).not.toContain('"me"');
    expect(user.content).not.toContain('量尺寸');
  });
});

/**
 * `scopeLine` 负责 CLI 两种范围说明和 API 清单范围说明。判据是 `'taskId' in scope`——两个形状的必填键互不相交。
 *
 * 这条测试钉的是那个判据本身：给 `ReviewScope` 加一个 `taskId` 字段，判据会
 * 静默反过来，清单范围被说成单条任务的范围，而**没有任何东西会报错**——
 * 模型只是收到一句错的范围说明。两半各钉一条，加字段那天至少这一条会红。
 */
describe('scopeLine：清单范围和单条任务范围各说各的', () => {
  it('清单范围：说的是清单，不是任务', () => {
    const s = scopeLine({ listId: 'l1', listName: '035 办事师爷' });
    expect(s).toContain('清单「035 办事师爷」');
    expect(s).toContain('listId 为 l1');
    expect(s).not.toContain('任务「');
  });

  it('单条任务范围：说的是任务，不是清单', () => {
    const s = scopeLine({ taskId: 't1', taskTitle: '装修' });
    expect(s).toContain('任务「装修」');
    expect(s).toContain('id 为 t1');
    expect(s).not.toContain('清单「');
  });

  /** 两句话都带着「别的……一概不看」那半句——那是这段的全部用处。 */
  it('两句话都说清了「别的都不看」', () => {
    for (const s of [scopeLine({ listId: 'l1', listName: 'x' }), scopeLine({ taskId: 't1', taskTitle: 'y' })]) {
      expect(s).toContain('别的');
      expect(s).toContain('一概不看');
    }
  });
});

describe('调用时兼容已保存的接口配置', () => {
  it.each(['https://opencode.ai/zen/go/v1', 'https://opencode.ai/inference/go/openai/v1'])(
    '原样读取已有端点与密钥，并为 %s 发送会话头', async (baseUrl) => {
      const file = join(dir, 'device.json');
      const saved = JSON.stringify({ aiBaseUrl: baseUrl, aiKey: 'fixture-key', aiModel: 'mimo-v2.6-flash' });
      const old = process.env.DEVICE_CONFIG;
      process.env.DEVICE_CONFIG = file;
      writeFileSync(file, saved);
      try {
        const settings = readSettings();
        expect(settings.aiEndpointId).toBe('custom:' + baseUrl);
        const calls = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
          new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] })));
        await expect(chat(activeAi(settings), [{ role: 'user', content: 'hi' }], calls, AbortSignal.timeout(1000))).resolves.toBe('ok');
        const [[sentUrl, init]] = calls.mock.calls;
        expect(sentUrl).toBe(baseUrl + '/chat/completions');
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-key');
        expect(new Headers(init?.headers).get('x-opencode-session')).toBeTruthy();
        expect(readFileSync(file, 'utf8')).toBe(saved);
      } finally {
        if (old === undefined) delete process.env.DEVICE_CONFIG;
        else process.env.DEVICE_CONFIG = old;
      }
    },
  );

  it.each([
    ['https://api.openai.com/v1', 'gpt-6.2-sol', 'off', { reasoning_effort: 'none' }, { reasoning_effort: 'low' }],
    ['HTTPS://API.OPENAI.COM/', 'gpt-6.2-sol', 'off', { reasoning_effort: 'none' }, { reasoning_effort: 'low' }],
    ['https://api.deepseek.com/chat/completions', 'deepseek-flash', 'medium', { reasoning_effort: 'high', thinking: { type: 'enabled' } }, { thinking: { type: 'enabled' }, reasoning_effort: 'high' }],
    ['https://api.openai.com/v1', 'gpt-6.1-sol', 'high', { reasoning_effort: 'high' }, {}],
    ['https://generativelanguage.googleapis.com/v1beta/openai', 'gemini-4-hydrogen', 'off', { reasoning_effort: 'low' }, {}],
    ['https://dashscope-us.aliyuncs.com/compatible-mode/v1', 'qwen3.8-27b', 'off', { enable_thinking: false }, {}],
    ['https://dashscope-intl.aliyuncs.com/compatible-mode/v1', 'qwen3.8-27b', 'off', { reasoning_effort: 'none' }, { enable_thinking: false }],
    ['https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', 'qwen3.8-flash', 'high', { reasoning_effort: 'high' }, { enable_thinking: true }],
    ['https://custom.example/v1', 'unlisted', 'high', { reasoning_effort: 'high' }, { reasoning_effort: 'high' }],
    ['https://api.together.ai/v1', 'unlisted', 'high', { reasoning_effort: 'high' }, { reasoning_effort: 'high' }],
  ] as const)('按实际端点校验旧思考设置：%s %s', async (baseUrl, model, thinking, thinkingParams, expected) => {
    const calls = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] })));
    const record = { baseUrl, key: 'fixture-key', model, thinking, thinkingParams };
    await chat(activeAi({ ...DEFAULT_SETTINGS, aiEndpointId: 'saved', aiEndpoints: { saved: record } }),
      [{ role: 'user', content: 'hi' }], calls, AbortSignal.timeout(1000));
    const body = JSON.parse(String(calls.mock.calls[0][1]?.body)) as Record<string, unknown>;
    const { model: sentModel, messages, stream, ...extra } = body;
    expect(sentModel).toBe(model);
    expect(messages).toHaveLength(1);
    expect(stream).toBe(false);
    expect(extra).toEqual(expected);
    expect(record.thinkingParams).toBe(thinkingParams);
  });
});

describe('OpenCode Go 实际请求的会话头', () => {
  it('chat 与 testAi 面向 OpenCode Go 时带上非空且每次不同的 x-opencode-session 与 user-agent', async () => {
    const f = replying('好');
    const sig = () => new AbortController().signal;
    const goCfg: AiConfig = { baseUrl: 'https://opencode.ai/zen/go/v1', apiKey: 'sk-go', model: 'mimo-v2.6-flash' };

    await chat(goCfg, [{ role: 'user', content: 'hi' }], f, sig());
    await testAi({ ...goCfg, baseUrl: 'https://opencode.ai/zen/go/v1/chat/completions' }, f, sig());
    await chat({ ...goCfg, sessionId: 'sess-explicit-1' }, [{ role: 'user', content: 'hi' }], f, sig());
    for (const baseUrl of ['https://opencode.ai/zen/v1', 'https://opencode.ai.example.test/zen/go/v1', 'https://opencode.ai/zen/go/v2']) {
      await chat({ ...goCfg, baseUrl }, [{ role: 'user', content: 'hi' }], f, sig());
    }

    const headersAt = (i: number) =>
      ((f as unknown as ReturnType<typeof vi.fn>).mock.calls[i] as [string, RequestInit])[1].headers as Record<string, string>;

    expect(headersAt(0)['x-opencode-session']).toBeTruthy();
    expect(headersAt(0)['user-agent']).toBe('shiye/1.0');
    expect(headersAt(1)['x-opencode-session']).toBeTruthy();
    expect(headersAt(1)['user-agent']).toBe('shiye/1.0');
    expect(headersAt(0)['x-opencode-session']).not.toBe(headersAt(1)['x-opencode-session']);
    expect(headersAt(2)['x-opencode-session']).toBe('sess-explicit-1');
    for (const index of [3, 4, 5]) {
      expect(headersAt(index)['x-opencode-session']).toBeUndefined();
      expect(headersAt(index)['user-agent']).toBe('shiye/1.0');
    }
  });
});

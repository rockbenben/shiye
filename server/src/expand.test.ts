import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { createApp } from './app.js';
import { createAgentRunner, flattenForCmd, parseCustomArgs, resolveCliInvocation, type Spawner } from './expand.js';
import { pendingCliDeliveries } from './cliScopedOutbox.js';
import { Bus, watchData } from './events.js';
import { mergeOutbox } from './outbox.js';
import { agentCwd, aiSeesSameData, dataDir, newTask, readInbox, readInsights, readProposals, readTasks, writeInbox, writeSettings, writeTasks } from './store.js';
import { DEFAULT_SETTINGS } from './model.js';
import { inboxVersion } from './inboxVersion.js';

/** 假子进程：只实现测试用得到的三样——'error'/'exit' 事件和 kill()。 */
function fakeProc(): ChildProcess & { emitExit: (code: number) => void } {
  const e = new EventEmitter() as unknown as ChildProcess & { emitExit: (code: number) => void };
  e.kill = vi.fn() as unknown as ChildProcess['kill'];
  e.emitExit = (code: number) => e.emit('exit', code);
  return e;
}

function stagedData(cwd: string): string {
  expect(cwd).not.toBe(agentCwd());
  return join(cwd, 'data');
}

const statusEvents = (bus: Bus) => {
  const seen: unknown[] = [];
  bus.subscribe((event, d) => { if (event === 'agent-status') seen.push(d); });
  return seen;
};

describe('CLI 指定清单回顾交付', () => {
  const scope = { listId: 'selected', listName: '当前项目' };
  const proposal = (id: string) => ({ id, patch: { notes: '确认下一步' }, reason: '等待回复' });
  const observation = (taskIds: string[]) => ({ kind: 'note', text: '项目待确认事项', taskIds });
  const publish = (file: string, entries: unknown[]) => writeFileSync(file, JSON.stringify(entries));

  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shiye-cli-review-'));
    vi.stubEnv('DATA_DIR', join(dir, 'data'));
    vi.stubEnv('DEVICE_CONFIG', join(dir, 'settings.json'));
    writeSettings({ ...DEFAULT_SETTINGS, aiMode: 'cli' });
    writeTasks([
      newTask({ id: 'inside', title: '范围内', listId: scope.listId }),
      newTask({ id: 'outside', title: '范围外', listId: 'other' }),
    ]);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  const start = (selected?: typeof scope) => {
    const proc = fakeProc();
    const bus = new Bus();
    const spawnFn = vi.fn<Spawner>(() => proc);
    expect(createAgentRunner(bus, spawnFn).start('review', selected)).toEqual({ ok: true });
    const args = spawnFn.mock.calls[0][1];
    const name = args.join('\n').match(/唯一交付路径是 data\/(outbox-cli-review-[a-f0-9-]{36}\.json)/)?.[1];
    return { proc, bus, name: name!, staged: stagedData(spawnFn.mock.calls[0][2].cwd) };
  };

  it.each([
    { updates: [proposal('outside')] },
    { insights: [observation(['inside', 'outside'])] },
  ])('范围外的结果整批保留，其他工具的 outbox 仍可合并 %j', (invalid) => {
    const { proc, bus, name, staged } = start(scope);
    expect(existsSync(join(staged, 'tasks', 'inside.json'))).toBe(true);
    expect(existsSync(join(staged, 'tasks', 'outside.json'))).toBe(false);
    const file = join(dataDir(), name);
    const stagedFile = join(staged, name);
    publish(stagedFile, [{ updates: [proposal('inside')] }, invalid]);
    const original = readFileSync(stagedFile);
    publish(join(dataDir(), 'outbox-external.json'), [{ updates: [proposal('outside')] }]);
    const seen = statusEvents(bus);
    expect(existsSync(file)).toBe(false);
    proc.emitExit(0);
    mergeOutbox(bus);

    expect(readFileSync(file)).toEqual(original);
    expect(readProposals().map((item) => item.taskId)).toEqual(['outside']);
    expect(readInsights()).toEqual([]);
    expect(seen.at(-1)).toMatchObject({ state: 'failed', message: expect.stringContaining('本次清单范围') });

    publish(file, [{ updates: [proposal('inside')] }, { insights: [observation(['inside']), observation([])] }]);
    mergeOutbox(new Bus());
    expect(existsSync(file)).toBe(false);
    expect(existsSync(join(dataDir(), `.${name}.scope`))).toBe(false);
    expect(existsSync(join(dataDir(), `.${name}.proposal-basis`))).toBe(false);
    expect(readProposals().map((item) => item.taskId).sort()).toEqual(['inside', 'outside']);
    expect(readInsights()).toHaveLength(2);
  });

  it('退出后合并时仍按启动快照拒绝后来移入清单的任务', () => {
    const { proc, bus, name, staged } = start(scope);
    writeTasks([newTask({ id: 'outside', title: '后来移入', listId: scope.listId })]);
    publish(join(staged, name), [{ updates: [proposal('outside')] }]);
    const seen = statusEvents(bus);
    proc.emitExit(0);
    expect(seen.at(-1)).toMatchObject({ state: 'running' });
    mergeOutbox(bus);
    expect(existsSync(join(dataDir(), name))).toBe(true);
    expect(readProposals()).toEqual([]);
    expect(seen.at(-1)).toMatchObject({ state: 'failed', message: expect.stringContaining('本次清单范围') });
  });

  it('拒绝清单回顾写到普通 outbox 的结果', () => {
    const { proc, bus, name, staged } = start(scope);
    publish(join(staged, 'outbox-wrong.json'), [{ updates: [proposal('outside')] }]);
    // 即使另一份文件使用了正确的名字，也拒绝这次混合交付。
    publish(join(staged, name), [{ updates: [proposal('inside')] }]);
    proc.emitExit(0);
    expect(bus.lastStatus).toMatchObject({ state: 'failed', kind: 'review', message: expect.stringContaining('错误的交付文件名') });
    mergeOutbox(bus);
    expect(readProposals()).toEqual([]);
    expect(existsSync(join(dataDir(), name))).toBe(false);
    expect(existsSync(join(dataDir(), `.${name}.scope`))).toBe(false);
  });

  it.each([
    '77a3d500-65f9-4ff0-9bbf-9ba1c3fa6d55',
    '77A3D500-65F9-4FF0-9BBF-9BA1C3FA6D55',
  ])('无法加载本轮登记的专用文件保留待核对 %s', (id) => {
    const file = join(dataDir(), `outbox-cli-review-${id}.json`);
    publish(file, [{ updates: [proposal('inside')] }]);
    const original = readFileSync(file);
    const bus = new Bus();
    const seen = statusEvents(bus);
    mergeOutbox(bus);
    expect(readProposals()).toEqual([]);
    expect(readFileSync(file)).toEqual(original);
    expect(seen.at(-1)).toMatchObject({ state: 'failed', message: expect.stringContaining('范围登记') });
  });

  it('下一次回顾的登记不覆盖上一份待核对结果的范围', () => {
    const first = start(scope);
    const held = join(dataDir(), first.name);
    publish(join(first.staged, first.name), [{ updates: [proposal('outside')] }]);
    first.proc.emitExit(0);

    const second = start({ listId: 'other', listName: '另一清单' });
    expect(second.name).not.toBe(first.name);
    const current = join(dataDir(), second.name);
    publish(join(second.staged, second.name), [{ updates: [proposal('outside')] }]);
    second.proc.emitExit(0);
    mergeOutbox(second.bus);
    expect(existsSync(held)).toBe(true);
    expect(existsSync(current)).toBe(false);
    expect(readProposals().map((item) => item.taskId)).toEqual(['outside']);
  });

  it('正常退出且没有交付时清理空闲登记', () => {
    const { proc, name } = start(scope);
    expect(name).toBeDefined();
    const record = join(dataDir(), `.${name}.scope`);
    expect(existsSync(record)).toBe(true);
    proc.emitExit(0);
    expect(existsSync(record)).toBe(false);
  });

  it('全量回顾的观察可跨清单', () => {
    const { proc, name, staged } = start();
    publish(join(staged, name), [{ insights: [observation(['inside', 'outside'])] }]);
    proc.emitExit(0);
    mergeOutbox(new Bus());
    expect(readInsights()[0].taskIds).toEqual(['inside', 'outside']);
  });
});

describe('createAgentRunner：单飞', () => {
  it('退出时停止由本 runner 发起的 CLI，且不得启动新任务', async () => {
    const proc = fakeProc();
    const runner = createAgentRunner(undefined, () => proc);
    expect(runner.start()).toEqual({ ok: true });
    const done = runner.dispose();
    expect(runner.dispose()).toBe(done);
    expect(proc.kill).toHaveBeenCalledTimes(1);
    expect(runner.start()).toEqual({ ok: false, error: '服务正在退出' });
    proc.emitExit(1);
    await done;
    expect(runner.isRunning()).toBe(false);
  });
  it('跑着的时候再 start 一次，回不 ok，不再 spawn 第二个进程', () => {
    const proc = fakeProc();
    const spawnFn: Spawner = vi.fn(() => proc);
    const runner = createAgentRunner(undefined, spawnFn);

    expect(runner.start()).toEqual({ ok: true });
    expect(runner.isRunning()).toBe(true);

    const second = runner.start();
    expect(second.ok).toBe(false);
    expect((second as { error: string }).error).toMatch(/还在跑/);
    expect(spawnFn).toHaveBeenCalledTimes(1);
  });

  it('进程退出之后单飞锁解开，能再 start 一次', () => {
    const proc = fakeProc();
    const spawnFn: Spawner = vi.fn(() => proc);
    const runner = createAgentRunner(undefined, spawnFn);

    runner.start();
    proc.emitExit(0);
    expect(runner.isRunning()).toBe(false);
    expect(runner.start()).toEqual({ ok: true });
  });
});

describe('createAgentRunner：状态广播', () => {
  it('start 广播 running', () => {
    const proc = fakeProc();
    const bus = new Bus();
    const seen = statusEvents(bus);
    const runner = createAgentRunner(bus, () => proc);

    runner.start();
    expect(seen[0]).toEqual({ state: 'running', kind: 'expand' });
  });

  // 时序是固定的：AI 把 outbox 文件写完之后还要花几秒生成收尾文字、打印
  // `--output-format json` 才真的退出；文件监听器的去抖只有 200ms。所以真实
  // 运行里，合并（mergeOutbox 发的 agent-status）几乎总是先于子进程的 'exit'
  // 事件到达。退出处理器如果无条件发一句自己的结论，就会用一句过时的话盖掉
  // 合并早就给出的真实结论——这三条测试锁死「谁先说话谁算数，退出处理器只在
  // 没人说过话的时候才补一句」这条规则。
  describe('退出码 0：不能让退出处理器的话盖掉合并已经给出的真实结论', () => {
    it('合并已经先广播过 failed —— 退出处理器不再发 ok，最终状态还是那条 failed', () => {
      const proc = fakeProc();
      const bus = new Bus();
      const seen = statusEvents(bus);
      const runner = createAgentRunner(bus, () => proc);

      runner.start();
      // 模拟真实时序：outbox 文件早合并完了，子进程几秒后才退出。
      bus.emit('agent-status', { state: 'failed', message: 'outbox-a.json 第 1 项没通过校验' });
      proc.emitExit(0);

      const last = seen[seen.length - 1] as { state: string; message: string };
      expect(last.state).toBe('failed');
      expect(last.message).toBe('outbox-a.json 第 1 项没通过校验');
    });

    it('合并已经先广播过 ok（带数量）—— 退出处理器不再用「正在等合并结果」覆盖它', () => {
      const proc = fakeProc();
      const bus = new Bus();
      const seen = statusEvents(bus);
      const runner = createAgentRunner(bus, () => proc);

      runner.start();
      bus.emit('agent-status', { state: 'ok', message: '拆解完成，新增 2 个任务' });
      proc.emitExit(0);

      const last = seen[seen.length - 1] as { state: string; message: string };
      expect(last.state).toBe('ok');
      expect(last.message).toBe('拆解完成，新增 2 个任务');
    });

    it('期间没有任何合并发生（AI 什么都没写出来）—— 诚实说清楚，不能是绿色的「已经跑完」', () => {
      const proc = fakeProc();
      const bus = new Bus();
      const seen = statusEvents(bus);
      const runner = createAgentRunner(bus, () => proc);

      runner.start();
      proc.emitExit(0);   // 中间没有任何 bus.emit('agent-status', ...)

      const last = seen[seen.length - 1] as { state: string; message: string };
      expect(last.state).toBe('skipped');
      expect(last.message).toContain('没有写出任何拆解结果');
    });
  });

  it('退出码非零广播 failed，带退出码', () => {
    const proc = fakeProc();
    const bus = new Bus();
    const seen = statusEvents(bus);
    const runner = createAgentRunner(bus, () => proc);

    runner.start();
    proc.emitExit(1);

    const last = seen[seen.length - 1] as { state: string; message: string };
    expect(last.state).toBe('failed');
    expect(last.message).toContain('1');
  });

  it('spawn 报 ENOENT —— 用中文说清楚，不是原样甩 Node 的错误', () => {
    const proc = fakeProc();
    const bus = new Bus();
    const seen = statusEvents(bus);
    const runner = createAgentRunner(bus, () => proc);

    runner.start();
    const err = Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' });
    proc.emit('error', err);

    const last = seen[seen.length - 1] as { state: string; message: string };
    expect(last.state).toBe('failed');
    expect(last.message).toContain('PATH');
    expect(runner.isRunning()).toBe(false);
  });

  it('同步 spawn 抛异常（比如参数错误）也报 failed，不让异常往上冒', () => {
    const bus = new Bus();
    const seen = statusEvents(bus);
    const spawnFn: Spawner = () => { throw new Error('坏掉了'); };
    const runner = createAgentRunner(bus, spawnFn);

    const result = runner.start();

    expect(result.ok).toBe(false);
    expect((seen[seen.length - 1] as { state: string }).state).toBe('failed');
    expect(runner.isRunning()).toBe(false);
  });

  it('超时会杀掉进程并广播 failed，之后单飞锁解开', async () => {
    const proc = fakeProc();
    const bus = new Bus();
    const seen = statusEvents(bus);
    const runner = createAgentRunner(bus, () => proc, 10);   // 10ms 超时，测试用

    runner.start();
    await new Promise((r) => setTimeout(r, 40));

    expect(proc.kill).toHaveBeenCalled();
    const last = seen[seen.length - 1] as { state: string; message: string };
    expect(last.state).toBe('failed');
    expect(last.message).toMatch(/超时|10 分钟/);
    expect(runner.isRunning()).toBe(false);
  });
});

describe('AI 和服务必须看同一个目录', () => {
  afterEach(() => {
    delete process.env.DATA_DIR;
    delete process.env.AGENT_CWD;
  });

  it('两边指向同一个目录时放行——哪怕它不是仓库自带的 data/', () => {
    process.env.DATA_DIR = '/tmp/某个同步盘/data';
    process.env.AGENT_CWD = '/tmp/某个同步盘';
    expect(aiSeesSameData()).toBe(true);
  });

  it('两边不一致时拦下', () => {
    process.env.DATA_DIR = '/tmp/甲/data';
    process.env.AGENT_CWD = '/tmp/乙';
    expect(aiSeesSameData()).toBe(false);
  });

  it('都不设时用默认值，两边天然一致', () => {
    delete process.env.DATA_DIR;
    delete process.env.AGENT_CWD;
    expect(aiSeesSameData()).toBe(true);
  });

  it('路径写法不同但指向同一处也算一致（. 和 .. 要先解析）', () => {
    process.env.DATA_DIR = '/tmp/x/./data';
    process.env.AGENT_CWD = '/tmp/x/y/..';
    expect(aiSeesSameData()).toBe(true);
  });
});

/**
 * 设置里选了「调接口」之后，`start()` 走的是 `aiApi.ts` 那条路。
 *
 * 这一组只管**接线**：单飞锁是不是同一把、状态发得对不对、超时会不会中止请求。
 * 请求本身怎么发、JSON 怎么抠，在 `aiApi.test.ts`。
 */
describe('createAgentRunner：设置成「调接口」时走 HTTP，不 spawn 进程', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'expand-api-'));
    process.env.DATA_DIR = join(dir, 'data');
    process.env.DEVICE_CONFIG = join(dir, 'device.json');
    writeSettings({ ...DEFAULT_SETTINGS, aiMode: 'api', aiEndpointId: 'x', aiEndpoints: { x: { baseUrl: 'https://x.test/v1', key: '', model: 'm' } } });
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    delete process.env.DATA_DIR;
    delete process.env.DEVICE_CONFIG;
  });

  /** 回一个「模型说了这段话」的 OpenAI 兼容响应。 */
  const replying = (content: string): typeof fetch => vi.fn(async () => new Response(
    JSON.stringify({ choices: [{ message: { content } }] }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )) as unknown as typeof fetch;

  const settle = () => new Promise((r) => setImmediate(r));

  it('一个子进程都不起——这条路压根不需要命令行工具', async () => {
    const spawnFn: Spawner = vi.fn(() => fakeProc());
    const runner = createAgentRunner(undefined, spawnFn, 1000, replying('[]'));

    expect(runner.start()).toEqual({ ok: true });
    await settle();
    expect(spawnFn).not.toHaveBeenCalled();
  });

  /**
   * 两条路读写的是同一份 `data/`、同一批 outbox 文件，各锁各的等于没锁——
   * 所以这里验的是「HTTP 那次没结束时，第二次 start 照样被同一把锁挡下」。
   */
  it('单飞锁是同一把：HTTP 还没回来时再 start 一次会被挡下', () => {
    // 永远不 resolve 的 fetch：模拟请求还在路上。
    const hanging = vi.fn(() => new Promise<Response>(() => {})) as unknown as typeof fetch;
    const runner = createAgentRunner(undefined, () => fakeProc(), 1000, hanging);

    expect(runner.start()).toEqual({ ok: true });
    expect(runner.isRunning()).toBe(true);
    const second = runner.start('review');
    expect(second.ok).toBe(false);
    expect((second as { error: string }).error).toMatch(/上一次拆解还在跑/);
  });

  it('地址或模型没填就明确说缺哪一格，不把空 model 打出去', () => {
    writeSettings({ ...DEFAULT_SETTINGS, aiMode: 'api', aiEndpointId: 'x', aiEndpoints: { x: { baseUrl: 'https://x.test/v1', key: '', model: '' } } });
    const f = vi.fn() as unknown as typeof fetch;
    const bus = new Bus();
    const seen = statusEvents(bus);
    const runner = createAgentRunner(bus, () => fakeProc(), 1000, f);

    const r = runner.start();
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toMatch(/模型名还没填/);
    expect(f).not.toHaveBeenCalled();
    expect(seen).toEqual([{ state: 'failed', kind: 'expand', message: expect.stringMatching(/模型名还没填/) }]);
  });

  /**
   * 写出 outbox 文件之后**一个字都不发**：合并结果是 mergeOutbox 自己广播的，
   * 这里补一句「完成了」就是拿过时的话盖掉真实结论——跟 CLI 那条路退出时的
   * 规矩一模一样。
   */
  it('写出了 outbox 文件：只有 running，没有第二条状态', async () => {
    writeInbox([{ id: 'a', text: '示例', createdAt: new Date().toISOString(), processed: false, taskIds: [] }]);
    const bus = new Bus();
    const seen = statusEvents(bus);
    const runner = createAgentRunner(bus, () => fakeProc(), 1000, replying('[{"inboxId":"a","tasks":[]}]'));

    runner.start();
    await settle();
    expect(seen).toEqual([{ state: 'running', kind: 'expand' }]);
    expect(runner.isRunning()).toBe(false);
  });

  /** 空数组 = 模型明确说没什么可产出。不是失败，不该标红。 */
  it('模型回空数组：补一条 skipped，不是 failed', async () => {
    const bus = new Bus();
    const seen = statusEvents(bus);
    const runner = createAgentRunner(bus, () => fakeProc(), 1000, replying('[]'));

    runner.start();
    await settle();
    expect(seen).toEqual([
      { state: 'running', kind: 'expand' },
      { state: 'skipped', kind: 'expand', message: expect.stringMatching(/没有写出任何拆解结果/) },
    ]);
  });

  it('接口报错：failed，而且带上接口自己那句话', async () => {
    const f = vi.fn(async () => new Response('{"error":{"message":"Incorrect API key"}}', { status: 401 })) as unknown as typeof fetch;
    const bus = new Bus();
    const seen = statusEvents(bus);
    const runner = createAgentRunner(bus, () => fakeProc(), 1000, f);

    runner.start();
    await settle();
    expect(seen[1]).toEqual({ state: 'failed', kind: 'expand', message: expect.stringMatching(/拆解失败.*Incorrect API key/) });
    expect(runner.isRunning()).toBe(false);
  });

  it('超时：中止请求、报 failed、解开单飞锁', async () => {
    vi.useFakeTimers();
    try {
      let aborted = false;
      const hanging = vi.fn((_u: string, init: RequestInit) => new Promise<Response>((_res, rej) => {
        init.signal?.addEventListener('abort', () => { aborted = true; rej(new Error('aborted')); });
      })) as unknown as typeof fetch;
      const bus = new Bus();
      const seen = statusEvents(bus);
      const runner = createAgentRunner(bus, () => fakeProc(), 1000, hanging);

      runner.start();
      await vi.advanceTimersByTimeAsync(1001);
      expect(aborted).toBe(true);
      expect(seen[1]).toEqual({ state: 'failed', kind: 'expand', message: expect.stringMatching(/超过 10 分钟没结束/) });
      expect(runner.isRunning()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  /** 超时那条已经发过 failed 了，随后 fetch 的 reject 不能再发第二条。 */
  it('超时之后请求的失败不再重复报一遍', async () => {
    vi.useFakeTimers();
    try {
      const hanging = vi.fn((_u: string, init: RequestInit) => new Promise<Response>((_res, rej) => {
        init.signal?.addEventListener('abort', () => rej(new Error('aborted')));
      })) as unknown as typeof fetch;
      const bus = new Bus();
      const seen = statusEvents(bus);
      createAgentRunner(bus, () => fakeProc(), 1000, hanging).start();

      await vi.advanceTimersByTimeAsync(1001);
      await vi.advanceTimersByTimeAsync(100);
      expect(seen).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('回顾走的也是这条路，报错里说的是「回顾」不是「拆解」', async () => {
    const f = vi.fn(async () => new Response('nope', { status: 500 })) as unknown as typeof fetch;
    const bus = new Bus();
    const seen = statusEvents(bus);
    createAgentRunner(bus, () => fakeProc(), 1000, f).start('review');
    await settle();
    expect(seen[1]).toEqual({ state: 'failed', kind: 'review', message: expect.stringMatching(/^回顾失败/) });
  });

  it('设置改回 cli 就还是起子进程——这一格是每次 start 现读的，不是启动时定死的', () => {
    writeSettings({ ...DEFAULT_SETTINGS, aiMode: 'cli' });
    const spawnFn: Spawner = vi.fn(() => fakeProc());
    const runner = createAgentRunner(undefined, spawnFn, 1000, replying('[]'));
    runner.start();
    expect(spawnFn).toHaveBeenCalledTimes(1);
  });
});

describe('parseCustomArgs：解析自定义 CLI 参数模板', () => {
  it('模板为空：默认返回 -p <prompt>', () => {
    expect(parseCustomArgs('', '提示词')).toEqual(['-p', '提示词']);
    expect(parseCustomArgs('   ', '提示词')).toEqual(['-p', '提示词']);
  });

  it('模板包含 {prompt}：正确替换并保留其它参数', () => {
    expect(parseCustomArgs('-p "{prompt}" --dangerously-skip-permissions', '请拆解')).toEqual([
      '-p', '请拆解', '--dangerously-skip-permissions',
    ]);
    expect(parseCustomArgs('--prompt="{prompt}"', '测试')).toEqual(['--prompt=测试']);
  });

  it('模板不包含 {prompt}：在末尾追加提示词', () => {
    expect(parseCustomArgs('--execute --yes', '提示词')).toEqual(['--execute', '--yes', '提示词']);
  });
});

describe('flattenForCmd：Windows 经 cmd.exe 的 argv 不许带换行（cross-spawn 7.1.x 的硬约束）', () => {
  it('win32：\\r\\n / \\n 压成空格，词一个不丢', () => {
    expect(flattenForCmd(['-p', '第一行\n第二行\r\n第三行', '--yes'], 'win32'))
      .toEqual(['-p', '第一行 第二行 第三行', '--yes']);
    // 连续空行只压一个空格——不让提示词里的空行变成一串空格。
    expect(flattenForCmd(['a\n\n\nb'], 'win32')).toEqual(['a b']);
  });

  it('win32：没有换行的参数原样通过（路径、URL、JSON 片段都不该被改）', () => {
    const args = ['-p', 'flat prompt', '--path', 'C:\\Users\\me\\a b\\cli.cmd', '{"k":"v"}'];
    expect(flattenForCmd(args, 'win32')).toEqual(args);
  });

  it('darwin / linux：原样返回，提示词的排版不动', () => {
    const args = ['-p', '第一行\n第二行'];
    expect(flattenForCmd(args, 'darwin')).toEqual(args);
    expect(flattenForCmd(args, 'linux')).toEqual(args);
  });
});

describe('resolveCliInvocation：按设置解析 CLI 命令与参数', () => {
  const origEnv = process.env;
  beforeEach(() => { process.env = { ...origEnv }; });
  afterEach(() => { process.env = origEnv; });

  it('默认或 claude：使用 claude 及 Claude Code 参数', () => {
    delete process.env.CLAUDE_CLI;
    const inv = resolveCliInvocation({ aiCli: 'claude' }, '测试提示词');
    expect(inv.command).toBe('claude');
    expect(inv.args).toEqual([
      '-p', '测试提示词',
      '--allowedTools', 'Read,Edit,Write,Bash',
      '--permission-mode', 'acceptEdits',
      '--output-format', 'json',
    ]);
  });

  it('claude 支持 CLAUDE_CLI 环境变量与自定义路径覆盖', () => {
    process.env.CLAUDE_CLI = '/custom/claude';
    expect(resolveCliInvocation({ aiCli: 'claude' }, 'x').command).toBe('/custom/claude');

    delete process.env.CLAUDE_CLI;
    expect(resolveCliInvocation({ aiCli: 'claude', aiCliPath: 'D:\\claude.cmd' }, 'x').command).toBe('D:\\claude.cmd');
  });

  it('agy：使用 agy 及对应参数', () => {
    delete process.env.AGY_CLI;
    const inv = resolveCliInvocation({ aiCli: 'agy' }, '测试提示词');
    expect(inv.command).toBe('agy');
    expect(inv.args).toEqual(['-p', '测试提示词', '--mode', 'accept-edits', '--dangerously-skip-permissions']);
  });

  it('agy 支持 AGY_CLI 环境变量与自定义路径覆盖', () => {
    process.env.AGY_CLI = '/opt/bin/agy';
    expect(resolveCliInvocation({ aiCli: 'agy' }, 'x').command).toBe('/opt/bin/agy');

    delete process.env.AGY_CLI;
    expect(resolveCliInvocation({ aiCli: 'agy', aiCliPath: 'C:\\agy\\agy.exe' }, 'x').command).toBe('C:\\agy\\agy.exe');
  });

  it('codex：使用 codex 及对应参数，支持 CODEX_CLI 与路径覆盖', () => {
    delete process.env.CODEX_CLI;
    const inv = resolveCliInvocation({ aiCli: 'codex' }, '测试提示词');
    expect(inv.command).toBe('codex');
    expect(inv.args).toEqual(['exec', '--dangerously-bypass-approvals-and-sandbox', '测试提示词']);

    process.env.CODEX_CLI = '/usr/bin/codex';
    expect(resolveCliInvocation({ aiCli: 'codex' }, 'x').command).toBe('/usr/bin/codex');
  });

  it('gemini：使用 gemini 及对应参数，支持 GEMINI_CLI 与路径覆盖', () => {
    delete process.env.GEMINI_CLI;
    const inv = resolveCliInvocation({ aiCli: 'gemini' }, '测试提示词');
    expect(inv.command).toBe('gemini');
    expect(inv.args).toEqual(['-p', '测试提示词', '-y']);

    process.env.GEMINI_CLI = 'gemini.cmd';
    expect(resolveCliInvocation({ aiCli: 'gemini' }, 'x').command).toBe('gemini.cmd');
  });

  it('aider：使用 aider 及对应参数，支持 AIDER_CLI 与路径覆盖', () => {
    delete process.env.AIDER_CLI;
    const inv = resolveCliInvocation({ aiCli: 'aider' }, '测试提示词');
    expect(inv.command).toBe('aider');
    expect(inv.args).toEqual(['--message', '测试提示词', '--yes-always']);

    process.env.AIDER_CLI = '/opt/aider';
    expect(resolveCliInvocation({ aiCli: 'aider' }, 'x').command).toBe('/opt/aider');
  });

  it('custom：使用自定义路径与参数模板', () => {
    const inv = resolveCliInvocation({
      aiCli: 'custom',
      aiCliPath: 'my-agent',
      aiCliCustomArgs: '--run "{prompt}" --auto',
    }, '测试提示词');
    expect(inv.command).toBe('my-agent');
    expect(inv.args).toEqual(['--run', '测试提示词', '--auto']);
  });
});

describe('createAgentRunner：支持多款 CLI', () => {
  it('设置设为 agy 时，spawn 传入 agy 命令与对应参数', () => {
    writeSettings({ ...DEFAULT_SETTINGS, aiMode: 'cli', aiCli: 'agy' });
    const proc = fakeProc();
    const spawnFn: Spawner = vi.fn(() => proc);
    const runner = createAgentRunner(undefined, spawnFn);

    runner.start();
    expect(spawnFn).toHaveBeenCalledWith(
      'agy',
      expect.arrayContaining(['-p', expect.stringContaining('AGENTS.md'), '--mode', 'accept-edits', '--dangerously-skip-permissions']),
      expect.anything(),
    );
  });

  it('agy 工具未找到（ENOENT）时错误信息提示 agy', () => {
    writeSettings({ ...DEFAULT_SETTINGS, aiMode: 'cli', aiCli: 'agy' });
    const proc = fakeProc();
    const bus = new Bus();
    const seen = statusEvents(bus);
    const runner = createAgentRunner(bus, () => proc);

    runner.start();
    const err = Object.assign(new Error('spawn agy ENOENT'), { code: 'ENOENT' });
    proc.emit('error', err);

    const last = seen[seen.length - 1] as { state: string; message: string };
    expect(last.state).toBe('failed');
    expect(last.message).toContain('确认 agy 在 PATH 里');
    expect(last.message, '没装 CLI 时得把不用 AI 的「变成任务」也指出来').toContain('变成任务');
  });

  it('设置设为 custom 时，spawn 传入自定义可执行文件与模板参数', () => {
    writeSettings({
      ...DEFAULT_SETTINGS,
      aiMode: 'cli',
      aiCli: 'custom',
      aiCliPath: 'my-agent.cmd',
      aiCliCustomArgs: '-m "{prompt}" --force',
    });
    const proc = fakeProc();
    const spawnFn: Spawner = vi.fn(() => proc);
    const runner = createAgentRunner(undefined, spawnFn);

    runner.start();
    expect(spawnFn).toHaveBeenCalledWith(
      'my-agent.cmd',
      ['-m', expect.stringContaining('AGENTS.md'), '--force'],
      expect.anything(),
    );
  });

  it('记录拆解只从临时副本读取，服务核对结果后合并', () => {
    writeSettings({ ...DEFAULT_SETTINGS, aiMode: 'cli' });
    const original = {
      id: 'idea', text: '也许明天做个出差包', createdAt: new Date(2026, 10, 25, 23, 50).toISOString(),
      processed: false, taskIds: [],
    };
    writeInbox([original]);
    const proc = fakeProc();
    const bus = new Bus();
    const spawnFn = vi.fn<Spawner>(() => proc);
    const runner = createAgentRunner(bus, spawnFn);
    expect(runner.start()).toEqual({ ok: true });
    const [, args, options] = spawnFn.mock.calls[0];
    const cwd = options.cwd;
    expect(args.join('\n')).toContain('"明天":"2026-11-26"');
    expect(args.join('\n')).not.toContain('所有相对日期以此为准');
    expect(join(cwd, 'data')).not.toBe(dataDir());
    writeFileSync(join(cwd, 'data', 'inbox', 'idea.json'), JSON.stringify({ ...original, text: 'AI 修改了副本' }));
    writeFileSync(join(cwd, 'data', 'outbox-proposal.json'), JSON.stringify([{
      inboxId: original.id, inboxVersion: inboxVersion(original), tasks: [],
      actions: [{ title: '做个出差包', reason: '用户正在考虑' }],
    }]));
    proc.emitExit(0);
    mergeOutbox(bus);
    expect(readInbox()[0]).toMatchObject({
      text: original.text, actions: [{ title: '做个出差包' }], processed: true,
    });
    expect(readTasks()).toHaveLength(0);
    expect(existsSync(cwd)).toBe(false);
  });

  it('设置设为 codex 时，spawn 传入 codex 命令与对应 exec 参数', () => {
    writeSettings({ ...DEFAULT_SETTINGS, aiMode: 'cli', aiCli: 'codex' });
    const proc = fakeProc();
    const spawnFn: Spawner = vi.fn(() => proc);
    const runner = createAgentRunner(undefined, spawnFn);

    runner.start();
    expect(spawnFn).toHaveBeenCalledWith(
      'codex',
      ['exec', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', expect.stringContaining('AGENTS.md')],
      expect.anything(),
    );
  });
});




/**
 * **「让 AI 拆细这一条」**——四件事里的第四件，也是唯一**必须带范围**的那一件。
 *
 * 这里测提示词、CLI 交付以及状态里的 `kind` 和措辞。
 * 提示词里到底带了哪些数据、不带哪些，在 `aiApi.test.ts` 的「拆细带范围」那组。
 */
describe('createAgentRunner：拆细', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'expand-breakdown-'));
    process.env.DATA_DIR = join(dir, 'data');
    process.env.DEVICE_CONFIG = join(dir, 'device.json');
    writeSettings({ ...DEFAULT_SETTINGS, aiMode: 'cli' });
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    delete process.env.DATA_DIR;
    delete process.env.DEVICE_CONFIG;
  });

  /** spawn 那次调用的第二个 argv 就是提示词（claude 那条路的 `-p <prompt>`）。 */
  const promptOf = (spawnFn: Spawner): string =>
    (spawnFn as unknown as { mock: { calls: Array<[string, string[]]> } }).mock.calls[0][1][1];

  const scopedFile = (spawnFn: Spawner): string => {
    const name = promptOf(spawnFn).match(/唯一交付路径是 data\/(outbox-cli-breakdown-[a-f0-9-]{36}\.json)/)?.[1];
    expect(name).toBeDefined();
    return join(dataDir(), name!);
  };
  const stageFile = (spawnFn: ReturnType<typeof vi.fn<Spawner>>) =>
    join(stagedData(spawnFn.mock.calls[0][2].cwd), basename(scopedFile(spawnFn)));
  const suggestion = (id = 't1') => ({
    id, patch: { subtasks: [{ text: '确认第一个动作', done: false }] }, reason: '把第一步说明白',
  });
  const inbox = { id: 'i1', text: '另一个工作流的收件箱', createdAt: '2026-08-01T00:00:00.000Z', processed: false, taskIds: [] };

  it.each([
    ['另一张任务', { updates: [suggestion('t2')] }],
    ['不存在的任务', { updates: [suggestion('missing')] }],
    ['额外的修改字段', { updates: [{ ...suggestion(), patch: { ...suggestion().patch, title: '未经请求的标题' } }] }],
    ['观察', { insights: [{ kind: 'note', text: '一条观察', taskIds: ['t1'] }] }],
    ['拆解', { inboxId: inbox.id, inboxVersion: inboxVersion(inbox), tasks: [] }],
  ])('拒绝包含%s的整份拆细结果，保留原文和登记，普通 outbox 照常合并', (_, invalid) => {
    const tasks = [newTask({ id: 't1', title: '装修' }), newTask({ id: 't2', title: '直接子任务', parentId: 't1' })];
    writeTasks(tasks);
    writeInbox([inbox]);
    const proc = fakeProc();
    const bus = new Bus();
    const seen = statusEvents(bus);
    const spawnFn = vi.fn<Spawner>(() => proc);
    expect(createAgentRunner(bus, spawnFn).start('breakdown', { taskId: 't1', taskTitle: '装修' })).toEqual({ ok: true });
    const file = scopedFile(spawnFn);
    const record = join(dataDir(), `.${basename(file)}.scope`);
    const originalRecord = readFileSync(record);
    const original = JSON.stringify([{ updates: [suggestion()] }, invalid]);
    writeFileSync(stageFile(spawnFn), original);
    writeFileSync(join(dataDir(), 'outbox-external.json'), JSON.stringify([
      { updates: [{ id: 't2', patch: { title: '普通建议的标题' }, reason: '外部工具的普通建议' }] },
    ]));

    proc.emitExit(0);
    expect(seen.at(-1)).toMatchObject({ state: 'running', kind: 'breakdown' });
    mergeOutbox(bus);
    expect(seen.at(-1)).toMatchObject({ state: 'failed', kind: 'breakdown', message: expect.stringContaining('原文件保留待核对') });
    expect(readFileSync(file, 'utf8')).toBe(original);
    expect(readFileSync(record)).toEqual(originalRecord);
    expect(readProposals().map((p) => p.taskId)).toEqual(['t2']);
    expect(readTasks()).toEqual(tasks);
    expect(readInbox()).toEqual([inbox]);
    expect(readInsights()).toEqual([]);

    // 修正后以同名交付，换一条 Bus 也能读取原来的范围。
    writeFileSync(file, JSON.stringify([{ updates: [suggestion()] }]));
    mergeOutbox(new Bus());
    expect(existsSync(file)).toBe(false);
    expect(existsSync(record)).toBe(false);
    expect(readProposals().find((p) => p.taskId === 't1')?.patch).toEqual(suggestion().patch);
    expect(readTasks()).toEqual(tasks);
  });

  it('拆细写到普通 outbox 时不能修改另一张卡片', () => {
    writeTasks([newTask({ id: 't1', title: '装修' }), newTask({ id: 't2', title: '采购' })]);
    const proc = fakeProc();
    const bus = new Bus();
    const spawnFn = vi.fn<Spawner>(() => proc);
    createAgentRunner(bus, spawnFn).start('breakdown', { taskId: 't1', taskTitle: '装修' });
    const data = stagedData(spawnFn.mock.calls[0][2].cwd);
    writeFileSync(join(data, 'outbox-wrong.json'), JSON.stringify([{ updates: [suggestion('t2')] }]));
    proc.emitExit(0);
    mergeOutbox(bus);
    expect(bus.lastStatus).toMatchObject({ state: 'failed', kind: 'breakdown', message: expect.stringContaining('错误的交付文件名') });
    expect(readProposals()).toEqual([]);
    expect(existsSync(data)).toBe(false);
  });

  it('CLI 拆细期间用户新增的子任务不会被旧建议覆盖', async () => {
    const task = newTask({ id: 't1', title: '装修' });
    writeTasks([task]);
    const proc = fakeProc();
    const bus = new Bus();
    const spawnFn = vi.fn<Spawner>(() => proc);
    createAgentRunner(bus, spawnFn).start('breakdown', { taskId: task.id, taskTitle: task.title });
    const subtasks = [{ text: '用户已完成的步骤', done: true }];
    writeTasks([{ ...task, subtasks }]);
    writeFileSync(stageFile(spawnFn), JSON.stringify([{ updates: [suggestion()] }]));
    proc.emitExit(0);
    mergeOutbox(bus);

    const [proposal] = readProposals();
    const response = await createApp().request(`/api/proposals/${proposal.id}/accept`, { method: 'POST' });
    expect(response.status).toBe(409);
    expect(readTasks()[0].subtasks).toEqual(subtasks);
  });

  it.each(['缺少', '损坏'])('%s范围登记的拆细专用文件保留待核对', (condition) => {
    writeTasks([newTask({ id: 't1', title: '装修' })]);
    const file = join(dataDir(), 'outbox-cli-breakdown-77a3d500-65f9-4ff0-9bbf-9ba1c3fa6d55.json');
    if (condition === '损坏') writeFileSync(join(dataDir(), `.${basename(file)}.scope`), JSON.stringify(['t1', 't2']));
    const original = JSON.stringify([{ updates: [suggestion()] }]);
    writeFileSync(file, original);
    const bus = new Bus();
    const seen = statusEvents(bus);
    mergeOutbox(bus);
    expect(readProposals()).toEqual([]);
    expect(readFileSync(file, 'utf8')).toBe(original);
    expect(seen.at(-1)).toMatchObject({ state: 'failed', message: expect.stringContaining('范围登记') });
  });

  it.skipIf(process.platform !== 'win32').each(['timeout', 'shutdown'] as const)(
    'Windows CMD %s 时终止子进程树，再清理工作目录和登记', async (mode) => {
    const actualAgentCwd = agentCwd();
    mkdirSync(join(dir, 'workflows'));
    copyFileSync(join(actualAgentCwd, 'AGENTS.md'), join(dir, 'AGENTS.md'));
    copyFileSync(join(actualAgentCwd, 'workflows', 'breakdown.md'), join(dir, 'workflows', 'breakdown.md'));
    vi.stubEnv('AGENT_CWD', dir);
    const marker = join(dir, 'child.json');
    const script = join(dir, 'child.mjs');
    const shim = join(dir, 'fixture.cmd');
    writeFileSync(script, [
      "import { writeFileSync } from 'node:fs';",
      `writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ pid: process.pid, cwd: process.cwd() }));`,
      'setTimeout(() => {}, 8000);',
    ].join('\n'));
    writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${script}"\r\n`);
    writeSettings({ ...DEFAULT_SETTINGS, aiMode: 'cli', aiCli: 'custom', aiCliPath: shim, aiCliCustomArgs: '{prompt}' });
    writeTasks([newTask({ id: 't1', title: '装修' })]);
    const bus = new Bus();
    const runner = createAgentRunner(bus, undefined, mode === 'timeout' ? 2300 : 30000);
    let descendant: { pid: number; cwd: string } | undefined;
    try {
      expect(runner.start('breakdown', { taskId: 't1', taskTitle: '装修' })).toEqual({ ok: true });
      await vi.waitFor(() => {
        descendant = JSON.parse(readFileSync(marker, 'utf8'));
      }, { timeout: 2200 });
      expect(runner.isRunning()).toBe(true);
      if (mode === 'shutdown') await runner.dispose();
      else await vi.waitFor(() => expect(bus.lastStatus).toMatchObject({
        state: 'failed', message: expect.stringContaining('已经中止'),
      }), { timeout: 7000 });
      expect(() => process.kill(descendant!.pid, 0)).toThrow();
      expect(existsSync(descendant!.cwd)).toBe(false);
      expect(existsSync(join(dataDir(), `.${basename(descendant!.cwd)}.scope`))).toBe(false);
      expect(existsSync(join(dataDir(), `.${basename(descendant!.cwd)}.proposal-basis`))).toBe(false);
      expect(runner.isRunning()).toBe(false);
    } finally {
      if (descendant) {
        try { process.kill(descendant.pid); } catch { /* 子进程已经退出 */ }
      }
      vi.unstubAllEnvs();
    }
  });

  it('发布失败后自动重试原文件与原版本，旧坏文件不影响新状态', async () => {
    const task = newTask({ id: 't1', title: '装修' });
    writeTasks([task]);
    const first = fakeProc();
    const second = fakeProc();
    const spawnFn = vi.fn<Spawner>().mockReturnValueOnce(first).mockReturnValueOnce(second);
    const bus = new Bus();
    const runner = createAgentRunner(bus, spawnFn);
    const scope = { taskId: task.id, taskTitle: task.title };

    runner.start('breakdown', scope);
    const invalid = scopedFile(spawnFn);
    writeFileSync(stageFile(spawnFn), JSON.stringify([{ updates: [suggestion('wrong')] }]));
    first.emitExit(0);
    mergeOutbox(bus);
    expect(bus.lastStatus).toMatchObject({ state: 'failed' });
    spawnFn.mockClear();

    runner.start('breakdown', scope);
    const dest = scopedFile(spawnFn);
    const raw = JSON.stringify([{ updates: [suggestion()] }]);
    writeFileSync(stageFile(spawnFn), raw);
    mkdirSync(dest);
    second.emitExit(0);
    expect(pendingCliDeliveries(dataDir())).toEqual([dest]);
    expect(readProposals()).toEqual([]);
    rmdirSync(dest);

    bus.emit('agent-status', { state: 'ok', kind: 'board', message: '新一轮总览' });
    const stop = watchData(bus, dataDir(), 25);
    try {
      await vi.waitFor(() => expect(bus.lastStatus).toMatchObject({ state: 'ok', kind: 'breakdown' }), { timeout: 4000 });
    } finally { stop(); }
    expect(spawnFn).toHaveBeenCalledTimes(1);
    expect(pendingCliDeliveries(dataDir())).toEqual([]);
    expect(readProposals()).toMatchObject([{ taskId: 't1', patch: suggestion().patch, targetVersion: expect.any(String) }]);
    expect(existsSync(invalid)).toBe(true);
    expect(bus.lastStatus).toMatchObject({ state: 'ok', kind: 'breakdown' });
    mergeOutbox(bus);
    expect(readProposals()).toHaveLength(1);
    expect(bus.lastStatus).toMatchObject({ state: 'ok' });
  });

  it('本轮要求版本登记时，登记缺失会保留交付，补回后才合并', () => {
    writeTasks([newTask({ id: 't1', title: '装修' })]);
    const proc = fakeProc();
    const spawnFn = vi.fn<Spawner>(() => proc);
    const bus = new Bus();
    createAgentRunner(bus, spawnFn).start('breakdown', { taskId: 't1', taskTitle: '装修' });
    const dest = scopedFile(spawnFn);
    const basis = join(dataDir(), `.${basename(dest)}.proposal-basis`);
    const original = readFileSync(basis);
    writeFileSync(stageFile(spawnFn), JSON.stringify([{ updates: [suggestion()] }]));
    proc.emitExit(0);
    rmSync(basis);
    mergeOutbox(bus);
    expect(bus.lastStatus).toMatchObject({ state: 'failed', message: expect.stringContaining('缺少建议所依据的任务版本') });
    expect(readProposals()).toEqual([]);
    expect(existsSync(dest)).toBe(true);
    writeFileSync(basis, original);
    mergeOutbox(bus);
    expect(readProposals()).toHaveLength(1);
    expect(bus.lastStatus).toMatchObject({ state: 'ok' });
  });

  it('下一次拆细不会改变上一轮待核对文件的任务范围', () => {
    writeTasks([newTask({ id: 't1', title: '装修' }), newTask({ id: 't2', title: '采购' })]);
    const first = fakeProc();
    const second = fakeProc();
    const spawnFn = vi.fn<Spawner>().mockReturnValueOnce(first).mockReturnValueOnce(second);
    const bus = new Bus();
    const runner = createAgentRunner(bus, spawnFn);
    expect(runner.start('breakdown', { taskId: 't1', taskTitle: '装修' })).toEqual({ ok: true });
    const held = scopedFile(spawnFn);
    const raw = JSON.stringify([{ updates: [suggestion('t2')] }]);
    writeFileSync(stageFile(spawnFn), raw);
    first.emitExit(0);
    spawnFn.mockClear();

    expect(runner.start('breakdown', { taskId: 't2', taskTitle: '采购' })).toEqual({ ok: true });
    const current = scopedFile(spawnFn);
    expect(current).not.toBe(held);
    writeFileSync(stageFile(spawnFn), raw);
    second.emitExit(0);
    mergeOutbox(bus);

    expect(existsSync(current)).toBe(false);
    expect(readFileSync(held, 'utf8')).toBe(raw);
    expect(readProposals().map((p) => p.taskId)).toEqual(['t2']);
  });

  /**
   * **不带范围的话，`PROMPT.breakdown` 只是一句空话**——「把指定的那一条任务
   * 拆细」，而「指定的」是哪一条全靠 `scopeLine` 接在后面。这条钉的就是那一句
   * 真的接上了：少了它，模型拿到的是一个没有宾语的指令。
   */
  it('提示词里接着「只处理这一条」那句话', () => {
    const spawnFn: Spawner = vi.fn(() => fakeProc());
    createAgentRunner(undefined, spawnFn).start('breakdown', { taskId: 't1', taskTitle: '装修' });
    const prompt = promptOf(spawnFn);
    expect(prompt).toContain('把指定的那一条任务拆细');
    expect(prompt).toContain('任务「装修」');
    expect(prompt).toContain('t1');
  });

  /**
   * **没带范围时在起进程之前就拒绝。** 不拦的话两边都是坏的：CLI 这条路白起一个
   * 进程烧一次额度，跑的还是「把指定的那一条任务拆细」这句没有宾语的指令；
   * 接口那条路更糟——它拿回一句「没有拆细建议」，而他读到的是「这条可能已经
   * 够具体了」，实际是压根没说是哪一条。
   *
   * **两个入口都要拦**：「压根不给」是显然的那种，「给了一个清单范围」才是
   * 容易漏的那种——形状不对但类型过得去（`AgentScope` 是联合），递进来之后
   * `scopeLine` 会说出一句「这次只处理清单『工作』」，而拆细压根不认清单。
   * 路由那一层已经拦了（缺 `taskId` 就 400），这里是第二道。
   *
   * 还钉住「拒绝发生在 emit 之前」：先发 `running` 再拒绝的话，屏幕上会闪一条
   * 假的「AI 拆细中……」。
   */
  it('不带范围（或者给的是清单范围）时直接拒绝，一个进程都不起', () => {
    for (const scope of [undefined, { listId: 'l1', listName: '工作' }] as const) {
      const bus = new Bus();
      const seen = statusEvents(bus);
      const spawnFn: Spawner = vi.fn(() => fakeProc());
      const r = createAgentRunner(bus, spawnFn).start('breakdown', scope);
      expect(r.ok).toBe(false);
      expect((r as { error: string }).error).toMatch(/指名是哪一条任务/);
      expect(spawnFn).not.toHaveBeenCalled();
      expect(seen).toEqual([]);
    }
  });

  /**
   * 跑完什么都没写出来时该说的是「没有拆细建议（这条可能已经够具体了）」，
   * 不是通用的「没有新增任务」——后者会让他以为是自己点错了按钮。
   */
  it('跑完什么都没写出来：说「没有提出拆细建议」，不是「没有新增任务」', () => {
    const proc = fakeProc();
    const bus = new Bus();
    const seen = statusEvents(bus);
    const spawnFn = vi.fn<Spawner>(() => proc);
    createAgentRunner(bus, spawnFn).start('breakdown', { taskId: 't1', taskTitle: '装修' });
    const record = join(dataDir(), `.${basename(scopedFile(spawnFn))}.scope`);
    expect(existsSync(record)).toBe(true);
    proc.emitExit(0);
    expect(existsSync(record)).toBe(false);
    expect(seen[1]).toEqual({
      state: 'skipped', kind: 'breakdown',
      message: expect.stringMatching(/没有提出拆细建议/),
    });
  });

  /** 状态里的 `kind` 决定界面上横幅叫什么——写错了就是「拆解失败」顶着拆细的事。 */
  it('状态里带的是 kind: breakdown', () => {
    const proc = fakeProc();
    const bus = new Bus();
    const seen = statusEvents(bus);
    createAgentRunner(bus, () => proc).start('breakdown', { taskId: 't1', taskTitle: '装修' });
    expect(seen[0]).toEqual({ state: 'running', kind: 'breakdown' });
    proc.emitExit(1);
    expect(seen[1]).toMatchObject({ state: 'failed', kind: 'breakdown' });
  });

  /** 四件事读写的是同一份 `data/`、同一批 outbox 文件，各锁各的等于没锁。 */
  it('跟别的三件事共用同一把单飞锁，而且报得出「正在跑的是哪一件」', () => {
    const runner = createAgentRunner(undefined, () => fakeProc());
    runner.start('breakdown', { taskId: 't1', taskTitle: '装修' });
    const second = runner.start('review');
    expect(second.ok).toBe(false);
    expect((second as { error: string }).error).toMatch(/上一次拆细还在跑/);
  });

  /** 接口那条路：照样把范围带进 `buildMessages`，而且一个子进程都不起。 */
  it('接口模式：范围照样进提示词，不 spawn 进程', async () => {
    writeSettings({ ...DEFAULT_SETTINGS, aiMode: 'api', aiEndpointId: 'x', aiEndpoints: { x: { baseUrl: 'https://x.test/v1', key: '', model: 'm' } } });
    writeTasks([{ ...newTask({ title: '装修' }), id: 't1' }]);
    const spawnFn: Spawner = vi.fn(() => fakeProc());
    const bodies: string[] = [];
    const f = vi.fn(async (_u: string, init: RequestInit) => {
      bodies.push(String(init.body));
      return new Response(JSON.stringify({ choices: [{ message: { content: '[]' } }] }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    const bus = new Bus();
    const seen = statusEvents(bus);

    createAgentRunner(bus, spawnFn, 1000, f).start('breakdown', { taskId: 't1', taskTitle: '装修' });
    await new Promise((r) => setImmediate(r));

    expect(spawnFn).not.toHaveBeenCalled();
    expect(bodies[0]).toContain('目标任务');
    expect(bodies[0]).toContain('装修');
    expect(seen[1]).toEqual({
      state: 'skipped', kind: 'breakdown',
      message: expect.stringMatching(/没有提出拆细建议/),
    });
  });
});

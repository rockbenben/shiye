import { Preferences } from '@capacitor/preferences';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App as AntApp } from 'antd';
import { SETTING_SECTIONS, SettingsModal } from './SettingsModal.js';
import { setApiBase } from '../lib/apiBase.js';
import { AI_PRESETS, endpointResourcesFor, modelSuggestionsFor } from '../lib/aiPresets.js';
import * as aiThinking from '../lib/aiThinking.js';

const deepSeekPreset = () => AI_PRESETS.find(p => p.providerKey === 'deepseek')!;
import type { InboxItem, Proposal, Settings, Task } from '../types.js';

const settings: Settings = { webhookUrl: 'https://x', toastEnabled: true, autoExpand: true, autoExpandDelaySec: 60, focusMinutes: 25, breakMinutes: 5, dailySummaryAt: null, dailySummaryOn: null, defaultListId: null, defaultPriority: 0 as const, defaultDue: 'none' as const, defaultRemindMinutes: null, defaultTags: [], weekStart: 1 as const, smartDate: true, smartStripDate: true, smartTag: true, smartStripTag: true, showLunar: true, showHolidays: true, aiMode: 'cli' as const, aiCli: 'claude' as const, aiCliPath: '', aiCliCustomArgs: '', aiEndpointId: '', aiEndpoints: {} };
/**
 * 旧写法那三格的糖：把它们落成**一条记录**并选中它。测试读起来还是「他配了这一家」，
 * 但形状跟现在真正存在 `Settings` 里的东西一致——不再是全应用一把密钥。
 */
const at = (o: { aiBaseUrl?: string; aiKey?: string; aiModel?: string; id?: string } = {}) => {
  const id = o.id ?? 'x';
  return { aiEndpointId: id, aiEndpoints: { [id]: { baseUrl: o.aiBaseUrl ?? '', key: o.aiKey ?? '', model: o.aiModel ?? '' } } };
};

const inbox: InboxItem[] = [{ id: 'i1', text: '条目', createdAt: '2026-08-01T00:00:00.000Z', processed: false, taskIds: [] }];
const tasks: Task[] = [{
  id: 't1', title: '任务', notes: '备注', status: 'todo', due: null, startAt: null, endAt: null, reminders: [],
  persistentReminder: false,
  subtasks: [], source: 'user', aiComment: '', createdAt: '2026-08-01T00:00:00.000Z', updatedAt: '2026-08-01T00:00:00.000Z',
  order: null, listId: null, section: null, tags: [], priority: 0, repeat: null, completedAt: null,
  postponeCount: 0, waitingFor: null, context: null, attachments: [], estimateMinutes: null, focusSessions: [], habit: false, pinned: false, reviewedAt: null, parentId: null,
}];
const proposals: Proposal[] = [{
  id: 'p1', taskId: 't1', patch: { reminders: [{ at: '2026-08-20T01:00:00.000Z', firedAt: null }] },
  reason: '过期五天了', createdAt: '2026-08-12T00:00:00.000Z',
}];

/** 「测试连接」那颗按下去调的就是它。每条用例自己决定它回什么。 */
const testAi = vi.fn(async (_cfg: { baseUrl: string; model: string; apiKey: string }) =>
  ({ ok: true }) as { ok: true } | { ok: false; error: string });

/**
 * 「导入数据」确认框里点「替换」调的就是它。跟 `testAi` 同一个套法——桩放在
 * `vi.mock` 外面，每条用例自己决定它回什么（成功回执 / 那句 表[序号] 的 400）。
 */
const importData = vi.fn(async (_payload: unknown) =>
  ({ ok: true as const, counts: {} as Record<string, number>, backupFile: '数据-导入前-20260926-120000.json' }));

vi.mock('../api.js', () => ({
  api: {
    inbox: vi.fn(async () => inbox),
    tasks: vi.fn(async () => tasks),
    settings: vi.fn(async () => settings),
    exportData: vi.fn(async () => ({
      inbox, tasks, proposals, lists: [], folders: [], countdowns: [], insights: [], trash: [],
      settings: { ...settings, aiEndpoints: { x: { baseUrl: 'https://x.test/v1', key: 'sk-plain-roundtrip', model: 'm' } } },
    })),
    // 导出走的是 `api.exportData()` 那条快照路径（服务端 `GET /api/export` →
    // `readBackupSnapshot()`，里面的 settings 是 `readSettings()` 原文、每条记录
    // 的 `key` 都是明文）——上面那个 `exportData` 桩就是照这个形状造的，桩里故意
    // 给一把「真」密钥，下面的用例断言导出文件里躺的就是它（普通 `settings` 桩
    // 保持打码形状，两份不一样才测得出导出用的是哪条）。`settingsExport` 桩
    // 跟着 api.ts 的同名旧接口留着，组件已经不再调它。
    settingsExport: vi.fn(async () => ({
      ...settings,
      aiEndpoints: { x: { baseUrl: 'https://x.test/v1', key: 'sk-plain-roundtrip', model: 'm' } },
    })),
    proposals: vi.fn(async () => proposals),
    // **`data/` 下的其余四张表也留着桩。** 这份桩原来只有四个方法，跟当时
    // 「导出只导四样」的实现是对称的——补齐实现之后，缺桩会让 `Promise.all`
    // 抛在 `api.lists is not a function` 上，导出静默失败、`capturedBlob` 是 null。
    // 现在导出改走 `api.exportData()` 一条快照，那个陷阱已经不存在；这几条桩
    // 跟着 `api.ts` 的方法面留着，不再被导出那条路调到。
    lists: vi.fn(async () => []),
    folders: vi.fn(async () => []),
    countdowns: vi.fn(async () => []),
    insights: vi.fn(async () => []),
    trash: vi.fn(async () => []),
    testAi: (cfg: { baseUrl: string; model: string; apiKey: string }) => testAi(cfg),
    // **导入的桩也要有。** 跟上面 lists/folders 那条同一个陷阱：实现里接了
    // `api.importData` 而这里没给桩，点「替换」就抛在 `is not a function` 上。
    importData: (payload: unknown) => importData(payload),
  },
}));

const noop = () => {};

/**
 * 切到某一个分区。**从抽屉换成弹层之后每一页各自渲染**，不是一整张长表单，
 * 所以要断言某一项之前得先站到它那一页上——这几条测试原来是「打开就全在
 * 屏幕上」写的。
 *
 * 页签用的是 `role="tab"`，跟屏幕上一样按名字点，不认内部 class。
 */
const goto = (label: string) => fireEvent.click(screen.getByRole('tab', { name: label }));

/**
 * 在可搜索的「选择厂商」下拉里搜索并选中一个预置/已配置项。
 * 全部 30+ 厂商现在收在悬浮分组选择器里，不再往表单正文里内联铺墙。
 */
const selectVendor = (label: string) => {
  const combo = screen.getByRole('combobox', { name: '选择厂商' });
  fireEvent.mouseDown(combo);
  fireEvent.change(combo, { target: { value: label } });
  const options = screen.getAllByText(label, { selector: '.ant-select-item-option-content' });
  fireEvent.click(options[options.length - 1]!);
};

/**
 * 「模型」那格是 AutoComplete，它的 `placeholder` 渲染成旁边一个占位 span、**不落
 * 在 input 的 `placeholder` 属性上**（rc-select 只在收到 React element 形式的输入控件
 * 时把 placeholder 拷过去），所以 `getByPlaceholderText` 找不到它，按表单项里的
 * input 找——跟这个文件里别的地方找「专注时长」那种写法同一条路子。
 */
const modelInput = () =>
  (screen.getByText('模型').closest('.ant-form-item') as HTMLElement).querySelector('input')! as HTMLInputElement;

/**
 * 下拉里那条**看得见**的选项，按它显示的文字找。rc-select 还会把选项再渲染一份藏进
 * 0 高 0 宽的盒子里（给 aria-activedescendant 用的），`getByRole('option')` 命中的
 * 全是那份——点它没有任何效果，选中值压根不动。
 */
const modelOption = (label: string) => screen.getByText(label, { selector: '.ink-ai-model-option > div' });

/**
 * 「接口地址」那格。它跟「模型」那一格同为 AutoComplete，`placeholder` 同样不落进
 * input 的属性（见 `modelInput` 上面那段），所以这几处也按表单项找，别再用
 * `getByPlaceholderText`——换成候选下拉之后那条会直接找不到元素。
 */
const urlInput = () =>
  (screen.getByText('接口地址').closest('.ant-form-item') as HTMLElement).querySelector('input')! as HTMLInputElement;

/** 地址框下拉里的候选项，按显示的文字找（找法同 `modelOption`）。 */
const urlOption = (label: string) => screen.getByText(label, { selector: '.ant-select-item-option-content' });

// 「导航显示」那一节的三个 prop——这几条测试盯的都是别的东西（导出、保存、
// 读不到设置时不渲染表单），给一份最小的固定值就行，不用为每条各造一份。
const NAV = {
  navOptions: [
    { key: 'today', label: '今天', group: 'tasks' as const, canAuto: true },
    { key: 'quadrant', label: '四象限', group: 'views' as const, canAuto: false },
    { key: 'habits', label: '习惯', group: 'more' as const, canAuto: false },
  ],
  navModes: {},
  onNavModes: () => {},
  lists: [],
};


describe('SettingsModal：导出数据', () => {
  let capturedBlob: Blob | null;
  let capturedFilename: string;

  beforeEach(() => {
    capturedBlob = null;
    capturedFilename = '';
    // jsdom 没实现 createObjectURL/下载；这里拦在同一个位置读到真实内容，
    // 跟在真实浏览器里挂一段 JS 拦截下载是同一个思路，只是搬进单测——
    // 点的是真的「导出数据」按钮，走的是组件里真实的 exportData()，
    // 不是单独把组装逻辑拎出来跑。
    URL.createObjectURL = vi.fn((blob: Blob) => { capturedBlob = blob; return 'blob:mock-url'; });
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      capturedFilename = this.download;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('点击真实按钮：产出合法 JSON，data/ 下八张表都在，文件名带时间戳', async () => {
    render(
      <AntApp>
        <SettingsModal {...NAV} open value={settings} onClose={noop} onSave={async () => {}} />
      </AntApp>,
    );

    goto('数据与服务');
    fireEvent.click(screen.getByText('导出数据'));

    await waitFor(() => expect(capturedBlob).not.toBeNull());
    // 下载交给浏览器之后 UI 就没有下文了；这条回执确认「数据已打包、下载已发起」。
    expect(await screen.findByText('已导出数据，浏览器会开始下载')).toBeTruthy();

    const text = await capturedBlob!.text();
    const parsed = JSON.parse(text);   // 不是合法 JSON 这里直接抛，测试失败

    expect(parsed.inbox).toEqual(inbox);
    expect(parsed.tasks).toEqual(tasks);
    // 设置取自 `api.exportData()` 的整份快照（服务端 `GET /api/export` →
    // `readBackupSnapshot()`，settings 是 `readSettings()` 原文、每条记录的 key 都
    // 是明文），不是打码的普通 GET——换机场景里打码串在新机上是**一把废钥匙**
    // （只有末四位），等于密钥没搬家。
    expect(parsed.settings).toEqual({
      ...settings,
      aiEndpoints: { x: { baseUrl: 'https://x.test/v1', key: 'sk-plain-roundtrip', model: 'm' } },
    });
    // 提议也要在里面：这颗按钮声称是「把 data/ 下的现状打包」，漏一份就是假话。
    expect(parsed.proposals).toEqual(proposals);

    // **`data/` 下的八张表一张都不能少。** 这里原来只断言四份，而实现也真的
    // 只导了四份——清单、文件夹、纪念日、观察、垃圾箱在 JSON 里连键都没有。
    // 界面把这份导出说成「自己给自己多买一层」保险，照它当唯一备份的人，
    // 丢了 data/ 之后才会发现十几份清单一条都没有。
    // 「哪几张表」由 `exportCoverage.guard.test.ts` 跟服务端 `paths()` 对账，
    // 这里只钉住「键都在、而且是数组」——不重复那份名单。
    for (const k of ['lists', 'folders', 'countdowns', 'insights', 'trash'] as const) {
      expect(Array.isArray(parsed[k]), `导出里没有「${k}」——那份备份救不回它`).toBe(true);
    }

    // 带时间戳，连着导出几次文件名不同，不会互相覆盖。
    expect(capturedFilename).toMatch(/^办事师爷数据-\d{8}-\d{6}\.json$/);
  });
});

/**
 * 失败横幅那条「去设置」靠这个 prop 一步落到 AI 那一页；不传时保持原来的
 * 「打开在哪个分区就停在哪个分区」，不要顺手把 gear 的行为也改了。
 */
describe('SettingsModal：从外面指定打开的分区', () => {
  it('initialSection="ai" 时打开就站在 AI 拆解页', () => {
    render(
      <AntApp>
        <SettingsModal {...NAV} open value={settings} onClose={noop} onSave={async () => {}} initialSection="ai" />
      </AntApp>,
    );
    expect(screen.getByRole('tab', { name: 'AI 拆解' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByText('谁来拆')).toBeTruthy();
  });
});

/**
 * final-review.md I3：这是唯一能改 focusMinutes 的界面，整个文件却只有上面
 * 那一条测试（还是测导出的）——把「番茄钟时长」那个 Form.Item 整段删掉，
 * 125 测试全绿。这里补上「这个输入框确实存在、确实读 draft.focusMinutes、
 * 改了之后点保存确实带着新值发出去」。
 */
it('跨分区保留保存入口，关窗前确认是否放弃草稿', async () => {
  const onClose = vi.fn();
  const onSave = vi.fn(async (_settings: Partial<Settings>) => {});
  render(<AntApp><SettingsModal {...NAV} open value={settings} onClose={onClose} onSave={onSave} /></AntApp>);

  goto('提醒与通知');
  fireEvent.click(screen.getByRole('switch', { name: '系统通知' }));
  goto('功能模块');
  expect(screen.getByText('有未保存的设置').getAttribute('role')).toBe('status');
  fireEvent.click(document.querySelector('.ink-setmodal .ant-modal-close')!);
  const back = await screen.findByRole('button', { name: '返回设置' });
  expect(back.closest('.ant-modal-confirm')?.textContent).toContain('放弃未保存的设置？');
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.click(back);
  fireEvent.click(screen.getByRole('button', { name: /保\s*存设置/ }));
  await waitFor(() => expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ toastEnabled: false })));
});


it('服务端刷新其他设置时保留通知草稿，只提交本地编辑过的字段', async () => {
  const onSave = vi.fn(async (_changes: Partial<Settings>) => {});
  const view = (value: Settings) => (
    <AntApp><SettingsModal {...NAV} open value={value} onClose={noop} onSave={onSave} /></AntApp>
  );
  const { rerender } = render(view(settings));
  fireEvent.click(screen.getByRole('tab', { name: '日期与时间' }));
  const lunar = screen.getByRole('switch', { name: '显示农历' });
  fireEvent.click(lunar);
  rerender(view({ ...settings, focusMinutes: 45 }));

  expect(lunar.getAttribute('aria-checked')).toBe(String(!settings.showLunar));
  expect(screen.getByText('有未保存的设置')).toBeTruthy();
  fireEvent.click(screen.getByRole('tab', { name: '专注' }));
  expect(screen.getByRole('spinbutton', { name: '专注时长' })).toHaveProperty('value', '45');
  fireEvent.click(screen.getByRole('button', { name: /保\s*存/ }));
  await waitFor(() => expect(onSave).toHaveBeenCalledWith({ showLunar: !settings.showLunar }));
});

it('同一项设置在别处改动时保留草稿，确认后才覆盖', async () => {
  const onSave = vi.fn(async (_changes: Partial<Settings>) => {});
  const view = (value: Settings) => (
    <AntApp><SettingsModal {...NAV} open value={value} onClose={noop} onSave={onSave} /></AntApp>
  );
  const { rerender } = render(view(settings));
  fireEvent.click(screen.getByRole('tab', { name: '专注' }));
  const focus = screen.getByRole('spinbutton', { name: '专注时长' });
  fireEvent.change(focus, { target: { value: '41' } });
  rerender(view({ ...settings, focusMinutes: 51 }));

  expect(focus).toHaveProperty('value', '41');
  expect(screen.getByText('有未保存的设置，其中部分已在别处更新')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /保\s*存/ }));
  expect(onSave).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole('button', { name: '保存我的改动' }));
  await waitFor(() => expect(onSave).toHaveBeenCalledWith({ focusMinutes: 41 }));
});

describe('SettingsModal：专注时长', () => {
  it('初始显示 draft.focusMinutes；改了之后点保存，onSave 收到的是新值', async () => {
    const onSave = vi.fn(async (_s: Partial<Settings>) => {});
    render(
      <AntApp>
        <SettingsModal {...NAV} open value={settings} onClose={noop} onSave={onSave} />
      </AntApp>,
    );

    goto('专注');
    const formItem = screen.getByText('专注时长').closest('.ant-form-item') as HTMLElement;
    const input = formItem.querySelector('input') as HTMLInputElement;
    expect(input.value).toBe('25');

    fireEvent.change(input, { target: { value: '45' } });
    // antd 给「恰好两个汉字、没有图标」的按钮插了一个空格（「保 存」不是
    // 「保存」）——这里没经过 main.tsx 那层 autoInsertSpace: false，按文字
    // 找先去空白，跟 test-utils.tsx 的 btnIn 同一条理由。
    const saveBtn = screen.getAllByRole('button').find((b) => b.textContent?.replace(/\s/g, '') === '保存')!;
    fireEvent.click(saveBtn);

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0].focusMinutes).toBe(45);
  });
});

/**
 * task-3-brief「地址填错要能改」：只在第一次启动出现的话，填错了这个 App
 * 就废了，得卸载重装——这条要有断言。这里证明设置弹层里**始终**渲染着
 * 那个地址输入框（不用先具备什么条件、不判断当前是不是手机），并且改了
 * 之后真的把值存进了 `Preferences`（走 ServerSetup 自己那条 `saveConnection`）
 * ——跟 ServerSetup.test.tsx 里测的是同一个组件，这里额外证明的是「它确实被
 * 接到了设置弹层里，不是写完了没接线」。
 */
describe('SettingsModal：服务地址——重填的入口不能只在第一次启动出现', () => {
  afterEach(() => {
    setApiBase('');
  });

  it('设置面板里始终有「服务地址」输入框，初始值是当前的 getApiBase()', () => {
    setApiBase('http://192.168.1.5:30035');
    render(
      <AntApp>
        <SettingsModal {...NAV} open value={settings} onClose={noop} onSave={async () => {}} />
      </AntApp>,
    );
    goto('数据与服务');
    const input = screen.getByLabelText('服务地址') as HTMLInputElement;
    expect(input.value).toBe('http://192.168.1.5:30035');
  });

  it('改了地址、点 ServerSetup 自己的「保存」，真的调用了 setApiBase 存下新值', async () => {
    setApiBase('http://填错了:30035');
    render(
      <AntApp>
        <SettingsModal {...NAV} open value={settings} onClose={noop} onSave={async () => {}} />
      </AntApp>,
    );
    goto('数据与服务');
    const input = screen.getByLabelText('服务地址') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'http://192.168.1.5:30035' } });

    // **「数据与服务」这一页上只有 ServerSetup 自己那一颗「保存」**：设置
    // 表单那颗只在「这一页真有服务端设置可存」时才画（`needsDraft`），而这一
    // 页存的是这台设备本地的地址，跟服务端那份设置无关——摆一颗对它没用的
    // 按钮只会让人以为没点它就没生效。
    const saveButtons = screen.getAllByRole('button').filter((b) => b.textContent?.replace(/\s/g, '') === '保存');
    expect(saveButtons.length).toBe(1);
    fireEvent.click(saveButtons[0]!);

    await vi.waitFor(async () => expect((await Preferences.get({ key: 'apiBase' })).value).toBe('http://192.168.1.5:30035'));
  });
});

/**
 * 整分支审查 I1：`value` 为 `null` = 这台服务的设置**一次都没成功读到过**
 * （离线，或者在线时 `GET /api/settings` 出错）。这个状态下这张表单整个不
 * 渲染——**没有草稿就没有能 PUT 回去的东西**，桌面上真实的 `webhookUrl`
 * 不可能被一份编出来的默认值冲掉。断言的是「表单不存在」，不是「保存被
 * 拦住」：后者意味着 `draft` 里仍然躺着一份编出来的值，下一处疏忽就能把它
 * 送出去。
 */
describe('SettingsModal：一次都没读到过设置时，根本给不出可保存的草稿（整分支审查 I1）', () => {
  const renderNull = () => render(
    <AntApp>
      <SettingsModal {...NAV} open value={null} onClose={noop} onSave={async () => { throw new Error('这条路根本不该被走到'); }} />
    </AntApp>,
  );

  it('表单里的字段一个都不渲染——没有 Webhook 输入框，也没有专注时长', () => {
    renderNull();
    goto('提醒与通知');
    expect(screen.queryByPlaceholderText('https://…')).toBeNull();
    goto('专注');
    expect(screen.queryByText('专注时长')).toBeNull();
  });

  it('设置表单那颗「保存」不存在——站在一页要草稿的分区上也没有', () => {
    renderNull();
    goto('专注');
    const saveButtons = screen.getAllByRole('button').filter((b) => b.textContent?.replace(/\s/g, '') === '保存');
    expect(saveButtons.length).toBe(0);
  });

  it('说清楚为什么是空的，不是让人对着一片空白猜', () => {
    renderNull();
    goto('专注');
    expect(screen.getByText(/还没读到这台服务上的设置/)).toBeTruthy();
  });

  it('「服务地址」照常在——连不上的时候正是最需要能改它的时候（那份存在这台设备本地）', () => {
    renderNull();
    goto('数据与服务');
    expect(screen.getByLabelText('服务地址')).toBeTruthy();
  });
});

/**
 * 「导航显示」**跟着滴答清单拆成了两页**：`功能模块`（模块栏上那几个）和
 * `任务侧栏`（侧栏上那几个去处）。原来是一页里按段分列，那是抽屉时代的形状
 * ——一条 420px 的窄边栏装不下两级结构，只能靠段标题凑合。
 *
 * 拆开之后「这一项画在哪儿」由**页本身**回答，段标题不用再兼职说这件事，
 * 那句「（在模块栏上）」的后缀也就跟着不需要了（它曾经是「（最左那条竖栏）」，
 * 而那条栏在手机上是横着钉在最上面的，那句话在手机上是错的——同一处修了
 * 两次，第二次直接把病根去掉了）。
 */
describe('SettingsModal：导航显示拆成「功能模块」和「任务侧栏」两页', () => {
  const show = (over: Partial<Parameters<typeof SettingsModal>[0]> = {}) => render(
    <AntApp>
      <SettingsModal {...NAV} open value={settings} onClose={noop} onSave={async () => {}} {...over} />
    </AntApp>,
  );

  it('「功能模块」那一页列的是模块栏上那两段（换种看法 / 模块），不列「任务」', () => {
    show();
    goto('功能模块');
    expect(screen.getByText('换种看法')).toBeTruthy();
    expect(screen.getByLabelText('四象限的显示方式')).toBeTruthy();
    expect(screen.queryByLabelText('今天的显示方式')).toBeNull();
  });

  it('「任务侧栏」那一页列的是侧栏上那一段，不列模块', () => {
    show();
    goto('任务侧栏');
    expect(screen.getByLabelText('今天的显示方式')).toBeTruthy();
    expect(screen.queryByLabelText('四象限的显示方式')).toBeNull();
  });

  it('每一项还是那三档；「有内容时显示」只给挂得出数字的那几项', () => {
    show();
    goto('任务侧栏');
    const today = screen.getByLabelText('今天的显示方式') as HTMLSelectElement;
    expect([...today.options].map((o) => o.value)).toEqual(['show', 'auto', 'hide']);
    goto('功能模块');
    const quadrant = screen.getByLabelText('四象限的显示方式') as HTMLSelectElement;
    expect([...quadrant.options].map((o) => o.value)).toEqual(['show', 'hide']);
  });

  it('**空段不起标题**——一段里一项都没有时，那行小标题是句废话', () => {
    show({ navOptions: [{ key: 'today', label: '今天', group: 'tasks' as const, canAuto: true }] });
    goto('功能模块');
    expect(screen.queryByText('换种看法')).toBeNull();
  });
});

/**
 * 从抽屉换成弹层这件事本身。
 *
 * 抽屉是「从边上滑出来的一条」，420px 宽，十几项设置在里面只能一路往下滚；
 * 设置是一件要坐下来做的事。照滴答清单那张设置弹层的形状：左边一列分区、
 * 右边正文。
 */
describe('SettingsModal：左边一列分区、右边正文', () => {
  const show = () => render(
    <AntApp>
      <SettingsModal {...NAV} open value={settings} onClose={noop} onSave={async () => {}} />
    </AntApp>,
  );

  it('分区是 tablist，不是一列普通按钮——读屏会报「10 个中的第 3 个」，方向键也能切', () => {
    show();
    expect(screen.getByRole('tablist', { name: '设置分区' })).toBeTruthy();
    expect(screen.getAllByRole('tab')).toHaveLength(SETTING_SECTIONS.length);
  });

  it('**一次只画一页**：站在「专注」上时，别的页的控件不在 DOM 里', () => {
    show();
    goto('专注');
    expect(screen.getByText('专注时长')).toBeTruthy();
    // 藏起来的话，一次保存会把十几个没在屏幕上的控件一起提交，读屏也会把
    // 所有页的内容一次读完。
    expect(screen.queryByText('识别日期')).toBeNull();
    expect(screen.queryByLabelText('新任务默认清单')).toBeNull();
  });

  it('默认停在第一页（功能模块）', () => {
    show();
    expect(screen.getByRole('tab', { name: '功能模块' }).getAttribute('aria-selected')).toBe('true');
  });
});

/**
 * 新加的那几档设置（仿滴答清单「更多设置 → 任务默认值 / 智能识别」和
 * 「日期与时间 → 每周开始于」）。这里只钉「界面上改得动、保存时真的带出去」，
 * 每一档**做了什么**各有自己的测试（composeDefaults / smartInput / calendar）。
 */
describe('SettingsModal：新加的那几档', () => {
  const showWith = (onSave: (s: Partial<Settings>) => Promise<void>) => render(
    <AntApp>
      <SettingsModal {...NAV} open value={settings} onClose={noop} onSave={onSave} />
    </AntApp>,
  );
  const clickSave = () => fireEvent.click(
    screen.getAllByRole('button').find((b) => b.textContent?.replace(/\s/g, '') === '保存')!,
  );

  it('日期与时间没有改动时，不提交每周开始日', async () => {
    const onSave = vi.fn(async (_s: Partial<Settings>) => {});
    showWith(onSave);
    goto('日期与时间');
    expect(screen.getByLabelText('每周开始于')).toBeTruthy();
    clickSave();
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0]![0]).toEqual({});
  });

  it('默认标签：一行逗号分开的字变成数组，中英文逗号都认（中文输入法打出来的是全角）', async () => {
    const onSave = vi.fn(async (_s: Partial<Settings>) => {});
    showWith(onSave);
    goto('任务默认值');
    fireEvent.change(screen.getByLabelText('新任务默认标签'), { target: { value: '工作，紧急, 工作' } });
    clickSave();
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    // 去空白、去重。
    expect(onSave.mock.calls[0]![0].defaultTags).toEqual(['工作', '紧急']);
  });

  it('智能识别四个开关都在，「摘掉」那两个在对应的识别关掉时跟着禁用——没认出东西就没什么可摘', () => {
    render(
      <AntApp>
        <SettingsModal {...NAV} open value={{ ...settings, smartDate: false, smartTag: true }} onClose={noop} onSave={async () => {}} />
      </AntApp>,
    );
    goto('智能识别');
    const item = (label: string) => screen.getByText(label).closest('.ant-form-item') as HTMLElement;
    expect(item('把日期从标题里摘掉').querySelector('button')!.hasAttribute('disabled')).toBe(true);
    expect(item('把标签从标题里摘掉').querySelector('button')!.hasAttribute('disabled')).toBe(false);
  });

  it('保存时提交其他分区改过的字段', async () => {
    const onSave = vi.fn(async (_s: Partial<Settings>) => {});
    showWith(onSave);
    goto('专注');
    const focus = item('专注时长').querySelector('input') as HTMLInputElement;
    fireEvent.change(focus, { target: { value: '45' } });
    goto('日期与时间');
    clickSave();
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    // 站在「日期与时间」上点的保存，「专注」那一页刚改的值照样带出去了。
    expect(onSave.mock.calls[0]![0]).toEqual({ focusMinutes: 45 });
  });

  function item(label: string): HTMLElement {
    return screen.getByText(label).closest('.ant-form-item') as HTMLElement;
  }
});

describe('设置 → AI 拆解：怎么叫 AI', () => {
  const open = (value: Settings, onSave: (v: Partial<Settings>) => Promise<void> = async () => {}) => {
    render(
      <AntApp>
        <SettingsModal {...NAV} open value={value} onClose={noop} onSave={onSave} />
      </AntApp>,
    );
    goto('AI 拆解');
  };

  // 「显示订阅套餐节点」开关存 localStorage，用例间不能让上一条打开的状态漏过来。
  beforeEach(() => localStorage.clear());

  /**
   * 默认那档是「本机 Claude Code」，接口那三格连出现都不该出现——没选它的时候
   * 摆三个空框，人会以为不填就用不了 AI，而默认那条路压根不需要它们。
   */
  it('默认走本机命令行时，接口地址/模型/密钥都不画', () => {
    open(settings);
    expect(screen.queryByText('接口地址')).toBeNull();
    expect(screen.queryByText('模型')).toBeNull();
    expect(screen.queryByText('密钥')).toBeNull();
  });

  it('默认走本机命令行时显示命令行工具选择与路径框，未选自定义时不画参数模板框', () => {
    open(settings);
    expect(screen.getByText('命令行工具')).toBeDefined();
    expect(screen.getByRole('radio', { name: 'Claude Code' })).toBeDefined();
    expect(screen.getByRole('radio', { name: 'Antigravity CLI (agy)' })).toBeDefined();
    expect(screen.getByRole('radio', { name: 'OpenAI Codex' })).toBeDefined();
    expect(screen.getByRole('radio', { name: 'Gemini CLI' })).toBeDefined();
    expect(screen.getByRole('radio', { name: 'Aider' })).toBeDefined();
    expect(screen.getByRole('radio', { name: '自定义' })).toBeDefined();
    expect(screen.getByLabelText('命令行工具路径')).toBeDefined();
    expect(screen.queryByLabelText('自定义命令行参数')).toBeNull();
  });

  it('切到「自定义」后显示参数模板框，并可输入路径与模板', async () => {
    const onSave = vi.fn(async (_v: Partial<Settings>) => {});
    open(settings, onSave);

    fireEvent.click(screen.getByRole('radio', { name: '自定义' }));
    expect(screen.getByLabelText('自定义命令行参数')).toBeDefined();

    fireEvent.change(screen.getByLabelText('命令行工具路径'), { target: { value: 'my-agent' } });
    fireEvent.change(screen.getByLabelText('自定义命令行参数'), { target: { value: '--run "{prompt}"' } });

    fireEvent.click(screen.getAllByRole('button').find((b) => b.textContent?.replace(/\s/g, '') === '保存')!);
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0]).toMatchObject({
      aiCli: 'custom',
      aiCliPath: 'my-agent',
      aiCliCustomArgs: '--run "{prompt}"',
    });
  });

  it('选择 Antigravity CLI (agy) 保存时正确传出 aiCli: "agy"', async () => {
    const onSave = vi.fn(async (_v: Partial<Settings>) => {});
    open(settings, onSave);

    fireEvent.click(screen.getByRole('radio', { name: 'Antigravity CLI (agy)' }));
    fireEvent.change(screen.getByLabelText('命令行工具路径'), { target: { value: 'C:\\tools\\agy.exe' } });

    fireEvent.click(screen.getAllByRole('button').find((b) => b.textContent?.replace(/\s/g, '') === '保存')!);
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0]).toMatchObject({
      aiCli: 'agy',
      aiCliPath: 'C:\\tools\\agy.exe',
    });
  });

  it('切到「调接口」之后那三格才出现', () => {
    open(settings);
    fireEvent.click(screen.getByRole('radio', { name: '调接口' }));
    expect(screen.getByText('接口地址')).toBeDefined();
    expect(screen.getByText('模型')).toBeDefined();
    expect(screen.getByText('密钥')).toBeDefined();
  });

  /**
   * 本机那两条不带模型名（装了什么模型只有他自己知道）。拿空串去冲掉他已经填好的
   * 那个，等于按一下就把活儿弄丢了。
   */
  /**
   * 旧版这里钉的是「按一下只换地址，别把他填的模型名冲掉」——那条判据只有
   * 「全应用一格」的年代才成立：那一格着的模型名本来就是这次要用的那家。
   * 现在模型名跟着**记录**走，按一下是切到另一条记录，带过去旧那家的模型名
   * 恰恰是我们要消灭的那种串味（DeepSeek 的模型名发给 Ollama 只会换一个 400）。
   * 旧那条没丢，还在表里，点回去就是它原来那套。
   */
  it('切到没配过的一家：地址和模型名都跟着这一家，旧那条留在表里', async () => {
    const onSave = vi.fn(async (_v: Partial<Settings>) => {});
    open({ ...settings, aiMode: 'api', ...at({ aiBaseUrl: 'https://x.test/v1', aiModel: '我自己填的' }) }, onSave);
    selectVendor('Ollama（本机）');

    expect(urlInput().value).toBe('http://127.0.0.1:11434/v1/chat/completions');
    expect(modelInput().value, '模型名是端点的属性，不跟着别家过来').toBe('');

    fireEvent.click(screen.getAllByRole('button').find((b) => b.textContent?.replace(/\s/g, '') === '保存')!);
    void waitFor(() => expect(onSave).toHaveBeenCalled());
    const saved = onSave.mock.calls[0][0] as Settings;
    expect(saved.aiEndpoints['x'].model, '原来那条还在表里，点回去还是它自己那套').toBe('我自己填的');
    const fresh = Object.entries(saved.aiEndpoints).find(([id]) => id !== 'x')?.[1];
    expect(fresh?.baseUrl, '新那一条按地址立了身份，模型名是空的').toBe('http://127.0.0.1:11434/v1/chat/completions');
    expect(fresh?.model).toBe('');
  });

  it('地址框照样能自己写——预置只是起点，不是白名单', () => {
    open({ ...settings, aiMode: 'api' });
    const url = urlInput();
    fireEvent.change(url, { target: { value: 'http://192.168.1.9:8080/v1' } });
    expect(url.value).toBe('http://192.168.1.9:8080/v1');
  });

  /**
   * 「最近用过」存在的理由：**自建/局域网端点没有预置可点**。provider 目录那七枚
   * 本机芯片钉的全是 `127.0.0.1` 加各家默认端口，一台局域网机器换的是 IP，于是每次
   * 都得重敲一整串。这条钉住「存过 → 下拉里点得回来」。
   */
  it('存过的地址出现在下拉里，点一下填进框，不用重敲', () => {
    localStorage.setItem('aiBaseUrlHistory', JSON.stringify(['http://192.168.2.127:8317']));
    open({ ...settings, aiMode: 'api' });
    fireEvent.mouseDown(urlInput());
    fireEvent.click(urlOption('http://192.168.2.127:8317'));
    expect(urlInput().value).toBe('http://192.168.2.127:8317');
  });

  /**
   * 自由输入那一半不能被候选吃掉——改成 Select（只能选）之后手填的 LAN 地址就没了，
   * 而这一栏的全部意义就是「目录里没有的地址照样能用」。
   */
  it('有候选也照样能自己写', () => {
    localStorage.setItem('aiBaseUrlHistory', JSON.stringify(['http://192.168.2.127:8317']));
    open({ ...settings, aiMode: 'api' });
    const url = urlInput();
    fireEvent.mouseDown(url);
    fireEvent.change(url, { target: { value: 'http://192.168.2.9:8317' } });
    expect(url.value).toBe('http://192.168.2.9:8317');
  });

  /**
   * 这一栏是「最近用过」不是搜索框：改地址改的通常就是末段那三位，一边敲一边筛
   * 会把正想点的那条筛没（`filterOption={false}` 的理由）。
   */
  it('候选不跟着已经敲进去的字筛', () => {
    localStorage.setItem('aiBaseUrlHistory', JSON.stringify(['http://192.168.2.127:8317', 'http://192.168.2.9:11434/v1']));
    open({ ...settings, aiMode: 'api' });
    const url = urlInput();
    fireEvent.change(url, { target: { value: 'http://192.168.2.77' } });
    fireEvent.mouseDown(url);
    expect(urlOption('http://192.168.2.127:8317')).toBeTruthy();
  });

  it('保存成功的地址才进清单：存进 localStorage，形状是数组', async () => {
    const onSave = vi.fn(async (_v: Partial<Settings>) => {});
    open({ ...settings, aiMode: 'api', ...at({ aiBaseUrl: 'http://192.168.2.127:8317', aiModel: 'm', aiKey: 'k' }) }, onSave);
    fireEvent.click(screen.getAllByRole('button').find((b) => b.textContent?.replace(/\s/g, '') === '保存')!);
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(JSON.parse(localStorage.getItem('aiBaseUrlHistory')!)).toEqual(['http://192.168.2.127:8317']);
  });

  /**
   * 存不上那次正是「地址很可能填错」的一次，把它推荐出来等于把错的那条钉在框下面。
   */
  it('保存失败不入清单', async () => {
    const onSave = vi.fn(async (_v: Partial<Settings>) => { throw new Error('存不上'); });
    open({ ...settings, aiMode: 'api', ...at({ aiBaseUrl: 'http://192.168.2.127:8317', aiModel: 'm', aiKey: 'k' }) }, onSave);
    fireEvent.click(screen.getAllByRole('button').find((b) => b.textContent?.replace(/\s/g, '') === '保存')!);
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(localStorage.getItem('aiBaseUrlHistory')).toBeNull();
  });

  /** `cli` 模式下地址框压根不渲染，`Settings` 里躺着的是一年前的残留值。 */
  it('走本机命令行时存的那个地址不记——那是残留，不是这次用的', async () => {
    const onSave = vi.fn(async (_v: Partial<Settings>) => {});
    open({ ...settings, aiMode: 'cli', ...at({ aiBaseUrl: 'http://192.168.2.127:8317' }) }, onSave);
    fireEvent.click(screen.getAllByRole('button').find((b) => b.textContent?.replace(/\s/g, '') === '保存')!);
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(localStorage.getItem('aiBaseUrlHistory')).toBeNull();
  });

  /**
   * 「模型」那格是 AutoComplete：地址对上目录里某一家的端点，就出它家那份模型清单
   * —— 地址是手填改过的，反查不到就出不来候选，但那格照样能自由输入（下面两条钉住
   * 这两头，免得哪天改成下拉之后就拦掉手填了）。
   */
  it('模型候选显示可读名称和原始 ID，点选后填入的是原始 ID', () => {
    const preset = deepSeekPreset();
    const candidate = modelSuggestionsFor(preset.url).find(option => option.value !== preset.model)!;
    open({ ...settings, aiMode: 'api' });
    fireEvent.click(screen.getByText(preset.label));
    fireEvent.mouseDown(modelInput());
    expect(screen.getByText(candidate.value, { selector: '.ink-ai-model-option .ant-typography' })).toBeTruthy();
    fireEvent.click(modelOption(candidate.label));
    expect(modelInput().value).toBe(candidate.value);
  });

  it('手填的地址查不到候选，但模型名照样能自己写', () => {
    open({ ...settings, aiMode: 'api', ...at({ aiBaseUrl: 'http://192.168.1.9:8080/v1', aiModel: 'm' }) });
    const model = modelInput() as HTMLInputElement;
    fireEvent.mouseDown(model);
    expect(screen.queryByRole('option')).toBeNull();
    fireEvent.change(model, { target: { value: '本地装的模型' } });
    expect(model.value).toBe('本地装的模型');
  });

  /**
   * 两个订阅套餐端点默认隐藏（官方文档写明有封号风险，见开关旁的说明），
   * 但只是「默认选项不显示」——不是禁用：高级开关一开就出现。
   */
  it('两个订阅套餐预置默认藏着；打开高级开关后出现，偏好写入 localStorage', () => {
    open({ ...settings, aiMode: 'api' });
    fireEvent.mouseDown(screen.getByRole('combobox', { name: '选择厂商' }));
    expect(screen.queryByText('字节方舟 Coding Plan', { selector: '.ant-select-item-option-content' })).toBeNull();
    expect(screen.queryByText('阿里百炼 Token Plan', { selector: '.ant-select-item-option-content' })).toBeNull();
    // 其余预置照常显示，不是整块被藏了。
    expect(screen.getByRole('checkbox', { name: 'DeepSeek' })).toBeTruthy();
    const advanced = screen.getByText('高级选项');
    expect(advanced.closest('details')?.open).toBe(false);
    fireEvent.click(advanced);
    expect(advanced.closest('details')?.open).toBe(true);
    fireEvent.click(screen.getByRole('switch', { name: '显示订阅套餐节点（Coding Plan / Token Plan）' }));
    expect(localStorage.getItem('showCodingPlans')).toBe('1');
    expect(screen.getByText(/套餐仅限/)).toBeTruthy();
    selectVendor('字节方舟 Coding Plan');
    expect(urlInput().value).toBe('https://ark.cn-beijing.volces.com/api/coding/v3/chat/completions');
  });

  it('上次打开过开关，重新挂载后两个预置直接可见——偏好被记住', () => {
    localStorage.setItem('showCodingPlans', '1');
    open({ ...settings, aiMode: 'api' });
    selectVendor('阿里百炼 Token Plan');
    expect(urlInput().value)
      .toBe('https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions');
  });

  it('打开开关后点订阅套餐预置，套餐端点地址和模型一起填好', () => {
    open({ ...settings, aiMode: 'api' });
    fireEvent.click(screen.getByText('高级选项'));
    fireEvent.click(screen.getByRole('switch', { name: '显示订阅套餐节点（Coding Plan / Token Plan）' }));

    selectVendor('字节方舟 Coding Plan');
    expect((urlInput()).value)
      .toBe('https://ark.cn-beijing.volces.com/api/coding/v3/chat/completions');
    expect(modelInput().value)
      .toBe('doubao-seed-evolving');

    selectVendor('阿里百炼 Token Plan');
    expect((urlInput()).value)
      .toBe('https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions');
    expect(modelInput().value)
      .toBe('qwen3.8-flash');
  });

  /**
   * hidden 只过滤「默认选项列表」：他已存的配置恰好落在隐藏预置上时，
   * 那颗 Tag 必须照常显示且高亮——否则界面上看不到当前选中了什么，
   * 切开关也不该改写他已有的配置。另一家没选中的仍然藏着。
   */
  it('已存地址命中隐藏预置时，开关关着也把那颗 Tag 留住并高亮', () => {
    open({
      ...settings,
      aiMode: 'api',
      ...at({
        id: 'volcengine',
        aiBaseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3/chat/completions',
        aiModel: 'doubao-seed-2.0-code',
      }),
    });

    // antd 6 的 CheckableTag 是 role="checkbox" 的 span，选中态在 aria-checked 上。
    const volcTag = screen.getByRole('checkbox', { name: '字节方舟 Coding Plan' });
    expect(volcTag.getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByText('阿里百炼 Token Plan')).toBeNull();
  });

  it('编辑端点时保留同一端点的掩码密钥', async () => {
    // 参数类型要写出来：`vi.fn(async () => {})` 的调用记录在类型上是个空元组，
    // 读 `calls[0][0]` 编译期就红。
    const onSave = vi.fn(async (_v: Partial<Settings>) => {});
    open({ ...settings, aiMode: 'api', ...at({ aiBaseUrl: 'https://x.test/v1', aiModel: 'm', aiKey: '••••ijkl' }) }, onSave);
    fireEvent.change(modelInput(), { target: { value: 'new-model' } });
    fireEvent.click(screen.getAllByRole('button').find((b) => b.textContent?.replace(/\s/g, '') === '保存')!);

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0]).toMatchObject({
      aiEndpoints: { x: { baseUrl: 'https://x.test/v1', model: 'new-model', key: '••••ijkl' } },
    });
  });
});

/**
 * **「测试连接」补的是一个真实的缺口**：服务地址那一格早就有这颗按钮，而 AI 这三格
 * 填完之后唯一的验证方式是真跑一次拆解——要等一两分钟、烧一次额度，失败还是以
 * 看板顶上一条红横幅的形式出现，离刚填的这三个框十万八千里。
 */
describe('设置 → AI 拆解：测试连接', () => {
  const open = (value: Settings) => {
    render(
      <AntApp>
        <SettingsModal {...NAV} open value={value} onClose={noop} onSave={async () => {}} />
      </AntApp>,
    );
    goto('AI 拆解');
  };
  const apiCfg = { ...settings, aiMode: 'api' as const, ...at({ aiBaseUrl: 'https://x.test/v1', aiModel: 'm', aiKey: '••••ijkl' }) };
  const btn = () => screen.getAllByRole('button').find((b) => b.textContent?.replace(/\s/g, '') === '测试连接')!;

  beforeEach(() => { testAi.mockClear(); testAi.mockResolvedValue({ ok: true }); });

  it('本机命令行那一档不画这颗——那条路没有接口可测', () => {
    open(settings);
    expect(screen.queryByText('测试连接')).toBeNull();
  });

  it('把此刻框里那三格送出去，不是存着的那份', async () => {
    open(apiCfg);
    fireEvent.change(modelInput(), { target: { value: '刚改的模型' } });
    fireEvent.click(btn());
    await waitFor(() => expect(testAi).toHaveBeenCalled());
    expect(testAi.mock.calls[0][0]).toEqual({ endpointId: 'x', baseUrl: 'https://x.test/v1', model: '刚改的模型', apiKey: '••••ijkl' });
  });

  it('通了说一句连接成功', async () => {
    open(apiCfg);
    fireEvent.click(btn());
    await waitFor(() => expect(screen.getByText(/连接成功/)).toBeDefined());
  });

  /** 报错原样显示——「401」三个字没告诉他是钥匙错还是没充值。 */
  it('不通就把接口那句话原样摆出来，不换成一句笼统的「失败」', async () => {
    testAi.mockResolvedValue({ ok: false, error: '接口回了 401：Incorrect API key' });
    open(apiCfg);
    fireEvent.click(btn());
    await waitFor(() => expect(screen.getByText(/Incorrect API key/)).toBeDefined());
  });

  /** 离线时 `api.testAi` 直接抛（offlineUnsupported）。也是「没测成」，不能静默。 */
  it('调用本身抛了也给一句话，不是什么都不显示', async () => {
    testAi.mockRejectedValue(new Error('离线时无法测试 AI 接口，连接服务器之后再试'));
    open(apiCfg);
    fireEvent.click(btn());
    await waitFor(() => expect(screen.getByText(/离线时无法测试 AI 接口/)).toBeDefined());
  });

  /**
   * 一条绿色的「连接成功」挂在**已经被改过**的地址旁边，比没有结论更糟——
   * 他会以为新填的这个也验过了。
   */
  it('改了任何一格就把上一次的结论清掉', async () => {
    open(apiCfg);
    fireEvent.click(btn());
    await waitFor(() => expect(screen.getByText(/连接成功/)).toBeDefined());

    fireEvent.change(urlInput(), { target: { value: 'https://换了.test/v1' } });
    expect(screen.queryByText(/连接成功/)).toBeNull();
  });

  it('点一个预置的名字也算改了，同样清掉', async () => {
    open(apiCfg);
    fireEvent.click(btn());
    await waitFor(() => expect(screen.getByText(/连接成功/)).toBeDefined());

    fireEvent.click(screen.getByText('DeepSeek'));
    expect(screen.queryByText(/连接成功/)).toBeNull();
  });
});

/**
 * 「导入数据」：选一份「导出数据」的九键 JSON，确认框先报每张表的条数、
 * 说清整表替换/附件不恢复/回滚备份三件事，点「替换」才发请求。
 * 这里的文件挑选走真实 `<input type="file">`（`fireEvent.change` 塞 File），
 * 跟导出那条点真实按钮、跑真实 `exportData()` 是同一个思路。
 */
describe('SettingsModal：导入数据', () => {
  /** 一份形状齐全的九键备份：八张表加 settings，条数就用顶部那几份夹具。 */
  const nineKey = (over: Record<string, unknown> = {}) => JSON.stringify({
    inbox, tasks, settings, proposals,
    lists: [], folders: [], countdowns: [], insights: [], trash: [], ...over,
  });

  const pickFile = (content: string) => {
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File([content], 'b.json')] } });
  };

  /** antd 给两个汉字的按钮插空格（「替 换」），按文字找先去空白——本文件惯例。
   *  找不到返回 undefined，不抛——第二条用例断的正是「没有这颗」。 */
  const replaceBtn = () =>
    screen.getAllByRole('button').find((b) => b.textContent?.replace(/\s/g, '') === '替换');

  beforeEach(() => {
    importData.mockReset();
    importData.mockResolvedValue({ ok: true, counts: {}, backupFile: '数据-导入前-20260926-120000.json' });
  });

  /** 确认框画在「数据与服务」分区里：切走分区它必须一起被收掉，而不是
   *  「看不见但还开着」——下次切回来冒出来一份不知道什么时候的旧确认。 */
  it('开着确认框切去别的分区再切回：旧确认框不残留', async () => {
    render(
      <AntApp>
        <SettingsModal {...NAV} open value={settings} onClose={noop} onSave={async () => {}} />
      </AntApp>,
    );
    goto('数据与服务');
    pickFile(nineKey());
    await waitFor(() => expect(screen.getByText(/任务 1 条/)).toBeTruthy());
    goto('功能模块');
    goto('数据与服务');
    expect(screen.queryByText(/任务 1 条/)).toBeNull();
    expect(importData).not.toHaveBeenCalled();
  });

  it('合法备份 → 确认框先报条数、点「替换」把整份 payload 交出去', async () => {
    render(
      <AntApp>
        <SettingsModal {...NAV} open value={settings} onClose={noop} onSave={async () => {}} />
      </AntApp>,
    );
    goto('数据与服务');
    pickFile(nineKey());

    // 条数：任务夹具正好 1 条；三句警告里的附件那句也要在。
    await waitFor(() => expect(screen.getByText(/任务 1 条/)).toBeTruthy());
    expect(screen.getByText(/记录 1 条/)).toBeTruthy();
    expect(screen.getByText(/附件文件不会被恢复/)).toBeTruthy();

    fireEvent.click(replaceBtn()!);
    await waitFor(() => expect(importData).toHaveBeenCalledTimes(1));
    expect(importData.mock.calls[0][0]).toEqual(expect.objectContaining({ tasks, inbox, settings }));
  });

  it('坏 JSON：一句「不是合法的 JSON」，不发任何导入请求', async () => {
    render(
      <AntApp>
        <SettingsModal {...NAV} open value={settings} onClose={noop} onSave={async () => {}} />
      </AntApp>,
    );
    goto('数据与服务');
    pickFile('{这根本不是 JSON');

    // 断言写法照 App.test.tsx / OfflineWrite.test.tsx 的先例：message.error 渲染到
    // DOM 上挂 `.ant-message-error`，文字本身也在 body 里。
    await waitFor(() => expect(document.querySelector('.ant-message-error')).toBeTruthy());
    expect(screen.getByText(/不是合法的 JSON/)).toBeTruthy();
    expect(importData).not.toHaveBeenCalled();
    // 也没走到确认框——屏幕上没有那颗「替换」。
    expect(replaceBtn()).toBeUndefined();
  });

  it('服务端 400：那句点名 表[序号] 的中文原样上屏，不换措辞', async () => {
    importData.mockRejectedValue(new Error('tasks[0] 的 status「进行中」不是五档之一'));
    render(
      <AntApp>
        <SettingsModal {...NAV} open value={settings} onClose={noop} onSave={async () => {}} />
      </AntApp>,
    );
    goto('数据与服务');
    pickFile(nineKey());
    await waitFor(() => expect(screen.getByText(/任务 1 条/)).toBeTruthy());

    fireEvent.click(replaceBtn()!);
    await waitFor(() => expect(document.querySelector('.ant-message-error')).toBeTruthy());
    expect(screen.getByText(/tasks\[0\]/)).toBeTruthy();
  });
});

/**
 * 开关的名字。`Form.Item` 的 `label` 在没有 `name` 时生成不出 `htmlFor`，那串
 * 中文就只停在标签那一格里，控件本身对读屏只剩「开关，未选中」——设计稿探针
 * 在「设置·AI 那一节」量出来的正是这一颗。
 *
 * **判据是「按 role 收齐、逐颗查属性」**，不是 `getByRole('switch', {name})`：
 * 按名字查的那几条本来就要求有名字才查得到，名字删掉它们照红，但那种红挡不住
 * 「以后新加一颗没名字的」——按名字查的永远是已命名的那几颗，没名字的那颗
 * 从来不在任何查询里出现过。
 */
describe('SettingsModal：每一颗开关都说得出自己是什么', () => {
  const SECTIONS = ['提醒与通知', '日期与时间', '智能识别', 'AI 拆解'];

  it('这四页上的开关，每一颗都带 aria-label', async () => {
    render(
      <AntApp>
        <SettingsModal {...NAV} open value={settings} onClose={noop} onSave={async () => {}} />
      </AntApp>,
    );
    for (const section of SECTIONS) {
      goto(section);
      // 先等这一页真的画出来。不等的话 `getAllByRole` 拿到空数组，循环一次不跑，
      // 这条测试会「什么都没检查」地通过。
      await waitFor(() => expect(screen.getAllByRole('switch').length).toBeGreaterThan(0));
      for (const sw of screen.getAllByRole('switch')) {
        expect(sw.getAttribute('aria-label'), `${section} 页上有一颗开关没名字`).toBeTruthy();
      }
    }
  });
});
/**
 * 那一排分区挂着 `role="tablist"`，代码里那句注释写着「方向键也能切」——**而
 * 这个组件从来没有过那个处理器**（全仓库只有分栏界线 `ColGrip` 处理过方向键）。
 * 读屏按 tablist 那套规矩念给用户听的，是一个键盘上走得动的组；Tab 一路过十个
 * 按钮不是那件事。这一组用例把注释承诺的东西补上，并钉住 roving tabindex
 * （只有选中那一颗在 Tab 顺序里，Tab 键因此是「进出这一组」而不是「数完十颗」）。
 */
describe('设置那一排分区的键盘走位', () => {
  const open = () => render(
    <AntApp><SettingsModal {...NAV} open value={settings} onClose={noop} onSave={async () => {}} /></AntApp>,
  );
  const tab = (label: string) => screen.getByRole('tab', { name: label });
  const selected = () => screen.getAllByRole('tab')
    .find((t) => t.getAttribute('aria-selected') === 'true')!.textContent;
  const last = SETTING_SECTIONS[SETTING_SECTIONS.length - 1].label;

  it('右方向键下一节、左方向键上一节，两头绕得回去', () => {
    open();
    expect(selected()).toBe('功能模块');
    fireEvent.keyDown(tab('功能模块'), { key: 'ArrowRight' });
    expect(selected()).toBe('任务侧栏');
    // **焦点得跟着高亮走**：不 focus 的话用户按第二下还是从原来那颗上按的，
    // 读屏念的是那颗（「未选中」），而屏幕上的高亮已经走到别处了。
    expect(document.activeElement, '高亮走了，焦点没走').toBe(tab('任务侧栏'));
    fireEvent.keyDown(tab('任务侧栏'), { key: 'ArrowLeft' });
    expect(selected()).toBe('功能模块');
    fireEvent.keyDown(tab('功能模块'), { key: 'ArrowLeft' });
    expect(selected()).toBe(last);
  });

  it('只有选中那一颗在 Tab 顺序里，而且跟着高亮换', () => {
    open();
    const tabs = screen.getAllByRole('tab');
    expect(tabs.length, '分区数变了——这条用例认的是「十节」').toBe(SETTING_SECTIONS.length);
    expect(tabs.filter((t) => t.tabIndex === 0).map((t) => t.textContent)).toEqual(['功能模块']);
    fireEvent.keyDown(tab('功能模块'), { key: 'ArrowRight' });
    expect(tab('任务侧栏').tabIndex, '新选中那颗没进 Tab 顺序').toBe(0);
    expect(tab('功能模块').tabIndex, '旧的那颗还留在 Tab 顺序里').toBe(-1);
  });
});
/**
 * 「谁来拆」这一节重排之后钉的东西。原来那一屏是八格一列排到底：三十多枚厂商
 * chip 铺成一面墙、「谁来拆」和「什么时候拆」之间没有缝、点一家之后焦点还站在
 * 地址框里。这几条各钉一处改动，删掉任何一处都会红。
 */
describe('设置 → AI 拆解：厂商那一排与小分组', () => {
  const open = (value: Settings) => {
    render(
      <AntApp><SettingsModal {...NAV} open value={value} onClose={noop} onSave={async () => {}} /></AntApp>,
    );
    goto('AI 拆解');
  };
  const api = (over: Parameters<typeof at>[0] = {}) => open({ ...settings, aiMode: 'api', ...at(over) });
  const chip = (label: string) => screen.getByRole('checkbox', { name: label });
  const keyBox = () => screen.getByPlaceholderText('留空 = 不带密钥');

  beforeEach(() => localStorage.clear());

  it('默认只露一排常用的，全部厂商在可搜索分组下拉里', () => {
    api();
    const shown = document.querySelectorAll('.ink-ai-chips .ant-tag-checkable');
    expect(shown.length, '快捷芯片最多露 6 枚').toBeLessThanOrEqual(6);
    expect(screen.queryByRole('button', { name: /更多厂商/ })).toBeNull();
    expect(screen.getByRole('combobox', { name: '选择厂商' })).toBeTruthy();

    selectVendor('Mistral');
    expect(urlInput().value).toBe('https://api.mistral.ai/v1/chat/completions');
  });

  it('没存过地址时，本机那几家在分组下拉里而非快捷芯片排里', () => {
    api();
    expect(screen.queryByText('Ollama（本机）')).toBeNull();
    selectVendor('Ollama（本机）');
    expect(urlInput().value).toBe('http://127.0.0.1:11434/v1/chat/completions');
  });

  it('这台机器上存过的地址，那一排里排得进来——不用先翻下拉', () => {
    localStorage.setItem('aiBaseUrlHistory', JSON.stringify(['http://127.0.0.1:11434/v1/chat/completions']));
    api();
    expect(screen.getByText('Ollama（本机）'), '用过一次就该回到前排').toBeTruthy();
  });

  it('当前地址落在收起那一层时，那一枚仍留在前排并且是选中的', () => {
    api({ aiBaseUrl: 'https://api.moonshot.cn/v1/chat/completions' });
    const k = chip('Kimi (Moonshot)');
    expect(k.getAttribute('aria-checked'), '已选的那一枚不能被藏没').toBe('true');
  });

  it('供应商不允许完全关闭：最低档不显示为关闭，保存仍使用历史 off 键', async () => {
    const minimal = { reasoning_effort: 'minimal' };
    const spy = vi.spyOn(aiThinking, 'resolveThinkingSpec').mockReturnValue({
      isKnownCatalog: true, isCustomModel: false, supported: true, binary: false,
      canDisable: false, hasMinimal: true, levels: ['off', 'low'], defaultLevel: 'low',
      wireFor: level => level === 'off' ? minimal : { reasoning_effort: 'low' },
    });
    try {
      const onSave = vi.fn(async (_v: Partial<Settings>) => {});
      const saved = at({ aiBaseUrl: 'https://minimal.example.test/v1', aiModel: 'fixture-minimal' });
      render(<AntApp><SettingsModal {...NAV} open value={{ ...settings, aiMode: 'api', ...saved }} onClose={noop} onSave={onSave} /></AntApp>);
      goto('AI 拆解');
      expect(screen.queryByRole('radio', { name: /^关闭$/ })).toBeNull();
      fireEvent.click(screen.getByRole('radio', { name: /^最低$/ }));
      expect(screen.getByText(/该模型仍会进行推理/)).toBeTruthy();
      fireEvent.click(screen.getAllByRole('button').find((b) => b.textContent?.replace(/\s/g, '') === '保存')!);
      await waitFor(() => expect(onSave).toHaveBeenCalled());
      expect(onSave.mock.calls[0]![0].aiEndpoints?.x).toMatchObject({
        model: 'fixture-minimal', thinking: 'off', thinkingParams: minimal,
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('思考强度默认自动开启并随保存送出', async () => {
    const onSave = vi.fn(async (_v: Partial<Settings>) => {});
    render(
      <AntApp><SettingsModal {...NAV} open value={{ ...settings, aiMode: 'api' }} onClose={noop} onSave={onSave} /></AntApp>,
    );
    goto('AI 拆解');
    const preset = deepSeekPreset();
    const expected = aiThinking.reconcileThinking(preset.url, preset.model, undefined, true);
    expect(expected.thinking).toBeDefined();
    fireEvent.click(screen.getByText(preset.label));
    fireEvent.click(screen.getAllByRole('button').find((b) => b.textContent?.replace(/\s/g, '') === '保存')!);
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0]![0].aiEndpoints?.[preset.providerKey]).toMatchObject({ model: preset.model, ...expected });
  });

  it('点一家厂商：地址和模型一起填好，焦点交给密钥框，不留在地址框里', () => {
    api();
    fireEvent.mouseDown(urlInput());
    urlInput().focus();
    const preset = deepSeekPreset();
    fireEvent.click(screen.getByText(preset.label));
    expect(urlInput().value).toBe(preset.url);
    expect(modelInput().value).toBe(preset.model);
    expect(document.activeElement, '焦点该落在下一格要填的东西上').toBe(keyBox());
  });

  /**
   * 「自定义」是按一家**新的**来配的：地址、密钥、模型名一律从空白开始。
   * 带过来的话就等于承认「这条新记录该用别家的模型名」，那正是刚消灭的东西；
   * 拿同一个模型走自己反代的人重敲一次名字，比让两家互相串干净。
   */
  it('「自定义」那颗：起一条空白的记录，光标进地址框', () => {
    api({ id: 'deepseek', aiBaseUrl: 'https://api.deepseek.com/chat/completions', aiModel: 'deepseek-flash', aiKey: 'sk-deepseek-key' });
    fireEvent.click(screen.getByRole('button', { name: '自定义' }));
    expect(urlInput().value).toBe('');
    expect(modelInput().value).toBe('');
    expect((screen.getByLabelText('密钥') as HTMLInputElement).value).toBe('');
    expect(document.activeElement).toBe(urlInput());
  });

  it('地址不在目录里时，那一格下面说清「这三格全是你自己的」', () => {
    api({ aiBaseUrl: 'http://192.168.1.9:8080/v1/chat/completions' });
    expect(screen.getByText(/不在厂商目录里/)).toBeTruthy();
  });

  it('地址落在某一家预置上时，那句「不在目录里」不出现', () => {
    const url = deepSeekPreset().url;
    api({ aiBaseUrl: url });
    expect(screen.queryByText(/不在厂商目录里/)).toBeNull();
    const docs = screen.getByRole('link', { name: 'API 文档' });
    const keyLink = screen.getByRole('link', { name: '获取密钥' });
    const resources = endpointResourcesFor(url);
    expect(docs.getAttribute('href')).toBe(resources?.docs);
    expect(keyLink.getAttribute('href')).toBe(resources?.apiKeyUrl);
    expect(docs.closest('.ink-ai-vendor-head')).toBe(screen.getByText('服务商', { exact: true }).parentElement);
    expect(keyLink.parentElement).toBe(screen.getByText('密钥', { exact: true }).parentElement);

    fireEvent.change(urlInput(), { target: { value: 'https://example.com/v1' } });
    expect(screen.queryByRole('link', { name: 'API 文档' })).toBeNull();
    expect(screen.queryByRole('link', { name: '获取密钥' })).toBeNull();
  });

  /**
   * 目录里没有模型清单的那几家（本机服务），存过名字之后屏幕上得有一句话说清
   * 「这个名字是之前填的、不是从清单来的」。触发条件从「刚按了一下本机芯片」
   * 改成「当前这一条记录自己存着名字」——那才是这句话为真的时候。
   */
  it('本机那一家存过模型名时，说清那个名字是之前填的', () => {
    api({ id: 'ollama', aiBaseUrl: 'http://127.0.0.1:11434/v1/chat/completions', aiModel: 'qwen2.5:7b' });
    expect(urlInput().value).toBe('http://127.0.0.1:11434/v1/chat/completions');
    expect(modelInput().value).toBe('qwen2.5:7b');
    expect(screen.getByText(/是之前填的/), '屏幕上得有一句话说这个模型名是旧的').toBeTruthy();
  });

  it('这一节分成「谁来拆」和「什么时候拆」两块，中间那道缝看得见', () => {
    api();
    const heads = [...document.querySelectorAll('.ink-set-group')].map((h) => h.textContent);
    expect(heads).toEqual(['谁来拆', '什么时候拆']);
  });

  /**
   * 这三格一直**没有名字**，只是量不到：这一面从来不在表里（夹具的 `aiMode` 写的是
   * cli，那一屏画的是命令行那几个单选），这一轮补上 `mode: 'api'` 才第一次进表，
   * 探针当场报出「无名字控件 3」。
   *
   * 名字按探针那把尺子**算**出来，不是读 `aria-label` 这个属性：`aria-labelledby`
   * 要跟到那个元素去读文本，外面包着的 `<label>` 也算——尺子不认的修法等于没修。
   * **占位符不算名字**（一落笔就没了，而读屏每次焦点都得念得出来），而 `Form.Item`
   * 的 `label` 只有配上 `name` 才会变成 `<label for>`，这一屏的草稿不是 antd 受控
   * 表单，所以「接口地址」那两个字原本在 DOM 里跟这个框一点关系都没有。
   */
  it('接口地址 / 模型 / 密钥 三格各有名字——读屏焦点进来念得出来', () => {
    api();
    const accName = (el: Element): string => {
      const by = el.getAttribute('aria-labelledby');
      const viaIds = by
        ? by.split(/\s+/).map((id) => document.getElementById(id)?.textContent?.trim()).filter(Boolean).join(' ')
        : '';
      return viaIds || el.getAttribute('aria-label') || el.closest('label')?.textContent?.trim() || '';
    };
    expect(accName(urlInput()), '地址框没名字：焦点进来只念得出「组合框」').toBe('接口地址');
    expect(accName(modelInput()), '模型框没名字').toBe('模型');
    expect(accName(keyBox()), '密钥框没名字').toBe('密钥');
  });
});

/**
 * **设置面板里的几段说明不许和控件/事实对不上。**
 *
 * 这一组盯三件事，都是同一个仓库反复栽过的形状——「界面说的跟实际不符」：
 *
 * ① 「任务侧栏」那页说「『有内容时显示』只有导航上会挂数字的那几项才选得了」，
 *    可它下面的「已完成」「垃圾箱」**并不挂数字、却都有这一档**——判据早就从
 *    「有没有 count」改成「有没有 hasContent」（`lib/navVisibility.ts` 的
 *    `canAuto`），说明文字还停在老规矩，用户按它推断只会以为是自己看错了。
 *
 * ② 「关于」那页原来写着「data/ 下（inbox/、tasks/、proposals/ **三个目录**）」——
 *    那是只有三张表的时候的事，现在是八张；同一面板的「数据与服务」页自己写的
 *    是八样。两页对同一件事两种说法。
 *
 * ③ 「数据与服务」那段话里那批表的名字和数量、还有导入确认框里的「九张表」，
 *    现在都从同一份清单（`IMPORT_LABELS`）派生——所以这段断言钉的是「它们
 *    说的是同一批表」，而不是把某几个字面量抄一遍。
 */
describe('SettingsModal：说明文字得跟控件和事实对得上', () => {
  const show = () => render(
    <AntApp>
      <SettingsModal {...NAV} open value={settings} onClose={noop} onSave={async () => {}} />
    </AntApp>,
  );

  it('「任务侧栏」那页说清了谁能选「有内容时显示」——不再说只有挂数字的才选得了', () => {
    show();
    goto('任务侧栏');
    expect(screen.getByText(/能判断出空不空/)).toBeTruthy();
    // 底下确实有「已完成」「垃圾箱」这两项，而它们**不挂数字**——说明文字跟控件
    // 对不上时，用户只会怀疑自己看错了。
    expect(screen.queryByText(/只有导航上会挂数字的那几项才选得了/)).toBeNull();
  });

  it('「关于」那页不再说「三个目录」——data/ 下是八张表', () => {
    show();
    goto('关于');
    expect(screen.queryByText(/三个目录/)).toBeNull();
    expect(screen.getByText(/一条记录一个文件/)).toBeTruthy();
  });

  it('「数据与服务」那页说的是八张表、导入换的是九张表——两处对同一批表', () => {
    show();
    goto('数据与服务');
    expect(screen.getByText(/把 data\/ 下的 8 张表/)).toBeTruthy();
    expect(screen.getByText(/导入是把这 9 张表整表换回去/)).toBeTruthy();
  });
});

describe('SettingsModal：数据与服务页的开机启动开关', () => {
  afterEach(() => {
    delete window.shiyeDesktop;
  });

  it('纯网页端（无 desktop bridge）：开机启动开关禁用并给出提示', () => {
    delete window.shiyeDesktop;
    render(
      <AntApp>
        <SettingsModal {...NAV} open value={settings} onClose={noop} onSave={async () => {}} />
      </AntApp>,
    );
    goto('数据与服务');
    const sw = screen.getByRole('switch', { name: '开机启动' });
    expect(sw.hasAttribute('disabled')).toBe(true);
    expect(screen.getByText(/仅桌面端支持开机启动/)).toBeTruthy();
  });

  it('桌面端可用时可读取、切换开机启动，并响应托盘菜单的同步推送', async () => {
    let listener: ((s: { supported: boolean; enabled: boolean; reason?: string }) => void) | undefined;
    const getLoginItem = vi.fn(async () => ({ supported: true, enabled: false }));
    const setLoginItem = vi.fn(async (enabled: boolean) => ({ supported: true, enabled }));
    window.shiyeDesktop = {
      getLoginItem,
      setLoginItem,
      onLoginItemChange: (cb) => {
        listener = cb;
        return () => { listener = undefined; };
      },
    };

    render(
      <AntApp>
        <SettingsModal {...NAV} open value={settings} onClose={noop} onSave={async () => {}} />
      </AntApp>,
    );
    goto('数据与服务');

    const sw = screen.getByRole('switch', { name: '开机启动' });
    await waitFor(() => expect(sw.hasAttribute('disabled')).toBe(false));
    expect(sw.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(sw);
    await waitFor(() => expect(setLoginItem).toHaveBeenCalledWith(true));
    expect(sw.getAttribute('aria-checked')).toBe('true');

    listener?.({ supported: true, enabled: false });
    await waitFor(() => expect(sw.getAttribute('aria-checked')).toBe('false'));
  });
});

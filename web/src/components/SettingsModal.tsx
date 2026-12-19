import { claimUnboundChanges, unboundOfflineChanges } from '../lib/localStore.js';
import { getApiBase, getInstanceId } from '../lib/apiBase.js';
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { App as AntApp, Button, Form, Input, Modal, Select, Switch, Typography } from 'antd';
import { GithubOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import { api } from '../api.js';
import type { List, Settings, WeekStart } from '../types.js';
import { getDesktopBridge, type LoginItemStatus } from '../lib/desktopBridge.js';
import { NAV_MODE_LABEL, type NavMode, type NavModes } from '../lib/navVisibility.js';
import { NAV_GROUPS, NAV_GROUP_LABEL, RAIL_GROUPS, type NavGroup } from '../lib/views.js';
import { REMIND_PRESETS } from '../lib/remindPreset.js';
import { getShowCodingPlans } from '../lib/showCodingPlans.js';
import { getAiBaseUrlHistory, pushAiBaseUrl } from '../lib/aiBaseUrlHistory.js';
import { BoardConfigProvider } from '../ThemeProvider.js';
import { ServerSetup } from './ServerSetup.js';
import { PRI_LABEL_ALL } from './TaskFields.js';
import { AiSettingsSection, SwitchItem, NumberItem } from './AiSettingsSection.js';

interface Props {
  open: boolean;
  /**
   * `null` = 这台服务的设置**一次都没成功读到过**（离线，或者在线时
   * `GET /api/settings` 出错）——不是「读到的是一份默认值」。见 App.tsx 里
   * `settings` state 的注释：`Settings` 这个类型本身分不出「真的读到」和
   * 「编出来的」。这里收 `null`，据此决定是否渲染设置表单。
   */
  value: Settings | null;
  onClose: () => void;
  onSave: (changes: Partial<Settings>) => Promise<void>;
  /**
   * 导航上有哪些去处、哪些能选「有内容时显示」。**不是 `ViewDef[]`**——那个
   * 类型带着 `render`（一个闭包着 App 全部 state 的函数），这个面板只需要
   * 名字和一个布尔值，收整个 ViewDef 等于让设置面板依赖渲染层。
   */
  navOptions: Array<{ key: string; label: string; group: NavGroup; canAuto: boolean }>;
  /** 「新任务默认清单」那个下拉的候选表。跟 TaskFields 收的是同一份数据。 */
  lists: List[];
  navModes: NavModes;
  /** 存 localStorage 那半在 App 里（跟 density/groupSort 同一个形状）。 */
  onNavModes: (next: NavModes) => void;
  /** 打开时直接落在哪一页（`SETTING_SECTIONS` 的 key）；空 = 保持上次那一页。 */
  initialSection?: string | null;
}

/**
 * 设置分区。**照滴答清单那张设置弹层的左栏抄的**（它那边：账户与安全 / 高级
 * 会员 / 功能模块 / 智能清单 / 提醒与通知 / 日期与时间 / 外观 / AI 功能 /
 * 更多设置 / 关联与导入 / 共享协作 / 快捷键 / 关于）。
 *
 * 少掉的那几段是**这个应用里不存在的东西**，不是漏了：没有账户（本地优先、
 * 不登录）、没有会员、没有共享协作。明暗外观跟随系统。
 *
 * `needsDraft` = 这一页要不要「读得到服务上的设置」。分区里有两页不需要
 * （导航显示存 localStorage、服务地址存这台设备本地）——**离线时它们照样得
 * 能改**，尤其是服务地址：填错了那儿是唯一的救命通道。
 */
interface Section {
  key: string;
  label: string;
  needsDraft: boolean;
}

export const SETTING_SECTIONS: Section[] = [
  { key: 'modules', label: '功能模块', needsDraft: false },
  { key: 'lists', label: '任务侧栏', needsDraft: false },
  { key: 'notify', label: '提醒与通知', needsDraft: true },
  { key: 'datetime', label: '日期与时间', needsDraft: true },
  { key: 'defaults', label: '任务默认值', needsDraft: true },
  { key: 'smart', label: '智能识别', needsDraft: true },
  { key: 'ai', label: 'AI 拆解', needsDraft: true },
  { key: 'focus', label: '专注', needsDraft: true },
  { key: 'data', label: '数据与服务', needsDraft: false },
  { key: 'about', label: '关于', needsDraft: false },
];

/**
 * 三档在下拉里的顺序：**显示 → 有内容时显示 → 隐藏**，从「一直在」到「一直
 * 不在」是一条渐变，读下来是一句话。
 *
 * 写死一份顺序，不拿 `Object.keys(NAV_MODE_LABEL)`——那份表的键序是按
 * 「`NavMode` 这个联合类型怎么写的」来的（show/hide/auto），照它渲染会得到
 * 「显示 / 隐藏 / 有内容时显示」，中间那档跳过去又跳回来。一个类型定义的书写
 * 顺序不该决定下拉框的顺序。
 */
const NAV_MODE_ORDER: NavMode[] = ['show', 'auto', 'hide'];

// 「调接口」那栏的快捷预置在 lib/aiPresets.ts：整份名单从 web-tools 同步的
// provider 目录派生（地址 / 默认模型跟着上游更新），Google 的 OpenAI 兼容面和
// Ollama / LM Studio 那一批本机端点也都在这份目录里，没有另抄一份特殊名单。
// 那不是白名单——地址框本来就能自己填。

/**
 * 每家命令行工具的两句话。**`help` 会原样进 DOM，所以这里不许出现 `<`**——
 * antd `Form.Item` 的 `help` 走的是 Typography，文本里一个尖括号会被它当标签开
 * 头吃掉（实测把 codex 那句改成带 `<` 的写法，界面上那句话短了一截，测试还全绿）。
 *
 * 写法上的三条规矩（batch8 那轮统一）：
 * - **不写环境变量**（`CLAUDE_CLI` 那一类）：那是逃生口，界面上没人用它，
 *   而「系统 PATH」是终端词汇。写在哪：README「怎么叫 AI」那一节。
 * - **不写「主流」「常用」这类空话**：用户要知道的是有哪几家，名单就在下面。
 * - 占位与说明用同一个顺序（「命令名或完整路径」），别一处正着一处反着。
 */

/** 「默认标签」那个框：逗号分开的一行字 ←→ 字符串数组。中英文逗号都认——
 *  中文输入法下打出来的是全角逗号，为这个让人回去改一遍是没道理的。 */
// 分隔符认三种：半角逗号、全角逗号、顿号——中文输入法下打并列词，手指
// 最先按到的就是顿号；示例 placeholder 写的必须是真的能用的那个。
const parseTags = (s: string): string[] =>
  [...new Set(s.split(/[,，、]/).map((x) => x.trim()).filter(Boolean))];

/**
 * 「导入数据」认的九个键——跟「导出数据」产出的那份 JSON 一字不差地对。
 * 名单跟服务端 `server/src/import.ts` 的 `IMPORT_KEYS`（八张表）加 `settings`
 * 是同一件事的两半，**两边同步由守卫测试盯**（web/src/exportCoverage.guard.test.ts：
 * `IMPORT_KEYS` 对 `store.ts` 的 `paths()`，`readBackupSnapshot()` 的键和这里的
 * `REQUIRED_KEYS` 再对同一份名单——三处各比一遍）。这里先给用户话看：少了哪个键，
 * 报的是中文名，
 * 不是 `proposals` 这种他看不懂的内部字段名。
 */
const IMPORT_LABELS: Record<string, string> = {
  inbox: '记录', tasks: '任务', settings: '设置', proposals: 'AI 建议', lists: '清单',
  folders: '文件夹', countdowns: '纪念日', insights: '观察', trash: '垃圾箱',
};
const REQUIRED_KEYS = Object.keys(IMPORT_LABELS);

/**
 * `data/` 下那八张表（不含设置）的中文名，**一份**。
 *
 * 「数据与服务」那段话和导入确认框里那两句原来各写了一份：那段写着「跨任务观察」
 * 「倒数纪念日」，确认框（`IMPORT_LABELS`）写着「观察」「纪念日」——同一个面板里
 * 同一批表两个叫法，而用户在界面上只见过「回顾」「纪念日」。数字也是各写各的
 * （「八样」「九样」「九张表」三处）。
 *
 * 现在这段话和确认框都从这里派生：加一张表或者换个叫法，两处一起跟着变，
 * 不用记得回来改第三处。
 */
const TABLE_LABELS = Object.entries(IMPORT_LABELS)
  .filter(([k]) => k !== 'settings')
  .map(([, label]) => label);

function downloadJson(payload: unknown, label: string): void {
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${label}-${dayjs().format('YYYYMMDD-HHmmss')}.json`;
  // 必须先挂到文档里再点——有的浏览器对游离于 DOM 之外的 <a> 不触发下载。
  // revoke 也不能跟 click() 同一拍：click() 只是把下载排上队，浏览器真正
  // 读取 blob 内容是异步的，同一 tick 就撤销 URL 会撞上「文件是空的」或者
  // 下载直接被取消——FileSaver.js 延迟 revoke 就是为了躲开这个坑。
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

type SettingValue = Settings[keyof Settings];
type SettingEdit = { original: SettingValue; current: SettingValue };

const sameSetting = (a: SettingValue, b: SettingValue) =>
  a === b || JSON.stringify(a) === JSON.stringify(b);

export function SettingsModal({ open, value, onClose, onSave, navOptions, navModes, onNavModes, lists, initialSection = null }: Props) {
  const { message, modal } = AntApp.useApp();
  // 草稿只记录用户实际改过的字段。其余字段始终跟随服务端刷新。
  const [edits, setEdits] = useState(() => new Map<keyof Settings, SettingEdit>());
  const pending = [...edits].filter(([key, edit]) => value && !sameSetting(edit.current, value[key]));
  const changes: Partial<Settings> = Object.fromEntries(pending.map(([key, edit]) => [key, edit.current]));
  const draft = value && { ...value, ...changes };
  const setDraft = (next: Settings) => {
    if (!value || !draft) return;
    setEdits((prev) => {
      const updated = new Map(prev);
      for (const key of Object.keys(next) as Array<keyof Settings>) {
        if (sameSetting(next[key], draft[key])) continue;
        if (sameSetting(next[key], value[key])) updated.delete(key);
        else {
          const earlier = prev.get(key);
          updated.set(key, { original: earlier ? earlier.original : value[key], current: next[key] });
        }
      }
      return updated;
    });
  };
  const [busy, setBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  // 「导入数据」：importing 是发请求那一截的按钮态；importPreview 是确认框的
  // 受控开关——存解析好了的整份 payload，非空即弹（渲染方式见下面 data 页）。
  const [importing, setImporting] = useState(false);
  const [importPreview, setImportPreview] = useState<Record<string, unknown> | null>(null);
  // 「导入数据」那颗按钮不直接开文件框，经这个隐藏的 input.click()——
  // 浏览器只允许用户手势唤起文件框，程序里 `new FileReader` 挑不了文件。
  const fileRef = useRef<HTMLInputElement>(null);
  const [section, setSection] = useState('modules');
  // 「显示订阅套餐节点」是这台设备的界面偏好（localStorage），不进 draft、
  // 不上服务端。默认关——两个订阅套餐端点（火山 Coding Plan / 阿里 Token Plan）
  // 的封号风险写在开关下方。
  const [showCodingPlans, setShowCodingPlansState] = useState(getShowCodingPlans);
  // 「接口地址」的最近用过（localStorage，见 `lib/aiBaseUrlHistory.ts`）。跟
  // `showCodingPlans` 一样不进 draft、不上服务端。
  const [urlHistory, setUrlHistory] = useState(getAiBaseUrlHistory);
  const [loginItem, setLoginItem] = useState<{
    loading: boolean;
    saving: boolean;
    status: LoginItemStatus | null;
  }>({ loading: false, saving: false, status: null });

  useEffect(() => {
    setEdits((prev) => {
      if (!prev.size) return prev;
      if (!open) return new Map();
      // 服务端已经保存成草稿里的值，该字段的改动已完成。
      const remaining = new Map([...prev].filter(([key, edit]) => !value || !sameSetting(edit.current, value[key])));
      return remaining.size === prev.size ? prev : remaining;
    });
  }, [open, value]);

  // 打开「数据与服务」页时向桌面端主进程读取开机启动状态，并订阅托盘菜单联动。
  useEffect(() => {
    if (!open || section !== 'data') return;
    const bridge = getDesktopBridge();
    if (!bridge) {
      setLoginItem({ loading: false, saving: false, status: null });
      return;
    }
    let alive = true;
    setLoginItem((prev) => ({ ...prev, loading: true }));
    void bridge.getLoginItem().then(
      (status) => {
        if (alive) setLoginItem({ loading: false, saving: false, status });
      },
      (err: Error) => {
        if (alive) setLoginItem({ loading: false, saving: false, status: { supported: false, enabled: false, reason: err.message } });
      },
    );
    const unsubscribe = bridge.onLoginItemChange?.((status) => {
      if (alive) setLoginItem({ loading: false, saving: false, status });
    });
    return () => {
      alive = false;
      unsubscribe?.();
    };
  }, [open, section]);

  // 从失败横幅那条路进来时直接落到 AI 那一页；gear 那条路传 null，保持用户
  // 上次停在的分区（这个弹层不卸载，分区本来就会记住）。
  useEffect(() => {
    if (!open || !initialSection) return;
    setImportPreview(null);
    setSection(initialSection);
  }, [open, initialSection]);

  const save = async () => {
    // draft 为空时那几页根本不渲染表单，这里走不到——但 save 是个独立的函数，
    // 类型收窄需要这一句，不是第二道防线。
    if (!draft) return;
    setBusy(true);
    try {
      await onSave(changes);
      // 存过才记：清单里该是「真跑过拆解会用到的那个地址」。PUT 失败那次多半正是
      // 地址填错，进了清单就是把它推荐一遍。`cli` 模式下这条记录是残留值，同样不记。
      if (draft.aiMode === 'api') setUrlHistory(pushAiBaseUrl(draft.aiEndpoints[draft.aiEndpointId]?.baseUrl ?? ''));
      onClose();
    } catch (e) {
      // 保存失败就别关弹层——草稿还在，用户能直接重试，不用重填一遍。
      void message.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  // data/ 下那八张表加设备本地的设置，一起现读一遍打包下载——服务端
  // `GET /api/export` 一次吐整份「现状快照」（`readBackupSnapshot()`：八张表 +
  // `readSettings()` 原值）。data/ 下那些表是唯一一份，entityStore 不再留
  // `.bak`（历史版本交给同步服务）；设置虽然不在 data/ 里，但这份导出是给人
  // 看的「现状快照」，物理上存在哪不重要，一起打包才是完整的备份。
  // 设置走的是 `readSettings()` 的原文，不是普通 GET 的打码串——打码串到新
  // 机器上还原不出密钥，第一次拆解才以 401 现形（换机是导入的主场景，
  // 2026-09-26 拍板导出带明文密钥）。文件名带时间戳，连着导出几次不会互相
  // 覆盖。
  const exportData = async () => {
    setExporting(true);
    try {
      downloadJson(await api.exportData(), '办事师爷数据');
      // 浏览器接管下载之后就没有下文了；这条回执只确认「数据已经打包、下载已
      // 经发起」，不管浏览器是否真的落盘（拦截下载时那句在浏览器那边）。
      void message.success('已导出数据，浏览器会开始下载');
    } catch (e) {
      void message.error((e as Error).message);
    } finally {
      setExporting(false);
    }
  };

  /**
   * 「导入数据」选中文件后的第一站：**只读、只把关、不导**。在这里拦三种
   * 一眼能看出来的坏输入（JSON 都读不出来、顶层不是对象、缺键），剩下的
   * 交给服务端——表内形状（`tasks[3] 的 status 不是五档之一` 这种）不是
   * 界面该复述的判据，服务端那份 `checkKeysAndIds`/`checkShapes` 才是正本，
   * 它的错误文本本来就是点名到 `表[序号]` 的用户话，原样上屏。
   *
   * 三道都过了才把 payload 存进 `importPreview` 弹确认框——**整表替换这种
   * 操作，「先看数」这一步不能省**：导出文件可能是半份、可能是别人那台
   * 机器的、条数可能一眼就不对。
   */
  const readFileAndConfirm = async (file: File) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await file.text());
    } catch {
      void message.error('这份文件不是合法的 JSON');
      return;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      void message.error('这份文件的顶层不是一个对象——就选「导出数据」产出的那份文件，别选导出后被什么工具改写过的');
      return;
    }
    const payload = parsed as Record<string, unknown>;
    const missing = REQUIRED_KEYS.filter((k) => !(k in payload));
    if (missing.length > 0) {
      void message.error(`缺了键：${missing.map((k) => IMPORT_LABELS[k]).join('、')}——这份备份不完整，可能是更老的版本导的`);
      return;
    }
    setImportPreview(payload);
  };

  /** 确认框里那句「收件箱 1 条 · 任务 12 条 · …」。settings 不数条数——
   *  它是一份对象不是表，混在条数里反而看不出「这份有多少条任务」。 */
  const importCountsLine = (payload: Record<string, unknown>): string =>
    Object.entries(IMPORT_LABELS)
      .filter(([k]) => k !== 'settings')
      .map(([k, label]) => `${label} ${Array.isArray(payload[k]) ? payload[k].length : 0} 条`)
      .join(' · ');

  /** 一段「导航显示」的列表。`modules` 和 `lists` 两页各渲染一半，判据是
   *  `RAIL_GROUPS`（哪几段画在竖栏上）——跟界面本身同一份判据，不手抄。 */
  const navList = (groups: NavGroup[]): ReactNode => groups.map((g) => {
    const inGroup = navOptions.filter((o) => o.group === g);
    if (inGroup.length === 0) return null;
    return (
      <Fragment key={g}>
        <Typography.Paragraph type="secondary" style={{ fontSize: 12, margin: '10px 0 2px' }}>
          {NAV_GROUP_LABEL[g]}
        </Typography.Paragraph>
        <ul className="ink-navmode-list">
          {inGroup.map((o) => (
            <li className="ink-navmode-row" key={o.key}>
              <span className="ink-navmode-label">{o.label}</span>
              <select
                className="ink-navmode-select"
                aria-label={`${o.label}的显示方式`}
                value={navModes[o.key] ?? 'show'}
                onChange={(e) => onNavModes({ ...navModes, [o.key]: e.target.value as NavMode })}
              >
                {NAV_MODE_ORDER
                  .filter((m) => m !== 'auto' || o.canAuto)
                  .map((m) => <option key={m} value={m}>{NAV_MODE_LABEL[m]}</option>)}
              </select>
            </li>
          ))}
        </ul>
      </Fragment>
    );
  });

  /**
   * 这一页的正文。**每一页自己是一段 JSX，不是一张大表单被 CSS 藏起来**——
   * 藏起来的话，一次保存会把十几个没在屏幕上的控件一起提交，而且读屏会把
   * 所有页的内容一次读完。
   */
  const pane = (): ReactNode => {
    if (section === 'modules') {
      return (
        <>
          <p className="ink-set-lead">
            用不上的模块可以收起来。这几项画在最左那条模块栏上（手机上是最上面那一条）。
          </p>
          {navList(RAIL_GROUPS)}
        </>
      );
    }

    if (section === 'lists') {
      return (
        <>
          <p className="ink-set-lead">
            侧栏上那几个去处。「有内容时显示」= 这一项空着的时候就不出现在导航上，只在这一项<b>能判断出空不空</b>时才给——「已完成」「垃圾箱」虽然不挂数字，但这一项答得出它们空不空，所以照样能选。<b>正在看的那一项不会被藏起来</b>，切走之后才生效。
          </p>
          {navList(NAV_GROUPS.filter((g) => !RAIL_GROUPS.includes(g)))}
        </>
      );
    }

    if (section === 'data') {
      const bridge = getDesktopBridge();
      const loginSupported = !!bridge && !!loginItem.status?.supported;
      const toggleLoginItem = async (checked: boolean) => {
        if (!bridge) return;
        setLoginItem((prev) => ({ ...prev, saving: true }));
        try {
          const next = await bridge.setLoginItem(checked);
          setLoginItem({ loading: false, saving: false, status: next });
          void message.success(next.enabled ? '已开启开机启动，开机后将自动静默驻留托盘' : '已关闭开机启动');
        } catch (err) {
          setLoginItem((prev) => ({ ...prev, saving: false }));
          void message.error((err as Error).message);
        }
      };

      return (
        <>
          <Typography.Title level={3} style={{ marginTop: 0 }}>启动</Typography.Title>
          <BoardConfigProvider>
            <div className="ink-startup-row">
              <div className="ink-startup-meta">
                <div className="ink-startup-title">开机启动</div>
                <Typography.Paragraph type="secondary" style={{ fontSize: 12, margin: '2px 0 0' }}>
                  {!bridge
                    ? '仅桌面端支持开机启动；网页版或容器部署请通过系统服务 / Docker 重启策略自动运行。'
                    : loginItem.status && !loginItem.status.supported
                      ? (loginItem.status.reason ?? '当前环境不支持开机启动。')
                      : '开机后自动启动并静默驻留系统托盘，到点照常弹出系统提醒。'}
                </Typography.Paragraph>
              </div>
              <Switch
                aria-label="开机启动"
                checked={loginSupported ? !!loginItem.status?.enabled : false}
                disabled={!loginSupported || loginItem.loading}
                loading={loginItem.loading || loginItem.saving}
                onChange={(checked) => void toggleLoginItem(checked)}
              />
            </div>
          </BoardConfigProvider>

          <Typography.Title level={3} style={{ marginTop: 20 }}>服务地址</Typography.Title>
          {/* 手机连桌面「办事师爷」服务用的地址——见 ServerSetup.tsx 顶部注释。
              这里是**唯一**能填这个地址的地方，而且**这一页不需要读到设置**
              （`needsDraft: false`）：离线时那几页整张表单都不渲染，把它放进
              需要草稿的页里等于「连不上的时候没法填连接地址」。 */}
          <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
            手机连桌面上「办事师爷」服务用的地址，形如 http://192.168.1.5:30035
            （局域网 IP + 端口）。留空表示直接用当前页面本身的服务——桌面版通常应该留空。
          </Typography.Paragraph>
          <ServerSetup />

          <Typography.Title level={3} style={{ marginTop: 20 }}>备份</Typography.Title>
          <Button loading={exporting} onClick={() => void exportData()}>导出数据</Button>
          <Button onClick={() => void unboundOfflineChanges().then((changes) => {
            if (Object.keys(changes.taskBases).length + Object.keys(changes.inboxBases).length === 0) {
              void message.info('没有待认领的离线改动');
              return;
            }
            downloadJson(changes, '办事师爷未绑定离线改动');
          }).catch((error: Error) => void message.error(error.message))}>导出未绑定的离线改动</Button>
          {getInstanceId() && (
            <Button onClick={() => {
              modal.confirm({
                title: '将未绑定的离线改动归到当前服务？',
                content: `目标是 ${getApiBase() || window.location.origin}。请确认这些改动属于这台服务，认领后会在联网时同步。`,
                okText: '认领',
                cancelText: '取消',
                onOk: async () => {
                  try {
                    const count = await claimUnboundChanges();
                    void message.info(count ? `已认领 ${count} 条离线改动` : '没有可认领的离线改动');
                  } catch (error) {
                    void message.error((error as Error).message);
                  }
                },
              });
            }}>认领未绑定的离线改动</Button>
          )}
          <Button loading={importing} onClick={() => fileRef.current?.click()} style={{ marginLeft: 8 }}>导入数据</Button>
          {/* 藏在按钮背后：这颗按钮的职责只是「把文件框叫起来」，选完文件
              就交给 readFileAndConfirm。`e.target.value = ''` 是必须的——
              不清掉的话，第二次选同一个文件不会触发 change（值没变）。 */}
          <input
            ref={fileRef}
            type="file"
            accept="application/json,.json"
            style={{ display: 'none' }}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (file) void readFileAndConfirm(file);
            }}
          />
          <Typography.Paragraph type="secondary" style={{ marginTop: 8, fontSize: 12 }}>
            把 data/ 下的 {TABLE_LABELS.length} 张表——{TABLE_LABELS.join('、')}——连同设置、想法回顾和简报，一起导出为 JSON。
            data/ 下现在没有 .bak 这层保险了（历史版本交给同步服务），这份导出就是自己给自己多买一层。导入是把这 {REQUIRED_KEYS.length} 张表整表换回去——选一份导出文件，确认框里先看数。这份文件里的 AI 密钥是明文（换机才带得动），别把它发到聊天里。
          </Typography.Paragraph>

          {/* 确认框用**受控 Modal** 而不是 `Modal.confirm`：静态方法在组件树
              外面另起一个渲染，拿不到这个应用的主题语境（本文件里连一小块
              子树都要套 `ConfigProvider theme={boardLocalTheme}`，何况整张
              确认框）——它画出来的会是 antd 默认蓝的「替换」。受控的这只跟
              外层弹层同一语境，开关状态就是 importPreview，跟本组件收 props
              控制 open 的写法同一条路子。
              失败时**不关框**：catch 里只把服务端那句话原样弹出来（那句已经
              点名到 表[序号]），框留着，他换个文件或者取消，都看得见他刚才
              确认的是哪一份。 */}
          <Modal
            open={!!importPreview}
            title="导入这份备份"
            okText="替换"
            okButtonProps={{ danger: true }}
            confirmLoading={importing}
            onOk={async () => {
              if (!importPreview) return;
              setImporting(true);
              try {
                const r = await api.importData(importPreview);
                void message.success(`已导入——替换前的数据存成了回滚备份 ${r.backupFile}，带错了可以再把它导回去`);
                setImportPreview(null);
              } catch (e) {
                void message.error((e as Error).message);
              } finally {
                setImporting(false);
              }
            }}
            onCancel={() => setImportPreview(null)}
          >
            {importPreview && (
              <>
                <p style={{ marginBottom: 8 }}>{importCountsLine(importPreview)}</p>
                <p>{'reviewHistory' in importPreview
                  ? '备份中的想法回顾、原文引用和简报也会恢复。'
                  : '这份备份没有回顾历史，当前的想法回顾和简报会保留。'}</p>
                <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 0 }}>
                  ① 当前 {REQUIRED_KEYS.length} 张表会被整表替换。<br />
                  ② 附件文件不会被恢复——换到新机器时旧任务的附件会缺。<br />
                  ③ 替换前会把现在这份存成回滚备份，带错了备份可以再把它导回去。
                </Typography.Paragraph>
              </>
            )}
          </Modal>
        </>
      );
    }

    if (section === 'about') {
      return (
        <>
          <Typography.Paragraph>
            <Typography.Link href="https://github.com/rockbenben/shiye" target="_blank" rel="noopener noreferrer">
              <GithubOutlined aria-hidden="true" /> GitHub 项目主页
            </Typography.Link>
          </Typography.Paragraph>
          <Typography.Paragraph type="secondary" style={{ marginTop: 0, fontSize: 12 }}>
            数据存在这个文件夹的 data/ 下，一条记录一个文件。AI 不直接改这些文件，只写 outbox-*.json，服务发现后自动合并进去再删掉它——所以 data/ 下偶尔会看到一闪而过的 outbox-*.json，是正常现象。这里的设置（webhook 地址、系统通知开关…）不在 data/ 里，存在这台机器本地，不会跟着 data/ 一起同步到别的设备——手机上关掉系统通知，电脑上的不会跟着没。这个页面会跟着改动自己刷新。
          </Typography.Paragraph>

          {/* 回顾**已经有按钮了**（回顾那一屏底部那颗「让 AI 回顾一遍」）。这一块
              留着是为另一件按钮做不到的事：**排一个定期的节奏**。服务会自己排拆解
              （设置里有延迟），但不会替他排回顾——回顾每次都要把所有任务读一遍、
              想一遍，任务没变化也照样烧掉一两分钟和一次额度，多密算合适只有他知道。
              所以这里给的是那条能被定时任务调用的命令，不是又一颗按钮。 */}
          <div className="ink-cmd-hint">
            <p className="ink-cmd-title">让回顾定期自己跑一遍</p>
            <p className="ink-cmd-line"><code className="ink-mono">/review</code></p>
            <p className="ink-cmd-body">想立刻跑一次，不用记这条命令——「回顾」那一屏底部有一颗「让 AI 回顾一遍」。这条命令是给<b style={{ fontWeight: 600 }}>定期跑</b>用的：拆解的节奏服务替你排了，回顾的没有。想一周过一遍，就用系统的计划任务定时跑一次这条。
            </p>
            <p className="ink-cmd-body">
              跑的地方是 AI 的工作目录——从源码启动就是这个仓库，装的桌面版是
              <code className="ink-mono">%APPDATA%\shiye\agent</code>。在那个文件夹里开一个
              AI 编程工具的会话敲这条，或者直接说「回顾一遍现有任务」。
            </p>
            <p className="ink-cmd-body">
              别排太密：每次都要把所有任务读一遍，任务没变化也照样花一两分钟和一次 AI 额度。一天一次到一周一次是合理区间。
            </p>
          </div>
        </>
      );
    }

    // 下面这几页都要草稿。一次都没读到过设置（离线，或者在线时 /api/settings
    // 出错）：**整张表单不渲染**，不是「渲染出来再禁用保存按钮」——见上面
    // Props.value 的注释，没有草稿就没有能 PUT 回去的东西。
    if (!draft) {
      return (
        <p className="ink-empty-note">
          {/* **不说「左边的」**：分区栏只有宽屏才在左边，手机上它是顶上一条横向的带子
              （`theme.css` 里 `max-width: 767px` 那节）。写死方位的话，照着这句话去
              左边找的人在手机上找不到——而手机正是最容易连不上服务、最会看到这句话的
              那一档。改成按名字指路，跟方位无关。 */}
          还没读到这台服务上的设置。这几项存在跑「办事师爷」服务的那台机器上，连不上就读不到，也就没法在这里改——连上之后重新打开这个面板就能看到。另一节「数据与服务」不受影响，那里的服务地址随时能改。
        </p>
      );
    }

    /* Switch 的选中态直接读 token.colorPrimary，antd 6 没给它留一个组件级
       token 能单独覆盖这个颜色（见 theme.ts 顶部注释）。局部 ConfigProvider
       把这一小块子树的 colorPrimary 压回你的墨——这些开关都是纯粹的设置项，
       不是 AI 产出的东西，打开时不该显示群青。官方支持的嵌套主题机制，不是
       行内样式，也不是 CSS hack。boardLocalTheme 是跟 TaskBoard.tsx 共用的
       同一份具名导出，不是这里再 inline 一份。 */
    return (
      <BoardConfigProvider>
        {/* ink-settings-form：拉开每一项之间的距离。antd 默认的间距下，一项的
            说明文字跟下一项的标签挨得跟它自己的控件一样近，几项设置糊成一段。 */}
        <Form layout="vertical" className="ink-settings-form">
          {section === 'notify' && (
            <>
              <SwitchItem label="系统通知" help="在运行桌面版或本地服务的电脑上弹出系统通知。通知按钮取决于系统和桌面环境。关闭后，网页横幅和 Webhook 仍可用。" checked={draft.toastEnabled} onChange={(v) => setDraft({ ...draft, toastEnabled: v })} />
              <Form.Item label="每日概览" help="每天这个时刻推送必须处理的事和优先建议。建议填早上的时间，留空关闭。">
                <Input
                  value={draft.dailySummaryAt ?? ''}
                  placeholder="HH:MM，比如 08:30"
                  aria-label="每日概览的时刻"
                  onChange={(e) => setDraft({ ...draft, dailySummaryAt: e.target.value.trim() || null })}
                />
              </Form.Item>
              <Form.Item label="每周简报" help="每周一在这个时刻推送上周简报。留空关闭。">
                <Input
                  value={draft.weeklySummaryAt ?? ''}
                  placeholder="HH:MM，比如 09:00"
                  aria-label="每周简报的时刻"
                  onChange={(e) => setDraft({ ...draft, weeklySummaryAt: e.target.value.trim() || null })}
                />
              </Form.Item>
              <Form.Item label="Webhook" help="到点以 JSON 发送任务提醒和简报。留空关闭。">
                <Input
                  value={draft.webhookUrl}
                  placeholder="https://…"
                  // **不叫「服务地址」**——那是 ServerSetup 里那个框的名字
                  // （手机连桌面服务用的地址），两个框重名会让「按名字找」的
                  // 测试和读屏都分不出是哪一个。
                  aria-label="Webhook 地址"
                  onChange={(e) => setDraft({ ...draft, webhookUrl: e.target.value })}
                />
              </Form.Item>
            </>
          )}

          {section === 'datetime' && (
            <>
              <Form.Item label="每周开始于" help="日历上月格/周格从周几起头，星期表头跟着转。">
                <Select
                  aria-label="每周开始于"
                  value={draft.weekStart}
                  onChange={(v: WeekStart) => setDraft({ ...draft, weekStart: v })}
                  /* 三档跟滴答清单一样（`常见问题.md`「如何设置一周开始于」：
                     周日 / 周一 / 周六）。顺序照它那边，周一在最前是因为它是默认。 */
                  options={[{ value: 1, label: '周一' }, { value: 0, label: '周日' }, { value: 6, label: '周六' }]}
                  style={{ width: 160 }}
                />
              </Form.Item>
              <SwitchItem label="显示农历" help="日号底下那半行小字：节气、传统节日、农历日。一格只写一样，节气优先。" checked={draft.showLunar} onChange={(v) => setDraft({ ...draft, showLunar: v })} />
              <SwitchItem label="显示节假日" help="法定节假日标「休」，调休要上班的周末标「班」。数据来自国务院办公厅每年的放假通知，只标到有通知的那一年为止——再往后一天不标，不会替它猜。" checked={draft.showHolidays} onChange={(v) => setDraft({ ...draft, showHolidays: v })} />
            </>
          )}

          {section === 'defaults' && (
            <>
              <Typography.Paragraph type="secondary" style={{ marginTop: 0, fontSize: 12 }}>
                这几项<b>只影响手工建的那条路</b>（列表顶上那一行「添加任务」、新任务表单，以及记录里的「变成任务」「拆成多条」）。AI 拆出来的任务归哪个清单、排哪一天，是它读了你那句话之后的判断，不该被这台机器上的一个偏好盖掉。
              </Typography.Paragraph>
              <Form.Item label="默认清单">
                <Select
                  aria-label="新任务默认清单"
                  value={draft.defaultListId ?? ''}
                  onChange={(v: string) => setDraft({ ...draft, defaultListId: v || null })}
                  options={[
                    { value: '', label: '不预填' },
                    ...lists.filter((l) => !l.archived && l.filter === null).map((l) => ({ value: l.id, label: l.name })),
                  ]}
                  style={{ width: 220 }}
                />
              </Form.Item>
              <Form.Item label="默认优先级">
                <Select
                  aria-label="新任务默认优先级"
                  value={draft.defaultPriority}
                  onChange={(v: 0 | 1 | 2 | 3) => setDraft({ ...draft, defaultPriority: v })}
                  options={([0, 1, 2, 3] as const).map((p) => ({ value: p, label: p === 0 ? '不预填' : PRI_LABEL_ALL[p] }))}
                  style={{ width: 160 }}
                />
              </Form.Item>
              <Form.Item label="默认日期" help="预填的时刻是那天 23:59，跟日历上「在这天新建」一致——零点会被当成一个真实时刻，那天 00:01 就标成过期。">
                <Select
                  aria-label="新任务默认日期"
                  value={draft.defaultDue}
                  onChange={(v: Settings['defaultDue']) => setDraft({ ...draft, defaultDue: v })}
                  options={[
                    { value: 'none', label: '不预填' },
                    { value: 'today', label: '今天' },
                    { value: 'tomorrow', label: '明天' },
                  ]}
                  style={{ width: 160 }}
                />
              </Form.Item>
              <Form.Item label="默认提醒" help="只在这条新任务真的有截止时间时才落——没有截止时间就没有「提前」的参照物。">
                {/* 四个「不预填」是同一个意思，**必须说同一个词**。原来这一格写的是
                    「不预设」而上面三格是「不预填」——四格上下排在一起，用户扫过去
                    会以为提醒那一项特殊。四者都是「不给新任务填一个默认值」，少数
                    派跟着多数派走。 */}
                <Select
                  aria-label="新任务默认提醒"
                  value={draft.defaultRemindMinutes ?? -1}
                  onChange={(v: number) => setDraft({ ...draft, defaultRemindMinutes: v < 0 ? null : v })}
                  options={[
                    { value: -1, label: '不预填' },
                    ...REMIND_PRESETS.map((p) => ({ value: p.minutes, label: p.label })),
                  ]}
                  style={{ width: 200 }}
                />
              </Form.Item>
              <Form.Item label="默认标签" help="用逗号分开。站在某个标签那一屏里新建时，那个标签说了算，不叠加。">
                <Input
                  // `?? []` 不是多余的：`Settings` 是从网线上来的，而对面那台
                  // 服务可能还是旧版本（新字段那时候还不存在）——这个应用的
                  // 桌面端和手机端本来就可以各自更新。少了这一句，连上一台旧
                  // 服务就是整张设置弹层白屏（实测：`.join` of undefined）。
                  value={(draft.defaultTags ?? []).join('、')}
                  placeholder="比如 工作、紧急"
                  aria-label="新任务默认标签"
                  onChange={(e) => setDraft({ ...draft, defaultTags: parseTags(e.target.value) })}
                />
              </Form.Item>
            </>
          )}

          {section === 'smart' && (
            <>
              <Typography.Paragraph type="secondary" style={{ marginTop: 0, fontSize: 12 }}>
                加任务时从标题里认日期和标签：「明天下午两点交周报 #工作」直接变成一条排在明天 14:00、打了 #工作 的任务。识别是本机一条正则，不是 AI。它会误判——「3 月 5 号那版方案」里那个日期是标题的一部分——所以每一档都能单独关掉。
              </Typography.Paragraph>
              {/* 情境为什么不在下面那几个开关里：**它误判不了。** 那几个开关存在的
                  理由就是上面那句「它会误判」，而 `@` 后面必须紧跟着五个固定词之一
                  才算数。不说这一句的话，把两个开关都关掉、`@外出` 照样认，看起来
                  就是个 bug。 */}
              <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
                情境（<code>@外出</code>）也认，但<strong>不在下面这几个开关里</strong>：它只匹配那五个固定的词，误判不了，所以一直开着。
              </Typography.Paragraph>
              <SwitchItem label="识别日期" help="连「每周一」这种重复说法一起——认出来的重复和它的锚点日期是同一次识别的两半。" checked={draft.smartDate} onChange={(v) => setDraft({ ...draft, smartDate: v })} />
              <SwitchItem label="把日期从标题里摘掉" help="关掉之后日期照样设上，那几个字还留在标题里——「10 月 1 日国庆值班」摘掉就只剩「国庆值班」了。" checked={draft.smartStripDate} disabled={!draft.smartDate} onChange={(v) => setDraft({ ...draft, smartStripDate: v })} />
              <SwitchItem label="识别标签" help="标题里的 #工作 变成标签。" checked={draft.smartTag} onChange={(v) => setDraft({ ...draft, smartTag: v })} />
              <SwitchItem label="把标签从标题里摘掉" help="关掉之后 #工作 既进标签、也留在标题里（会被挪到标题末尾）。" checked={draft.smartStripTag} disabled={!draft.smartTag} onChange={(v) => setDraft({ ...draft, smartStripTag: v })} />
            </>
          )}

          {section === 'ai' && (
            <AiSettingsSection
              draft={draft}
              setDraft={setDraft}
              stored={value ?? draft}
              urlHistory={urlHistory}
              showCodingPlans={showCodingPlans}
              setShowCodingPlansState={setShowCodingPlansState}
            />
          )}

          {section === 'focus' && (
            <>
              <NumberItem label="专注时长" help="卡片上「番茄钟」倒计时多久。1～180 分钟，默认 25。"
                min={1}
                max={180}
                value={draft.focusMinutes}
                addonAfter="分钟"
                onChange={(v) => setDraft({ ...draft, focusMinutes: typeof v === 'number' ? v : draft.focusMinutes })}
              />
              <NumberItem label="休息时长" help="一轮专注走完之后歇多久。0 = 不休息，走完直接回到「番茄钟」。0～60 分钟，默认 5。"
                min={0}
                max={60}
                value={draft.breakMinutes}
                addonAfter="分钟"
                onChange={(v) => setDraft({ ...draft, breakMinutes: typeof v === 'number' ? v : draft.breakMinutes })}
              />
            </>
          )}
        </Form>
      </BoardConfigProvider>
    );
  };

  const current = SETTING_SECTIONS.find((s) => s.key === section);
  // 服务端设置共用一份草稿，切到即时生效的分区也可以保存待提交的改动。
  const dirty = pending.length > 0;
  const hasConflict = pending.some(([key, edit]) => value && !sameSetting(edit.original, value[key]));
  const saveSettings = () => {
    if (!hasConflict) { void save(); return; }
    modal.confirm({
      title: '同一项设置已在别处更新',
      content: '你的草稿仍在。保存会用草稿中的值替换这些设置。',
      okText: '保存我的改动',
      cancelText: '返回设置',
      onOk: save,
    });
  };
  const showSave = Boolean(draft && (current?.needsDraft || dirty));
  const closeSettings = () => {
    if (busy) return;
    if (!dirty) { onClose(); return; }
    modal.confirm({
      title: '放弃未保存的设置？',
      content: '返回设置可以继续修改或保存。',
      okText: '放弃改动',
      cancelText: '返回设置',
      okButtonProps: { danger: true },
      onOk: onClose,
    });
  };


  return (
    <Modal
      open={open}
      onCancel={closeSettings}
      footer={null}
      // **760 → 920**（2026-10-16）：左边导航固定 132px（`.ink-set-nav` 的
      // `flex: 0 0 132px`），760 减掉导航、`.ink-set-pane` 的 20px 左内边距
      // 和弹层自身的内边距，正文只剩 560px 出头——「AI 拆解」那一节的厂商芯片
      // 一行排不下、长说明文字一句折两行，项与项之间又各自带一大截空当，
      // 整页读下来是「挤」和「空」同时存在。920 让正文落到 720px 左右，
      // 芯片和说明文字都回到一行。
      //
      // 窄屏由 theme.css 里 `.ant-modal.ink-setmodal { max-width }` 兜住
      // （760 那个数在手机上同样是溢出的，只是以前没人提）。
      width={920}
      title="设置"
      className="ink-setmodal"
      classNames={{ body: 'ink-set' }}
      centered
      destroyOnHidden
    >
      {/* 左边一列分区、右边正文——照滴答清单那张设置弹层的形状。
          `role="tablist"` 而不是一列普通按钮：读屏会报「10 个中的第 3 个」，
          而这套角色要求的键盘规矩（方向键在这一组里走、Tab 键进出这一组）
          由下面那个 `onKeyDown` 和那颗的 `tabIndex` 兑现。 */}
      <nav
        className="ink-set-nav"
        role="tablist"
        aria-label="设置分区"
        /**
         * 方向键换分区——APG 那份 tablist 的键盘规矩：方向键在这一组里走，Tab 键
         * 进出这一组。以前只有下面 `role="tablist"` 那句注释说了「方向键也能切」，
         * 而处理器根本不存在：读屏按 tablist 念给用户的，是一个键盘走得动的组。
         *
         * 换完**把焦点交给新选中那一颗**，两件事一起才成立：不 focus 的话第二下
         * 还是从原来那颗上按的（读屏念「未选中」，屏幕上高亮却在别处）；而 `focus()`
         * 顺带把它滚进视野——窄屏这一排是横滚的（十节 707px 装进 326px），不滚的
         * 话键盘用户跟着高亮走出屏幕外就丢了位置。
         *
         * 上下键一起认：宽屏这一排是**竖着**的（左边一列），窄屏才是横着那条带，
         * 同一双手在两种版面里按的是同一个方向。
         */
        onKeyDown={(e) => {
          const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1
            : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
          if (!step) return;
          e.preventDefault();
          const at = SETTING_SECTIONS.findIndex((s) => s.key === section);
          const to = (at + step + SETTING_SECTIONS.length) % SETTING_SECTIONS.length;
          setImportPreview(null);
          setSection(SETTING_SECTIONS[to].key);
          /**
           * 这十颗按钮**本来就都在 DOM 里**（换分区改的是属性，不是节点），所以
           * 这儿当场聚焦就行，不用等下一次渲染——`tabIndex="-1"` 的元素照样能
           * 被脚本聚焦，React 随后会把它改成 0。
           */
          (e.currentTarget.querySelectorAll('[role="tab"]')[to] as HTMLElement | undefined)?.focus();
        }}
      >
        {SETTING_SECTIONS.map((s) => (
          <button
            key={s.key}
            type="button"
            role="tab"
            // roving tabindex：整组只有一个停留点。Tab 因此是「进出这一组」，
            // 不是「把十颗按钮数完」——组里怎么换交给上面的方向键。
            tabIndex={section === s.key ? 0 : -1}
            aria-selected={section === s.key}
            className={`ink-set-navitem${section === s.key ? ' ink-set-navitem-active' : ''}`}
            onClick={() => {
              // 导入确认框画在「数据与服务」分区里——切分区顺手收掉它：
              // 不然「看不见但还开着」的确认会等你切回来时冒出来，而那份
              // 备份是你什么时候选的都已经说不清了。
              setImportPreview(null);
              setSection(s.key);
            }}
          >{s.label}</button>
        ))}
      </nav>
      <div className="ink-set-pane">
        <div className="ink-set-body">
          <h2 className="ink-set-title">{current?.label}</h2>
          {pane()}
        </div>
        {showSave && (
        <div className="ink-set-foot">
          {dirty && <span className="ink-set-unsaved" role="status">
            {hasConflict ? '有未保存的设置，其中部分已在别处更新' : '有未保存的设置'}
          </span>}
          {/* color="default"：全站约定，你自己按的按钮一律不用 type="primary"
              ——primary 会拿 colorPrimary 也就是群青，那是 AI 的颜色。
              variant 才表示分量：这颗是这个面板里唯一的确认动作，用 solid。

              一次提交所有分区改过的字段。 */}
          <Button color="default" variant="solid" loading={busy} onClick={saveSettings}>
            {current?.needsDraft ? '保存' : '保存设置'}
          </Button>
        </div>
        )}
      </div>
    </Modal>
  );
}

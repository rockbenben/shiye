import { useEffect, useRef, useState } from 'react';
import { App as AntApp, Button, Dropdown, Input, List, Popconfirm, Popover, Space } from 'antd';
import { DownOutlined, EditOutlined, RedoOutlined, ThunderboltOutlined } from '@ant-design/icons';
import type { InboxItem, Task } from '../types.js';
import { whenText } from '../lib/dueChip.js';
import { splitCaptureSegments } from '../lib/composeDefaults.js';
import { Markdown } from './Markdown.js';

import { searchRecords } from '../lib/search.js';

interface Props {
  active?: boolean;
  openRequest?: { id?: string; query?: string; suggestions?: boolean };
  onResolveAction?: (id: string, actionId: string, accept: boolean) => Promise<void>;
  offline?: boolean;
  items: InboxItem[];
  /** 「躺了多久」要拿它比。跟别处一样由调用方注入，不在组件里读时钟。 */
  now: Date;
  onDelete: (id: string) => void;
  /**
   * 「拆得不对，再来一轮」。`note` 是他补的那句要求，空串 = 单纯原样重拆。
   *
   * **不叫 `onReopen` 了**：这颗按钮原来只是把 `processed` 翻回 false，现在还会
   * 为新任务或已有任务的变动生成逐项预览。
   * 一个会删东西的回调不该顶着「重新打开」这种听着什么都不动的名字。
   */
  onRedo: (id: string, note: string) => void | Promise<void>;
  /**
   * **把这段原话直接变成一条任务**，不劳烦 AI（仿滴答清单：那边收件箱里
   * 躺的本来就是任务）。
   *
   * 补的是一个真实的堵点：随手记下来的东西**大多数本来就已经是一句能做的
   * 事**（「给猫买猫粮」），却只能等 AI 拆一轮才能变成任务——要等、要花配额、
   * 还可能失败，而离线时干脆没有这条路。GTD 的「理清」这一步说的正是：多数
   * 收集来的条目只需要归位，不需要再想。
   *
   * 标题里的日期/标签/重复照样认（跟列表顶上那条「添加任务」同一份
   * `smartDraft`），所以「明天下午三点给猫买猫粮」进来就是带截止时间的一条。
   *
   * `later`：**直接建成搁置**（GTD 的「将来也许」）。不给这条路的话，它得走
   * 「变成任务 → 开卡片 → 搁置」三步，而中间那一下它是真的以「待办」落了盘：
   * 它会先出现在「全部」里、进得了徒教徒法——而他刚刚表达的意思恰恰是「现在不做」。
   */
  onMakeTask: (id: string, opts?: { later?: boolean }) => void;
  /** 编辑态保存专用，不走 guard()——失败时 InboxRow 要自己 await 到，
   * 把编辑框和草稿留着，不能被 guard 悄悄吞掉只弹一条提示。 */
  onEditText: (id: string, text: string) => Promise<unknown>;
  onExpand: () => void;
  expanding: boolean;
  /**
   * 「现在点了也白点」的一句话，`null` = 能点。判据在 `lib/aiReady.ts`，三颗 AI
   * 按钮共用一份（这里是第一颗）。
   *
   * **没有它的时候那颗按钮是亮的**：配置没配、离线，这两种都照样点得下去，点完
   * 等一两分钟然后失败，而失败是服务端起子进程那一刻才报出来的。新用户装好第一
   * 分钟撞的就是这堵墙。
   */
  aiBlocked: string | null;
  /**
   * 已拆解的条目点回它拆出来的任务：按 id 现取标题。取不到（任务被删了）就
   * 不画入口——点进去没有结果的按钮比不给入口更糟。
   *
   * **是函数不是整张表**：表要在 App 顶层读遍所有标题，一条坏数据会把整个
   * 页面带崩；函数在收件箱这一层的错误边界里才读。
   */
  taskTitle?: (id: string) => string | undefined;
  onOpenTask?: (id: string) => void;
  /** 把一条收件箱原文按用户确认的多行拆成 N 条任务；返回真正建了几条。 */
  onSplit: (id: string, lines: string[]) => Promise<number>;
}

interface RowProps {
  onResolveAction?: Props['onResolveAction'];
  x: InboxItem;
  now: Date;
  taskTitle?: (id: string) => string | undefined;
  onOpenTask?: (id: string) => void;
  onSplit: (id: string, lines: string[]) => Promise<number>;
  onDelete: (id: string) => void;
  /**
   * 「拆得不对，再来一轮」。`note` 是他补的那句要求，空串 = 单纯原样重拆。
   *
   * **不叫 `onReopen` 了**：这颗按钮原来只是把 `processed` 翻回 false，现在还会
   * 为新任务或已有任务的变动生成逐项预览。
   * 一个会删东西的回调不该顶着「重新打开」这种听着什么都不动的名字。
   */
  onRedo: (id: string, note: string) => void | Promise<void>;
  /**
   * **把这段原话直接变成一条任务**，不劳烦 AI（仿滴答清单：那边收件箱里
   * 躺的本来就是任务）。
   *
   * 补的是一个真实的堵点：随手记下来的东西**大多数本来就已经是一句能做的
   * 事**（「给猫买猫粮」），却只能等 AI 拆一轮才能变成任务——要等、要花配额、
   * 还可能失败，而离线时干脆没有这条路。GTD 的「理清」这一步说的正是：多数
   * 收集来的条目只需要归位，不需要再想。
   *
   * 标题里的日期/标签/重复照样认（跟列表顶上那条「添加任务」同一份
   * `smartDraft`），所以「明天下午三点给猫买猫粮」进来就是带截止时间的一条。
   *
   * `later`：**直接建成搁置**（GTD 的「将来也许」）。不给这条路的话，它得走
   * 「变成任务 → 开卡片 → 搁置」三步，而中间那一下它是真的以「待办」落了盘：
   * 它会先出现在「全部」里、进得了徒教徒法——而他刚刚表达的意思恰恰是「现在不做」。
   */
  onMakeTask: (id: string, opts?: { later?: boolean }) => void;
  onEditText: (id: string, text: string) => Promise<unknown>;
  /** 编辑器开着的时候通知父组件——AI 拆解跑完把这条的 processed 翻成 true 时，
   * 父组件靠这份状态决定还要不要把它留在「未处理」列表里，见下面 InboxSidebar
   * 里 pending 的过滤条件。 */
  onEditingChange: (id: string, editing: boolean) => void;
}

/**
 * 「重新拆解」那颗，点开是一个能写要求的小气泡。
 *
 * ## 为什么要能写一句话
 *
 * AI 拆一遍不一定就对——拆得太粗、日期理解错了、归错清单，都很常见。原来这颗
 * 按钮只能**原样再拆一遍**，而同一段原话喂给同一个模型，多半还是同一个结果，
 * 于是「不满意」这件事在这个应用里没有出口，只能自己回去改原文。写一句
 * 「拆得太粗，按周分开」再拆，才是真的能收敛到想要的结果——不满意就再来一轮。
 *
 * 那句话由服务端追加到收件箱原文后面（`appendExpandNote`），所以**他自己也
 * 看得见提过什么要求**，这一行下面就列着。
 *
 * ## 为什么用 `Popover` 而不是 `Popconfirm`
 *
 * `Popconfirm` 的内容区是给一句说明用的，塞一个多行输入框进去要连它的按钮一起
 * 重写，等于自己拿 `Popover` 搭一遍。这里直接用后者。
 *
 * 输入框留空照样能点——「原样再拆一遍」是原来就有的行为，不能因为加了这个框
 * 就变成必填。
 */
function RedoButton({ id, onRedo }: { id: string; onRedo: (id: string, note: string) => void | Promise<void> }) {
  const { message } = AntApp.useApp();
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  const go = async (): Promise<void> => {
    setBusy(true);
    try {
      await onRedo(id, note.trim());
      // 成功了才清空、才收起来。失败的话草稿留着、气泡不关——他刚打的那句要求
      // 没有第二个来源，跟这个文件里编辑原文那处是同一条教训。
      setNote('');
      setOpen(false);
    } catch (e) {
      void message.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Popover
      trigger={['click']}
      open={open}
      onOpenChange={(v) => { if (!busy) setOpen(v); }}
      title="哪儿拆得不对？"
      content={(
        <div style={{ width: 288 }}>
          <Input.TextArea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            autoSize={{ minRows: 2, maxRows: 6 }}
            placeholder="比如「报告延期到周五」。也可以留空。"
            onKeyDown={(e) => {
              // 跟这个应用别处的多行框同一套键位：回车换行，Ctrl+回车提交。
              if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey)) return;
              e.preventDefault();
              void go();
            }}
          />
          <div className="ink-hint" style={{ margin: '8px 0' }}>先生成预览，再逐项确认新增任务或修改。已有任务会保留。</div>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            <Button size="small" disabled={busy} onClick={() => setOpen(false)}>取消</Button>
            {/* color="default"：全站约定，你自己按的按钮一律不用 `type="primary"`
                ——primary 拿的是 colorPrimary，也就是群青，那是留给 AI 产出的颜色
                （见 theme.ts）。这颗虽然是「去叫 AI」，但按下去的人是他，不是 AI
                写出来的东西。variant 才表示分量：这是这个气泡里唯一的确认动作，用 solid。 */}
            <Button size="small" color="default" variant="solid" loading={busy} onClick={() => void go()}>重新拆解</Button>
          </div>
        </div>
      )}
    >
      <Button size="small" type="text" icon={<RedoOutlined />}>重新拆解</Button>
    </Popover>
  );
}

function PreviewFields({ patch }: { patch: Partial<Task> }) {
  const time = (value: string | null) => value ? new Date(value).toLocaleString('zh-CN') : '清空';
  return (
    <dl className="ink-record-preview-fields">
      {patch.title !== undefined && <div><dt>任务标题</dt><dd>{patch.title}</dd></div>}
      {patch.notes !== undefined && <div><dt>备注</dt><dd>{patch.notes || '清空'}</dd></div>}
      {patch.plannedOn !== undefined && <div><dt>计划</dt><dd>{patch.plannedOn ?? '清空'}</dd></div>}
      {patch.startAt !== undefined && <div><dt>开始</dt><dd>{time(patch.startAt)}</dd></div>}
      {patch.endAt !== undefined && <div><dt>结束</dt><dd>{time(patch.endAt)}</dd></div>}
      {patch.due !== undefined && <div><dt>截止</dt><dd>{time(patch.due)}</dd></div>}
      {patch.reminders !== undefined && <div><dt>提醒</dt><dd>{patch.reminders.map(({ at }) => time(at)).join('、') || '清空'}</dd></div>}
    </dl>
  );
}

/** 每一条收件箱记录。编辑态独立成一个组件（而不是渲染函数里塞 useState）——
 * List 的 renderItem 每条记录都会调一次，state 必须挂在真正的组件实例上，
 * 不然会撞上「同一个 state 被所有行共用」的 hooks 规则问题。 */
function InboxRow({ x, now, taskTitle, onOpenTask, onSplit, onDelete, onRedo, onMakeTask, onEditText, onEditingChange, onResolveAction }: RowProps) {
  const { message } = AntApp.useApp();
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [resolvingAction, setResolvingAction] = useState<string>();
  const resolveAction = async (actionId: string, accept: boolean) => {
    if (!onResolveAction || resolvingAction) return;
    setResolvingAction(actionId);
    try { await onResolveAction(x.id, actionId, accept); }
    catch (error) { void message.error((error as Error).message); }
    finally { setResolvingAction(undefined); }
  };
  // 手动「拆成多条」的草稿：一行一条，初始按换行/分号预切（并去掉列表符号和
  // 重新拆解追加的补充要求，规则在 splitCaptureSegments）；用户可以再改。
  const [splitDraft, setSplitDraft] = useState<string | null>(null);
  const [splitting, setSplitting] = useState(false);

  const startEdit = () => {
    setDraft(x.text);
    onEditingChange(x.id, true);
  };
  const cancelEdit = () => {
    setDraft(null);
    onEditingChange(x.id, false);
  };
  const save = async () => {
    const text = draft?.trim();
    if (!draft || !text || saving) return;
    setSaving(true);
    try {
      await onEditText(x.id, text);
      setDraft(null);
      onEditingChange(x.id, false);
    } catch (e) {
      // 保存失败就把编辑框留着、草稿原样在——同一条教训，见 TaskBoard 的 save()。
      // 这里最常见的失败原因就是服务端那句「已处理的条目不能改文字」——AI 在
      // 编辑器开着的时候把这条拆解掉了，条目还留在未处理列表里没被挪进已拆解
      // 折叠面板（下面的 onEditingChange 把它按住了），用户点「取消」退出编辑
      // 态之后就能看到这一行变成「重新拆解」，跟提示文字说的下一步对得上。
      void message.error((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const linkedTasks = (x.taskIds ?? [])
    .map((id) => ({ id, title: taskTitle?.(id) }))
    .filter((t): t is { id: string; title: string } => t.title !== undefined);
  const splitLines = (splitDraft ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const startSplit = () => {
    setDraft(null);
    setSplitDraft(splitCaptureSegments(x.text).join('\n'));
    onEditingChange(x.id, true);
  };
  const cancelSplit = () => {
    setSplitDraft(null);
    onEditingChange(x.id, false);
  };
  const saveSplit = async () => {
    if (splitLines.length < 2 || splitting) return;
    setSplitting(true);
    try {
      const made = await onSplit(x.id, splitLines);
      setSplitDraft(null);
      onEditingChange(x.id, false);
      void message.success(`已拆成 ${made} 条任务`);
    } catch (e) {
      // 失败时把编辑框和草稿留着——他刚改的那几行没有第二个来源。
      void message.error((e as Error).message);
    } finally {
      setSplitting(false);
    }
  };

  return (
    <List.Item id={`record-${x.id}`} tabIndex={-1}
      className={x.processed ? 'ink-note-done' : 'ink-note-pending'}
      actions={
        draft !== null
          ? [
              <Button key="s" size="small" type="text" loading={saving} disabled={!draft.trim() || saving} onClick={() => void save()}>保存</Button>,
              <Button key="c" size="small" type="text" disabled={saving} onClick={cancelEdit}>取消</Button>,
            ]
          : splitDraft !== null
            ? [
                <Button
                  key="split-s"
                  size="small"
                  type="text"
                  loading={splitting}
                  disabled={splitLines.length < 2 || splitting}
                  onClick={() => void saveSplit()}
                >{splitLines.length < 2 ? '至少两行' : `拆成 ${splitLines.length} 条`}</Button>,
                <Button key="split-c" size="small" type="text" disabled={splitting} onClick={cancelSplit}>取消</Button>,
              ]
            : [
              // 只有未处理的条目能改文字——已拆解的条目改原文不会重拆，编辑了也没有
              // 意义，服务端那边也这么挡（PATCH /api/inbox/:id）。已处理的条目原来
              // 就有的「重新拆解」按钮还在，翻回未处理之后就能编辑了。
              ...(x.processed
                ? [
                  // **AI 判「这不是任务」的时候，把「变成任务」补回来。**
                  // 那一刻的形状是 `processed: true` + `taskIds: []`
                  // （`server/src/outbox.ts` 的 `mergeOutbox` 把这两样一起落盘）：条目从
                  // 「待拆解」消失、掉进折叠的「已拆 N 条」，行上写着「已拆 0 条」，
                  // 而这一行的动作只剩「重新拆解」和「删除」——**用户唯一顺手的
                  // 路恰好没了**。想回到有出口的状态得先猜出「重新拆解」、填一句
                  // 说明、再等 92 秒。
                  //
                  // 滴答那边不存在这个中间态：收集箱里躺的**本来就是任务**，
                  // 不存在「被判成不是任务」这一步（`docs/dida365/添加任务.md`，
                  // https://help.dida365.com/articles/6950658877373284352 ）。
                  // 我们有这个中间态，就得给它留一条走出来的路。
                  //
                  // **只在真的没拆出东西时补**：拆出过东西的再变一条，就是凭空
                  // 多一条重复的任务——`InboxSidebar.test.tsx` 里那条「已经拆过
                  // 的没有这颗」正是在钉这个条件（夹具是 `taskIds: ['t1']`）。
                  ...((x.taskIds ?? []).length === 0
                    ? [
                      <Button key="t" size="small" type="text" onClick={() => onMakeTask(x.id)}>变成任务</Button>,
                    ]
                    : []),
                  <RedoButton key="r" id={x.id} onRedo={onRedo} />,
                ]
                : [
                  // **排在「编辑」前面**：这一行最常要做的事是「把它归位」，
                  // 不是「改改措辞」。没处理的才有这颗——已经拆过的再变一条
                  // 任务就是凭空多一条重复的。
                  // 主按钮照旧一点就建，快路径一步都没多；▾ 里挂「以后再说」和
                  // 「拆成多条…」——后者是给没有 AI、或者一段话里本来就有好几件事
                  // 的用户留的手动出口，不抢主按钮的默认行为。
                  // **菜单里不再重复一条「现在就做」**：那就是主按钮自己，同一件事摆两个
                  // 入口只会让人怀疑它俩是不是有区别。
                  // **不用 `Dropdown.Button`**：antd 6 已经把它标成弃用（控制台里直接写着
                  // 「下个大版本移除，请用 Space.Compact + Dropdown + Button」）。这里就是它推荐的那个写法。
                  //
                  // `trigger={['click']}` 得显式写：antd 的 Dropdown 默认 hover 触发，而这个应用有
                  // 安卓版（Capacitor）——触屏上根本没有 hover，那颗 ▾ 会变成一颗怎么点都
                  // 没反应的按钮。这个仓库别处的 Dropdown 一律这么写。
                  //
                  // ▾ 那颗是纯图标按钮，必须给 `aria-label`：不给的话它在无障碍树里是一颗
                  // 没名字的按钮，读屏念不出来。
                  <Space.Compact key="t">
                    <Button size="small" type="text" onClick={() => onMakeTask(x.id)}>变成任务</Button>
                    <Dropdown
                      trigger={['click']}
                      menu={{
                        items: [
                          { key: 'later', label: '以后再说（直接搁置）' },
                          { key: 'split', label: '拆成多条…' },
                        ],
                        onClick: ({ key }) => {
                          if (key === 'split') startSplit();
                          else onMakeTask(x.id, { later: true });
                        },
                      }}
                    >
                      <Button size="small" type="text" icon={<DownOutlined />} aria-label="变成任务的其他" />
                    </Dropdown>
                  </Space.Compact>,
                  <Button key="e" size="small" type="text" icon={<EditOutlined />} onClick={startEdit}>编辑</Button>,
                ]),
              // 跟任务卡上的删除同一条道理，而且更重：任务删了还能重建、AI 还能
              // 重拆，收件箱里这段**你手打的原话**没有第二个来源，`.bak` 只留最近
              // 一次写入、下一次任何改动就冲掉。之前只给任务卡加了确认，这半边漏了。
              <Popconfirm
                key="d"
                title="删了就找不回来了"
                description={x.processed ? '拆出来的任务不受影响，只是这段原话没了。' : '这段原话没有别的地方存着。'}
                okText="删除"
                cancelText="取消"
                okButtonProps={{ danger: true }}
                onConfirm={() => onDelete(x.id)}
              >
                <Button size="small" type="text" danger>删除</Button>
              </Popconfirm>,
            ]
      }
    >
      {draft !== null ? (
        <Input.TextArea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          autoSize={{ minRows: 1, maxRows: 6 }}
          autoFocus
          onKeyDown={(e) => {
            // 跟收件箱输入框同一套键位：回车换行，Ctrl+回车保存。
            if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey)) return;
            e.preventDefault();
            void save();
          }}
        />
      ) : splitDraft !== null ? (
        <div>
          <Input.TextArea
            value={splitDraft}
            onChange={(e) => setSplitDraft(e.target.value)}
            autoSize={{ minRows: 3, maxRows: 10 }}
            autoFocus
            aria-label="拆成多条的任务"
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey)) return;
              e.preventDefault();
              void saveSplit();
            }}
          />
          <div className="ink-hint" style={{ marginTop: 6 }}>
            一行一条，至少要两行。只做一件事的话，取消后用「变成任务」。
          </div>
        </div>
      ) : (
        <div>
          {/* **按 markdown 渲染，不是纯文本。** 随手记是「想到什么写什么」的
              入口，粘一段带 `-` 的清单、一个链接、一段引用进来是常事——渲染
              之前它们原样躺在那儿，一条清单读起来是一坨。跟备注那边同一个
              组件、同一套样式（`.ink-notes-md`），不另开一份。
              **原话没有被改写**：`x.text` 一个字都没动，改的只是怎么画它；
              AI 拆解读的也仍然是这个原始字符串。 */}
          <div className="ink-note-text"><Markdown source={x.originalText ?? x.text} inherit /></div>
          {x.originalText !== undefined && x.originalText !== x.text && (
            <details><summary>编辑后的内容</summary><Markdown source={x.text} inherit /></details>
          )}
          {!!x.analysisNotes?.length && (
            <details><summary>整理补充</summary><ul>{x.analysisNotes.map((note, index) => <li key={index}>{note}</li>)}</ul></details>
          )}
          {x.actions?.filter((action) => !action.dismissed).map((action) => (
            <div className="ink-record-action" key={action.id}>
              {action.preview && (
                <span className="ink-hint">{action.targetTaskId
                  ? `重拆预览 · 修改「${taskTitle?.(action.targetTaskId) ?? '原任务'}」`
                  : action.taskPatch ? '重拆预览 · 新增任务' : '重拆预览 · 行动建议'}</span>
              )}
              <strong>{action.title}</strong>
              <div>{action.reason}</div>
              {action.taskPatch && <PreviewFields patch={action.taskPatch} />}
              <Space wrap>
                <Button size="small" disabled={!onResolveAction || !!resolvingAction}
                  onClick={() => void resolveAction(action.id, true)}>{action.targetTaskId ? '应用修改' : '建为任务'}</Button>
                <Button size="small" type="text" disabled={!onResolveAction || !!resolvingAction}
                  onClick={() => void resolveAction(action.id, false)}>忽略</Button>
              </Space>
            </div>
          ))}
          <div className="ink-note-meta">
            {/* 已拆解的报「拆出了几条」——那是这条记录的产出，有信息量。
                还没拆的什么都不用报：它就在「待拆解」那一节里，小标题连计数
                都写着了，每条再挂一个「待拆解」是同屏第三遍。原来那个标记还
                用的是过期橙——「还没拆」是新笔记的正常状态，不是警报，
                把警报色花在这上面，看板上真过期的时候橙色就不说明问题了。 */}
            {x.processed && (
              // taskIds 缺失时兜底成空数组：跟 App.tsx reload() 里同一条教训，
              // GET /api/inbox 不校验文件写入的数据。
              //
              // **拆出 0 条时不说「已拆 0 条」**，改说发生了什么：那是 AI 判断它
              // 不是一件要做的事，是一次判断（有可能是错的），不是一个计数。
              // 「0」这个数答不了「那我怎么办」，而这一行此刻的动作区里
              // 「变成任务」正好在（见上面那段），说得出口才接得上。
              (x.taskIds ?? []).length === 0 ? (
                <span>{x.actions?.some((action) => !action.dismissed) ? '有行动建议' : '已整理'}</span>
              ) : linkedTasks.length > 0 && onOpenTask ? (
                linkedTasks.length === 1 ? (
                  <button
                    type="button"
                    className="ink-note-open"
                    onClick={() => onOpenTask?.(linkedTasks[0].id)}
                  >已拆 {(x.taskIds ?? []).length} 条</button>
                ) : (
                  <Dropdown
                    trigger={['click']}
                    menu={{
                      items: linkedTasks.map((t) => ({ key: t.id, label: t.title })),
                      onClick: ({ key }) => onOpenTask?.(String(key)),
                    }}
                  >
                    <button type="button" className="ink-note-open">
                      已拆 {(x.taskIds ?? []).length} 条 <DownOutlined style={{ fontSize: 10 }} />
                    </button>
                  </Dropdown>
                )
              ) : (
                <span>已拆 {(x.taskIds ?? []).length} 条</span>
              )
            )}
            {/* 相对说法（「今天 08:12」「8月21日 09:00」），不是绝对时刻。
                这个数字回答的是**「它在这儿躺多久了」**——你正要决定先拆哪条，
                而「2026-08-24 08:12」得先在脑子里跟今天减一次才回答得了。
                跟卡片上的「截止/提醒」同一份文案（`lib/dueChip.ts` 的
                `whenText`）。专注记录那边继续用绝对时刻：那是一条条日志，
                问的正是「具体哪一刻」。 */}
            <span>{whenText(x.createdAt, now)}</span>
          </div>
        </div>
      )}
    </List.Item>
  );
}

export function InboxSidebar({
  items, now, onDelete, onRedo, onMakeTask, onSplit, onEditText, onExpand, expanding,
  aiBlocked, taskTitle, onOpenTask, onResolveAction, openRequest, offline, active = true,
}: Props) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'pending' | 'suggestions' | null>(null);
  const [editingIds, setEditingIds] = useState<Set<string>>(new Set());
  const requestedId = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!openRequest) return;
    setQuery(openRequest.query ?? '');
    setFilter(openRequest.suggestions ? 'suggestions' : null);
    requestedId.current = openRequest.id;
  }, [openRequest]);
  useEffect(() => {
    if (!active || !requestedId.current || query || filter) return;
    const row = document.getElementById(`record-${requestedId.current}`);
    if (row) {
      row.scrollIntoView?.({ block: 'center' });
      row.focus({ preventScroll: true });
      requestedId.current = undefined;
    }
  }, [active, openRequest, query, filter, items]);

  const pendingCount = items.filter((item) => !item.processed).length;
  const matches = query.trim()
    ? searchRecords(items, query)
    : [...items].sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0));
  const pendingActions = (item: InboxItem) => item.actions?.filter(({ dismissed }) => !dismissed).length ?? 0;
  const suggestionCount = items.reduce((total, item) => total + pendingActions(item), 0);
  const visible = matches.filter((item) => {
    if (editingIds.has(item.id)) return true;
    if (filter === 'pending') return !item.processed;
    if (filter === 'suggestions') return pendingActions(item) > 0;
    return true;
  });

  return (
    <div className="ink-sidebar">
      <div className="ink-record-toolbar">
        <Input.Search type="search" aria-label="搜索记录原文" placeholder="搜索记录原文"
          value={query} onChange={(event) => setQuery(event.target.value)} allowClear />
        <Space wrap>
          <Button size="small" aria-pressed={filter === 'pending'} onClick={() => setFilter(filter === 'pending' ? null : 'pending')}>
            待整理 {pendingCount} 条
          </Button>
          <Button size="small" aria-pressed={filter === 'suggestions'}
            onClick={() => setFilter(filter === 'suggestions' ? null : 'suggestions')}>
            待确认建议 {suggestionCount} 条
          </Button>
          <Button size="small" icon={<ThunderboltOutlined />} loading={expanding}
            disabled={expanding || !pendingCount || !!aiBlocked} title={aiBlocked ?? undefined}
            onClick={onExpand}>立即整理</Button>
        </Space>
      </div>
      {aiBlocked && <p className="ink-hint"><span>{aiBlocked}</span>{items.length > 0 && '「变成任务」不用配 AI 也能用。'}</p>}
      <List className="ink-note-list" size="small" dataSource={visible} rowKey="id"
        locale={{ emptyText: query.trim() ? '没有匹配的记录' : filter === 'pending' ? '没有待整理的记录' : filter === 'suggestions' ? '没有待确认的建议' : '用「随手记」保存第一条记录' }}
        renderItem={(item) => <InboxRow x={item} now={now} taskTitle={taskTitle}
          onOpenTask={onOpenTask} onDelete={onDelete} onRedo={onRedo} onMakeTask={onMakeTask}
          onSplit={onSplit} onEditText={onEditText} onResolveAction={offline ? undefined : onResolveAction}
          onEditingChange={(id, editing) => setEditingIds((previous) => {
            const next = new Set(previous);
            if (editing) next.add(id);
            else next.delete(id);
            return next;
          })} />}
      />
    </div>
  );
}

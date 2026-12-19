import type { List, Task } from '../types.js';
import { fileableLists } from './listIcon.js';
import { POSTPONE_MINUTES, postponePatch, rescheduleKeepsReminders, reschedulePatch, RESCHEDULE_KEYS, RESCHEDULE_LABEL, type RescheduleTo } from './reschedule.js';
// 从 server 这一侧引「下一次落在哪」——不在 web 抄一份，两份实现会在
// `from: 'done'`、拖过好几个周期、提醒对齐 due 这几条上悄悄漂开。
import { skipPatch } from '../../../server/src/repeat.js';
import { PRI_MENU } from '../components/TaskFields.js';
import { asArray, CONTEXT_LABEL, CONTEXTS, isSettled, isStatus, STATUS_MOVES } from './taskView.js';

/**
 * 一条任务的「更多操作」菜单——**卡片和紧凑行共用这一份**。
 *
 * 抽出来是因为两边已经分叉到了极点：卡片上那颗 ⋯ 有九样（编辑/置顶/创建副本/
 * 跳过本次/改期/优先级/推迟/移动到/删除），而紧凑行那颗 ⋯ **只有「今天」视图
 * 里的上移下移**——其余五个视图里它照样渲染出来，点下去什么都不发生。这个
 * 仓库到处都在说「一个点了没反应的入口比没有更糟」，而这正是那句话的样子；
 * 换成「行」密度还会静默失去上面那九样里的每一样。
 *
 * **纯函数**：进出都是数据。哪几项能点由数据决定（能不能跳过、有没有清单可
 * 移、有没有时间可推迟），点了之后干什么由 `decodeTaskMenu` 翻译成一个动作，
 * 具体怎么做（发 patch 还是开编辑态还是弹确认框）留给各自的组件——那三件事
 * 在卡片和行里本来就不一样。
 */

export interface TaskMenuOpts {
  lists: List[];
  now: Date;
  /** 详情已经提供直接操作和分类字段，更多菜单只补充其余命令。 */
  detail?: boolean;
  /** 不给就不出「创建副本」——它要发请求，调用方没接就不该摆这个入口。 */
  canDuplicate?: boolean;
  /** 接有相应操作回调时才展示。 */
  canSkip?: boolean;
  canBreakdown?: boolean;
  /**
   * 现有标签全集（`allTags(allTasks)`）。空的/不给就不出「打标签」那一组
   * ——一份标签都还没有的时候，那组是个空壳。
   *
   * **只列已有的，不新建。** 打一个从没用过的标签得进编辑表单，那儿有输入框；
   * 菜单项里问不出一段自由文字。这跟「移动到」只列已有清单是同一条。
   */
  tags?: string[];
}

/**
 * antd `MenuProps['items']` 里我们实际用到的形状。**写成联合而不是
 * 一个「什么都可选」的接口**：后者跟 antd 那个可辨识联合的任何一支都对不上
 * （每一支各有自己的必填键），只能靠 `as` 强转过去，而强转会把真的写错了
 * 的那天一起放过去。
 *
 * 不引 antd 的类型：这个模块是纯的，测试里不该为了断言一个菜单结构去加载
 * 整个组件库。
 */
export type MenuLeaf = { key: string; label: string; disabled?: boolean; danger?: boolean; title?: string };
export type MenuItem =
  | MenuLeaf
  | { key: string; label: string; children: MenuLeaf[] }
  | { type: 'divider' };

export function taskMenuItems(t: Task, opts: TaskMenuOpts): MenuItem[] {
  const skip = opts.canSkip && t.repeat ? skipPatch(t, opts.now) : null;
  const postpone = postponePatch(t, POSTPONE_MINUTES);
  const tags = opts.detail ? [] : opts.tags ?? [];
  const lists = opts.detail ? [] : fileableLists(opts.lists, t.listId);
  const mine = new Set(asArray<string>(t.tags));

  return [
    ...(!opts.detail ? [
      { key: 'edit', label: '编辑' },
      { key: 'delete', label: '删除', danger: true },
    ] : []),
    {
      key: 'reschedule',
      label: rescheduleKeepsReminders(t) ? '改期（保留提醒）' : '整条改期（含提醒）',
      children: RESCHEDULE_KEYS.filter((k) => k !== 'clear').map((k) => ({ key: 'due:' + k, label: RESCHEDULE_LABEL[k] })),
    },
    { key: 'due:clear', label: RESCHEDULE_LABEL.clear, disabled: !t.due, title: '提醒保留原时间' },
    ...(postpone ? [{ key: 'postpone', label: '推迟 ' + POSTPONE_MINUTES / 60 + ' 小时' }] : []),
    { type: 'divider' as const },
    ...(!opts.detail ? [{
      key: 'status',
      label: '改状态',
      children: STATUS_MOVES[isStatus(t.status) ? t.status : 'todo'].map((m) => ({ key: 'move:' + m.to, label: m.label })),
    }] : []),
    { key: 'priority', label: '优先级', children: PRI_MENU.map((p) => ({ key: 'pri:' + p.v, label: p.label, disabled: t.priority === p.v })) },
    {
      key: 'context',
      label: '情境',
      children: [
        ...CONTEXTS.map((c) => ({ key: 'ctx:' + c, label: CONTEXT_LABEL[c], disabled: t.context === c })),
        { key: 'ctx:', label: '不分情境', disabled: t.context === null },
      ],
    },
    ...(lists.length > 0 ? [{
      key: 'list',
      label: '移动到',
      children: [
        ...lists.map((l) => ({ key: 'list:' + l.id, label: l.name, disabled: l.id === t.listId })),
        { key: 'list:', label: '未归类', disabled: t.listId === null },
      ],
    }] : []),
    ...(tags.length > 0 ? [{
      key: 'tags',
      label: '打标签',
      children: tags.map((tag) => ({ key: 'tag:' + tag, label: mine.has(tag) ? '✓ ' + tag : tag })),
    }] : []),
    { key: 'pin', label: t.pinned ? '取消置顶' : '置顶' },
    ...(opts.canDuplicate ? [{ key: 'duplicate', label: '创建副本' }] : []),
    ...(skip ? [{ key: 'skip', label: '跳过本次' }] : []),
    ...(opts.canBreakdown && !isSettled(t) && !t.habit ? [{ key: 'ai-breakdown', label: '让 AI 拆细' }] : []),
  ];
}

/**
 * 菜单点了什么。`patch` 那一类直接就是要发的补丁，别的几类各组件自己接——
 * 卡片是就地展开编辑框，行是把请求转出去，删除两边都要先弹确认框但文案挂在
 * 各自的 modal 上。
 */
export type TaskMenuAction =
  | { kind: 'patch'; patch: Partial<Task> }
  | { kind: 'edit' }
  | { kind: 'duplicate' }
  /**
   * 跳过这一次。**不是一个 patch**——它走自己的路由（`POST /api/tasks/:id/skip`），
   * 因为发一个改 due 的 PATCH 会被服务端字段级的推迟计数记成一次拖延，
   * 理由写在那条路由上。`nextDue` 只是给回执用（「跳过了，下次 X」）。
   */
  | { kind: 'skip'; nextDue: string }
  /**
   * 让 AI 拆细这条。**不是一个 patch**——它叫一次 AI（`POST /api/breakdown`），
   * 一两分钟后回来的是挂在这张卡上的一条待决建议，不是当场改任务。理由跟
   * `skip` 那条一样：它走的是自己的路，不是「本地算好一个补丁发出去」。
   */
  | { kind: 'breakdown' }
  | { kind: 'delete' };

export function decodeTaskMenu(key: string, t: Task, now: Date): TaskMenuAction | null {
  if (key === 'edit') return { kind: 'edit' };
  if (key === 'duplicate') return { kind: 'duplicate' };
  if (key === 'delete') return { kind: 'delete' };
  if (key === 'ai-breakdown') return { kind: 'breakdown' };
  if (key === 'pin') return { kind: 'patch', patch: { pinned: !t.pinned } };
  // 「改状态」那一组：`move:` 后面就是目标状态，本身就是 patch 的全部内容。
  // 认不出来的字符串（文件是接口，手改能改出别的 key）不当成动作，别发半截 patch。
  if (key.startsWith('move:')) {
    const to = key.slice(5);
    return isStatus(to) ? { kind: 'patch', patch: { status: to } } : null;
  }
  if (key === 'skip') {
    const patch = t.repeat ? skipPatch(t, now) : null;
    return patch ? { kind: 'skip', nextDue: patch.due } : null;
  }
  if (key === 'postpone') {
    const patch = postponePatch(t, POSTPONE_MINUTES);
    return patch ? { kind: 'patch', patch } : null;
  }
  if (key.startsWith('due:')) {
    return { kind: 'patch', patch: reschedulePatch(t, key.slice(4) as RescheduleTo, now) };
  }
  // `list:` 后面空的就是「不属于任何清单」——`null` 跟 Task.listId 的语义
  // 一致，不是空字符串。
  if (key.startsWith('list:')) return { kind: 'patch', patch: { listId: key.slice(5) || null } };
  // 开关，不是「加」：已经打上的再点一次就摘掉，见 `taskMenuItems` 里那一组
  // 上面的注释。`slice(4)` 不用 `split(':')` —— 标签名里可以有冒号（`项目:035`）。
  if (key.startsWith('tag:')) {
    const name = key.slice(4);
    const mine = asArray<string>(t.tags);
    return { kind: 'patch', patch: { tags: mine.includes(name) ? mine.filter((x) => x !== name) : [...mine, name] } };
  }
  if (key.startsWith('pri:')) return { kind: 'patch', patch: { priority: Number(key.slice(4)) as 0 | 1 | 2 | 3 } };
  // 空后缀 = 不分情境（`null`，跟 Task.context 的语义一致），跟上面 `list:` 同一个写法。
  if (key.startsWith('ctx:')) return { kind: 'patch', patch: { context: (key.slice(4) || null) as Task['context'] } };
  return null;
}

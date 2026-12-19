import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Draggable } from '@fullcalendar/interaction';
import type { Countdown, Task, WeekStart } from '../types.js';
import { assertExhaustiveMode, calendarAnchor, calendarDays, dayKey, shiftAnchor, type CalMode } from '../lib/calendar.js';
import { hasTimeBlock } from '../lib/taskView.js';
import type { CalendarPrefs } from '../lib/calendarPrefs.js';
import { insideEl, pointerXY } from '../lib/schedulePanel.js';
import { reschedulePatch, shiftTimesPatch } from '../lib/reschedule.js';
import { useVisibleSelection } from '../lib/useVisibleSelection.js';
import { CalendarGrid } from './CalendarGrid.js';
import { CalendarAgenda } from './CalendarAgenda.js';
import { CalendarFull } from './CalendarFull.js';
import { CalendarYear } from './CalendarYear.js';
import { SchedulePanel } from './SchedulePanel.js';
import { TaskGrid, type GridWiring } from './TaskGrid.js';

/**
 * 下面当天列表本来就是一个 `TaskGrid`，`Props` 直接 `extends GridWiring`
 * （TaskGrid.tsx）——不再逐个手写 `onPatch`/`selection`/`focusMinutes`……
 * 这些字段。以前这里手写过一份副本，`GridWiring` 加字段时要记得回来跟着补
 * 两处（`Props` 声明 + 下面转发那行），漏一次就是一次静默丢字段：先是
 * `selection`/`onSelectionChange`/`editRequestId`/`onEditRequestHandled`
 * 四个（TypeScript 对 JSX spread 不做多余属性检查，`gridWiring` 摊开传进来
 * 照样编译通过，只是这几个字段到不了这里），补上没多久又漏了新加的
 * `focusMinutes`——见 final-review.md I2。现在 `wiring` 是从 `Props` 上摘下来
 * 的剩余对象，下面 `<TaskGrid {...wiring} .../>` 整体转发，新增字段自动跟着
 * 到达，没有第二处要记得改。
 */
interface Props extends GridWiring {
  tasks: Task[];
  /** 倒数纪念日。给了才可能在格子上出现——真显不显示看下面那个开关。 */
  countdowns?: Countdown[];
  /** 日历自己的两个显示开关（仿滴答清单的「显示设置」）。**受控**——存
   *  localStorage 那半在 App 里，跟 density/groupSort 同一个形状。 */
  prefs: CalendarPrefs;
  onPrefs: (next: CalendarPrefs) => void;
  /** 在选中的那一天新建任务——只把日期交出去，表单还是顶上那一个。
   *  不给就不显示那颗按钮。`hour` 是**你刚点的那一格**（周/日视图才有），
   *  没点格子、只选了哪天时不给，调用方按「那天晚上」兜。 */
  onComposeOn?: (dayKey: string, hour?: number) => void;
  /** 「安排任务」那一栏里的 ↑/↓ 手动排序。契约同 `TodayView.onReorder`。
   *  不给就不画那两颗按钮，那一栏本身照常。 */
  onReorder?: (pairs: Array<{ id: string; order: number }>) => Promise<unknown>;
  /** 一周从周几开始（设置里的「每周开始于」）。1=周一（默认），0=周日。
   *  月/周格的起始列、月视图的星期表头都靠它。 */
  weekStart?: WeekStart;
  /** 格子里写不写农历/节气、标不标「休 / 班」（设置里那两个开关）。
   *  **只给月和周/日两档**：年视图一天十来个像素，写不下也没人在那个尺度上
   *  找节气；日程视图每一行本来就有完整日期。 */
  showLunar?: boolean;
  showHolidays?: boolean;
}

/** 这条任务落在本地哪一天；算不出锚点就是「不落在任何一天」。
 *
 *  **判据是 `calendarAnchor`，跟月格自己分桶用的是同一份**——这里原来叫
 *  `dueDayKey`，自己解 `t.due`，注释还写着「跟 `calendarDays` 同一条口径」。
 *  那句话在时间段（`startAt`+`endAt`）加进来之后就是假的了：`calendarDays`
 *  早就改成按 `calendarAnchor` 落格，这份副本没跟上。后果是一场只有时间段、
 *  没有截止时间的会**画在月格里，点开那天的列表却是空的**——同一屏上两句
 *  互相矛盾的话。不再留第二份实现，直接调那一份。 */
function anchorDayKey(t: Task): string | null {
  const at = calendarAnchor(t);
  return at ? dayKey(at) : null;
}

/**
 * 刚点中的那一格还算不算数——**只认「它属于此刻选中的那天」**。
 *
 * 抽出来是因为这一步是唯一会算错的：`slotAt` 是上一次点击留下的，用户接着
 * 点了另一天（或者点了月格里的一天），小时还攥在 state 里。不比对 key 就用，
 * 「在 14:00 新建」会挂到另一天上去，点出来表单里那个日期是凭空来的。
 */
export const composeHour = (
  slotAt: { key: string; hour: number } | null,
  selectedKey: string | null,
): number | undefined => (slotAt && selectedKey && slotAt.key === selectedKey ? slotAt.hour : undefined);

/** 选中日期的展示文案，不带年份——跟格子里 `.ink-cal-daynum` 只显示日号
 *  同一个「反正就在当前翻到的这页里」的假设。 */
function dayLabel(key: string): string {
  const [, m, d] = key.split('-').map(Number);
  return `${m}月${d}日`;
}

/**
 * 「日历」：月格/周格 + 点开某一天的当天列表，规格第 401 行。这一批十种视图
 * 里最后一个要接进导航的。
 *
 * 锚点月份、月/周模式、选中哪一天都是**这个组件自己的** `useState`，不提到
 * `App`——`views.tsx` 没给这个视图开 `keepMounted`，切走的时候这整棵子树会
 * 真的卸载（不是 `hidden`），状态跟着归零，下次点进来重新从「当月、月视图、
 * 没选中哪天」开始。这是故意的（brief 明确说「切走再回来重置到当月」），
 * 也是为什么这份状态不能直接摆在 `App` 组件里：`App` 本身不会因为切视图而
 * 卸载，摆在那儿的话状态会一直活着，回到日历时还停在离开前翻到的那一页。
 */
export function CalendarView({ tasks, countdowns, prefs, onPrefs, onComposeOn, onReorder, weekStart = 1, showLunar, showHolidays, ...wiring }: Props): ReactNode {
  // 这个组件自己只用得到 now/onPatch 两个：now 给锚点的初始值和月历表头，
  // onPatch 给拖拽改期。剩下的（lists/onEditTask/onDelete/proposals/
  // selection/onSelectionChange/editRequestId/onEditRequestHandled/
  // focusMinutes）自己不看，原样留在 `wiring` 里，靠下面 `{...wiring}`
  // 整体转发给当天列表——**不要**在这里把它们也解构出来单独变量再单独传，
  // 那样又会变回「逐个手写」，新字段还是会在这一步漏掉。
  const { now, onPatch } = wiring;
  const [anchor, setAnchor] = useState(now);
  const [mode, setMode] = useState<CalMode>('month');
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  /** 周/日视图里刚点中的那一格（哪天 + 几点）。
   *
   * 存 key 而不是只存小时：点了另一天之后这个小时就该作废，否则「在 14:00
   * 新建」会挂在一个不是 14 点的那天上。不额外做 useEffect 去清它——
   * 用的时候比一下 key 就行。 */
  const [slotAt, setSlotAt] = useState<{ key: string; hour: number } | null>(null);

  // 整分支审查 D：实测过的坑——月视图选中 8/25（当天列表出现）→ 点「日」→
  // 标题变成「8月19日 周三」（锚点那天，不是选中那天），刚出现的当天列表
  // 凭空消失（下面 `selectedKey && days.some(...)` 那道派生守卫算出
  // selectedKey 不在新一档的 `days` 里，是对的：不该显示陈旧内容）。缺的是
  // 切档时把 `anchor` 本身同步到 `selectedKey`——用户点「日」/「周」的意图
  // 九成是「看我刚点的那天」，不是「看锚点碰巧停在哪天」。`selectedKey` 是
  // `YYYY-MM-DD` 本地日期 key（`dayKey()`/`calendarDays()` 那一套口径，见
  // calendar.ts），本地分量构造成 Date，不走 `new Date(selectedKey)`
  // （那是 UTC 解析，东八区会差一天，同一条教训见 onDropOnDay/onDropOnSlot
  // 的注释）。没有 selectedKey 时什么都不做，锚点照旧——不是每次切档都把
  // 锚点拉到 `now`，那样会覆盖用户刚翻的页。
  // **`days.some(...)` 这道守卫是关键**：只有「选中的那天此刻真的在屏幕上」
  // 才把锚点同步过去。少了它，一个已经被翻页翻走、下面那份当天列表早就不
  // 渲染了的陈旧 selectedKey，会在下一次切档时把用户刚翻的页原样撤销：
  // 月视图选 8/25 → 点「下一页」到 9 月（列表按第 190 行那道派生守卫正确地
  // 藏了起来，但 selectedKey 本身还在）→ 点「周」，标题跳回 8 月 25 日那一周。
  // 三条路（上一页/下一页、今天、切档）都汇进这一个函数，守卫放在这里一次
  // 覆盖全部——`onToday` 那边曾经单独补过一句 `setSelectedKey(null)` 来治
  // 「点完今天再切档又跳回去」，那只是这同一个 bug 在其中一条路上的症状，
  // 补在调用方等于放着另外两条不管。
  const handleModeChange = (m: CalMode) => {
    setMode(m);
    if (activeDay) {
      const [y, mo, d] = activeDay.split('-').map(Number);
      setAnchor(new Date(y, mo - 1, d));
    }
  };

  // 月格/周格是只读展示，不需要感知「正在编辑」——真正会因为并发改写而需要
  // 保命的卡片只出现在下面的当天列表，那是一个真正的 TaskGrid，自己履行
  // sections(editing) 契约，见下面。
  const days = calendarDays(tasks, anchor, mode, {
    ...prefs,
    weekStart,
    // 开关关着时传空数组，不是传全部让下层去判——`calendarDays` 那一层只认
    // 「给了就显示」，一个数据一个开关两处表达同一件事迟早对不上，见那边
    // CalendarOpts.countdowns 的注释。
    countdowns: prefs.showCountdowns ? countdowns : undefined,
  });

  const activeDay = selectedKey && days.some((d) => d.key === selectedKey) ? selectedKey : null;
  // 当天列表卸载时由日历清掉选中，列表在场时由 TaskGrid 同步范围。
  useVisibleSelection(wiring.selection, wiring.onSelectionChange, activeDay === null ? [] : undefined);

  // 月格换日保留原钟点，时间段和提醒随任务一起移动。
  const onDropOnDay = (taskId: string, key: string) => {
    const t = tasks.find((x) => x.id === taskId);
    const old = t ? calendarAnchor(t) : null;
    if (!t || !old) return;
    const [y, m, d] = key.split('-').map(Number);
    const at = new Date(y, m - 1, d, old.getHours(), old.getMinutes(), old.getSeconds(), old.getMilliseconds());
    onPatch(taskId, shiftTimesPatch(t, at.getTime() - old.getTime()));
  };

  // 周/日视图以目标格的时刻为锚点。把时间段拖到全天带会丢失起止时刻。
  const onDropOnSlot = (taskId: string, key: string, hour: number | 'allday') => {
    const [y, m, d] = key.split('-').map(Number);
    const t = tasks.find((x) => x.id === taskId);
    if (!t || (hour === 'allday' && hasTimeBlock(t))) return;
    const at = hour === 'allday' ? new Date(y, m - 1, d) : new Date(y, m - 1, d, hour);
    const old = calendarAnchor(t);
    onPatch(taskId, old ? shiftTimesPatch(t, at.getTime() - old.getTime()) : { due: at.toISOString() });
  };

  /**
   * 从「安排任务」那一栏拖进来一条**没有日期**的任务，给它排上时间。
   *
   * **跟 `onDropOnDay` 不共用**：那一个保留原来的时刻（它处理的是「已经排好
   * 的，换一天」），而拖进来的这条压根没有原来的时刻。也跟 `onDropOnSlot`
   * 不共用：那一个只在周/日视图有，而这条路三档都要走。
   *
   * 落成什么时刻：
   * - 全天（月格、周/日的全天带）→ **那天零点**。这个应用没有独立的 `allDay`
   *   字段，「本地时分秒毫秒全为 0」就是它表达全天的方式（`calendar.ts` 的
   *   `isAllDay`），跟 `onDropOnSlot` 拖到全天带算出来的完全一致。
   * - 落在某个小时格 → 就是那个时刻，分秒毫秒归零。理由同 `onDropOnSlot`：
   *   拖到哪个格子就该落在哪个时刻，多出来的秒是噪音。
   *
   * `new Date(y, m-1, d, h, min)` 走本地墙钟，不碰 `toISOString().slice(0,10)`
   * 那条在东八区会差一天的路——跟这个文件里另外两个落点函数同一条教训。
   */
  const onScheduleTo = (taskId: string, at: Date, allDay: boolean) => {
    if (Number.isNaN(at.getTime())) return;
    // **有时间段的按时间段整体挪，不写 `due`。** 正常情况下这一栏里不会有这种任务
    // （`unscheduled` 已经把 `hasTimeBlock` 的排掉了，理由在那个函数的注释里），
    // 这一支是防线：少了它，一条有时间段的任务被拖进来时**看起来毫无反应**——
    // 只写 `due` 而锚点仍是 `startAt`，事件一动不动，任务却悄悄多了个没人要的
    // 截止日期。同一个文件上面的 `onDropOnSlot` 早就这么分了，这里跟它对齐。
    const t = tasks.find((x) => x.id === taskId);
    if (t && hasTimeBlock(t)) {
      const start = allDay
        ? new Date(at.getFullYear(), at.getMonth(), at.getDate())
        : new Date(at.getFullYear(), at.getMonth(), at.getDate(), at.getHours(), at.getMinutes());
      onPatch(taskId, shiftTimesPatch(t, start.getTime() - Date.parse(t.startAt as string)));
      return;
    }
    const due = allDay
      ? new Date(at.getFullYear(), at.getMonth(), at.getDate())
      : new Date(at.getFullYear(), at.getMonth(), at.getDate(), at.getHours(), at.getMinutes());
    onPatch(taskId, { due: due.toISOString() });
  };

  /**
   * 把「安排任务」那一栏里的每一行变成 FullCalendar 认的**外部可拖元素**。
   *
   * `Draggable` 要的是「一个容器 + 一个 itemSelector」，它自己在容器上做事件
   * 委托——所以行怎么渲染、有多少行、换没换分组轴，这里都不用管，`SchedulePanel`
   * 那边也不用认识日历。
   *
   * **`eventData` 返回 `{ create: false }`** 是关键：不加的话 FullCalendar 会
   * 在落点上**自己造一个事件**塞进去，而这个日历的事件全部是从 `days` 算出来
   * 的（唯一数据源），凭空多出来的那一个下一次重渲染就没了——屏幕上是「拖进
   * 去、闪一下、消失」。`create: false` 让它只报 `drop`（落在哪儿），事件由
   * 数据写回之后正常长出来。
   *
   * 每次这一栏开合都要重建：`Draggable` 在构造时绑住那个容器 DOM 节点，
   * 栏收起来时节点没了，`destroy()` 必须跟着调用，不然监听器留在文档上。
   */
  /**
   * **反过来那一半：把日历上的一条任务拖回「安排任务」栏 = 取消它的日期。**
   *
   * 拖进去（栏 → 日历）走的是上面那个 `Draggable` + FullCalendar 的 `drop`；
   * 拖出来（日历 → 栏）没有对应的协议可用——落点在 FullCalendar 的盒子外面，
   * 它认不出来，只会把事件弹回原处，能抓到的只有 `eventDragStop` 那一拍的
   * 指针坐标。所以命中判断在这里做：这一栏的 DOM 在这儿，日历没有立场认识它。
   *
   * `dragging` 是「正在拖一条日历上的任务」，`over` 是「指针此刻在这一栏
   * 上」。两个都要：只有 `over` 的话，这一栏在没人拖东西的时候也会因为鼠标
   * 划过而亮起来；只有 `dragging` 的话，拖到一半没有「松手就落这儿」的回答。
   *
   * 落地那一步走 `reschedulePatch(t, 'clear')`——**跟菜单里那条「去掉截止
   * 时间」是同一个函数**，不是在这儿另写一份 `{ due: null }`。同一件事有两条
   * 路的时候，写两份就是等着它们哪天分叉：那边将来要是决定「清日期时把提醒
   * 也清掉」，这边不会自己跟上。（清日期**不连提醒一起清**这个决定本身写在
   * `reschedule.ts` 里，理由也在那儿。）
   */
  const [dragging, setDragging] = useState(false);
  const [over, setOver] = useState(false);
  const schedRef = useRef<HTMLDivElement | null>(null);
  const canSchedule = mode === 'day' || mode === 'week' || mode === 'month';
  const showSchedule = canSchedule && prefs.showSchedule;

  const onEventDrag = (phase: 'start' | 'stop', taskId: string, at: { x: number; y: number }) => {
    if (phase === 'start') {
      setDragging(true);
      return;
    }
    setDragging(false);
    setOver(false);
    // 落在日历里的那些拖动同样会走到这儿，`insideEl` 为假，什么都不做——
    // 改期是 `eventDrop` 那条路的事。
    if (!insideEl(schedRef.current, at.x, at.y)) return;
    const t = tasks.find((x) => x.id === taskId);
    if (t) onPatch(taskId, reschedulePatch(t, 'clear', now));
  };

  // 拖动过程中跟着指针更新「现在悬在栏上没有」。FullCalendar 拖拽时不会持续
  // 报位置，只好自己在文档上听一路——只在拖的这段时间挂着，松手就摘掉。
  //
  // **听 `mousemove`/`touchmove`，不是 `pointermove`**：FullCalendar 自己的拖拽
  // 引擎就是靠这两个驱动的，跟着它听才保证「它认为在拖」和「我们看到的位置」
  // 是同一串事件。（`pointermove` 那一版在 jsdom 里直接失灵——那儿的
  // `fireEvent.mouseMove` 不派生指针事件，而真浏览器里两个都有，于是这个洞
  // 只在测试里露得出来。）
  useEffect(() => {
    if (!dragging) return;
    const h = (e: MouseEvent | TouchEvent) => {
      const p = pointerXY(e);
      setOver(insideEl(schedRef.current, p.x, p.y));
    };
    document.addEventListener('mousemove', h);
    document.addEventListener('touchmove', h);
    return () => {
      document.removeEventListener('mousemove', h);
      document.removeEventListener('touchmove', h);
    };
  }, [dragging]);
  useEffect(() => {
    const el = schedRef.current;
    if (!el) return;
    const d = new Draggable(el, {
      itemSelector: '.ink-sched-item',
      eventData: () => ({ create: false }),
    });
    return () => d.destroy();
  }, [showSchedule]);

  // 各档里正文是哪个组件：月是 CalendarGrid 自己的 42 格网格（不用 children，
  // 见 CalendarGrid.tsx 的注释），周/日公用同一个 CalendarFull（task-6：
  // 手写的 CalendarHours 退役，周/日换成 FullCalendar 的 timeGridWeek/
  // timeGridDay——它自己按 `days.length` 认列数，不认 `CalMode`，见
  // CalendarFull.tsx 顶部注释）。逐档列出、不写两路三元，最后一支交给
  // assertExhaustiveMode——新增一档漏改这里会直接编译不过，见 calendar.ts
  // 里这个函数的文档注释。「周/日点小时格该干什么」这里选的是：跟月格点
  // 某一天一致，点表头/全天带/小时格/「+N」都选中那一天（`CalendarFull` 的
  // `onSelectDay`）——跟 `CalendarGrid` 的 `onSelectDay` 是同一个 setter，
  // 当天列表不用关心是从哪个视图选出来的。
  let calendarBody: ReactNode = null;
  if (mode === 'month') {
    calendarBody = null;
  } else if (mode === 'week' || mode === 'day') {
    calendarBody = (
      <CalendarFull
        days={days}
        anchor={anchor}
        now={now}
        selectedKey={activeDay}
        onSelectDay={setSelectedKey}
        // 点格子里的任务 → 打开右边那一栏。跟当天列表、日程视图走同一个回调
        // （`wiring.onOpenDetail`），所以「在哪儿点开的」不影响打开的是同一个
        // 东西。
        onOpenTask={wiring.onOpenDetail}
        onDropOnSlot={onDropOnSlot}
        onSlotCompose={(key, hour) => setSlotAt({ key, hour })}
        onScheduleTo={onScheduleTo}
        onEventDrag={onEventDrag}
        allHours={prefs.showAllHours}
        weekStart={weekStart}
        showLunar={showLunar}
        showHolidays={showHolidays}
      />
    );
  } else if (mode === 'year') {
    // 年：十二个小月历，一天一格按忙闲上深浅。**不接任何拖拽**——一天只有
    // 十来个像素宽，落点按不准，落错了是一次真实的数据改动。
    calendarBody = (
      <CalendarYear
        days={days}
        anchor={anchor}
        now={now}
        selectedKey={activeDay}
        onSelectDay={setSelectedKey}
        weekStart={weekStart}
      />
    );
  } else if (mode === 'agenda') {
    // 日程：按天从上往下列，空的那些天不画。同样不接拖拽——这一档里「一天」
    // 是一个标题，不是一块有面积的落点。
    calendarBody = (
      <CalendarAgenda
        days={days}
        now={now}
        selectedKey={activeDay}
        onSelectDay={setSelectedKey}
        onOpen={wiring.onOpenDetail}
      />
    );
  } else {
    calendarBody = assertExhaustiveMode(mode);
  }

  /** 那排显示勾选。**画在导航行下面**，理由写在 CalendarGrid 的 `afterNav` 上。 */
  const prefsRow = (
    <>
      {/* 显示设置（仿滴答清单日历右上角「···」-「显示设置」里那几档）。
          直接摆出来、不收进一个菜单：收起来要多点两下才知道「原来重复任务能
          在日历上铺开」「原来那条安排任务栏在这儿」——这一排里每一个功能最大
          的问题本来就是没人知道它存在。原生 <label>+<input>，不套 antd
          Checkbox：那个的选中态直接读全局 colorPrimary（群青），而群青在这个
          界面里是配给制，只标 AI 产出，见 theme.ts 顶部 boardLocalTheme 的注释。 */}
        <div className="ink-cal-prefs" role="group" aria-label="日历显示设置">
          <label className="ink-cal-pref">
            <input
              type="checkbox"
              checked={prefs.showDone}
              onChange={(e) => onPrefs({ ...prefs, showDone: e.target.checked })}
            />
            显示已完成
          </label>
          <label className="ink-cal-pref">
            <input
              type="checkbox"
              checked={prefs.showFutureRepeats}
              onChange={(e) => onPrefs({ ...prefs, showFutureRepeats: e.target.checked })}
            />
            显示未来重复周期
          </label>
          <label className="ink-cal-pref">
            <input
              type="checkbox"
              checked={prefs.showCountdowns}
              onChange={(e) => onPrefs({ ...prefs, showCountdowns: e.target.checked })}
            />
            显示纪念日
          </label>
          <label className="ink-cal-pref">
            <input
              type="checkbox"
              checked={prefs.showFocus}
              onChange={(e) => onPrefs({ ...prefs, showFocus: e.target.checked })}
            />
            显示专注记录
          </label>
          <label className="ink-cal-pref">
            <input
              type="checkbox"
              checked={prefs.showCheckins}
              onChange={(e) => onPrefs({ ...prefs, showCheckins: e.target.checked })}
            />
            显示打卡
          </label>
          {/* 只在周/日视图给这一档：月/年/日程压根没有小时这个维度，摆在那儿
              是一个点了不知道会发生什么的开关。 */}
          {(mode === 'week' || mode === 'day') && (
            <label className="ink-cal-pref">
              <input
                type="checkbox"
                checked={prefs.showAllHours}
                onChange={(e) => onPrefs({ ...prefs, showAllHours: e.target.checked })}
              />
              显示全天 24 小时
            </label>
          )}
        </div>
    </>
  );

  return (
    // 日历本体和右边那条「安排任务」并排。**栏收起来时这一层还在**——一个
    // 只有一个孩子的 flex 容器不改变任何布局，而让它跟着开合出现/消失，等于
    // 每次开合都把整棵日历子树换一个父节点（React 会卸载重挂），FullCalendar
    // 那侧的滚动位置、当前翻到的页、正在编辑的当天列表全跟着重来一遍。
    <div className="ink-cal-shell">
      <div className="ink-cal-main">
      <CalendarGrid
        afterNav={prefsRow}
        days={days}
        mode={mode}
        anchor={anchor}
        now={now}
        selectedKey={activeDay}
        onSelectDay={setSelectedKey}
        // 点月格里的任务 → 打开右边那一栏，跟周/日视图和当天列表同一个回调。
        onOpenTask={wiring.onOpenDetail}
        onShift={(delta) => setAnchor((a) => shiftAnchor(a, mode, delta))}
        // **只挪锚点，不动选中。** 这里一度还跟着 `setSelectedKey(null)`，用来治
        // 「点完今天再切档，标题又跳回选中那天」——但那是 `handleModeChange` 无条件
        // 信任 selectedKey 造成的，三条路（翻页/今天/切档）都会犯，补在这一个调用方
        // 等于放着「上一页」「下一页」那两条不管。守卫已经移进 `handleModeChange`
        // 本身（见那边的注释），这里就不需要了。
        //
        // 去掉它还顺带修掉一个更贵的副作用：下面那份当天列表是
        // `{selectedKey && …}` 条件渲染的，清掉 selectedKey 会把整棵 `TaskGrid`
        // 卸载，连带 `editingIds`（TaskGrid 本地）和正在编辑的 `draft`（TaskCard
        // 本地）一起没掉——已经在当月、点一下「今天」屏幕上什么都不该变，却把
        // 没保存的编辑悄悄丢了。「回到今天」说的是把视图带回今天，不是清空你的选择。
        onToday={() => setAnchor(now)}
        onModeChange={handleModeChange}
        onDropOnDay={onDropOnDay}
        onScheduleTo={onScheduleTo}
        onEventDrag={onEventDrag}
        weekStart={weekStart}
        showLunar={showLunar}
        showHolidays={showHolidays}
        schedule={canSchedule ? {
          open: showSchedule,
          onToggle: () => onPrefs({ ...prefs, showSchedule: !prefs.showSchedule }),
        } : undefined}
      >
        {calendarBody}
      </CalendarGrid>
      {/* 派生守卫（修复轮 1 · C-1 附带的 M-4）：selectedKey 不在当前这批
          days 里就不渲染列表——不是加一份 state 去同步「选中的那天翻页翻走了
          就清空 selectedKey」，`days` 本来就是这一刻权威的可见范围，每次
          渲染直接查一遍最省事，也不会有 state 没同步好的时间差。实测过的
          场景：月视图选中 8/19 → 切日视图 → 点下一页，标题变成 8/20，之前
          下面的列表还留着 8/19 的内容——月视图翻页时这也发生，只是月视图
          一页 42 天，选中的日子多半还在页里，不容易注意到；日视图一页只有
          一天，这种「屏幕上找不到列表说的是哪天」的错位立刻就扎眼。 */}
      {activeDay && (
        <TaskGrid
          {...wiring}
          // 固定行档，不读全局可切的 `density` state——task-3-brief 要点①。
          // 当天列表的意义是「这天有几件事，一眼扫过去」，行档比卡片更适合
          // 这个目的，没有理由让用户切回卡片，见 App.tsx DENSITY_VIEWS 上面
          // 那段注释。跨列拖拽这里用不上（日历的拖拽是月格→当天列表这个
          // 方向，`CalendarGrid.tsx` 自己接的，不经过 `TaskGrid` 的
          // `onDropTo`），`density="row"` 只影响这份当天列表怎么渲染每一行。
          density="row"
          // 正在编辑的卡留下：这张卡的 due 要是被另一个客户端并发改到了别的
          // 日子，筛选重算不该把编辑框连带草稿一起从当天列表里摘掉——跟
          // App.tsx 'search' 视图的 sections 同一个写法。
          sections={(editing) => [{
            key: activeDay,
            title: dayLabel(activeDay),
            tasks: tasks.filter((t) => editing.has(t.id) || anchorDayKey(t) === activeDay),
          }]}
          empty="这天还空着。下面那颗「在这天新建」可以直接往这天加一条。"
        />
      )}

      {/* 「在这天新建」（仿滴答清单：在日历上点一天就能往那天加一条）。
          在这之前，日历上看出「周四空着」之后想往那天加一件事，得离开日历、
          离开日历去加一行任务、再自己把日期挑成周四——而那个日期你刚刚就是在
          日历上点出来的。
          **只是把日期带过去，不另开一个表单**：建任务这件事全应用只有一个
          入口（加任务那一行右端那颗 ⌄，以及 `C` 键／命令面板里那条），
          在这儿再摆一份输入框等于第二份表单，
          两份迟早在字段上长歪。 */}
      {activeDay && onComposeOn && (() => {
        // 刚点过某个小时格就报那个整点；只点了某天（月格、或者周视图的表头）
        // 还是走调用方那句「那天晚上」。按钮跟着改口，不然写着「在这天新建」、
        // 表单里冒出来一个 14:00，或者反过来。
        const hour = composeHour(slotAt, activeDay);
        return (
          <button
            type="button"
            className="ink-cal-compose"
            onClick={() => onComposeOn(activeDay, hour)}
          >{hour === undefined ? '在这天新建' : `在 ${hour}:00 新建`}</button>
        );
      })()}
      </div>

      {/* 「安排任务」——所有没日期的任务，拖到左边的格子上就排上时间。
          `schedRef` 挂在外面这层 div 上而不是 `SchedulePanel` 里面：
          `Draggable` 要的是一个**稳定的容器**做事件委托，而面板内部会因为
          换页签/收组整片重画。 */}
      {showSchedule && (
        <div
          className={`ink-cal-sched${dragging ? ' ink-cal-sched-drop' : ''}${over ? ' ink-cal-sched-over' : ''}`}
          ref={schedRef}
        >
          {/* 拖着一条日历上的任务时才出现的那一句。**不是常驻提示**：这一栏
              平时要回答的是「有哪些还没排期」，多一行说明会一直占着位置去
              解释一个此刻没人在做的动作。 */}
          {dragging && <p className="ink-cal-dropnote">松手后去掉截止，保留提醒</p>}
          <SchedulePanel
            tasks={tasks}
            lists={wiring.lists}
            now={now}
            onClose={() => onPrefs({ ...prefs, showSchedule: false })}
            onOpen={wiring.onOpenDetail}
            onSchedule={(id, date) => onScheduleTo(id, date, true)}
            onReorder={onReorder}
          />
        </div>
      )}
    </div>
  );
}

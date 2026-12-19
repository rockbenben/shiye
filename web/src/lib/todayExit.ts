import type { Reminder, Task } from '../types.js';
import { dayText, whenText } from './dueChip.js';
import { POSTPONE_MINUTES } from './reschedule.js';
import { asArray, isInTodayView } from './taskView.js';

/**
 * 在「今天」里把一条任务的时间挪走之后，屏幕上补的那一句回执。
 *
 * 补的是「卡片当场消失、一个字的解释都没有」：推迟 / 整条改期 / 去掉截止时间
 * 都会让这条任务从「今天」的谓词里掉出去（`isInTodayView` 按 `due`、`startAt`、
 * 提醒和跨天区间现算），下一帧它就没了——跟「删掉了」「点了没反应」长得一模
 * 一样。同类先例是 `TaskCard.tsx` 的「跳过本次」：那张卡也会从眼前消失，所以
 * 它点完说一句「跳过了，下次 X」。
 *
 * ## 什么时候说
 *
 * - **只在「今天」这个视图里**：别的视图当场就能看见卡片换到哪一列/哪一天，
 *   再说一句是在解释他自己刚做的动作。
 * - **只在真的要离开时**：`isInTodayView` 由真变假。改到明天、但今天还有一条
 *   提醒挂着的那条不算——它还在这一屏上。
 * - **完成 / 搁置 / 放弃不说**：那几档有自己的带「撤销」的回执（见
 *   `lib/undoStatus.ts` 与 `App.tsx` 的 `patchOne`），同一张卡上不叠两条。
 *
 * ## 怎么说
 *
 * 三档措辞不同，判据只看这次 patch 让时间字段变成了什么：
 *
 * - `due` 从有到无 → 「已去掉截止时间」；
 * - 主时间挪的正好是「推迟」那一颗的量（`POSTPONE_MINUTES`）→ 推迟档，报新
 *   时刻；
 * - 其余（改到明天/下周、日期选择器、日历拖拽）→ 改期档，只报日子。
 *
 * 两种时间说法都复用行档那颗到期 chip 的同一套函数（`whenText` / `dayText`），
 * 不另发明一种格式。
 *
 * 纯函数：`now` 由调用方传，跟 `reschedulePatch`、`undoPlan` 同一个形状。
 */
export function todayExitNote(
  prev: Task | undefined,
  patch: Partial<Task>,
  view: string,
  now: Date,
): string | null {
  if (view !== 'today' || !prev) return null;
  // 改状态那一档交给撤销提示，见上面「什么时候说」第三条。
  if (patch.status !== undefined) return null;
  // 不在「今天」里的任务不归这句话管：从详情面板改一条别的清单里的任务，
  // 卡片从来没有在这一屏上出现过，谈不上「它离开了今天」。
  if (!isInTodayView(prev, now)) return null;
  const next: Task = { ...prev, ...patch };
  if (isInTodayView(next, now)) return null;
  return noteFor(prev, next, now);
}

/** 三档共用的后半句「这条不在「今天」里了」——跟接受建议那条（`App.tsx` 的 `proposalWiring`）一字不差。 */
const SUFFIX = '——这条不在「今天」里了';

function noteFor(prev: Task, next: Task, now: Date): string | null {
  // ① 去掉截止时间：`due` 有 → 无。三档里唯一「没有新时刻」的那一档。
  if (prev.due !== null && next.due === null) return `已去掉截止时间${SUFFIX}`;

  const moved = movedTime(prev, next);
  // ② 推迟：整条往后挪的正好是「推迟 1 小时」那一颗的量（`postponePatch` 只
  // 做这一件事，见 lib/reschedule.ts）。报新时刻，跟「跳过了，下次 X」同一档
  // 细度——那一刻才是他接下来要看的。
  if (moved && moved.to - moved.from === POSTPONE_MINUTES * 60_000) {
    return `已推迟到${whenText(moved.iso, now)}${SUFFIX}`;
  }

  // ③ 改期：只报「去了哪一天」。改期换的是一天，不是一天里的某一刻——带钟点
  // 的 `whenText` 会把「原来几点还是几点」这条细节说得比动作本身还响。
  const iso = next.due ?? next.startAt ?? asArray<Reminder>(next.reminders)[0]?.at ?? moved?.iso ?? null;
  const at = iso === null ? NaN : Date.parse(iso);
  if (Number.isNaN(at)) return null;
  return `已改到${dayText(new Date(at), now)}${SUFFIX}`;
}

interface MovedTime {
  from: number;
  to: number;
  /** 挪完之后落在哪（ISO）——推迟档报的就是它。 */
  iso: string;
}

/**
 * 这次 patch 把哪个时间字段挪了、从哪挪到哪。按判据顺序取第一对：
 * `due` → `startAt` → 第一条提醒。改动前后一样（或有一端没有、解析不了）的
 * 那一对跳过——「给一条本来没有日期的任务补上 due」就是这种情况，它没有
 * 「挪」可言，交给上面 ③ 用新值报日子。
 */
function movedTime(prev: Task, next: Task): MovedTime | null {
  const pair = (a: string | null | undefined, b: string | null | undefined): MovedTime | null => {
    if (!a || !b) return null;
    const from = Date.parse(a);
    const to = Date.parse(b);
    if (Number.isNaN(from) || Number.isNaN(to) || from === to) return null;
    return { from, to, iso: b };
  };
  return pair(prev.due, next.due)
    ?? pair(prev.startAt, next.startAt)
    ?? pair(asArray<Reminder>(prev.reminders)[0]?.at, asArray<Reminder>(next.reminders)[0]?.at);
}

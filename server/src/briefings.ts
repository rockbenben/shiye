import { join } from 'node:path';
import { isTaskOverdue, parseHhmm, summaryTasks } from './dailySummary.js';
import { localDay } from './dateOnly.js';
import { readAll, readOne, syncAll, writeOne } from './entityStore.js';
import { readIdeaReviews } from './ideaReview.js';
import type { Briefing, BriefingItem, Task } from './model.js';
import { dataDir, readInbox, readTasks } from './store.js';
import { isSettled } from './task.js';

const directory = () => join(dataDir(), 'briefings');

function dayOffset(date: Date, offset: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset);
}

export const readBriefing = (id: string) => readOne<Briefing>(directory(), id);
export const saveBriefing = (briefing: Briefing) => writeOne(directory(), briefing);
export const replaceBriefings = (briefings: Briefing[]) => syncAll(directory(), briefings);
export const readBriefings = () => readAll<Briefing>(directory())
  .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

const taskItem = (t: Task, detail?: string): BriefingItem =>
  ({ text: t.title, taskId: t.id, ...(detail ? { detail } : {}) });

const hasArrived = (time: string | null, today: string): boolean => {
  const ms = time ? Date.parse(time) : NaN;
  return Number.isFinite(ms) && localDay(new Date(ms)) <= today;
};

function actionable(task: Task, tasks: ReadonlyMap<string, Task>, today: string): boolean {
  const seen = new Set<string>();
  let current: Task | undefined = task;
  while (current && !seen.has(current.id)) {
    if (isSettled(current.status) || current.waitingFor || (current.startAt && !hasArrived(current.startAt, today))) return false;
    seen.add(current.id);
    current = current.parentId ? tasks.get(current.parentId) : undefined;
  }
  return !current;
}

function dueTime(task: Task): number {
  const ms = task.due ? Date.parse(task.due) : NaN;
  return Number.isFinite(ms) ? ms : Infinity;
}

export function buildDailyBriefing(tasks: Task[], now: Date, recent: ReadonlySet<string>) {
  const today = localDay(now);
  const onToday = summaryTasks(tasks, now);
  const must = onToday.filter((t) => hasArrived(t.due, today) || t.reminders.some((r) => hasArrived(r.at, today)));
  const mustIds = new Set(must.map((t) => t.id));
  const todayIds = new Set(onToday.map((t) => t.id));
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const deadlineSoon = dayOffset(now, 4).getTime();
  const candidates = tasks.filter((t) => !mustIds.has(t.id) && (!recent.has(t.id) || todayIds.has(t.id))
    && (!t.plannedOn || t.plannedOn <= today)
    && actionable(t, byId, today));
  const undated = (t: Task) => !t.due && !t.startAt && !t.plannedOn && !t.reminders.length && !t.repeat;
  const staleBefore = dayOffset(now, -14).getTime();
  const isStale = (t: Task) => undated(t) && Date.parse(t.updatedAt) < staleBefore;
  const stale = candidates.filter(isStale)
    .sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt))[0];

  const soon = (t: Task) => dueTime(t) < deadlineSoon;
  const priority = candidates.filter((t) => !isStale(t)
    && (todayIds.has(t.id) || t.priority > 0 || soon(t) || t.status === 'doing' || undated(t)))
    .sort((a, b) => Number(todayIds.has(b.id)) - Number(todayIds.has(a.id))
      || b.priority - a.priority
      || dueTime(a) - dueTime(b)
      || Number(b.status === 'doing') - Number(a.status === 'doing')
      || Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, stale ? 2 : 3)
    .map((t) => taskItem(t, t.plannedOn === today ? '计划今天做'
      : todayIds.has(t.id) ? '今天开始或处于执行期'
      : soon(t) ? '未来三天内截止'
      : t.priority > 0 ? '已标为优先'
      : t.status === 'doing' ? '可以继续推进' : '还未安排日期'));
  if (stale) priority.push(taskItem(stale, '长期没有更新，可以重看下一步'));

  const report: Briefing = {
    id: 'daily-' + today, kind: 'daily', from: today, through: today, createdAt: now.toISOString(),
    sections: [{ title: '今天必须处理', items: must.map((t) => taskItem(t)) }, { title: '建议优先做', items: priority }],
  };
  return { report, mustTasks: must };
}

export function recentSuggestions(now: Date): ReadonlySet<string> {
  const ids = new Set<string>();
  for (let days = 1; days <= 7; days++) {
    const report = readBriefing('daily-' + localDay(dayOffset(now, -days)));
    for (const item of report?.sections[1]?.items ?? []) if (item.taskId) ids.add(item.taskId);
  }
  return ids;
}

/** 周一到点后结算上一个完整的本地自然周。 */
export function weeklyPeriod(now: Date, at: unknown) {
  const time = parseHhmm(at);
  if (!time) return null;
  const monday = dayOffset(now, -((now.getDay() + 6) % 7));
  const ready = new Date(monday);
  ready.setHours(time.h, time.m);
  if (now < ready) return null;
  return { start: dayOffset(monday, -7), end: monday, through: dayOffset(monday, -1) };
}

export function buildWeeklyBriefing(period: NonNullable<ReturnType<typeof weeklyPeriod>>, now: Date): Briefing {
  const { start, end, through } = period;
  const from = localDay(start);
  const within = (value: string | null) => {
    const ms = value ? Date.parse(value) : NaN;
    return ms >= start.getTime() && ms < end.getTime();
  };
  const tasks = readTasks();
  const completed = tasks.filter((t) => t.status === 'done' && within(t.completedAt))
    .sort((a, b) => (b.completedAt ?? '').localeCompare(a.completedAt ?? ''));
  const quietBefore = dayOffset(now, -7).getTime();
  const stalled = tasks.filter((t) => !isSettled(t.status)
    && (!t.startAt || Date.parse(t.startAt) <= now.getTime())
    && (isTaskOverdue(t, now) || t.postponeCount >= 2
      || ((t.waitingFor || t.status === 'doing') && Date.parse(t.updatedAt) < quietBefore)));
  const records = readInbox();
  const byId = new Map(records.map((r) => [r.id, r]));
  const ideaIds = new Set<string>();
  const ideas: BriefingItem[] = [];
  for (const report of readIdeaReviews()) {
    for (const observation of report.observations) {
      const recordIds = observation.recordIds.filter((id) => byId.has(id));
      if (!recordIds.length || recordIds.some((id) => ideaIds.has(id))) continue;
      if (!within(report.createdAt) && !recordIds.some((id) => within(byId.get(id)!.createdAt))) continue;
      for (const id of recordIds) ideaIds.add(id);
      ideas.push({ text: observation.text, recordIds });
      if (ideas.length >= 3) break;
    }
    if (ideas.length >= 3) break;
  }
  const notes = records.filter((r) => r.processed && !r.taskIds.length && within(r.createdAt) && !ideaIds.has(r.id))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  for (const record of notes.slice(0, 3 - ideas.length)) {
    const text = (record.originalText ?? record.text).trim().replace(/\s+/g, ' ');
    ideas.push({ text: text.length > 120 ? text.slice(0, 120) + '…' : text, recordIds: [record.id] });
  }
  return {
    id: 'weekly-' + from, kind: 'weekly', from, through: localDay(through), createdAt: now.toISOString(),
    sections: [
      { title: '上周完成', items: completed.map((t) => taskItem(t)) },
      { title: '当前卡住', items: stalled.map((t) => taskItem(t, t.waitingFor ? '在等 ' + t.waitingFor
        : isTaskOverdue(t, now) ? '已过期' : t.postponeCount >= 2 ? '反复改期' : '进行中超过一周未更新')) },
      { title: '值得重看的想法', items: ideas },
    ],
  };
}

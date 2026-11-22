import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, normalize, parse } from 'node:path';
import { localDay, parseHhmm } from './dailySummary.js';
import { deviceConfigPath, readJson, writeAtomic } from './store.js';
import { WORKLOG_PERIODS, type WorklogConfig, type WorklogPeriod, type WorklogReport, type WorklogState } from './worklogTypes.js';

const statePath = () => join(dirname(deviceConfigPath()), `${parse(deviceConfigPath()).name}.worklog.json`);
export const readWorklog = () => readJson<WorklogState>(statePath(), {
  config: { source: '', schedule: { day: '', week: '', month: '' } }, scheduled: {},
});

function expandHome(source: string): string {
  const home = process.env.USERPROFILE || homedir();
  return source.replace(/^(?:~|%USERPROFILE%)(?=$|[/\\])/i, () => home);
}

export function archivePath(source: string): string {
  if (!source) return join(expandHome('~'), '.repo-radar', 'archive');
  const path = normalize(expandHome(source));
  return /\.json$/i.test(path) ? join(dirname(path), 'archive') : path;
}

export function validateWorklogConfig(input: unknown): WorklogConfig | null {
  const body = input as Partial<WorklogConfig> | null;
  if (typeof body?.source !== 'string' || !body.schedule) return null;
  const source = body.source.trim();
  if (source.includes('\0') || (source && !isAbsolute(expandHome(source)))) return null;
  const { day, week, month } = body.schedule;
  if (![day, week, month].every((time) => typeof time === 'string' && (time === '' || parseHhmm(time)))) return null;
  return { source, schedule: { day: day.trim(), week: week.trim(), month: month.trim() } };
}

export function saveWorklogConfig(config: WorklogConfig): WorklogState {
  const current = readWorklog();
  const scheduled = archivePath(current.config.source) === archivePath(config.source) ? current.scheduled : {};
  const next = { config, scheduled };
  writeAtomic(statePath(), next);
  return next;
}

const dateLabel = (d: Date) => d.toISOString().slice(0, 10);
const dateAt = (label: string) => new Date(`${label}T00:00:00Z`);

export function isWorklogDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) return false;
  const day = dateAt(value);
  return Number.isFinite(day.getTime()) && dateLabel(day) === value;
}

function shiftDay(date: Date, days: number): Date {
  const shifted = new Date(date);
  shifted.setUTCDate(shifted.getUTCDate() + days);
  return shifted;
}

// 日期标签已来自本地日历。用 UTC 做纯日历运算，避免夏令时的长短日影响周/月边界。
function rangeFor(period: WorklogPeriod, date: string): [Date, Date] {
  const start = dateAt(date);
  if (period === 'day') return [start, start];
  if (period === 'week') {
    const monday = shiftDay(start, -((start.getUTCDay() + 6) % 7));
    return [monday, shiftDay(monday, 6)];
  }
  start.setUTCDate(1);
  const nextMonth = new Date(start);
  nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
  return [start, shiftDay(nextMonth, -1)];
}

function isArchiveCommit(value: unknown): value is {
  repoId: string; repoName: string; repoDir: string; hash: string; subject: string;
} {
  if (!value || typeof value !== 'object') return false;
  const commit = value as Record<string, unknown>;
  return ['repoId', 'repoName', 'repoDir', 'hash', 'subject'].every((key) => typeof commit[key] === 'string')
    && Boolean(commit.repoId && commit.hash);
}

export async function analyzeWorklog(
  source: string, period: WorklogPeriod, date: string, today: string, now = new Date(),
): Promise<WorklogReport> {
  const [start, end] = rangeFor(period, date);
  const since = dateLabel(start);
  const until = dateLabel(end) > today ? today : dateLabel(end);
  const days: WorklogReport['days'] = [];
  const projects = new Map<string, WorklogReport['projects'][number]>();
  const root = archivePath(source);
  for (let day = start; dateLabel(day) <= until; day = shiftDay(day, 1)) {
    const date = dateLabel(day);
    const daily = { date, status: 'available' as WorklogReport['days'][number]['status'], count: 0, failed: [] as string[] };
    days.push(daily);
    try {
      const raw = await readFile(join(root, date.slice(0, 4), date.slice(5, 7), `${date}.json`));
      const archive = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
      const commits: unknown = archive?.commits;
      const failed: unknown = archive?.failed ?? [];
      if (!Array.isArray(commits) || !commits.every(isArchiveCommit) ||
          !Array.isArray(failed) || !failed.every((project) => typeof project === 'string') ||
          (archive.since !== undefined && archive.since !== date) ||
          (archive.until !== undefined && archive.until !== date)) {
        daily.status = 'invalid';
        continue;
      }
      daily.failed = failed;
      daily.count = commits.length;
      for (const commit of commits) {
        const project = projects.get(commit.repoId) ?? { id: commit.repoId, name: '', directory: '', commits: [] };
        project.name = commit.repoName;
        project.directory = commit.repoDir;
        project.commits.push({ date, hash: commit.hash, subject: commit.subject });
        projects.set(project.id, project);
      }
    } catch (error) {
      daily.status = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'invalid';
    }
  }
  return {
    since, until, generatedAt: now.toISOString(), days,
    projects: [...projects.values()].sort((a, b) => b.commits.length - a.commits.length || a.name.localeCompare(b.name)),
  };
}

let running = false;
export async function runWorklogSchedule(now = new Date()): Promise<void> {
  if (running) return;
  running = true;
  try {
    const { config, scheduled } = readWorklog();
    const today = localDay(now);
    const minute = now.getHours() * 60 + now.getMinutes();
    for (const period of WORKLOG_PERIODS) {
      const time = parseHhmm(config.schedule[period]);
      if (!time || minute < time.h * 60 + time.m) continue;
      const [start] = rangeFor(period, today);
      const previousDay = dateLabel(shiftDay(start, -1));
      if ((scheduled[period]?.until ?? '') >= previousDay) continue;
      const report = await analyzeWorklog(config.source, period, previousDay, today, now);
      const current = readWorklog();
      if (archivePath(current.config.source) !== archivePath(config.source) ||
          current.config.schedule[period] !== config.schedule[period]) continue;
      current.scheduled[period] = report;
      writeAtomic(statePath(), current);
    }
  } finally {
    running = false;
  }
}

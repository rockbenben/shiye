export const WORKLOG_PERIODS = ['day', 'week', 'month'] as const;
export type WorklogPeriod = typeof WORKLOG_PERIODS[number];

export interface WorklogConfig {
  source: string;
  schedule: Record<WorklogPeriod, string>;
}

export interface WorklogReport {
  since: string;
  until: string;
  generatedAt: string;
  days: Array<{
    date: string;
    status: 'available' | 'missing' | 'invalid';
    count: number;
    failed: string[];
  }>;
  projects: Array<{
    id: string;
    name: string;
    directory: string;
    commits: Array<{ date: string; hash: string; subject: string }>;
  }>;
}

export interface WorklogState {
  config: WorklogConfig;
  scheduled: Partial<Record<WorklogPeriod, WorklogReport>>;
}

export interface WorklogView extends WorklogState {
  today: string;
  timeZone: string;
}

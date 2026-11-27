import type { Bus } from './events.js';
import { emitAgentStatus, type createAgentRunner } from './expand.js';
import { readInbox, readSettings } from './store.js';

type ExpandRunner = Pick<ReturnType<typeof createAgentRunner>, 'start' | 'isRunning' | 'setOnSettled'>;

const RETRY_AFTER_MS = [60_000, 5 * 60_000];
const delayMs = (seconds: number): number =>
  (Number.isFinite(seconds) ? Math.min(3600, Math.max(10, seconds)) : 60) * 1000;

export interface AutoExpand {
  forget: (inboxId: string) => void;
  clearAll: () => void;
  skip: () => void;
  dispose: () => void;
}

export function createAutoExpand(bus: Bus | undefined, runner: ExpandRunner): AutoExpand {
  const attempted = new Set<string>();
  const retryCounts = new Map<string, number>();
  const retryAt = new Map<string, number>();
  let active: string[] = [];
  let timer: NodeJS.Timeout | null = null;
  let scheduledSince: number | null = null;
  let disposed = false;

  function cancel(hide: boolean): void {
    if (timer) clearTimeout(timer);
    const wasScheduled = timer !== null;
    timer = null;
    scheduledSince = null;
    if (hide && wasScheduled) emitAgentStatus(bus, { state: 'idle' });
  }

  function fire(initialAt: number): void {
    timer = null;
    try {
      const now = Date.now();
      if (!readSettings().autoExpand || runner.isRunning()) {
        evaluate(false);
        return;
      }
      active = readInbox().filter((item) => !item.processed
        && (attempted.has(item.id) ? (retryAt.get(item.id) ?? Infinity) <= now : initialAt <= now))
        .map((item) => item.id);
      if (initialAt <= now) scheduledSince = null;
      if (!active.length) {
        emitAgentStatus(bus, { state: 'idle' });
        evaluate(false);
        return;
      }
      for (const id of active) {
        attempted.add(id);
        retryAt.delete(id);
      }
      const result = runner.start('expand', undefined, new Set(active));
      if (!result.ok) {
        active = [];
        console.warn('[autoExpand] 无法启动自动拆解：', result.error);
        evaluate(false);
      }
    } catch (e) {
      active = [];
      console.warn('[autoExpand] 触发排期时出错：', (e as Error).message);
      emitAgentStatus(bus, { state: 'idle' });
    }
  }

  function evaluate(resetClock: boolean): void {
    if (!bus || disposed) return;
    try {
      const settings = readSettings();
      if (!settings.autoExpand || runner.isRunning()) {
        cancel(true);
        return;
      }

      const pending = new Set(readInbox().filter((x) => !x.processed).map((x) => x.id));
      for (const id of attempted) {
        if (!pending.has(id)) forget(id);
      }
      const newItems = [...pending].some((id) => !attempted.has(id));
      if (!newItems) scheduledSince = null;
      else if (resetClock || scheduledSince === null) scheduledSince = Date.now();

      const initialAt = scheduledSince === null ? Infinity : scheduledSince + delayMs(settings.autoExpandDelaySec);
      let at = initialAt;
      for (const time of retryAt.values()) at = Math.min(at, time);
      if (!Number.isFinite(at)) {
        cancel(true);
        return;
      }

      if (timer) clearTimeout(timer);
      timer = setTimeout(() => fire(initialAt), Math.max(0, at - Date.now()));
      timer.unref?.();
      emitAgentStatus(bus, { state: 'scheduled', at: new Date(at).toISOString() });
    } catch (e) {
      console.warn('[autoExpand] 评估排期时出错：', (e as Error).message);
    }
  }

  function forget(id: string): void {
    attempted.delete(id);
    retryCounts.delete(id);
    retryAt.delete(id);
  }

  const off = bus?.subscribe((event, data) => {
    if (event === 'data-changed') {
      const file = (data as { file?: string } | null)?.file;
      if (file === 'inbox') evaluate(true);
      else if (file === 'settings') evaluate(false);
    }
    if (event === 'agent-status') {
      const state = (data as { state?: string } | null)?.state;
      if (state === 'running') cancel(false);
      // 等当前广播结束，保留失败事件的重放顺序。
      else if (state === 'ok' || state === 'failed' || state === 'skipped') queueMicrotask(() => evaluate(false));
    }
  });

  runner.setOnSettled((transient) => {
    if (transient) {
      for (const id of active) {
        if (!attempted.has(id)) continue;
        const count = retryCounts.get(id) ?? 0;
        const delay = RETRY_AFTER_MS[count];
        if (delay === undefined) continue;
        retryCounts.set(id, count + 1);
        retryAt.set(id, Date.now() + delay);
      }
    }
    active = [];
    evaluate(true);
  });

  evaluate(true);

  return {
    forget,
    clearAll: () => {
      attempted.clear();
      retryCounts.clear();
      retryAt.clear();
      active = [];
    },
    skip: () => cancel(true),
    dispose: () => {
      disposed = true;
      cancel(false);
      off?.();
      runner.setOnSettled(() => {});
    },
  };
}

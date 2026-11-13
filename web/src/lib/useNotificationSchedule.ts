import { useEffect, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { LocalNotifications } from '@capacitor/local-notifications';
import type { Task } from '../types.js';
import { rescheduleLocalNotifications } from './notifyNative.js';
import { planNotifications } from './notifyPlan.js';

export interface NotificationCoverage {
  count: number;
  through: string | null;
  overflow: number;
}

/** WebView 活着时，通知到达和回到前台会补排。进程被系统结束时没有 JS，不能承诺后台补排。 */
export function useNotificationSchedule(tasks: Task[], loaded: boolean, onError: (error: unknown) => void) {
  const [denied, setDenied] = useState(false);
  const [coverage, setCoverage] = useState<NotificationCoverage | null>(null);
  useEffect(() => {
    if (!loaded) return;
    let disposed = false;
    let generation = 0;
    const refill = () => {
      const current = ++generation;
      const now = new Date();
      void rescheduleLocalNotifications(tasks, now).then((result) => {
        if (disposed || current !== generation) return;
        setDenied(result === 'denied');
        if (result !== 'ok') { setCoverage(null); return; }
        const plan = planNotifications(tasks, now);
        setCoverage({ count: plan.planned.length, through: plan.planned.at(-1)?.at.toISOString() ?? null, overflow: plan.overflow });
      }).catch((error: unknown) => {
        if (disposed || current !== generation) return;
        setCoverage(null);
        onError(error);
      });
    };
    refill();
    // 浏览器和 Electron 不监听原生事件，也不增加重复通知渠道。
    if (!Capacitor.isNativePlatform()) return () => { disposed = true; };
    const visible = () => { if (document.visibilityState === 'visible') refill(); };
    document.addEventListener('visibilitychange', visible);
    // 不按时钟盲目取消旧闹钟：不精确权限下尚未投递的通知可能已过预定时间。
    const listener = LocalNotifications.addListener('localNotificationReceived', refill);
    void listener.catch((error: unknown) => { if (!disposed) onError(error); });
    return () => {
      disposed = true;
      document.removeEventListener('visibilitychange', visible);
      void listener.then((handle) => handle.remove()).catch(() => undefined);
    };
  }, [tasks, loaded, onError]);
  return { denied, coverage };
}

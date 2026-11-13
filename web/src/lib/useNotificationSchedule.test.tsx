import { act, renderHook, waitFor, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Capacitor } from '@capacitor/core';
import { LocalNotifications } from '@capacitor/local-notifications';
import { rescheduleLocalNotifications } from './notifyNative.js';
import { useNotificationSchedule } from './useNotificationSchedule.js';
import type { Task } from '../types.js';

vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: vi.fn(() => true) } }));
vi.mock('@capacitor/local-notifications', () => ({ LocalNotifications: { addListener: vi.fn() } }));
vi.mock('./notifyNative.js', () => ({ rescheduleLocalNotifications: vi.fn() }));
const error = vi.fn();
const remove = vi.fn(async () => {});
let received: () => void;
const start = new Date('2030-01-01T00:00:00Z');
const tasks = Array.from({ length: 33 }, (_, i) => ({
  id: String(i), title: String(i), status: 'todo', notes: '', due: null,
  reminders: [{ at: new Date(+start + (i + 1) * 60000).toISOString(), firedAt: null }],
} as Task));

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(Date, 'now').mockReturnValue(+start);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(start);
  vi.mocked(Capacitor.isNativePlatform).mockReturnValue(true);
  vi.mocked(rescheduleLocalNotifications).mockResolvedValue('ok');
  vi.mocked(LocalNotifications.addListener).mockImplementation((_name, callback) => {
    received = callback as () => void;
    return Promise.resolve({ remove });
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('useNotificationSchedule', () => {
  it('waits for initial task load and reports the 32-group window', async () => {
    const { result, rerender } = renderHook(({ loaded }) => useNotificationSchedule(tasks, loaded, error), { initialProps: { loaded: false } });
    expect(rescheduleLocalNotifications).not.toHaveBeenCalled();
    rerender({ loaded: true });
    await waitFor(() => expect(result.current.coverage).toEqual({ count: 32, overflow: 1, through: tasks[31].reminders[0].at }));
  });
  it('refills on delivery and foreground, not while hidden; removes listeners', async () => {
    const { result, unmount } = renderHook(() => useNotificationSchedule(tasks, true, error));
    await waitFor(() => expect(result.current.coverage?.overflow).toBe(1));
    act(() => { vi.setSystemTime(+start + 60000); received(); });
    await waitFor(() => expect(result.current.coverage).toEqual({ count: 32, overflow: 0, through: tasks[32].reminders[0].at }));
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(rescheduleLocalNotifications).toHaveBeenCalledTimes(2);
    visibility.mockReturnValue('visible');
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    await waitFor(() => expect(rescheduleLocalNotifications).toHaveBeenCalledTimes(3));
    unmount();
    await waitFor(() => expect(remove).toHaveBeenCalledOnce());
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(rescheduleLocalNotifications).toHaveBeenCalledTimes(3);
  });
  it('denied and failed schedules never claim successful coverage', async () => {
    vi.mocked(rescheduleLocalNotifications).mockResolvedValueOnce('denied');
    const { result } = renderHook(() => useNotificationSchedule(tasks, true, error));
    await waitFor(() => expect(result.current.denied).toBe(true));
    expect(result.current.coverage).toBeNull();
    vi.mocked(rescheduleLocalNotifications).mockRejectedValueOnce(new Error('schedule failed'));
    act(() => received());
    await waitFor(() => expect(error).toHaveBeenCalledOnce());
    expect(result.current.coverage).toBeNull();
  });
  it('removes a listener even when registration finishes after unmount', async () => {
    let registered!: (handle: { remove: typeof remove }) => void;
    vi.mocked(LocalNotifications.addListener).mockReturnValueOnce(new Promise(resolve => { registered = resolve; }));
    const { unmount } = renderHook(() => useNotificationSchedule(tasks, true, error));
    unmount();
    await act(async () => { registered({ remove }); });
    expect(remove).toHaveBeenCalledOnce();
    expect(error).not.toHaveBeenCalled();
  });
  it('task changes refresh coverage and ignore an old outstanding result', async () => {
    let finish!: (value: 'ok') => void;
    vi.mocked(rescheduleLocalNotifications).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const { result, rerender } = renderHook(({ items }) => useNotificationSchedule(items, true, error), { initialProps: { items: tasks } });
    rerender({ items: tasks.slice(0, 1) });
    await waitFor(() => expect(result.current.coverage?.count).toBe(1));
    await act(async () => { finish('ok'); });
    expect(result.current.coverage?.count).toBe(1);
  });
  it('web never installs native listeners or shows phone coverage', async () => {
    vi.mocked(Capacitor.isNativePlatform).mockReturnValue(false);
    vi.mocked(rescheduleLocalNotifications).mockResolvedValue('not-native');
    const { result } = renderHook(() => useNotificationSchedule(tasks, true, error));
    await act(async () => {});
    expect(result.current.coverage).toBeNull();
    expect(LocalNotifications.addListener).not.toHaveBeenCalled();
  });
});

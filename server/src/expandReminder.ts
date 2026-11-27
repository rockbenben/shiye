import type { InboxItem, Task } from './model.js';

export function explicitExpandReminders(patch: Partial<Task>, quote: unknown, source: InboxItem): Task['reminders'] | undefined {
  const evidenced = typeof quote === 'string' && !!quote.trim()
    && [source.text, ...(source.analysisNotes ?? [])].some((text) => text.includes(quote.trim()));
  if (evidenced && patch.reminders?.length) {
    return patch.reminders.map(({ at }) => ({ at, firedAt: null }));
  }
}

export function applyExpandReminder<T extends Partial<Task>>(
  patch: T, quote: unknown, source: InboxItem, defaultMinutes: number | null,
): T {
  const explicit = explicitExpandReminders(patch, quote, source);
  if (explicit) return { ...patch, reminders: explicit };
  if (!patch.due) return { ...patch, reminders: [] };
  const due = Date.parse(patch.due);
  const desired = new Date(due - Math.max(0, defaultMinutes ?? 0) * 60_000);
  return { ...patch, reminders: [{ at: Number.isFinite(desired.getTime()) ? desired.toISOString() : patch.due, firedAt: null }] };
}

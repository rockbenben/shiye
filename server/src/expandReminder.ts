import type { InboxItem, Task } from './model.js';

export function applyExpandReminder<T extends Partial<Task>>(
  patch: T, quote: unknown, source: InboxItem, defaultMinutes: number | null,
): T {
  const evidenced = typeof quote === 'string' && !!quote.trim()
    && [source.text, ...(source.analysisNotes ?? [])].some((text) => text.includes(quote.trim()));
  if (evidenced && patch.reminders?.length) {
    return { ...patch, reminders: patch.reminders.map(({ at }) => ({ at, firedAt: null })) };
  }
  // Old external deliveries did not distinguish an explicit reminder from a suggested one.
  if (quote === undefined && patch.reminders?.length) return patch;
  if (!patch.due) return { ...patch, reminders: [] };
  const due = Date.parse(patch.due);
  const desired = new Date(due - Math.max(0, defaultMinutes ?? 0) * 60_000);
  return { ...patch, reminders: [{ at: Number.isFinite(desired.getTime()) ? desired.toISOString() : patch.due, firedAt: null }] };
}

export function markReminderEvidence(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return raw;
  return { reminderQuote: null, ...raw };
}

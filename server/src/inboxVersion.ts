import { createHash } from 'node:crypto';
import type { InboxItem } from './model.js';

export function inboxVersion(item: InboxItem): string {
  const fields = item.analysisRevision
    ? [item.createdAt, item.text, item.analysisRevision, item.analysisNotes ?? []]
    : [item.createdAt, item.text];
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

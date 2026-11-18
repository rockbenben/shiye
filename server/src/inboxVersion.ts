import { createHash } from 'node:crypto';
import type { InboxItem } from './model.js';

export function inboxVersion(item: InboxItem): string {
  return createHash('sha256').update(JSON.stringify([item.createdAt, item.text])).digest('hex');
}

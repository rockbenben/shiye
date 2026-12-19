import { useLayoutEffect } from 'react';
import type { SelState } from './selection.js';

/** 列表收起或刷新后，批量操作只保留仍显示的任务。 */
export function useVisibleSelection(
  selection: SelState | undefined,
  onSelectionChange: ((next: SelState) => void) | undefined,
  visibleIds: readonly string[] | undefined,
): void {
  useLayoutEffect(() => {
    if (!visibleIds || !selection || !onSelectionChange || (!selection.ids.size && selection.anchor === null)) return;
    const visible = new Set(visibleIds);
    const ids = new Set([...selection.ids].filter((id) => visible.has(id)));
    const anchor = selection.anchor !== null && visible.has(selection.anchor) ? selection.anchor : null;
    if (ids.size !== selection.ids.size || anchor !== selection.anchor) {
      onSelectionChange({ ...selection, ids, anchor });
    }
  }, [visibleIds, selection, onSelectionChange]);
}

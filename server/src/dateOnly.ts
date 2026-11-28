/** 本地日期 `YYYY-MM-DD`。跟 web 那边的 `dayKey` 同一条规矩：**不能用
 *  `toISOString().slice(0,10)`**，那是 UTC 镜头，晚上八点之后会算成明天。 */
export function localDay(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 全天截止使用次日本地零点，带钟点的截止使用原时刻。 */
export function dueOverdueMs(due: Date, now: Date): number | null {
  if (due.getHours() === 0 && due.getMinutes() === 0 && due.getSeconds() === 0 && due.getMilliseconds() === 0) {
    const end = new Date(due);
    end.setDate(end.getDate() + 1);
    const elapsed = now.getTime() - end.getTime();
    return elapsed >= 0 ? elapsed : null;
  }
  const elapsed = now.getTime() - due.getTime();
  return elapsed > 0 ? elapsed : null;
}

/**
 * `date` 必须是 `YYYY-MM-DD`，而且真的存在这一天。
 *
 * **两道都要**：只判格式的话 `2026-02-30` 能过——`new Date(2026, 1, 30)` 会
 * 溢出成 3 月 2 日，界面上会显示一个用户没输入过的日期，而且「差几天」算出来
 * 也是错的。构造回去比一遍月份是唯一挡得住这种的办法，跟 `smartInput.ts` 里
 * 认「2月30日」时同一条判据。
 */
export function isDateString(v: unknown): v is string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const [y, m, d] = v.split('-').map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const probe = new Date(y, m - 1, d);
  return probe.getFullYear() === y && probe.getMonth() === m - 1 && probe.getDate() === d;
}

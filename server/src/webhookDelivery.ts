import { randomUUID } from 'node:crypto';

export interface WebhookStatus {
  id: string;
  state: 'retrying' | 'failed' | 'ok';
  attempt: number;
  label: string;
  message: string;
}

/** Per-delivery retries never re-emit the task notification or change firedAt.
 * Receivers should deduplicate Idempotency-Key: a timeout may occur after acceptance.
 * This bounded queue is in memory; stopping the server stops outstanding retries.
 */
export async function deliverWebhook(
  url: string,
  payload: unknown,
  label: string,
  report: (status: WebhookStatus) => void,
  fetcher: typeof fetch = fetch,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<void> {
  if (!url) return;
  const id = randomUUID();
  const body = JSON.stringify(payload);
  const delays = [1000, 3000];
  for (let attempt = 1; attempt <= 3; attempt++) {
    let retryable = true;
    let reason = '网络连接失败或超时';
    try {
      const response = await fetcher(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'Idempotency-Key': id },
        body,
        signal: AbortSignal.timeout(5000),
      });
      // The response body is irrelevant and may be an unbounded stream.
      void response.body?.cancel().catch(() => undefined);
      if (response.ok) {
        report({ id, state: 'ok', attempt, label, message: '' });
        return;
      }
      reason = `HTTP ${response.status}`;
      retryable = response.status === 408 || response.status === 429 || response.status >= 500;
    } catch {
      // Never expose the URL (which may contain a token), payload or response body.
    }
    const retry = retryable && attempt < 3;
    report({ id, state: retry ? 'retrying' : 'failed', attempt, label,
      message: retry ? `${label} Webhook 发送失败（${reason}），即将重试（${attempt}/3）`
        : `${label} Webhook 发送失败（${reason}，已尝试 ${attempt} 次），请检查设置。` });
    if (!retry) return;
    await sleep(delays[attempt - 1]);
  }
}

import { useEffect, useState } from 'react';
import { App, Button, Space } from 'antd';
import { api, type AgentStatus } from '../api.js';
import type { IdeaReview, InboxItem } from '../types.js';

interface Props {
  records: InboxItem[];
  openRecord: (id: string) => void;
  lastResult?: AgentStatus;
  weekly: boolean;
  blocked: string | null;
  busy: boolean;
  offline: boolean;
  revision?: number;
}

export function IdeaReviewPanel({ records, openRecord, lastResult, weekly, blocked, busy, offline, revision }: Props) {
  const { message } = App.useApp();
  const [reviews, setReviews] = useState<IdeaReview[]>([]);
  const [error, setError] = useState('');
  const [starting, setStarting] = useState(false);

  useEffect(() => {
    if (offline) return undefined;
    let disposed = false;
    api.ideaReview().then((result) => {
      if (!disposed) { setReviews(result); setError(''); }
    }).catch((err: Error) => { if (!disposed) setError(err.message); });
    return () => { disposed = true; };
  }, [lastResult, offline, revision]);

  async function start() {
    setStarting(true);
    try { await api.startIdeaReview(); }
    catch (err) { void message.warning((err as Error).message); }
    finally { setStarting(false); }
  }

  return (
    <section aria-label="想法回顾" className="ink-idea-review">
      <Space wrap>
        <Button disabled={!!blocked || !records.length || busy} loading={starting} onClick={() => void start()}>
          现在回顾想法
        </Button>
        {weekly && <span className="ink-hint">每周自动回顾已开启</span>}
      </Space>
      {blocked && <p className="ink-hint">{blocked}</p>}
      {error && <p role="alert">{error}</p>}
      {reviews.length ? reviews.map((review, index) => (
        <details className="ink-idea-card" key={review.createdAt} open={index === 0}>
          <summary>{new Date(review.createdAt).toLocaleString('zh-CN')}</summary>
          {review.observations.length ? (
            <ul className="ink-idea-obs">
              {review.observations.map(({ text, recordIds, followsUpOn }, n) => (
                <li key={n}>
                  <p>{text}</p>
                  {followsUpOn && <details className="ink-idea-followup"><summary>接续的观察</summary><p>{followsUpOn}</p></details>}
                  <Space wrap>
                    {recordIds.flatMap((id) => {
                      const record = records.find((item) => item.id === id);
                      return record ? [<Button key={id} type="link" size="small"
                        onClick={() => openRecord(id)}>{(record.originalText ?? record.text).trim().slice(0, 36)}</Button>] : [];
                    })}
                  </Space>
                </li>
              ))}
            </ul>
          ) : <p className="ink-hint">这一轮没有新的观察。</p>}
        </details>
      )) : <p className="ink-hint">{offline ? '连接服务后可查看想法回顾。' : '有了新记录，就可以让 AI 找找它们之间的联系。'}</p>}
    </section>
  );
}

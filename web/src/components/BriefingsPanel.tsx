import { useEffect, useState } from 'react';
import { Alert, Button, Select, Space } from 'antd';
import { api } from '../api.js';
import type { Briefing, InboxItem, Task } from '../types.js';

interface Props {
  records: InboxItem[];
  tasks: Task[];
  openRecord: (id: string) => void;
  openTask: (id: string) => void;
  selectedId?: string;
  select: (id: string) => void;
  revision: number;
  offline: boolean;
}

const labelFor = (report: Briefing) => report.kind === 'daily'
  ? '日报 ' + report.from
  : report.kind === 'weekly' ? '周报 ' + report.from + ' 至 ' + report.through : '恢复摘要 ' + new Date(report.createdAt).toLocaleString('zh-CN');

export function BriefingsPanel({ records, tasks, openRecord, openTask, selectedId, select, revision, offline }: Props) {
  const [reports, setReports] = useState<Briefing[]>();
  const [error, setError] = useState('');
  useEffect(() => {
    if (offline) return;
    let active = true;
    api.briefings().then((items) => {
      if (active) { setReports(items); setError(''); }
    }).catch((e: Error) => { if (active) setError(e.message); });
    return () => { active = false; };
  }, [offline, revision]);

  const selected = reports?.find((report) => report.id === selectedId) ?? reports?.[0];
  const byRecord = new Map(records.map((record) => [record.id, record]));
  const taskIds = new Set(tasks.map((task) => task.id));
  return (
    <section className="ink-idea-review ink-briefing" aria-label="简报历史">
      {error && <Alert type="error" title={error} />}
      {offline && <p className="ink-hint">连接服务后可刷新简报。</p>}
      {!reports && !offline && !error && <p className="ink-hint">正在读取简报。</p>}
      {reports?.length === 0 && !offline && <p className="ink-hint">在「设置 → 提醒与通知」填写每日概览或每周简报的时刻，生成后可在这里回查。</p>}
      {selected && (
        <>
          <div className="ink-briefing-bar">
            <Select aria-label="选择简报" value={selected.id} onChange={select}
              popupMatchSelectWidth={false}
              options={reports!.map((report) => ({ value: report.id, label: labelFor(report) }))} />
          </div>
          {selected.sections.map(({ title, items }) => (
            <section className="ink-briefing-section" key={title}>
              <h3>{title}（{items.length}）</h3>
              {items.length > 0 && <ul className="ink-briefing-list">
                {items.map(({ text, detail, taskId, recordIds }, index) => (
                  <li className="ink-briefing-item" key={taskId ?? index}>
                    {taskId && taskIds.has(taskId)
                      ? <button type="button" className="ink-review-link" onClick={() => openTask(taskId)}>{text}</button>
                      : <span>{text}</span>}
                    {detail && <span className="ink-hint"> · {detail}</span>}
                    {!!recordIds?.length && <Space wrap>
                      {recordIds.map((id) => {
                        const record = byRecord.get(id);
                        if (!record) return <span key={id} className="ink-hint">原文已移除</span>;
                        const excerpt = (record.originalText ?? record.text).trim().slice(0, 36);
                        return <Button key={id} type="link" size="small"
                          onClick={() => openRecord(id)}>{recordIds.length === 1 ? '查看原文' : '原文 · ' + excerpt}</Button>;
                      })}
                    </Space>}
                  </li>
                ))}
              </ul>}
            </section>
          ))}
        </>
      )}
    </section>
  );
}

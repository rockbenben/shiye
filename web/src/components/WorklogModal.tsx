import { Alert, Button, Form, Input, Modal, Select, Space, Spin, Tabs } from 'antd';
import { useEffect, useState } from 'react';
import type { WorklogConfig, WorklogPeriod, WorklogReport, WorklogView } from '../../../server/src/worklogTypes.js';
import { api } from '../api.js';

const periods: Array<{ value: WorklogPeriod; label: string }> = [
  { value: 'day', label: '日回溯' },
  { value: 'week', label: '周回溯' },
  { value: 'month', label: '月回溯' },
];

function Report({ report, timeZone }: { report: WorklogReport; timeZone: string }) {
  const available = report.days.filter((day) => day.status === 'available');
  const missing = report.days.filter((day) => day.status === 'missing').length;
  const invalid = report.days.filter((day) => day.status === 'invalid').length;
  const total = available.reduce((sum, day) => sum + day.count, 0);
  const partial = available.some((day) => day.failed.length > 0);
  const generated = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short', timeZone })
    .format(new Date(report.generatedAt));

  const activeDays = available.filter((day) => day.count > 0).length;

  return (
    <section className="ink-worklog-report">
      <strong>{report.since === report.until ? report.since : `${report.since} 至 ${report.until}`}</strong>
      <div className="ink-hint">分析于 {generated} · {available.length}/{report.days.length} 天有归档</div>
      <div className="ink-worklog-stats">
        <div className="ink-worklog-stat">{total} 条提交</div>
        <div className="ink-worklog-stat">{report.projects.length} 个项目</div>
        <div className="ink-worklog-stat">{activeDays} 天有提交</div>
      </div>
      {(missing > 0 || invalid > 0 || partial) && (
        <Alert type="warning" showIcon title={[
          missing > 0 && `${missing} 天的归档尚不可用`,
          invalid > 0 && `${invalid} 天的归档无法读取或格式有误`,
          partial && '部分项目的记录不完整',
        ].filter(Boolean).join('，')} />
      )}
      {report.projects.length > 0 && <h3>按项目</h3>}
      {report.projects.map((project) => (
        <details key={project.id}>
          <summary>
            <strong>{project.name || project.directory || project.id}</strong>
            {project.name && project.directory && project.directory !== project.name && (
              <span className="ink-hint"> · {project.directory}</span>
            )}
            {' · '}{project.commits.length} 条提交 · {new Set(project.commits.map((commit) => commit.date)).size} 天
          </summary>
          <ul>
            {project.commits.map((commit, i) => (
              <li key={`${commit.hash}-${i}`}>
                <span className="ink-worklog-meta">{commit.date} · {commit.hash.slice(0, 8)}</span>{commit.subject}
              </li>
            ))}
          </ul>
        </details>
      ))}
      <details open={report.days.length === 1}>
        <summary>逐日归档</summary>
        <ul>
          {report.days.map((day) => (
            <li key={day.date}>
              {day.date} · {day.status === 'missing' ? '归档尚不可用' :
                day.status === 'invalid' ? '无法读取或格式有误' :
                  day.count === 0 && day.failed.length ? '没有可用的提交记录' :
                    day.count > 0 ? `${day.count} 条提交` : '无提交'}
              {day.failed.length > 0 && `（读取失败的项目：${day.failed.join('、')}）`}
            </li>
          ))}
        </ul>
      </details>
    </section>
  );
}

export function WorklogModal({ onClose }: { onClose: () => void }) {
  const [view, setView] = useState<WorklogView>();
  const [draft, setDraft] = useState<WorklogConfig>();
  const [period, setPeriod] = useState<WorklogPeriod>('day');
  const [scheduledPeriod, setScheduledPeriod] = useState<WorklogPeriod>('day');
  const [date, setDate] = useState('');
  const [report, setReport] = useState<WorklogReport>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    let ignore = false;
    void api.worklog().then((initial) => {
      if (ignore) return;
      setView(initial);
      setDate(initial.today);
      setDraft(initial.config);
    }).catch((e: Error) => {
      if (!ignore) setError(e.message);
    });
    return () => { ignore = true; };
  }, []);

  async function perform(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const scheduled = view?.scheduled[scheduledPeriod];
  return (
    <Modal open title="工作回溯" onCancel={onClose} footer={null} width={720}>
      {error && <Alert type="error" showIcon title={error} />}
      {!view || !draft ? (!error && <Spin />) : (
        <Tabs items={[
          { key: 'manual', label: '手动分析', children: (
            <>
              <Space wrap>
                <Select aria-label="回溯周期" options={periods} value={period} disabled={busy}
                  onChange={(value) => { setPeriod(value); setReport(undefined); }} />
                <Input aria-label="回溯日期" type="date" max={view.today} value={date} disabled={busy}
                  onChange={(e) => { setDate(e.target.value); setReport(undefined); }} />
                <Button color="default" variant="solid" disabled={busy || !date} onClick={() => void perform(async () => {
                  setReport(await api.analyzeWorklog(period, date));
                })}>立即分析</Button>
              </Space>
              <p className="ink-hint">选一天查看当日、所在周（周一至周日）或所在月的记录。</p>
              {report && <Report report={report} timeZone={view.timeZone} />}
            </>
          ) },
          { key: 'scheduled', label: '定时报告', children: (
            <>
              <Space wrap>
                <Select aria-label="定时报告周期" options={periods} value={scheduledPeriod} onChange={setScheduledPeriod} />
                <Button disabled={busy} onClick={() => void perform(async () => {
                  const latest = await api.worklog();
                  setView(latest);
                  setDate((selected) => selected === view.today ? latest.today : selected);
                })}>刷新</Button>
              </Space>
              {scheduled ? <Report report={scheduled} timeZone={view.timeZone} /> :
                <p className="ink-hint">暂无此周期的定时报告。可在「回溯设置」中指定分析时间。</p>}
            </>
          ) },
          { key: 'settings', label: '回溯设置', children: (
            <Form layout="vertical" disabled={busy} onFinish={() => void perform(async () => {
              const latest = await api.saveWorklog(draft);
              if (latest.config.source !== view.config.source) setReport(undefined);
              setView(latest);
              setDraft(latest.config);
              setSaved(true);
            })}>
              <Form.Item label="归档位置" htmlFor="worklog-source"
                extra="填写服务端的快照文件或归档目录的绝对路径。自定义快照使用同目录下的 archive。">
                <Input id="worklog-source" value={draft.source} placeholder="~/.repo-radar/archive"
                  onChange={(e) => { setDraft({ ...draft, source: e.target.value }); setSaved(false); }} />
              </Form.Item>
              <p className="ink-hint">以服务端时区 {view.timeZone} 为准，汇总最近结束的周期。留空关闭对应的定时分析。</p>
              <Space wrap align="start">
                {periods.map(({ value, label }) => (
                  <Form.Item key={value} label={label} htmlFor={`worklog-${value}`}>
                    <Input id={`worklog-${value}`} type="time" value={draft.schedule[value]}
                      onChange={(e) => {
                        setDraft({ ...draft, schedule: { ...draft.schedule, [value]: e.target.value } });
                        setSaved(false);
                      }} />
                  </Form.Item>
                ))}
              </Space>
              <div><Space>
                <Button color="default" variant="solid" htmlType="submit">保存设置</Button>
                {saved && <span role="status">已保存</span>}
              </Space></div>
            </Form>
          ) },
        ]} />
      )}
    </Modal>
  );
}

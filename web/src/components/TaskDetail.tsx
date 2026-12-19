import { useEffect, useRef, type ComponentProps } from 'react';
import { Button } from 'antd';
import { TaskCard } from './TaskCard.js';

/**
 * 右边那一栏详情面板（仿滴答清单第三栏）。
 *
 * **它不是第二个编辑器，是同一张卡的另一个位置。** 里面渲染的就是
 * `TaskCard`——查看态、编辑表单、附件、AI 建议、状态按钮、番茄钟，一件都
 * 没重做。这一点是有意的：这个仓库最贵的一类缺陷是「同一件事有两份实现，
 * 其中一份没跟上」（`statusLabel.guard.test.ts` 记着两次账），而一个从零
 * 搭的详情面板注定是 `TaskCard` 的第二份、注定漏掉刚加的那个字段。
 *
 * 换来的是那件行档里做不到的事：**列表不动。** 原来在行档点一条任务，那一行
 * 当场膨胀成一张卡，它下面所有任务往下跳一大截——你正要点的下一条跑了。详情
 * 挪到固定的一栏里，列表一个像素都不动，而且点第二条、第三条时详情在同一个
 * 地方换内容，眼睛不用重新找。
 *
 * props 直接是 `TaskCard` 的那一份（`ComponentProps`）再加 `onClose`/
 * `onOpenRecord` 两个，不手抄一遍：`TaskCard` 以后加 prop，这里不用改一个字。
 */
type Props = Omit<ComponentProps<typeof TaskCard>, 'detail' | 'renderDetailHeader'> & {
  onClose: () => void;
  onOpenRecord?: () => void;
};

export function TaskDetail({ onClose, onOpenRecord, ...card }: Props) {
  // 打开时把焦点收进来。**键盘走得通是这个面板成立的前提**——不收焦点的话，
  // 用键盘打开一条任务之后，焦点还留在刚才那一行上，Tab 要穿过整份列表才
  // 走到这里，而 Esc 该关掉的那个东西根本没被"进入"过。
  //
  // 依赖是 `card.t.id` 而不是 `card.t`：换看另一条任务时重新收一次焦点是对的
  // （面板换了内容），而同一条任务因为一次 patch 重新渲染时不该把焦点从他
  // 正在打字的输入框里抢走——`t` 每次 patch 都是新对象，列它就是每次抢一次。
  const ref = useRef<HTMLElement>(null);
  useEffect(() => { ref.current?.focus(); }, [card.t.id]);

  return (
    // tabIndex=-1：能被 .focus() 收进来，但不进 Tab 顺序——它是一块区域，
    // 不是一个控件，出现在 Tab 序列里只会多一次没有意义的停留。
    <aside className="ink-detail" aria-label="任务详情" tabIndex={-1} ref={ref}>
      <TaskCard
        {...card}
        detail
        renderDetailHeader={(actions) => (
          <div className="ink-detail-head">
            <span className="ink-detail-title">任务详情</span>
            {actions}
            <div className="ink-detail-head-links">
              {onOpenRecord && <Button size="small" type="text" onClick={onOpenRecord}>查看原文</Button>}
              <Button size="small" type="text" onClick={onClose}>关闭</Button>
            </div>
          </div>
        )}
      />
    </aside>
  );
}

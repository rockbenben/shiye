import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { Modal } from 'antd';
import { isComposingKey } from '../lib/keymap.js';

/**
 * 面板里的命令分四档，每档一个小标题。
 *
 * 分档不是装饰：面板原来是一条 25 行的无结构列表，「去处 / 清单 / 标签 / 动作」
 * 四类全靠读字自己分——「记录」「今天」和「清单「生活杂事」」「标签「界面」」
 * 和「随手记」混在一起，找一条动作要在里面扫一遍。
 *
 * **必填**：加一条命令时必须选一档，漏了编译不过。可选的话它会掉进没有小标题
 * 的那一段，而没人会去查为什么少一行。
 */
export type CommandGroup = 'nav' | 'list' | 'tag' | 'action';

/** 小标题的文字，和分档的先后。顺序写在这一个地方：渲染按它排，测试按它读。 */
export const COMMAND_GROUPS: Array<{ key: CommandGroup; label: string }> = [
  { key: 'nav', label: '去处' },
  { key: 'list', label: '清单' },
  { key: 'tag', label: '标签' },
  { key: 'action', label: '动作' },
];

export interface Command {
  key: string;
  label: string;
  hint?: string;
  group: CommandGroup;
  takesFocus?: boolean;
  run: () => void;
}

interface Props {
  open: boolean;
  commands: Command[];
  onClose: () => void;
}

/**
 * Ctrl/Cmd+K 打开的命令面板。antd `Modal` 自带焦点陷阱和 Esc 关闭
 * （`keyboard` 默认 `true`，rc-dialog 的全局 window keydown 监听器接的，
 * 跟这个组件自己的 `onKeyDown` 完全独立——后者只拦 ArrowUp/ArrowDown/Enter，
 * 从不碰 Escape，两边不会抢同一个键）。不自己再写一套焦点陷阱/Esc 处理。
 *
 * 过滤：`label.toLowerCase().includes(query.toLowerCase())`。`toLowerCase()`
 * 对中文是无操作，但 `includes` 本身是纯子串匹配，对中文子串天然成立——
 * 不需要额外分支。
 */
export function CommandPalette({ open, commands, onClose }: Props) {
  const [query, setQuery] = useState('');
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const pendingFocusAction = useRef<Command['run'] | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // 先按分档排序，同一档保留调用方的顺序。
  const ordered = useMemo(() => [...commands].sort((a, b) =>
    COMMAND_GROUPS.findIndex((g) => g.key === a.group)
    - COMMAND_GROUPS.findIndex((g) => g.key === b.group)), [commands]);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActiveKey(ordered[0]?.key ?? null);
    pendingFocusAction.current = null;
  }, [open]);

  const filterCommands = (value: string) => {
    const needle = value.toLowerCase();
    return ordered.filter((command) => command.label.toLowerCase().includes(needle));
  };
  const filtered = filterCommands(query);
  const activeIndex = filtered.findIndex((command) => command.key === activeKey);

  const run = (command?: Command) => {
    if (!command) return;
    if (command.takesFocus) pendingFocusAction.current = command.run;
    onClose();
    if (!command.takesFocus) command.run();
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (isComposingKey(e.nativeEvent)) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (filtered.length === 0) return;
      const direction = e.key === 'ArrowDown' ? 1 : -1;
      const from = activeIndex < 0 && direction < 0 ? 0 : activeIndex;
      const next = (from + direction + filtered.length) % filtered.length;
      setActiveKey(filtered[next].key);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      run(filtered[activeIndex]);
    }
  };

  return (
    <Modal
      open={open}
      onCancel={onClose}
      footer={null}
      closable={false}
      title={null}
      width={480}
      // 打字过滤会重新渲染整个列表，输入框那个 DOM 节点在打开期间从不重新
      // 挂载——autoFocus 只在节点第一次挂载时生效，antd Modal 默认关闭时
      // 不销毁内容（`destroyOnHidden` 默认 false），第二次打开不会重新挂载
      // 这个节点，autoFocus 不会重新触发。afterOpenChange 是 antd 官方给的
      // 「打开动画结束后」回调，每次打开都会重新调用，不依赖挂载时机。
      afterOpenChange={(nowOpen) => {
        if (nowOpen) {
          inputRef.current?.focus();
        } else {
          // 弹窗把焦点交回入口之后，新输入区才可以接住焦点。
          const action = pendingFocusAction.current;
          pendingFocusAction.current = null;
          action?.();
        }
      }}
    >
      <input
        ref={inputRef}
        className="ink-cmd-input"
        type="text"
        role="combobox"
        aria-label="命令面板"
        aria-expanded={filtered.length > 0}
        aria-controls="ink-cmd-listbox"
        aria-autocomplete="list"
        // 高亮那一条没有匹配（过滤成空列表）时不指向任何一个 option——
        // 指向一个不存在的 id 比「没有 aria-activedescendant」更容易让读屏
        // 软件念错。见下面 ink-cmd-empty 分支：这时列表本身也不渲染。
        aria-activedescendant={activeIndex >= 0 ? `ink-cmd-opt-${activeIndex}` : undefined}
        placeholder="输入命令…"
        value={query}
        onChange={(e) => {
          const value = e.target.value;
          setQuery(value);
          setActiveKey(filterCommands(value)[0]?.key ?? null);
        }}
        onKeyDown={onKeyDown}
      />
      {filtered.length === 0 ? (
        <p className="ink-cmd-empty">没有匹配的命令</p>
      ) : (
        <ul id="ink-cmd-listbox" className="ink-cmd-list" role="listbox" aria-label="命令列表">
          {filtered.map((c, i) => (
            <Fragment key={c.key}>
              {/* 小标题不是选项：`role=presentation` 让它不占 option，也不进
                  方向键的序号（`aria-activedescendant` 只指得到 option）。
                  `aria-hidden` 是有意的省略，不是漏标——每一条 label 自己就说了
                  它是什么（「清单「生活杂事」」「标签「界面」」「把 9 条过期的改到
                  今天」），念一遍「清单」再念「清单「生活杂事」」是同一句话说两遍。
                  这行字是给眼睛的：一眼看清这一屏分几块、各块从哪儿开始。 */}
              {(i === 0 || filtered[i - 1].group !== c.group) && (
                <li role="presentation" aria-hidden="true" className="ink-cmd-group">
                  {COMMAND_GROUPS.find((g) => g.key === c.group)?.label}
                </li>
              )}
              <li
                id={`ink-cmd-opt-${i}`}
                role="option"
                aria-selected={i === activeIndex}
                className={i === activeIndex ? 'ink-cmd-item ink-cmd-item-active' : 'ink-cmd-item'}
                onClick={() => run(c)}
              >
                <span>{c.label}</span>
                {c.hint && <span className="ink-cmd-key">{c.hint}</span>}
              </li>
            </Fragment>
          ))}
        </ul>
      )}
    </Modal>
  );
}

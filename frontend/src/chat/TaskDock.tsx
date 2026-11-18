import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, ChevronDown, ListChecks } from 'lucide-react';
import type { TaskReply } from './projection';

/** composer 上方的任务进度坞：任务运行中按剩余空间自动展开/折叠（也可手动切换），
    任务结束自动折叠；展开时显示全部子任务。 */
export function TaskDock({ reply }: { reply: TaskReply }) {
  const root = useRef<HTMLDivElement>(null);
  const bodyWrap = useRef<HTMLDivElement>(null);
  const userToggled = useRef(false);
  const [open, setOpen] = useState(false);
  const targets = reply.taskState?.targets ?? [];
  const done = targets.filter(target => target.status === 'done').length;
  const allDone = targets.length > 0 && done === targets.length;
  const current = targets.find(target => target.status === 'in_progress')
    ?? targets.find(target => target.status !== 'done');
  const title = allDone ? '所有子任务已完成' : current?.label || reply.taskState?.objective || '进行中';

  /** 会话视口的真实剩余空间：临时清零 content 的 min-height 探测内容自然高度。 */
  const freeSpace = () => {
    const panel = root.current?.closest('.chat-panel');
    const viewport = panel?.querySelector('.conversation');
    const content = panel?.querySelector('.conversation-content');
    if (!viewport || !content) return 0;
    const viewH = (viewport as HTMLElement).clientHeight;
    const previous = (content as HTMLElement).style.minHeight;
    (content as HTMLElement).style.minHeight = '0px';
    const natural = (content as HTMLElement).scrollHeight;
    (content as HTMLElement).style.minHeight = previous;
    return viewH - natural;
  };

  const evaluate = useCallback(() => {
    if (userToggled.current || reply.state !== 'running') return;
    const viewport = root.current?.closest('.chat-panel')?.querySelector('.conversation');
    if (!viewport) return;
    const bodyH = bodyWrap.current?.scrollHeight ?? 0;
    if (open) {
      // 已展开且内容被挤出视口 → 空间不足，折叠
      if (viewport.scrollHeight - viewport.clientHeight > 8) setOpen(false);
    } else if (freeSpace() - bodyH > 48) {
      // 剩余空间容得下展开后的清单（含 48px 余量）→ 默认展开
      setOpen(true);
    }
  }, [open, reply.state]);

  useLayoutEffect(() => { evaluate(); }, [evaluate]);
  useEffect(() => {
    const panel = root.current?.closest('.chat-panel');
    const viewport = panel?.querySelector('.conversation');
    const content = panel?.querySelector('.conversation-content');
    if (!viewport || !content) return;
    const observer = new ResizeObserver(evaluate);
    observer.observe(viewport);
    observer.observe(content);
    window.addEventListener('resize', evaluate);
    return () => { observer.disconnect(); window.removeEventListener('resize', evaluate); };
  }, [evaluate]);
  // 任务结束一律折叠；手动切换记录用户偏好，几何变化后不再自动展开。
  useEffect(() => {
    if (reply.state !== 'running') { setOpen(false); userToggled.current = false; }
  }, [reply.state]);
  const toggle = () => { userToggled.current = true; setOpen(value => !value); };

  return <div className={`task-dock ${reply.state}`} data-open={open} ref={root}>
    <button type="button" className="task-dock-bar" aria-expanded={open} onClick={toggle}>
      <ListChecks size={13} />
      <span className="task-dock-title">{title}</span>
      <ChevronDown size={13} className="task-dock-chevron" />
      <span className="task-dock-count" title={`已完成 ${done} / 共 ${targets.length} 个子任务`}>{done}/{targets.length}</span>
    </button>
    <div className="task-dock-body-wrap" ref={bodyWrap} aria-hidden={!open} inert={!open || undefined}>
      <div className="task-dock-body">
        <p>{allDone ? '所有子任务已完成' : reply.taskState?.objective || '进行中'}</p>
        <ul>{targets.map((target, index) => <li key={target.key ?? index} className={target.status} title={target.note}>
          <span className="task-mark">{target.status === 'done' ? <Check size={11} /> : target.status === 'needs_recovery' ? '!' : target.status === 'in_progress' ? '·' : index + 1}</span>
          <span>{target.label || target.key}</span></li>)}</ul>
      </div>
    </div>
  </div>;
}

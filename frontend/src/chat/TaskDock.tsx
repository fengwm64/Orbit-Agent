import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, ListChecks } from 'lucide-react';
import type { TaskReply } from './projection';

/** composer 上方的任务进度坞：任务运行中默认展开，任务结束自动折叠，随时支持手动切换。 */
export function TaskDock({ reply }: { reply: TaskReply }) {
  const [open, setOpen] = useState(reply.state === 'running');
  const previousState = useRef(reply.state);
  const steps = reply.taskState?.steps ?? [];
  const done = steps.filter(step => step.status === 'done').length;
  const allDone = steps.length > 0 && done === steps.length;
  const current = steps.find(step => step.status === 'in_progress')
    ?? steps.find(step => step.status !== 'done');
  const title = allDone ? '所有子任务已完成' : current?.title || reply.taskState?.objective || '进行中';

  useEffect(() => {
    if (previousState.current === reply.state) return;
    previousState.current = reply.state;
    setOpen(reply.state === 'running');
  }, [reply.state]);
  const toggle = () => setOpen(value => !value);

  return <div className={`task-dock ${reply.state}`} data-open={open}>
    <button type="button" className="task-dock-bar" aria-expanded={open} onClick={toggle}>
      <ListChecks size={13} />
      <span className="task-dock-title">{current?.status === 'blocked' && <strong className="task-blocked-tag">受阻 · </strong>}{title}</span>
      <ChevronDown size={13} className="task-dock-chevron" />
      <span className="task-dock-count" title={`已完成 ${done} / 共 ${steps.length} 个子任务`}>{done}/{steps.length}</span>
    </button>
    <div className="task-dock-body-wrap" aria-hidden={!open} inert={!open || undefined}>
      <div className="task-dock-body">
        <p>{allDone ? '所有子任务已完成' : reply.taskState?.objective || '进行中'}</p>
        <ul>{steps.map((step, index) => <li key={step.id} className={step.status} title={step.evidence}>
          <span className="task-mark">{step.status === 'done' ? <Check size={11} /> : step.status === 'blocked' ? '!' : step.status === 'in_progress' ? '·' : index + 1}</span>
          <span>{step.title}</span></li>)}</ul>
      </div>
    </div>
  </div>;
}

import { useState } from 'react';
import { Check, ChevronDown, ListChecks } from 'lucide-react';
import type { TaskReply } from './projection';

/** composer 上方的任务进度坞：默认折叠，只显示进行中的子任务与完成数，点击展开全部子任务。 */
export function TaskDock({ reply }: { reply: TaskReply }) {
  const [open, setOpen] = useState(false);
  const targets = reply.taskState?.targets ?? [];
  const done = targets.filter(target => target.status === 'done').length;
  const allDone = targets.length > 0 && done === targets.length;
  const current = targets.find(target => target.status !== 'done');
  const title = allDone ? '所有子任务已完成' : current?.label || reply.taskState?.objective || '进行中';
  return <div className={`task-dock ${reply.state}`}>
    <button type="button" className="task-dock-bar" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <ListChecks size={13} />
      <span className="task-dock-title">{title}</span>
      <ChevronDown size={13} className="task-dock-chevron" />
      <span className="task-dock-count" title={`已完成 ${done} / 共 ${targets.length} 个子任务`}>{done}/{targets.length}</span>
    </button>
    {open && <div className="task-dock-body">
      <p>{allDone ? '所有子任务已完成' : reply.taskState?.objective || '进行中'}</p>
      <ul>{targets.map((target, index) => <li key={target.key ?? index} className={target.status} title={target.note}>
        <span className="task-mark">{target.status === 'done' ? <Check size={11} /> : target.status === 'needs_recovery' ? '!' : index + 1}</span>
        <span>{target.label || target.key}</span></li>)}</ul>
    </div>}
  </div>;
}

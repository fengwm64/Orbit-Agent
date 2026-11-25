import { useEffect, useState } from 'react';
import { ArrowUpRight, Clock3, Globe, ListChecks, MousePointer2, ScanEye, Search, Wrench } from 'lucide-react';
import { toolLabels, formatElapsed, type ToolCall } from './projection';

function ToolIcon({ tool }: { tool: string }) {
  if (tool === 'phone_observe') return <ScanEye size={13} />;
  if (tool === 'phone_tap') return <MousePointer2 size={13} />;
  if (tool === 'agent_wait') return <Clock3 size={13} />;
  if (tool === 'web_search') return <Search size={13} />;
  if (tool === 'web_fetch') return <Globe size={13} />;
  if (tool === 'task_plan' || tool === 'task_progress') return <ListChecks size={13} />;
  return <Wrench size={12} />;
}
const outcome = { running: '', waiting: '等待中', done: '', error: '需恢复', interrupted: '已中断' };

export function ToolRowView({ card, onOpen }: {
  card: ToolCall; onOpen(card: ToolCall): void;
}) {
  const [now, setNow] = useState(() => Date.now());
  const live = card.status === 'running' || card.status === 'waiting';
  useEffect(() => {
    if (!live) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [live]);
  const statusText = outcome[card.status];
  const elapsed = live ? formatElapsed(Math.max(0, now - Date.parse(card.startedAt))) : '';
  return <div className={`tool-row ${card.status}`}>
    <button type="button" className="tool-row-head" title="查看调用详情" onClick={() => onOpen(card)}>
      <span className="tool-icon">
        <span className="tool-icon-kind"><ToolIcon tool={card.tool} /></span>
        <ArrowUpRight size={13} className="tool-icon-hint" />
      </span>
      <span className="tool-label">{toolLabels[card.tool] ?? card.tool}</span>
      <span className="tool-summary">{card.summary || card.initialSummary}</span>
      {statusText && <span className="tool-outcome">{statusText}</span>}
      {elapsed && <span className="tool-timer">{elapsed}</span>}
    </button>
  </div>;
}

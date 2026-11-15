import { useEffect, useState, type FormEvent } from 'react';
import { CircleHelp, Clock3, ExternalLink, Hand, ListChecks, MousePointer2, ScanEye, Wrench } from 'lucide-react';
import type { ObservationReference, TapRecord } from '../app/types';
import { toolLabels, type ToolCall } from './projection';
import { Button } from '../components/Button';

function ToolIcon({ tool }: { tool: string }) {
  if (tool === 'phone_observe') return <ScanEye size={15} />;
  if (tool === 'phone_tap') return <MousePointer2 size={15} />;
  if (tool === 'agent_wait') return <Clock3 size={15} />;
  if (tool === 'ask_human') return <Hand size={15} />;
  if (tool === 'task_state') return <ListChecks size={15} />;
  return <Wrench size={14} />;
}
const outcome = { running: '执行中', waiting: '等待中', done: '已返回', error: '需恢复', interrupted: '已中断' };

export function ToolCardView({ card, onObservation, onAnswer }: {
  card: ToolCall; onObservation(reference: ObservationReference, taps: TapRecord[]): void;
  onAnswer(callId: string, answer: string): Promise<void>;
}) {
  const [answer, setAnswer] = useState('');
  const [answered, setAnswered] = useState(card.answer);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => setAnswered(card.answer), [card.answer]);
  const submit = async (value: string) => {
    if (!value.trim() || submitting || answered) return;
    setSubmitting(true); setError('');
    try { await onAnswer(card.callId, value.trim()); setAnswered(value.trim()); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setSubmitting(false); }
  };
  const onSubmit = (event: FormEvent) => { event.preventDefault(); void submit(answer); };
  return <div className={`tool-card ${card.status} ${card.question && !answered ? 'asking' : ''}`}>
    <div className="tool-heading">
      <span className="tool-icon"><ToolIcon tool={card.tool} /></span>
      <span className="tool-copy"><span className="tool-title">{toolLabels[card.tool] ?? card.tool}<small>{card.tool}</small></span><span className="tool-summary">{card.summary}</span></span>
      <span className="tool-outcome">{outcome[card.status]}</span>
    </div>
    {card.observation && <button className="view-observation" onClick={event => { event.preventDefault(); event.stopPropagation(); onObservation(card.observation!, card.taps); }}>
      {card.tool === 'phone_tap' ? '查看点击位置' : '查看观察结果'}<ExternalLink size={12} />
    </button>}
    {card.question && <div className={`ask-panel ${answered ? 'answered' : ''}`}>
      <p className="ask-question"><CircleHelp size={17} />{card.question.text}</p>
      {!answered ? <form className="ask-form" onSubmit={onSubmit}>
        {!!card.question.options?.length && <div className="ask-options">{card.question.options.map(option =>
          <button type="button" key={option} disabled={submitting} onClick={() => void submit(option)}>{option}</button>)}</div>}
        <label className="sr-only" htmlFor={`answer-${card.callId}`}>输入你的回答</label>
        <textarea id={`answer-${card.callId}`} rows={2} value={answer} disabled={submitting}
          placeholder={card.question.options?.length ? '或输入其他回答…' : '输入你的回答…'}
          onChange={event => setAnswer(event.target.value)} onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void submit(answer); }
          }} />
        {error && <p className="ask-error" role="alert">{error}</p>}
        <Button variant="primary" size="sm" type="submit" disabled={!answer.trim() || submitting}>{submitting ? '提交中…' : '提交回答'}</Button>
      </form> : <div className="ask-answer"><span>你的回答</span><strong>{answered}</strong></div>}
    </div>}
  </div>;
}

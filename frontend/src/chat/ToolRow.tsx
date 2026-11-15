import { useEffect, useState, type FormEvent } from 'react';
import { ChevronRight, CircleHelp, Clock3, ExternalLink, Hand, ListChecks, MousePointer2, ScanEye, Wrench } from 'lucide-react';
import type { ObservationReference, TapRecord } from '../app/types';
import { toolLabels, type ToolCall } from './projection';
import { Button } from '../components/Button';

function ToolIcon({ tool }: { tool: string }) {
  if (tool === 'phone_observe') return <ScanEye size={13} />;
  if (tool === 'phone_tap') return <MousePointer2 size={13} />;
  if (tool === 'agent_wait') return <Clock3 size={13} />;
  if (tool === 'ask_human') return <Hand size={13} />;
  if (tool === 'task_state') return <ListChecks size={13} />;
  return <Wrench size={12} />;
}
const outcome = { running: '执行中', waiting: '等待中', done: '', error: '需恢复', interrupted: '已中断' };
const detailLimit = 2600;
/** 详情面板用的紧凑 JSON；超长时截断，完整内容走请求查看器。 */
const pretty = (value: unknown) => {
  if (value === undefined || value === null || value === '') return '';
  const json = (() => { try { return JSON.stringify(value, null, 2); } catch { return String(value); } })();
  return json.length > detailLimit ? `${json.slice(0, detailLimit)}\n…（已截断，完整内容见请求查看器）` : json;
};

export function ToolRowView({ card, onObservation, onAnswer }: {
  card: ToolCall; onObservation(reference: ObservationReference, taps: TapRecord[]): void;
  onAnswer(callId: string, answer: string): Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [answer, setAnswer] = useState('');
  const [answered, setAnswered] = useState(card.answer);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const asking = Boolean(card.question && !answered);
  useEffect(() => setAnswered(card.answer), [card.answer]);
  useEffect(() => { if (card.question && !card.answer) setOpen(true); }, [card.question, card.answer]);
  const submit = async (value: string) => {
    if (!value.trim() || submitting || answered) return;
    setSubmitting(true); setError('');
    try { await onAnswer(card.callId, value.trim()); setAnswered(value.trim()); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setSubmitting(false); }
  };
  const onSubmit = (event: FormEvent) => { event.preventDefault(); void submit(answer); };
  const argsText = pretty(card.args);
  const resultText = pretty(card.result);
  const statusText = outcome[card.status];
  return <div className={`tool-row ${card.status} ${open ? 'open' : ''}`}>
    <button type="button" className="tool-row-head" aria-expanded={open}
      onClick={() => { if (!asking) setOpen(value => !value); }}>
      <ChevronRight size={13} className="tool-chevron" />
      <ToolIcon tool={card.tool} />
      <span className="tool-label">{toolLabels[card.tool] ?? card.tool}</span>
      <span className="tool-summary">{card.summary || card.initialSummary}</span>
      {statusText && <span className="tool-outcome">{statusText}</span>}
    </button>
    {open && <div className="tool-detail">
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
      {argsText && <section className="tool-section"><h4>参数</h4><pre>{argsText}</pre></section>}
      {resultText && <section className="tool-section"><h4>结果</h4><pre>{resultText}</pre></section>}
      {card.observation && <button className="view-observation" onClick={event => { event.preventDefault(); event.stopPropagation(); onObservation(card.observation!, card.taps); }}>
        {card.tool === 'phone_tap' ? '查看点击位置' : '查看观察结果'}<ExternalLink size={12} />
      </button>}
    </div>}
  </div>;
}

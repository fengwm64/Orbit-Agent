import { useEffect, useState, type FormEvent } from 'react';
import { CircleHelp } from 'lucide-react';
import type { Projection, ToolCall } from './projection';
import { Button } from '../components/Button';

/** 会话中最新一个尚未回答的求助；同一时间只呈现一个。 */
export function findPendingAsk(projection: Projection): ToolCall | undefined {
  let pending: ToolCall | undefined;
  for (const item of projection.items) {
    if (item.type !== 'reply') continue;
    for (const segment of item.reply.segments)
      if (segment.type === 'tool' && segment.tool.question && !segment.tool.answer) pending = segment.tool;
  }
  return pending;
}

/** 输入框上方的求助弹窗：选项优先点选，自由输入兜底。 */
export function AskPanelView({ card, onAnswer }: { card: ToolCall; onAnswer(callId: string, answer: string): Promise<void> }) {
  const [answer, setAnswer] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { setAnswer(''); setError(''); }, [card.callId]);
  const submit = async (value: string) => {
    if (!value.trim() || submitting) return;
    setSubmitting(true); setError('');
    try { await onAnswer(card.callId, value.trim()); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setSubmitting(false); }
  };
  const onSubmit = (event: FormEvent) => { event.preventDefault(); void submit(answer); };
  return <div className="ask-panel ask-popover" role="alertdialog" aria-label="Orbit 的求助">
    <p className="ask-question"><CircleHelp size={17} />{card.question!.text}</p>
    <form className="ask-form" onSubmit={onSubmit}>
      {!!card.question!.options?.length && <div className="ask-options">{card.question!.options.map(option =>
        <button type="button" key={option} disabled={submitting} onClick={() => void submit(option)}>{option}</button>)}</div>}
      <label className="sr-only" htmlFor={`answer-${card.callId}`}>输入你的回答</label>
      <textarea id={`answer-${card.callId}`} rows={2} value={answer} disabled={submitting}
        placeholder={card.question!.options?.length ? '或输入其他回答…' : '输入你的回答…'}
        onChange={event => setAnswer(event.target.value)} onKeyDown={event => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void submit(answer); }
        }} />
      {error && <p className="ask-error" role="alert">{error}</p>}
      <Button variant="primary" size="sm" type="submit" disabled={!answer.trim() || submitting}>{submitting ? '提交中…' : '提交回答'}</Button>
    </form>
  </div>;
}

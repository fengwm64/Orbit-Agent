import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowUp, ChevronDown, Square, X } from 'lucide-react';
import type { ActiveTask, ModelChoice, ThinkingLevel, WorkspaceState } from '../app/types';
import { workspaceStore } from '../app/store';
import { Button, IconButton } from '../components/Button';

export interface ComposerRequest { id: number; text: string; taskId?: string }

export function Composer({ conversationId, state, activeTask, cacheText, promptRequest, editRequest }: {
  conversationId: string; state: WorkspaceState; activeTask?: ActiveTask; cacheText: string;
  promptRequest?: ComposerRequest; editRequest?: ComposerRequest;
}) {
  const [draft, setDraft] = useState('');
  const [model, setModel] = useState(state.model);
  const [thinking, setThinking] = useState<ThinkingLevel>(state.thinkingLevel ?? 'medium');
  const [modelDirty, setModelDirty] = useState(false);
  const [thinkingDirty, setThinkingDirty] = useState(false);
  const [editing, setEditing] = useState<{ taskId: string; previousDraft: string }>();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const textarea = useRef<HTMLTextAreaElement>(null);
  const drafts = useRef<Record<string, string>>({});
  const revision = useRef(0);
  const editingRevision = useRef(0);
  const otherActive = activeTask && activeTask.conversationId !== conversationId;
  const busy = state.busy;

  useEffect(() => { if (!modelDirty) setModel(state.model); }, [state.model, modelDirty]);
  useEffect(() => { if (!thinkingDirty) setThinking(state.thinkingLevel ?? 'medium'); }, [state.thinkingLevel, thinkingDirty]);
  useEffect(() => {
    setEditing(undefined); setError(''); setDraft(drafts.current[conversationId] ?? '');
    revision.current++; editingRevision.current++;
  }, [conversationId]);
  useEffect(() => { drafts.current[conversationId] = draft; revision.current++; }, [conversationId, draft]);
  useEffect(() => {
    if (!promptRequest) return;
    setDraft(promptRequest.text); setEditing(undefined); textarea.current?.focus();
  }, [promptRequest]);
  useEffect(() => {
    if (!editRequest?.taskId) return;
    setEditing({ taskId: editRequest.taskId, previousDraft: draft });
    setDraft(editRequest.text);
    editingRevision.current++;
    requestAnimationFrame(() => { textarea.current?.focus(); textarea.current?.setSelectionRange(editRequest.text.length, editRequest.text.length); });
  }, [editRequest]);
  useEffect(() => {
    if (!textarea.current) return;
    textarea.current.style.height = 'auto';
    textarea.current.style.height = `${Math.min(textarea.current.scrollHeight, 144)}px`;
  }, [draft]);

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    const value = draft.trim();
    if (!value || submitting || busy || otherActive) return;
    const submittedRevision = revision.current;
    const submittedEditRevision = editingRevision.current;
    const submittedEdit = editing;
    setSubmitting(true); setError('');
    try {
      await workspaceStore.send(value, model, thinking, editing?.taskId);
      setModelDirty(false); setThinkingDirty(false);
      if (revision.current === submittedRevision) setDraft(submittedEdit?.previousDraft ?? '');
      if (submittedEdit && editingRevision.current === submittedEditRevision) setEditing(undefined);
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setSubmitting(false); textarea.current?.focus(); }
  };
  const cancelEdit = () => {
    if (editing) setDraft(editing.previousDraft);
    setEditing(undefined); editingRevision.current++; textarea.current?.focus();
  };
  return <div className="composer-area">
    <form className={`composer ${editing ? 'editing' : ''}`} onSubmit={submit}>
      {editing && <div className="edit-banner"><span>修改消息<small>从此处重新生成，后续对话将被替换；手机动作不会撤销</small></span>
        <IconButton label="取消修改消息" onClick={cancelEdit}><X size={15} /></IconButton></div>}
      <label className="sr-only" htmlFor="prompt">向 Orbit 发送任务</label>
      <textarea id="prompt" ref={textarea} rows={2} value={draft} maxLength={16000}
        placeholder={otherActive ? '可以起草，等待另一个会话完成后发送…' : '让 Orbit 帮你操作手机…'}
        onChange={event => setDraft(event.target.value)} onKeyDown={event => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void submit(); }
        }} />
      <div className="composer-bottom">
        <div className="composer-options">
          <label className="select-wrap"><span className="sr-only">选择模型</span><select value={model} disabled={busy || submitting || !state.capabilities.modelSelection}
            onChange={event => { setModel(event.target.value); setModelDirty(true); }} aria-label="选择模型">
            {(state.models.length ? state.models : [{ id: state.model, name: state.model } as ModelChoice]).map(choice => <option key={choice.id} value={choice.id}>{choice.name || choice.id}</option>)}
          </select><ChevronDown size={12} /></label>
          <label className="select-wrap thinking-select"><span className="sr-only">思考强度</span><select value={thinking} disabled={busy || submitting}
            onChange={event => { setThinking(event.target.value as ThinkingLevel); setThinkingDirty(true); }} aria-label="思考强度">
            <option value="off">关闭思考</option><option value="minimal">最低思考</option><option value="low">低思考</option>
            <option value="medium">中等思考</option><option value="high">高思考</option><option value="xhigh">最高思考</option>
          </select><ChevronDown size={12} /></label>
          <span className="composer-hint"><kbd>↵</kbd> 发送<span>·</span>Shift + Enter 换行</span>
        </div>
        <div className="composer-actions">
          {busy && <Button variant="outline" size="sm" className="stop-button" disabled={state.status === 'cancelling'}
            onClick={() => void workspaceStore.cancel().catch(reason => setError(reason.message))}><Square size={11} fill="currentColor" />停止</Button>}
          <button className="send-button" type="submit" disabled={!draft.trim() || submitting || busy || otherActive} aria-label={editing ? '保存并重新生成' : '发送'} title={editing ? '保存并重新生成' : '发送'}>
            <ArrowUp size={17} strokeWidth={2} />
          </button>
        </div>
      </div>
    </form>
    {otherActive && <div className="global-busy-note"><span className="connection-dot online" />Orbit 正在执行另一个会话。你可以查看历史和起草，结束后发送。</div>}
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="composer-meta"><span><i className="model-dot" />{state.model || '加载模型配置…'}</span><span>{cacheText}<a href={`/context.html?conversation=${encodeURIComponent(conversationId)}`} target="_blank" rel="noopener">原始上下文<ArrowUp size={11} /></a></span></div>
  </div>;
}

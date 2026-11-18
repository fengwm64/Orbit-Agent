import { useEffect, useRef, useState, type FormEvent, type PointerEvent as ReactPointerEvent } from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { ArrowUp, Check, ChevronDown, LoaderCircle, Mic, RotateCcw, Square, X, Zap } from 'lucide-react';
import type { ActiveTask, ModelChoice, ThinkingLevel, WorkspaceState } from '../app/types';
import { workspaceStore } from '../app/store';
import { IconButton } from '../components/Button';
import { useVoiceInput } from './useVoiceInput';

export interface ComposerRequest { id: number; text: string; taskId?: string }

const THINKING_LEVELS: ThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'];
const THINKING_CHARS: Record<ThinkingLevel, string> = { off: '关', minimal: '微', low: '低', medium: '中', high: '高', xhigh: '极' };
const THINKING_LABELS: Record<ThinkingLevel, string> = {
  off: '关闭思考', minimal: '最低思考', low: '低思考', medium: '中等思考', high: '高思考', xhigh: '最高思考',
};

/** 思考强度滑杆（WorkBuddy 风格）：离散档位，支持点击、拖动与方向键。 */
function ThinkingSlider({ value, onChange }: { value: ThinkingLevel; onChange(level: ThinkingLevel): void }) {
  const track = useRef<HTMLDivElement>(null);
  const index = THINKING_LEVELS.indexOf(value);
  const ratio = index / (THINKING_LEVELS.length - 1);
  const pick = (clientX: number) => {
    const rect = track.current?.getBoundingClientRect();
    if (!rect || rect.width === 0) return;
    const position = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    onChange(THINKING_LEVELS[Math.round(position * (THINKING_LEVELS.length - 1))]);
  };
  return <div className="thinking-slider" ref={track} role="slider" tabIndex={0} aria-label="思考强度"
    aria-valuemin={0} aria-valuemax={THINKING_LEVELS.length - 1} aria-valuenow={index} aria-valuetext={THINKING_LABELS[value]}
    onPointerDown={(event: ReactPointerEvent) => { event.currentTarget.setPointerCapture(event.pointerId); pick(event.clientX); }}
    onPointerMove={event => { if (event.buttons !== 0) pick(event.clientX); }}
    onKeyDown={event => {
      const step = { ArrowLeft: -1, ArrowRight: 1 } as Record<string, number>;
      if (event.key === 'Home') { onChange('off'); event.preventDefault(); }
      else if (event.key === 'End') { onChange('xhigh'); event.preventDefault(); }
      else if (step[event.key]) {
        onChange(THINKING_LEVELS[Math.min(THINKING_LEVELS.length - 1, Math.max(0, index + step[event.key]))]);
        event.preventDefault();
      }
    }}>
    <div className="thinking-slider-fill" style={{ width: `${ratio * 100}%` }} />
    {THINKING_LEVELS.map((level, stop) => <span key={level} className="thinking-slider-dot" style={{ left: `${(stop / (THINKING_LEVELS.length - 1)) * 100}%` }} />)}
    <span className="thinking-slider-knob" style={{ left: `${ratio * 100}%` }} />
  </div>;
}

export function Composer({ conversationId, state, activeTask, cacheText, voiceEnabled, promptRequest, editRequest }: {
  conversationId: string; state: WorkspaceState; activeTask?: ActiveTask; cacheText: string; voiceEnabled?: boolean;
  promptRequest?: ComposerRequest; editRequest?: ComposerRequest;
}) {
  const [draft, setDraft] = useState('');
  const [model, setModel] = useState(state.model);
  const [thinking, setThinking] = useState<ThinkingLevel>(state.thinkingLevel ?? 'medium');
  const [modelDirty, setModelDirty] = useState(false);
  const [thinkingDirty, setThinkingDirty] = useState(false);
  const [thinkingOpen, setThinkingOpen] = useState(false);
  const [editing, setEditing] = useState<{ taskId: string; previousDraft: string }>();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const textarea = useRef<HTMLTextAreaElement>(null);
  const thinkingRef = useRef<HTMLDivElement>(null);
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
    textarea.current.style.height = `${Math.min(textarea.current.scrollHeight, 120)}px`;
  }, [draft]);
  useEffect(() => {
    if (!thinkingOpen) return;
    const close = (event: PointerEvent) => { if (!thinkingRef.current?.contains(event.target as Node)) setThinkingOpen(false); };
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setThinkingOpen(false); };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', onKey); };
  }, [thinkingOpen]);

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
  // 转写文本追加进输入框并聚焦，供用户修改后再发送；函数式更新避免闭包里的旧草稿。
  const appendTranscript = (text: string) => {
    setDraft(value => value && !/\s$/.test(value) ? `${value} ${text}` : `${value ?? ''}${text}`);
    textarea.current?.focus();
  };
  const voice = useVoiceInput({ enabled: !!voiceEnabled, onText: appendTranscript, onError: setError });
  const models: ModelChoice[] = state.models.length ? state.models : [{ id: state.model, name: state.model }];
  const modelLabel = models.find(choice => choice.id === model)?.name || model;
  return <div className="composer-area">
    <div className="composer-meta">
      <span>{cacheText}</span>
      <a href={`/context.html?conversation=${encodeURIComponent(conversationId)}`} target="_blank" rel="noopener">原始上下文<ArrowUp size={11} /></a>
    </div>
    <form className={`composer ${editing ? 'editing' : ''}`} onSubmit={submit}>
      {editing && <div className="edit-banner"><span>修改消息<small>从此处重新生成，后续对话将被替换；手机动作不会撤销</small></span>
        <IconButton label="取消修改消息" onClick={cancelEdit}><X size={15} /></IconButton></div>}
      <div className="composer-row">
        <label className="sr-only" htmlFor="prompt">向 Orbit 发送任务</label>
        <textarea id="prompt" ref={textarea} rows={1} value={draft} maxLength={16000}
          placeholder={voice.state === 'recording' ? '正在聆听…（静音 3 秒自动转写，再次点击立即结束）'
            : otherActive ? '可以起草，等待另一个会话完成后发送…' : '让 Orbit 帮你操作手机…'}
          onChange={event => setDraft(event.target.value)} onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void submit(); }
          }} />
        <div className="composer-tools">
          <div className="select-wrap">
            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild>
                <button type="button" className="composer-pill model-pill" disabled={busy || submitting || !state.capabilities.modelSelection}
                  aria-label="选择模型" title="选择模型">
                  <span className="pill-label">{modelLabel}</span><ChevronDown size={12} />
                </button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content className="model-menu" side="top" align="end" sideOffset={8} collisionPadding={10}>
                  <div className="model-menu-heading">选择模型</div>
                  {models.map(choice => <DropdownMenu.Item key={choice.id} className="model-menu-item"
                    onSelect={() => { setModel(choice.id); setModelDirty(true); }}>
                    <span>{choice.name || choice.id}</span>{choice.id === model && <Check size={14} />}
                  </DropdownMenu.Item>)}
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
          </div>
          <div className="select-wrap" ref={thinkingRef}>
            <button type="button" className="composer-pill thinking-pill" disabled={busy || submitting}
              aria-expanded={thinkingOpen} aria-label="选择推理强度" title="选择推理强度"
              onClick={() => setThinkingOpen(value => !value)}>
              <span className="pill-label">{THINKING_CHARS[thinking]}</span><ChevronDown size={12} />
            </button>
            {thinkingOpen && <div className="thinking-popover" role="dialog" aria-label="选择推理强度">
              <div className="thinking-popover-top">
                <Zap size={15} aria-hidden="true" />
                <span className="thinking-current"><b>{THINKING_CHARS[thinking]}</b><span>思考强度</span></span>
                <button type="button" className="thinking-reset" title="重置为默认思考强度" aria-label="重置为默认思考强度"
                  onClick={() => { setThinking('medium'); setThinkingDirty(true); }}><RotateCcw size={15} /></button>
              </div>
              <ThinkingSlider value={thinking} onChange={level => { setThinking(level); setThinkingDirty(true); }} />
            </div>}
          </div>
          {voiceEnabled && <button type="button" className={`voice-button ${voice.state}`}
            aria-label={voice.state === 'recording' ? '结束语音输入' : '语音输入'}
            title={voice.state === 'recording' ? '结束语音输入（静音 3 秒自动转写）' : '语音输入'}
            onClick={voice.toggle}>
            {voice.state === 'transcribing' ? <LoaderCircle size={16} className="voice-spinner" /> : <Mic size={16} />}
          </button>}
          {busy
            ? <button type="button" className="send-button" disabled={state.status === 'cancelling'} aria-label="停止" title="停止"
              onClick={() => void workspaceStore.cancel().catch(reason => setError(reason.message))}><Square size={13} fill="currentColor" /></button>
            : <button className="send-button" type="submit" disabled={!draft.trim() || submitting || otherActive || voice.state !== 'idle'}
              aria-label={editing ? '保存并重新生成' : '发送'} title={editing ? '保存并重新生成' : '发送'}>
              <ArrowUp size={17} strokeWidth={2} />
            </button>}
        </div>
      </div>
    </form>
    {otherActive && <div className="global-busy-note"><span className="connection-dot online" />Orbit 正在执行另一个会话。你可以查看历史和起草，结束后发送。</div>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </div>;
}

import { useEffect, useRef, useState, type FormEvent, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { ArrowUp, Check, ChevronDown, ChevronRight, LoaderCircle, Mic, RotateCcw, Square, X, Zap } from 'lucide-react';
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

/** 思考强度滑杆（WorkBuddy 风格）：离散档位，点击/方向键带滑动动画，拖动实时跟手。 */
function ThinkingSlider({ value, onChange }: { value: ThinkingLevel; onChange(level: ThinkingLevel): void }) {
  const track = useRef<HTMLDivElement>(null);
  const drag = useRef<{ moved: boolean } | null>(null);
  const [dragging, setDragging] = useState(false);
  const index = THINKING_LEVELS.indexOf(value);
  const ratio = index / (THINKING_LEVELS.length - 1);
  const pick = (clientX: number) => {
    const rect = track.current?.getBoundingClientRect();
    if (!rect || rect.width === 0) return;
    const position = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    onChange(THINKING_LEVELS[Math.round(position * (THINKING_LEVELS.length - 1))]);
  };
  return <div className={`thinking-slider ${dragging ? 'dragging' : ''}`} ref={track} role="slider" tabIndex={0} aria-label="思考强度"
      aria-valuemin={0} aria-valuemax={THINKING_LEVELS.length - 1} aria-valuenow={index} aria-valuetext={THINKING_LABELS[value]}
      onPointerDown={(event: ReactPointerEvent) => { event.currentTarget.setPointerCapture(event.pointerId); drag.current = { moved: false }; }}
      onPointerMove={event => {
        if (event.buttons === 0 || !drag.current) return;
        if (!drag.current.moved) { drag.current.moved = true; setDragging(true); }
        pick(event.clientX);
      }}
      onPointerUp={event => {
        // 未发生移动视为单击：从原位置动画滑入目标档；拖动结束只复位状态。
        if (drag.current && !drag.current.moved) pick(event.clientX);
        drag.current = null; setDragging(false);
      }}
      onPointerCancel={() => { drag.current = null; setDragging(false); }}
      onKeyDown={event => {
        const step = { ArrowLeft: -1, ArrowRight: 1 } as Record<string, number>;
        if (event.key === 'Home') { onChange('off'); event.preventDefault(); }
        else if (event.key === 'End') { onChange('xhigh'); event.preventDefault(); }
        else if (step[event.key]) {
          onChange(THINKING_LEVELS[Math.min(THINKING_LEVELS.length - 1, Math.max(0, index + step[event.key]))]);
          event.preventDefault();
        }
      }}>
      {/* 填充延伸到圆钮右缘（中心 + 半径 13px），「关」档无填充；裁剪层防止溢出圆角轨道；
          圆钮钳制在轨道内，两端不探出。 */}
      <div className="thinking-slider-clip">
        <div className="thinking-slider-fill"
          style={{ width: ratio === 0 ? '0%' : `min(100%, calc(${ratio * 100}% + 13px))` }} />
      </div>
      {THINKING_LEVELS.map((level, stop) => <span key={level} className="thinking-slider-dot" style={{ left: `${(stop / (THINKING_LEVELS.length - 1)) * 100}%` }} />)}
      <span className="thinking-slider-knob" style={{ left: `clamp(13px, ${ratio * 100}%, calc(100% - 13px))` }} />
    </div>;
}

const BAR_PITCH = 5;
/** 实时波形：按容器宽度自适应柱数铺满整行，rAF 读取 AnalyserNode 时域 RMS 滚动推送柱高；
    直接写 DOM，避免 60fps 重渲染。 */
function VoiceWaveform({ source, active }: { source: RefObject<AnalyserNode | null>; active: boolean }) {
  const wrap = useRef<HTMLDivElement>(null);
  const bars = useRef<(HTMLSpanElement | null)[]>([]);
  const [count, setCount] = useState(64);
  useEffect(() => {
    const node = wrap.current;
    if (!node) return;
    const measure = () => setCount(Math.max(24, Math.floor(node.clientWidth / BAR_PITCH)));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!active) return;
    const buffer = new Uint8Array(512);
    const history = new Array<number>(count).fill(0);
    let smooth = 0;
    let frame = requestAnimationFrame(function tick() {
      const meter = source.current;
      let level = 0;
      if (meter) {
        meter.getByteTimeDomainData(buffer);
        let sum = 0;
        for (let index = 0; index < buffer.length; index++) { const value = (buffer[index] - 128) / 128; sum += value * value; }
        level = Math.min(1, Math.sqrt(sum / buffer.length) * 9);
      }
      smooth += (level - smooth) * 0.35;
      history.push(smooth); history.shift();
      for (let index = 0; index < count; index++) {
        const bar = bars.current[index];
        if (bar) bar.style.height = `${4 + history[index] * 28}px`;
      }
      frame = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(frame);
  }, [active, count, source]);
  return <div className="voice-bars" ref={wrap} aria-hidden="true">{Array.from({ length: count }, (_, index) =>
    <span key={index} ref={node => { bars.current[index] = node; }} />)}</div>;
}

export function Composer({ conversationId, state, activeTask, voiceEnabled, promptRequest, editRequest }: {
  conversationId: string; state: WorkspaceState; activeTask?: ActiveTask; voiceEnabled?: boolean;
  promptRequest?: ComposerRequest; editRequest?: ComposerRequest;
}) {
  const [draft, setDraft] = useState('');
  const [model, setModel] = useState(state.model);
  const [thinking, setThinking] = useState<ThinkingLevel>(state.thinkingLevel ?? 'medium');
  const [modelDirty, setModelDirty] = useState(false);
  const [thinkingDirty, setThinkingDirty] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerView, setPickerView] = useState<'thinking' | 'models'>('thinking');
  const [editing, setEditing] = useState<{ taskId: string; previousDraft: string }>();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const textarea = useRef<HTMLTextAreaElement>(null);
  const pickerRef = useRef<HTMLDivElement>(null);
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
    if (!pickerOpen) return;
    const close = (event: PointerEvent) => { if (!pickerRef.current?.contains(event.target as Node)) setPickerOpen(false); };
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setPickerOpen(false); };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', onKey); };
  }, [pickerOpen]);
  useEffect(() => { if (!pickerOpen) setPickerView('thinking'); }, [pickerOpen]);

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
  const recording = voice.state !== 'idle';
  return <div className="composer-area">
    <form className={`composer ${editing ? 'editing' : ''}`} onSubmit={submit}>
      {editing && <div className="edit-banner"><span>修改消息<small>从此处重新生成，后续对话将被替换；手机动作不会撤销</small></span>
        <IconButton label="取消修改消息" onClick={cancelEdit}><X size={15} /></IconButton></div>}
      <div className="composer-row">
        {recording ? <>
          <button type="button" className="voice-cancel" aria-label="取消语音输入" title="取消语音输入"
            onClick={voice.cancel}><X size={16} /></button>
          <VoiceWaveform source={voice.analyser} active={voice.state === 'recording'} />
          <button type="button" className="voice-stop" aria-label={voice.state === 'transcribing' ? '正在转写' : '结束并转写'}
            title={voice.state === 'transcribing' ? '正在转写' : '结束并转写'}
            disabled={voice.state === 'transcribing'} onClick={voice.stop}>
            {voice.state === 'transcribing' ? <LoaderCircle size={15} className="voice-spinner" /> : <Square size={13} fill="currentColor" />}
          </button>
          <button className="send-button" type="button" disabled aria-label="发送">
            <ArrowUp size={17} strokeWidth={2} />
          </button>
        </> : <>
          <label className="sr-only" htmlFor="prompt">向 Orbit 发送任务</label>
          <textarea id="prompt" ref={textarea} rows={1} value={draft} maxLength={16000}
            placeholder={otherActive ? '可以起草，等待另一个会话完成后发送…' : '让 Orbit 帮你操作手机…'}
            onChange={event => setDraft(event.target.value)} onKeyDown={event => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void submit(); }
            }} />
          <div className="composer-tools">
            <div className="select-wrap" ref={pickerRef}>
              <button type="button" className="composer-pill model-pill" disabled={busy || submitting}
                aria-expanded={pickerOpen} aria-label="选择模型与推理强度" title="选择模型与推理强度"
                onClick={() => setPickerOpen(value => !value)}>
                <span className="pill-label">{modelLabel}</span>
                <span className="pill-thinking">{THINKING_CHARS[thinking]}</span>
                <ChevronDown size={12} />
              </button>
              {pickerOpen && <div className="picker" role="dialog" aria-label="选择模型与推理强度">
                {pickerView === 'thinking' ? <>
                  <div className="picker-top">
                    <Zap size={15} aria-hidden="true" />
                    <span className="picker-model">
                      <b>{THINKING_CHARS[thinking]}</b>
                      {state.capabilities.modelSelection &&
                        <button type="button" className="picker-model-link" title="选择模型"
                          onClick={() => setPickerView('models')}>{modelLabel}<ChevronRight size={12} /></button>}
                    </span>
                    <button type="button" className="picker-reset" title="重置为默认思考强度" aria-label="重置为默认思考强度"
                      onClick={() => { setThinking('medium'); setThinkingDirty(true); }}><RotateCcw size={15} /></button>
                  </div>
                  <ThinkingSlider value={thinking} onChange={level => { setThinking(level); setThinkingDirty(true); }} />
                </> : <>
                  <div className="picker-heading">选择模型</div>
                  <div className="picker-list">
                    {models.map(choice => <button type="button" key={choice.id}
                      className={`picker-item ${choice.id === model ? 'selected' : ''}`}
                      onClick={() => { setModel(choice.id); setModelDirty(true); setPickerOpen(false); }}>
                      <span>{choice.name || choice.id}</span>{choice.id === model && <Check size={14} />}
                    </button>)}
                  </div>
                </>}
              </div>}
            </div>
            {voiceEnabled && <button type="button" className="voice-button" aria-label="语音输入" title="语音输入"
              onClick={voice.toggle}><Mic size={16} /></button>}
            {busy
              ? <button type="button" className="send-button" disabled={state.status === 'cancelling'} aria-label="停止" title="停止"
                onClick={() => void workspaceStore.cancel().catch(reason => setError(reason.message))}><Square size={13} fill="currentColor" /></button>
              : <button className="send-button" type="submit" disabled={!draft.trim() || submitting || otherActive}
                aria-label={editing ? '保存并重新生成' : '发送'} title={editing ? '保存并重新生成' : '发送'}>
                <ArrowUp size={17} strokeWidth={2} />
              </button>}
          </div>
        </>}
      </div>
    </form>
    {otherActive && <div className="global-busy-note"><span className="connection-dot online" />Orbit 正在执行另一个会话。你可以查看历史和起草，结束后发送。</div>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </div>;
}

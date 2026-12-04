import { AttachmentDraft, conversationAttachments, getTextDraft, resetAttachmentDrafts, setTextDraft } from './attachmentDraft';
import { fileType } from './FileTypeBadge';
import { LibraryPrompt, type OpenLibrary } from './LibraryPrompt';
import { conversationFileUrl, previewKind, FileThumb, fileSize } from './ConversationFiles';
import { useEffect, useImperativeHandle, useLayoutEffect, type Ref, useRef, useState, useSyncExternalStore, type FormEvent, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { ArrowUp, Check, ChevronDown, ChevronRight, LoaderCircle, Mic, Plus, TriangleAlert, RotateCcw, Square, X, Zap } from 'lucide-react';
import { clampThinkingLevel, defaultThinkingLevel, THINKING_LEVELS, type ConversationFile, type ActiveTask, type ModelChoice, type ThinkingLevel, type WorkspaceState } from '../app/types';
import { workspaceStore } from '../app/store';
import { IconButton } from '../components/Button';
import { useExitPresence } from '../components/useExitPresence';
import { REDUCED_MOTION, useMedia } from '../app/useMedia';
import { useVoiceInput } from './useVoiceInput';

export interface ComposerRequest { conversationId: string; id: number; text: string; taskId?: string; attachments?: ConversationFile[] }

/** 档位英文文案：弹层大字用全称，pill 小字用缩写以免撑破紧凑胶囊。 */
const THINKING_NAMES: Record<ThinkingLevel, string> = {
  off: 'None', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', max: 'Max',
};
const THINKING_SHORT: Record<ThinkingLevel, string> = {
  off: 'Off', minimal: 'Min', low: 'Low', medium: 'Med', high: 'High', xhigh: 'XHigh', max: 'Max',
};
const THINKING_LABELS: Record<ThinkingLevel, string> = {
  off: '关闭思考', minimal: '最低思考', low: '低思考', medium: '中等思考', high: '高思考', xhigh: '超高思考', max: '最高思考',
};

/**
 * 思考强度滑杆：离散档位。填充止于圆钮中心、由圆钮盖住接缝；圆钮比填充更高，
 * 两端带同色光环，像一颗嵌在轨道里的球。点击/方向键弹性滑入，拖动时轻微跟手延迟
 * 带来重量感，松手回弹并有一次短暂的 settling 脉冲。
 */
const KNOB_R = 14; // 圆钮半径（px）：比填充高，两端探出
function ThinkingSlider({ value, levels, onChange }: { value: ThinkingLevel; levels: readonly ThinkingLevel[]; onChange(level: ThinkingLevel): void }) {
  const track = useRef<HTMLDivElement>(null);
  const drag = useRef<{ moved: boolean } | null>(null);
  const settleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [dragging, setDragging] = useState(false);
  const [settling, setSettling] = useState(false);
  const index = Math.max(0, levels.indexOf(value));
  const last = levels.length - 1;
  const ratio = last > 0 ? index / last : 0;
  // 圆钮中心：轨道内缩一个半径，端点处也不会探出或露出档位点。
  const center = `clamp(${KNOB_R}px, ${ratio * 100}%, calc(100% - ${KNOB_R}px))`;
  // 填充止于圆钮右缘（中心 + 半径），整颗圆钮都落在填充上；用 100% 钳住避免超出轨道。
  const fillWidth = `min(100%, calc(${center} + ${KNOB_R}px))`;
  const atEnd = index === 0 || index === last;
  const pick = (clientX: number) => {
    const rect = track.current?.getBoundingClientRect();
    if (!rect || rect.width <= KNOB_R * 2) return;
    // 按圆钮可移动区间映射指针，拖动时圆钮中心跟着手指。
    const position = Math.min(1, Math.max(0, (clientX - rect.left - KNOB_R) / (rect.width - KNOB_R * 2)));
    onChange(levels[Math.round(position * last)]);
  };
  const release = () => {
    if (!drag.current) return;
    const moved = drag.current.moved;
    drag.current = null;
    setDragging(false);
    // 松手回弹：一次短暂脉冲，给出「延迟落位」的手感。
    if (moved) {
      setSettling(true);
      clearTimeout(settleTimer.current);
      settleTimer.current = setTimeout(() => setSettling(false), 360);
    }
  };
  useEffect(() => () => clearTimeout(settleTimer.current), []);
  return <div className={`thinking-slider ${dragging ? 'dragging' : ''} ${settling ? 'settling' : ''} ${atEnd ? 'at-end' : ''}`} ref={track}
      role="slider" tabIndex={0} aria-label="思考强度"
      aria-valuemin={0} aria-valuemax={last} aria-valuenow={index} aria-valuetext={THINKING_LABELS[value]}
      onPointerDown={(event: ReactPointerEvent) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        // 二次拖动：清掉上一次未结束的 settling，避免 animation 覆盖 dragging 的放大。
        clearTimeout(settleTimer.current);
        if (settling) setSettling(false);
        drag.current = { moved: false };
        pick(event.clientX); // 按下即吸附到目标档，点击立即有反馈
      }}
      onPointerMove={event => {
        if (event.buttons === 0 || !drag.current) return;
        if (!drag.current.moved) { drag.current.moved = true; setDragging(true); }
        pick(event.clientX);
      }}
      onPointerUp={release}
      onPointerCancel={release}
      onKeyDown={event => {
        const step = { ArrowLeft: -1, ArrowRight: 1 } as Record<string, number>;
        if (event.key === 'Home') { onChange(levels[0]); event.preventDefault(); }
        else if (event.key === 'End') { onChange(levels[last]); event.preventDefault(); }
        else if (step[event.key]) {
          onChange(levels[Math.min(last, Math.max(0, index + step[event.key]))]);
          event.preventDefault();
        }
      }}>
      {/* 档位点与圆钮同一钳制坐标；已越过/当前档隐藏，端点档整条隐藏，避免露出小点。 */}
      {levels.map((level, stop) => <span key={level}
        className={`thinking-slider-dot ${stop <= index ? 'passed' : ''}`}
        style={{ left: `clamp(${KNOB_R}px, ${(last > 0 ? stop / last : 0) * 100}%, calc(100% - ${KNOB_R}px))` }} />)}
      <div className="thinking-slider-clip">
        <div className="thinking-slider-fill" style={{ width: fillWidth }} />
      </div>
      <span className="thinking-slider-knob" style={{ left: center }} />
    </div>;
}

const BAR_PITCH = 5;
/** 实时波形：按容器宽度自适应柱数铺满整行，rAF 读取 AnalyserNode 时域 RMS 滚动推送柱高；
    直接写 DOM，避免 60fps 重渲染。 */
function VoiceWaveform({ source, active }: { source: RefObject<AnalyserNode | null>; active: boolean }) {
  const reducedMotion = useMedia(REDUCED_MOTION);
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
    if (!active || reducedMotion) return;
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
        if (bar) bar.style.transform = `scaleY(${(4 + history[index] * 28) / 32})`;
      }
      frame = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(frame);
  }, [active, count, source, reducedMotion]);
  return <div className="voice-bars" ref={wrap} aria-hidden="true">{Array.from({ length: count }, (_, index) =>
    <span key={index} ref={node => { bars.current[index] = node; }} />)}</div>;
}

export function resetComposerDrafts() { resetAttachmentDrafts(); }

export function Composer({ onOpenLibrary, attachmentDraftRef, conversationId, state, activeTask, voiceEnabled, promptRequest, editRequest, onPromptRequestConsumed, onEditRequestConsumed }: {
  onOpenLibrary: OpenLibrary; attachmentDraftRef?: Ref<AttachmentDraft>; conversationId: string; state: WorkspaceState; activeTask?: ActiveTask; voiceEnabled?: boolean;
  onPromptRequestConsumed(): void; onEditRequestConsumed(): void;
  promptRequest?: ComposerRequest; editRequest?: ComposerRequest;
}) {
  const [, setDraftVersion] = useState(0);
  const [model, setModel] = useState(state.model);
  const [thinking, setThinking] = useState<ThinkingLevel>(state.thinkingLevel ?? 'medium');
  const [fast, setFast] = useState<boolean>(state.fast ?? false);
  const [modelDirty, setModelDirty] = useState(false);
  const [thinkingDirty, setThinkingDirty] = useState(false);
  const [fastDirty, setFastDirty] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerView, setPickerView] = useState<'thinking' | 'models'>('thinking');
  const picker = useExitPresence(pickerOpen ? pickerView : undefined);
  const [editing, setEditing] = useState<{ id: number; taskId: string; text: string; files: AttachmentDraft; originalIds: string[] }>();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const fileInput = useRef<HTMLInputElement>(null);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const editFiles = editing?.files;
  const fileDraft = editFiles ?? conversationAttachments(conversationId);
  useImperativeHandle(attachmentDraftRef, () => fileDraft, [fileDraft]);
  const files = useSyncExternalStore(fileDraft.subscribe, fileDraft.snapshot);
  const readyIds = files.flatMap(row => row.ready ? [row.ready.artifactId] : []);
  useEffect(() => () => editFiles?.clear(), [editFiles]);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const pickerRef = useRef<HTMLDivElement>(null);
  const updateSavedDraft = (id: string, next: string | ((current: string) => string)) => {
    const current = getTextDraft(id);
    const value = typeof next === 'function' ? next(current) : next;
    if (value === current) return;
    setTextDraft(id, value);
    setDraftVersion(version => version + 1);
  };
  const draft = editing?.text ?? getTextDraft(conversationId);
  const lastEdit = useRef<number>(undefined);
  const lastPrompt = useRef<number>(undefined);
  const previousConversation = useRef(conversationId);
  const setDraft = (text: string) => {
    if (editing) setEditing({ ...editing, text });
    else updateSavedDraft(conversationId, text);
  };
  const otherActive = activeTask && activeTask.conversationId !== conversationId;
  const busy = state.busy;
  const models: ModelChoice[] = state.models.length ? state.models : [{ id: state.model, name: state.model }];
  const selected = models.find(choice => choice.id === model);
  const modelLabel = selected?.name || model;
  const levels: readonly ThinkingLevel[] = selected?.thinkingLevels?.length ? selected.thinkingLevels : THINKING_LEVELS;
  const supportsFast = !!selected?.supportsFast;

  useEffect(() => { if (!modelDirty) setModel(state.model); }, [state.model, modelDirty]);
  useEffect(() => {
    if (!thinkingDirty) setThinking(clampThinkingLevel(state.thinkingLevel ?? 'medium', levels));
  }, [state.thinkingLevel, thinkingDirty, levels]);
  useEffect(() => { if (!fastDirty) setFast(state.fast ?? false); }, [state.fast, fastDirty]);
  useEffect(() => {
    // 切会话必须清空本地草稿状态与 dirty 标志：否则 A 会话未提交的 model/thinking/fast
    // 会残留并被误提交到 B 会话；清空后上面的同步 effect 会把新会话的值灌入。
    if (previousConversation.current === conversationId) return;
    previousConversation.current = conversationId;
    setEditing(undefined); setError('');
    setModelDirty(false); setThinkingDirty(false); setFastDirty(false);
  }, [conversationId]);
  useEffect(() => {
    if (!promptRequest || promptRequest.conversationId !== conversationId || promptRequest.id === lastPrompt.current) return;
    lastPrompt.current = promptRequest.id;
    updateSavedDraft(conversationId, promptRequest.text);
    setEditing(undefined);
    textarea.current?.focus();
    onPromptRequestConsumed();
  }, [conversationId, promptRequest, onPromptRequestConsumed]);
  useEffect(() => {
    if (!editRequest?.taskId || editRequest.conversationId !== conversationId || editRequest.id === lastEdit.current) return;
    lastEdit.current = editRequest.id;
    setEditing({ id: editRequest.id, taskId: editRequest.taskId, text: editRequest.text,
      files: new AttachmentDraft(conversationId, editRequest.attachments), originalIds: editRequest.attachments?.map(file => file.artifactId) ?? [] });
    requestAnimationFrame(() => { textarea.current?.focus(); textarea.current?.setSelectionRange(editRequest.text.length, editRequest.text.length); });
    onEditRequestConsumed();
  }, [conversationId, editRequest, onEditRequestConsumed]);
  useLayoutEffect(() => {
    if (!textarea.current) return;
    textarea.current.style.height = 'auto';
    textarea.current.style.height = `${Math.min(textarea.current.scrollHeight, 120)}px`;
  }, [draft]);
  useEffect(() => {
    if (!pickerOpen) return;
    const close = (event: PointerEvent) => { if (!pickerRef.current?.contains(event.target as Node)) setPickerOpen(false); };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setPickerOpen(false);
        pickerRef.current?.querySelector<HTMLButtonElement>('.model-pill')?.focus();
      }
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', onKey); };
  }, [pickerOpen]);

  const canSend = (!!draft.trim() || readyIds.length > 0) && readyIds.length === files.length && !submitting && !busy && !otherActive;
  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    const value = draft.trim();
    if (!canSend) return;
    setSubmitting(true); setError('');
    try {
      const originalIds = editing?.originalIds ?? [];
      const changed = originalIds.length !== readyIds.length || originalIds.some((id, i) => id !== readyIds[i]);
      await workspaceStore.send(value, model, thinking, fast && supportsFast, editing?.taskId, changed ? readyIds : undefined);
      for (const row of files) fileDraft.remove(row.key);
      setModelDirty(false); setThinkingDirty(false); setFastDirty(false);
      if (editing) setEditing(current => current?.id === editing.id ? undefined : current);
      else updateSavedDraft(conversationId, current => current === draft ? '' : current);
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setSubmitting(false); textarea.current?.focus(); }
  };
  const cancelEdit = () => {
    setEditing(undefined); textarea.current?.focus();
  };
  // 转写文本追加进输入框并聚焦，供用户修改后再发送；函数式更新避免闭包里的旧草稿。
  const appendTranscript = (text: string) => {
    const append = (value: string) => value && !/\s$/.test(value) ? `${value} ${text}` : value + text;
    if (editing) {
      setEditing(current => current?.id === editing.id ? { ...current, text: append(current.text) } : current);
    } else {
      updateSavedDraft(conversationId, append);
    }
    textarea.current?.focus();
  };
  const voice = useVoiceInput({ enabled: !!voiceEnabled, onText: appendTranscript, onError: setError });
  // 切换模型后，当前档位可能不被新模型支持；钳制到实际可用档，避免显示与生效不一致。
  // fast 仅 GPT 可用：切到不支持的模型时自动关闭，避免 UI 与后端钳制不一致。
  useEffect(() => {
    if (!levels.includes(thinking)) setThinking(clampThinkingLevel(thinking, levels));
    if (!supportsFast && fast) { setFast(false); setFastDirty(true); }
  }, [model, levels, supportsFast]);
  const recording = voice.state !== 'idle';
  return <div className="composer-area">
    <form className={`composer ${editing ? 'editing' : ''} ${draggingFiles ? 'file-dragging' : ''}`} onSubmit={submit}
      onDragOver={event => {
        if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); setDraggingFiles(true); }
      }}
      onDragLeave={event => { if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setDraggingFiles(false); }}
      onDrop={event => {
        if (!event.dataTransfer.files.length) return;
        event.preventDefault(); setDraggingFiles(false);
        if (!submitting) fileDraft.add(event.dataTransfer.files);
      }}
      onPaste={event => {
        if (!event.clipboardData.files.length) return;
        event.preventDefault();
        if (!submitting) fileDraft.add(event.clipboardData.files);
      }}>
      {editing && <div className="edit-banner"><span>修改消息<small>从此处重新生成，后续对话将被替换；手机动作不会撤销</small></span>
        <IconButton label="取消修改消息" onClick={cancelEdit}><X size={15} /></IconButton></div>}
      {!!files.length && <div className="attachment-strip" aria-label="待发送附件">{files.map(row =>
        <div className={'file-chip' + (row.ready && previewKind(row.ready) === 'image' ? ' image-chip' : '')} key={row.key}>
          {row.controller ? <LoaderCircle size={18} className="voice-spinner" aria-label="等待上传完成" /> : <FileThumb url={row.ready && conversationFileUrl(conversationId, row.ready)} file={row.ready} name={row.name} />}
          <span className="file-info"><strong title={row.name}>{row.name}</strong><small>{fileType(row.name, row.ready?.mimeType).label} · {fileSize(row.bytes)}</small>{row.error && <small role="alert">{row.error}</small>}</span>
          {row.ready?.sandboxSyncError && <span tabIndex={0} aria-label="沙盒同步失败" title={'沙盒同步失败：' + row.ready.sandboxSyncError}><TriangleAlert size={15} /></span>}
          {(row.file || row.libraryFileId) && row.error && <IconButton label={'重试 ' + row.name} disabled={submitting}
            onClick={() => fileDraft.retry(row.key)}><RotateCcw size={14} /></IconButton>}
          <IconButton label={'移除 ' + row.name} disabled={submitting} onClick={() => fileDraft.remove(row.key)}><X size={14} /></IconButton>
        </div>)}</div>}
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
          <LibraryPrompt onOpenLibrary={onOpenLibrary} key={conversationId + ':' + (editing?.id ?? '')} inputRef={textarea} value={draft}
            placeholder={otherActive ? '可以起草，等待另一个会话完成后发送…' : '让 Orbit 帮你操作手机…'}
            readOnly={submitting && !!editing} submitting={submitting} onChange={setDraft} onSubmit={() => void submit()}
            onAttach={file => {
              if (!fileDraft.addLibrary(file)) setError('待发送附件中已有「' + file.name + '」');
              else setError('');
            }} />
          <IconButton label="上传文件" disabled={submitting} onClick={() => fileInput.current?.click()}><Plus size={18} /></IconButton>
          <input hidden ref={fileInput} type="file" multiple onChange={event => {
            if (event.target.files) fileDraft.add(event.target.files);
            event.target.value = '';
          }} />
          <div className="composer-tools">
            <div className="select-wrap" ref={pickerRef}>
              <button type="button" className="composer-pill model-pill" disabled={busy || submitting}
                aria-expanded={pickerOpen} aria-label="选择模型与推理强度" title="选择模型与推理强度"
                onClick={() => { if (!pickerOpen) setPickerView('thinking'); setPickerOpen(!pickerOpen); }}>
                <span className="pill-label">{modelLabel}</span>
                <span className="pill-thinking">{THINKING_SHORT[thinking]}</span>
                <ChevronDown size={12} />
              </button>
              {picker.visible && <div className="picker" ref={picker.ref} role="dialog" aria-label="选择模型与推理强度"
                data-state={pickerOpen ? 'open' : 'closed'} inert={!pickerOpen} aria-hidden={!pickerOpen}>
                {picker.visible === 'thinking' ? <>
                  <div className="picker-top">
                    <button type="button"
                      className={`picker-fast ${fast ? 'active' : ''}`}
                      disabled={!supportsFast}
                      aria-label={fast ? '关闭快速模式' : '开启快速模式'}
                      aria-pressed={fast}
                      title={supportsFast ? '快速模式（service_tier=fast，仅 GPT 支持）' : '仅 GPT 模型支持快速模式'}
                      onClick={() => { setFast(value => !value); setFastDirty(true); }}>
                      <Zap size={15} fill={fast ? 'currentColor' : 'none'} />
                    </button>
                    <span className="picker-model">
                      <b>{THINKING_NAMES[thinking]}</b>
                      {state.capabilities.modelSelection &&
                        <button type="button" className="picker-model-link" title="选择模型"
                          onClick={() => setPickerView('models')}>{modelLabel}<ChevronRight size={12} /></button>}
                    </span>
                    <button type="button" className="picker-reset" title="重置为默认思考强度" aria-label="重置为默认思考强度"
                      onClick={() => { setThinking(selected?.defaultThinkingLevel ?? defaultThinkingLevel(levels)); setThinkingDirty(true); }}><RotateCcw size={15} /></button>
                  </div>
                  <ThinkingSlider value={thinking} levels={levels} onChange={level => { setThinking(level); setThinkingDirty(true); }} />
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
              : <button className="send-button" type="submit" disabled={!canSend}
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

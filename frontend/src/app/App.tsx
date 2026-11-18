import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, PanelLeftOpen, PanelRightOpen, X } from 'lucide-react';
import { useWorkspace, workspaceStore } from './store';
import { WorkspaceLayout, type CenterControls } from '../layout/WorkspaceLayout';
import { ConversationList } from '../chat/ConversationList';
import { ConversationView } from '../chat/ConversationView';
import { Composer, type ComposerRequest } from '../chat/Composer';
import { AskPanelView, findPendingAsk } from '../chat/AskPanel';
import { TaskDock } from '../chat/TaskDock';
import { projectEvents } from '../chat/projection';
import { PhonePanel, type LiveTap, type ObservationRequest } from '../device/PhonePanel';
import { Brand } from '../components/Brand';
import { IconButton } from '../components/Button';
import type { ObservationReference } from './types';

export default function App() {
  const workspace = useWorkspace();
  const [actionError, setActionError] = useState('');
  const [promptRequest, setPromptRequest] = useState<ComposerRequest>();
  const [editRequest, setEditRequest] = useState<ComposerRequest>();
  const [deviceView, setDeviceView] = useState<'live' | 'observation'>('live');
  const [observationRequest, setObservationRequest] = useState<ObservationRequest>();
  const [liveTap, setLiveTap] = useState<LiveTap>();
  const requestId = useRef(0);
  const seen = useRef<Record<string, number>>({});
  const selectedId = workspace.selectedId;
  const data = selectedId ? workspace.data[selectedId] : undefined;
  const summary = selectedId ? workspace.conversations[selectedId] : undefined;
  const projection = useMemo(() => projectEvents(data?.events ?? []), [data?.events]);

  useEffect(() => { void workspaceStore.start(); return () => workspaceStore.dispose(); }, []);
  const create = useCallback(async () => {
    setActionError('');
    try { await workspaceStore.create(); } catch (error) { setActionError(error instanceof Error ? error.message : String(error)); }
  }, []);
  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); void create(); }
    };
    document.addEventListener('keydown', listener); return () => document.removeEventListener('keydown', listener);
  }, [create]);
  useEffect(() => { setObservationRequest(undefined); setDeviceView('live'); setLiveTap(undefined); }, [selectedId]);
  useEffect(() => {
    if (!selectedId || !data) return;
    const previous = seen.current[selectedId];
    seen.current[selectedId] = data.latest;
    if (previous === undefined) return;
    const tap = data.events.filter(event => event.sequence > previous && event.event === 'tool_execution_start' && event.tool === 'phone_tap').at(-1);
    if (!tap) return;
    const args = (tap.args ?? {}) as Record<string, unknown>;
    const image = projection.screens[String(args.observationId)];
    if (image) setLiveTap({ x: Number(args.x), y: Number(args.y), image, timestamp: tap.timestamp });
  }, [selectedId, data?.latest, projection.screens]);

  const conversations = useMemo(() => Object.values(workspace.conversations).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)), [workspace.conversations]);
  const latestObservation = useMemo(() => {
    const event = data?.events.findLast(item => item.observation);
    return event?.observation as ObservationReference | undefined;
  }, [data?.events]);
  const state = data?.snapshot;
  const pendingAsk = useMemo(() => findPendingAsk(projection), [projection]);
  // 任务进度坞绑定最后一条回复：有 taskState 才显示；新任务未发布计划前自动隐藏，避免旧计划残留。
  const taskReply = useMemo(() => {
    for (let index = projection.items.length - 1; index >= 0; index--) {
      const item = projection.items[index];
      if (item.type === 'reply') return item.reply.taskState ? item.reply : undefined;
    }
    return undefined;
  }, [projection]);

  const exportEvents = () => {
    if (!data) return;
    const url = URL.createObjectURL(new Blob([data.events.map(event => JSON.stringify(event)).join('\n')], { type: 'application/x-ndjson' }));
    const link = document.createElement('a'); link.href = url; link.download = `orbit-${summary?.title ?? 'events'}-${new Date().toISOString().replaceAll(':', '-')}.jsonl`;
    link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const openObservation = (reference: ObservationReference, taps: ObservationRequest['taps']) => {
    setObservationRequest({ reference, taps }); setDeviceView('observation');
  };

  if (!workspace.ready) return <div className="app-loading"><Brand /><span className="loading-spinner" /><p>正在连接你的个人工作台…</p></div>;
  return <div className="app-shell">
    {(workspace.error || actionError) && <div className="global-notice" role="alert"><AlertCircle size={15} /><span>{actionError || workspace.error}</span>
      <IconButton label="关闭错误提示" onClick={() => { setActionError(''); workspaceStore.clearError(); }}><X size={15} /></IconButton></div>}
    <WorkspaceLayout
      sidebar={onToggle => <ConversationList conversations={conversations} selectedId={selectedId} connection={workspace.connection}
        maxTitleLength={workspace.titleMaxLength}
        onSelect={id => workspaceStore.select(id)} onCreate={() => void create()} onCollapse={onToggle} onExport={exportEvents}
        onRename={async (id, title) => { setActionError(''); try { await workspaceStore.rename(id, title); } catch (error) { setActionError(error instanceof Error ? error.message : String(error)); throw error; } }}
        onDelete={async id => { setActionError(''); try { await workspaceStore.delete(id); } catch (error) { setActionError(error instanceof Error ? error.message : String(error)); throw error; } }} />}
      device={onToggle => selectedId ? <PhonePanel conversationId={selectedId} view={deviceView} onViewChange={setDeviceView}
        observationRequest={observationRequest} latestObservation={latestObservation} liveTap={liveTap} onCollapse={onToggle} /> : <aside />}
      center={(controls: CenterControls) => <section className="chat-panel" aria-label="对话与执行">
        <IconButton className="edge-toggle edge-left compact-only" label="会话历史" onClick={controls.onToggleLeft}><PanelLeftOpen size={18} /></IconButton>
        {controls.leftCollapsed && <IconButton className="edge-toggle edge-left desktop-only" label="展开会话栏" onClick={controls.onToggleLeft}><PanelLeftOpen size={18} /></IconButton>}
        {controls.rightCollapsed && <IconButton className="edge-toggle edge-right" label="展开手机栏" onClick={controls.onToggleRight}><PanelRightOpen size={18} /></IconButton>}
        {workspace.connection === 'reconnecting' && <div className="connection-notice">工作台连接中断，正在重连。后台任务可能仍在运行，请勿重复发送。</div>}
        {selectedId && data && state ? <>
          <ConversationView conversationId={selectedId} projection={projection} editingEnabled={state.capabilities.messageEditing}
            onPrompt={text => setPromptRequest({ id: ++requestId.current, text })}
            onEdit={({ text, taskId }) => setEditRequest({ id: ++requestId.current, text, taskId })}
            onObservation={openObservation} />
          <div className="composer-dock">
            {taskReply && <TaskDock key={taskReply.taskId} reply={taskReply} />}
            {pendingAsk && <AskPanelView card={pendingAsk} onAnswer={(callId, answer) => workspaceStore.answer(callId, answer)} />}
            <Composer conversationId={selectedId} state={state} activeTask={workspace.activeTask}
              cacheText={projection.cache ? `缓存读取 ${projection.cache.toLocaleString()} tokens` : '同一会话内保留上下文'}
              voiceEnabled={workspace.asrEnabled}
              promptRequest={promptRequest} editRequest={editRequest} />
          </div>
        </> : <div className="conversation-loading"><span className="loading-spinner" /><p>正在读取会话…</p></div>}
      </section>} />
  </div>;
}

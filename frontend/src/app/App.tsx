import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, Archive, ArchiveRestore, PanelLeftOpen, PanelRightOpen, X } from 'lucide-react';
import { api } from './api';
import { estimateBrowserViewport } from '../environment/BrowserStage';
import { useWorkspace, workspaceStore } from './store';
import { WorkspaceLayout, type CenterControls, type RightPanelRequest } from '../layout/WorkspaceLayout';
import { AppRail, type AppNav } from '../layout/AppRail';
import { ConversationStage } from '../chat/ConversationStage';
import type { ExclusiveResourceKind, LibraryFile, ResolveTaskSideEffectInput } from './types';
import { FileLibrary } from '../chat/FileLibrary';
import { conversationAttachments, type AttachmentDraft } from '../chat/attachmentDraft';
import { ConversationList } from '../chat/ConversationList';
import { ConversationView } from '../chat/ConversationView';
import { Composer, type ComposerRequest } from '../chat/Composer';
import { AskPanelView, findPendingAsk } from '../chat/AskPanel';
import { AsyncTaskPanel } from '../chat/AsyncTaskPanel';
import { AsyncTaskSideChat } from '../chat/AsyncTaskSideChat';
import { TaskDock } from '../chat/TaskDock';
import { TraceDock, HEIGHT_DEFAULT } from '../chat/TraceDock';
import { TraceSidebar } from '../chat/TraceSidebar';
import { buildConversationTrace, type TraceEntry } from '../chat/trace';
import { readTraceUrl, writeTraceUrl } from '../chat/traceUrl';
import { projectEvents, type ToolCall } from '../chat/projection';
import { type LiveGesture } from '../device/PhonePanel';
import { EnvironmentDrawer } from '../environment/EnvironmentDrawer';
import { TakeoverBanner } from '../environment/TakeoverBanner';
import type { ControllableEnvironment } from '../environment/types';
import { Brand } from '../components/Brand';
import { Button, IconButton } from '../components/Button';

export default function App() {
  const workspace = useWorkspace();
  const [activeNav, setActiveNav] = useState<AppNav>('home');
  const mentionSelection = useRef<{ conversationId: string; draft: AttachmentDraft | null; select(file: LibraryFile): void }>(undefined);
  const navigate = (nav: AppNav) => {
    if (activeNav === nav) return;
    mentionSelection.current = undefined;
    setActiveNav(nav);
    if (nav === 'home') requestAnimationFrame(() => document.getElementById('prompt')?.focus());
  };
  const currentDraft = useRef<AttachmentDraft>(null);
  const [actionError, setActionError] = useState('');
  const [promptRequest, setPromptRequest] = useState<ComposerRequest>();
  const [editRequest, setEditRequest] = useState<ComposerRequest>();
  const [activeEnv, setActiveEnv] = useState<ControllableEnvironment>('phone');
  const [rightCollapsed, setRightCollapsed] = useState(true);
  const [rightRequest, setRightRequest] = useState<RightPanelRequest & { conversationId?: string }>();
  const [liveGesture, setLiveGesture] = useState<LiveGesture>();
  const [sideChatTaskId, setSideChatTaskId] = useState<string>();
  const [unarchivingId, setUnarchivingId] = useState<string>();
  const [trace, setTrace] = useState<{ open: boolean; detail?: TraceEntry; selectedId?: string; fullscreen: boolean; height: number; labelWidth: number }>(() => {
    // 从地址栏还原时间线视图状态；selectedId 是 URL 的真源，detail 在 traceModel 就绪后解析。
    const url = readTraceUrl(location.search);
    return { open: url.open, fullscreen: url.fullscreen, selectedId: url.selectedId, height: HEIGHT_DEFAULT, labelWidth: 220 };
  });
  const lastSelectedRef = useRef<string | undefined>(undefined);
  const requestId = useRef(0);
  const rightReqId = useRef(0);
  const seen = useRef<Record<string, number>>({});
  const selectedId = workspace.selectedId;
  const data = selectedId ? workspace.data[selectedId] : undefined;
  const projection = useMemo(() => projectEvents(data?.events ?? []), [data?.events]);

  useEffect(() => { void workspaceStore.start(); return () => workspaceStore.dispose(); }, []);
  const create = useCallback(async () => {
    setActionError('');
    try { await workspaceStore.create(); setActiveNav('home'); } catch (error) { setActionError(error instanceof Error ? error.message : String(error)); }
  }, []);
  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); void create(); }
    };
    document.addEventListener('keydown', listener); return () => document.removeEventListener('keydown', listener);
  }, [create]);
  // 切换会话时重置时间线；首次选中会话保留从地址栏还原的状态（仅后续切换才重置）。
  useEffect(() => {
    mentionSelection.current = undefined;
    setEditRequest(undefined);
    setPromptRequest(undefined);
    setLiveGesture(undefined);
    setSideChatTaskId(undefined);
    const previous = lastSelectedRef.current;
    lastSelectedRef.current = selectedId;
    if (previous === undefined || previous === selectedId) return; // 首次选中：保留 URL 还原状态
    setTrace(value => ({ ...value, open: false, fullscreen: false, detail: undefined, selectedId: undefined }));
  }, [selectedId]);
  // 捕获最近一次手机动作（点击/按键/滑动），交 phone-stage 做实时可视化。
  const gestureTools: string[] = ['phone_tap', 'phone_key', 'phone_scroll', 'phone_drag'];
  useEffect(() => {
    if (!selectedId || !data) return;
    const previous = seen.current[selectedId];
    seen.current[selectedId] = data.latest;
    if (previous === undefined) return;
    const event = data.events.filter(item => item.sequence > previous
      && item.event === 'tool_execution_start' && gestureTools.includes(item.tool as string)).at(-1);
    if (!event) return;
    const args = (event.args ?? {}) as Record<string, unknown>;
    const timestamp = event.timestamp;
    if (event.tool === 'phone_tap') {
      const image = projection.screens[String(args.observationId)];
      if (image) setLiveGesture({ kind: 'tap', x: Number(args.x), y: Number(args.y), image, timestamp });
    } else if (event.tool === 'phone_key') {
      setLiveGesture({ kind: 'key', key: String(args.key ?? ''), timestamp });
    } else if (event.tool === 'phone_scroll') {
      const half = (Number(args.distance) || 0.5) / 2;
      const [startX, startY, endX, endY] = args.direction === 'down' ? [0.5, 0.5 - half, 0.5, 0.5 + half]
        : args.direction === 'left' ? [0.5 + half, 0.5, 0.5 - half, 0.5]
        : args.direction === 'right' ? [0.5 - half, 0.5, 0.5 + half, 0.5]
        : [0.5, 0.5 + half, 0.5, 0.5 - half];
      setLiveGesture({ kind: 'swipe', startX, startY, endX, endY, timestamp });
    } else {
      setLiveGesture({ kind: 'swipe', startX: Number(args.startX), startY: Number(args.startY),
        endX: Number(args.endX), endY: Number(args.endY),
        durationMs: Number(args.durationMs) || undefined, holdMs: Number(args.holdMs) || undefined, timestamp });
    }
  }, [selectedId, data?.latest, projection.screens]);

  const conversations = useMemo(() => Object.values(workspace.conversations).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)), [workspace.conversations]);
  const state = data?.snapshot;
  const lastPreparedViewport = useRef<string>(undefined);
  const pendingAsk = useMemo(() => findPendingAsk(projection), [projection]);
  // 任务进度坞绑定最后一条回复：有 taskState 才显示；新任务未发布计划前自动隐藏，避免旧计划残留。
  const taskReply = useMemo(() => {
    for (let index = projection.items.length - 1; index >= 0; index--) {
      const item = projection.items[index];
      if (item.type === 'reply') return item.reply.taskState ? item.reply : undefined;
    }
    return undefined;
  }, [projection]);
  // 诊断时间线覆盖会话内全部轮次；状态/计时摘要仍绑定最近一轮。
  const traceReply = useMemo(() => {
    for (let index = projection.items.length - 1; index >= 0; index--) {
      const item = projection.items[index];
      if (item.type === 'reply') return item.reply;
    }
    return undefined;
  }, [projection]);
  const traceModel = useMemo(() => traceReply
    ? buildConversationTrace(data?.events ?? [], projection.items) : undefined,
  [projection.items, traceReply, data?.events]);

  // 懒加载环境门控：仅当前会话实际使用过（或用户持有控制权）的环境才允许打开侧边栏与切换。
  const usedEnvironments = useMemo(() => {
    let browser = Boolean(projection.latestBrowserObservation) || state?.environmentControl?.browser.owner === 'user';
    let phone = Boolean(projection.latestPhoneObservation) || state?.environmentControl?.phone.owner === 'user';
    for (const item of projection.items) {
      if (item.type !== 'reply' || !item.reply.environments) continue;
      for (const env of item.reply.environments) {
        if (env.environment === 'browser') browser = true;
        if (env.environment === 'phone') phone = true;
      }
    }
    return { browser, phone };
  }, [projection.items, projection.latestBrowserObservation, projection.latestPhoneObservation, state?.environmentControl]);

  const availableEnvs = useMemo<ControllableEnvironment[]>(() => {
    const list: ControllableEnvironment[] = [];
    if (usedEnvironments.browser) list.push('browser');
    if (usedEnvironments.phone) list.push('phone');
    return list;
  }, [usedEnvironments]);

  const hasAnyEnvironment = availableEnvs.length > 0;
  const rightEnabled = hasAnyEnvironment || trace.fullscreen;

  // 仅在浏览器尚未激活前预设默认视口，避免折叠态后台改写已在其他标签页或会话中打开的浏览器尺寸。
  useEffect(() => {
    if (!rightCollapsed) lastPreparedViewport.current = undefined;
    if (!selectedId || !rightCollapsed || state?.busy !== false || usedEnvironments.browser) return;
    const controller = new AbortController();
    let pending: string | undefined;
    let timer: ReturnType<typeof setTimeout>;
    const sync = () => {
      const target = estimateBrowserViewport(window.innerWidth, window.innerHeight);
      if (!target) return;
      const size = `${selectedId}/${target.width}x${target.height}`;
      if (size === lastPreparedViewport.current) return;
      lastPreparedViewport.current = pending = size;
      void api.resizeBrowserViewport(selectedId, target, controller.signal).then(() => {
        if (pending === size) pending = undefined;
      }, () => {
        if (!controller.signal.aborted && lastPreparedViewport.current === size) lastPreparedViewport.current = undefined;
      });
    };
    sync();
    const onResize = () => { clearTimeout(timer); timer = setTimeout(sync, 320); };
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      clearTimeout(timer);
      controller.abort();
      if (pending && lastPreparedViewport.current === pending) lastPreparedViewport.current = undefined;
    };
  }, [selectedId, rightCollapsed, state?.busy, usedEnvironments.browser]);

  useEffect(() => {
    if (trace.fullscreen && selectedId) {
      setRightRequest({ id: ++rightReqId.current, conversationId: selectedId, open: true, preferredWidth: 380, collapseHistory: false });
    }
  }, [trace.fullscreen, selectedId]);

  useEffect(() => {
    if (availableEnvs.length > 0 && !availableEnvs.includes(activeEnv)) {
      setActiveEnv(availableEnvs[0]);
    }
  }, [availableEnvs, activeEnv]);

  // 地址栏还原的 selectedId 在 traceModel 就绪后解析为可展示的 detail。
  useEffect(() => {
    if (!trace.selectedId) return;
    const entry = traceModel?.entries.get(trace.selectedId);
    if (entry) setTrace(value => ({ ...value, detail: entry }));
  }, [trace.selectedId, traceModel]);
  // 时间线视图状态写入地址栏；只改 query，不动会话路由，用 replaceState 避免污染前进后退。
  useEffect(() => {
    const search = writeTraceUrl(location.search, { open: trace.open, fullscreen: trace.fullscreen, selectedId: trace.selectedId });
    if (search !== location.search) history.replaceState(history.state, '', location.pathname + search + location.hash);
  }, [trace.open, trace.fullscreen, trace.selectedId]);

  const openEnvironment = useCallback((env: ControllableEnvironment) => {
    if (!usedEnvironments[env]) return;
    setActiveEnv(env);
    setRightRequest({
      id: ++rightReqId.current,
      conversationId: selectedId,
      open: true,
      preferredWidth: env === 'browser' ? '65%' : 350,
    });
  }, [usedEnvironments, selectedId]);

  const attachFromLibrary = (file: LibraryFile) => {
    if (!selectedId) return;
    const mention = mentionSelection.current;
    if (mention?.conversationId === selectedId && mention.draft === currentDraft.current) {
      mention.select(file);
    } else if (!(currentDraft.current ?? conversationAttachments(selectedId)).addLibrary(file)) {
      setActionError('待发送附件中已有「' + file.name + '」');
    }
    if (trace.fullscreen) setTrace(value => ({ ...value, fullscreen: false }));
    setRightRequest({ id: ++rightReqId.current, conversationId: selectedId, open: false });
    navigate('home');
  };

  const sideChatTask = useMemo(
    () => (sideChatTaskId && data ? data.asyncTasks.find(item => item.taskId === sideChatTaskId) : undefined),
    [sideChatTaskId, data],
  );
  const handleCloseSideChat = useCallback(() => setSideChatTaskId(undefined), []);
  const handleLoadTaskDetail = useCallback(
    (taskId: string) => (selectedId ? workspaceStore.loadTaskDetail(selectedId, taskId) : Promise.resolve(undefined)),
    [selectedId],
  );
  const handleMarkTaskRead = useCallback(
    (taskId: string, runSeq?: number, token?: string) => (selectedId ? workspaceStore.markAsyncTaskRead(selectedId, taskId, runSeq, token) : Promise.resolve(undefined)),
    [selectedId],
  );
  const handleCancelAsyncTask = useCallback(
    (taskId: string, runSeq: number) => workspaceStore.cancelAsyncTask(selectedId!, taskId, runSeq),
    [selectedId],
  );
  const handleSendTaskCommand = useCallback(
    (taskId: string, body: { type: 'steer' | 'follow_up'; text: string; runSeq?: number }) => workspaceStore.sendTaskCommand(selectedId!, taskId, body),
    [selectedId],
  );
  const handleAnswerTaskQuestion = useCallback(
    (taskId: string, questionId: string, answer: string) => workspaceStore.answerTaskQuestion(selectedId!, taskId, questionId, answer),
    [selectedId],
  );
  const handleResolveTaskSideEffect = useCallback(
    (taskId: string, effectId: string, body: ResolveTaskSideEffectInput) =>
      workspaceStore.resolveTaskSideEffect(selectedId!, taskId, effectId, body),
    [selectedId],
  );
  const handleResumeAsyncTask = useCallback(
    (taskId: string, body: { instruction: string; runSeq?: number; capabilities?: ('web' | 'computer' | 'browser' | 'phone')[] }) =>
      workspaceStore.resumeAsyncTask(selectedId!, taskId, body),
    [selectedId],
  );
  const handleImportDeliveryBatch = useCallback(
    (batchId: string) => workspaceStore.importDeliveryBatch(selectedId!, batchId),
    [selectedId],
  );
  const handleResetResourceFence = useCallback(
    (kind: ExclusiveResourceKind) => workspaceStore.resetResourceFence(kind),
    [],
  );
  const handleRetrySync = useCallback(
    () => (selectedId ? workspaceStore.retrySync(selectedId) : Promise.resolve()),
    [selectedId],
  );
  const handleUnarchiveBanner = useCallback(async (id: string) => {
    if (unarchivingId === id) return;
    setActionError('');
    setUnarchivingId(id);
    try {
      await workspaceStore.unarchiveConversation(id);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      setUnarchivingId(current => (current === id ? undefined : current));
    }
  }, [unarchivingId]);

  if (!workspace.ready) return <div className="app-loading"><Brand /><span className="loading-spinner" /><p>正在连接你的个人工作台…</p></div>;
  return <div className="app-shell">
    {(workspace.error || actionError) && <div className="global-notice" role="alert"><AlertCircle size={15} /><span>{actionError || workspace.error}</span>
      <IconButton label="关闭错误提示" onClick={() => { setActionError(''); workspaceStore.clearError(); }}><X size={15} /></IconButton></div>}
    <AppRail active={activeNav} onNavigate={navigate} />
    <WorkspaceLayout
      library={activeNav === 'library' && <FileLibrary onAttach={selectedId ? attachFromLibrary : undefined} />}
      rightEnabled={rightEnabled}
      defaultRightWidth={trace.fullscreen ? 380 : activeEnv === 'browser' ? '65%' : 350}
      conversationId={selectedId}
      rightRequest={rightRequest?.conversationId === selectedId && (rightRequest?.collapseHistory !== false || trace.fullscreen) ? rightRequest : undefined}
      onRightCollapsedChange={setRightCollapsed}
      sidebar={onToggle => <ConversationList conversations={conversations} selectedId={selectedId}
        maxTitleLength={workspace.titleMaxLength}
        onSelect={id => workspaceStore.select(id)} onCreate={() => void create()} onCollapse={onToggle}
        onRename={async (id, title) => { setActionError(''); try { await workspaceStore.rename(id, title); } catch (error) { setActionError(error instanceof Error ? error.message : String(error)); throw error; } }}
        onDelete={async id => { setActionError(''); try { await workspaceStore.delete(id); } catch (error) { setActionError(error instanceof Error ? error.message : String(error)); throw error; } }}
        onArchive={async id => { setActionError(''); try { await workspaceStore.archiveConversation(id); } catch (error) { setActionError(error instanceof Error ? error.message : String(error)); throw error; } }}
        onUnarchive={async id => { setActionError(''); try { await workspaceStore.unarchiveConversation(id); } catch (error) { setActionError(error instanceof Error ? error.message : String(error)); throw error; } }} />}
      device={onToggle => selectedId ? (trace.fullscreen
        ? <aside className="device-panel trace-device-slot">
            <TraceSidebar conversationId={selectedId} entry={trace.detail}
              toolEntries={traceModel ? [...traceModel.entries.values()] : undefined} tools={workspace.tools}
              onJumpToEntry={entry => setTrace(value => ({ ...value, detail: entry, selectedId: entry.id }))}
              onClose={() => setTrace(value => ({ ...value, detail: undefined, selectedId: undefined }))} />
          </aside>
        : <EnvironmentDrawer
            conversationId={selectedId}
            activeEnv={activeEnv}
            availableEnvs={availableEnvs}
            onActiveEnvChange={openEnvironment}
            control={state?.environmentControl}
            onAcquireControl={async env => { await workspaceStore.acquireEnvironmentControl(selectedId, env); }}
            onReleaseControl={async env => { await workspaceStore.releaseEnvironmentControl(selectedId, env); }}
            latestBrowserObservation={projection.latestBrowserObservation}
            liveGesture={liveGesture}
            paused={rightCollapsed || activeNav !== 'home'}
            onCollapse={onToggle}
          />) : <aside />}
      center={(controls: CenterControls) => <main className={activeNav === 'home' ? 'workspace-main chat-panel' : 'chat-panel'} aria-label="对话与执行">
        <IconButton className="edge-toggle edge-left compact-only" label="会话历史" onClick={controls.onToggleLeft}><PanelLeftOpen size={18} /></IconButton>
        {controls.leftCollapsed && <IconButton className="edge-toggle edge-left desktop-only" label="展开会话栏" onClick={controls.onToggleLeft}><PanelLeftOpen size={18} /></IconButton>}
        {rightEnabled && controls.rightCollapsed && <IconButton className="edge-toggle edge-right" label="展开环境面板" onClick={controls.onToggleRight}><PanelRightOpen size={18} /></IconButton>}
        {workspace.connection === 'reconnecting' && <div className="connection-notice">工作台连接中断，正在重连。后台任务可能仍在运行，请勿重复发送。</div>}
        {selectedId && state?.conversation.archived && (
          <div className="archived-conversation-banner" role="status">
            <Archive size={14} className="archived-banner-icon" />
            <span className="archived-banner-text">此会话已归档，自动汇报已暂停</span>
            <Button
              variant="outline"
              size="sm"
              disabled={unarchivingId === selectedId}
              onClick={() => void handleUnarchiveBanner(selectedId)}
            >
              <ArchiveRestore size={12} />
              <span>{unarchivingId === selectedId ? '恢复中…' : '取消归档'}</span>
            </Button>
          </div>
        )}
        {selectedId && data && state ? (trace.fullscreen && traceReply && traceModel
          ? <TraceDock conversationId={selectedId} model={traceModel} reply={traceReply} fullscreen
              open detail={trace.detail} height={trace.height} labelWidth={trace.labelWidth} tools={workspace.tools}
              onToggle={() => setTrace(value => ({ ...value, fullscreen: false, open: false, detail: undefined, selectedId: undefined }))}
              onToggleFullscreen={() => setTrace(value => ({ ...value, fullscreen: false, open: true }))}
              onOpenEntry={entry => setTrace(value => ({ ...value, open: true, detail: entry, selectedId: entry.id }))}
              onCloseDetail={() => setTrace(value => ({ ...value, detail: undefined, selectedId: undefined }))}
              onHeight={height => setTrace(value => ({ ...value, height }))}
              onLabelWidth={width => setTrace(value => ({ ...value, labelWidth: width }))} />
          : <>
          <ConversationStage key={selectedId} empty={!projection.items.length}
            onPrompt={text => setPromptRequest({ id: ++requestId.current, conversationId: selectedId, text })}
            messages={<ConversationView
              conversationId={selectedId}
              projection={projection}
              asyncTasks={data.asyncTasks}
              onOpenAsyncTask={setSideChatTaskId}
              editingEnabled={state.capabilities.messageEditing}
              environmentControl={state.environmentControl}
              previewingEnv={rightCollapsed || trace.fullscreen ? undefined : activeEnv}
              onEdit={message => setEditRequest({ ...message, id: ++requestId.current, conversationId: selectedId })}
              onOpenCall={(card: ToolCall) => setTrace(value => ({ ...value, open: true, detail: { id: card.key, kind: 'tool', card }, selectedId: card.key }))}
              onOpenEnvironment={openEnvironment}
            />}>
            <TakeoverBanner
              control={state.environmentControl}
              drawerCollapsed={rightCollapsed || trace.fullscreen}
              activeEnv={activeEnv}
              onOpenPreview={openEnvironment}
              onRelease={env => {
                void workspaceStore.releaseEnvironmentControl(selectedId, env).catch(error => {
                  setActionError(error instanceof Error ? error.message : String(error));
                });
              }}
            />
            <AsyncTaskPanel
              conversationId={selectedId}
              tasks={data.asyncTasks}
              taskGroups={data.taskGroups}
              archived={Boolean(state.conversation.archived)}
              syncing={Boolean(data.syncing)}
              syncError={data.syncError}
              deferredBatches={data.deferredBatches}
              importingBatchIds={workspace.importingBatchIds}
              resourceFences={workspace.resourceFences ?? data.resourceFences}
              activeTaskId={sideChatTaskId}
              onCancelTask={(taskId, runSeq) => workspaceStore.cancelAsyncTask(selectedId, taskId, runSeq)}
              onOpenTask={task => setSideChatTaskId(task.taskId)}
              onMarkTaskRead={handleMarkTaskRead}
              onImportDeliveryBatch={handleImportDeliveryBatch}
              onResetResourceFence={handleResetResourceFence}
              onRetrySync={handleRetrySync}
            />
            {taskReply && <TaskDock key={taskReply.taskId} reply={taskReply} />}
            {pendingAsk && <AskPanelView card={pendingAsk} onAnswer={(callId, answer) => workspaceStore.answer(callId, answer)} />}
            <Composer onOpenLibrary={select => {
              mentionSelection.current = { conversationId: selectedId, draft: currentDraft.current, select };
              setActiveNav('library');
            }} attachmentDraftRef={currentDraft} conversationId={selectedId} state={state}
              voiceEnabled={workspace.asrEnabled}
              onPromptRequestConsumed={() => setPromptRequest(undefined)} onEditRequestConsumed={() => setEditRequest(undefined)}
              promptRequest={promptRequest} editRequest={editRequest} />
          </ConversationStage>
          {traceReply && traceModel && <TraceDock conversationId={selectedId} model={traceModel} reply={traceReply}
            open={trace.open} fullscreen={trace.fullscreen} detail={trace.detail} height={trace.height} labelWidth={trace.labelWidth}
            tools={workspace.tools}
            onToggle={() => setTrace(value => ({ ...value, open: !value.open }))}
            onToggleFullscreen={() => setTrace(value => ({ ...value, fullscreen: !value.fullscreen, open: true }))}
            onOpenEntry={entry => setTrace(value => ({ ...value, open: true, detail: entry, selectedId: entry.id }))}
            onCloseDetail={() => setTrace(value => ({ ...value, detail: undefined, selectedId: undefined }))}
            onHeight={height => setTrace(value => ({ ...value, height }))}
            onLabelWidth={width => setTrace(value => ({ ...value, labelWidth: width }))} />}
          </>) : <div className="conversation-loading"><span className="loading-spinner" /><p>正在读取会话…</p></div>}
      </main>} />
    {selectedId && sideChatTask && (
      <AsyncTaskSideChat
        key={sideChatTask.taskId}
        conversationId={selectedId}
        task={sideChatTask}
        detail={workspace.taskDetails?.[sideChatTask.taskId]}
        archived={Boolean(state?.conversation.archived)}
        onClose={handleCloseSideChat}
        onLoadDetail={handleLoadTaskDetail}
        onMarkRead={handleMarkTaskRead}
        onCancelTask={handleCancelAsyncTask}
        onSendCommand={handleSendTaskCommand}
        onAnswerQuestion={handleAnswerTaskQuestion}
        onResolveSideEffect={handleResolveTaskSideEffect}
        onResumeTask={handleResumeAsyncTask}
        onResetResourceFence={handleResetResourceFence}
      />
    )}
  </div>;
}

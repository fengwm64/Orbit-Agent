import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import App from './App';
import { initialData, useWorkspace, workspaceStore } from './store';
import type { ConversationSnapshot } from './types';

vi.mock('./store', { spy: true });

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('引用资料后恢复原输入框，首条消息抵达时保留焦点和待发附件', async () => {
  const conversation = { id: 'session', title: '当前会话', createdAt: '', updatedAt: '', model: 'test', status: 'idle', busy: false };
  const snapshot: ConversationSnapshot = {
    workspaceId: 'workspace', conversationId: conversation.id, serverId: 'server', model: 'test', models: [],
    status: 'idle', busy: false, thinkingLevel: 'medium', sequence: 0, conversation, events: [],
    deferredBatches: [], resourceFences: [],
    capabilities: { observations: true, modelSelection: false, messageEditing: true },
  };
  const workspace: ReturnType<typeof useWorkspace> = {
    ready: true, connection: 'online', selectedId: conversation.id, conversations: { session: conversation },
    data: { session: initialData(snapshot) }, taskDetails: {}, titleMaxLength: 80, tools: [],
  };
  vi.mocked(useWorkspace).mockReturnValue(workspace);
  vi.spyOn(workspaceStore, 'start').mockResolvedValue();
  const file = { fileId: 'report', safeName: 'report.csv', name: 'report.csv', mimeType: 'text/csv',
    isImage: false, bytes: 8, previewable: true, createdAt: '2026-12-01', contentUrl: '/files/report' };
  const fetcher = vi.fn(async (url: string) => url === '/api/library/files'
    ? Response.json({ files: [file] }) : Response.json({ ...file, artifactId: 'copy' }));
  vi.stubGlobal('fetch', fetcher);
  const { rerender } = render(<App />);
  const prompt = screen.getByRole('textbox');
  expect(prompt.closest('.conversation-stage')).toHaveClass('is-empty');
  fireEvent.change(prompt, { target: { value: '分析趋势' } });
  const nav = within(screen.getByRole('navigation', { name: '应用导航' }));
  fireEvent.click(nav.getByRole('button', { name: '资料空间' }));
  expect(nav.getByRole('button', { name: '资料空间' })).toHaveAttribute('aria-current', 'page');
  fireEvent.click(await screen.findByRole('button', { name: '引用到当前会话' }));
  expect(nav.getByRole('button', { name: '对话' })).toHaveAttribute('aria-current', 'page');
  expect(screen.queryByRole('region', { name: '资料空间' })).toBeNull();
  await waitFor(() => expect(prompt).toHaveFocus());
  expect(fetcher).toHaveBeenCalledWith('/api/conversations/session/attachments/from-library', expect.objectContaining({ method: 'POST' }));
  workspace.data.session = initialData({ ...snapshot, events: [{ event: 'user_message', taskId: 'task', text: '已发送', sequence: 1, timestamp: '' }] });
  rerender(<App />);
  expect(screen.getByRole('textbox')).toBe(prompt);
  expect(prompt.closest('.conversation-stage')).not.toHaveClass('is-empty');
  expect(prompt).toHaveFocus();
  expect(prompt).toHaveValue('分析趋势');
  expect(screen.getByTitle('report.csv').closest('.file-chip')?.querySelector('.badge-sheet')).toBeInTheDocument();
});

it('多主会话并发：A 会话运行中时，B 会话输入框仍可用且能正常发送消息', async () => {
  const convA = { id: 'a', title: '运行中的会话 A', createdAt: '2026-12-04T09:00:00Z', updatedAt: '2026-12-04T10:00:00Z', model: 'test', status: 'running', busy: true, taskId: 't-a', runningSubagentCount: 2 };
  const convB = { id: 'b', title: '空闲会话 B', createdAt: '2026-12-04T09:00:00Z', updatedAt: '2026-12-04T09:30:00Z', model: 'test', status: 'idle', busy: false };
  const snapA: ConversationSnapshot = {
    workspaceId: 'w', conversationId: 'a', serverId: 's', model: 'test', models: [],
    status: 'running', busy: true, taskId: 't-a', thinkingLevel: 'medium', sequence: 1, conversation: convA, events: [],
    asyncTasks: [], deferredBatches: [], resourceFences: [], capabilities: { observations: true, modelSelection: false, messageEditing: true },
  };
  const snapB: ConversationSnapshot = {
    workspaceId: 'w', conversationId: 'b', serverId: 's', model: 'test', models: [],
    status: 'idle', busy: false, thinkingLevel: 'medium', sequence: 0, conversation: convB, events: [],
    asyncTasks: [], deferredBatches: [], resourceFences: [], capabilities: { observations: true, modelSelection: false, messageEditing: true },
  };
  vi.mocked(useWorkspace).mockReturnValue({
    ready: true, connection: 'online', selectedId: 'b',
    conversations: { a: convA, b: convB },
    data: { a: initialData(snapA), b: initialData(snapB) },
    taskDetails: {},
    titleMaxLength: 80, tools: [],
  });
  vi.spyOn(workspaceStore, 'start').mockResolvedValue();
  const send = vi.spyOn(workspaceStore, 'send').mockResolvedValue();

  render(<App />);
  expect(document.querySelector('.global-busy-note')).toBeNull();
  expect(screen.getByLabelText('2 个后台任务运行中')).toBeInTheDocument();

  const prompt = screen.getByRole('textbox');
  fireEvent.change(prompt, { target: { value: '在 B 会话并发发送' } });
  const sendButton = screen.getByRole('button', { name: '发送' });
  expect(sendButton).toBeEnabled();
  fireEvent.click(sendButton);

  await waitFor(() => expect(send).toHaveBeenCalledWith('在 B 会话并发发送', 'test', 'medium', false, undefined, undefined));
});

it('[M3] 已归档会话顶部展示归档提示条与取消归档按钮，且没有手动派发入口', async () => {
  const archivedConv = {
    id: 'arch', title: '归档会话', createdAt: '2026-12-04T08:00:00Z', updatedAt: '2026-12-04T09:00:00Z',
    model: 'test', status: 'idle', busy: false, archived: true, archivedAt: '2026-12-04T09:05:00Z', deferredReportCount: 1,
  };
  const snap: ConversationSnapshot = {
    workspaceId: 'w', conversationId: 'arch', serverId: 's', model: 'test', models: [],
    status: 'idle', busy: false, thinkingLevel: 'medium', sequence: 0, conversation: archivedConv, events: [],
    asyncTasks: [], deferredBatches: [], resourceFences: [],
    capabilities: { observations: true, modelSelection: false, messageEditing: true },
  };
  vi.mocked(useWorkspace).mockReturnValue({
    ready: true, connection: 'online', selectedId: 'arch',
    conversations: { arch: archivedConv },
    data: { arch: initialData(snap) },
    taskDetails: {},
    resourceFences: [],
    titleMaxLength: 80, tools: [],
  });
  vi.spyOn(workspaceStore, 'start').mockResolvedValue();
  const unarchive = vi.spyOn(workspaceStore, 'unarchiveConversation').mockResolvedValue({
    conversation: { ...archivedConv, archived: false },
    deferredBatches: [],
  });

  render(<App />);
  expect(screen.getByText('此会话已归档，自动汇报已暂停')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '新建后台任务' })).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: '取消归档' }));
  await waitFor(() => expect(unarchive).toHaveBeenCalledWith('arch'));
});

it('[P1-4 & P2-1] 归档态打开侧聊透传 archived 禁用续跑；详情重载失败时禁用旧批次导入并支持重试同步', async () => {
  const archivedConv = {
    id: 'arch-2', title: '归档侧聊会话', createdAt: '2026-12-04T08:00:00Z', updatedAt: '2026-12-04T09:00:00Z',
    model: 'test', status: 'idle', busy: false, archived: true, archivedAt: '2026-12-04T09:05:00Z', deferredReportCount: 0,
  };
  const doneTask = {
    taskId: 'sub-done',
    conversationId: 'arch-2',
    title: '历史完成任务',
    instruction: '输出 **总结**',
    runSeq: 1,
    status: 'completed' as const,
    capabilities: ['web' as const],
    createdAt: '2026-12-04T08:30:00Z',
    updatedAt: '2026-12-04T08:40:00Z',
    summary: '已完成',
    artifacts: [],
  };
  const snapArchived: ConversationSnapshot = {
    workspaceId: 'w', conversationId: 'arch-2', serverId: 's', model: 'test', models: [],
    status: 'idle', busy: false, thinkingLevel: 'medium', sequence: 2, conversation: archivedConv,
    events: [
      { sequence: 1, timestamp: '2026-12-04T08:30:00Z', event: 'tool_execution_end', taskId: 'main-1',
        tool: 'task_create', toolCallId: 'call-1', result: { taskId: 'sub-done' } },
      { sequence: 2, timestamp: '2026-12-04T08:30:01Z', event: 'assistant_message', taskId: 'main-1',
        messageId: 'reply-1', text: '已派发 [背景调研](#subagent-sub-done)。' },
    ],
    asyncTasks: [doneTask], deferredBatches: [], resourceFences: [],
    capabilities: { observations: true, modelSelection: false, messageEditing: true },
  };
  vi.mocked(useWorkspace).mockReturnValue({
    ready: true, connection: 'online', selectedId: 'arch-2',
    conversations: { 'arch-2': archivedConv },
    data: { 'arch-2': initialData(snapArchived) },
    taskDetails: {},
    resourceFences: [],
    titleMaxLength: 80, tools: [],
  });
  vi.spyOn(workspaceStore, 'start').mockResolvedValue();
  vi.spyOn(workspaceStore, 'loadTaskDetail').mockResolvedValue(undefined);
  const resumeSpy = vi.spyOn(workspaceStore, 'resumeAsyncTask');

  const { rerender } = render(<App />);
  fireEvent.click(screen.getByRole('button', { name: '背景调研' }));
  expect(workspaceStore.loadTaskDetail).toHaveBeenCalledWith('arch-2', 'sub-done');
  expect(screen.getByText('总结').tagName).toBe('STRONG');
  expect(screen.getByText('当前会话已归档，取消归档后可续跑或发送指令')).toBeInTheDocument();
  expect(screen.getByLabelText('输入续跑指令')).toBeDisabled();
  expect(screen.getByRole('button', { name: '续跑任务' })).toBeDisabled();
  expect(resumeSpy).not.toHaveBeenCalled();

  // 切换到未归档但详情同步失败的会话，验证禁用旧导入按钮与重试同步联动
  const activeConv = { ...archivedConv, id: 'sync-fail', title: '同步失败会话', archived: false, deferredReportCount: 1 };
  const snapSyncFail: ConversationSnapshot = {
    ...snapArchived,
    conversationId: 'sync-fail',
    conversation: activeConv,
    events: [],
    asyncTasks: [],
    deferredBatches: [{
      batchId: 'batch-stale',
      conversationId: 'sync-fail',
      reason: 'deferred_archived',
      taskIds: ['sub-done'],
      titles: ['旧批次任务'],
      createdAt: '2026-12-04T08:50:00Z',
    }],
  };
  const dataSyncFail = { ...initialData(snapSyncFail), syncing: false, syncError: '服务暂不可用' };
  vi.mocked(useWorkspace).mockReturnValue({
    ready: true, connection: 'online', selectedId: 'sync-fail',
    conversations: { 'sync-fail': activeConv },
    data: { 'sync-fail': dataSyncFail },
    taskDetails: {},
    resourceFences: [],
    titleMaxLength: 80, tools: [],
  });
  const loadSpy = vi.spyOn(workspaceStore, 'load').mockResolvedValue();

  rerender(<App />);
  expect(screen.getByRole('alert')).toHaveTextContent('会话详情同步失败（服务暂不可用），已暂停旧批次导入');
  expect(screen.getByRole('button', { name: '导入并汇总到对话' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: '重试同步' }));
  expect(loadSpy).toHaveBeenCalledWith('sync-fail', true);
});

it('[P1-4 & P1-5] 延迟 bootstrap 挂起与失败禁用导入并支持重试；跨会话切换后在途导入批次依然禁用且不重复提交', async () => {
  const convA = {
    id: 'conv-a', title: '会话 A', createdAt: '2026-12-04T08:00:00Z', updatedAt: '2026-12-04T09:00:00Z',
    model: 'test', status: 'idle', busy: false, archived: false, deferredReportCount: 1,
  };
  const convB = {
    id: 'conv-b', title: '会话 B', createdAt: '2026-12-04T08:00:00Z', updatedAt: '2026-12-04T08:30:00Z',
    model: 'test', status: 'idle', busy: false, archived: false, deferredReportCount: 0,
  };
  const batch1 = {
    batchId: 'batch-1',
    conversationId: 'conv-a',
    reason: 'deferred_archived' as const,
    taskIds: ['sub-1'],
    titles: ['跨会话待导入任务'],
    createdAt: '2026-12-04T08:50:00Z',
  };
  const snapA: ConversationSnapshot = {
    workspaceId: 'w', conversationId: 'conv-a', serverId: 's', model: 'test', models: [],
    status: 'idle', busy: false, thinkingLevel: 'medium', sequence: 0, conversation: convA, events: [],
    asyncTasks: [], deferredBatches: [batch1], resourceFences: [],
    capabilities: { observations: true, modelSelection: false, messageEditing: true },
  };
  const snapB: ConversationSnapshot = {
    ...snapA,
    conversationId: 'conv-b',
    conversation: convB,
    deferredBatches: [],
  };
  const dataA = initialData(snapA);
  const dataB = initialData(snapB);
  vi.spyOn(workspaceStore, 'start').mockResolvedValue();

  // 1. P1-4: bootstrap 挂起期间（syncing=true）导入按钮禁用；失败后进入 syncError 并可通过「重试同步」触发 retrySync
  vi.mocked(useWorkspace).mockReturnValue({
    ready: true, connection: 'reconnecting', selectedId: 'conv-a',
    conversations: { 'conv-a': convA, 'conv-b': convB },
    data: { 'conv-a': { ...dataA, syncing: true, syncError: undefined }, 'conv-b': dataB },
    taskDetails: {},
    resourceFences: [],
    importingBatchIds: [],
    titleMaxLength: 80, tools: [],
  });

  const { rerender } = render(<App />);
  expect(screen.getByText(/正在同步最新会话详情/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '导入并汇总到对话' })).toBeDisabled();

  const retrySpy = vi.spyOn(workspaceStore, 'retrySync').mockResolvedValue();
  vi.mocked(useWorkspace).mockReturnValue({
    ready: true, connection: 'reconnecting', selectedId: 'conv-a',
    error: 'bootstrap 失败',
    conversations: { 'conv-a': convA, 'conv-b': convB },
    data: { 'conv-a': { ...dataA, syncing: false, syncError: 'bootstrap 失败' }, 'conv-b': dataB },
    taskDetails: {},
    resourceFences: [],
    importingBatchIds: [],
    titleMaxLength: 80, tools: [],
  });
  rerender(<App />);
  expect(screen.getByText(/会话详情同步失败（bootstrap 失败）/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '导入并汇总到对话' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: '重试同步' }));
  expect(retrySpy).toHaveBeenCalledWith('conv-a');

  // 2. P1-5: 在会话 A 发起导入 batch-1（在途）-> 切至会话 B（卸载重挂载 AsyncTaskPanel）-> 再切回会话 A，按钮仍禁用且不发第二次请求
  let resolveImport!: (value: { batchId: string; accepted: true }) => void;
  const importSpy = vi.spyOn(workspaceStore, 'importDeliveryBatch').mockImplementation(
    () => new Promise(resolve => { resolveImport = resolve; }),
  );
  vi.mocked(useWorkspace).mockReturnValue({
    ready: true, connection: 'online', selectedId: 'conv-a',
    conversations: { 'conv-a': convA, 'conv-b': convB },
    data: { 'conv-a': dataA, 'conv-b': dataB },
    taskDetails: {},
    resourceFences: [],
    importingBatchIds: [],
    titleMaxLength: 80, tools: [],
  });
  rerender(<App />);

  fireEvent.click(screen.getByRole('button', { name: '导入并汇总到对话' }));
  expect(importSpy).toHaveBeenCalledTimes(1);
  expect(importSpy).toHaveBeenCalledWith('conv-a', 'batch-1');

  // 切至会话 B（store 全局保留 importingBatchIds: ['batch-1']）
  vi.mocked(useWorkspace).mockReturnValue({
    ready: true, connection: 'online', selectedId: 'conv-b',
    conversations: { 'conv-a': convA, 'conv-b': convB },
    data: { 'conv-a': dataA, 'conv-b': dataB },
    taskDetails: {},
    resourceFences: [],
    importingBatchIds: ['batch-1'],
    titleMaxLength: 80, tools: [],
  });
  rerender(<App />);

  // 再切回会话 A：重新挂载后的 AsyncTaskPanel 直接从 store 读取 importingBatchIds，按钮保持禁用且点击无效
  vi.mocked(useWorkspace).mockReturnValue({
    ready: true, connection: 'online', selectedId: 'conv-a',
    conversations: { 'conv-a': convA, 'conv-b': convB },
    data: { 'conv-a': dataA, 'conv-b': dataB },
    taskDetails: {},
    resourceFences: [],
    importingBatchIds: ['batch-1'],
    titleMaxLength: 80, tools: [],
  });
  rerender(<App />);

  const stillImportingBtn = screen.getByRole('button', { name: '导入中…' });
  expect(stillImportingBtn).toBeDisabled();
  fireEvent.click(stillImportingBtn);
  expect(importSpy).toHaveBeenCalledTimes(1);

  resolveImport({ batchId: 'batch-1', accepted: true });
});

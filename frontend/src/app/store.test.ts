import { describe, expect, it, vi } from 'vitest';
import { applyEvent, initialData, upsertAsyncTask, upsertAsyncTaskCommand, WorkspaceStore } from './store';
import type {
  AsyncTaskCommand,
  AsyncTaskEvent,
  AsyncTaskGroupSummary,
  AsyncTaskSummary,
  ConversationSnapshot,
  GlobalWorkspaceEvent,
} from './types';

const summary = { id: 'a', title: 'A', createdAt: 'now', updatedAt: 'now', model: 'model', status: 'running', busy: true };
const snapshot = {
  conversationId: 'a', status: 'idle', busy: false, events: [{ sequence: 1, timestamp: 'now', event: 'user_message', taskId: 'one', text: '第一条' }],
  conversation: summary, deferredBatches: [], resourceFences: [],
} as unknown as ConversationSnapshot;
const live = (sequence: number, name: string, fields: Record<string, unknown> = {}) => ({
  sequence, cursor: sequence, conversationId: 'a', timestamp: 'now', event: name, summary, ...fields,
} as GlobalWorkspaceEvent);

describe('快照与全局 SSE 合并', () => {
  it('按 sequence 去重并同步运行状态', () => {
    const data = initialData(snapshot);
    const running = applyEvent(data, live(2, 'workspace_state', { status: 'running', busy: true }));
    expect(running.latest).toBe(2);
    expect(running.snapshot.status).toBe('running');
    expect(applyEvent(running, live(2, 'workspace_state'))).toBe(running);
  });
  it('rewind 清理旧分支后仍能接收新消息', () => {
    let data = applyEvent(initialData(snapshot), live(2, 'assistant_message', { taskId: 'one', messageId: 'm', text: '旧回复' }));
    data = applyEvent(data, live(3, 'history_rewound', { beforeSequence: 1 }));
    data = applyEvent(data, live(4, 'user_message', { taskId: 'two', text: '新消息' }));
    expect(data.events.filter(event => event.event === 'user_message').map(event => event.text)).toEqual(['新消息']);
    expect(data.latest).toBe(4);
  });
  it('environment_control_changed 即时更新 snapshot.environmentControl', () => {
    const control = {
      browser: { environment: 'browser' as const, owner: 'user' as const, acquiredAt: 'now', pausedAgent: true },
      phone: { environment: 'phone' as const, owner: 'agent' as const, pausedAgent: false },
    };
    const next = applyEvent(initialData(snapshot), live(2, 'environment_control_changed', {
      environment: 'browser',
      owner: 'user',
      acquiredAt: 'now',
      pausedAgent: true,
      environmentControl: control,
    }));
    expect(next.snapshot.environmentControl).toEqual(control);
    expect(next.latest).toBe(2);
  });
});

describe('会话删除与标题更新', () => {
  it('删除当前项选择替代会话并同步手动标题', () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    const replacement = { ...summary, id: 'b', title: '替代会话' };
    internal.state = { ready: true, connection: 'online', titleMaxLength: 80, selectedId: 'a',
      conversations: { a: summary, b: replacement }, data: { a: initialData(snapshot) } };
    internal.receive(live(1, 'conversation_updated', { summary: { ...summary, title: '手动标题' } }));
    expect(internal.state.data.a.snapshot.conversation.title).toBe('手动标题');
    internal.receive(live(2, 'conversation_deleted', { replacementId: 'b' }));
    expect(internal.state.conversations.a).toBeUndefined();
    expect(internal.state.data.a).toBeUndefined();
    expect(internal.state.selectedId).toBe('b');
    expect(localStorage.getItem('orbit.selected-conversation')).toBe('b');
  });
  it('删除前开始的加载不会在返回后复活会话', async () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    internal.state = { ready: true, connection: 'online', titleMaxLength: 80, selectedId: 'a',
      conversations: { a: summary }, data: {} };
    let resolveFetch!: (value: unknown) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise(resolve => { resolveFetch = resolve; })));
    const loading = store.load('a');
    internal.receive(live(2, 'conversation_deleted', { replacementId: 'b' }));
    resolveFetch({ ok: true, json: async () => snapshot });
    await loading;
    expect(internal.state.data.a).toBeUndefined();
    expect(internal.state.conversations.a).toBeUndefined();
    vi.unstubAllGlobals();
  });
});

describe('路由同步保留时间线 query', () => {
  it('启动/校正（replace）保留 trace 参数；切换会话（push）清除，避免旧 sel 串到新会话', () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    const replace = vi.spyOn(history, 'replaceState').mockImplementation(() => {});
    const push = vi.spyOn(history, 'pushState').mockImplementation(() => {});
    vi.spyOn(window, 'location', 'get').mockReturnValue({ ...location, pathname: '/c/a', search: '?foo=1&trace=open&sel=model-5', hash: '' } as Location);

    internal.syncUrl('a', false); // 无需变更路径时早退
    expect(replace).not.toHaveBeenCalled();

    vi.spyOn(window, 'location', 'get').mockReturnValue({ ...location, pathname: '/c/a', search: '?foo=1&trace=open&sel=model-5', hash: '' } as Location);
    internal.syncUrl(undefined, false); // replace：保留 query
    expect(replace).toHaveBeenCalledWith(null, '', '/?foo=1&trace=open&sel=model-5');

    vi.spyOn(window, 'location', 'get').mockReturnValue({ ...location, pathname: '/c/a', search: '?foo=1&trace=open&sel=model-5', hash: '' } as Location);
    internal.syncUrl('b', true); // push：清除时间线参数
    expect(push).toHaveBeenCalledWith(null, '', '/c/b?foo=1');

    vi.restoreAllMocks();
  });
});

it('重生成请求区分沿用、移除与替换附件', async () => {
  const store = new WorkspaceStore();
  const internal = store as any;
  internal.state = { ...internal.state, selectedId: 'a' };
  const fetcher = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ taskId: 'next' }));
  vi.stubGlobal('fetch', fetcher);
  try {
    for (const attachments of [undefined, [], ['new']]) {
      await store.send('修改', 'model', 'medium', false, 'task', attachments);
      const [url, init] = fetcher.mock.calls.at(-1)!;
      expect(url).toBe('/api/conversations/a/messages/task/regenerate');
      const body = JSON.parse(init.body as string);
      if (attachments === undefined) expect(body).not.toHaveProperty('attachments');
      else expect(body.attachments).toEqual(attachments);
    }
  } finally { vi.unstubAllGlobals(); }
});

describe('异步子任务状态、SSE 事件与恢复', () => {
  const makeAsyncTask = (overrides: Partial<AsyncTaskSummary> = {}): AsyncTaskSummary => ({
    taskId: 'sub-1',
    conversationId: 'a',
    title: '检索资料',
    instruction: '搜索并总结文档',
    runSeq: 1,
    status: 'running',
    capabilities: ['web', 'computer'],
    createdAt: '2026-12-04T10:00:00.000Z',
    updatedAt: '2026-12-04T10:00:10.000Z',
    artifacts: [],
    ...overrides,
  });

  it('initialData 兜底缺失的 asyncTasks 并按 createdAt 倒序排列', () => {
    expect(initialData(snapshot).asyncTasks).toEqual([]);
    const older = makeAsyncTask({ taskId: 'old', createdAt: '2026-12-04T09:00:00.000Z' });
    const newer = makeAsyncTask({ taskId: 'new', createdAt: '2026-12-04T11:00:00.000Z' });
    const data = initialData({ ...snapshot, asyncTasks: [older, newer] });
    expect(data.asyncTasks.map(item => item.taskId)).toEqual(['new', 'old']);
  });

  it('WorkspaceStore 正确合并 async_task_created / async_task_updated 与 async_task_report_started', () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    internal.state = {
      ready: true, connection: 'online', titleMaxLength: 80, selectedId: 'a',
      conversations: { a: { ...summary, runningSubagentCount: 0 } },
      data: { a: initialData(snapshot) },
      tools: [],
    };

    const task1 = makeAsyncTask({ taskId: 'sub-1', createdAt: '2026-12-04T10:00:00.000Z' });
    const task2 = makeAsyncTask({ taskId: 'sub-2', title: '第二任务', createdAt: '2026-12-04T10:05:00.000Z' });

    // sequence: 0 的带外 SSE 事件也应生效并同步 summary.runningSubagentCount
    internal.receive(live(0, 'async_task_created', {
      task: task1,
      summary: { ...summary, runningSubagentCount: 1 },
    }));
    expect(internal.state.data.a.asyncTasks.map((t: AsyncTaskSummary) => t.taskId)).toEqual(['sub-1']);
    expect(internal.state.conversations.a.runningSubagentCount).toBe(1);

    // 正数 sequence 的事件按创建时间倒序插入并推进 latest
    internal.receive(live(2, 'async_task_created', {
      task: task2,
      summary: { ...summary, runningSubagentCount: 2 },
    }));
    expect(internal.state.data.a.asyncTasks.map((t: AsyncTaskSummary) => t.taskId)).toEqual(['sub-2', 'sub-1']);
    expect(internal.state.data.a.latest).toBe(2);
    expect(internal.state.conversations.a.runningSubagentCount).toBe(2);

    // async_task_updated 按 taskId 原子更新状态、摘要、工件与 summary
    const updated1 = makeAsyncTask({
      taskId: 'sub-1',
      status: 'completed',
      updatedAt: '2026-12-04T10:06:00.000Z',
      summary: '已完成整理',
      deliveryState: 'pending',
      artifacts: [{
        artifactId: 'art-1', name: 'out.md', mimeType: 'text/markdown', bytes: 120,
        contentUrl: '/api/conversations/a/artifacts/art-1/content', grantedToParent: true,
      }],
    });
    internal.receive(live(3, 'async_task_updated', {
      task: updated1,
      summary: { ...summary, runningSubagentCount: 1 },
    }));
    const stored = internal.state.data.a.asyncTasks.find((t: AsyncTaskSummary) => t.taskId === 'sub-1');
    expect(stored.status).toBe('completed');
    expect(stored.summary).toBe('已完成整理');
    expect(stored.artifacts).toHaveLength(1);
    expect(internal.state.conversations.a.runningSubagentCount).toBe(1);

    // async_task_report_started 兼容不报错且保留 asyncTasks
    internal.receive(live(4, 'async_task_report_started', {
      batchId: 'batch-1',
      taskIds: ['sub-1'],
      summary: { ...summary, runningSubagentCount: 1 },
    }));
    expect(internal.state.data.a.latest).toBe(4);
    expect(internal.state.data.a.asyncTasks).toHaveLength(2);
  });

  it('recover 重新拉取快照后完整恢复当前会话的 asyncTasks', async () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    const recoveredTask = makeAsyncTask({ taskId: 'sub-recovered', status: 'queued' });
    const recoveredSummary = { ...summary, runningSubagentCount: 1 };
    internal.state = {
      ready: true, connection: 'reconnecting', titleMaxLength: 80, selectedId: 'a',
      conversations: { a: summary }, data: { a: initialData(snapshot) }, tools: [],
    };
    const fetcher = vi.fn(async (url: string) => {
      if (url === '/api/bootstrap') {
        return Response.json({
          serverId: 's', cursor: 10, conversations: [recoveredSummary],
          models: [], tools: [], capabilities: { observations: true, modelSelection: true, messageEditing: true },
        });
      }
      if (url === '/api/conversations/a') {
        return Response.json({ ...snapshot, conversation: recoveredSummary, asyncTasks: [recoveredTask] });
      }
      throw new Error('unexpected ' + url);
    });
    vi.stubGlobal('fetch', fetcher);
    try {
      await store.recover();
      expect(internal.state.data.a.asyncTasks).toEqual([recoveredTask]);
      expect(internal.state.conversations.a.runningSubagentCount).toBe(1);
    } finally { vi.unstubAllGlobals(); }
  });

  it('[P1-1] 已缓存会话在 recover() 强制重载快照在途时收到较新 SSE 事件，快照返回后不丢失更新且侧栏计数一致', async () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    const initialTask = makeAsyncTask({ taskId: 'sub-1', status: 'queued', version: 1 });
    const cachedSummary = { ...summary, status: 'running', busy: true, runningSubagentCount: 1 };
    const cachedSnapshot = {
      ...snapshot,
      cursor: 10,
      status: 'running',
      busy: true,
      conversation: cachedSummary,
      asyncTasks: [initialTask],
    } as ConversationSnapshot;
    internal.state = {
      ready: true, connection: 'reconnecting', titleMaxLength: 80, selectedId: 'a',
      conversations: { a: cachedSummary }, data: { a: initialData(cachedSnapshot) }, tools: [],
    };

    let resolveConversation!: (value: Response) => void;
    const fetcher = vi.fn((url: string) => {
      if (url === '/api/bootstrap') {
        return Promise.resolve(Response.json({
          serverId: 's', cursor: 10, conversations: [cachedSummary],
          models: [], tools: [], capabilities: { observations: true, modelSelection: true, messageEditing: true },
        }));
      }
      if (url === '/api/conversations/a') {
        return new Promise<Response>(resolve => { resolveConversation = resolve; });
      }
      throw new Error('unexpected ' + url);
    });
    vi.stubGlobal('fetch', fetcher);
    try {
      const recovering = store.recover();
      await vi.waitFor(() => expect(resolveConversation).toBeDefined());

      // 在途期间先后收到旧游标(cursor 10)、新任务完成(cursor 12)与无序先到的 cursor 13 状态变更
      const completedTask = makeAsyncTask({
        taskId: 'sub-1',
        status: 'completed',
        version: 2,
        updatedAt: '2026-12-04T10:02:00.000Z',
        summary: '已完成',
      });
      const addedTask = makeAsyncTask({
        taskId: 'sub-2',
        title: '新增子任务',
        status: 'running',
        version: 1,
        createdAt: '2026-12-04T10:02:01.000Z',
      });
      internal.receive(live(0, 'async_task_updated', {
        cursor: 10,
        task: makeAsyncTask({ taskId: 'sub-1', status: 'queued', version: 1 }),
        summary: { ...cachedSummary, runningSubagentCount: 1 },
      }));
      internal.receive(live(0, 'async_task_updated', {
        cursor: 12,
        task: completedTask,
        summary: { ...cachedSummary, runningSubagentCount: 0 },
      }));
      internal.receive(live(0, 'async_task_created', {
        cursor: 13,
        task: addedTask,
        summary: { ...cachedSummary, runningSubagentCount: 1 },
      }));
      internal.receive(live(2, 'workspace_state', {
        cursor: 14,
        status: 'completed',
        busy: false,
        summary: { ...cachedSummary, status: 'completed', busy: false, runningSubagentCount: 1 },
      }));

      // 延迟返回的快照停留在 cursor 10（仍只有 sub-1 queued、主会话 running）
      resolveConversation(Response.json(cachedSnapshot));
      await recovering;

      const tasks: AsyncTaskSummary[] = internal.state.data.a.asyncTasks;
      expect(tasks.find(t => t.taskId === 'sub-1')?.status).toBe('completed');
      expect(tasks.find(t => t.taskId === 'sub-2')?.status).toBe('running');
      expect(internal.state.data.a.snapshot.status).toBe('completed');
      expect(internal.state.data.a.snapshot.busy).toBe(false);
      expect(internal.state.conversations.a.status).toBe('completed');
      expect(internal.state.conversations.a.busy).toBe(false);
      expect(internal.state.conversations.a.runningSubagentCount).toBe(1);
      expect(internal.state.data.a.snapshot.conversation.runningSubagentCount).toBe(1);
    } finally { vi.unstubAllGlobals(); }
  });

  it('[P1-1] 首次切换会话加载快照在途时收到 SSE 事件，卡片与侧栏 runningSubagentCount 保持一致', async () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    const summaryB = {
      id: 'b', title: 'B', createdAt: 'now', updatedAt: 'now',
      model: 'model', status: 'idle', busy: false, runningSubagentCount: 0,
    };
    const snapshotB = {
      conversationId: 'b', cursor: 20, status: 'idle', busy: false,
      events: [], conversation: summaryB, asyncTasks: [], deferredBatches: [], resourceFences: [],
    } as unknown as ConversationSnapshot;
    internal.state = {
      ready: true, connection: 'online', titleMaxLength: 80, selectedId: 'a',
      conversations: { a: summary, b: summaryB },
      data: { a: initialData(snapshot) },
      tools: [],
    };

    let resolveFetch!: (value: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(resolve => { resolveFetch = resolve; })));
    try {
      const loading = store.load('b');
      // 首次加载在途收到新任务事件（cursor 21 > 快照 cursor 20）
      const runningTask = makeAsyncTask({ taskId: 'sub-b1', conversationId: 'b', status: 'running', version: 1 });
      internal.receive({
        sequence: 0,
        cursor: 21,
        conversationId: 'b',
        timestamp: 'now',
        event: 'async_task_created',
        task: runningTask,
        summary: { ...summaryB, runningSubagentCount: 1 },
      } as GlobalWorkspaceEvent);

      // 快照返回时本身仍是 0 个任务
      resolveFetch(Response.json(snapshotB));
      await loading;

      expect(internal.state.data.b.asyncTasks.map((t: AsyncTaskSummary) => t.taskId)).toEqual(['sub-b1']);
      expect(internal.state.conversations.b.runningSubagentCount).toBe(1);
      expect(internal.state.data.b.snapshot.conversation.runningSubagentCount).toBe(1);
    } finally { vi.unstubAllGlobals(); }
  });

  it('[P1-1] 旧快照延迟返回晚于新 SSE 事件时不回滚新状态（含游标过滤与无游标退化合并）', async () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    const idleSummary = { ...summary, status: 'idle', busy: false, runningSubagentCount: 0 };
    const staleSummary = { ...summary, status: 'running', busy: true, runningSubagentCount: 1 };
    internal.state = {
      ready: true, connection: 'online', titleMaxLength: 80, selectedId: 'a',
      conversations: { a: staleSummary }, data: {}, tools: [],
    };

    // 情况 1：带 cursor 的旧快照延迟返回，按 cursor 升序重放 cursor > snapshot.cursor 的事件
    let resolveWithCursor!: (value: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(resolve => { resolveWithCursor = resolve; })));
    try {
      const loading = store.load('a', true);
      // 故意乱序压入 cursor 32 与 cursor 31，验证按 cursor 升序重放
      internal.receive(live(3, 'workspace_state', {
        cursor: 32,
        status: 'completed',
        busy: false,
        summary: { ...idleSummary, status: 'completed', busy: false, runningSubagentCount: 0 },
      }));
      internal.receive(live(0, 'async_task_updated', {
        cursor: 31,
        task: makeAsyncTask({ taskId: 'sub-1', status: 'completed', version: 2 }),
        summary: { ...staleSummary, runningSubagentCount: 0 },
      }));
      // cursor 29 <= snapshot.cursor 30 的旧事件应被过滤，不回滚
      internal.receive(live(0, 'async_task_updated', {
        cursor: 29,
        task: makeAsyncTask({ taskId: 'sub-1', status: 'queued', version: 1 }),
        summary: { ...staleSummary, runningSubagentCount: 1 },
      }));

      resolveWithCursor(Response.json({
        ...snapshot,
        cursor: 30,
        status: 'running',
        busy: true,
        conversation: staleSummary,
        asyncTasks: [makeAsyncTask({ taskId: 'sub-1', status: 'running', version: 1 })],
      }));
      await loading;

      expect(internal.state.data.a.asyncTasks[0].status).toBe('completed');
      expect(internal.state.data.a.snapshot.status).toBe('completed');
      expect(internal.state.conversations.a.status).toBe('completed');
      expect(internal.state.conversations.a.busy).toBe(false);
      expect(internal.state.conversations.a.runningSubagentCount).toBe(0);

      // 情况 2：无 cursor 的旧快照延迟返回，退化按 sequence/version 合并，同样不回滚新状态
      let resolveWithoutCursor!: (value: Response) => void;
      vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(resolve => { resolveWithoutCursor = resolve; })));
      const reloadNoCursor = store.load('a', true);
      internal.receive(live(0, 'async_task_updated', {
        cursor: 40,
        task: makeAsyncTask({ taskId: 'sub-1', status: 'completed', version: 4, deliveryState: 'reported' }),
        summary: { ...idleSummary, status: 'completed', busy: false, runningSubagentCount: 0 },
      }));
      resolveWithoutCursor(Response.json({
        ...snapshot,
        status: 'running',
        busy: true,
        conversation: staleSummary,
        asyncTasks: [makeAsyncTask({ taskId: 'sub-1', status: 'running', version: 3 })],
      }));
      await reloadNoCursor;

      expect(internal.state.data.a.asyncTasks[0].version).toBe(4);
      expect(internal.state.data.a.asyncTasks[0].status).toBe('completed');
      expect(internal.state.data.a.asyncTasks[0].deliveryState).toBe('reported');
      expect(internal.state.conversations.a.runningSubagentCount).toBe(0);
    } finally { vi.unstubAllGlobals(); }
  });

  it('[P1-2] 完全相同毫秒 updatedAt 下，延迟的旧版 REST 创建/取消回执绝不覆盖新版 SSE', async () => {
    const sameMs = '2026-12-04T10:00:00.000Z';
    const store = new WorkspaceStore();
    const internal = store as any;
    internal.state = {
      ready: true, connection: 'online', titleMaxLength: 80, selectedId: 'a',
      conversations: { a: { ...summary, runningSubagentCount: 0 } },
      data: { a: initialData(snapshot) },
      tools: [],
    };

    let resolveCreate!: (value: Response) => void;
    let resolveCancel!: (value: Response) => void;
    const fetcher = vi.fn((url: string) => {
      if (url === '/api/conversations/a/tasks') {
        return new Promise<Response>(resolve => { resolveCreate = resolve; });
      }
      if (url === '/api/conversations/a/tasks/sub-same-ms/cancel') {
        return new Promise<Response>(resolve => { resolveCancel = resolve; });
      }
      throw new Error('unexpected ' + url);
    });
    vi.stubGlobal('fetch', fetcher);
    try {
      // 1) 创建请求在途，期间先收到同毫秒的 SSE v2 (running)
      const creating = store.createAsyncTask('a', { instruction: '同毫秒测试' });
      const sseRunningV2 = makeAsyncTask({
        taskId: 'sub-same-ms',
        status: 'running',
        version: 2,
        updatedAt: sameMs,
      });
      internal.receive(live(0, 'async_task_updated', {
        cursor: 10,
        task: sseRunningV2,
        summary: { ...summary, runningSubagentCount: 1 },
      }));

      // 延迟返回的 REST 创建回执（同毫秒 updatedAt，version: 1, queued）
      resolveCreate(Response.json({
        task: makeAsyncTask({
          taskId: 'sub-same-ms',
          status: 'queued',
          version: 1,
          updatedAt: sameMs,
        }),
      }));
      await creating;

      expect(internal.state.data.a.asyncTasks[0]).toMatchObject({
        taskId: 'sub-same-ms',
        status: 'running',
        version: 2,
      });

      // 2) 取消请求在途，期间先收到同毫秒的 SSE v3 (completed + reported)
      const cancelling = store.cancelAsyncTask('a', 'sub-same-ms', 1);
      const sseReportedV3 = makeAsyncTask({
        taskId: 'sub-same-ms',
        status: 'completed',
        version: 3,
        deliveryState: 'reported',
        updatedAt: sameMs,
      });
      internal.receive(live(0, 'async_task_updated', {
        cursor: 11,
        task: sseReportedV3,
        summary: { ...summary, runningSubagentCount: 0 },
      }));

      // 延迟返回的 REST 取消回执（同毫秒 updatedAt，version: 2, cancel_requested）
      resolveCancel(Response.json({
        outcome: 'cancel_requested',
        task: makeAsyncTask({
          taskId: 'sub-same-ms',
          status: 'running',
          version: 2,
          cancelRequested: true,
          updatedAt: sameMs,
        }),
      }));
      await cancelling;

      expect(internal.state.data.a.asyncTasks[0]).toMatchObject({
        taskId: 'sub-same-ms',
        status: 'completed',
        version: 3,
        deliveryState: 'reported',
      });
      expect(internal.state.conversations.a.runningSubagentCount).toBe(0);

      // 3) 同版本 REST 回执也不覆盖已有同版本记录
      const existing = [makeAsyncTask({ taskId: 'sub-eq', status: 'running', version: 2, progress: 'SSE 新进度', updatedAt: sameMs })];
      const afterSameVersionRest = upsertAsyncTask(
        existing,
        makeAsyncTask({ taskId: 'sub-eq', status: 'running', version: 2, progress: 'REST 旧进度', updatedAt: sameMs }),
        { source: 'rest' },
      );
      expect(afterSameVersionRest[0].progress).toBe('SSE 新进度');
    } finally { vi.unstubAllGlobals(); }
  });

  it('[P2-2] cancelAsyncTask 返回 cancel_requested 且任务未终态时立即标记 cancelRequested', async () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    const runningTask = makeAsyncTask({ taskId: 'sub-cancel', status: 'running', version: 1 });
    internal.state = {
      ready: true, connection: 'online', titleMaxLength: 80, selectedId: 'a',
      conversations: { a: { ...summary, runningSubagentCount: 1 } },
      data: { a: initialData({ ...snapshot, asyncTasks: [runningTask] }) },
      tools: [],
    };
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      outcome: 'cancel_requested',
      task: makeAsyncTask({ taskId: 'sub-cancel', status: 'running', version: 2 }),
    })));
    try {
      const result = await store.cancelAsyncTask('a', 'sub-cancel', 1);
      expect(result.task.cancelRequested).toBe(true);
      expect(internal.state.data.a.asyncTasks[0].cancelRequested).toBe(true);
      expect(internal.state.data.a.asyncTasks[0].version).toBe(2);
    } finally { vi.unstubAllGlobals(); }
  });

  it('[P2-1] WorkspaceStore.delete 在存在后台子任务时中止删除请求', async () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    internal.state = {
      ready: true, connection: 'online', titleMaxLength: 80, selectedId: 'a',
      conversations: { a: { ...summary, status: 'idle', busy: false, runningSubagentCount: 1 } },
      data: {},
      tools: [],
    };
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    try {
      await expect(store.delete('a')).rejects.toThrow('任务运行中，请先停止再删除会话。');
      expect(fetcher).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it('[P1-1] recover() 按游标重放在途的 conversation_deleted 与 conversation_created，不被旧 bootstrap 覆盖', async () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    const summaryB = { ...summary, id: 'b', title: '会话 B' };
    const summaryC = { ...summary, id: 'c', title: '会话 C' };
    internal.state = {
      ready: true, connection: 'online', titleMaxLength: 80, selectedId: 'b',
      conversations: { a: summary, b: summaryB },
      data: { a: initialData(snapshot) },
      tools: [],
    };
    internal.cursor = 5;

    let resolveBootstrap!: (response: Response) => void;
    const bootstrapGate = new Promise<Response>(resolve => { resolveBootstrap = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      if (input === '/api/bootstrap') return bootstrapGate;
      if (input === '/api/conversations/a') return Response.json({ ...snapshot, cursor: 8 });
      if (input === '/api/conversations/c') return Response.json({ ...snapshot, conversationId: 'c', conversation: summaryC, cursor: 8 });
      throw new Error(`unexpected fetch: ${input}`);
    }));
    try {
      const recovering = store.recover();
      // 旧 bootstrap（cursor: 5，含 [a, b]）在途时，SSE 推送删除 b、新建 c（cursor 6、7）
      internal.receive({
        cursor: 6, sequence: 0, timestamp: '2026-12-04T00:00:05.000Z',
        event: 'conversation_deleted', conversationId: 'b', replacementId: 'a', summary: summaryB,
      });
      internal.receive({
        cursor: 7, sequence: 0, timestamp: '2026-12-04T00:00:06.000Z',
        event: 'conversation_created', conversationId: 'c', summary: summaryC,
      });

      resolveBootstrap(Response.json({
        serverId: 's', cursor: 5,
        conversations: [summary, summaryB],
        models: [], tools: [], capabilities: snapshot.capabilities,
      }));
      await recovering;

      expect(Object.keys(internal.state.conversations).sort()).toEqual(['a', 'c']);
      expect(internal.state.conversations.b).toBeUndefined();
      expect(internal.state.selectedId).toBe('a');
    } finally { vi.unstubAllGlobals(); }
  });

  it('[P1-2] load() 延迟返回的旧快照不会抹掉已受理的 REST createAsyncTask 与 cancelAsyncTask 结果', async () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    const existingTask = makeAsyncTask({ taskId: 'sub-existing', status: 'running', version: 1 });
    internal.state = {
      ready: true, connection: 'online', titleMaxLength: 80, selectedId: 'a',
      conversations: { a: { ...summary, runningSubagentCount: 1 } },
      data: { a: initialData({ ...snapshot, cursor: 10, asyncTasks: [existingTask] }) },
      tools: [],
    };

    let resolveSnapshot!: (response: Response) => void;
    const snapshotGate = new Promise<Response>(resolve => { resolveSnapshot = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      if (input === '/api/conversations/a' && (!init?.method || init.method === 'GET')) return snapshotGate;
      if (input === '/api/conversations/a/tasks' && init?.method === 'POST') {
        return Response.json({ task: makeAsyncTask({ taskId: 'sub-new', title: '新任务', status: 'queued', version: 1 }) });
      }
      if (input === '/api/conversations/a/tasks/sub-existing/cancel' && init?.method === 'POST') {
        return Response.json({
          outcome: 'cancel_requested',
          task: makeAsyncTask({ taskId: 'sub-existing', status: 'running', version: 2, cancelRequested: true }),
        });
      }
      throw new Error(`unexpected fetch: ${input}`);
    }));
    try {
      // 发起较早采样的强制重载快照（只含 sub-existing v1，无 sub-new，无 cancelRequested）
      const loading = store.load('a', true);
      // 快照在途期间，用户经 REST 创建 sub-new 并取消 sub-existing
      await store.createAsyncTask('a', { instruction: '新建后台调研' });
      await store.cancelAsyncTask('a', 'sub-existing', 1);

      // 较早采样的旧快照随后返回
      resolveSnapshot(Response.json({
        ...snapshot,
        cursor: 10,
        conversation: { ...summary, runningSubagentCount: 1 },
        asyncTasks: [existingTask],
      }));
      await loading;

      const tasks = internal.state.data.a.asyncTasks as AsyncTaskSummary[];
      expect(tasks.map(t => t.taskId).sort()).toEqual(['sub-existing', 'sub-new']);
      expect(tasks.find(t => t.taskId === 'sub-existing')).toMatchObject({ version: 2, cancelRequested: true });
      expect(internal.state.conversations.a.runningSubagentCount).toBe(2);
    } finally { vi.unstubAllGlobals(); }
  });

  it('[P1-1] 并发 recover() 时较早的旧 bootstrap 逆序返回不会复活已删除会话', async () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    const summaryB = { ...summary, id: 'b', title: '已删会话 B' };
    internal.state = {
      ready: true, connection: 'online', titleMaxLength: 80, selectedId: 'a',
      conversations: { a: summary, b: summaryB },
      data: { a: initialData(snapshot) },
      tools: [],
    };

    const bootstrapResolvers: Array<(response: Response) => void> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      if (input === '/api/bootstrap') {
        return new Promise<Response>(resolve => { bootstrapResolvers.push(resolve); });
      }
      if (input === '/api/conversations/a') return Response.json({ ...snapshot, cursor: 30 });
      throw new Error(`unexpected fetch: ${input}`);
    }));
    try {
      const first = store.recover();
      const second = store.recover();
      expect(bootstrapResolvers).toHaveLength(2);

      // 第二次 recover 的较新 bootstrap（cursor 30，已移除 B）先返回
      bootstrapResolvers[1](Response.json({
        serverId: 's', cursor: 30,
        conversations: [summary],
        models: [], tools: [], capabilities: snapshot.capabilities,
      }));
      await second;
      expect(Object.keys(internal.state.conversations)).toEqual(['a']);

      // 第一次 recover 的旧 bootstrap（cursor 10，仍含 B）后返回，必须丢弃
      bootstrapResolvers[0](Response.json({
        serverId: 's', cursor: 10,
        conversations: [summary, summaryB],
        models: [], tools: [], capabilities: snapshot.capabilities,
      }));
      await first;
      expect(Object.keys(internal.state.conversations)).toEqual(['a']);
      expect(internal.state.conversations.b).toBeUndefined();
    } finally { vi.unstubAllGlobals(); }
  });

  it('[P1-1] recover() 重载详情期间删除当前选中会话时，会补载未缓存替代会话的详情', async () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    const summaryB = { ...summary, id: 'b', title: '替代会话 B' };
    const snapshotB = { ...snapshot, conversationId: 'b', conversation: summaryB, cursor: 12 };
    internal.state = {
      ready: true, connection: 'online', titleMaxLength: 80, selectedId: 'a',
      conversations: { a: summary, b: summaryB },
      data: { a: initialData(snapshot) },
      tools: [],
    };

    let resolveSnapshotA!: (response: Response) => void;
    const snapshotAGate = new Promise<Response>(resolve => { resolveSnapshotA = resolve; });
    const requested: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      requested.push(input);
      if (input === '/api/bootstrap') {
        return Response.json({
          serverId: 's', cursor: 10,
          conversations: [summary, summaryB],
          models: [], tools: [], capabilities: snapshot.capabilities,
        });
      }
      if (input === '/api/conversations/a') return snapshotAGate;
      if (input === '/api/conversations/b') return Response.json(snapshotB);
      throw new Error(`unexpected fetch: ${input}`);
    }));
    try {
      const recovering = store.recover();
      await vi.waitFor(() => expect(requested).toContain('/api/conversations/a'));

      // 详情重载期间，SSE 删除了当前选中的 a，selectedId 切到未缓存的 b
      internal.receive({
        cursor: 11, sequence: 0, timestamp: '2026-12-04T00:00:05.000Z',
        event: 'conversation_deleted', conversationId: 'a', replacementId: 'b', summary,
      });
      resolveSnapshotA(Response.json({ ...snapshot, cursor: 10 }));
      await recovering;

      expect(internal.state.selectedId).toBe('b');
      expect(internal.state.data.b).toBeDefined();
      expect(internal.state.data.b.snapshot.conversation.title).toBe('替代会话 B');
      expect(requested).toContain('/api/conversations/b');
    } finally { vi.unstubAllGlobals(); }
  });

  it('[P1-1] 并发 recover() 时较早发起但拿到更新游标（30）的 bootstrap 仍能覆盖较晚发起的旧游标（10）', async () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    const summaryB = { ...summary, id: 'b', title: '已删会话 B' };
    internal.state = {
      ready: true, connection: 'online', titleMaxLength: 80, selectedId: 'a',
      conversations: { a: summary, b: summaryB },
      data: { a: initialData(snapshot) },
      tools: [],
    };

    const bootstrapResolvers: Array<(response: Response) => void> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      if (input === '/api/bootstrap') {
        return new Promise<Response>(resolve => { bootstrapResolvers.push(resolve); });
      }
      if (input === '/api/conversations/a') return Response.json({ ...snapshot, cursor: 30 });
      throw new Error(`unexpected fetch: ${input}`);
    }));
    try {
      const first = store.recover();
      const second = store.recover();
      expect(bootstrapResolvers).toHaveLength(2);

      // 第二次发起的 recover 先返回较旧游标（cursor 10，仍含 B）
      bootstrapResolvers[1](Response.json({
        serverId: 's', cursor: 10,
        conversations: [summary, summaryB],
        models: [], tools: [], capabilities: snapshot.capabilities,
      }));
      await second;
      expect(Object.keys(internal.state.conversations).sort()).toEqual(['a', 'b']);

      // 第一次发起的 recover 后返回更新游标（cursor 30，已移除 B），必须生效
      bootstrapResolvers[0](Response.json({
        serverId: 's', cursor: 30,
        conversations: [summary],
        models: [], tools: [], capabilities: snapshot.capabilities,
      }));
      await first;
      expect(Object.keys(internal.state.conversations)).toEqual(['a']);
      expect(internal.state.conversations.b).toBeUndefined();
    } finally { vi.unstubAllGlobals(); }
  });

  it('[P1-1] REST delete() 成功且 SSE 尚未送达时，在途旧 bootstrap 不会复活已删会话', async () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    const summaryB = { ...summary, id: 'b', title: '待删会话 B', busy: false, status: 'idle', runningSubagentCount: 0 };
    internal.state = {
      ready: true, connection: 'online', titleMaxLength: 80, selectedId: 'a',
      conversations: { a: summary, b: summaryB },
      data: { a: initialData(snapshot) },
      tools: [],
    };

    let resolveBootstrap!: (response: Response) => void;
    const bootstrapGate = new Promise<Response>(resolve => { resolveBootstrap = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      if (input === '/api/bootstrap') return bootstrapGate;
      if (input === '/api/conversations/b' && init?.method === 'DELETE') {
        return Response.json({ deletedId: 'b', replacementId: 'a' });
      }
      if (input === '/api/conversations/a') return Response.json({ ...snapshot, cursor: 10 });
      throw new Error(`unexpected fetch: ${input}`);
    }));
    try {
      const recovering = store.recover();
      await store.delete('b');
      expect(internal.state.conversations.b).toBeUndefined();

      // SSE conversation_deleted 尚未到达时，在途旧 bootstrap（仍含 b）返回
      resolveBootstrap(Response.json({
        serverId: 's', cursor: 10,
        conversations: [summary, summaryB],
        models: [], tools: [], capabilities: snapshot.capabilities,
      }));
      await recovering;

      expect(Object.keys(internal.state.conversations)).toEqual(['a']);
      expect(internal.state.conversations.b).toBeUndefined();
    } finally { vi.unstubAllGlobals(); }
  });

  it('[P1] 延迟返回的 REST create() 响应不会复活已被删除的会话', async () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    const summaryB = { ...summary, id: 'b', title: '新建后被删的 B', busy: false, status: 'idle', runningSubagentCount: 0 };
    internal.state = {
      ready: true, connection: 'online', serverId: 's', titleMaxLength: 80, selectedId: 'a',
      conversations: { a: summary },
      data: { a: initialData(snapshot) },
      tools: [],
    };

    let resolveCreate!: (response: Response) => void;
    const createGate = new Promise<Response>(resolve => { resolveCreate = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      if (input === '/api/conversations' && init?.method === 'POST') return createGate;
      if (input === '/api/bootstrap') {
        return Response.json({
          serverId: 's', cursor: 30,
          conversations: [summary],
          models: [], tools: [], capabilities: snapshot.capabilities,
        });
      }
      if (input === '/api/conversations/a') return Response.json({ ...snapshot, cursor: 30 });
      throw new Error(`unexpected fetch: ${input}`);
    }));
    try {
      const creating = store.create();

      // 服务端在 cursor 20 创建 B 后，客户端收到 cursor 21 的删除事件并应用 cursor 30 的 bootstrap
      internal.receive({
        cursor: 21, sequence: 0, timestamp: '2026-12-04T00:00:05.000Z',
        event: 'conversation_deleted', conversationId: 'b', replacementId: 'a', summary: summaryB,
      });
      await store.recover();
      expect(internal.state.conversations.b).toBeUndefined();

      // 延迟放行 cursor 20 的 POST /api/conversations 响应，绝不能复活或选中 B
      resolveCreate(Response.json({
        ...snapshot,
        serverId: 's',
        cursor: 20,
        conversationId: 'b',
        conversation: summaryB,
      }));
      await creating;

      expect(Object.keys(internal.state.conversations)).toEqual(['a']);
      expect(internal.state.conversations.b).toBeUndefined();
      expect(internal.state.data.b).toBeUndefined();
      expect(internal.state.selectedId).toBe('a');
    } finally { vi.unstubAllGlobals(); }
  });

  it('[M2] loadTaskDetail 在途缓冲 async_task_event 与 async_task_command_updated 按 cursor/sequence 合并且不回退命令状态', async () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    const task = makeAsyncTask({ taskId: 'sub-m2', status: 'running', version: 1 });
    internal.state = {
      ready: true, connection: 'online', titleMaxLength: 80, selectedId: 'a',
      conversations: { a: { ...summary, runningSubagentCount: 1, unreadSubagentCount: 0 } },
      data: { a: initialData({ ...snapshot, asyncTasks: [task] }) },
      taskDetails: {},
      tools: [],
    };

    const makeCmd = (overrides: Partial<AsyncTaskCommand> = {}): AsyncTaskCommand => ({
      msgId: 'cmd-1',
      taskId: 'sub-m2',
      runSeq: 1,
      seq: 1,
      type: 'steer',
      source: 'user',
      text: '重点分析价格策略',
      state: 'accepted',
      createdAt: '2026-12-04T10:01:00.000Z',
      updatedAt: '2026-12-04T10:01:00.000Z',
      ...overrides,
    });
    const makeTaskEv = (sequence: number, eventName: string, extra: Record<string, unknown> = {}): AsyncTaskEvent => ({
      sequence,
      timestamp: `2026-12-04T10:01:0${sequence}.000Z`,
      event: eventName,
      taskId: 'sub-m2',
      runSeq: 1,
      ...extra,
    });

    let resolveDetail!: (value: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(resolve => { resolveDetail = resolve; })));
    try {
      const loading = store.loadTaskDetail('a', 'sub-m2');

      // 加载详情在途：收到流式增量事件（seq 3, cursor 52）与命令推进事件（applied, cursor 53）以及过期的旧命令事件（accepted, cursor 48）
      internal.receive(live(0, 'async_task_event', {
        cursor: 52,
        taskId: 'sub-m2',
        runSeq: 1,
        taskEvent: makeTaskEv(3, 'assistant_delta', { messageId: 'm1', delta: '第三段增量' }),
      }));
      internal.receive(live(0, 'async_task_command_updated', {
        cursor: 53,
        taskId: 'sub-m2',
        runSeq: 1,
        command: makeCmd({ state: 'applied', updatedAt: '2026-12-04T10:01:05.000Z' }),
      }));
      internal.receive(live(0, 'async_task_command_updated', {
        cursor: 48,
        taskId: 'sub-m2',
        runSeq: 1,
        command: makeCmd({ state: 'accepted', updatedAt: '2026-12-04T10:01:00.000Z' }),
      }));

      // 详情快照停留在 cursor 50（事件仅到 seq 2，命令停留在 queued_in_sdk）
      resolveDetail(Response.json({
        cursor: 50,
        task,
        events: [
          makeTaskEv(1, 'task_started'),
          makeTaskEv(2, 'assistant_delta', { messageId: 'm1', delta: '前两段' }),
        ],
        commands: [
          makeCmd({ state: 'queued_in_sdk', updatedAt: '2026-12-04T10:01:02.000Z' }),
        ],
      }));
      await loading;

      const detail = internal.state.taskDetails['sub-m2'];
      expect(detail.loaded).toBe(true);
      expect(detail.latestSequence).toBe(3);
      expect(detail.events.map((e: AsyncTaskEvent) => e.sequence)).toEqual([1, 2, 3]);
      expect(detail.commands).toHaveLength(1);
      expect(detail.commands[0].state).toBe('applied');

      // 之后若收到乱序的旧命令回执（queued_in_sdk）或重复 sequence 事件，不得回退或重复
      internal.receive(live(0, 'async_task_command_updated', {
        cursor: 54,
        taskId: 'sub-m2',
        runSeq: 1,
        command: makeCmd({ state: 'queued_in_sdk', updatedAt: '2026-12-04T10:01:01.000Z' }),
      }));
      internal.receive(live(0, 'async_task_event', {
        cursor: 55,
        taskId: 'sub-m2',
        runSeq: 1,
        taskEvent: makeTaskEv(3, 'assistant_delta', { messageId: 'm1', delta: '重复的 seq 3' }),
      }));
      expect(internal.state.taskDetails['sub-m2'].commands[0].state).toBe('applied');
      expect(internal.state.taskDetails['sub-m2'].events).toHaveLength(3);
    } finally { vi.unstubAllGlobals(); }
  });

  it('[M2] upsertAsyncTaskCommand 保持状态单调前进（accepted -> queued_in_sdk -> applied | unapplied）', () => {
    const base: AsyncTaskCommand = {
      msgId: 'c1', taskId: 'sub-1', runSeq: 1, seq: 1, type: 'steer', source: 'user',
      text: '纠偏', state: 'accepted', createdAt: '2026-12-04T10:00:00Z', updatedAt: '2026-12-04T10:00:00Z',
    };
    let list = upsertAsyncTaskCommand([], base);
    list = upsertAsyncTaskCommand(list, { ...base, state: 'queued_in_sdk', updatedAt: '2026-12-04T10:00:01Z' });
    expect(list[0].state).toBe('queued_in_sdk');
    // 不回退到 accepted
    list = upsertAsyncTaskCommand(list, { ...base, state: 'accepted', updatedAt: '2026-12-04T10:00:02Z' });
    expect(list[0].state).toBe('queued_in_sdk');
    // 推进到 unapplied
    list = upsertAsyncTaskCommand(list, { ...base, state: 'unapplied', unappliedReason: '任务结束', updatedAt: '2026-12-04T10:00:03Z' });
    expect(list[0].state).toBe('unapplied');
    expect(list[0].unappliedReason).toBe('任务结束');
    // 不回退到 queued_in_sdk
    list = upsertAsyncTaskCommand(list, { ...base, state: 'queued_in_sdk', updatedAt: '2026-12-04T10:00:04Z' });
    expect(list[0].state).toBe('unapplied');
  });

  it('[M2] async_task_group_updated 单调更新任务组，且 markAsyncTaskRead 同步消除卡片与侧栏 unreadSubagentCount', async () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    const unreadTask = makeAsyncTask({
      taskId: 'sub-unread',
      status: 'completed',
      version: 2,
      unread: true,
      groupId: 'grp-1',
    });
    const openGroup: AsyncTaskGroupSummary = {
      groupId: 'grp-1',
      conversationId: 'a',
      title: '多渠道比价',
      state: 'open',
      members: [{ taskId: 'sub-unread', runSeq: 1 }],
      createdAt: '2026-12-04T10:00:00.000Z',
      updatedAt: '2026-12-04T10:00:00.000Z',
    };
    const data = initialData({ ...snapshot, asyncTasks: [unreadTask], taskGroups: [openGroup] });
    internal.state = {
      ready: true, connection: 'online', titleMaxLength: 80, selectedId: 'a',
      conversations: { a: data.snapshot.conversation },
      data: { a: data },
      taskDetails: {},
      tools: [],
    };

    expect(internal.state.conversations.a.unreadSubagentCount).toBe(1);
    expect(internal.state.data.a.snapshot.conversation.unreadSubagentCount).toBe(1);

    // 组状态单调推进 open -> sealed -> batched，旧状态 open 不回滚
    internal.receive(live(0, 'async_task_group_updated', {
      cursor: 60,
      group: { ...openGroup, state: 'sealed', updatedAt: '2026-12-04T10:01:00.000Z' },
    }));
    expect(internal.state.data.a.taskGroups[0].state).toBe('sealed');
    internal.receive(live(0, 'async_task_group_updated', {
      cursor: 61,
      group: { ...openGroup, state: 'open', updatedAt: '2026-12-04T10:00:30.000Z' },
    }));
    expect(internal.state.data.a.taskGroups[0].state).toBe('sealed');

    // markAsyncTaskRead 消除未读并联动侧栏 unreadSubagentCount -> 0
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe('/api/conversations/a/tasks/sub-unread/read');
      expect(init?.method).toBe('POST');
      return Response.json({
        task: { ...unreadTask, version: 3, unread: false, userReadAt: '2026-12-04T10:05:00.000Z' },
      });
    }));
    try {
      await store.markAsyncTaskRead('a', 'sub-unread', 1);
      expect(internal.state.data.a.asyncTasks[0].unread).toBe(false);
      expect(internal.state.data.a.asyncTasks[0].userReadAt).toBe('2026-12-04T10:05:00.000Z');
      expect(internal.state.conversations.a.unreadSubagentCount).toBe(0);
      expect(internal.state.data.a.snapshot.conversation.unreadSubagentCount).toBe(0);
    } finally { vi.unstubAllGlobals(); }
  });

  it('[M2] sendTaskCommand 遇到 409 task_already_finished 返回结构化结果并更新本地终态任务，resumeAsyncTask 推进代次', async () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    const runningTask = makeAsyncTask({ taskId: 'sub-race', status: 'running', version: 1, runSeq: 1 });
    const finishedTask = makeAsyncTask({ taskId: 'sub-race', status: 'completed', version: 2, runSeq: 1, unread: true });
    const resumedTask = makeAsyncTask({ taskId: 'sub-race', status: 'queued', version: 3, runSeq: 2, unread: false });

    const data = initialData({ ...snapshot, asyncTasks: [runningTask] });
    internal.state = {
      ready: true, connection: 'online', titleMaxLength: 80, selectedId: 'a',
      conversations: { a: data.snapshot.conversation },
      data: { a: data },
      taskDetails: {},
      tools: [],
    };

    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/conversations/a/tasks/sub-race/commands') {
        return new Response(JSON.stringify({
          accepted: false,
          reason: 'task_already_finished',
          message: '任务已结束，无法接收补充指令',
          task: finishedTask,
        }), { status: 409, headers: { 'Content-Type': 'application/json' } });
      }
      if (url === '/api/conversations/a/tasks/sub-race/resume') {
        return Response.json({ task: resumedTask });
      }
      throw new Error('unexpected ' + url);
    }));
    try {
      const result = await store.sendTaskCommand('a', 'sub-race', { type: 'steer', text: '补充导出表格' });
      expect(result.accepted).toBe(false);
      if (!result.accepted) {
        expect(result.reason).toBe('task_already_finished');
        expect(result.message).toBe('任务已结束，无法接收补充指令');
      }
      expect(internal.state.data.a.asyncTasks[0].status).toBe('completed');
      expect(internal.state.conversations.a.unreadSubagentCount).toBe(1);

      const resumed = await store.resumeAsyncTask('a', 'sub-race', { instruction: '补充导出表格' });
      expect(resumed.runSeq).toBe(2);
      expect(internal.state.data.a.asyncTasks[0].runSeq).toBe(2);
      expect(internal.state.conversations.a.runningSubagentCount).toBe(1);
    } finally { vi.unstubAllGlobals(); }
  });

  it('[P2-1 & P2-2] 重连快照的新任务组进度不被旧缓存覆盖，且缺少/不匹配 unreadToken 的迟到已读不清除终态未读', async () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    const staleGroup = {
      groupId: 'grp-1',
      conversationId: 'a',
      title: '论文组',
      state: 'sealed' as const,
      version: 2,
      members: [
        { taskId: 'sub-1', runSeq: 1, status: 'running' as const },
        { taskId: 'sub-2', runSeq: 1, status: 'running' as const },
      ],
      createdAt: '2026-12-04T00:00:00.000Z',
      updatedAt: '2026-12-04T00:01:00.000Z',
    };
    const fresherGroup = {
      ...staleGroup,
      version: 3,
      members: [
        { taskId: 'sub-1', runSeq: 1, status: 'completed' as const },
        { taskId: 'sub-2', runSeq: 1, status: 'running' as const },
      ],
    };
    const terminalTask = makeAsyncTask({
      taskId: 'sub-1',
      runSeq: 1,
      version: 3,
      status: 'completed',
      unread: true,
      unreadToken: 'terminal:2026-12-04T00:02:00.000Z',
    });
    internal.state = {
      ready: true, connection: 'online', serverId: 's', titleMaxLength: 80, selectedId: 'a',
      conversations: { a: { ...summary, unreadSubagentCount: 1 } },
      data: { a: initialData({ ...snapshot, cursor: 5, asyncTasks: [terminalTask], taskGroups: [staleGroup] }) },
      tools: [],
    };

    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      if (input === '/api/conversations/a') {
        return Response.json({
          ...snapshot,
          cursor: 10,
          asyncTasks: [terminalTask],
          taskGroups: [fresherGroup],
        });
      }
      if (input === '/api/conversations/a/tasks/sub-1/read') {
        // 模拟迟到已读响应不带有效 token 或带旧 question token（同 version）
        return Response.json({
          task: { ...terminalTask, unread: false, unreadToken: 'question:old-q' },
        });
      }
      throw new Error(`unexpected fetch: ${input}`);
    }));
    try {
      await store.load('a', true);
      expect(internal.state.data.a.taskGroups[0].members[0].status).toBe('completed');
      expect(internal.state.data.a.taskGroups[0].version).toBe(3);

      // 迟到旧 token 的已读回执（同 version）绝不清除终态未读
      await store.markAsyncTaskRead('a', 'sub-1', 1, 'question:old-q');
      expect(internal.state.data.a.asyncTasks[0].unread).toBe(true);
      expect(internal.state.conversations.a.unreadSubagentCount).toBe(1);
    } finally { vi.unstubAllGlobals(); }
  });

  it('[M3] 归档/取消归档状态流转、deferred_batches_updated 与 importDeliveryBatch 联动', async () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    const convA = { ...summary, id: 'a', busy: false, status: 'idle', archived: false, deferredReportCount: 0 };
    const convB = { ...summary, id: 'b', title: '未加载归档会话', busy: false, status: 'idle', archived: true, deferredReportCount: 0 };
    internal.state = {
      ready: true, connection: 'online', serverId: 's', titleMaxLength: 80, selectedId: 'a',
      conversations: { a: convA, b: convB },
      data: { a: initialData({ ...snapshot, conversation: convA, deferredBatches: [] }) },
      taskDetails: {},
      resourceFences: [],
      tools: [],
    };

    const deferredBatch = {
      batchId: 'batch-arch-1',
      conversationId: 'a',
      reason: 'deferred_archived' as const,
      taskIds: ['sub-1', 'sub-2'],
      titles: ['整理财报', '导出图表'],
      createdAt: '2026-12-04T11:00:00.000Z',
    };
    const archivedBatchB = {
      batchId: 'batch-b-1',
      conversationId: 'b',
      reason: 'deferred_archived' as const,
      taskIds: ['sub-b1'],
      titles: ['后台巡检'],
      createdAt: '2026-12-04T11:02:00.000Z',
    };

    const fetcher = vi.fn(async (input: string, init?: RequestInit) => {
      if (input === '/api/conversations/a/archive' && init?.method === 'POST') {
        return Response.json({
          conversation: { ...convA, archived: true, archivedAt: '2026-12-04T10:50:00.000Z' },
        });
      }
      if (input === '/api/conversations/a/unarchive' && init?.method === 'POST') {
        return Response.json({
          conversation: { ...convA, archived: false, deferredReportCount: 1 },
          deferredBatches: [deferredBatch],
        });
      }
      if (input === '/api/conversations/a/deliveries/batch-arch-1/import' && init?.method === 'POST') {
        return Response.json({ batchId: 'batch-arch-1', accepted: true, deferredBatches: [], deferredReportCount: 0 });
      }
      throw new Error(`unexpected fetch: ${input}`);
    });
    vi.stubGlobal('fetch', fetcher);

    try {
      // 1. 归档会话 A
      await store.archiveConversation('a');
      expect(internal.state.conversations.a.archived).toBe(true);
      expect(internal.state.data.a.snapshot.conversation.archived).toBe(true);

      // 2. 收到已加载会话 A 与未加载会话 B 的 deferred_batches_updated SSE（口径统一为批次数）
      internal.receive({
        cursor: 20, sequence: 0, timestamp: '2026-12-04T11:01:00.000Z',
        event: 'deferred_batches_updated', conversationId: 'a',
        deferredBatches: [deferredBatch],
      } as unknown as GlobalWorkspaceEvent);
      expect(internal.state.data.a.deferredBatches).toEqual([deferredBatch]);
      expect(internal.state.conversations.a.deferredReportCount).toBe(1);

      internal.receive({
        cursor: 21, sequence: 0, timestamp: '2026-12-04T11:02:00.000Z',
        event: 'deferred_batches_updated', conversationId: 'b',
        deferredBatches: [archivedBatchB],
      } as unknown as GlobalWorkspaceEvent);
      expect(internal.state.conversations.b.deferredReportCount).toBe(1);

      // 3. 取消归档会话 A，返回并挂载 deferredBatches
      const unarchived = await store.unarchiveConversation('a');
      expect(unarchived.conversation.archived).toBe(false);
      expect(internal.state.conversations.a.archived).toBe(false);
      expect(internal.state.data.a.deferredBatches).toEqual([deferredBatch]);

      // 4. 导入延迟批次，本地立即移除批次并清零 deferredReportCount
      const imported = await store.importDeliveryBatch('a', 'batch-arch-1');
      expect(imported).toEqual({ batchId: 'batch-arch-1', accepted: true, deferredBatches: [], deferredReportCount: 0 });
      expect(internal.state.data.a.deferredBatches).toEqual([]);
      expect(internal.state.conversations.a.deferredReportCount).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('[P2-2] 含 1 个归档双任务批次 + 1 个历史分支批次时，导入前者后 deferredReportCount 为 1 而非 0', async () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    const archivedTwoTaskBatch = {
      batchId: 'batch-arch-two',
      conversationId: 'a',
      reason: 'deferred_archived' as const,
      taskIds: ['sub-1', 'sub-2'],
      titles: ['双任务一', '双任务二'],
      createdAt: '2026-12-04T11:00:00.000Z',
    };
    const orphanBatch = {
      batchId: 'batch-orphan-1',
      conversationId: 'a',
      reason: 'orphaned_branch' as const,
      taskIds: ['sub-3'],
      titles: ['历史分支调研'],
      createdAt: '2026-12-04T11:05:00.000Z',
    };
    const data = initialData({
      ...snapshot,
      conversation: { ...summary, archived: false },
      deferredBatches: [archivedTwoTaskBatch, orphanBatch],
      resourceFences: [],
    });
    expect(data.snapshot.conversation.deferredReportCount).toBe(2);

    internal.state = {
      ready: true, connection: 'online', serverId: 's', titleMaxLength: 80, selectedId: 'a',
      conversations: { a: data.snapshot.conversation },
      data: { a: data },
      taskDetails: {},
      resourceFences: [],
      tools: [],
    };

    // 即使响应仅返回最小 { batchId, accepted: true }，前端也必须按剩余全部批次数得到 1，而非 0
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      if (input === '/api/conversations/a/deliveries/batch-arch-two/import' && init?.method === 'POST') {
        return Response.json({ batchId: 'batch-arch-two', accepted: true });
      }
      if (input === '/api/conversations/a/deliveries/batch-orphan-1/import' && init?.method === 'POST') {
        return Response.json({
          batchId: 'batch-orphan-1',
          accepted: true,
          deferredBatches: [],
          deferredReportCount: 0,
        });
      }
      throw new Error(`unexpected fetch: ${input}`);
    }));
    try {
      await store.importDeliveryBatch('a', 'batch-arch-two');
      expect(internal.state.data.a.deferredBatches).toEqual([orphanBatch]);
      expect(internal.state.conversations.a.deferredReportCount).toBe(1);
      expect(internal.state.data.a.snapshot.conversation.deferredReportCount).toBe(1);

      await store.importDeliveryBatch('a', 'batch-orphan-1');
      expect(internal.state.data.a.deferredBatches).toEqual([]);
      expect(internal.state.conversations.a.deferredReportCount).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('[P1-4] 旧游标仲裁 GET / reset-fence 晚于更新游标快照或 SSE 到达时严格丢弃，绝不回退封锁态', async () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    const fencedPhone = {
      resource: 'phone' as const,
      fenced: true,
      reason: '首次异常中断',
      fencedUntil: '2026-12-04T12:00:00.000Z',
    };
    const refencedPhone = {
      resource: 'phone' as const,
      fenced: true,
      reason: '二次异常封锁',
      fencedUntil: '2026-12-04T12:30:00.000Z',
    };
    const clearedPhone = { resource: 'phone' as const, fenced: false };
    const idleBrowser = { resource: 'browser' as const, fenced: false };

    internal.state = {
      ready: true, connection: 'online', serverId: 's', titleMaxLength: 80, selectedId: 'a',
      conversations: { a: summary },
      data: { a: initialData({ ...snapshot, resourceFences: [] }) },
      taskDetails: {},
      resourceFences: [],
      tools: [],
    };

    let resolveGet!: (response: Response) => void;
    let resolveReset!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn((input: string, init?: RequestInit) => {
      if (input === '/api/environments/arbitration' && (!init?.method || init.method === 'GET')) {
        return new Promise<Response>(resolve => { resolveGet = resolve; });
      }
      if (input === '/api/environments/phone/reset-fence' && init?.method === 'POST') {
        return new Promise<Response>(resolve => { resolveReset = resolve; });
      }
      if (input === '/api/conversations/a') {
        return Promise.resolve(Response.json({
          ...snapshot,
          cursor: 25,
          resourceFences: [clearedPhone, idleBrowser],
        }));
      }
      throw new Error(`unexpected fetch: ${input}`);
    }));

    try {
      // 1. 发起较早的 GET /api/environments/arbitration（在途）
      const refreshing = store.refreshResourceArbitration();

      // 期间收到 cursor=30 的 SSE 封锁通知
      internal.receive({
        cursor: 30, sequence: 0, timestamp: '2026-12-04T11:10:00.000Z',
        event: 'resource_arbitration_updated',
        resources: [fencedPhone, idleBrowser],
      } as unknown as GlobalWorkspaceEvent);
      expect(internal.state.resourceFences).toEqual([fencedPhone, idleBrowser]);

      // 延迟返回的旧 GET（cursor=20，phone 未封锁）必须严格丢弃
      resolveGet(Response.json({ cursor: 20, resources: [clearedPhone, idleBrowser] }));
      await refreshing;
      expect(internal.state.resourceFences).toEqual([fencedPhone, idleBrowser]);
      expect(internal.state.data.a.resourceFences).toEqual([fencedPhone, idleBrowser]);

      // 旧游标快照（cursor=25）也不得回退 cursor=30 的封锁态
      await store.load('a', true);
      expect(internal.state.resourceFences).toEqual([fencedPhone, idleBrowser]);
      expect(internal.state.data.a.resourceFences).toEqual([fencedPhone, idleBrowser]);

      // 2. 发起 reset-fence（服务端在 cursor=35 复位，随后在 cursor=40 再次封锁并通过 SSE 推送）
      const resetting = store.resetResourceFence('phone');
      internal.receive({
        cursor: 40, sequence: 0, timestamp: '2026-12-04T11:15:00.000Z',
        event: 'resource_arbitration_updated',
        resources: [refencedPhone, idleBrowser],
      } as unknown as GlobalWorkspaceEvent);
      expect(internal.state.resourceFences).toEqual([refencedPhone, idleBrowser]);

      // 迟到的 reset-fence 响应（cursor=35 < 40）绝不回滚 cursor=40 的新封锁
      resolveReset(Response.json({
        cursor: 35,
        resource: clearedPhone,
        resources: [clearedPhone, idleBrowser],
      }));
      await resetting;
      expect(internal.state.resourceFences).toEqual([refencedPhone, idleBrowser]);
      expect(internal.state.data.a.resourceFences).toEqual([refencedPhone, idleBrowser]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('[P1-4] recover() 立即将最新归档态同步到缓存详情并标记 syncing，详情重载失败时保留 syncError 且重试后清除', async () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    const staleBatch = {
      batchId: 'batch-stale-1',
      conversationId: 'a',
      reason: 'deferred_archived' as const,
      taskIds: ['sub-1'],
      titles: ['旧批次'],
      createdAt: '2026-12-04T10:00:00.000Z',
    };
    const oldConv = { ...summary, id: 'a', archived: false, deferredReportCount: 1 };
    const newArchivedConv = {
      ...summary,
      id: 'a',
      archived: true,
      archivedAt: '2026-12-04T11:20:00.000Z',
      deferredReportCount: 2,
    };
    internal.state = {
      ready: true, connection: 'reconnecting', serverId: 's', titleMaxLength: 80, selectedId: 'a',
      conversations: { a: oldConv },
      data: { a: initialData({ ...snapshot, conversation: oldConv, deferredBatches: [staleBatch], resourceFences: [] }) },
      taskDetails: {},
      resourceFences: [],
      tools: [],
    };

    let rejectConversation!: (error: Error) => void;
    let convAttempts = 0;
    vi.stubGlobal('fetch', vi.fn((input: string) => {
      if (input === '/api/bootstrap') {
        return Promise.resolve(Response.json({
          serverId: 's',
          cursor: 50,
          conversations: [newArchivedConv],
          resourceFences: [],
          models: [],
          tools: [],
          capabilities: snapshot.capabilities,
        }));
      }
      if (input === '/api/conversations/a') {
        convAttempts += 1;
        if (convAttempts === 1) {
          return new Promise<Response>((_resolve, reject) => { rejectConversation = reject; });
        }
        return Promise.resolve(Response.json({
          ...snapshot,
          cursor: 50,
          conversation: newArchivedConv,
          deferredBatches: [],
          resourceFences: [],
        }));
      }
      throw new Error(`unexpected fetch: ${input}`);
    }));

    try {
      const recovering = store.recover();
      await vi.waitFor(() => expect(rejectConversation).toBeDefined());

      // bootstrap 应用后、详情仍在重载期间：侧栏与详情归档态已同步一致，且 syncing=true
      expect(internal.state.conversations.a.archived).toBe(true);
      expect(internal.state.conversations.a.archivedAt).toBe('2026-12-04T11:20:00.000Z');
      expect(internal.state.conversations.a.deferredReportCount).toBe(2);
      expect(internal.state.data.a.snapshot.conversation.archived).toBe(true);
      expect(internal.state.data.a.snapshot.conversation.archivedAt).toBe('2026-12-04T11:20:00.000Z');
      expect(internal.state.data.a.snapshot.conversation.deferredReportCount).toBe(2);
      expect(internal.state.data.a.syncing).toBe(true);
      expect(internal.state.data.a.syncError).toBeUndefined();

      // 详情重载失败：清除 syncing、记录 syncError，且仍保持最新归档态（绝不退回旧状态）
      rejectConversation(new Error('详情接口超时'));
      await recovering;
      expect(internal.state.data.a.syncing).toBe(false);
      expect(internal.state.data.a.syncError).toBe('详情接口超时');
      expect(internal.state.data.a.snapshot.conversation.archived).toBe(true);

      // 点击重试同步成功后清除 syncing 与 syncError 并更新 deferredBatches
      await store.load('a', true);
      expect(internal.state.data.a.syncing).toBeFalsy();
      expect(internal.state.data.a.syncError).toBeUndefined();
      expect(internal.state.data.a.deferredBatches).toEqual([]);
      expect(internal.state.conversations.a.deferredReportCount).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('[M3] resource_arbitration_updated 单调更新全局 resourceFences，resetResourceFence 同步解除封锁', async () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    internal.state = {
      ready: true, connection: 'online', serverId: 's', titleMaxLength: 80, selectedId: 'a',
      conversations: { a: summary },
      data: { a: initialData({ ...snapshot, resourceFences: [] }) },
      taskDetails: {},
      resourceFences: [],
      tools: [],
    };

    const fencedPhone = {
      resource: 'phone' as const,
      fenced: true,
      reason: '上次异常中断，需人工确认复位',
      fencedUntil: '2026-12-04T12:00:00.000Z',
    };
    const idleBrowser = {
      resource: 'browser' as const,
      fenced: false,
    };

    // 1. 收到 cursor=30 的全局 resource_arbitration_updated（无 conversationId）
    internal.receive({
      cursor: 30, sequence: 0, timestamp: '2026-12-04T11:10:00.000Z',
      event: 'resource_arbitration_updated',
      resources: [fencedPhone, idleBrowser],
    } as unknown as GlobalWorkspaceEvent);
    expect(internal.state.resourceFences).toEqual([fencedPhone, idleBrowser]);
    expect(internal.state.data.a.resourceFences).toEqual([fencedPhone, idleBrowser]);

    // 2. 更旧游标 cursor=25 不得回退已更新的 resourceFences
    internal.receive({
      cursor: 25, sequence: 0, timestamp: '2026-12-04T11:09:00.000Z',
      event: 'resource_arbitration_updated',
      resources: [{ resource: 'phone', fenced: false }],
    } as unknown as GlobalWorkspaceEvent);
    expect(internal.state.resourceFences).toEqual([fencedPhone, idleBrowser]);

    // 3. resetResourceFence 调用 POST /api/environments/phone/reset-fence 并同步更新
    const clearedPhone = { resource: 'phone' as const, fenced: false };
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      if (input === '/api/environments/phone/reset-fence' && init?.method === 'POST') {
        return Response.json({ resource: clearedPhone });
      }
      throw new Error(`unexpected fetch: ${input}`);
    }));
    try {
      const updated = await store.resetResourceFence('phone');
      expect(updated).toEqual(clearedPhone);
      expect(internal.state.resourceFences).toEqual([clearedPhone, idleBrowser]);
      expect(internal.state.data.a.resourceFences).toEqual([clearedPhone, idleBrowser]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('[P1-4] recover() 在 bootstrap 挂起期间立即置位 syncing，失败时写入 syncError，retrySync 重新发起同步恢复', async () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    const batchA = {
      batchId: 'batch-a',
      conversationId: 'a',
      reason: 'deferred_archived' as const,
      taskIds: ['sub-1'],
      titles: ['归档任务 A'],
      createdAt: '2026-12-04T10:00:00.000Z',
    };
    const convA = { ...summary, id: 'a', archived: false, deferredReportCount: 1 };
    const convB = { ...summary, id: 'b', title: 'B', archived: false, deferredReportCount: 0 };
    internal.state = {
      ready: true, connection: 'reconnecting', serverId: 's', titleMaxLength: 80, selectedId: 'a',
      conversations: { a: convA, b: convB },
      data: {
        a: initialData({ ...snapshot, conversation: convA, deferredBatches: [batchA], resourceFences: [] }),
        b: initialData({ ...snapshot, conversationId: 'b', conversation: convB, deferredBatches: [], resourceFences: [] }),
      },
      taskDetails: {},
      resourceFences: [],
      importingBatchIds: [],
      tools: [],
    };

    let rejectFirstBootstrap!: (error: Error) => void;
    let bootstrapAttempts = 0;
    vi.stubGlobal('fetch', vi.fn((input: string) => {
      if (input === '/api/bootstrap') {
        bootstrapAttempts += 1;
        if (bootstrapAttempts === 1) {
          return new Promise<Response>((_resolve, reject) => { rejectFirstBootstrap = reject; });
        }
        return Promise.resolve(Response.json({
          serverId: 's',
          cursor: 60,
          conversations: [{ ...convA, deferredReportCount: 0 }, convB],
          resourceFences: [],
          models: [],
          tools: [],
          capabilities: snapshot.capabilities,
        }));
      }
      if (input === '/api/conversations/a') {
        return Promise.resolve(Response.json({
          ...snapshot,
          cursor: 60,
          conversation: { ...convA, deferredReportCount: 0 },
          deferredBatches: [],
          resourceFences: [],
        }));
      }
      if (input === '/api/conversations/b') {
        return Promise.resolve(Response.json({
          ...snapshot,
          conversationId: 'b',
          cursor: 60,
          conversation: convB,
          deferredBatches: [],
          resourceFences: [],
        }));
      }
      throw new Error(`unexpected fetch: ${input}`);
    }));

    try {
      const recovering = store.recover();
      // bootstrap 挂起期间：所有已缓存会话立即进入 syncing=true，旧导入按钮不可点
      expect(internal.state.data.a.syncing).toBe(true);
      expect(internal.state.data.a.syncError).toBeUndefined();
      expect(internal.state.data.b.syncing).toBe(true);
      expect(internal.state.data.b.syncError).toBeUndefined();

      // bootstrap 失败：写全局 error，并把所有已缓存会话置为 syncing=false + syncError
      rejectFirstBootstrap(new Error('bootstrap 503'));
      await recovering;
      expect(internal.state.error).toBe('bootstrap 503');
      expect(internal.state.data.a.syncing).toBe(false);
      expect(internal.state.data.a.syncError).toBe('bootstrap 503');
      expect(internal.state.data.b.syncing).toBe(false);
      expect(internal.state.data.b.syncError).toBe('bootstrap 503');

      // 点击「重试同步」：重新发起 bootstrap + 详情同步恢复，并清除 syncError
      await store.retrySync('a');
      expect(bootstrapAttempts).toBe(2);
      expect(internal.state.data.a.syncing).toBeFalsy();
      expect(internal.state.data.a.syncError).toBeUndefined();
      expect(internal.state.data.a.deferredBatches).toEqual([]);
      expect(internal.state.data.b.syncing).toBeFalsy();
      expect(internal.state.data.b.syncError).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('[P1-5] importingBatchIds 提升至 WorkspaceStore：跨会话切换保持在途且同步防重，结束后在 finally 清理', async () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    const batch1 = {
      batchId: 'batch-1',
      conversationId: 'a',
      reason: 'deferred_archived' as const,
      taskIds: ['sub-1'],
      titles: ['待导入任务'],
      createdAt: '2026-12-04T10:00:00.000Z',
    };
    const convA = { ...summary, id: 'a', archived: false, deferredReportCount: 1 };
    const convB = { ...summary, id: 'b', title: 'B', archived: false, deferredReportCount: 0 };
    internal.state = {
      ready: true, connection: 'online', serverId: 's', titleMaxLength: 80, selectedId: 'a',
      conversations: { a: convA, b: convB },
      data: {
        a: initialData({ ...snapshot, conversation: convA, deferredBatches: [batch1], resourceFences: [] }),
        b: initialData({ ...snapshot, conversationId: 'b', conversation: convB, deferredBatches: [], resourceFences: [] }),
      },
      taskDetails: {},
      resourceFences: [],
      importingBatchIds: [],
      tools: [],
    };

    let resolveImport!: (response: Response) => void;
    let importCalls = 0;
    vi.stubGlobal('fetch', vi.fn((input: string, init?: RequestInit) => {
      if (input === '/api/conversations/a/deliveries/batch-1/import' && init?.method === 'POST') {
        importCalls += 1;
        return new Promise<Response>(resolve => { resolveImport = resolve; });
      }
      throw new Error(`unexpected fetch: ${input}`);
    }));

    try {
      // 在会话 A 发起导入 batch-1（在途）
      const p1 = store.importDeliveryBatch('a', 'batch-1');
      expect(internal.state.importingBatchIds).toContain('batch-1');
      expect(importCalls).toBe(1);

      // 切至会话 B 再切回会话 A，importingBatchIds 依然保留 batch-1
      store.select('b');
      expect(internal.state.selectedId).toBe('b');
      expect(internal.state.importingBatchIds).toContain('batch-1');

      store.select('a');
      expect(internal.state.selectedId).toBe('a');
      expect(internal.state.importingBatchIds).toContain('batch-1');

      // 切回后再次调用同一 batchId 直接复用在途 Promise，不发起第二次网络请求
      const p2 = store.importDeliveryBatch('a', 'batch-1');
      expect(p2).toBe(p1);
      expect(importCalls).toBe(1);

      resolveImport(Response.json({ cursor: 12, batchId: 'batch-1', accepted: true, deferredBatches: [], deferredReportCount: 0 }));
      await p1;
      expect(internal.state.importingBatchIds).not.toContain('batch-1');
      expect(internal.state.data.a.deferredBatches).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('[P2-2] 按统一服务端 cursor 裁决 deferredBatches：晚到的旧导入/取消归档响应绝不回滚更新的 SSE 批次，切换 serverId 时重置', async () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    const batchA = {
      batchId: 'batch-A',
      conversationId: 'a',
      reason: 'deferred_archived' as const,
      taskIds: ['sub-a'],
      titles: ['批次 A'],
      createdAt: '2026-12-04T10:00:00.000Z',
    };
    const batchB = {
      batchId: 'batch-B',
      conversationId: 'a',
      reason: 'orphaned_branch' as const,
      taskIds: ['sub-b'],
      titles: ['批次 B'],
      createdAt: '2026-12-04T10:01:00.000Z',
    };
    const batchC = {
      batchId: 'batch-C',
      conversationId: 'a',
      reason: 'cross_branch' as const,
      taskIds: ['sub-c'],
      titles: ['批次 C'],
      createdAt: '2026-12-04T10:02:00.000Z',
    };
    const convA = { ...summary, id: 'a', archived: false, deferredReportCount: 2 };
    internal.state = {
      ready: true, connection: 'online', serverId: 's1', titleMaxLength: 80, selectedId: 'a',
      conversations: { a: convA },
      data: {
        a: initialData({ ...snapshot, cursor: 10, conversation: convA, deferredBatches: [batchA, batchB], resourceFences: [] }),
      },
      taskDetails: {},
      resourceFences: [],
      importingBatchIds: [],
      tools: [],
    };
    internal.appliedDeferredBatchesCursor.set('a', 10);

    let resolveImportA!: (response: Response) => void;
    let resolveImportNoCursor!: (response: Response) => void;
    let resolveUnarchive!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn((input: string, init?: RequestInit) => {
      if (input === '/api/conversations/a/deliveries/batch-A/import' && init?.method === 'POST') {
        return new Promise<Response>(resolve => { resolveImportA = resolve; });
      }
      if (input === '/api/conversations/a/deliveries/batch-B/import' && init?.method === 'POST') {
        return new Promise<Response>(resolve => { resolveImportNoCursor = resolve; });
      }
      if (input === '/api/conversations/a/unarchive' && init?.method === 'POST') {
        return new Promise<Response>(resolve => { resolveUnarchive = resolve; });
      }
      if (input === '/api/bootstrap') {
        return Promise.resolve(Response.json({
          serverId: 's2',
          cursor: 5,
          conversations: [{ ...convA, deferredReportCount: 1 }],
          resourceFences: [],
          models: [],
          tools: [],
          capabilities: snapshot.capabilities,
        }));
      }
      if (input === '/api/conversations/a') {
        return Promise.resolve(Response.json({
          ...snapshot,
          serverId: 's2',
          cursor: 5,
          conversation: { ...convA, deferredReportCount: 1 },
          deferredBatches: [batchB],
          resourceFences: [],
        }));
      }
      throw new Error(`unexpected fetch: ${input}`);
    }));

    try {
      // 1. 精确复现：导入 A 发起后、响应返回前，SSE 将列表更新为 [B, C]（cursor: 20，计数 2）
      const importingA = store.importDeliveryBatch('a', 'batch-A');
      internal.receive({
        cursor: 20, sequence: 0, timestamp: '2026-12-04T10:03:00.000Z',
        event: 'deferred_batches_updated', conversationId: 'a',
        deferredBatches: [batchB, batchC],
      } as unknown as GlobalWorkspaceEvent);
      expect(internal.state.data.a.deferredBatches).toEqual([batchB, batchC]);
      expect(internal.state.conversations.a.deferredReportCount).toBe(2);

      // 随后旧导入响应（cursor: 15，返回 [B]）到达：绝不回滚！
      resolveImportA(Response.json({
        cursor: 15,
        batchId: 'batch-A',
        accepted: true,
        deferredBatches: [batchB],
        deferredReportCount: 1,
      }));
      await importingA;
      expect(internal.state.data.a.deferredBatches).toEqual([batchB, batchC]);
      expect(internal.state.conversations.a.deferredReportCount).toBe(2);
      expect(internal.state.data.a.snapshot.conversation.deferredReportCount).toBe(2);

      // 2. 无 cursor 的旧导入响应在请求在途收到更新 SSE 后返回：同样绝不回滚
      const importingB = store.importDeliveryBatch('a', 'batch-B');
      internal.receive({
        cursor: 25, sequence: 0, timestamp: '2026-12-04T10:04:00.000Z',
        event: 'deferred_batches_updated', conversationId: 'a',
        deferredBatches: [batchC, batchA],
      } as unknown as GlobalWorkspaceEvent);
      resolveImportNoCursor(Response.json({
        batchId: 'batch-B',
        accepted: true,
        deferredBatches: [batchC],
        deferredReportCount: 1,
      }));
      await importingB;
      expect(internal.state.data.a.deferredBatches).toEqual([batchC, batchA]);
      expect(internal.state.conversations.a.deferredReportCount).toBe(2);

      // 3. 晚到的旧 unarchive 响应（cursor: 18 < 25）只更新 archived=false，绝不覆盖更新后的 deferredBatches 与计数
      const unarchiving = store.unarchiveConversation('a');
      resolveUnarchive(Response.json({
        cursor: 18,
        conversation: { ...convA, archived: false, deferredReportCount: 0 },
        deferredBatches: [],
      }));
      await unarchiving;
      expect(internal.state.conversations.a.archived).toBe(false);
      expect(internal.state.data.a.deferredBatches).toEqual([batchC, batchA]);
      expect(internal.state.conversations.a.deferredReportCount).toBe(2);

      // 4. 切换 serverId（s1 -> s2）时重置 appliedDeferredBatchesCursor，新服务端较小游标（5）正常生效
      await store.recover();
      expect(internal.state.serverId).toBe('s2');
      expect(internal.state.data.a.deferredBatches).toEqual([batchB]);
      expect(internal.state.conversations.a.deferredReportCount).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('[P1-4] recover() 挂起期间，此前发起的旧详情请求返回不得清除 syncing 或提前解锁导入', async () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    const batchOld = {
      batchId: 'batch-old',
      conversationId: 'a',
      reason: 'deferred_archived' as const,
      taskIds: ['sub-old'],
      titles: ['旧批次'],
      createdAt: '2026-12-04T10:00:00.000Z',
    };
    const convA = { ...summary, id: 'a', archived: false, deferredReportCount: 1 };
    internal.state = {
      ready: true, connection: 'online', serverId: 's', titleMaxLength: 80, selectedId: 'a',
      conversations: { a: convA },
      data: {
        a: initialData({ ...snapshot, cursor: 10, conversation: convA, deferredBatches: [batchOld], resourceFences: [] }),
      },
      taskDetails: {},
      resourceFences: [],
      importingBatchIds: [],
      tools: [],
    };

    let resolveEarlyDetail!: (response: Response) => void;
    let resolveBootstrap!: (response: Response) => void;
    let detailCalls = 0;
    vi.stubGlobal('fetch', vi.fn((input: string) => {
      if (input === '/api/conversations/a') {
        detailCalls += 1;
        if (detailCalls === 1) {
          return new Promise<Response>(resolve => { resolveEarlyDetail = resolve; });
        }
        return Promise.resolve(Response.json({
          ...snapshot,
          cursor: 30,
          conversation: { ...convA, deferredReportCount: 0 },
          deferredBatches: [],
          resourceFences: [],
        }));
      }
      if (input === '/api/bootstrap') {
        return new Promise<Response>(resolve => { resolveBootstrap = resolve; });
      }
      throw new Error(`unexpected fetch: ${input}`);
    }));

    try {
      // 1. 先发起详情重载（在途）
      const earlyReload = store.load('a', true);
      expect(detailCalls).toBe(1);

      // 2. 再触发 recover()：bootstrap 挂起，syncing 立即为 true
      const recovering = store.recover();
      expect(internal.state.data.a.syncing).toBe(true);
      expect(internal.state.data.a.syncError).toBeUndefined();

      // 3. 先发的旧详情请求在 bootstrap 仍挂起时返回：必须被丢弃，syncing 仍保持 true
      resolveEarlyDetail(Response.json({
        ...snapshot,
        cursor: 12,
        conversation: convA,
        deferredBatches: [batchOld],
        resourceFences: [],
      }));
      await earlyReload;
      expect(internal.state.data.a.syncing).toBe(true);
      expect(internal.state.data.a.syncError).toBeUndefined();

      // 4. bootstrap 返回后，recover() 触发新详情重载，最终清理旧批次并解锁
      resolveBootstrap(Response.json({
        serverId: 's',
        cursor: 30,
        conversations: [{ ...convA, deferredReportCount: 0 }],
        resourceFences: [],
        models: [],
        tools: [],
        capabilities: snapshot.capabilities,
      }));
      await recovering;
      expect(detailCalls).toBe(2);
      expect(internal.state.data.a.syncing).toBeFalsy();
      expect(internal.state.data.a.syncError).toBeUndefined();
      expect(internal.state.data.a.deferredBatches).toEqual([]);
      expect(internal.state.conversations.a.deferredReportCount).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('[P2-2] 未缓存会话首次 load 在途时收到更新的 unarchive 响应，旧快照返回不得回退批次、计数或归档状态', async () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    const batchA = {
      batchId: 'batch-A',
      conversationId: 'a',
      reason: 'deferred_archived' as const,
      taskIds: ['sub-a'],
      titles: ['批次 A'],
      createdAt: '2026-12-04T10:00:00.000Z',
    };
    const batchB = {
      batchId: 'batch-B',
      conversationId: 'a',
      reason: 'deferred_archived' as const,
      taskIds: ['sub-b'],
      titles: ['批次 B'],
      createdAt: '2026-12-04T10:01:00.000Z',
    };
    const batchC = {
      batchId: 'batch-C',
      conversationId: 'a',
      reason: 'cross_branch' as const,
      taskIds: ['sub-c'],
      titles: ['批次 C'],
      createdAt: '2026-12-04T10:02:00.000Z',
    };
    const archivedConv = {
      ...summary,
      id: 'a',
      archived: true,
      archivedAt: '2026-12-04T10:00:00.000Z',
      deferredReportCount: 1,
    };
    internal.state = {
      ready: true, connection: 'online', serverId: 's', titleMaxLength: 80, selectedId: 'a',
      conversations: { a: archivedConv },
      data: {}, // 尚未缓存
      taskDetails: {},
      resourceFences: [],
      importingBatchIds: [],
      tools: [],
    };

    let resolveFirstLoad!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn((input: string, init?: RequestInit) => {
      if (input === '/api/conversations/a' && (!init?.method || init.method === 'GET')) {
        return new Promise<Response>(resolve => { resolveFirstLoad = resolve; });
      }
      if (input === '/api/conversations/a/unarchive' && init?.method === 'POST') {
        return Promise.resolve(Response.json({
          cursor: 20,
          conversation: { ...summary, id: 'a', archived: false, deferredReportCount: 2 },
          deferredBatches: [batchB, batchC],
        }));
      }
      throw new Error(`unexpected fetch: ${input}`);
    }));

    try {
      // 1. 未缓存会话发起首次详情加载（在途）
      const loading = store.load('a');

      // 2. 在详情返回前，取消归档先以 cursor=20 成功（批次 [B, C]，计数 2，archived=false）
      await store.unarchiveConversation('a');
      expect(internal.state.conversations.a.archived).toBe(false);
      expect(internal.state.conversations.a.deferredReportCount).toBe(2);

      // 3. 随后旧游标（cursor=10）快照返回（批次 [A]，计数 1，archived=true）
      resolveFirstLoad(Response.json({
        ...snapshot,
        cursor: 10,
        conversation: archivedConv,
        deferredBatches: [batchA],
        resourceFences: [],
      }));
      await loading;

      // 必须保留 cursor=20 的最新批次、计数与未归档状态
      expect(internal.state.data.a.deferredBatches).toEqual([batchB, batchC]);
      expect(internal.state.conversations.a.deferredReportCount).toBe(2);
      expect(internal.state.data.a.snapshot.conversation.deferredReportCount).toBe(2);
      expect(internal.state.conversations.a.archived).toBe(false);
      expect(internal.state.data.a.snapshot.conversation.archived).toBe(false);
      expect(internal.state.data.a.snapshot.conversation.archivedAt).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('[P2-1 / P2-2] 收到较新归档 SSE 后，晚到的旧取消归档响应不得写入 archived=false 重新启用侧聊', async () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    const batchB = {
      batchId: 'batch-B',
      conversationId: 'a',
      reason: 'deferred_archived' as const,
      taskIds: ['sub-b'],
      titles: ['批次 B'],
      createdAt: '2026-12-04T10:01:00.000Z',
    };
    const archivedConv = {
      ...summary,
      id: 'a',
      archived: true,
      archivedAt: '2026-12-04T10:00:00.000Z',
      deferredReportCount: 0,
    };
    internal.state = {
      ready: true, connection: 'online', serverId: 's', titleMaxLength: 80, selectedId: 'a',
      conversations: { a: archivedConv },
      data: {
        a: initialData({ ...snapshot, cursor: 10, conversation: archivedConv, deferredBatches: [], resourceFences: [] }),
      },
      taskDetails: {},
      resourceFences: [],
      importingBatchIds: [],
      tools: [],
    };
    internal.appliedArchiveCursor.set('a', 10);
    internal.latestArchiveState.set('a', { archived: true, archivedAt: '2026-12-04T10:00:00.000Z' });

    let resolveUnarchiveWithCursor!: (response: Response) => void;
    let resolveUnarchiveWithoutCursor!: (response: Response) => void;
    let resolveArchiveStale!: (response: Response) => void;
    let unarchiveCalls = 0;
    vi.stubGlobal('fetch', vi.fn((input: string, init?: RequestInit) => {
      if (input === '/api/conversations/a/unarchive' && init?.method === 'POST') {
        unarchiveCalls += 1;
        return new Promise<Response>(resolve => {
          if (unarchiveCalls === 1) resolveUnarchiveWithCursor = resolve;
          else resolveUnarchiveWithoutCursor = resolve;
        });
      }
      if (input === '/api/conversations/a/archive' && init?.method === 'POST') {
        return new Promise<Response>(resolve => { resolveArchiveStale = resolve; });
      }
      throw new Error(`unexpected fetch: ${input}`);
    }));

    try {
      // 1. 发起取消归档请求（在途）
      const unarchiving1 = store.unarchiveConversation('a');

      // 2. 期间收到更新的归档 SSE（cursor=20，archived=true）
      const newerArchived = {
        ...summary,
        id: 'a',
        archived: true,
        archivedAt: '2026-12-04T10:20:00.000Z',
        deferredReportCount: 0,
      };
      internal.receive({
        cursor: 20, sequence: 0, timestamp: '2026-12-04T10:20:00.000Z',
        event: 'conversation_updated', conversationId: 'a',
        summary: newerArchived,
      } as unknown as GlobalWorkspaceEvent);

      // 3. 晚到的旧取消归档响应（cursor=15）到达：不得覆盖 archived=true
      resolveUnarchiveWithCursor(Response.json({
        cursor: 15,
        conversation: { ...summary, id: 'a', archived: false, deferredReportCount: 1 },
        deferredBatches: [batchB],
      }));
      await unarchiving1;
      expect(internal.state.conversations.a.archived).toBe(true);
      expect(internal.state.conversations.a.archivedAt).toBe('2026-12-04T10:20:00.000Z');
      expect(internal.state.data.a.snapshot.conversation.archived).toBe(true);
      expect(internal.state.data.a.deferredBatches).toEqual([]);

      // 4. 无 cursor 的取消归档响应在途收到较新归档 SSE 后返回：同样不得覆盖 archived=true
      const unarchiving2 = store.unarchiveConversation('a');
      internal.receive({
        cursor: 25, sequence: 0, timestamp: '2026-12-04T10:25:00.000Z',
        event: 'conversation_updated', conversationId: 'a',
        summary: { ...newerArchived, archivedAt: '2026-12-04T10:25:00.000Z' },
      } as unknown as GlobalWorkspaceEvent);
      resolveUnarchiveWithoutCursor(Response.json({
        conversation: { ...summary, id: 'a', archived: false, deferredReportCount: 1 },
        deferredBatches: [batchB],
      }));
      await unarchiving2;
      expect(internal.state.conversations.a.archived).toBe(true);
      expect(internal.state.data.a.snapshot.conversation.archived).toBe(true);

      // 5. 反向对称：晚到的旧归档响应（cursor=26）在更新的取消归档 SSE（cursor=30）之后返回，不得覆盖 archived=false
      const archiving = store.archiveConversation('a');
      internal.receive({
        cursor: 30, sequence: 0, timestamp: '2026-12-04T10:30:00.000Z',
        event: 'conversation_updated', conversationId: 'a',
        summary: { ...summary, id: 'a', archived: false, deferredReportCount: 0 },
      } as unknown as GlobalWorkspaceEvent);
      resolveArchiveStale(Response.json({
        cursor: 26,
        conversation: { ...summary, id: 'a', archived: true, archivedAt: '2026-12-04T10:26:00.000Z' },
      }));
      await archiving;
      expect(internal.state.conversations.a.archived).toBe(false);
      expect(internal.state.data.a.snapshot.conversation.archived).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('[P1-4] 两次 recover() 重叠时，较新 bootstrap 触发的详情重载失败必须保留 syncError，绝不因较旧 bootstrap 收尾解锁旧批次', async () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    const batchOld = {
      batchId: 'batch-old',
      conversationId: 'a',
      reason: 'deferred_archived' as const,
      taskIds: ['sub-old'],
      titles: ['旧批次'],
      createdAt: '2026-12-04T10:00:00.000Z',
    };
    const convA = { ...summary, id: 'a', archived: false, deferredReportCount: 1 };
    internal.state = {
      ready: true, connection: 'online', serverId: 's', titleMaxLength: 80, selectedId: 'a',
      conversations: { a: convA },
      data: {
        a: initialData({ ...snapshot, cursor: 10, conversation: convA, deferredBatches: [batchOld], resourceFences: [] }),
      },
      taskDetails: {},
      resourceFences: [],
      importingBatchIds: [],
      tools: [],
    };

    let resolveBootstrap1!: (response: Response) => void;
    let resolveBootstrap2!: (response: Response) => void;
    let bootstrapCalls = 0;
    vi.stubGlobal('fetch', vi.fn((input: string) => {
      if (input === '/api/bootstrap') {
        bootstrapCalls += 1;
        return new Promise<Response>(resolve => {
          if (bootstrapCalls === 1) resolveBootstrap1 = resolve;
          else resolveBootstrap2 = resolve;
        });
      }
      if (input === '/api/conversations/a') {
        return Promise.reject(new Error('503 Service Unavailable'));
      }
      throw new Error(`unexpected fetch: ${input}`);
    }));

    try {
      // 1. 两次 recover() 重叠在途
      const r1 = store.recover();
      const r2 = store.recover();
      expect(internal.state.data.a.syncing).toBe(true);

      // 2. 较新的 bootstrap2 (cursor=30) 先返回，但其触发的详情重载 503 失败
      resolveBootstrap2(Response.json({
        serverId: 's',
        cursor: 30,
        conversations: [{ ...convA, deferredReportCount: 1 }],
        resourceFences: [],
        models: [],
        tools: [],
        capabilities: snapshot.capabilities,
      }));
      await r2;
      expect(internal.state.data.a.syncing).toBe(false);
      expect(internal.state.data.a.syncError).toBe('503 Service Unavailable');

      // 3. 随后较早的 bootstrap1 (cursor=20) 返回并被丢弃：收尾绝不能清掉 syncError 解锁旧批次
      resolveBootstrap1(Response.json({
        serverId: 's',
        cursor: 20,
        conversations: [{ ...convA, deferredReportCount: 1 }],
        resourceFences: [],
        models: [],
        tools: [],
        capabilities: snapshot.capabilities,
      }));
      await r1;
      expect(internal.state.data.a.syncing).toBe(false);
      expect(internal.state.data.a.syncError).toBe('503 Service Unavailable');
      expect(internal.state.data.a.deferredBatches).toEqual([batchOld]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('[P2-1 / P2-2] 晚到的 rename 响应只合并标题字段，绝不回滚较新的归档态或待导入批次计数', async () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    const batchB = {
      batchId: 'batch-B',
      conversationId: 'a',
      reason: 'deferred_archived' as const,
      taskIds: ['sub-b'],
      titles: ['批次 B'],
      createdAt: '2026-12-04T10:01:00.000Z',
    };
    const convA = { ...summary, id: 'a', title: '原标题', archived: false, deferredReportCount: 0 };
    internal.state = {
      ready: true, connection: 'online', serverId: 's', titleMaxLength: 80, selectedId: 'a',
      conversations: { a: convA },
      data: {
        a: initialData({ ...snapshot, cursor: 10, conversation: convA, deferredBatches: [], resourceFences: [] }),
      },
      taskDetails: {},
      resourceFences: [],
      importingBatchIds: [],
      tools: [],
    };
    internal.appliedArchiveCursor.set('a', 10);

    let resolveRename!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn((input: string, init?: RequestInit) => {
      if (input === '/api/conversations/a' && init?.method === 'PATCH') {
        return new Promise<Response>(resolve => { resolveRename = resolve; });
      }
      throw new Error(`unexpected fetch: ${input}`);
    }));

    try {
      const renaming = store.rename('a', '新标题');

      // 在 rename 返回前，收到较新的归档 SSE 与批次更新 SSE
      internal.receive({
        cursor: 20, sequence: 0, timestamp: '2026-12-04T10:20:00.000Z',
        event: 'conversation_updated', conversationId: 'a',
        summary: { ...convA, archived: true, archivedAt: '2026-12-04T10:20:00.000Z', deferredReportCount: 0 },
      } as unknown as GlobalWorkspaceEvent);
      internal.receive({
        cursor: 21, sequence: 0, timestamp: '2026-12-04T10:21:00.000Z',
        event: 'deferred_batches_updated', conversationId: 'a',
        deferredBatches: [batchB],
      } as unknown as GlobalWorkspaceEvent);

      // 晚到的 rename 响应携带旧 archived=false 与旧 deferredReportCount=0
      resolveRename(Response.json({
        ...convA,
        title: '新标题',
        titleSource: 'manual',
        archived: false,
        deferredReportCount: 0,
      }));
      await renaming;

      // 标题已更新，但归档态与批次计数完全保留最新权威状态
      expect(internal.state.conversations.a.title).toBe('新标题');
      expect(internal.state.data.a.snapshot.conversation.title).toBe('新标题');
      expect(internal.state.conversations.a.archived).toBe(true);
      expect(internal.state.data.a.snapshot.conversation.archived).toBe(true);
      expect(internal.state.conversations.a.deferredReportCount).toBe(1);
      expect(internal.state.data.a.snapshot.conversation.deferredReportCount).toBe(1);
      expect(internal.state.data.a.deferredBatches).toEqual([batchB]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('[P1-4] recover() 挂起期间选中未缓存会话 B 切回 A 且 B 首次加载提前失败，bootstrap 成功后必须补载 B', async () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    const convA = { ...summary, id: 'a', title: 'A', archived: false, deferredReportCount: 0 };
    const convB = { ...summary, id: 'b', title: 'B', archived: false, deferredReportCount: 0 };
    internal.state = {
      ready: true, connection: 'online', serverId: 's', titleMaxLength: 80, selectedId: 'a',
      conversations: { a: convA, b: convB },
      data: {
        a: initialData({ ...snapshot, cursor: 10, conversation: convA, deferredBatches: [], resourceFences: [] }),
      }, // B 未缓存
      taskDetails: {},
      resourceFences: [],
      importingBatchIds: [],
      tools: [],
    };

    let resolveBootstrap!: (response: Response) => void;
    let rejectFirstB!: (error: Error) => void;
    let bCalls = 0;
    vi.stubGlobal('fetch', vi.fn((input: string) => {
      if (input === '/api/bootstrap') {
        return new Promise<Response>(resolve => { resolveBootstrap = resolve; });
      }
      if (input === '/api/conversations/a') {
        return Promise.resolve(Response.json({
          ...snapshot,
          cursor: 30,
          conversation: convA,
          deferredBatches: [],
          resourceFences: [],
        }));
      }
      if (input === '/api/conversations/b') {
        bCalls += 1;
        if (bCalls === 1) {
          return new Promise<Response>((_resolve, reject) => { rejectFirstB = reject; });
        }
        return Promise.resolve(Response.json({
          ...snapshot,
          conversationId: 'b',
          cursor: 30,
          conversation: convB,
          deferredBatches: [],
          resourceFences: [],
        }));
      }
      throw new Error(`unexpected fetch: ${input}`);
    }));

    try {
      // 1. 触发 recover()，bootstrap 挂起
      const recovering = store.recover();

      // 2. 期间选中未缓存 B（发起首次加载），再切回 A
      store.select('b');
      await vi.waitFor(() => expect(rejectFirstB).toBeDefined());
      store.select('a');

      // 3. B 的首次加载在 bootstrap 返回前失败
      rejectFirstB(new Error('network blip'));
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(internal.state.data.b).toBeUndefined();

      // 4. bootstrap 成功后，recover() 必须统一补载 A 与 B
      resolveBootstrap(Response.json({
        serverId: 's',
        cursor: 30,
        conversations: [convA, convB],
        resourceFences: [],
        models: [],
        tools: [],
        capabilities: snapshot.capabilities,
      }));
      await recovering;

      expect(bCalls).toBe(2);
      expect(internal.state.data.b).toBeDefined();
      expect(internal.state.data.b.snapshot.conversationId).toBe('b');
      expect(internal.state.data.b.syncing).toBeFalsy();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('[P1-4] 两次 recover() 重叠时，较旧恢复的详情成功返回绝不能清除较新恢复 bootstrap 失败写入的 syncError', async () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    const batchOld = {
      batchId: 'batch-old',
      conversationId: 'a',
      reason: 'deferred_archived' as const,
      taskIds: ['sub-old'],
      titles: ['旧批次'],
      createdAt: '2026-12-04T10:00:00.000Z',
    };
    const convA = { ...summary, id: 'a', archived: false, deferredReportCount: 1 };
    internal.state = {
      ready: true, connection: 'online', serverId: 's', titleMaxLength: 80, selectedId: 'a',
      conversations: { a: convA },
      data: {
        a: initialData({ ...snapshot, cursor: 10, conversation: convA, deferredBatches: [batchOld], resourceFences: [] }),
      },
      taskDetails: {},
      resourceFences: [],
      importingBatchIds: [],
      tools: [],
    };

    let resolveBootstrap1!: (response: Response) => void;
    let rejectBootstrap2!: (error: Error) => void;
    let resolveDetail1!: (response: Response) => void;
    let bootstrapCalls = 0;
    vi.stubGlobal('fetch', vi.fn((input: string) => {
      if (input === '/api/bootstrap') {
        bootstrapCalls += 1;
        if (bootstrapCalls === 1) {
          return new Promise<Response>(resolve => { resolveBootstrap1 = resolve; });
        }
        return new Promise<Response>((_resolve, reject) => { rejectBootstrap2 = reject; });
      }
      if (input === '/api/conversations/a') {
        return new Promise<Response>(resolve => { resolveDetail1 = resolve; });
      }
      throw new Error(`unexpected fetch: ${input}`);
    }));

    try {
      const r1 = store.recover();
      const r2 = store.recover();

      // 1. 较旧 bootstrap1 先返回，发起详情重载（在途）
      resolveBootstrap1(Response.json({
        serverId: 's',
        cursor: 20,
        conversations: [convA],
        resourceFences: [],
        models: [],
        tools: [],
        capabilities: snapshot.capabilities,
      }));
      await vi.waitFor(() => expect(resolveDetail1).toBeDefined());

      // 2. 较新 bootstrap2 随后失败，写入 syncError 与 needsBootstrapRecovery=true
      rejectBootstrap2(new Error('bootstrap 502'));
      await r2;
      expect(internal.needsBootstrapRecovery).toBe(true);
      expect(internal.state.data.a.syncing).toBe(false);
      expect(internal.state.data.a.syncError).toBe('bootstrap 502');

      // 3. 较旧的详情请求此时成功返回：必须被丢弃，syncError 与 needsBootstrapRecovery 均保留，旧批次保持锁定
      resolveDetail1(Response.json({
        ...snapshot,
        cursor: 20,
        conversation: convA,
        deferredBatches: [batchOld],
        resourceFences: [],
      }));
      await r1;
      expect(internal.needsBootstrapRecovery).toBe(true);
      expect(internal.state.data.a.syncing).toBe(false);
      expect(internal.state.data.a.syncError).toBe('bootstrap 502');
      expect(internal.state.data.a.deferredBatches).toEqual([batchOld]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('[P1-4] 第二次 recover() 打断第一次已接手的未缓存会话 B 补载后，第二次 bootstrap 成功必须继续补载 B', async () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    const convA = { ...summary, id: 'a', title: 'A', archived: false, deferredReportCount: 0 };
    const convB = { ...summary, id: 'b', title: 'B', archived: false, deferredReportCount: 0 };
    internal.state = {
      ready: true, connection: 'online', serverId: 's', titleMaxLength: 80, selectedId: 'a',
      conversations: { a: convA, b: convB },
      data: {
        a: initialData({ ...snapshot, cursor: 10, conversation: convA, deferredBatches: [], resourceFences: [] }),
      },
      taskDetails: {},
      resourceFences: [],
      importingBatchIds: [],
      tools: [],
    };

    let resolveBootstrap1!: (response: Response) => void;
    let resolveBootstrap2!: (response: Response) => void;
    let rejectB1!: (error: Error) => void;
    let resolveB2!: (response: Response) => void;
    let bootstrapCalls = 0;
    let bCalls = 0;
    vi.stubGlobal('fetch', vi.fn((input: string) => {
      if (input === '/api/bootstrap') {
        bootstrapCalls += 1;
        return new Promise<Response>(resolve => {
          if (bootstrapCalls === 1) resolveBootstrap1 = resolve;
          else resolveBootstrap2 = resolve;
        });
      }
      if (input === '/api/conversations/a') {
        return Promise.resolve(Response.json({
          ...snapshot,
          cursor: 40,
          conversation: convA,
          deferredBatches: [],
          resourceFences: [],
        }));
      }
      if (input === '/api/conversations/b') {
        bCalls += 1;
        if (bCalls === 1) {
          return new Promise<Response>((_resolve, reject) => { rejectB1 = reject; });
        }
        if (bCalls === 2) {
          return new Promise<Response>(resolve => { resolveB2 = resolve; });
        }
        return Promise.resolve(Response.json({
          ...snapshot,
          conversationId: 'b',
          cursor: 40,
          conversation: convB,
          deferredBatches: [],
          resourceFences: [],
        }));
      }
      throw new Error(`unexpected fetch: ${input}`);
    }));

    try {
      // 1. 第一次 recover() 挂起期间选中 B 再切回 A，且 B 首次加载提前失败
      const r1 = store.recover();
      store.select('b');
      await vi.waitFor(() => expect(rejectB1).toBeDefined());
      store.select('a');
      rejectB1(new Error('first b fail'));
      await new Promise(resolve => setTimeout(resolve, 0));

      // 2. 第一次 bootstrap 完成并接手补载 B（bCalls=2 在途）
      resolveBootstrap1(Response.json({
        serverId: 's',
        cursor: 30,
        conversations: [convA, convB],
        resourceFences: [],
        models: [],
        tools: [],
        capabilities: snapshot.capabilities,
      }));
      await vi.waitFor(() => expect(resolveB2).toBeDefined());
      expect(bCalls).toBe(2);

      // 3. 在 B 的第二次请求返回前启动第二次 recover()（使其失效并清出 loading）
      const r2 = store.recover();
      resolveB2(Response.json({
        ...snapshot,
        conversationId: 'b',
        cursor: 30,
        conversation: convB,
        deferredBatches: [],
        resourceFences: [],
      }));
      await r1;

      // 4. 第二次 bootstrap 成功后，必须再次补载 B（bCalls=3），最终 B 有详情
      resolveBootstrap2(Response.json({
        serverId: 's',
        cursor: 40,
        conversations: [convA, convB],
        resourceFences: [],
        models: [],
        tools: [],
        capabilities: snapshot.capabilities,
      }));
      await r2;

      expect(bCalls).toBe(3);
      expect(internal.state.data.b).toBeDefined();
      expect(internal.state.data.b.snapshot.conversationId).toBe('b');
      expect(internal.state.data.b.syncing).toBeFalsy();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('[P1-4] bootstrap 恢复失败后切换到未缓存会话 B，仍保留独立 bootstrapRecoveryError 并锁定 B 的旧批次导入', async () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    const batchB = {
      batchId: 'batch-b',
      conversationId: 'b',
      reason: 'deferred_archived' as const,
      taskIds: ['sub-b'],
      titles: ['B 旧批次'],
      createdAt: '2026-12-04T10:00:00.000Z',
    };
    const convA = { ...summary, id: 'a', title: 'A', archived: false, deferredReportCount: 0 };
    const convB = { ...summary, id: 'b', title: 'B', archived: false, deferredReportCount: 1 };
    internal.state = {
      ready: true, connection: 'reconnecting', serverId: 's', titleMaxLength: 80, selectedId: 'a',
      conversations: { a: convA, b: convB },
      data: {
        a: initialData({ ...snapshot, cursor: 10, conversation: convA, deferredBatches: [], resourceFences: [] }),
      }, // B 未缓存
      taskDetails: {},
      resourceFences: [],
      importingBatchIds: [],
      tools: [],
    };

    vi.stubGlobal('fetch', vi.fn((input: string) => {
      if (input === '/api/bootstrap') {
        return Promise.reject(new Error('bootstrap 503'));
      }
      if (input === '/api/conversations/b') {
        return Promise.resolve(Response.json({
          ...snapshot,
          conversationId: 'b',
          cursor: 15,
          conversation: convB,
          deferredBatches: [batchB],
          resourceFences: [],
        }));
      }
      throw new Error(`unexpected fetch: ${input}`);
    }));

    try {
      // 1. recover() bootstrap 失败
      await store.recover();
      expect(internal.needsBootstrapRecovery).toBe(true);
      expect(internal.state.data.a.syncError).toBe('bootstrap 503');

      // 2. 切换到未缓存会话 B（applySelection 会清除全局 error）
      store.select('b');
      await vi.waitFor(() => expect(internal.state.data.b).toBeDefined());

      // B 详情加载后，因 needsBootstrapRecovery 仍为 true，必须保留 syncError 锁定导入
      expect(internal.state.error).toBeUndefined();
      expect(internal.needsBootstrapRecovery).toBe(true);
      expect(internal.state.data.b.syncing).toBe(false);
      expect(internal.state.data.b.syncError).toBe('bootstrap 503');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('[P1-4] 新 bootstrap 失败后，旧恢复的收尾不会为未缓存会话补发请求或污染游标', async () => {
    const store = new WorkspaceStore();
    const internal = store as any;
    const convA = { ...summary, id: 'a', title: 'A', archived: false, deferredReportCount: 0 };
    const convB = { ...summary, id: 'b', title: 'B', archived: false, deferredReportCount: 0 };
    internal.state = {
      ready: true, connection: 'online', serverId: 's', titleMaxLength: 80, selectedId: 'a',
      conversations: { a: convA, b: convB },
      data: {
        a: initialData({ ...snapshot, cursor: 10, conversation: convA, deferredBatches: [], resourceFences: [] }),
      },
      taskDetails: {},
      resourceFences: [],
      importingBatchIds: [],
      tools: [],
    };
    internal.appliedArchiveCursor.set('b', 20);
    internal.appliedDeferredBatchesCursor.set('b', 20);

    let resolveBootstrap1!: (response: Response) => void;
    let rejectBootstrap2!: (error: Error) => void;
    let resolveDetailA1!: (response: Response) => void;
    let bootstrapCalls = 0;
    let bCalls = 0;
    vi.stubGlobal('fetch', vi.fn((input: string) => {
      if (input === '/api/bootstrap') {
        bootstrapCalls += 1;
        if (bootstrapCalls === 1) {
          return new Promise<Response>(resolve => { resolveBootstrap1 = resolve; });
        }
        return new Promise<Response>((_resolve, reject) => { rejectBootstrap2 = reject; });
      }
      if (input === '/api/conversations/a') {
        return new Promise<Response>(resolve => { resolveDetailA1 = resolve; });
      }
      if (input === '/api/conversations/b') {
        bCalls += 1;
        return Promise.resolve(Response.json({
          ...snapshot,
          conversationId: 'b',
          cursor: 80,
          conversation: convB,
          deferredBatches: [],
          resourceFences: [],
        }));
      }
      throw new Error(`unexpected fetch: ${input}`);
    }));

    try {
      const r1 = store.recover();
      const r2 = store.recover();

      // 1. 旧 bootstrap1 先返回，启动 A 的重载
      resolveBootstrap1(Response.json({
        serverId: 's',
        cursor: 20,
        conversations: [convA, convB],
        resourceFences: [],
        models: [],
        tools: [],
        capabilities: snapshot.capabilities,
      }));
      await vi.waitFor(() => expect(resolveDetailA1).toBeDefined());

      // 2. 新 bootstrap2 失败，同时把 selectedId 切到未缓存的 B（模拟在途切换/删除替代）
      rejectBootstrap2(new Error('bootstrap2 fail'));
      await r2;
      internal.state = { ...internal.state, selectedId: 'b' };

      // 开始观察 emit()：此后过时响应必须零副作用（不 emit、不改游标、不补发 B）
      const emitSpy = vi.spyOn(internal, 'emit');

      // 3. 旧恢复 A 的请求返回结束 Promise.all，旧恢复收尾不得再补发 B、不得 emit 或污染游标
      resolveDetailA1(Response.json({
        ...snapshot,
        cursor: 20,
        conversation: convA,
        deferredBatches: [],
        resourceFences: [],
      }));
      await r1;

      expect(bCalls).toBe(0);
      expect(emitSpy).not.toHaveBeenCalled();
      expect(internal.state.data.b).toBeUndefined();
      expect(internal.appliedArchiveCursor.get('b')).toBe(20);
      expect(internal.appliedDeferredBatchesCursor.get('b')).toBe(20);

      // 4. 独立验证前置世代检查：即使 loadVersions 匹配，过时恢复世代（fromRecoveryVer < recoveryVersion）在 needsBootstrapRecovery=true 时返回，也绝不写入游标或 emit
      await store.load('b', false, { fromRecoveryVer: 1 });
      expect(bCalls).toBe(1);
      expect(emitSpy).not.toHaveBeenCalled();
      expect(internal.state.data.b).toBeUndefined();
      expect(internal.appliedArchiveCursor.get('b')).toBe(20);
      expect(internal.appliedDeferredBatchesCursor.get('b')).toBe(20);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

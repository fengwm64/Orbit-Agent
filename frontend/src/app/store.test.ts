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
  conversation: summary,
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
      events: [], conversation: summaryB, asyncTasks: [],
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
});

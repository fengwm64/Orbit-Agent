import { describe, expect, it, vi } from 'vitest';
import { applyEvent, initialData, WorkspaceStore } from './store';
import type { ConversationSnapshot, GlobalWorkspaceEvent } from './types';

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

import { useSyncExternalStore } from 'react';
import { clearConversationDrafts } from '../chat/attachmentDraft';
import { stripTraceUrl } from '../chat/traceUrl';
import { api, post } from './api';
import type {
  ActiveTask,
  Bootstrap,
  ControllableEnvironment,
  ConversationData,
  ConversationSnapshot,
  ConversationSummary,
  EnvironmentControlSnapshot,
  GlobalWorkspaceEvent,
  ToolMetadata,
  WorkspaceEvent,
} from './types';

interface StoreState {
  ready: boolean;
  connection: 'connecting' | 'online' | 'reconnecting';
  error?: string;
  serverId?: string;
  conversations: Record<string, ConversationSummary>;
  data: Record<string, ConversationData>;
  selectedId?: string;
  activeTask?: ActiveTask;
  titleMaxLength: number;
  tools: ToolMetadata[];
  asrEnabled?: boolean;
}

export function applyEvent(data: ConversationData, event: WorkspaceEvent): ConversationData {
  if (event.sequence <= data.latest) return data;
  let events = [...data.events];
  if (event.event === 'history_rewound') {
    events = events.filter(item => item.sequence < Number(event.beforeSequence) && item.event !== 'history_rewound');
  }
  events.push(event);
  const summary = (event as GlobalWorkspaceEvent).summary;
  let snapshot: ConversationSnapshot;
  if (event.event === 'workspace_state') {
    snapshot = {
      ...data.snapshot,
      ...event,
      environmentControl: (event.environmentControl as EnvironmentControlSnapshot | undefined) ?? data.snapshot.environmentControl,
      events,
    } as ConversationSnapshot;
  } else if (event.event === 'environment_control_changed') {
    snapshot = {
      ...data.snapshot,
      status: summary?.status ?? data.snapshot.status,
      busy: summary?.busy ?? data.snapshot.busy,
      environmentControl: (event.environmentControl as EnvironmentControlSnapshot | undefined) ?? data.snapshot.environmentControl,
      events,
    };
  } else {
    snapshot = { ...data.snapshot, status: summary?.status ?? data.snapshot.status, busy: summary?.busy ?? data.snapshot.busy, events };
  }
  return { snapshot, events, latest: event.sequence };
}
export function initialData(snapshot: ConversationSnapshot): ConversationData {
  return { snapshot: { ...snapshot, events: snapshot.events }, events: snapshot.events,
    latest: snapshot.events.reduce((latest, event) => Math.max(latest, event.sequence), 0) };
}

/** 全局事件流按 conversation 分桶；快照与实时事件通过 sequence 合并。 */
export class WorkspaceStore {
  private state: StoreState = { ready: false, connection: 'connecting', conversations: {}, data: {}, titleMaxLength: 80, tools: [] };
  private listeners = new Set<() => void>();
  private pending = new Map<string, GlobalWorkspaceEvent[]>();
  private loading = new Set<string>();
  private loadVersions = new Map<string, number>();
  private cursor = 0;
  private events?: EventSource;
  private frame?: number;

  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };
  getState = () => this.state;
  private emit() {
    if (this.frame !== undefined) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = undefined;
      this.state = { ...this.state };
      for (const listener of this.listeners) listener();
    });
  }
  private patch(patch: Partial<StoreState>) { this.state = { ...this.state, ...patch }; this.emit(); }

  async start() {
    try {
      const bootstrap = await api.bootstrap();
      const conversations = Object.fromEntries(bootstrap.conversations.map(item => [item.id, item]));
      // 地址栏中的 /c/<id> 优先于本地记忆；都不在列表里（已删除/失效链接）则回退到最近会话。
      const urlId = conversationFromUrl();
      const remembered = localStorage.getItem('orbit.selected-conversation');
      const selectedId = [urlId, remembered].find(id => id && bootstrap.conversations.some(item => item.id === id))
        ?? bootstrap.conversations[0]?.id;
      this.state = { ...this.state, ready: true, serverId: bootstrap.serverId, conversations,
        selectedId, activeTask: bootstrap.activeTask, titleMaxLength: bootstrap.titleMaxLength ?? 80,
        tools: bootstrap.tools, asrEnabled: bootstrap.asr, error: undefined };
      this.cursor = bootstrap.cursor;
      this.syncUrl(selectedId, false);
      window.addEventListener('popstate', this.onPopState);
      window.addEventListener('pagehide', this.onPageHide);
      if (selectedId) this.loading.add(selectedId);
      this.connect(bootstrap);
      if (selectedId) await this.load(selectedId);
      this.emit();
    } catch (error) { this.patch({ ready: true, error: message(error) }); }
  }

  private connect(bootstrap: Bootstrap) {
    this.events?.close();
    const events = this.events = new EventSource(`/api/events?after=${this.cursor}`);
    events.onopen = () => this.patch({ connection: 'online' });
    events.addEventListener('server', event => {
      const current = JSON.parse((event as MessageEvent).data) as { serverId: string };
      if (current.serverId !== bootstrap.serverId) location.reload();
    });
    events.onmessage = message => {
      const event = JSON.parse(message.data) as GlobalWorkspaceEvent;
      this.cursor = Math.max(this.cursor, event.cursor);
      this.receive(event);
    };
    events.onerror = () => this.patch({ connection: 'reconnecting' });
    events.addEventListener('history_gap', () => void this.recover());
  }

  private receive(event: GlobalWorkspaceEvent) {
    if (event.event === 'conversation_deleted') {
      this.removeLocal(event.conversationId, event.replacementId);
      this.state.activeTask = event.activeTask;
      this.emit();
      return;
    }
    const conversations = { ...this.state.conversations, [event.conversationId]: event.summary };
    this.state = { ...this.state, conversations, activeTask: event.activeTask };
    const data = this.state.data[event.conversationId];
    if (data && event.event === 'conversation_updated') {
      this.state.data = { ...this.state.data, [event.conversationId]: {
        ...data, snapshot: { ...data.snapshot, conversation: event.summary },
      } };
    } else if (data) {
      const next = applyEvent({ ...data }, event);
      this.state.data = { ...this.state.data, [event.conversationId]: next };
    } else if (this.loading.has(event.conversationId)) {
      const pending = this.pending.get(event.conversationId) ?? [];
      pending.push(event); this.pending.set(event.conversationId, pending);
    }
    this.emit();
  }

  private removeLocal(id: string, replacementId?: string) {
    const conversations = { ...this.state.conversations };
    const data = { ...this.state.data };
    delete conversations[id]; delete data[id];
    clearConversationDrafts(id);
    this.pending.delete(id); this.loading.delete(id);
    this.loadVersions.set(id, (this.loadVersions.get(id) ?? 0) + 1);
    let selectedId = this.state.selectedId;
    if (selectedId === id) {
      selectedId = replacementId && conversations[replacementId] ? replacementId : Object.keys(conversations)[0];
      if (selectedId) localStorage.setItem('orbit.selected-conversation', selectedId);
      else localStorage.removeItem('orbit.selected-conversation');
      this.syncUrl(selectedId, false);
    }
    this.state = { ...this.state, conversations, data, selectedId };
  }

  async load(id: string, force = false) {
    if (!force && this.state.data[id]) return;
    const version = (this.loadVersions.get(id) ?? 0) + 1;
    this.loadVersions.set(id, version);
    this.loading.add(id);
    try {
      const snapshot = await api.conversation(id);
      if (this.loadVersions.get(id) !== version || !this.state.conversations[id]) return;
      const data = initialData(snapshot);
      for (const event of this.pending.get(id) ?? []) {
        const merged = applyEvent(data, event);
        Object.assign(data, merged);
      }
      this.pending.delete(id);
      this.state = { ...this.state, data: { ...this.state.data, [id]: data },
        conversations: { ...this.state.conversations, [id]: snapshot.conversation } };
    } catch (error) {
      if (this.loadVersions.get(id) === version && this.state.conversations[id]) this.patch({ error: message(error) });
    } finally {
      if (this.loadVersions.get(id) === version) this.loading.delete(id);
      this.emit();
    }
  }

  /** 地址栏跟随选中会话；push 用于主动切换（可前进后退），replace 用于启动与失效后的校正。
   *  保留其它 query（时间线状态）；主动切换会话时清掉时间线参数，避免旧 sel 串到新会话。 */
  private syncUrl(id: string | undefined, push: boolean) {
    const path = id ? `/c/${id}` : '/';
    const search = push ? stripTraceUrl(location.search) : location.search;
    const url = path + search + location.hash;
    if (location.pathname + location.search + location.hash === url) return;
    if (push) history.pushState(null, '', url); else history.replaceState(null, '', url);
  }
  private onPopState = () => {
    const id = conversationFromUrl();
    if (id && this.state.conversations[id]) this.applySelection(id, false);
  };
  private applySelection(id: string, push: boolean) {
    if (!this.state.conversations[id]) return;
    const previousId = this.state.selectedId;
    if (previousId && previousId !== id) {
      this.releaseAllUserControls(previousId);
    }
    localStorage.setItem('orbit.selected-conversation', id);
    this.patch({ selectedId: id, error: undefined });
    void this.load(id);
    this.syncUrl(id, push);
  }

  private releaseAllUserControls(conversationId: string) {
    const control = this.state.data[conversationId]?.snapshot.environmentControl;
    if (!control) return;
    for (const kind of ['browser', 'phone'] as const) {
      if (control[kind]?.owner === 'user') {
        void api.releaseEnvironmentControl(conversationId, kind).catch(error => {
          this.patch({ error: `自动释放${kind === 'browser' ? '浏览器' : '手机'}控制权失败：${error instanceof Error ? error.message : String(error)}` });
        });
      }
    }
  }

  private patchEnvironmentControl(conversationId: string, control: EnvironmentControlSnapshot) {
    const data = this.state.data[conversationId];
    if (!data) return;
    this.state = {
      ...this.state,
      data: {
        ...this.state.data,
        [conversationId]: {
          ...data,
          snapshot: { ...data.snapshot, environmentControl: control },
        },
      },
    };
    this.emit();
  }

  async acquireEnvironmentControl(conversationId: string, kind: ControllableEnvironment) {
    const control = await api.acquireEnvironmentControl(conversationId, kind);
    this.patchEnvironmentControl(conversationId, control);
    return control;
  }

  async releaseEnvironmentControl(conversationId: string, kind: ControllableEnvironment) {
    const control = await api.releaseEnvironmentControl(conversationId, kind);
    this.patchEnvironmentControl(conversationId, control);
    return control;
  }

  select(id: string) { this.applySelection(id, true); }

  async create() {
    const snapshot = await api.create();
    const data = initialData(snapshot);
    this.state = { ...this.state, data: { ...this.state.data, [snapshot.conversationId]: data },
      conversations: { ...this.state.conversations, [snapshot.conversationId]: snapshot.conversation } };
    this.select(snapshot.conversationId);
  }

  async rename(id: string, title: string) {
    const summary = await api.rename(id, title);
    const data = this.state.data[id];
    this.state = { ...this.state, conversations: { ...this.state.conversations, [id]: summary },
      data: data ? { ...this.state.data, [id]: { ...data, snapshot: { ...data.snapshot, conversation: summary } } } : this.state.data };
    this.emit();
  }

  async delete(id: string) {
    const result = await api.delete(id);
    this.removeLocal(id, result.replacementId);
    this.emit();
  }

  async send(prompt: string, model: string | undefined, thinkingLevel: string, fast = false, taskId?: string, attachments?: string[]) {
    if (!this.state.selectedId) return;
    await api.send(this.state.selectedId, { prompt, model, thinkingLevel, fast, attachments }, taskId);
  }
  async cancel() { if (this.state.selectedId) await api.cancel(this.state.selectedId); }
  async answer(toolCallId: string, answer: string) {
    if (this.state.selectedId) await api.answer(this.state.selectedId, toolCallId, answer);
  }
  async recover() {
    try {
      const bootstrap = await api.bootstrap();
      const conversations = Object.fromEntries(bootstrap.conversations.map(item => [item.id, item]));
      const data = Object.fromEntries(Object.keys(this.state.data).filter(id => conversations[id]).map(id => [id, this.state.data[id]]));
      const pending = new Map([...this.pending].filter(([id]) => conversations[id]));
      this.pending = pending;
      this.loading = new Set([...this.loading].filter(id => conversations[id]));
      let selectedId = this.state.selectedId && conversations[this.state.selectedId] ? this.state.selectedId : bootstrap.conversations[0]?.id;
      if (selectedId) localStorage.setItem('orbit.selected-conversation', selectedId);
      else localStorage.removeItem('orbit.selected-conversation');
      this.syncUrl(selectedId, false);
      this.state = { ...this.state, serverId: bootstrap.serverId, activeTask: bootstrap.activeTask,
        conversations, data, selectedId, tools: bootstrap.tools };
      await Promise.all(Object.keys(data).map(id => this.load(id, true)));
    } catch (error) { this.patch({ error: message(error) }); }
  }
  clearError() { this.patch({ error: undefined }); }
  private onPageHide = () => {
    for (const [conversationId, entry] of Object.entries(this.state.data)) {
      const control = entry.snapshot.environmentControl;
      if (!control) continue;
      for (const kind of ['browser', 'phone'] as const) {
        if (control[kind]?.owner === 'user') {
          void fetch(`/api/conversations/${encodeURIComponent(conversationId)}/environments/${kind}/control/release`, {
            method: 'POST',
            keepalive: true,
          }).catch(() => {});
        }
      }
    }
  };

  dispose() {
    this.events?.close();
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    window.removeEventListener('popstate', this.onPopState);
    window.removeEventListener('pagehide', this.onPageHide);
    this.listeners.clear();
  }
}
function message(error: unknown) { return error instanceof Error ? error.message : String(error); }
/** 会话直达路由（ChatGPT 风格 /c/<id>）：地址栏即当前会话。 */
const conversationFromUrl = () => /^\/c\/([0-9a-f-]+)\/?$/i.exec(location.pathname)?.[1]?.toLowerCase();

export const workspaceStore = new WorkspaceStore();
export function useWorkspace() { return useSyncExternalStore(workspaceStore.subscribe, workspaceStore.getState); }
export { post };

import { useSyncExternalStore } from 'react';
import { clearConversationDrafts } from '../chat/attachmentDraft';
import { stripTraceUrl } from '../chat/traceUrl';
import { api, post } from './api';
import {
  isActiveAsyncTaskStatus,
  isTerminalAsyncTaskStatus,
  type AnswerTaskQuestionResult,
  type AsyncTaskCancelOutcome,
  type AsyncTaskCapability,
  type AsyncTaskCommand,
  type AsyncTaskCommandState,
  type AsyncTaskDetailState,
  type AsyncTaskEvent,
  type AsyncTaskGroupState,
  type AsyncTaskGroupSummary,
  type AsyncTaskSummary,
  type Bootstrap,
  type ControllableEnvironment,
  type ConversationData,
  type ConversationSnapshot,
  type ConversationSummary,
  type EnvironmentControlSnapshot,
  type GlobalWorkspaceEvent,
  type SendTaskCommandResult,
  type ToolMetadata,
  type WorkspaceEvent,
} from './types';

interface StoreState {
  ready: boolean;
  connection: 'connecting' | 'online' | 'reconnecting';
  error?: string;
  serverId?: string;
  conversations: Record<string, ConversationSummary>;
  data: Record<string, ConversationData>;
  taskDetails: Record<string, AsyncTaskDetailState>;
  selectedId?: string;
  titleMaxLength: number;
  tools: ToolMetadata[];
  asrEnabled?: boolean;
}

const COMMAND_STATE_RANK: Record<AsyncTaskCommandState, number> = {
  accepted: 1,
  queued_in_sdk: 2,
  applied: 3,
  unapplied: 3,
};

const GROUP_STATE_RANK: Record<AsyncTaskGroupState, number> = {
  open: 1,
  sealed: 2,
  batched: 3,
};

function isAsyncTaskSummary(value: unknown): value is AsyncTaskSummary {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.taskId === 'string' && typeof candidate.status === 'string';
}

function isAsyncTaskEvent(value: unknown): value is AsyncTaskEvent {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.sequence === 'number' && typeof candidate.event === 'string' && typeof candidate.taskId === 'string';
}

function isAsyncTaskCommand(value: unknown): value is AsyncTaskCommand {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.msgId === 'string' && typeof candidate.taskId === 'string' && typeof candidate.state === 'string';
}

function isAsyncTaskGroupSummary(value: unknown): value is AsyncTaskGroupSummary {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.groupId === 'string' && typeof candidate.state === 'string' && Array.isArray(candidate.members);
}

function sortAsyncTaskCommands(commands: readonly AsyncTaskCommand[]): AsyncTaskCommand[] {
  return [...commands].sort((a, b) => {
    if (a.runSeq !== b.runSeq) return a.runSeq - b.runSeq;
    if (a.seq !== b.seq) return a.seq - b.seq;
    const aCreated = Date.parse(a.createdAt);
    const bCreated = Date.parse(b.createdAt);
    if (Number.isFinite(aCreated) && Number.isFinite(bCreated) && aCreated !== bCreated) {
      return aCreated - bCreated;
    }
    return a.msgId.localeCompare(b.msgId);
  });
}

function shouldAcceptAsyncTaskCommand(existing: AsyncTaskCommand, incoming: AsyncTaskCommand): boolean {
  const existingRank = COMMAND_STATE_RANK[existing.state] ?? 0;
  const incomingRank = COMMAND_STATE_RANK[incoming.state] ?? 0;
  if (incomingRank < existingRank) return false;
  if (incomingRank > existingRank) return true;
  const existingUpdated = Date.parse(existing.updatedAt);
  const incomingUpdated = Date.parse(incoming.updatedAt);
  if (Number.isFinite(existingUpdated) && Number.isFinite(incomingUpdated)) {
    if (incomingUpdated < existingUpdated) return false;
    if (incomingUpdated > existingUpdated) return true;
  }
  if (existing.state !== incoming.state) return false;
  return incoming.unappliedReason !== existing.unappliedReason;
}

export function upsertAsyncTaskCommand(
  commands: readonly AsyncTaskCommand[],
  incoming: AsyncTaskCommand,
): AsyncTaskCommand[] {
  const index = commands.findIndex(item => item.msgId === incoming.msgId);
  if (index >= 0) {
    if (!shouldAcceptAsyncTaskCommand(commands[index], incoming)) return [...commands];
    const next = [...commands];
    next[index] = incoming;
    return sortAsyncTaskCommands(next);
  }
  return sortAsyncTaskCommands([...commands, incoming]);
}

function mergeAsyncTaskCommands(
  base: readonly AsyncTaskCommand[],
  incoming: readonly AsyncTaskCommand[],
): AsyncTaskCommand[] {
  let result = sortAsyncTaskCommands(base);
  for (const command of incoming) {
    result = upsertAsyncTaskCommand(result, command);
  }
  return result;
}

function mergeAsyncTaskEvents(
  existing: readonly AsyncTaskEvent[],
  incoming: readonly AsyncTaskEvent[],
): { events: AsyncTaskEvent[]; latestSequence: number; changed: boolean } {
  if (incoming.length === 0) {
    const latestSequence = existing.reduce((max, item) => Math.max(max, item.sequence), 0);
    return { events: [...existing], latestSequence, changed: false };
  }
  const bySeq = new Map<number, AsyncTaskEvent>();
  for (const item of existing) bySeq.set(item.sequence, item);
  let changed = false;
  for (const item of incoming) {
    if (!bySeq.has(item.sequence)) {
      bySeq.set(item.sequence, item);
      changed = true;
    }
  }
  if (!changed) {
    const latestSequence = existing.reduce((max, item) => Math.max(max, item.sequence), 0);
    return { events: [...existing], latestSequence, changed: false };
  }
  const events = [...bySeq.values()].sort((a, b) => a.sequence - b.sequence);
  const latestSequence = events.length > 0 ? events[events.length - 1].sequence : 0;
  return { events, latestSequence, changed: true };
}

function sortAsyncTaskGroups(groups: readonly AsyncTaskGroupSummary[]): AsyncTaskGroupSummary[] {
  return [...groups].sort((a, b) => {
    const aCreated = Date.parse(a.createdAt);
    const bCreated = Date.parse(b.createdAt);
    if (Number.isFinite(aCreated) && Number.isFinite(bCreated) && aCreated !== bCreated) {
      return bCreated - aCreated;
    }
    const aUpdated = Date.parse(a.updatedAt);
    const bUpdated = Date.parse(b.updatedAt);
    if (Number.isFinite(aUpdated) && Number.isFinite(bUpdated) && aUpdated !== bUpdated) {
      return bUpdated - aUpdated;
    }
    return a.groupId.localeCompare(b.groupId);
  });
}

function countTerminalMembers(group: AsyncTaskGroupSummary): number {
  return group.members.filter(member => member.status !== undefined && isTerminalAsyncTaskStatus(member.status)).length;
}

function shouldAcceptAsyncTaskGroup(
  existing: AsyncTaskGroupSummary,
  incoming: AsyncTaskGroupSummary,
  strictNewer = false,
): boolean {
  if (existing.version !== undefined || incoming.version !== undefined) {
    const existingVersion = existing.version ?? 0;
    const incomingVersion = incoming.version ?? 0;
    if (incomingVersion < existingVersion) return false;
    if (incomingVersion > existingVersion) return true;
    if (strictNewer) return false;
  }
  const existingRank = GROUP_STATE_RANK[existing.state] ?? 0;
  const incomingRank = GROUP_STATE_RANK[incoming.state] ?? 0;
  if (incomingRank < existingRank) return false;
  if (incomingRank > existingRank) return true;
  const existingTerminal = countTerminalMembers(existing);
  const incomingTerminal = countTerminalMembers(incoming);
  if (incomingTerminal < existingTerminal) return false;
  if (incomingTerminal > existingTerminal) return true;
  const existingUpdated = Date.parse(existing.updatedAt);
  const incomingUpdated = Date.parse(incoming.updatedAt);
  if (Number.isFinite(existingUpdated) && Number.isFinite(incomingUpdated)) {
    if (incomingUpdated < existingUpdated) return false;
    if (incomingUpdated > existingUpdated) return true;
  }
  if (incoming.members.length < existing.members.length) return false;
  if (incoming.members.length > existing.members.length) return true;
  return !strictNewer;
}

function mergeAsyncTaskGroup(
  groups: readonly AsyncTaskGroupSummary[],
  incoming: AsyncTaskGroupSummary,
  strictNewer = false,
): { groups: AsyncTaskGroupSummary[]; accepted: boolean } {
  const index = groups.findIndex(item => item.groupId === incoming.groupId);
  if (index >= 0) {
    if (!shouldAcceptAsyncTaskGroup(groups[index], incoming, strictNewer)) {
      return { groups: [...groups], accepted: false };
    }
    const next = [...groups];
    next[index] = incoming;
    return { groups: sortAsyncTaskGroups(next), accepted: true };
  }
  return { groups: sortAsyncTaskGroups([incoming, ...groups]), accepted: true };
}

function mergeSnapshotTaskGroups(
  snapshotGroups: readonly AsyncTaskGroupSummary[],
  existingGroups: readonly AsyncTaskGroupSummary[],
): AsyncTaskGroupSummary[] {
  let merged = sortAsyncTaskGroups(snapshotGroups);
  for (const cached of existingGroups) {
    merged = mergeAsyncTaskGroup(merged, cached, true).groups;
  }
  return merged;
}

function sortAsyncTasks(tasks: readonly AsyncTaskSummary[]): AsyncTaskSummary[] {
  return [...tasks].sort((a, b) => {
    const aCreated = Date.parse(a.createdAt);
    const bCreated = Date.parse(b.createdAt);
    if (Number.isFinite(aCreated) && Number.isFinite(bCreated) && aCreated !== bCreated) {
      return bCreated - aCreated;
    }
    const aUpdated = Date.parse(a.updatedAt);
    const bUpdated = Date.parse(b.updatedAt);
    if (Number.isFinite(aUpdated) && Number.isFinite(bUpdated) && aUpdated !== bUpdated) {
      return bUpdated - aUpdated;
    }
    return 0;
  });
}

function shouldAcceptAsyncTask(
  existing: AsyncTaskSummary,
  incoming: AsyncTaskSummary,
  source: 'sse' | 'rest',
): boolean {
  if (existing.version !== undefined || incoming.version !== undefined) {
    const existingVersion = existing.version ?? 0;
    const incomingVersion = incoming.version ?? 0;
    if (incomingVersion < existingVersion) return false;
    if (source === 'rest' && incomingVersion === existingVersion) return false;
    return true;
  }
  const existingUpdated = Date.parse(existing.updatedAt);
  const incomingUpdated = Date.parse(incoming.updatedAt);
  if (Number.isFinite(existingUpdated) && Number.isFinite(incomingUpdated) && incomingUpdated < existingUpdated) {
    return false;
  }
  return true;
}

function mergeAsyncTask(
  tasks: readonly AsyncTaskSummary[],
  incoming: AsyncTaskSummary,
  source: 'sse' | 'rest' = 'sse',
): { tasks: AsyncTaskSummary[]; accepted: boolean } {
  const index = tasks.findIndex(item => item.taskId === incoming.taskId);
  if (index >= 0) {
    if (!shouldAcceptAsyncTask(tasks[index], incoming, source)) {
      return { tasks: [...tasks], accepted: false };
    }
    const next = [...tasks];
    next[index] = incoming;
    return { tasks: sortAsyncTasks(next), accepted: true };
  }
  return { tasks: sortAsyncTasks([incoming, ...tasks]), accepted: true };
}

export function upsertAsyncTask(
  tasks: readonly AsyncTaskSummary[],
  incoming: AsyncTaskSummary,
  options?: { source?: 'sse' | 'rest' },
): AsyncTaskSummary[] {
  return mergeAsyncTask(tasks, incoming, options?.source ?? 'sse').tasks;
}

function mergeSnapshotAsyncTasks(
  snapshotTasks: readonly AsyncTaskSummary[],
  existingTasks: readonly AsyncTaskSummary[],
): AsyncTaskSummary[] {
  let merged = [...snapshotTasks];
  for (const cached of existingTasks) {
    const index = merged.findIndex(item => item.taskId === cached.taskId);
    if (index < 0) {
      merged = sortAsyncTasks([cached, ...merged]);
      continue;
    }
    const snap = merged[index];
    if (cached.version !== undefined || snap.version !== undefined) {
      const cachedVer = cached.version ?? 0;
      const snapVer = snap.version ?? 0;
      if (cachedVer > snapVer) {
        merged[index] = cached;
      } else if (cachedVer === snapVer) {
        let next = snap;
        if (cached.cancelRequested && !next.cancelRequested) {
          next = { ...next, cancelRequested: true };
        }
        if (cached.runSeq === next.runSeq && cached.unread === false && cached.userReadAt && next.unread) {
          next = { ...next, unread: false, userReadAt: cached.userReadAt };
        }
        merged[index] = next;
      }
      continue;
    }
    const cachedUpdated = Date.parse(cached.updatedAt);
    const snapUpdated = Date.parse(snap.updatedAt);
    if (Number.isFinite(cachedUpdated) && Number.isFinite(snapUpdated) && cachedUpdated > snapUpdated) {
      merged[index] = cached;
    } else {
      let next = snap;
      if (cached.cancelRequested && !next.cancelRequested) {
        next = { ...next, cancelRequested: true };
      }
      if (cached.runSeq === next.runSeq && cached.unread === false && cached.userReadAt && next.unread) {
        next = { ...next, unread: false, userReadAt: cached.userReadAt };
      }
      merged[index] = next;
    }
  }
  return sortAsyncTasks(merged);
}

export function deriveConversationSummary(data: ConversationData): ConversationSummary {
  const base = data.snapshot.conversation;
  const runningSubagentCount = data.asyncTasks.filter(item => isActiveAsyncTaskStatus(item.status)).length;
  const unreadSubagentCount = data.asyncTasks.filter(item => item.unread === true).length;
  return {
    ...base,
    status: data.snapshot.status,
    busy: data.snapshot.busy,
    ...(data.snapshot.model ? { model: data.snapshot.model } : {}),
    taskId: data.snapshot.busy ? (data.snapshot.taskId ?? base.taskId) : undefined,
    runningSubagentCount,
    unreadSubagentCount,
  };
}

function withDerivedSummary(data: ConversationData): ConversationData {
  const conversation = deriveConversationSummary(data);
  return {
    ...data,
    snapshot: { ...data.snapshot, conversation },
  };
}

export function applyEvent(data: ConversationData, event: WorkspaceEvent): ConversationData {
  const summary = (event as GlobalWorkspaceEvent).summary;
  if (event.event === 'async_task_event' || event.event === 'async_task_command_updated') {
    return data;
  }
  if (event.event === 'conversation_updated') {
    if (!summary) return data;
    const snapshot: ConversationSnapshot = {
      ...data.snapshot,
      conversation: summary,
      status: summary.status ?? data.snapshot.status,
      busy: summary.busy ?? data.snapshot.busy,
      model: summary.model ?? data.snapshot.model,
    };
    return withDerivedSummary({ ...data, snapshot });
  }
  if (event.event === 'async_task_created' || event.event === 'async_task_updated') {
    if (event.sequence > 0 && event.sequence <= data.latest) return data;
    const task = isAsyncTaskSummary(event.task) ? event.task : undefined;
    const merged = task ? mergeAsyncTask(data.asyncTasks, task, 'sse') : { tasks: data.asyncTasks, accepted: true };
    const append = event.sequence > data.latest;
    if (!merged.accepted && !append) return data;
    const events = append ? [...data.events, event] : data.events;
    const latest = append ? event.sequence : data.latest;
    const snapshot: ConversationSnapshot = {
      ...data.snapshot,
      conversation: merged.accepted ? (summary ?? data.snapshot.conversation) : data.snapshot.conversation,
      status: merged.accepted ? (summary?.status ?? data.snapshot.status) : data.snapshot.status,
      busy: merged.accepted ? (summary?.busy ?? data.snapshot.busy) : data.snapshot.busy,
      asyncTasks: merged.tasks,
      taskGroups: data.taskGroups,
      events,
    };
    return withDerivedSummary({ snapshot, events, asyncTasks: merged.tasks, taskGroups: data.taskGroups, latest });
  }
  if (event.event === 'async_task_group_updated') {
    if (event.sequence > 0 && event.sequence <= data.latest) return data;
    const group = isAsyncTaskGroupSummary(event.group) ? event.group : undefined;
    const merged = group ? mergeAsyncTaskGroup(data.taskGroups, group) : { groups: data.taskGroups, accepted: true };
    const append = event.sequence > data.latest;
    if (!merged.accepted && !append) return data;
    const events = append ? [...data.events, event] : data.events;
    const latest = append ? event.sequence : data.latest;
    const snapshot: ConversationSnapshot = {
      ...data.snapshot,
      conversation: merged.accepted ? (summary ?? data.snapshot.conversation) : data.snapshot.conversation,
      status: merged.accepted ? (summary?.status ?? data.snapshot.status) : data.snapshot.status,
      busy: merged.accepted ? (summary?.busy ?? data.snapshot.busy) : data.snapshot.busy,
      asyncTasks: data.asyncTasks,
      taskGroups: merged.groups,
      events,
    };
    return withDerivedSummary({ snapshot, events, asyncTasks: data.asyncTasks, taskGroups: merged.groups, latest });
  }
  if (event.event === 'async_task_report_started') {
    if (event.sequence > 0 && event.sequence <= data.latest) return data;
    const append = event.sequence > data.latest;
    const events = append ? [...data.events, event] : data.events;
    const latest = append ? event.sequence : data.latest;
    const snapshot: ConversationSnapshot = {
      ...data.snapshot,
      conversation: summary ?? data.snapshot.conversation,
      status: summary?.status ?? data.snapshot.status,
      busy: summary?.busy ?? data.snapshot.busy,
      taskGroups: data.taskGroups,
      events,
    };
    return withDerivedSummary({ snapshot, events, asyncTasks: data.asyncTasks, taskGroups: data.taskGroups, latest });
  }
  if (event.sequence <= data.latest) return data;
  let events = [...data.events];
  if (event.event === 'history_rewound') {
    events = events.filter(item => item.sequence < Number(event.beforeSequence) && item.event !== 'history_rewound');
  }
  events.push(event);
  let snapshot: ConversationSnapshot;
  if (event.event === 'workspace_state') {
    const nextBusy = typeof event.busy === 'boolean' ? event.busy : (summary?.busy ?? data.snapshot.busy);
    const nextTaskId = 'taskId' in event
      ? (event.taskId as string | undefined)
      : (nextBusy ? (summary?.taskId ?? data.snapshot.taskId) : undefined);
    snapshot = {
      ...data.snapshot,
      ...event,
      busy: nextBusy,
      taskId: nextTaskId,
      conversation: summary ?? data.snapshot.conversation,
      environmentControl: (event.environmentControl as EnvironmentControlSnapshot | undefined) ?? data.snapshot.environmentControl,
      asyncTasks: data.asyncTasks,
      taskGroups: data.taskGroups,
      events,
    } as ConversationSnapshot;
  } else if (event.event === 'environment_control_changed') {
    snapshot = {
      ...data.snapshot,
      conversation: summary ?? data.snapshot.conversation,
      status: summary?.status ?? data.snapshot.status,
      busy: summary?.busy ?? data.snapshot.busy,
      environmentControl: (event.environmentControl as EnvironmentControlSnapshot | undefined) ?? data.snapshot.environmentControl,
      asyncTasks: data.asyncTasks,
      taskGroups: data.taskGroups,
      events,
    };
  } else {
    snapshot = {
      ...data.snapshot,
      conversation: summary ?? data.snapshot.conversation,
      status: summary?.status ?? data.snapshot.status,
      busy: summary?.busy ?? data.snapshot.busy,
      asyncTasks: data.asyncTasks,
      taskGroups: data.taskGroups,
      events,
    };
  }
  return withDerivedSummary({ snapshot, events, asyncTasks: data.asyncTasks, taskGroups: data.taskGroups, latest: event.sequence });
}
export function initialData(snapshot: ConversationSnapshot): ConversationData {
  const asyncTasks = sortAsyncTasks(snapshot.asyncTasks ?? []);
  const taskGroups = sortAsyncTaskGroups(snapshot.taskGroups ?? []);
  return withDerivedSummary({
    snapshot: { ...snapshot, events: snapshot.events, asyncTasks, taskGroups },
    events: snapshot.events,
    asyncTasks,
    taskGroups,
    latest: snapshot.events.reduce((latest, event) => Math.max(latest, event.sequence), 0),
  });
}

/** 全局事件流按 conversation 分桶；快照与实时事件通过 sequence 合并。 */
export class WorkspaceStore {
  private state: StoreState = { ready: false, connection: 'connecting', conversations: {}, data: {}, taskDetails: {}, titleMaxLength: 80, tools: [] };
  private listeners = new Set<() => void>();
  private pending = new Map<string, GlobalWorkspaceEvent[]>();
  private pendingRestTasks = new Map<string, AsyncTaskSummary[]>();
  private loadingTaskDetails = new Set<string>();
  private taskDetailLoadPromises = new Map<string, Promise<AsyncTaskDetailState | undefined>>();
  private taskDetailLoadVersions = new Map<string, number>();
  private pendingTaskDetailEvents = new Map<string, GlobalWorkspaceEvent[]>();
  private pendingRestCommands = new Map<string, AsyncTaskCommand[]>();
  private recoveryEvents: GlobalWorkspaceEvent[] = [];
  private deletedConversationIds = new Set<string>();
  private loading = new Set<string>();
  private loadPromises = new Map<string, Promise<void>>();
  private loadVersions = new Map<string, number>();
  private recovering = 0;
  private recoveryVersion = 0;
  private appliedBootstrapCursor = 0;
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
        selectedId, titleMaxLength: bootstrap.titleMaxLength ?? 80,
        tools: bootstrap.tools, asrEnabled: bootstrap.asr, error: undefined };
      this.cursor = bootstrap.cursor;
      this.appliedBootstrapCursor = Math.max(this.appliedBootstrapCursor, bootstrap.cursor);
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

  private getTaskDetails(): Record<string, AsyncTaskDetailState> {
    return this.state.taskDetails ?? {};
  }

  private receiveTaskDetailEvent(event: GlobalWorkspaceEvent) {
    const taskId = typeof event.taskId === 'string' ? event.taskId : undefined;
    if (!taskId) return;
    if (this.loadingTaskDetails.has(taskId) || this.recovering > 0) {
      const pending = this.pendingTaskDetailEvents.get(taskId) ?? [];
      pending.push(event);
      this.pendingTaskDetailEvents.set(taskId, pending);
    }
    const existing = this.getTaskDetails()[taskId];
    if (!existing) return;
    if (event.event === 'async_task_event') {
      const taskEvent = isAsyncTaskEvent(event.taskEvent) ? event.taskEvent : undefined;
      if (!taskEvent) return;
      const merged = mergeAsyncTaskEvents(existing.events, [taskEvent]);
      if (!merged.changed) return;
      this.state = {
        ...this.state,
        taskDetails: {
          ...this.getTaskDetails(),
          [taskId]: {
            ...existing,
            events: merged.events,
            latestSequence: merged.latestSequence,
          },
        },
      };
      this.emit();
      return;
    }
    if (event.event === 'async_task_command_updated') {
      const command = isAsyncTaskCommand(event.command) ? event.command : undefined;
      if (!command) return;
      const nextCommands = upsertAsyncTaskCommand(existing.commands, command);
      this.state = {
        ...this.state,
        taskDetails: {
          ...this.getTaskDetails(),
          [taskId]: {
            ...existing,
            commands: nextCommands,
          },
        },
      };
      this.emit();
    }
  }

  private receive(event: GlobalWorkspaceEvent) {
    if (this.recovering > 0) {
      this.recoveryEvents.push(event);
    }
    if (event.event === 'conversation_deleted') {
      this.deletedConversationIds.add(event.conversationId);
      this.removeLocal(event.conversationId, event.replacementId);
      this.emit();
      return;
    }
    if (this.deletedConversationIds.has(event.conversationId)) {
      return;
    }
    if (event.event === 'async_task_event' || event.event === 'async_task_command_updated') {
      this.receiveTaskDetailEvent(event);
      return;
    }
    if (this.loading.has(event.conversationId) || this.recovering > 0) {
      const pending = this.pending.get(event.conversationId) ?? [];
      pending.push(event);
      this.pending.set(event.conversationId, pending);
    }
    const data = this.state.data[event.conversationId];
    if (data) {
      const next = applyEvent(data, event);
      if (next !== data) {
        this.state = {
          ...this.state,
          conversations: { ...this.state.conversations, [event.conversationId]: next.snapshot.conversation },
          data: { ...this.state.data, [event.conversationId]: next },
        };
      }
    } else if (event.summary) {
      this.state = {
        ...this.state,
        conversations: { ...this.state.conversations, [event.conversationId]: event.summary },
      };
    }
    this.emit();
  }

  private removeLocal(id: string, replacementId?: string) {
    const conversations = { ...this.state.conversations };
    const data = { ...this.state.data };
    const taskDetails = { ...this.getTaskDetails() };
    delete conversations[id]; delete data[id];
    for (const [taskId, detail] of Object.entries(taskDetails)) {
      if (detail.conversationId === id) {
        delete taskDetails[taskId];
        this.loadingTaskDetails.delete(taskId);
        this.taskDetailLoadPromises.delete(taskId);
        this.pendingTaskDetailEvents.delete(taskId);
        this.pendingRestCommands.delete(taskId);
        this.taskDetailLoadVersions.set(taskId, (this.taskDetailLoadVersions.get(taskId) ?? 0) + 1);
      }
    }
    clearConversationDrafts(id);
    this.pending.delete(id); this.pendingRestTasks.delete(id); this.loading.delete(id); this.loadPromises.delete(id);
    this.loadVersions.set(id, (this.loadVersions.get(id) ?? 0) + 1);
    let selectedId = this.state.selectedId;
    let switchedToUncached: string | undefined;
    if (selectedId === id) {
      selectedId = replacementId && conversations[replacementId] ? replacementId : Object.keys(conversations)[0];
      if (selectedId) localStorage.setItem('orbit.selected-conversation', selectedId);
      else localStorage.removeItem('orbit.selected-conversation');
      this.syncUrl(selectedId, false);
      if (selectedId && !data[selectedId] && !this.loading.has(selectedId)) {
        switchedToUncached = selectedId;
      }
    }
    this.state = { ...this.state, conversations, data, taskDetails, selectedId };
    if (switchedToUncached) {
      void this.load(switchedToUncached);
    }
  }

  async load(id: string, force = false) {
    if (!force && this.state.data[id]) return;
    if (!force && this.loadPromises.has(id)) return this.loadPromises.get(id)!;
    const version = (this.loadVersions.get(id) ?? 0) + 1;
    this.loadVersions.set(id, version);
    this.loading.add(id);
    const task = (async () => {
      try {
        const snapshot = await api.conversation(id);
        if (this.loadVersions.get(id) !== version || !this.state.conversations[id]) return;
        let data = initialData(snapshot);
        const cachedTasks = [
          ...(this.state.data[id]?.asyncTasks ?? []),
          ...(this.pendingRestTasks.get(id) ?? []),
        ];
        if (cachedTasks.length > 0) {
          const mergedTasks = mergeSnapshotAsyncTasks(data.asyncTasks, cachedTasks);
          data = { ...data, asyncTasks: mergedTasks, snapshot: { ...data.snapshot, asyncTasks: mergedTasks } };
        }
        const cachedGroups = this.state.data[id]?.taskGroups ?? [];
        if (cachedGroups.length > 0) {
          const mergedGroups = mergeSnapshotTaskGroups(data.taskGroups, cachedGroups);
          data = { ...data, taskGroups: mergedGroups, snapshot: { ...data.snapshot, taskGroups: mergedGroups } };
        }
        this.pendingRestTasks.delete(id);
        const snapshotCursor = typeof snapshot.cursor === 'number' ? snapshot.cursor : undefined;
        const toReplay = (this.pending.get(id) ?? [])
          .filter(event => snapshotCursor === undefined || typeof event.cursor !== 'number' || event.cursor > snapshotCursor)
          .sort((a, b) => {
            const aCursor = typeof a.cursor === 'number' ? a.cursor : Number.POSITIVE_INFINITY;
            const bCursor = typeof b.cursor === 'number' ? b.cursor : Number.POSITIVE_INFINITY;
            return aCursor - bCursor;
          });
        for (const event of toReplay) {
          data = applyEvent(data, event);
        }
        data = withDerivedSummary(data);
        this.pending.delete(id);
        this.state = {
          ...this.state,
          data: { ...this.state.data, [id]: data },
          conversations: { ...this.state.conversations, [id]: data.snapshot.conversation },
        };
      } catch (error) {
        if (this.loadVersions.get(id) === version && this.state.conversations[id]) this.patch({ error: message(error) });
      } finally {
        if (this.loadVersions.get(id) === version) {
          this.loading.delete(id);
          this.loadPromises.delete(id);
          this.pending.delete(id);
          this.pendingRestTasks.delete(id);
        }
        this.emit();
      }
    })();
    this.loadPromises.set(id, task);
    return task;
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
    const sameServer = !this.state.serverId || !snapshot.serverId || snapshot.serverId === this.state.serverId;
    if (
      sameServer &&
      (this.deletedConversationIds.has(snapshot.conversationId) ||
        (typeof snapshot.cursor === 'number' &&
          snapshot.cursor < this.appliedBootstrapCursor &&
          !this.state.conversations[snapshot.conversationId]))
    ) {
      return;
    }
    const existingData = this.state.data[snapshot.conversationId];
    const data = existingData ?? initialData(snapshot);
    const summary = this.state.conversations[snapshot.conversationId] ?? snapshot.conversation;
    if (this.recovering > 0) {
      this.recoveryEvents.push({
        cursor: typeof snapshot.cursor === 'number' ? snapshot.cursor : Number.POSITIVE_INFINITY,
        sequence: 0,
        timestamp: summary.createdAt,
        event: 'conversation_created',
        conversationId: snapshot.conversationId,
        summary,
      });
    }
    this.state = {
      ...this.state,
      data: { ...this.state.data, [snapshot.conversationId]: data },
      conversations: { ...this.state.conversations, [snapshot.conversationId]: summary },
    };
    this.select(snapshot.conversationId);
  }

  async rename(id: string, title: string) {
    const summary = await api.rename(id, title);
    if (this.deletedConversationIds.has(id) || !this.state.conversations[id]) return;
    const data = this.state.data[id];
    this.state = { ...this.state, conversations: { ...this.state.conversations, [id]: summary },
      data: data ? { ...this.state.data, [id]: { ...data, snapshot: { ...data.snapshot, conversation: summary } } } : this.state.data };
    this.emit();
  }

  async delete(id: string) {
    const current = this.state.conversations[id];
    if (current && (current.busy || (current.runningSubagentCount ?? 0) > 0)) {
      throw new Error('任务运行中，请先停止再删除会话。');
    }
    const result = await api.delete(id);
    this.deletedConversationIds.add(id);
    this.removeLocal(id, result.replacementId);
    this.emit();
  }

  private upsertLocalAsyncTask(
    conversationId: string,
    task: AsyncTaskSummary,
    source: 'sse' | 'rest' = 'rest',
    options?: { allowReadReceiptPatch?: boolean },
  ) {
    const data = this.state.data[conversationId];
    if (!data) {
      if (this.loading.has(conversationId)) {
        const current = this.pendingRestTasks.get(conversationId) ?? [];
        this.pendingRestTasks.set(conversationId, upsertAsyncTask(current, task, { source }));
      }
      return;
    }
    const merged = mergeAsyncTask(data.asyncTasks, task, source);
    let nextTasks = merged.tasks;
    let accepted = merged.accepted;
    if (!accepted && options?.allowReadReceiptPatch) {
      const idx = data.asyncTasks.findIndex(item => item.taskId === task.taskId);
      if (idx >= 0) {
        const existing = data.asyncTasks[idx];
        const sameRun = existing.runSeq === task.runSeq;
        const sameToken = Boolean(existing.unreadToken && task.unreadToken && existing.unreadToken === task.unreadToken);
        const versionNotOlder = (existing.version ?? 0) <= (task.version ?? existing.version ?? 0);
        if (sameRun && sameToken && versionNotOlder && (existing.unread || task.userReadAt !== existing.userReadAt)) {
          nextTasks = [...data.asyncTasks];
          nextTasks[idx] = {
            ...existing,
            unread: task.unread ?? false,
            ...(task.userReadAt !== undefined ? { userReadAt: task.userReadAt } : {}),
          };
          accepted = true;
        }
      }
    }
    if (!accepted) return;
    const nextData = withDerivedSummary({
      ...data,
      asyncTasks: nextTasks,
      snapshot: { ...data.snapshot, asyncTasks: nextTasks },
    });
    this.state = {
      ...this.state,
      conversations: { ...this.state.conversations, [conversationId]: nextData.snapshot.conversation },
      data: { ...this.state.data, [conversationId]: nextData },
    };
    this.emit();
  }

  private upsertLocalTaskCommand(conversationId: string, taskId: string, command: AsyncTaskCommand) {
    if (this.loadingTaskDetails.has(taskId)) {
      const current = this.pendingRestCommands.get(taskId) ?? [];
      this.pendingRestCommands.set(taskId, upsertAsyncTaskCommand(current, command));
    }
    const existing = this.getTaskDetails()[taskId];
    const nextDetail: AsyncTaskDetailState = existing
      ? { ...existing, commands: upsertAsyncTaskCommand(existing.commands, command) }
      : {
          taskId,
          conversationId,
          events: [],
          commands: [command],
          latestSequence: 0,
        };
    this.state = {
      ...this.state,
      taskDetails: {
        ...this.getTaskDetails(),
        [taskId]: nextDetail,
      },
    };
    this.emit();
  }

  async loadTaskDetail(conversationId: string, taskId: string, force = false): Promise<AsyncTaskDetailState | undefined> {
    if (!force && this.taskDetailLoadPromises.has(taskId)) {
      return this.taskDetailLoadPromises.get(taskId)!;
    }
    const version = (this.taskDetailLoadVersions.get(taskId) ?? 0) + 1;
    this.taskDetailLoadVersions.set(taskId, version);
    this.loadingTaskDetails.add(taskId);
    const previous = this.getTaskDetails()[taskId];
    this.state = {
      ...this.state,
      taskDetails: {
        ...this.getTaskDetails(),
        [taskId]: previous
          ? { ...previous, loading: true, error: undefined }
          : { taskId, conversationId, events: [], commands: [], latestSequence: 0, loading: true, loaded: false },
      },
    };
    this.emit();

    const taskPromise = (async () => {
      try {
        const detail = await api.taskDetail(conversationId, taskId);
        if (this.taskDetailLoadVersions.get(taskId) !== version || this.deletedConversationIds.has(conversationId)) {
          return this.getTaskDetails()[taskId];
        }
        if (detail.task) {
          this.upsertLocalAsyncTask(conversationId, detail.task, 'rest');
        }
        const snapshotMerged = mergeAsyncTaskEvents([], detail.events ?? []);
        let events = snapshotMerged.events;
        let latestSequence = snapshotMerged.latestSequence;
        let commands = sortAsyncTaskCommands(detail.commands ?? []);

        const currentCached = this.getTaskDetails()[taskId];
        if (currentCached && currentCached.conversationId === conversationId) {
          const newerCachedEvents = currentCached.events.filter(item => item.sequence > latestSequence);
          if (newerCachedEvents.length > 0) {
            const combined = mergeAsyncTaskEvents(events, newerCachedEvents);
            events = combined.events;
            latestSequence = combined.latestSequence;
          }
          if (currentCached.commands.length > 0) {
            commands = mergeAsyncTaskCommands(commands, currentCached.commands);
          }
        }

        const restCommands = this.pendingRestCommands.get(taskId) ?? [];
        if (restCommands.length > 0) {
          commands = mergeAsyncTaskCommands(commands, restCommands);
        }
        this.pendingRestCommands.delete(taskId);

        const snapshotCursor = typeof detail.cursor === 'number' ? detail.cursor : undefined;
        const buffered = (this.pendingTaskDetailEvents.get(taskId) ?? [])
          .filter(event => snapshotCursor === undefined || typeof event.cursor !== 'number' || event.cursor > snapshotCursor)
          .sort((a, b) => {
            const aCursor = typeof a.cursor === 'number' ? a.cursor : Number.POSITIVE_INFINITY;
            const bCursor = typeof b.cursor === 'number' ? b.cursor : Number.POSITIVE_INFINITY;
            return aCursor - bCursor;
          });
        for (const event of buffered) {
          if (event.event === 'async_task_event' && isAsyncTaskEvent(event.taskEvent)) {
            const combined = mergeAsyncTaskEvents(events, [event.taskEvent]);
            events = combined.events;
            latestSequence = combined.latestSequence;
          } else if (event.event === 'async_task_command_updated' && isAsyncTaskCommand(event.command)) {
            commands = upsertAsyncTaskCommand(commands, event.command);
          }
        }
        this.pendingTaskDetailEvents.delete(taskId);

        const nextDetail: AsyncTaskDetailState = {
          taskId,
          conversationId,
          events,
          commands,
          latestSequence,
          loading: false,
          loaded: true,
          error: undefined,
        };
        this.state = {
          ...this.state,
          taskDetails: {
            ...this.getTaskDetails(),
            [taskId]: nextDetail,
          },
        };
        return nextDetail;
      } catch (error) {
        if (this.taskDetailLoadVersions.get(taskId) === version && !this.deletedConversationIds.has(conversationId)) {
          const cur = this.getTaskDetails()[taskId];
          this.state = {
            ...this.state,
            taskDetails: {
              ...this.getTaskDetails(),
              [taskId]: {
                taskId,
                conversationId,
                events: cur?.events ?? [],
                commands: cur?.commands ?? [],
                latestSequence: cur?.latestSequence ?? 0,
                loading: false,
                loaded: cur?.loaded ?? false,
                error: message(error),
              },
            },
          };
        }
        throw error;
      } finally {
        if (this.taskDetailLoadVersions.get(taskId) === version) {
          this.loadingTaskDetails.delete(taskId);
          this.taskDetailLoadPromises.delete(taskId);
          this.pendingTaskDetailEvents.delete(taskId);
          this.pendingRestCommands.delete(taskId);
        }
        this.emit();
      }
    })();

    this.taskDetailLoadPromises.set(taskId, taskPromise);
    return taskPromise;
  }

  async sendTaskCommand(
    conversationId: string,
    taskId: string,
    body: { type: 'steer' | 'follow_up'; text: string; runSeq?: number },
  ): Promise<SendTaskCommandResult> {
    const result = await api.sendTaskCommand(conversationId, taskId, body);
    if (result.task) {
      this.upsertLocalAsyncTask(conversationId, result.task, 'rest');
    }
    if (result.accepted && result.command) {
      this.upsertLocalTaskCommand(conversationId, taskId, result.command);
    }
    return result;
  }

  async answerTaskQuestion(
    conversationId: string,
    taskId: string,
    questionId: string,
    answer: string,
  ): Promise<AnswerTaskQuestionResult> {
    const result = await api.answerTaskQuestion(conversationId, taskId, questionId, answer);
    if (result.task) {
      this.upsertLocalAsyncTask(conversationId, result.task, 'rest');
    }
    if (result.accepted && result.command) {
      this.upsertLocalTaskCommand(conversationId, taskId, result.command);
    }
    return result;
  }

  async resumeAsyncTask(
    conversationId: string,
    taskId: string,
    body: { instruction: string; runSeq?: number; capabilities?: AsyncTaskCapability[] },
  ): Promise<AsyncTaskSummary> {
    try {
      const { task } = await api.resumeTask(conversationId, taskId, body);
      this.upsertLocalAsyncTask(conversationId, task, 'rest');
      return task;
    } catch (error) {
      const conflictTask = (error as { task?: AsyncTaskSummary } | undefined)?.task;
      if (conflictTask) {
        this.upsertLocalAsyncTask(conversationId, conflictTask, 'rest');
      }
      throw error;
    }
  }

  async markAsyncTaskRead(
    conversationId: string,
    taskId: string,
    runSeq?: number,
    token?: string,
  ): Promise<AsyncTaskSummary> {
    const { task } = await api.markTaskRead(conversationId, taskId, runSeq, token);
    this.upsertLocalAsyncTask(conversationId, task, 'rest', { allowReadReceiptPatch: true });
    return task;
  }

  async createAsyncTask(
    conversationId: string,
    body: { title?: string; instruction: string; capabilities?: AsyncTaskCapability[]; model?: string },
  ): Promise<AsyncTaskSummary> {
    const { task } = await api.createTask(conversationId, body);
    this.upsertLocalAsyncTask(conversationId, task, 'rest');
    return task;
  }

  async cancelAsyncTask(conversationId: string, taskId: string, runSeq: number): Promise<{ task: AsyncTaskSummary; outcome: AsyncTaskCancelOutcome; message?: string }> {
    const result = await api.cancelTask(conversationId, taskId, runSeq);
    const task: AsyncTaskSummary = result.outcome === 'cancel_requested'
      && result.task.runSeq === runSeq
      && !isTerminalAsyncTaskStatus(result.task.status)
      ? { ...result.task, cancelRequested: true }
      : result.task;
    this.upsertLocalAsyncTask(conversationId, task, 'rest');
    return { ...result, task };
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
    this.recovering += 1;
    const recoveryVer = ++this.recoveryVersion;
    let handedOff = false;
    try {
      const bootstrap = await api.bootstrap();
      const sameServer = !this.state.serverId || bootstrap.serverId === this.state.serverId;
      // 同一服务端实例下按全局游标单调裁决：严格拒绝游标更旧的响应，
      // 游标相等时保留较晚发起的恢复；游标更新的响应即使更早发起也必须生效。
      if (
        sameServer &&
        (bootstrap.cursor < this.appliedBootstrapCursor ||
          (bootstrap.cursor === this.appliedBootstrapCursor && recoveryVer !== this.recoveryVersion))
      ) {
        return;
      }
      if (!sameServer) {
        this.deletedConversationIds.clear();
        this.appliedBootstrapCursor = bootstrap.cursor;
      } else {
        this.appliedBootstrapCursor = Math.max(this.appliedBootstrapCursor, bootstrap.cursor);
      }
      this.cursor = sameServer ? Math.max(this.cursor, bootstrap.cursor) : bootstrap.cursor;
      const conversations = Object.fromEntries(
        bootstrap.conversations
          .filter(item => !this.deletedConversationIds.has(item.id))
          .map(item => [item.id, item]),
      );
      let selectedId: string | undefined = this.state.selectedId;
      const replayGlobal = this.recoveryEvents
        .filter(event => typeof event.cursor !== 'number' || event.cursor > bootstrap.cursor)
        .sort((a, b) => {
          const aCursor = typeof a.cursor === 'number' ? a.cursor : Number.POSITIVE_INFINITY;
          const bCursor = typeof b.cursor === 'number' ? b.cursor : Number.POSITIVE_INFINITY;
          return aCursor - bCursor;
        });
      for (const event of replayGlobal) {
        if (event.event === 'conversation_deleted') {
          this.deletedConversationIds.add(event.conversationId);
          delete conversations[event.conversationId];
          this.pending.delete(event.conversationId);
          this.pendingRestTasks.delete(event.conversationId);
          this.loading.delete(event.conversationId);
          if (selectedId === event.conversationId) {
            selectedId = event.replacementId && conversations[event.replacementId]
              ? event.replacementId
              : Object.keys(conversations)[0];
          }
          continue;
        }
        if (this.deletedConversationIds.has(event.conversationId)) continue;
        if (event.summary) {
          conversations[event.conversationId] = event.summary;
        }
      }
      const data = Object.fromEntries(Object.keys(this.state.data).filter(id => conversations[id]).map(id => [id, this.state.data[id]]));
      const taskDetails = Object.fromEntries(
        Object.entries(this.state.taskDetails ?? {}).filter(([, detail]) => Boolean(conversations[detail.conversationId])),
      );
      const pending = new Map([...this.pending].filter(([id]) => conversations[id]));
      this.pending = pending;
      this.loading = new Set([...this.loading].filter(id => conversations[id]));
      if (!selectedId || !conversations[selectedId]) {
        selectedId = Object.keys(conversations)[0];
      }
      if (selectedId) localStorage.setItem('orbit.selected-conversation', selectedId);
      else localStorage.removeItem('orbit.selected-conversation');
      this.syncUrl(selectedId, false);
      this.state = { ...this.state, serverId: bootstrap.serverId,
        conversations, data, taskDetails, selectedId, tools: bootstrap.tools };
      const reloadIds = new Set(Object.keys(data));
      if (selectedId) reloadIds.add(selectedId);
      for (const id of reloadIds) this.loading.add(id);
      const reloadTaskDetails = Object.values(taskDetails);
      for (const detail of reloadTaskDetails) this.loadingTaskDetails.add(detail.taskId);
      this.recovering -= 1;
      handedOff = true;
      if (this.recovering === 0) {
        this.recoveryEvents = [];
        for (const id of [...this.pending.keys()]) {
          if (!this.loading.has(id)) this.pending.delete(id);
        }
        for (const taskId of [...this.pendingTaskDetailEvents.keys()]) {
          if (!this.loadingTaskDetails.has(taskId)) this.pendingTaskDetailEvents.delete(taskId);
        }
      }
      await Promise.all([
        ...[...reloadIds].map(id => this.load(id, true)),
        ...reloadTaskDetails.map(detail => this.loadTaskDetail(detail.conversationId, detail.taskId, true).catch(() => undefined)),
      ]);
      // 若详情重载期间当前选中会话被删除并切到了未缓存的替代会话，补载并等待该替代会话详情就绪。
      while (this.state.selectedId && this.state.conversations[this.state.selectedId] && !this.state.data[this.state.selectedId]) {
        const target = this.state.selectedId;
        await this.load(target);
        if (this.state.selectedId === target) break;
      }
    } catch (error) {
      if (recoveryVer === this.recoveryVersion) this.patch({ error: message(error) });
    } finally {
      if (!handedOff) {
        this.recovering -= 1;
        if (this.recovering === 0) {
          this.recoveryEvents = [];
          for (const id of [...this.pending.keys()]) {
            if (!this.loading.has(id)) this.pending.delete(id);
          }
        }
      }
    }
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

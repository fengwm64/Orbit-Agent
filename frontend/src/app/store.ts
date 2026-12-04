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
  type DeferredReportBatch,
  type EnvironmentControlSnapshot,
  type ExclusiveResourceFenceState,
  type ExclusiveResourceKind,
  type GlobalWorkspaceEvent,
  type ResolveTaskSideEffectInput,
  type SendTaskCommandResult,
  type ToolMetadata,
  type WorkspaceEvent,
} from './types';

interface ImportDeliveryBatchResult {
  cursor?: number;
  batchId: string;
  accepted: true;
  deferredBatches?: DeferredReportBatch[];
  deferredReportCount?: number;
}

interface ArchiveSnapshotState {
  archived: boolean;
  archivedAt?: string;
}

function applyArchiveStateToSummary(
  summary: ConversationSummary,
  archiveState: ArchiveSnapshotState,
): ConversationSummary {
  const next: ConversationSummary = {
    ...summary,
    archived: archiveState.archived,
  };
  if (archiveState.archived && archiveState.archivedAt !== undefined) {
    next.archivedAt = archiveState.archivedAt;
  } else {
    delete next.archivedAt;
  }
  return next;
}

interface StoreState {
  ready: boolean;
  connection: 'connecting' | 'online' | 'reconnecting';
  error?: string;
  serverId?: string;
  conversations: Record<string, ConversationSummary>;
  data: Record<string, ConversationData>;
  taskDetails: Record<string, AsyncTaskDetailState>;
  resourceFences?: ExclusiveResourceFenceState[];
  importingBatchIds?: string[];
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

function isExclusiveResourceFenceState(value: unknown): value is ExclusiveResourceFenceState {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (candidate.resource === 'phone' || candidate.resource === 'browser') && typeof candidate.fenced === 'boolean';
}

function isDeferredReportBatch(value: unknown): value is DeferredReportBatch {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.batchId === 'string'
    && typeof candidate.conversationId === 'string'
    && typeof candidate.reason === 'string'
    && Array.isArray(candidate.taskIds)
    && Array.isArray(candidate.titles);
}

function upsertResourceFence(
  fences: readonly ExclusiveResourceFenceState[],
  incoming: ExclusiveResourceFenceState,
): ExclusiveResourceFenceState[] {
  const index = fences.findIndex(item => item.resource === incoming.resource);
  if (index >= 0) {
    const next = [...fences];
    next[index] = incoming;
    return next;
  }
  return [...fences, incoming];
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
  const deferredReportCount = data.deferredBatches.length;
  return {
    ...base,
    status: data.snapshot.status,
    busy: data.snapshot.busy,
    ...(data.snapshot.model ? { model: data.snapshot.model } : {}),
    taskId: data.snapshot.busy ? (data.snapshot.taskId ?? base.taskId) : undefined,
    runningSubagentCount,
    unreadSubagentCount,
    deferredReportCount,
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
    if (data.syncing || data.syncError) {
      return { ...data, snapshot };
    }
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
      deferredBatches: data.deferredBatches,
      resourceFences: data.resourceFences,
      events,
    };
    return withDerivedSummary({
      ...data,
      snapshot,
      events,
      asyncTasks: merged.tasks,
      taskGroups: data.taskGroups,
      deferredBatches: data.deferredBatches,
      resourceFences: data.resourceFences,
      latest,
    });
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
      deferredBatches: data.deferredBatches,
      resourceFences: data.resourceFences,
      events,
    };
    return withDerivedSummary({
      ...data,
      snapshot,
      events,
      asyncTasks: data.asyncTasks,
      taskGroups: merged.groups,
      deferredBatches: data.deferredBatches,
      resourceFences: data.resourceFences,
      latest,
    });
  }
  if (event.event === 'deferred_batches_updated') {
    if (event.sequence > 0 && event.sequence <= data.latest) return data;
    const rawBatches = Array.isArray(event.deferredBatches)
      ? event.deferredBatches.filter(isDeferredReportBatch)
      : undefined;
    const nextBatches = rawBatches ?? data.deferredBatches;
    const append = event.sequence > data.latest;
    const events = append ? [...data.events, event] : data.events;
    const latest = append ? event.sequence : data.latest;
    const nextConversation: ConversationSummary = {
      ...(summary ?? data.snapshot.conversation),
      deferredReportCount: nextBatches.length,
    };
    const snapshot: ConversationSnapshot = {
      ...data.snapshot,
      conversation: nextConversation,
      status: summary?.status ?? data.snapshot.status,
      busy: summary?.busy ?? data.snapshot.busy,
      asyncTasks: data.asyncTasks,
      taskGroups: data.taskGroups,
      deferredBatches: nextBatches,
      resourceFences: data.resourceFences,
      events,
    };
    return withDerivedSummary({
      ...data,
      snapshot,
      events,
      asyncTasks: data.asyncTasks,
      taskGroups: data.taskGroups,
      deferredBatches: nextBatches,
      resourceFences: data.resourceFences,
      latest,
    });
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
      deferredBatches: data.deferredBatches,
      resourceFences: data.resourceFences,
      events,
    };
    return withDerivedSummary({
      ...data,
      snapshot,
      events,
      asyncTasks: data.asyncTasks,
      taskGroups: data.taskGroups,
      deferredBatches: data.deferredBatches,
      resourceFences: data.resourceFences,
      latest,
    });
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
      deferredBatches: data.deferredBatches,
      resourceFences: data.resourceFences,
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
      deferredBatches: data.deferredBatches,
      resourceFences: data.resourceFences,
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
      deferredBatches: data.deferredBatches,
      resourceFences: data.resourceFences,
      events,
    };
  }
  return withDerivedSummary({
    ...data,
    snapshot,
    events,
    asyncTasks: data.asyncTasks,
    taskGroups: data.taskGroups,
    deferredBatches: data.deferredBatches,
    resourceFences: data.resourceFences,
    latest: event.sequence,
  });
}
export function initialData(snapshot: ConversationSnapshot): ConversationData {
  const asyncTasks = sortAsyncTasks(snapshot.asyncTasks ?? []);
  const taskGroups = sortAsyncTaskGroups(snapshot.taskGroups ?? []);
  const deferredBatches = [...(snapshot.deferredBatches ?? [])];
  const resourceFences = [...(snapshot.resourceFences ?? [])];
  const conversation: ConversationSummary = {
    ...snapshot.conversation,
    deferredReportCount: deferredBatches.length,
  };
  return withDerivedSummary({
    snapshot: { ...snapshot, conversation, events: snapshot.events, asyncTasks, taskGroups, deferredBatches, resourceFences },
    events: snapshot.events,
    asyncTasks,
    taskGroups,
    deferredBatches,
    resourceFences,
    latest: snapshot.events.reduce((latest, event) => Math.max(latest, event.sequence), 0),
  });
}

/** 全局事件流按 conversation 分桶；快照与实时事件通过 sequence 合并。 */
export class WorkspaceStore {
  private state: StoreState = {
    ready: false,
    connection: 'connecting',
    conversations: {},
    data: {},
    taskDetails: {},
    resourceFences: [],
    importingBatchIds: [],
    titleMaxLength: 80,
    tools: [],
  };
  private listeners = new Set<() => void>();
  private pending = new Map<string, GlobalWorkspaceEvent[]>();
  private pendingRestTasks = new Map<string, AsyncTaskSummary[]>();
  private loadingTaskDetails = new Set<string>();
  private taskDetailLoadPromises = new Map<string, Promise<AsyncTaskDetailState | undefined>>();
  private taskDetailLoadVersions = new Map<string, number>();
  private pendingTaskDetailEvents = new Map<string, GlobalWorkspaceEvent[]>();
  private pendingRestCommands = new Map<string, AsyncTaskCommand[]>();
  private importingBatchPromises = new Map<string, Promise<ImportDeliveryBatchResult>>();
  private appliedDeferredBatchesCursor = new Map<string, number>();
  private deferredBatchesRevision = new Map<string, number>();
  private latestDeferredBatches = new Map<string, DeferredReportBatch[]>();
  private appliedArchiveCursor = new Map<string, number>();
  private archiveRevision = new Map<string, number>();
  private latestArchiveState = new Map<string, ArchiveSnapshotState>();
  private recoveryEvents: GlobalWorkspaceEvent[] = [];
  private deletedConversationIds = new Set<string>();
  private loading = new Set<string>();
  private loadPromises = new Map<string, Promise<void>>();
  private loadVersions = new Map<string, number>();
  private recovering = 0;
  private recoveryVersion = 0;
  private activeBootstrapRecoveries = new Set<number>();
  private recoveryPendingLoadIds = new Set<string>();
  private needsBootstrapRecovery = false;
  private bootstrapRecoveryError?: string;
  private appliedBootstrapCursor = 0;
  private appliedResourceFenceCursor = 0;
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
      for (const item of bootstrap.conversations) {
        this.recordArchiveState(item.id, item, bootstrap.cursor);
      }
      // 地址栏中的 /c/<id> 优先于本地记忆；都不在列表里（已删除/失效链接）则回退到最近活跃会话。
      const urlId = conversationFromUrl();
      const remembered = localStorage.getItem('orbit.selected-conversation');
      const selectedId = [urlId, remembered].find(id => id && bootstrap.conversations.some(item => item.id === id))
        ?? bootstrap.conversations.find(item => !item.archived)?.id
        ?? bootstrap.conversations[0]?.id;
      const acceptedFences = this.resolveResourceFenceUpdate(bootstrap.resourceFences, bootstrap.cursor);
      const initialFences = acceptedFences ?? this.state.resourceFences ?? [];
      this.state = { ...this.state, ready: true, serverId: bootstrap.serverId, conversations,
        resourceFences: initialFences,
        selectedId, titleMaxLength: bootstrap.titleMaxLength ?? 80,
        tools: bootstrap.tools, asrEnabled: bootstrap.asr, error: undefined };
      this.cursor = bootstrap.cursor;
      this.appliedBootstrapCursor = Math.max(this.appliedBootstrapCursor, bootstrap.cursor);
      this.syncUrl(selectedId, false);
      window.addEventListener('popstate', this.onPopState);
      window.addEventListener('pagehide', this.onPageHide);
      if (selectedId) this.loading.add(selectedId);
      this.connect(bootstrap);
      if (bootstrap.resourceFences === undefined) {
        void this.refreshResourceArbitration().catch(() => {});
      }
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

  /** 单一服务端全局游标裁决独占资源封锁态：严禁旧游标覆盖已生效的新封锁态。 */
  private resolveResourceFenceUpdate(
    incoming: readonly ExclusiveResourceFenceState[] | undefined,
    cursor: number | undefined,
    options?: { fallbackBaseCursor?: number; allowCursorlessOverwrite?: boolean },
  ): ExclusiveResourceFenceState[] | undefined {
    if (!incoming) return undefined;
    const normalized = incoming.filter(isExclusiveResourceFenceState);
    const validCursor = typeof cursor === 'number' && Number.isFinite(cursor) ? cursor : undefined;
    if (validCursor !== undefined) {
      if (validCursor < this.appliedResourceFenceCursor) return undefined;
      this.appliedResourceFenceCursor = validCursor;
      return normalized;
    }
    if (
      options?.fallbackBaseCursor !== undefined
      && this.appliedResourceFenceCursor > options.fallbackBaseCursor
    ) {
      return undefined;
    }
    if (!options?.allowCursorlessOverwrite && this.appliedResourceFenceCursor > 0) {
      return undefined;
    }
    return normalized;
  }

  private clearConversationCursorState(conversationId: string) {
    this.appliedDeferredBatchesCursor.delete(conversationId);
    this.deferredBatchesRevision.delete(conversationId);
    this.latestDeferredBatches.delete(conversationId);
    this.appliedArchiveCursor.delete(conversationId);
    this.archiveRevision.delete(conversationId);
    this.latestArchiveState.delete(conversationId);
    this.recoveryPendingLoadIds.delete(conversationId);
  }

  private resetAllCursorState() {
    this.appliedResourceFenceCursor = 0;
    this.appliedDeferredBatchesCursor.clear();
    this.deferredBatchesRevision.clear();
    this.latestDeferredBatches.clear();
    this.appliedArchiveCursor.clear();
    this.archiveRevision.clear();
    this.latestArchiveState.clear();
    this.recoveryPendingLoadIds.clear();
  }

  private bumpDeferredBatchesRevision(conversationId: string) {
    this.deferredBatchesRevision.set(
      conversationId,
      (this.deferredBatchesRevision.get(conversationId) ?? 0) + 1,
    );
  }

  private bumpArchiveRevision(conversationId: string) {
    this.archiveRevision.set(
      conversationId,
      (this.archiveRevision.get(conversationId) ?? 0) + 1,
    );
  }

  /** 按会话统一服务端 cursor 裁决 deferredBatches：严禁晚到的旧导入/取消归档响应回滚更新的 SSE/快照批次。 */
  private shouldAcceptDeferredBatchesUpdate(
    conversationId: string,
    cursor: number | undefined,
    options?: { baseCursor?: number; baseRevision?: number },
  ): boolean {
    const validCursor = typeof cursor === 'number' && Number.isFinite(cursor) ? cursor : undefined;
    const currentCursor = this.appliedDeferredBatchesCursor.get(conversationId) ?? 0;
    if (validCursor !== undefined) {
      if (validCursor < currentCursor) return false;
      this.appliedDeferredBatchesCursor.set(conversationId, validCursor);
      return true;
    }
    if (options?.baseCursor !== undefined && currentCursor > options.baseCursor) {
      return false;
    }
    const currentRevision = this.deferredBatchesRevision.get(conversationId) ?? 0;
    if (options?.baseRevision !== undefined && currentRevision > options.baseRevision) {
      return false;
    }
    return true;
  }

  /** 按会话统一服务端 cursor 裁决归档状态：严禁旧快照或晚到的旧归档/取消归档响应回滚较新的归档状态。 */
  private shouldAcceptArchiveUpdate(
    conversationId: string,
    cursor: number | undefined,
    options?: { baseCursor?: number; baseRevision?: number },
  ): boolean {
    const validCursor = typeof cursor === 'number' && Number.isFinite(cursor) ? cursor : undefined;
    const currentCursor = this.appliedArchiveCursor.get(conversationId) ?? 0;
    if (validCursor !== undefined) {
      if (validCursor < currentCursor) return false;
      this.appliedArchiveCursor.set(conversationId, validCursor);
      return true;
    }
    if (options?.baseCursor !== undefined && currentCursor > options.baseCursor) {
      return false;
    }
    const currentRevision = this.archiveRevision.get(conversationId) ?? 0;
    if (options?.baseRevision !== undefined && currentRevision > options.baseRevision) {
      return false;
    }
    return true;
  }

  private recordArchiveState(
    conversationId: string,
    summary: ConversationSummary,
    cursor: number | undefined,
    options?: { baseCursor?: number; baseRevision?: number },
  ): boolean {
    if (!this.shouldAcceptArchiveUpdate(conversationId, cursor, options)) {
      return false;
    }
    this.bumpArchiveRevision(conversationId);
    this.latestArchiveState.set(conversationId, {
      archived: summary.archived === true,
      ...(summary.archived === true && summary.archivedAt !== undefined ? { archivedAt: summary.archivedAt } : {}),
    });
    return true;
  }

  private sanitizeSummaryByCursors(
    conversationId: string,
    summary: ConversationSummary,
    cursor: number | undefined,
  ): ConversationSummary {
    let next = summary;
    const validCursor = typeof cursor === 'number' && Number.isFinite(cursor) ? cursor : undefined;
    const currentArchiveCursor = this.appliedArchiveCursor.get(conversationId) ?? 0;
    const latestArchive = this.latestArchiveState.get(conversationId);
    if (latestArchive && validCursor !== undefined && validCursor < currentArchiveCursor) {
      next = applyArchiveStateToSummary(next, latestArchive);
    }
    const currentDeferredCursor = this.appliedDeferredBatchesCursor.get(conversationId) ?? 0;
    const latestBatches = this.latestDeferredBatches.get(conversationId);
    if (latestBatches && validCursor !== undefined && validCursor < currentDeferredCursor) {
      next = { ...next, deferredReportCount: latestBatches.length };
    }
    return next;
  }

  private applyResourceFences(resources: ExclusiveResourceFenceState[]) {
    const nextData: Record<string, ConversationData> = {};
    for (const [id, entry] of Object.entries(this.state.data)) {
      nextData[id] = {
        ...entry,
        resourceFences: resources,
        snapshot: { ...entry.snapshot, resourceFences: resources },
      };
    }
    this.state = {
      ...this.state,
      resourceFences: resources,
      data: nextData,
    };
    this.emit();
  }

  private receive(event: GlobalWorkspaceEvent) {
    if (this.recovering > 0) {
      this.recoveryEvents.push(event);
    }
    if (event.event === 'resource_arbitration_updated') {
      const rawResources = Array.isArray(event.resources)
        ? event.resources.filter(isExclusiveResourceFenceState)
        : undefined;
      const eventCursor = typeof event.cursor === 'number' && Number.isFinite(event.cursor) ? event.cursor : undefined;
      const accepted = this.resolveResourceFenceUpdate(rawResources, eventCursor);
      if (accepted) {
        this.applyResourceFences(accepted);
      }
      return;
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
    const eventCursor = typeof event.cursor === 'number' && Number.isFinite(event.cursor) ? event.cursor : undefined;
    if (event.event === 'deferred_batches_updated') {
      if (data && event.sequence > 0 && event.sequence <= data.latest) {
        return;
      }
      if (!this.shouldAcceptDeferredBatchesUpdate(event.conversationId, eventCursor)) {
        return;
      }
      this.bumpDeferredBatchesRevision(event.conversationId);
      const rawBatches = Array.isArray(event.deferredBatches)
        ? event.deferredBatches.filter(isDeferredReportBatch)
        : undefined;
      if (rawBatches) {
        this.latestDeferredBatches.set(event.conversationId, rawBatches);
      }
      let effectiveEvent = event;
      if (event.summary) {
        const currentArchive = this.latestArchiveState.get(event.conversationId);
        if (currentArchive && (event.summary.archived === true) !== currentArchive.archived) {
          this.recordArchiveState(event.conversationId, event.summary, eventCursor);
        }
        effectiveEvent = {
          ...event,
          summary: this.sanitizeSummaryByCursors(event.conversationId, event.summary, eventCursor),
        };
      }
      if (data) {
        const next = applyEvent(data, effectiveEvent);
        if (next !== data) {
          this.state = {
            ...this.state,
            conversations: { ...this.state.conversations, [event.conversationId]: next.snapshot.conversation },
            data: { ...this.state.data, [event.conversationId]: next },
          };
        }
      } else {
        const baseSummary = effectiveEvent.summary ?? this.state.conversations[event.conversationId];
        if (baseSummary) {
          const deferredReportCount = effectiveEvent.summary?.deferredReportCount
            ?? (rawBatches ? rawBatches.length : baseSummary.deferredReportCount);
          this.state = {
            ...this.state,
            conversations: {
              ...this.state.conversations,
              [event.conversationId]: { ...baseSummary, deferredReportCount },
            },
          };
        }
      }
      this.emit();
      return;
    }
    let effectiveEvent = event;
    if (event.summary) {
      if (event.event === 'conversation_updated') {
        this.recordArchiveState(event.conversationId, event.summary, eventCursor);
      } else {
        const currentArchive = this.latestArchiveState.get(event.conversationId);
        if (currentArchive && (event.summary.archived === true) !== currentArchive.archived) {
          this.recordArchiveState(event.conversationId, event.summary, eventCursor);
        }
      }
      effectiveEvent = {
        ...event,
        summary: this.sanitizeSummaryByCursors(event.conversationId, event.summary, eventCursor),
      };
    }
    if (data) {
      const next = applyEvent(data, effectiveEvent);
      if (next !== data) {
        this.state = {
          ...this.state,
          conversations: { ...this.state.conversations, [event.conversationId]: next.snapshot.conversation },
          data: { ...this.state.data, [event.conversationId]: next },
        };
      }
    } else if (effectiveEvent.summary) {
      this.state = {
        ...this.state,
        conversations: { ...this.state.conversations, [event.conversationId]: effectiveEvent.summary },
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
    this.clearConversationCursorState(id);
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

  async load(id: string, force = false, options?: { fromRecoveryVer?: number }) {
    if (!force && this.state.data[id]) return;
    if (!force && this.loadPromises.has(id)) return this.loadPromises.get(id)!;
    const fromRecoveryVer = options?.fromRecoveryVer;
    if (fromRecoveryVer === undefined && this.activeBootstrapRecoveries.size > 0) {
      this.recoveryPendingLoadIds.add(id);
    }
    const version = (this.loadVersions.get(id) ?? 0) + 1;
    this.loadVersions.set(id, version);
    this.loading.add(id);
    const existingEntry = this.state.data[id];
    if (force && existingEntry && (!existingEntry.syncing || existingEntry.syncError !== undefined)) {
      this.state = {
        ...this.state,
        data: {
          ...this.state.data,
          [id]: { ...existingEntry, syncing: true, syncError: undefined },
        },
      };
      this.emit();
    }
    const baseFenceCursor = this.appliedResourceFenceCursor;
    const baseDeferredCursor = this.appliedDeferredBatchesCursor.get(id) ?? 0;
    const baseDeferredRevision = this.deferredBatchesRevision.get(id) ?? 0;
    const baseArchiveCursor = this.appliedArchiveCursor.get(id) ?? 0;
    const baseArchiveRevision = this.archiveRevision.get(id) ?? 0;
    const task = (async () => {
      let applied = false;
      try {
        const snapshot = await api.conversation(id);
        if (
          this.loadVersions.get(id) !== version
          || !this.state.conversations[id]
          || (this.needsBootstrapRecovery && fromRecoveryVer !== undefined && fromRecoveryVer < this.recoveryVersion)
        ) {
          return;
        }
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
        const snapshotCursor = typeof snapshot.cursor === 'number' && Number.isFinite(snapshot.cursor) ? snapshot.cursor : undefined;
        const toReplay = (this.pending.get(id) ?? [])
          .filter(event => snapshotCursor === undefined || typeof event.cursor !== 'number' || event.cursor > snapshotCursor)
          .sort((a, b) => {
            const aCursor = typeof a.cursor === 'number' ? a.cursor : Number.POSITIVE_INFINITY;
            const bCursor = typeof b.cursor === 'number' ? b.cursor : Number.POSITIVE_INFINITY;
            return aCursor - bCursor;
          });
        const cachedData = this.state.data[id];
        const latestKnownBatches = cachedData?.deferredBatches ?? this.latestDeferredBatches.get(id);
        const currentDeferredCursor = this.appliedDeferredBatchesCursor.get(id) ?? 0;
        const currentDeferredRevision = this.deferredBatchesRevision.get(id) ?? 0;
        const latestKnownArchive: ArchiveSnapshotState | undefined = this.latestArchiveState.get(id)
          ?? (cachedData
            ? {
                archived: cachedData.snapshot.conversation.archived === true,
                ...(cachedData.snapshot.conversation.archived === true && cachedData.snapshot.conversation.archivedAt !== undefined
                  ? { archivedAt: cachedData.snapshot.conversation.archivedAt }
                  : {}),
              }
            : undefined);
        const currentArchiveCursor = this.appliedArchiveCursor.get(id) ?? 0;
        const currentArchiveRevision = this.archiveRevision.get(id) ?? 0;
        const staleSnapshotDeferred = Boolean(
          latestKnownBatches && (
            (snapshotCursor !== undefined && snapshotCursor < currentDeferredCursor)
            || (snapshotCursor === undefined && (currentDeferredCursor > baseDeferredCursor || currentDeferredRevision > baseDeferredRevision))
          ),
        );
        const staleSnapshotArchive = Boolean(
          latestKnownArchive && (
            (snapshotCursor !== undefined && snapshotCursor < currentArchiveCursor)
            || (snapshotCursor === undefined && (currentArchiveCursor > baseArchiveCursor || currentArchiveRevision > baseArchiveRevision))
          ),
        );
        if (staleSnapshotDeferred && latestKnownBatches) {
          data = {
            ...data,
            deferredBatches: latestKnownBatches,
            snapshot: { ...data.snapshot, deferredBatches: latestKnownBatches },
          };
        }
        if (staleSnapshotArchive && latestKnownArchive) {
          data = {
            ...data,
            snapshot: {
              ...data.snapshot,
              conversation: applyArchiveStateToSummary(data.snapshot.conversation, latestKnownArchive),
            },
          };
        }
        let maxReplayedDeferredCursor: number | undefined;
        let hasReplayedDeferredUpdate = false;
        let maxReplayedArchiveCursor: number | undefined;
        let hasReplayedArchiveUpdate = false;
        for (const event of toReplay) {
          const eventCursor = typeof event.cursor === 'number' && Number.isFinite(event.cursor) ? event.cursor : undefined;
          if (event.event === 'deferred_batches_updated') {
            if (staleSnapshotDeferred && eventCursor !== undefined && eventCursor < currentDeferredCursor) {
              continue;
            }
            hasReplayedDeferredUpdate = true;
            if (eventCursor !== undefined) {
              maxReplayedDeferredCursor = Math.max(maxReplayedDeferredCursor ?? 0, eventCursor);
            }
          }
          if (event.event === 'conversation_updated') {
            if (staleSnapshotArchive && eventCursor !== undefined && eventCursor < currentArchiveCursor) {
              continue;
            }
            if (event.summary) {
              hasReplayedArchiveUpdate = true;
              if (eventCursor !== undefined) {
                maxReplayedArchiveCursor = Math.max(maxReplayedArchiveCursor ?? 0, eventCursor);
              }
            }
          }
          data = applyEvent(data, event);
          if (
            staleSnapshotArchive
            && latestKnownArchive
            && !hasReplayedArchiveUpdate
            && (eventCursor === undefined || eventCursor < currentArchiveCursor)
          ) {
            data = {
              ...data,
              snapshot: {
                ...data.snapshot,
                conversation: applyArchiveStateToSummary(data.snapshot.conversation, latestKnownArchive),
              },
            };
          }
        }
        const effectiveDeferredCursor = Math.max(
          currentDeferredCursor,
          snapshotCursor ?? 0,
          maxReplayedDeferredCursor ?? 0,
        );
        if (effectiveDeferredCursor > 0) {
          this.appliedDeferredBatchesCursor.set(id, effectiveDeferredCursor);
        }
        this.latestDeferredBatches.set(id, data.deferredBatches);
        if (!staleSnapshotDeferred || hasReplayedDeferredUpdate) {
          this.bumpDeferredBatchesRevision(id);
        }
        const effectiveArchiveCursor = Math.max(
          currentArchiveCursor,
          snapshotCursor ?? 0,
          maxReplayedArchiveCursor ?? 0,
        );
        if (effectiveArchiveCursor > 0) {
          this.appliedArchiveCursor.set(id, effectiveArchiveCursor);
        }
        this.latestArchiveState.set(id, {
          archived: data.snapshot.conversation.archived === true,
          ...(data.snapshot.conversation.archived === true && data.snapshot.conversation.archivedAt !== undefined
            ? { archivedAt: data.snapshot.conversation.archivedAt }
            : {}),
        });
        if (!staleSnapshotArchive || hasReplayedArchiveUpdate) {
          this.bumpArchiveRevision(id);
        }
        const keepSyncing = fromRecoveryVer !== undefined
          ? [...this.activeBootstrapRecoveries].some(ver => ver > fromRecoveryVer)
          : this.activeBootstrapRecoveries.size > 0;
        const preserveBootstrapSyncError = this.needsBootstrapRecovery
          ? (this.state.data[id]?.syncError ?? this.bootstrapRecoveryError ?? this.state.error ?? '会话同步失败，请重试同步。')
          : undefined;
        data = withDerivedSummary({
          ...data,
          syncing: preserveBootstrapSyncError !== undefined ? false : (keepSyncing ? true : undefined),
          syncError: preserveBootstrapSyncError,
        });
        this.pending.delete(id);
        const acceptedFences = this.resolveResourceFenceUpdate(snapshot.resourceFences, snapshotCursor, {
          fallbackBaseCursor: baseFenceCursor,
          allowCursorlessOverwrite: false,
        });
        const nextResourceFences = acceptedFences ?? this.state.resourceFences ?? data.resourceFences;
        data = {
          ...data,
          resourceFences: nextResourceFences,
          snapshot: { ...data.snapshot, resourceFences: nextResourceFences },
        };
        const nextDataMap: Record<string, ConversationData> = acceptedFences
          ? Object.fromEntries(
              Object.entries(this.state.data).map(([entryId, entry]) => [
                entryId,
                { ...entry, resourceFences: nextResourceFences, snapshot: { ...entry.snapshot, resourceFences: nextResourceFences } },
              ]),
            )
          : { ...this.state.data };
        nextDataMap[id] = data;
        this.state = {
          ...this.state,
          resourceFences: nextResourceFences,
          data: nextDataMap,
          conversations: { ...this.state.conversations, [id]: data.snapshot.conversation },
        };
        applied = true;
      } catch (error) {
        const staleFailedRecovery = this.needsBootstrapRecovery && fromRecoveryVer !== undefined && fromRecoveryVer < this.recoveryVersion;
        const suppressDuringBootstrap = fromRecoveryVer === undefined && this.activeBootstrapRecoveries.size > 0;
        if (this.loadVersions.get(id) === version && this.state.conversations[id] && !suppressDuringBootstrap && !staleFailedRecovery) {
          const errMsg = message(error);
          const cached = this.state.data[id];
          if (cached) {
            this.patch({
              error: errMsg,
              data: {
                ...this.state.data,
                [id]: { ...cached, syncing: false, syncError: errMsg },
              },
            });
          } else {
            this.patch({ error: errMsg });
          }
        }
      } finally {
        if (this.loadVersions.get(id) === version) {
          this.loading.delete(id);
          this.loadPromises.delete(id);
          this.pending.delete(id);
          this.pendingRestTasks.delete(id);
        }
        if (applied) {
          this.emit();
        }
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
    if (typeof snapshot.cursor === 'number' && Number.isFinite(snapshot.cursor)) {
      const prevDeferredCursor = this.appliedDeferredBatchesCursor.get(snapshot.conversationId) ?? 0;
      if (snapshot.cursor >= prevDeferredCursor) {
        this.appliedDeferredBatchesCursor.set(snapshot.conversationId, snapshot.cursor);
      }
    }
    const acceptedFences = this.resolveResourceFenceUpdate(snapshot.resourceFences, snapshot.cursor, {
      allowCursorlessOverwrite: false,
    });
    const nextResourceFences = acceptedFences ?? this.state.resourceFences ?? [];
    let data = existingData ?? initialData(snapshot);
    data = {
      ...data,
      resourceFences: nextResourceFences,
      snapshot: { ...data.snapshot, resourceFences: nextResourceFences },
    };
    const summary = this.state.conversations[snapshot.conversationId] ?? snapshot.conversation;
    this.latestDeferredBatches.set(snapshot.conversationId, data.deferredBatches);
    this.recordArchiveState(snapshot.conversationId, summary, snapshot.cursor);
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
    const nextDataMap: Record<string, ConversationData> = acceptedFences
      ? Object.fromEntries(
          Object.entries(this.state.data).map(([entryId, entry]) => [
            entryId,
            { ...entry, resourceFences: nextResourceFences, snapshot: { ...entry.snapshot, resourceFences: nextResourceFences } },
          ]),
        )
      : { ...this.state.data };
    nextDataMap[snapshot.conversationId] = data;
    this.state = {
      ...this.state,
      resourceFences: nextResourceFences,
      data: nextDataMap,
      conversations: { ...this.state.conversations, [snapshot.conversationId]: summary },
    };
    this.select(snapshot.conversationId);
  }

  async rename(id: string, title: string) {
    const summary = await api.rename(id, title);
    if (this.deletedConversationIds.has(id) || !this.state.conversations[id]) return;
    const existing = this.state.conversations[id];
    const titlePatch: Partial<ConversationSummary> = {
      title: summary.title,
      ...(summary.titleSource !== undefined ? { titleSource: summary.titleSource } : {}),
      ...(summary.updatedAt && (!existing.updatedAt || Date.parse(summary.updatedAt) >= Date.parse(existing.updatedAt))
        ? { updatedAt: summary.updatedAt }
        : {}),
    };
    const data = this.state.data[id];
    if (data) {
      const nextConversation: ConversationSummary = { ...data.snapshot.conversation, ...titlePatch };
      const nextData = data.syncing || data.syncError
        ? { ...data, snapshot: { ...data.snapshot, conversation: nextConversation } }
        : withDerivedSummary({ ...data, snapshot: { ...data.snapshot, conversation: nextConversation } });
      this.state = {
        ...this.state,
        conversations: { ...this.state.conversations, [id]: nextData.snapshot.conversation },
        data: { ...this.state.data, [id]: nextData },
      };
    } else {
      this.state = {
        ...this.state,
        conversations: { ...this.state.conversations, [id]: { ...existing, ...titlePatch } },
      };
    }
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

  async archiveConversation(id: string): Promise<ConversationSummary> {
    const baseArchiveCursor = this.appliedArchiveCursor.get(id) ?? 0;
    const baseArchiveRevision = this.archiveRevision.get(id) ?? 0;
    const result = await api.archiveConversation(id);
    const conversation: ConversationSummary = {
      ...result.conversation,
      archived: true,
    };
    if (this.deletedConversationIds.has(id) || !this.state.conversations[id]) return conversation;
    const acceptArchive = this.recordArchiveState(id, conversation, result.cursor, {
      baseCursor: baseArchiveCursor,
      baseRevision: baseArchiveRevision,
    });
    if (!acceptArchive) {
      return this.state.conversations[id];
    }
    const effectiveConversation = this.sanitizeSummaryByCursors(id, conversation, result.cursor);
    const data = this.state.data[id];
    if (data) {
      const nextData = withDerivedSummary({
        ...data,
        snapshot: { ...data.snapshot, conversation: effectiveConversation },
      });
      this.state = {
        ...this.state,
        conversations: { ...this.state.conversations, [id]: nextData.snapshot.conversation },
        data: { ...this.state.data, [id]: nextData },
      };
    } else {
      this.state = {
        ...this.state,
        conversations: { ...this.state.conversations, [id]: effectiveConversation },
      };
    }
    this.emit();
    return this.state.conversations[id];
  }

  async unarchiveConversation(id: string): Promise<{ cursor?: number; conversation: ConversationSummary; deferredBatches: DeferredReportBatch[] }> {
    const baseCursor = this.appliedDeferredBatchesCursor.get(id) ?? 0;
    const baseRevision = this.deferredBatchesRevision.get(id) ?? 0;
    const baseArchiveCursor = this.appliedArchiveCursor.get(id) ?? 0;
    const baseArchiveRevision = this.archiveRevision.get(id) ?? 0;
    const result = await api.unarchiveConversation(id);
    const deferredBatches = Array.isArray(result.deferredBatches)
      ? result.deferredBatches.filter(isDeferredReportBatch)
      : [];
    const normalizedConversation: ConversationSummary = {
      ...result.conversation,
      archived: false,
      deferredReportCount: result.conversation.deferredReportCount ?? deferredBatches.length,
    };
    if (this.deletedConversationIds.has(id) || !this.state.conversations[id]) {
      return { ...(result.cursor !== undefined ? { cursor: result.cursor } : {}), conversation: normalizedConversation, deferredBatches };
    }
    const acceptArchive = this.recordArchiveState(id, normalizedConversation, result.cursor, {
      baseCursor: baseArchiveCursor,
      baseRevision: baseArchiveRevision,
    });
    if (!acceptArchive) {
      return { ...(result.cursor !== undefined ? { cursor: result.cursor } : {}), conversation: normalizedConversation, deferredBatches };
    }
    const acceptDeferred = this.shouldAcceptDeferredBatchesUpdate(id, result.cursor, {
      baseCursor,
      baseRevision,
    });
    if (acceptDeferred) {
      this.latestDeferredBatches.set(id, deferredBatches);
      this.bumpDeferredBatchesRevision(id);
    }
    const data = this.state.data[id];
    if (data) {
      const nextDeferredBatches = acceptDeferred ? deferredBatches : data.deferredBatches;
      const nextConversation: ConversationSummary = {
        ...normalizedConversation,
        deferredReportCount: acceptDeferred
          ? normalizedConversation.deferredReportCount
          : data.deferredBatches.length,
      };
      const nextData = withDerivedSummary({
        ...data,
        deferredBatches: nextDeferredBatches,
        snapshot: { ...data.snapshot, conversation: nextConversation, deferredBatches: nextDeferredBatches },
      });
      this.state = {
        ...this.state,
        conversations: { ...this.state.conversations, [id]: nextData.snapshot.conversation },
        data: { ...this.state.data, [id]: nextData },
      };
    } else {
      const existing = this.state.conversations[id];
      const nextConversation: ConversationSummary = {
        ...normalizedConversation,
        deferredReportCount: acceptDeferred
          ? normalizedConversation.deferredReportCount
          : existing.deferredReportCount,
      };
      this.state = {
        ...this.state,
        conversations: { ...this.state.conversations, [id]: nextConversation },
      };
    }
    this.emit();
    return { ...(result.cursor !== undefined ? { cursor: result.cursor } : {}), conversation: normalizedConversation, deferredBatches };
  }

  importDeliveryBatch(
    conversationId: string,
    batchId: string,
  ): Promise<ImportDeliveryBatchResult> {
    const existingPromise = this.importingBatchPromises.get(batchId);
    if (existingPromise) return existingPromise;

    const baseCursor = this.appliedDeferredBatchesCursor.get(conversationId) ?? 0;
    const baseRevision = this.deferredBatchesRevision.get(conversationId) ?? 0;
    const nextImporting = [...(this.state.importingBatchIds ?? []).filter(id => id !== batchId), batchId];
    this.state = { ...this.state, importingBatchIds: nextImporting };
    this.emit();

    const task = (async () => {
      try {
        const result = await api.importDeliveryBatch(conversationId, batchId);
        if (this.deletedConversationIds.has(conversationId) || !this.state.conversations[conversationId]) {
          return result;
        }
        const acceptDeferred = this.shouldAcceptDeferredBatchesUpdate(conversationId, result.cursor, {
          baseCursor,
          baseRevision,
        });
        if (!acceptDeferred) {
          return result;
        }
        this.bumpDeferredBatchesRevision(conversationId);
        const serverBatches = Array.isArray(result.deferredBatches)
          ? result.deferredBatches.filter(isDeferredReportBatch)
          : undefined;
        const data = this.state.data[conversationId];
        const fallbackBatches = data?.deferredBatches ?? this.latestDeferredBatches.get(conversationId);
        const resolvedBatches = serverBatches ?? (fallbackBatches ? fallbackBatches.filter(batch => batch.batchId !== batchId) : undefined);
        if (resolvedBatches) {
          this.latestDeferredBatches.set(conversationId, resolvedBatches);
        }
        if (data) {
          const nextBatches = resolvedBatches ?? data.deferredBatches.filter(batch => batch.batchId !== batchId);
          const nextData = withDerivedSummary({
            ...data,
            deferredBatches: nextBatches,
            snapshot: { ...data.snapshot, deferredBatches: nextBatches },
          });
          const authoritativeCount = typeof result.deferredReportCount === 'number'
            ? result.deferredReportCount
            : nextBatches.length;
          const finalConversation: ConversationSummary = {
            ...nextData.snapshot.conversation,
            deferredReportCount: authoritativeCount,
          };
          const finalData: ConversationData = {
            ...nextData,
            snapshot: { ...nextData.snapshot, conversation: finalConversation },
          };
          this.state = {
            ...this.state,
            conversations: { ...this.state.conversations, [conversationId]: finalConversation },
            data: { ...this.state.data, [conversationId]: finalData },
          };
          this.emit();
        } else if (typeof result.deferredReportCount === 'number' || serverBatches) {
          const existing = this.state.conversations[conversationId];
          const authoritativeCount = typeof result.deferredReportCount === 'number'
            ? result.deferredReportCount
            : serverBatches!.length;
          this.state = {
            ...this.state,
            conversations: {
              ...this.state.conversations,
              [conversationId]: { ...existing, deferredReportCount: authoritativeCount },
            },
          };
          this.emit();
        }
        return result;
      } finally {
        this.importingBatchPromises.delete(batchId);
        const remaining = (this.state.importingBatchIds ?? []).filter(id => id !== batchId);
        this.state = { ...this.state, importingBatchIds: remaining };
        this.emit();
      }
    })();

    this.importingBatchPromises.set(batchId, task);
    return task;
  }

  async refreshResourceArbitration(): Promise<ExclusiveResourceFenceState[]> {
    const baseCursor = this.appliedResourceFenceCursor;
    const { cursor, resources } = await api.getResourceArbitration();
    const list = Array.isArray(resources) ? resources.filter(isExclusiveResourceFenceState) : [];
    const accepted = this.resolveResourceFenceUpdate(list, cursor, {
      fallbackBaseCursor: baseCursor,
      allowCursorlessOverwrite: false,
    });
    if (accepted) {
      this.applyResourceFences(accepted);
      return accepted;
    }
    return this.state.resourceFences ?? [];
  }

  async resetResourceFence(kind: ExclusiveResourceKind): Promise<ExclusiveResourceFenceState> {
    const baseCursor = this.appliedResourceFenceCursor;
    const { cursor, resource, resources } = await api.resetResourceFence(kind);
    const nextResources = Array.isArray(resources)
      ? resources.filter(isExclusiveResourceFenceState)
      : upsertResourceFence(this.state.resourceFences ?? [], resource);
    const accepted = this.resolveResourceFenceUpdate(nextResources, cursor, {
      fallbackBaseCursor: baseCursor,
      allowCursorlessOverwrite: true,
    });
    if (accepted) {
      this.applyResourceFences(accepted);
    }
    return resource;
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

  async resolveTaskSideEffect(conversationId: string, taskId: string, effectId: string, body: ResolveTaskSideEffectInput) {
    const { task } = await api.resolveTaskSideEffect(conversationId, taskId, effectId, body);
    this.upsertLocalAsyncTask(conversationId, task, 'rest');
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
  async retrySync(id: string) {
    if (this.needsBootstrapRecovery) {
      await this.recover();
      return;
    }
    await this.load(id, true);
  }

  async recover() {
    this.recovering += 1;
    const recoveryVer = ++this.recoveryVersion;
    this.activeBootstrapRecoveries.add(recoveryVer);
    let handedOff = false;
    for (const id of this.loading) {
      if (!this.state.data[id]) {
        this.recoveryPendingLoadIds.add(id);
      }
    }
    const invalidateIds = new Set<string>([...Object.keys(this.state.data), ...this.loading]);
    for (const id of invalidateIds) {
      this.loadVersions.set(id, (this.loadVersions.get(id) ?? 0) + 1);
      this.loading.delete(id);
      this.loadPromises.delete(id);
    }
    const cachedEntries = Object.entries(this.state.data);
    if (cachedEntries.length > 0) {
      const syncingData: Record<string, ConversationData> = {};
      for (const [id, entry] of cachedEntries) {
        syncingData[id] = { ...entry, syncing: true, syncError: undefined };
      }
      this.state = { ...this.state, data: syncingData };
      this.emit();
    }
    try {
      const bootstrap = await api.bootstrap();
      this.activeBootstrapRecoveries.delete(recoveryVer);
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
      this.needsBootstrapRecovery = false;
      this.bootstrapRecoveryError = undefined;
      if (!sameServer) {
        this.deletedConversationIds.clear();
        this.appliedBootstrapCursor = bootstrap.cursor;
        this.resetAllCursorState();
      } else {
        this.appliedBootstrapCursor = Math.max(this.appliedBootstrapCursor, bootstrap.cursor);
      }
      this.cursor = sameServer ? Math.max(this.cursor, bootstrap.cursor) : bootstrap.cursor;
      const acceptedBootstrapFences = this.resolveResourceFenceUpdate(bootstrap.resourceFences, bootstrap.cursor);
      let nextResourceFences = acceptedBootstrapFences ?? this.state.resourceFences ?? [];
      const conversations: Record<string, ConversationSummary> = {};
      for (const item of bootstrap.conversations) {
        if (this.deletedConversationIds.has(item.id)) continue;
        this.recordArchiveState(item.id, item, bootstrap.cursor);
        conversations[item.id] = this.sanitizeSummaryByCursors(item.id, item, bootstrap.cursor);
      }
      let selectedId: string | undefined = this.state.selectedId;
      const replayGlobal = this.recoveryEvents
        .filter(event => typeof event.cursor !== 'number' || event.cursor > bootstrap.cursor)
        .sort((a, b) => {
          const aCursor = typeof a.cursor === 'number' ? a.cursor : Number.POSITIVE_INFINITY;
          const bCursor = typeof b.cursor === 'number' ? b.cursor : Number.POSITIVE_INFINITY;
          return aCursor - bCursor;
        });
      for (const event of replayGlobal) {
        const eventCursor = typeof event.cursor === 'number' && Number.isFinite(event.cursor) ? event.cursor : undefined;
        if (event.event === 'resource_arbitration_updated') {
          const rawResources = Array.isArray(event.resources)
            ? event.resources.filter(isExclusiveResourceFenceState)
            : undefined;
          const accepted = this.resolveResourceFenceUpdate(rawResources, eventCursor);
          if (accepted) {
            nextResourceFences = accepted;
          }
          continue;
        }
        if (event.event === 'conversation_deleted') {
          this.deletedConversationIds.add(event.conversationId);
          delete conversations[event.conversationId];
          this.pending.delete(event.conversationId);
          this.pendingRestTasks.delete(event.conversationId);
          this.loading.delete(event.conversationId);
          this.clearConversationCursorState(event.conversationId);
          if (selectedId === event.conversationId) {
            selectedId = event.replacementId && conversations[event.replacementId]
              ? event.replacementId
              : Object.keys(conversations)[0];
          }
          continue;
        }
        if (this.deletedConversationIds.has(event.conversationId)) continue;
        if (event.event === 'deferred_batches_updated') {
          if (!this.shouldAcceptDeferredBatchesUpdate(event.conversationId, eventCursor)) {
            continue;
          }
          this.bumpDeferredBatchesRevision(event.conversationId);
          const rawBatches = Array.isArray(event.deferredBatches)
            ? event.deferredBatches.filter(isDeferredReportBatch)
            : undefined;
          if (rawBatches) {
            this.latestDeferredBatches.set(event.conversationId, rawBatches);
          }
          const baseSummary = event.summary ?? conversations[event.conversationId];
          if (baseSummary) {
            const sanitizedSummary = this.sanitizeSummaryByCursors(event.conversationId, baseSummary, eventCursor);
            const deferredReportCount = event.summary?.deferredReportCount
              ?? (rawBatches ? rawBatches.length : sanitizedSummary.deferredReportCount);
            conversations[event.conversationId] = { ...sanitizedSummary, deferredReportCount };
          }
          continue;
        }
        if (event.summary) {
          if (event.event === 'conversation_updated') {
            this.recordArchiveState(event.conversationId, event.summary, eventCursor);
          } else {
            const currentArchive = this.latestArchiveState.get(event.conversationId);
            if (currentArchive && (event.summary.archived === true) !== currentArchive.archived) {
              this.recordArchiveState(event.conversationId, event.summary, eventCursor);
            }
          }
          conversations[event.conversationId] = this.sanitizeSummaryByCursors(event.conversationId, event.summary, eventCursor);
        }
      }
      const data: Record<string, ConversationData> = {};
      for (const id of Object.keys(this.state.data)) {
        const latestSummary = conversations[id];
        if (!latestSummary) continue;
        const entry = this.state.data[id];
        data[id] = {
          ...entry,
          resourceFences: nextResourceFences,
          syncing: true,
          syncError: undefined,
          snapshot: {
            ...entry.snapshot,
            conversation: latestSummary,
            status: latestSummary.status ?? entry.snapshot.status,
            busy: latestSummary.busy ?? entry.snapshot.busy,
            model: latestSummary.model ?? entry.snapshot.model,
            resourceFences: nextResourceFences,
          },
        };
      }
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
        conversations, data, taskDetails, resourceFences: nextResourceFences, selectedId, tools: bootstrap.tools };
      this.emit();
      const reloadIds = new Set<string>(Object.keys(data));
      for (const id of this.loading) {
        if (conversations[id]) reloadIds.add(id);
      }
      for (const id of [...this.recoveryPendingLoadIds]) {
        if (conversations[id]) {
          reloadIds.add(id);
          if (this.activeBootstrapRecoveries.size === 0) {
            this.recoveryPendingLoadIds.delete(id);
          }
        } else {
          this.recoveryPendingLoadIds.delete(id);
        }
      }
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
        ...[...reloadIds].map(id => this.load(id, true, { fromRecoveryVer: recoveryVer })),
        ...reloadTaskDetails.map(detail => this.loadTaskDetail(detail.conversationId, detail.taskId, true).catch(() => undefined)),
      ]);
      // 若详情重载期间当前选中会话被删除并切到了未缓存的替代会话，补载并等待该替代会话详情就绪。
      while (
        !this.needsBootstrapRecovery
        && recoveryVer === this.recoveryVersion
        && this.state.selectedId
        && this.state.conversations[this.state.selectedId]
        && !this.state.data[this.state.selectedId]
      ) {
        const target = this.state.selectedId;
        await this.load(target, false, { fromRecoveryVer: recoveryVer });
        if (this.state.selectedId === target) break;
      }
    } catch (error) {
      this.activeBootstrapRecoveries.delete(recoveryVer);
      if (recoveryVer === this.recoveryVersion) {
        const errMsg = message(error);
        this.needsBootstrapRecovery = true;
        this.bootstrapRecoveryError = errMsg;
        for (const id of this.loading) {
          if (!this.state.data[id]) {
            this.recoveryPendingLoadIds.add(id);
          }
        }
        const failInvalidateIds = new Set<string>([...Object.keys(this.state.data), ...this.loading]);
        for (const id of failInvalidateIds) {
          this.loadVersions.set(id, (this.loadVersions.get(id) ?? 0) + 1);
          this.loading.delete(id);
          this.loadPromises.delete(id);
        }
        const failedData: Record<string, ConversationData> = {};
        for (const [id, entry] of Object.entries(this.state.data)) {
          failedData[id] = { ...entry, syncing: false, syncError: errMsg };
        }
        this.patch({ error: errMsg, data: failedData });
      }
    } finally {
      this.activeBootstrapRecoveries.delete(recoveryVer);
      if (!handedOff) {
        this.recovering -= 1;
        if (this.recovering === 0) {
          this.recoveryEvents = [];
          for (const id of [...this.pending.keys()]) {
            if (!this.loading.has(id)) this.pending.delete(id);
          }
          for (const taskId of [...this.pendingTaskDetailEvents.keys()]) {
            if (!this.loadingTaskDetails.has(taskId)) this.pendingTaskDetailEvents.delete(taskId);
          }
          let clearedAny = false;
          const nextData: Record<string, ConversationData> = { ...this.state.data };
          for (const [id, entry] of Object.entries(nextData)) {
            if (entry.syncing && !this.loading.has(id)) {
              nextData[id] = { ...entry, syncing: false };
              clearedAny = true;
            }
          }
          if (clearedAny) {
            this.state = { ...this.state, data: nextData };
            this.emit();
          }
          if (!this.needsBootstrapRecovery && this.recoveryPendingLoadIds.size > 0) {
            const pendingRetryIds = [...this.recoveryPendingLoadIds].filter(
              id => Boolean(this.state.conversations[id]) && !this.state.data[id] && !this.loading.has(id),
            );
            this.recoveryPendingLoadIds.clear();
            for (const id of pendingRetryIds) {
              void this.load(id);
            }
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

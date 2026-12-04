import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  AlertCircle,
  Archive,
  Check,
  ChevronDown,
  CircleHelp,
  Clock3,
  FolderKanban,
  GitBranch,
  Globe,
  Layers,
  MessageSquare,
  Paperclip,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Smartphone,
  X,
} from 'lucide-react';
import {
  isActiveAsyncTaskStatus,
  isCancelableAsyncTaskStatus,
  isTerminalAsyncTaskStatus,
  type AsyncTaskCancelOutcome,
  type AsyncTaskCapability,
  type AsyncTaskGroupSummary,
  type AsyncTaskStatus,
  type AsyncTaskSummary,
  type DeferredReportBatch,
  type DeliveryState,
  type ExclusiveResourceFenceState,
  type ExclusiveResourceKind,
} from '../app/types';
import { EXCLUSIVE_RESOURCE_LABELS, formatDeadlineTime } from './asyncTaskFormat';
import { fileSize } from './ConversationFiles';
import { Button, IconButton } from '../components/Button';

const CAPABILITY_ORDER: readonly AsyncTaskCapability[] = ['web', 'computer', 'browser', 'phone'];
const DEFAULT_CAPABILITIES: readonly AsyncTaskCapability[] = ['web', 'computer', 'browser'];

const CAPABILITY_LABELS: Record<AsyncTaskCapability, string> = {
  web: 'Web',
  computer: 'Computer',
  browser: 'Browser',
  phone: 'Phone',
};

const STATUS_META: Record<
  AsyncTaskStatus,
  { label: string; tone: 'queued' | 'running' | 'waiting' | 'finalizing' | 'completed' | 'failed' | 'cancelled' }
> = {
  anchor_pending: { label: '排队中', tone: 'queued' },
  enqueue_pending: { label: '排队中', tone: 'queued' },
  queued: { label: '排队中', tone: 'queued' },
  running: { label: '运行中', tone: 'running' },
  waiting_human: { label: '等待回答', tone: 'waiting' },
  waiting_takeover: { label: '等待接管', tone: 'waiting' },
  waiting_resource: { label: '等待资源', tone: 'waiting' },
  finalizing: { label: '收尾中', tone: 'finalizing' },
  completed: { label: '已完成', tone: 'completed' },
  failed: { label: '失败', tone: 'failed' },
  cancelled: { label: '已取消', tone: 'cancelled' },
  interrupted: { label: '已中断', tone: 'waiting' },
};

const DELIVERY_META: Record<
  Exclude<DeliveryState, 'none'>,
  { label: string; tone: 'pending' | 'reported' | 'muted' }
> = {
  pending: { label: '待汇报', tone: 'pending' },
  injecting: { label: '汇报中', tone: 'pending' },
  injected: { label: '待汇总', tone: 'pending' },
  reported: { label: '已汇报', tone: 'reported' },
  paused_by_user: { label: '汇报已暂停', tone: 'muted' },
  report_failed: { label: '汇报失败', tone: 'muted' },
  deferred_archived: { label: '已延迟汇报', tone: 'muted' },
  orphaned_branch: { label: '分支已变更', tone: 'muted' },
  cross_branch: { label: '跨分支待引入', tone: 'muted' },
};

const DEFERRED_BATCH_META: Record<
  DeferredReportBatch['reason'],
  {
    tag: string;
    heading: (count: number) => string;
    actionLabel: string;
    importingLabel: string;
    tone: 'archived' | 'orphaned' | 'cross';
  }
> = {
  deferred_archived: {
    tag: '归档期间完成',
    heading: count => `归档期间有 ${count} 个子任务已完成`,
    actionLabel: '导入并汇总到对话',
    importingLabel: '导入中…',
    tone: 'archived',
  },
  orphaned_branch: {
    tag: '历史分支结果',
    heading: count => `历史分支有 ${count} 个子任务结果待引入`,
    actionLabel: '引入当前分支',
    importingLabel: '引入中…',
    tone: 'orphaned',
  },
  cross_branch: {
    tag: '跨分支任务组',
    heading: count => `跨分支任务组有 ${count} 个子任务待汇总`,
    actionLabel: '导入并汇总',
    importingLabel: '导入中…',
    tone: 'cross',
  },
};

export interface CreateAsyncTaskInput {
  title?: string;
  instruction: string;
  capabilities?: AsyncTaskCapability[];
  model?: string;
}

export interface AsyncTaskPanelProps {
  conversationId: string;
  tasks: AsyncTaskSummary[];
  taskGroups?: AsyncTaskGroupSummary[];
  archived?: boolean;
  syncing?: boolean;
  syncError?: string;
  deferredBatches?: DeferredReportBatch[];
  importingBatchIds?: readonly string[];
  resourceFences?: ExclusiveResourceFenceState[];
  activeTaskId?: string;
  onCreateTask(body: CreateAsyncTaskInput): Promise<AsyncTaskSummary>;
  onCancelTask(taskId: string, runSeq: number): Promise<{ task: AsyncTaskSummary; outcome: AsyncTaskCancelOutcome; message?: string }>;
  onOpenTask?(task: AsyncTaskSummary): void;
  onMarkTaskRead?(taskId: string, runSeq?: number, token?: string): Promise<unknown>;
  onImportDeliveryBatch?(batchId: string): Promise<unknown>;
  onResetResourceFence?(kind: ExclusiveResourceKind): Promise<unknown>;
  onRetrySync?(): Promise<unknown> | void;
}

const taskRunKey = (taskId: string, runSeq: number) => `${taskId}:${runSeq}`;

function formatGroupState(
  group: AsyncTaskGroupSummary,
  taskMap: ReadonlyMap<string, AsyncTaskSummary>,
): { label: string; tone: 'open' | 'sealed' | 'batched' } {
  if (group.state === 'open') return { label: '建组中', tone: 'open' };
  if (group.state === 'batched') return { label: '已汇总', tone: 'batched' };
  const total = group.members.length;
  const completed = group.members.filter(member => {
    if (member.status !== undefined) return isTerminalAsyncTaskStatus(member.status);
    const task = taskMap.get(member.taskId);
    if (!task) return false;
    if (task.runSeq > member.runSeq) return true;
    return task.runSeq === member.runSeq && isTerminalAsyncTaskStatus(task.status);
  }).length;
  return { label: `等待齐备 ${completed}/${total}`, tone: 'sealed' };
}

/** 主会话内可折叠的后台异步任务面板，提供任务状态概览、任务组汇聚进度、未读提示、新建、取消、侧聊入口与工件直达。 */
export function AsyncTaskPanel({
  conversationId,
  tasks,
  taskGroups = [],
  archived = false,
  syncing = false,
  syncError,
  deferredBatches = [],
  importingBatchIds: controlledImportingBatchIds,
  resourceFences = [],
  activeTaskId,
  onCreateTask,
  onCancelTask,
  onOpenTask,
  onMarkTaskRead,
  onImportDeliveryBatch,
  onResetResourceFence,
  onRetrySync,
}: AsyncTaskPanelProps) {
  const [open, setOpen] = useState(tasks.length > 0);
  const [createOpen, setCreateOpen] = useState(false);
  const [instruction, setInstruction] = useState('');
  const [title, setTitle] = useState('');
  const [selectedCaps, setSelectedCaps] = useState<Set<AsyncTaskCapability>>(() => new Set(DEFAULT_CAPABILITIES));
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState('');
  const [panelError, setPanelError] = useState('');
  const [cancellingIds, setCancellingIds] = useState<Set<string>>(() => new Set());
  const [cancelRequestedIds, setCancelRequestedIds] = useState<Set<string>>(() => new Set());
  const [markingReadIds, setMarkingReadIds] = useState<Set<string>>(() => new Set());
  const [localImportingBatchIds, setLocalImportingBatchIds] = useState<Set<string>>(() => new Set());
  const importingBatchIdsRef = useRef<Set<string>>(new Set());
  const [pendingReset, setPendingReset] = useState<{
    resource: ExclusiveResourceKind;
    reason?: string;
    fencedUntil?: string;
  } | null>(null);
  const [resetting, setResetting] = useState(false);
  const [resetError, setResetError] = useState('');
  const previousCount = useRef(tasks.length);
  const previousConversation = useRef(conversationId);
  const latestTaskRunsRef = useRef<Map<string, number>>(new Map());
  latestTaskRunsRef.current = new Map(tasks.map(task => [task.taskId, task.runSeq]));

  useEffect(() => {
    if (previousConversation.current !== conversationId) {
      previousConversation.current = conversationId;
      previousCount.current = tasks.length;
      setOpen(tasks.length > 0);
      setCreateOpen(false);
      setPanelError('');
      setCancellingIds(new Set());
      setCancelRequestedIds(new Set());
      setMarkingReadIds(new Set());
      setPendingReset(null);
      setResetError('');
      return;
    }
    if (previousCount.current === 0 && tasks.length > 0) {
      setOpen(true);
    } else if (tasks.length === 0 && open) {
      setOpen(false);
    }
    previousCount.current = tasks.length;
  }, [conversationId, tasks.length, open]);

  useEffect(() => {
    if (archived && createOpen && !submitting) {
      setCreateOpen(false);
    }
  }, [archived, createOpen, submitting]);

  const importingBatchIds = useMemo(() => {
    const merged = new Set(localImportingBatchIds);
    if (controlledImportingBatchIds) {
      for (const batchId of controlledImportingBatchIds) merged.add(batchId);
    }
    return merged;
  }, [controlledImportingBatchIds, localImportingBatchIds]);

  const taskMap = useMemo(() => new Map(tasks.map(task => [task.taskId, task])), [tasks]);
  const groupByRunKey = useMemo(() => {
    const map = new Map<string, AsyncTaskGroupSummary>();
    for (const group of taskGroups) {
      for (const member of group.members) {
        map.set(taskRunKey(member.taskId, member.runSeq), group);
      }
    }
    return map;
  }, [taskGroups]);
  const deferredBatchById = useMemo(
    () => new Map(deferredBatches.map(batch => [batch.batchId, batch])),
    [deferredBatches],
  );
  const fencedResources = useMemo(
    () => resourceFences.filter(item => item.fenced),
    [resourceFences],
  );

  const importDisabledBySync = Boolean(syncing || syncError);
  const activeCount = tasks.filter(task => isActiveAsyncTaskStatus(task.status)).length;
  const unreadCount = tasks.filter(task => task.unread === true).length;
  const hasTasks = tasks.length > 0;
  const hasTopBanner = fencedResources.length > 0
    || Boolean(syncing || syncError)
    || (!archived && deferredBatches.length > 0);
  const headerText = !hasTasks
    ? '后台任务'
    : activeCount > 0
      ? `后台任务 · ${activeCount} 运行中 / 共 ${tasks.length}`
      : `后台任务 · 共 ${tasks.length}`;

  const openCreate = () => {
    if (archived) return;
    setInstruction('');
    setTitle('');
    setSelectedCaps(new Set(DEFAULT_CAPABILITIES));
    setFormError('');
    setCreateOpen(true);
  };

  const closeCreate = () => {
    if (submitting) return;
    setCreateOpen(false);
    setFormError('');
  };

  const toggleCapability = (cap: AsyncTaskCapability) => {
    setSelectedCaps(current => {
      const next = new Set(current);
      if (next.has(cap)) next.delete(cap);
      else next.add(cap);
      return next;
    });
  };

  const handleCreate = async (event: FormEvent) => {
    event.preventDefault();
    const trimmedInstruction = instruction.trim();
    if (!trimmedInstruction) {
      setFormError('请输入任务指令。');
      return;
    }
    const trimmedTitle = title.trim();
    const capabilities = CAPABILITY_ORDER.filter(cap => selectedCaps.has(cap));
    setSubmitting(true);
    setFormError('');
    try {
      await onCreateTask({
        instruction: trimmedInstruction,
        ...(trimmedTitle ? { title: trimmedTitle } : {}),
        capabilities,
      });
      setCreateOpen(false);
      setOpen(true);
      setPanelError('');
    } catch (reason) {
      setFormError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancel = async (task: AsyncTaskSummary) => {
    const targetConversation = conversationId;
    const targetRunSeq = task.runSeq;
    const key = taskRunKey(task.taskId, targetRunSeq);
    if (cancellingIds.has(key) || task.cancelRequested === true || cancelRequestedIds.has(key)) return;
    setPanelError('');
    setCancellingIds(current => new Set(current).add(key));
    try {
      const result = await onCancelTask(task.taskId, targetRunSeq);
      if (
        result?.outcome === 'cancel_requested'
        && result.task.runSeq === targetRunSeq
        && !isTerminalAsyncTaskStatus(result.task.status)
      ) {
        setCancelRequestedIds(current => new Set(current).add(key));
      }
    } catch (reason) {
      if (
        previousConversation.current === targetConversation
        && latestTaskRunsRef.current.get(task.taskId) === targetRunSeq
      ) {
        setPanelError(reason instanceof Error ? reason.message : String(reason));
      }
    } finally {
      setCancellingIds(current => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
  };

  const handleMarkRead = async (task: AsyncTaskSummary) => {
    const targetConversation = conversationId;
    const targetRunSeq = task.runSeq;
    const key = taskRunKey(task.taskId, targetRunSeq);
    if (!onMarkTaskRead || markingReadIds.has(key)) return;
    setPanelError('');
    setMarkingReadIds(current => new Set(current).add(key));
    try {
      await onMarkTaskRead(task.taskId, targetRunSeq, task.unreadToken);
    } catch (reason) {
      if (
        previousConversation.current === targetConversation
        && latestTaskRunsRef.current.get(task.taskId) === targetRunSeq
      ) {
        setPanelError(reason instanceof Error ? reason.message : String(reason));
      }
    } finally {
      setMarkingReadIds(current => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
  };

  const handleImportBatch = async (batchId: string) => {
    const targetConversation = conversationId;
    if (
      !onImportDeliveryBatch
      || archived
      || importDisabledBySync
      || importingBatchIdsRef.current.has(batchId)
      || controlledImportingBatchIds?.includes(batchId)
    ) return;
    setPanelError('');
    const inFlightSet = importingBatchIdsRef.current;
    inFlightSet.add(batchId);
    setLocalImportingBatchIds(new Set(inFlightSet));
    try {
      await onImportDeliveryBatch(batchId);
    } catch (reason) {
      if (previousConversation.current === targetConversation) {
        setPanelError(reason instanceof Error ? reason.message : String(reason));
      }
    } finally {
      inFlightSet.delete(batchId);
      setLocalImportingBatchIds(new Set(inFlightSet));
    }
  };

  const openResetConfirm = (resource: ExclusiveResourceKind, reason?: string, fencedUntil?: string) => {
    if (!onResetResourceFence) return;
    setResetError('');
    setPendingReset({ resource, reason, fencedUntil });
  };

  const closeResetConfirm = () => {
    if (resetting) return;
    setPendingReset(null);
    setResetError('');
  };

  const handleConfirmReset = async () => {
    if (!pendingReset || !onResetResourceFence || resetting) return;
    setResetting(true);
    setResetError('');
    try {
      await onResetResourceFence(pendingReset.resource);
      setPendingReset(null);
    } catch (reason) {
      setResetError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setResetting(false);
    }
  };

  return <>
    <section
      className={`async-task-panel${hasTasks || hasTopBanner ? '' : ' is-empty'}${activeCount > 0 ? ' has-running' : ''}${unreadCount > 0 ? ' has-unread' : ''}`}
      data-open={hasTasks && open}
      aria-label="后台异步任务"
    >
      <div className="async-task-head">
        {hasTasks ? (
          <button
            type="button"
            className="async-task-toggle"
            aria-expanded={open}
            onClick={() => setOpen(value => !value)}
          >
            <Layers size={13} className="async-task-icon" />
            <span className="async-task-summary-text">{headerText}</span>
            {unreadCount > 0 && (
              <span className="async-panel-unread-badge" aria-label={`${unreadCount} 个未读后台任务`}>
                {unreadCount} 未读
              </span>
            )}
            <ChevronDown size={13} className="async-task-chevron" />
          </button>
        ) : (
          <div className="async-task-empty-label">
            <Layers size={13} className="async-task-icon" />
            <span>后台任务</span>
          </div>
        )}
        <button
          type="button"
          className="async-task-new-btn"
          disabled={archived}
          title={archived ? '此会话已归档：暂停新建后台任务' : undefined}
          onClick={openCreate}
        >
          <Plus size={12} />
          <span>新建后台任务</span>
        </button>
      </div>

      {fencedResources.length > 0 && (
        <div className="async-fence-strip" role="alert" aria-label="独占资源封锁状态">
          {fencedResources.map(item => {
            const resourceLabel = EXCLUSIVE_RESOURCE_LABELS[item.resource];
            const deadlineText = formatDeadlineTime(item.fencedUntil);
            return (
              <div key={item.resource} className="async-fence-row">
                <ShieldAlert size={13} className="async-fence-icon" />
                <span className="async-resource-pill is-fenced">
                  {item.resource === 'phone' ? <Smartphone size={10} /> : <Globe size={10} />}
                  <span>{resourceLabel}</span>
                </span>
                <span className="async-fence-copy">
                  <strong>资源隔离封锁中</strong>
                  {item.reason ? `：${item.reason}` : ''}
                  {deadlineText ? `（封锁截止：${deadlineText}）` : ''}
                </span>
                {onResetResourceFence && (
                  <button
                    type="button"
                    className="async-fence-reset-btn"
                    onClick={() => openResetConfirm(item.resource, item.reason, item.fencedUntil)}
                  >
                    <RotateCcw size={11} />
                    <span>{fencedResources.length > 1 ? `安全复位${resourceLabel}` : '安全复位'}</span>
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {syncing && (
        <div className="async-sync-banner" role="status">
          <RefreshCw size={12} className="async-sync-icon is-spinning" />
          <span className="async-sync-copy">正在同步最新会话详情，同步完成后可导入批次…</span>
        </div>
      )}

      {syncError && !syncing && (
        <div className="async-sync-banner is-error" role="alert">
          <AlertCircle size={12} className="async-sync-icon" />
          <span className="async-sync-copy">会话详情同步失败（{syncError}），已暂停旧批次导入</span>
          {onRetrySync && (
            <button
              type="button"
              className="async-sync-retry-btn"
              onClick={() => void onRetrySync()}
            >
              <RefreshCw size={11} />
              <span>重试同步</span>
            </button>
          )}
        </div>
      )}

      {!archived && deferredBatches.length > 0 && (
        <div className="async-deferred-banner-stack" aria-label="待导入的后台任务批次">
          {deferredBatches.map(batch => {
            const meta = DEFERRED_BATCH_META[batch.reason];
            const count = batch.taskIds.length || batch.titles.length;
            const previewTitles = batch.titles.slice(0, 3).join('、');
            const moreCount = batch.titles.length > 3 ? batch.titles.length - 3 : 0;
            const importing = importingBatchIds.has(batch.batchId);
            const BatchIcon = batch.reason === 'deferred_archived'
              ? Archive
              : batch.reason === 'orphaned_branch'
                ? GitBranch
                : FolderKanban;
            return (
              <div key={batch.batchId} className={`async-deferred-banner tone-${meta.tone}`} role="status">
                <BatchIcon size={13} className="async-deferred-icon" />
                <div className="async-deferred-copy">
                  <div className="async-deferred-head">
                    <span className={`async-deferred-tag tone-${meta.tone}`}>{meta.tag}</span>
                    <strong className="async-deferred-title">{meta.heading(count)}</strong>
                  </div>
                  {previewTitles && (
                    <span className="async-deferred-preview">
                      {previewTitles}{moreCount > 0 ? ` 等 ${batch.titles.length} 项` : ''}
                    </span>
                  )}
                </div>
                {onImportDeliveryBatch && (
                  <button
                    type="button"
                    className="async-deferred-import-btn"
                    disabled={importing || importDisabledBySync}
                    onClick={() => void handleImportBatch(batch.batchId)}
                  >
                    {importing ? meta.importingLabel : meta.actionLabel}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {panelError && (
        <div className="async-task-panel-error" role="alert">
          <span>{panelError}</span>
          <button type="button" className="async-task-error-dismiss" aria-label="关闭错误" onClick={() => setPanelError('')}>
            <X size={12} />
          </button>
        </div>
      )}

      {hasTasks && (
        <div className="async-task-body-wrap" aria-hidden={!open} inert={!open || undefined}>
          <div className="async-task-body">
            {taskGroups.length > 0 && (
              <div className="async-group-strip" aria-label="任务组汇聚进度">
                {taskGroups.map(group => {
                  const stateMeta = formatGroupState(group, taskMap);
                  const groupTitle = group.title || '任务组';
                  const readyCrossBatch = group.crossBranch && group.batchId
                    ? deferredBatchById.get(group.batchId)
                    : undefined;
                  const importingGroup = readyCrossBatch ? importingBatchIds.has(readyCrossBatch.batchId) : false;
                  return (
                    <div
                      key={group.groupId}
                      className={`async-group-chip state-${stateMeta.tone}${group.crossBranch ? ' is-cross-branch' : ''}`}
                    >
                      <FolderKanban size={11} className="async-group-icon" />
                      <span className="async-group-title" title={groupTitle}>{groupTitle}</span>
                      {group.crossBranch && (
                        <span className="async-group-cross-badge">跨分支组</span>
                      )}
                      <span className={`async-group-state state-${stateMeta.tone}`}>{stateMeta.label}</span>
                      {readyCrossBatch && !archived && onImportDeliveryBatch && (
                        <button
                          type="button"
                          className="async-group-import-btn"
                          disabled={importingGroup || importDisabledBySync}
                          onClick={() => void handleImportBatch(readyCrossBatch.batchId)}
                        >
                          {importingGroup ? '导入中…' : '导入并汇总'}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            <ul className="async-task-list">
              {tasks.map(task => {
                const runKey = taskRunKey(task.taskId, task.runSeq);
                const statusMeta = STATUS_META[task.status];
                const terminal = isTerminalAsyncTaskStatus(task.status);
                const cancelable = isCancelableAsyncTaskStatus(task.status);
                const cancelling = !terminal && (
                  task.cancelRequested === true
                  || cancellingIds.has(runKey)
                  || cancelRequestedIds.has(runKey)
                );
                const badgeLabel = cancelling ? '正在取消' : statusMeta.label;
                const badgeTone = cancelling ? 'waiting' : statusMeta.tone;
                const delivery = terminal && task.deliveryState && task.deliveryState !== 'none'
                  ? DELIVERY_META[task.deliveryState]
                  : undefined;
                const grantedArtifacts = task.artifacts.filter(artifact => artifact.grantedToParent);
                const displayTitle = task.title || task.instruction;
                const taskGroup = groupByRunKey.get(runKey);
                const unread = task.unread === true;
                const markingRead = markingReadIds.has(runKey);
                const waitingHuman = task.status === 'waiting_human';
                const waitingTakeover = task.status === 'waiting_takeover';
                const waitingResource = task.status === 'waiting_resource' ? task.waitingResource : undefined;
                const waitDeadlineText = (waitingHuman || waitingTakeover) ? formatDeadlineTime(task.waitDeadlineAt) : undefined;
                const isHistoricalBranch = task.deliveryState === 'orphaned_branch' || task.branchEligible === false;
                const canImportBranch = Boolean(
                  isHistoricalBranch
                  && task.deliveryBatchId
                  && !archived
                  && onImportDeliveryBatch
                  && task.deliveryState !== 'reported'
                  && task.deliveryState !== 'injected'
                  && task.deliveryState !== 'injecting',
                );
                const importingBranch = task.deliveryBatchId ? importingBatchIds.has(task.deliveryBatchId) : false;
                const selected = activeTaskId === task.taskId;
                const unverifiedEffects = task.pendingSideEffects?.filter(effect => effect.status === 'unverified').length ?? 0;

                return (
                  <li
                    key={task.taskId}
                    className={`async-task-card tone-${badgeTone}${unread ? ' is-unread' : ''}${selected ? ' is-selected' : ''}${waitingHuman ? ' is-waiting-human' : ''}${waitingResource ? ' is-waiting-resource' : ''}${waitingResource?.fenced ? ' is-fenced' : ''}`}
                  >
                    <div className="async-task-card-top">
                      <div className="async-task-card-heading">
                        {unread && <span className="async-unread-dot" aria-label="未读" title="有未读更新" />}
                        {onOpenTask ? (
                          <button
                            type="button"
                            className="async-task-card-title-btn"
                            title={displayTitle}
                            onClick={() => onOpenTask(task)}
                          >
                            {displayTitle}
                          </button>
                        ) : (
                          <span className="async-task-card-title" title={displayTitle}>{displayTitle}</span>
                        )}
                        {task.runSeq > 1 && <span className="async-task-seq">run #{task.runSeq}</span>}
                      </div>
                      <div className="async-task-card-actions">
                        <span className={`async-status-badge tone-${badgeTone}`}>{badgeLabel}</span>
                        {unverifiedEffects > 0 && (
                          <span className="async-status-badge tone-waiting">待核验 {unverifiedEffects}</span>
                        )}
                        {onOpenTask && (
                          <button
                            type="button"
                            className="async-sidechat-btn"
                            aria-label={`打开侧聊 ${displayTitle}`}
                            onClick={() => onOpenTask(task)}
                          >
                            <MessageSquare size={11} />
                            <span>{waitingHuman ? '去回答' : '侧聊'}</span>
                          </button>
                        )}
                        {terminal && unread && onMarkTaskRead && (
                          <button
                            type="button"
                            className="async-mark-read-btn"
                            aria-label={`标为已读 ${displayTitle}`}
                            disabled={markingRead}
                            onClick={() => void handleMarkRead(task)}
                          >
                            <Check size={11} />
                            <span>标为已读</span>
                          </button>
                        )}
                        {cancelable && (
                          <button
                            type="button"
                            className="async-cancel-btn"
                            aria-label={`取消任务 ${displayTitle}`}
                            disabled={cancelling}
                            onClick={() => void handleCancel(task)}
                          >
                            {cancelling ? '取消中…' : '取消'}
                          </button>
                        )}
                      </div>
                    </div>

                    {(task.capabilities.length > 0 || delivery || taskGroup || isHistoricalBranch) && (
                      <div className="async-task-card-meta">
                        {taskGroup && (
                          <span className="async-task-group-tag" title={`属于任务组：${taskGroup.title || taskGroup.groupId}`}>
                            <FolderKanban size={10} />
                            <span>{taskGroup.title || '任务组'}</span>
                          </span>
                        )}
                        {isHistoricalBranch && (
                          <span className="async-branch-badge">
                            <GitBranch size={10} />
                            <span>来自历史分支</span>
                          </span>
                        )}
                        {task.capabilities.map(cap => (
                          <span key={cap} className="async-cap-tag">{CAPABILITY_LABELS[cap] ?? cap}</span>
                        ))}
                        {canImportBranch && task.deliveryBatchId && (
                          <button
                            type="button"
                            className="async-import-branch-btn"
                            disabled={importingBranch || importDisabledBySync}
                            onClick={() => void handleImportBatch(task.deliveryBatchId!)}
                          >
                            <GitBranch size={10} />
                            <span>{importingBranch ? '引入中…' : '引入当前分支'}</span>
                          </button>
                        )}
                        {delivery && (
                          <span className={`async-delivery-badge tone-${delivery.tone}`}>{delivery.label}</span>
                        )}
                      </div>
                    )}

                    {waitingResource && (
                      <div className={`async-task-resource-callout${waitingResource.fenced ? ' is-fenced' : ''}`}>
                        <div className="async-resource-callout-main">
                          <div className="async-resource-callout-head">
                            {waitingResource.fenced
                              ? <ShieldAlert size={12} className="async-waiting-icon" />
                              : <Clock3 size={12} className="async-waiting-icon" />}
                            {waitingResource.fenced && (
                              <strong className="async-fenced-label">资源隔离封锁中</strong>
                            )}
                            <span className="async-resource-pills">
                              {waitingResource.resources.map(res => (
                                <span key={res} className={`async-resource-pill${waitingResource.fenced ? ' is-fenced' : ''}`}>
                                  {res === 'phone' ? <Smartphone size={10} /> : <Globe size={10} />}
                                  <span>{EXCLUSIVE_RESOURCE_LABELS[res]}</span>
                                </span>
                              ))}
                            </span>
                          </div>
                          <span className="async-waiting-copy">{waitingResource.reason}</span>
                          {waitingResource.fenced && waitingResource.fencedUntil && (
                            <span className="async-wait-deadline">
                              封锁截止：{formatDeadlineTime(waitingResource.fencedUntil)}
                            </span>
                          )}
                        </div>
                        {waitingResource.fenced && onResetResourceFence && waitingResource.resources.length > 0 && (
                          <div className="async-resource-callout-actions">
                            {waitingResource.resources.map(res => (
                              <button
                                key={res}
                                type="button"
                                className="async-fence-reset-btn"
                                onClick={() => openResetConfirm(res, waitingResource.reason, waitingResource.fencedUntil)}
                              >
                                <RotateCcw size={11} />
                                <span>
                                  {waitingResource.resources.length > 1
                                    ? `安全复位${EXCLUSIVE_RESOURCE_LABELS[res]}资源`
                                    : '安全复位资源'}
                                </span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}

                    {waitingHuman && (
                      <div className="async-task-waiting-callout">
                        <CircleHelp size={12} className="async-waiting-icon" />
                        <div className="async-waiting-copy-group">
                          <span className="async-waiting-copy">
                            {task.waitingQuestion?.text
                              ? `等待回答：${task.waitingQuestion.text}`
                              : '子任务正在等待你的回答，点击进入侧聊回应。'}
                          </span>
                          {waitDeadlineText && (
                            <span className="async-wait-deadline">超时截止：{waitDeadlineText}</span>
                          )}
                        </div>
                        {onOpenTask && (
                          <button
                            type="button"
                            className="async-waiting-link"
                            onClick={() => onOpenTask(task)}
                          >
                            进入侧聊回应
                          </button>
                        )}
                      </div>
                    )}

                    {waitingTakeover && (
                      <div className="async-task-waiting-callout">
                        <Clock3 size={12} className="async-waiting-icon" />
                        <div className="async-waiting-copy-group">
                          <span className="async-waiting-copy">
                            {task.progress || '子任务正在等待你接管操作。'}
                          </span>
                          {waitDeadlineText && (
                            <span className="async-wait-deadline">超时截止：{waitDeadlineText}</span>
                          )}
                        </div>
                      </div>
                    )}

                    {!terminal && !waitingHuman && !waitingTakeover && !waitingResource && task.progress && (
                      <p className="async-task-progress">{task.progress}</p>
                    )}

                    {terminal && task.error && (
                      <p className="async-task-error">{task.error}</p>
                    )}

                    {terminal && task.summary && (
                      <p className="async-task-summary">{task.summary}</p>
                    )}

                    {terminal && grantedArtifacts.length > 0 && (
                      <div className="async-task-artifacts">
                        {grantedArtifacts.map(artifact => artifact.contentUrl ? (
                          <a
                            key={artifact.artifactId}
                            className="async-artifact-link"
                            href={artifact.contentUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            title={`查看或下载 ${artifact.name}（${fileSize(artifact.bytes)}）`}
                          >
                            <Paperclip size={11} />
                            <span>{artifact.name}</span>
                            <small>{fileSize(artifact.bytes)}</small>
                          </a>
                        ) : (
                          <span key={artifact.artifactId} className="async-artifact-chip">
                            <Paperclip size={11} />
                            <span>{artifact.name}</span>
                            <small>{fileSize(artifact.bytes)}</small>
                          </span>
                        ))}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        </div>
      )}
    </section>

    <Dialog.Root open={createOpen} onOpenChange={next => { if (!next) closeCreate(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-overlay" />
        <Dialog.Content className="modal-content async-task-modal" aria-describedby="async-task-create-desc">
          <Dialog.Title>新建后台任务</Dialog.Title>
          <Dialog.Description id="async-task-create-desc">
            任务将在独立后台上下文中异步执行，完成后自动汇总结果到当前会话。
          </Dialog.Description>
          <Dialog.Close asChild>
            <IconButton label="关闭新建后台任务" className="modal-close" disabled={submitting}>
              <X size={16} />
            </IconButton>
          </Dialog.Close>
          <form onSubmit={handleCreate}>
            <label className="dialog-label" htmlFor="async-task-instruction">任务指令</label>
            <textarea
              id="async-task-instruction"
              className="dialog-input dialog-textarea"
              rows={3}
              placeholder="描述希望后台任务独立完成的目标与交付要求…"
              value={instruction}
              autoFocus
              disabled={submitting}
              onChange={event => setInstruction(event.target.value)}
            />

            <label className="dialog-label async-field-gap" htmlFor="async-task-title">任务标题（可选）</label>
            <input
              id="async-task-title"
              className="dialog-input"
              placeholder="留空时根据指令自动生成"
              value={title}
              disabled={submitting}
              onChange={event => setTitle(event.target.value)}
            />

            <fieldset className="async-cap-fieldset async-field-gap" disabled={submitting}>
              <legend className="dialog-label">可用能力</legend>
              <div className="async-cap-grid">
                {CAPABILITY_ORDER.map(cap => (
                  <label key={cap} className={`async-cap-option${selectedCaps.has(cap) ? ' checked' : ''}`}>
                    <input
                      type="checkbox"
                      checked={selectedCaps.has(cap)}
                      onChange={() => toggleCapability(cap)}
                    />
                    <span>{CAPABILITY_LABELS[cap]}</span>
                  </label>
                ))}
              </div>
              <div className="dialog-hint">默认启用 Web、Computer 与 Browser；如涉及手机操作可额外勾选 Phone。</div>
            </fieldset>

            {formError && <p className="dialog-error" role="alert">{formError}</p>}

            <div className="modal-actions">
              <Button variant="outline" disabled={submitting} onClick={closeCreate}>取消</Button>
              <Button variant="primary" type="submit" disabled={submitting || !instruction.trim()}>
                {submitting ? '启动中…' : '启动任务'}
              </Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>

    <Dialog.Root open={pendingReset !== null} onOpenChange={next => { if (!next) closeResetConfirm(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-overlay" />
        <Dialog.Content className="modal-content" aria-describedby="async-reset-fence-desc">
          <Dialog.Title>
            {pendingReset ? `安全复位${EXCLUSIVE_RESOURCE_LABELS[pendingReset.resource]}资源？` : '安全复位资源'}
          </Dialog.Title>
          <Dialog.Description id="async-reset-fence-desc">
            {pendingReset
              ? `解除「${EXCLUSIVE_RESOURCE_LABELS[pendingReset.resource]}」的隔离封锁状态，允许等待中的任务重新申请该独占资源。`
              : ''}
          </Dialog.Description>
          <Dialog.Close asChild>
            <IconButton label="关闭安全复位确认" className="modal-close" disabled={resetting}>
              <X size={16} />
            </IconButton>
          </Dialog.Close>
          {pendingReset?.reason && (
            <p className="delete-warning">封锁原因：{pendingReset.reason}</p>
          )}
          {pendingReset?.fencedUntil && (
            <p className="dialog-hint">预计自动解除：{formatDeadlineTime(pendingReset.fencedUntil)}</p>
          )}
          {resetError && <p className="dialog-error" role="alert">{resetError}</p>}
          <div className="modal-actions">
            <Button variant="outline" disabled={resetting} onClick={closeResetConfirm}>取消</Button>
            <Button variant="primary" className="danger-button" disabled={resetting} onClick={() => void handleConfirmReset()}>
              {resetting ? '复位中…' : '确认复位'}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  </>;
}

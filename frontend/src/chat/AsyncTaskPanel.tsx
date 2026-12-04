import { useEffect, useRef, useState, type FormEvent } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { ChevronDown, Layers, Paperclip, Plus, X } from 'lucide-react';
import {
  isActiveAsyncTaskStatus,
  isCancelableAsyncTaskStatus,
  isTerminalAsyncTaskStatus,
  type AsyncTaskCancelOutcome,
  type AsyncTaskCapability,
  type AsyncTaskStatus,
  type AsyncTaskSummary,
} from '../app/types';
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
  waiting_human: { label: '等待中', tone: 'waiting' },
  waiting_takeover: { label: '等待接管', tone: 'waiting' },
  waiting_resource: { label: '等待资源', tone: 'waiting' },
  finalizing: { label: '收尾中', tone: 'finalizing' },
  completed: { label: '已完成', tone: 'completed' },
  failed: { label: '失败', tone: 'failed' },
  cancelled: { label: '已取消', tone: 'cancelled' },
  interrupted: { label: '已中断', tone: 'cancelled' },
};

const DELIVERY_META: Record<
  Exclude<NonNullable<AsyncTaskSummary['deliveryState']>, 'none'>,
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
  onCreateTask(body: CreateAsyncTaskInput): Promise<AsyncTaskSummary>;
  onCancelTask(taskId: string): Promise<{ task: AsyncTaskSummary; outcome: AsyncTaskCancelOutcome }>;
}

/** 主会话内可折叠的后台异步任务面板，提供任务状态概览、新建、取消与工件直达。 */
export function AsyncTaskPanel({ conversationId, tasks, onCreateTask, onCancelTask }: AsyncTaskPanelProps) {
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
  const previousCount = useRef(tasks.length);
  const previousConversation = useRef(conversationId);

  useEffect(() => {
    if (previousConversation.current !== conversationId) {
      previousConversation.current = conversationId;
      previousCount.current = tasks.length;
      setOpen(tasks.length > 0);
      setCreateOpen(false);
      setPanelError('');
      setCancellingIds(new Set());
      setCancelRequestedIds(new Set());
      return;
    }
    if (previousCount.current === 0 && tasks.length > 0) {
      setOpen(true);
    } else if (tasks.length === 0 && open) {
      setOpen(false);
    }
    previousCount.current = tasks.length;
  }, [conversationId, tasks.length, open]);

  const activeCount = tasks.filter(task => isActiveAsyncTaskStatus(task.status)).length;
  const hasTasks = tasks.length > 0;
  const headerText = !hasTasks
    ? '后台任务'
    : activeCount > 0
      ? `后台任务 · ${activeCount} 运行中 / 共 ${tasks.length}`
      : `后台任务 · 共 ${tasks.length}`;

  const openCreate = () => {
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
    if (cancellingIds.has(task.taskId) || task.cancelRequested === true || cancelRequestedIds.has(task.taskId)) return;
    setPanelError('');
    setCancellingIds(current => new Set(current).add(task.taskId));
    try {
      const result = await onCancelTask(task.taskId);
      if (result?.outcome === 'cancel_requested' && !isTerminalAsyncTaskStatus(result.task.status)) {
        setCancelRequestedIds(current => new Set(current).add(task.taskId));
      }
    } catch (reason) {
      setPanelError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setCancellingIds(current => {
        const next = new Set(current);
        next.delete(task.taskId);
        return next;
      });
    }
  };

  return <>
    <section
      className={`async-task-panel${hasTasks ? '' : ' is-empty'}${activeCount > 0 ? ' has-running' : ''}`}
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
            <ChevronDown size={13} className="async-task-chevron" />
          </button>
        ) : (
          <div className="async-task-empty-label">
            <Layers size={13} className="async-task-icon" />
            <span>后台任务</span>
          </div>
        )}
        <button type="button" className="async-task-new-btn" onClick={openCreate}>
          <Plus size={12} />
          <span>新建后台任务</span>
        </button>
      </div>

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
            <ul className="async-task-list">
              {tasks.map(task => {
                const statusMeta = STATUS_META[task.status];
                const terminal = isTerminalAsyncTaskStatus(task.status);
                const cancelable = isCancelableAsyncTaskStatus(task.status);
                const cancelling = !terminal && (
                  task.cancelRequested === true
                  || cancellingIds.has(task.taskId)
                  || cancelRequestedIds.has(task.taskId)
                );
                const badgeLabel = cancelling ? '正在取消' : statusMeta.label;
                const badgeTone = cancelling ? 'waiting' : statusMeta.tone;
                const delivery = terminal && task.deliveryState && task.deliveryState !== 'none'
                  ? DELIVERY_META[task.deliveryState]
                  : undefined;
                const grantedArtifacts = task.artifacts.filter(artifact => artifact.grantedToParent);
                const displayTitle = task.title || task.instruction;

                return (
                  <li key={task.taskId} className={`async-task-card tone-${badgeTone}`}>
                    <div className="async-task-card-top">
                      <div className="async-task-card-heading">
                        <span className="async-task-card-title" title={displayTitle}>{displayTitle}</span>
                        {task.runSeq > 1 && <span className="async-task-seq">run #{task.runSeq}</span>}
                      </div>
                      <div className="async-task-card-actions">
                        <span className={`async-status-badge tone-${badgeTone}`}>{badgeLabel}</span>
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

                    {(task.capabilities.length > 0 || delivery) && (
                      <div className="async-task-card-meta">
                        {task.capabilities.map(cap => (
                          <span key={cap} className="async-cap-tag">{CAPABILITY_LABELS[cap] ?? cap}</span>
                        ))}
                        {delivery && (
                          <span className={`async-delivery-badge tone-${delivery.tone}`}>{delivery.label}</span>
                        )}
                      </div>
                    )}

                    {!terminal && task.progress && (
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
  </>;
}

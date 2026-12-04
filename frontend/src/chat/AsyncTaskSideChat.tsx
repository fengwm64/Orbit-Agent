import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  AlertCircle,
  Archive,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  Clock3,
  CornerDownRight,
  Globe,
  Paperclip,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Send,
  ShieldAlert,
  Smartphone,
  Wrench,
  X,
} from 'lucide-react';
import {
  isCancelableAsyncTaskStatus,
  isTerminalAsyncTaskStatus,
  type AnswerTaskQuestionResult,
  type AsyncTaskCancelOutcome,
  type AsyncTaskCapability,
  type AsyncTaskCommand,
  type AsyncTaskCommandState,
  type AsyncTaskCommandType,
  type AsyncTaskDetailState,
  type AsyncTaskEvent,
  type AsyncTaskStatus,
  type AsyncTaskSummary,
  type ExclusiveResourceKind,
  type PendingSideEffect,
  type ResolveTaskSideEffectInput,
  type SendTaskCommandResult,
} from '../app/types';
import { EXCLUSIVE_RESOURCE_LABELS, formatDeadlineTime } from './asyncTaskFormat';
import { Button, IconButton } from '../components/Button';
import { fileSize } from './ConversationFiles';
import { Markdown } from './Markdown';
import { TaskAvatar } from './TaskAvatar';
import { describeArgs, describeResult, duration, toolLabels } from './projection';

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

const EFFECT_STATUS: Record<PendingSideEffect['status'], string> = {
  unverified: '待核验',
  verified_done: '已确认生效',
  verified_not_done: '已确认未生效',
  approved_once: '已批准重试一次',
  consumed: '单次批准已使用',
};

const EFFECT_RESOLUTIONS: { resolution: ResolveTaskSideEffectInput['resolution']; label: string }[] = [
  { resolution: 'verified_done', label: '确认已生效' },
  { resolution: 'verified_not_done', label: '确认未生效' },
  { resolution: 'approve_once', label: '批准重试一次' },
];

function SideEffectCard({ effect, archived, onResolve }: {
  effect: PendingSideEffect;
  archived: boolean;
  onResolve: AsyncTaskSideChatProps['onResolveSideEffect'];
}) {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const resolve = async (resolution: ResolveTaskSideEffectInput['resolution']) => {
    setSubmitting(true);
    setError('');
    try {
      await onResolve(effect.taskId, effect.effectId, { resolution, runSeq: effect.runSeq });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <li className="sidechat-effect-card">
      <div className="sidechat-question-head">
        <strong>{toolLabels[effect.toolName] ?? effect.toolName}</strong>
        <span className="async-task-seq">run #{effect.runSeq}</span>
        <span className={`async-status-badge tone-${effect.status === 'unverified' ? 'waiting' : 'completed'}`}>
          {EFFECT_STATUS[effect.status]}
        </span>
      </div>
      <p>{effect.argsSummary}</p>
      {effect.resolutionNote && <p>{effect.resolutionNote}</p>}
      {effect.status === 'unverified' && !archived && (
        <div className="sidechat-effect-actions">
          {EFFECT_RESOLUTIONS.map(({ resolution, label }) => (
            <Button key={resolution} variant="outline" size="sm" disabled={submitting} onClick={() => void resolve(resolution)}>
              {label}
            </Button>
          ))}
        </div>
      )}
      {error && effect.status === 'unverified' && <p className="sidechat-question-error" role="alert">{error}</p>}
    </li>
  );
}

const COMMAND_TYPE_LABELS: Record<AsyncTaskCommandType, string> = {
  steer: '实时纠偏',
  follow_up: '顺延补充',
  ask_human_reply: '提问回答',
};

const COMMAND_STATE_META: Record<
  AsyncTaskCommandState,
  { label: string; tone: 'accepted' | 'queued' | 'applied' | 'unapplied' }
> = {
  accepted: { label: '已受理', tone: 'accepted' },
  queued_in_sdk: { label: '已排入', tone: 'queued' },
  applied: { label: '已纳入上下文', tone: 'applied' },
  unapplied: { label: '未应用', tone: 'unapplied' },
};

interface SideChatToolItem {
  kind: 'tool';
  id: string;
  orderTs: number;
  orderSeq: number;
  callId: string;
  tool: string;
  args: unknown;
  result: unknown;
  summary: string;
  status: 'running' | 'waiting' | 'done' | 'error';
  durationMs?: number;
}

interface SideChatMessageItem {
  kind: 'message';
  id: string;
  orderTs: number;
  orderSeq: number;
  text: string;
  thinking?: string;
  streaming: boolean;
}

interface SideChatCommandItem {
  kind: 'command';
  id: string;
  orderTs: number;
  orderSeq: number;
  command: AsyncTaskCommand;
}

interface SideChatNoteItem {
  kind: 'note';
  id: string;
  orderTs: number;
  orderSeq: number;
  tone: 'info' | 'error' | 'muted';
  text: string;
}

type SideChatTimelineItem =
  | SideChatToolItem
  | SideChatMessageItem
  | SideChatCommandItem
  | SideChatNoteItem;

interface SideChatRunSection {
  runSeq: number;
  instruction?: string;
  completedSummary?: string;
  items: SideChatTimelineItem[];
}

function parseTimestamp(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function textValue(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function projectAsyncTaskRuns(
  task: AsyncTaskSummary,
  events: readonly AsyncTaskEvent[],
  commands: readonly AsyncTaskCommand[],
): SideChatRunSection[] {
  const runSet = new Set<number>();
  runSet.add(Math.max(1, task.runSeq));
  for (const event of events) {
    if (typeof event.runSeq === 'number' && event.runSeq > 0) runSet.add(event.runSeq);
  }
  for (const command of commands) {
    if (typeof command.runSeq === 'number' && command.runSeq > 0) runSet.add(command.runSeq);
  }
  const runSeqs = [...runSet].sort((a, b) => a - b);

  return runSeqs.map(runSeq => {
    const runEvents = events
      .filter(event => (event.runSeq || 1) === runSeq)
      .sort((a, b) => a.sequence - b.sequence);
    const runCommands = commands
      .filter(command => (command.runSeq || 1) === runSeq)
      .sort((a, b) => a.seq - b.seq || parseTimestamp(a.createdAt, 0) - parseTimestamp(b.createdAt, 0));

    let runInstruction: string | undefined = runSeq === 1 ? task.instruction : undefined;
    let completedSummary: string | undefined;
    const items: SideChatTimelineItem[] = [];
    const messages = new Map<string, SideChatMessageItem>();
    const tools = new Map<string, SideChatToolItem>();

    for (const event of runEvents) {
      const ts = parseTimestamp(event.timestamp, event.sequence);
      if (event.event === 'task_started' || event.event === 'run_started') {
        const inst = textValue(event.instruction);
        if (inst) runInstruction = inst;
        continue;
      }
      if (event.event === 'user_message') {
        const inst = textValue(event.text);
        if (inst && !runInstruction) runInstruction = inst;
        continue;
      }
      if (event.event === 'assistant_delta' || event.event === 'assistant_message') {
        const msgKey = textValue(event.messageId, `msg-${event.sequence}`);
        let entry = messages.get(msgKey);
        if (!entry) {
          entry = {
            kind: 'message',
            id: `run-${runSeq}-${msgKey}`,
            orderTs: ts,
            orderSeq: event.sequence,
            text: '',
            streaming: false,
          };
          messages.set(msgKey, entry);
          items.push(entry);
        }
        if (event.event === 'assistant_delta') {
          entry.text += textValue(event.delta);
          entry.streaming = true;
        } else {
          const fullText = textValue(event.text);
          if (fullText) entry.text = fullText;
          const thinking = textValue(event.thinking);
          if (thinking) entry.thinking = thinking;
          entry.streaming = false;
        }
        continue;
      }
      if (event.event === 'tool_execution_start' || event.event === 'tool_start') {
        const callId = textValue(event.toolCallId, `call-${event.sequence}`);
        const toolName = textValue(event.tool, 'tool');
        let card = tools.get(callId);
        if (!card) {
          card = {
            kind: 'tool',
            id: `run-${runSeq}-tool-${callId}`,
            orderTs: ts,
            orderSeq: event.sequence,
            callId,
            tool: toolName,
            args: event.args,
            result: undefined,
            summary: event.args === undefined ? '执行中…' : describeArgs(toolName, event.args),
            status: 'running',
          };
          tools.set(callId, card);
          items.push(card);
        }
        continue;
      }
      if (event.event === 'tool_execution_update') {
        const callId = textValue(event.toolCallId, `call-${event.sequence}`);
        const toolName = textValue(event.tool, 'tool');
        let card = tools.get(callId);
        if (!card) {
          card = {
            kind: 'tool',
            id: `run-${runSeq}-tool-${callId}`,
            orderTs: ts,
            orderSeq: event.sequence,
            callId,
            tool: toolName,
            args: event.args,
            result: event.result,
            summary: describeArgs(toolName, event.args ?? event.result),
            status: 'running',
          };
          tools.set(callId, card);
          items.push(card);
        }
        card.result = event.result;
        if (toolName === 'ask_human' || toolName === 'agent_wait') {
          card.status = 'waiting';
          card.summary = describeArgs(toolName, event.args ?? event.result);
        }
        continue;
      }
      if (event.event === 'tool_execution_end' || event.event === 'tool_end') {
        const callId = textValue(event.toolCallId, `call-${event.sequence}`);
        const toolName = textValue(event.tool, 'tool');
        let card = tools.get(callId);
        if (!card) {
          card = {
            kind: 'tool',
            id: `run-${runSeq}-tool-${callId}`,
            orderTs: ts,
            orderSeq: event.sequence,
            callId,
            tool: toolName,
            args: event.args,
            result: event.result,
            summary: describeArgs(toolName, event.args),
            status: event.isError ? 'error' : 'done',
          };
          tools.set(callId, card);
          items.push(card);
        }
        card.result = event.result;
        card.status = event.isError ? 'error' : 'done';
        if (typeof event.durationMs === 'number' && Number.isFinite(event.durationMs)) {
          card.durationMs = Math.max(0, event.durationMs);
        }
        const desc = describeResult(event);
        if (desc) card.summary = desc;
        continue;
      }
      if (event.event === 'task_completed') {
        const summary = textValue(event.summary).trim();
        if (summary) completedSummary = summary;
        continue;
      }
      if (event.event === 'task_failed' || event.event === 'task_interrupted') {
        const msg = textValue(event.message) || textValue(event.error) || (event.event === 'task_interrupted' ? '任务已中断' : '任务执行失败');
        items.push({
          kind: 'note',
          id: `run-${runSeq}-note-${event.sequence}`,
          orderTs: ts,
          orderSeq: event.sequence,
          tone: 'error',
          text: msg,
        });
        continue;
      }
      if (event.event === 'task_cancelled') {
        items.push({
          kind: 'note',
          id: `run-${runSeq}-note-${event.sequence}`,
          orderTs: ts,
          orderSeq: event.sequence,
          tone: 'muted',
          text: textValue(event.message) || '任务已取消',
        });
      }
    }

    for (const command of runCommands) {
      items.push({
        kind: 'command',
        id: `cmd-${command.msgId}`,
        orderTs: parseTimestamp(command.createdAt, Number.MAX_SAFE_INTEGER),
        orderSeq: 1_000_000 + command.seq,
        command,
      });
    }

    items.sort((a, b) => {
      if (a.orderTs !== b.orderTs) return a.orderTs - b.orderTs;
      return a.orderSeq - b.orderSeq;
    });

    const filteredItems = items.filter(item => item.kind !== 'message' || Boolean(item.text || item.thinking));
    const lastMessageInRun = (() => {
      for (let i = filteredItems.length - 1; i >= 0; i--) {
        const item = filteredItems[i];
        if (item.kind === 'message' && item.text) return item.text.trim();
      }
      return '';
    })();
    return {
      runSeq,
      instruction: runInstruction,
      completedSummary: completedSummary && completedSummary !== lastMessageInRun ? completedSummary : undefined,
      items: filteredItems,
    };
  });
}

function SideChatToolItemView({ item }: { item: SideChatToolItem }) {
  const [expanded, setExpanded] = useState(false);
  const label = toolLabels[item.tool] ?? item.tool;
  const statusText =
    item.status === 'running' ? '执行中'
    : item.status === 'waiting' ? '等待中'
    : item.status === 'error' ? '错误'
    : item.durationMs !== undefined ? duration(item.durationMs) : '已完成';

  return (
    <div className={`sidechat-tool status-${item.status}`}>
      <button
        type="button"
        className="sidechat-tool-head"
        aria-expanded={expanded}
        onClick={() => setExpanded(value => !value)}
      >
        <span className="sidechat-tool-chevron">
          {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        </span>
        <Wrench size={12} className="sidechat-tool-icon" />
        <span className="sidechat-tool-label">{label}</span>
        <span className="sidechat-tool-summary">{item.summary}</span>
        <span className={`sidechat-tool-status status-${item.status}`}>{statusText}</span>
      </button>
      {expanded && (
        <div className="sidechat-tool-detail">
          {item.args !== undefined && (
            <div className="sidechat-tool-block">
              <div className="sidechat-tool-block-title">参数</div>
              <pre>{typeof item.args === 'string' ? item.args : JSON.stringify(item.args, null, 2)}</pre>
            </div>
          )}
          {item.result !== undefined && (
            <div className="sidechat-tool-block">
              <div className="sidechat-tool-block-title">结果</div>
              <pre>{typeof item.result === 'string' ? item.result : JSON.stringify(item.result, null, 2)}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function SideChatCommandItemView({ command }: { command: AsyncTaskCommand }) {
  const authorLabel = command.source === 'user' ? '你' : '主代理';
  const modeLabel = COMMAND_TYPE_LABELS[command.type] ?? command.type;
  const stateMeta = COMMAND_STATE_META[command.state] ?? { label: command.state, tone: 'accepted' as const };

  return (
    <div className={`sidechat-command source-${command.source} state-${stateMeta.tone}`}>
      <div className="sidechat-command-head">
        <span className="sidechat-command-author">{authorLabel}</span>
        <span className={`sidechat-command-mode mode-${command.type}`}>{modeLabel}</span>
        <span className={`sidechat-command-receipt tone-${stateMeta.tone}`}>{stateMeta.label}</span>
      </div>
      <p className="sidechat-command-text">{command.text}</p>
      {command.state === 'unapplied' && command.unappliedReason && (
        <p className="sidechat-command-reason">未应用原因：{command.unappliedReason}</p>
      )}
    </div>
  );
}

export interface AsyncTaskSideChatProps {
  conversationId: string;
  task: AsyncTaskSummary;
  detail?: AsyncTaskDetailState;
  archived?: boolean;
  onClose(): void;
  onLoadDetail(taskId: string): Promise<unknown>;
  onMarkRead(taskId: string, runSeq?: number, token?: string): Promise<unknown>;
  onCancelTask(taskId: string, runSeq: number): Promise<{ task: AsyncTaskSummary; outcome: AsyncTaskCancelOutcome; message?: string }>;
  onSendCommand(taskId: string, body: { type: 'steer' | 'follow_up'; text: string; runSeq?: number }): Promise<SendTaskCommandResult>;
  onAnswerQuestion(taskId: string, questionId: string, answer: string): Promise<AnswerTaskQuestionResult>;
  onResolveSideEffect(taskId: string, effectId: string, body: ResolveTaskSideEffectInput): Promise<void>;
  onResumeTask(taskId: string, body: { instruction: string; runSeq?: number; capabilities?: AsyncTaskCapability[] }): Promise<AsyncTaskSummary>;
  onResetResourceFence?(kind: ExclusiveResourceKind): Promise<unknown>;
}

/** 后台子任务独立侧聊面板：展示分代次执行流、实时纠偏/顺延补充与送达回执、独立问答及显式续跑。 */
export function AsyncTaskSideChat({
  task,
  detail,
  archived = false,
  onClose,
  onLoadDetail,
  onMarkRead,
  onCancelTask,
  onSendCommand,
  onAnswerQuestion,
  onResolveSideEffect,
  onResumeTask,
  onResetResourceFence,
}: AsyncTaskSideChatProps) {
  const [mode, setMode] = useState<'steer' | 'follow_up'>('steer');
  const [inputText, setInputText] = useState('');
  const [submittingCommand, setSubmittingCommand] = useState(false);
  const [commandError, setCommandError] = useState('');
  const [finishedFallback, setFinishedFallback] = useState<{ message: string; sourceRunSeq: number; nextRunSeq: number } | null>(null);

  const [answerText, setAnswerText] = useState('');
  const [submittingAnswer, setSubmittingAnswer] = useState(false);
  const [answerNotice, setAnswerNotice] = useState('');
  const [answerError, setAnswerError] = useState('');

  const [cancellingRunKey, setCancellingRunKey] = useState<string | null>(null);
  const [cancelRequestedRunKey, setCancelRequestedRunKey] = useState<string | null>(null);
  const [headerError, setHeaderError] = useState('');

  const [pendingReset, setPendingReset] = useState<{
    resource: ExclusiveResourceKind;
    reason?: string;
    fencedUntil?: string;
  } | null>(null);
  const [resetting, setResetting] = useState(false);
  const [resetError, setResetError] = useState('');

  const markedReadKeyRef = useRef<string | null>(null);
  const currentRunKeyRef = useRef<string>(`${task.taskId}:${task.runSeq}`);
  const bodyRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);

  const currentRunKey = `${task.taskId}:${task.runSeq}`;
  currentRunKeyRef.current = currentRunKey;
  const terminal = isTerminalAsyncTaskStatus(task.status);
  const cancelable = isCancelableAsyncTaskStatus(task.status);
  const isCancelling = !terminal && (
    task.cancelRequested === true
    || cancellingRunKey === currentRunKey
    || cancelRequestedRunKey === currentRunKey
  );
  const statusMeta = STATUS_META[task.status];
  const badgeLabel = isCancelling ? '正在取消' : statusMeta.label;
  const badgeTone = isCancelling ? 'waiting' : statusMeta.tone;
  const displayTitle = task.title || task.instruction;
  const waitingQuestion = task.status === 'waiting_human' ? task.waitingQuestion : undefined;
  const waitingResource = task.status === 'waiting_resource' ? task.waitingResource : undefined;
  const waitingTakeover = task.status === 'waiting_takeover';
  const waitDeadlineText = (task.status === 'waiting_human' || waitingTakeover)
    ? formatDeadlineTime(task.waitDeadlineAt)
    : undefined;

  useEffect(() => {
    setInputText('');
    setCommandError('');
    setFinishedFallback(null);
    setAnswerText('');
    setAnswerNotice('');
    setAnswerError('');
    setHeaderError('');
    setCancellingRunKey(null);
    setCancelRequestedRunKey(null);
    setPendingReset(null);
    setResetError('');
    markedReadKeyRef.current = null;
    void Promise.resolve(onLoadDetail(task.taskId)).catch(() => {});
  }, [task.taskId, onLoadDetail]);

  // 代次切换后清理旧代次的本地取消状态与头部错误。
  useEffect(() => {
    setCancellingRunKey(current => (current === currentRunKey ? current : null));
    setCancelRequestedRunKey(current => (current === currentRunKey ? current : null));
    setHeaderError('');
  }, [currentRunKey]);

  // 打开或查看非 waiting_human 的未读任务时自动消红点（按 taskId+runSeq+unreadToken 去重）。
  useEffect(() => {
    if (!task.unread || task.status === 'waiting_human') return;
    const readKey = `${task.taskId}:${task.runSeq}:${task.unreadToken ?? ''}`;
    if (markedReadKeyRef.current === readKey) return;
    markedReadKeyRef.current = readKey;
    void Promise.resolve(onMarkRead(task.taskId, task.runSeq, task.unreadToken)).catch(() => {
      if (markedReadKeyRef.current === readKey) markedReadKeyRef.current = null;
    });
  }, [task.taskId, task.runSeq, task.unread, task.unreadToken, task.status, onMarkRead]);

  // 任务续跑进入新非终态代次后清理已结束回退提示。
  useEffect(() => {
    if (!terminal && finishedFallback && task.runSeq > finishedFallback.sourceRunSeq) {
      setFinishedFallback(null);
    }
  }, [terminal, task.runSeq, finishedFallback]);

  // 切换提问时重置回答框。
  useEffect(() => {
    setAnswerText('');
    setAnswerError('');
    setAnswerNotice('');
  }, [waitingQuestion?.questionId]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing && !pendingReset) onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose, pendingReset]);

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

  const events = detail?.events ?? [];
  const commands = detail?.commands ?? [];
  const runs = useMemo(
    () => projectAsyncTaskRuns(task, events, commands),
    [task, events, commands],
  );

  useEffect(() => {
    const node = bodyRef.current;
    if (!node || !stickRef.current) return;
    node.scrollTop = node.scrollHeight;
  }, [events.length, commands.length, task.status, task.summary, task.error]);

  const handleCancel = async () => {
    if (isCancelling || !cancelable) return;
    const targetRunSeq = task.runSeq;
    const targetRunKey = `${task.taskId}:${targetRunSeq}`;
    setHeaderError('');
    setCancellingRunKey(targetRunKey);
    try {
      const result = await onCancelTask(task.taskId, targetRunSeq);
      if (
        result?.outcome === 'cancel_requested'
        && result.task.runSeq === targetRunSeq
        && !isTerminalAsyncTaskStatus(result.task.status)
      ) {
        setCancelRequestedRunKey(targetRunKey);
      }
    } catch (reason) {
      if (currentRunKeyRef.current === targetRunKey) {
        setHeaderError(reason instanceof Error ? reason.message : String(reason));
      }
    } finally {
      setCancellingRunKey(current => (current === targetRunKey ? null : current));
    }
  };

  const submitAnswer = async (value: string) => {
    if (archived) return;
    const trimmed = value.trim();
    if (!waitingQuestion || !trimmed || submittingAnswer) return;
    setSubmittingAnswer(true);
    setAnswerError('');
    setAnswerNotice('');
    try {
      const result = await onAnswerQuestion(task.taskId, waitingQuestion.questionId, trimmed);
      if (result.accepted) {
        setAnswerText('');
      } else {
        setAnswerNotice(result.message || '该问题已被处理，无需重复提交。');
      }
    } catch (reason) {
      setAnswerError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSubmittingAnswer(false);
    }
  };

  const handleAnswerSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (archived) return;
    void submitAnswer(answerText);
  };

  const submitResume = async () => {
    if (archived) return;
    const trimmed = inputText.trim();
    if (!trimmed || submittingCommand) return;
    setSubmittingCommand(true);
    setCommandError('');
    const sourceRunSeq = finishedFallback ? finishedFallback.sourceRunSeq : task.runSeq;
    const targetRunKey = `${task.taskId}:${sourceRunSeq}`;
    try {
      await onResumeTask(task.taskId, { instruction: trimmed, runSeq: sourceRunSeq });
      if (currentRunKeyRef.current === targetRunKey || currentRunKeyRef.current === `${task.taskId}:${sourceRunSeq + 1}`) {
        setInputText('');
        setFinishedFallback(null);
      }
    } catch (reason) {
      if (currentRunKeyRef.current === targetRunKey) {
        setCommandError(reason instanceof Error ? reason.message : String(reason));
      }
    } finally {
      setSubmittingCommand(false);
    }
  };

  const submitCommand = async () => {
    if (archived) return;
    const trimmed = inputText.trim();
    if (!trimmed || submittingCommand) return;
    setSubmittingCommand(true);
    setCommandError('');
    const sentRunSeq = task.runSeq;
    const targetRunKey = `${task.taskId}:${sentRunSeq}`;
    try {
      const result = await onSendCommand(task.taskId, { type: mode, text: trimmed, runSeq: sentRunSeq });
      if (result.accepted) {
        setInputText('');
        setFinishedFallback(null);
      } else if (result.reason === 'run_seq_mismatch' || (result.task && result.task.runSeq !== sentRunSeq)) {
        // 旧代次指令撞上已启动的新代次：绝不把运行中的新代次切成续跑模式，只给清晰提示。
        setFinishedFallback(null);
        setCommandError(result.message || `任务已进入新代次 run #${result.task?.runSeq ?? sentRunSeq + 1}，旧代次指令未送达。`);
      } else if (result.reason === 'task_already_finished') {
        const returnedTask = result.task;
        if (currentRunKeyRef.current !== targetRunKey) {
          // 旧代次的终态 409 返回时界面已切至新代次：绝不闪切续跑模式，保留实时发送并明确指出旧代次未送达。
          setFinishedFallback(null);
          setCommandError(`任务已进入新代次，run #${sentRunSeq} 的补充指令未送达。`);
        } else if (returnedTask && !isTerminalAsyncTaskStatus(returnedTask.status)) {
          setFinishedFallback(null);
          setCommandError(result.message || '任务正在收尾或已进入新状态，指令未送达。');
        } else {
          const sourceRunSeq = returnedTask?.runSeq ?? sentRunSeq;
          setFinishedFallback({
            message: result.message || '任务刚刚结束，补充指令未送达。',
            sourceRunSeq,
            nextRunSeq: sourceRunSeq + 1,
          });
        }
      } else if (currentRunKeyRef.current === targetRunKey) {
        setCommandError(result.message || '指令未能送达。');
      }
    } catch (reason) {
      if (currentRunKeyRef.current === targetRunKey) {
        setCommandError(reason instanceof Error ? reason.message : String(reason));
      }
    } finally {
      setSubmittingCommand(false);
    }
  };

  const isResumeMode = terminal || finishedFallback !== null;
  const nextRunSeq = finishedFallback ? finishedFallback.nextRunSeq : task.runSeq + 1;

  const handleFooterSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (archived) return;
    if (isResumeMode) {
      void submitResume();
    } else {
      void submitCommand();
    }
  };

  const lastRunSection = runs[runs.length - 1];
  const lastMessageText = (() => {
    if (!lastRunSection) return '';
    for (let i = lastRunSection.items.length - 1; i >= 0; i--) {
      const item = lastRunSection.items[i];
      if (item.kind === 'message' && item.text) return item.text.trim();
    }
    return '';
  })();
  const lastRunCompletedSummary = lastRunSection?.runSeq === task.runSeq ? lastRunSection.completedSummary : undefined;
  const showFinalSummary = Boolean(
    terminal
    && task.summary
    && task.summary.trim() !== lastMessageText
    && task.summary.trim() !== lastRunCompletedSummary,
  );
  const showFinalError = Boolean(terminal && task.error);

  return (
    <div className="async-sidechat-backdrop" onClick={onClose}>
      <aside
        className="async-sidechat"
        role="dialog"
        aria-modal="false"
        aria-label={`子任务侧聊：${displayTitle}`}
        onClick={event => event.stopPropagation()}
      >
        <header className="sidechat-header">
          <div className="sidechat-header-main">
            <div className="sidechat-title-row">
              <TaskAvatar taskId={task.taskId} />
              <h2 className="sidechat-title" title={displayTitle}>{displayTitle}</h2>
              <span className="async-task-seq">run #{task.runSeq}</span>
            </div>
            <div className="sidechat-meta-row">
              <span className={`async-status-badge tone-${badgeTone}`}>{badgeLabel}</span>
              {task.capabilities.map(cap => (
                <span key={cap} className="async-cap-tag">{CAPABILITY_LABELS[cap] ?? cap}</span>
              ))}
            </div>
          </div>
          <div className="sidechat-header-actions">
            {cancelable && (
              <button
                type="button"
                className="async-cancel-btn"
                aria-label={`取消任务 ${displayTitle}`}
                disabled={isCancelling}
                onClick={() => void handleCancel()}
              >
                {isCancelling ? '取消中…' : '取消'}
              </button>
            )}
            <IconButton label="关闭侧聊" onClick={onClose}>
              <X size={16} />
            </IconButton>
          </div>
        </header>

        {headerError && (
          <div className="sidechat-banner error" role="alert">
            <AlertCircle size={13} />
            <span>{headerError}</span>
          </div>
        )}

        {waitingResource && (
          <section
            className={`sidechat-resource-card${waitingResource.fenced ? ' is-fenced' : ''}`}
            aria-label="等待独占资源"
          >
            <div className="sidechat-resource-head">
              {waitingResource.fenced ? <ShieldAlert size={15} /> : <Clock3 size={15} />}
              <strong>{waitingResource.fenced ? '资源隔离封锁中' : '等待独占资源'}</strong>
              <span className="async-resource-pills">
                {waitingResource.resources.map(res => (
                  <span key={res} className={`async-resource-pill${waitingResource.fenced ? ' is-fenced' : ''}`}>
                    {res === 'phone' ? <Smartphone size={10} /> : <Globe size={10} />}
                    <span>{EXCLUSIVE_RESOURCE_LABELS[res]}</span>
                  </span>
                ))}
              </span>
            </div>
            <p className="sidechat-resource-reason">{waitingResource.reason}</p>
            {waitingResource.fenced && waitingResource.fencedUntil && (
              <p className="sidechat-wait-deadline">封锁截止：{formatDeadlineTime(waitingResource.fencedUntil)}</p>
            )}
            {waitingResource.fenced && onResetResourceFence && waitingResource.resources.length > 0 && (
              <div className="sidechat-resource-actions">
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
          </section>
        )}

        {waitingQuestion && (
          <section className="sidechat-question-card" aria-label="子任务独立提问">
            <div className="sidechat-question-head">
              <CircleHelp size={15} />
              <strong>子任务正在等待你的回答</strong>
            </div>
            <p className="sidechat-question-hint">此回答将直接回复当前提问，与下方普通补充指令区相互独立。</p>
            {archived && (
              <div className="sidechat-archived-banner" role="status">
                <Archive size={13} />
                <span>当前会话已归档，取消归档后可回答此提问</span>
              </div>
            )}
            {waitDeadlineText && (
              <p className="sidechat-wait-deadline">超时截止：{waitDeadlineText}</p>
            )}
            <p className="sidechat-question-text">{waitingQuestion.text}</p>
            {!!waitingQuestion.options?.length && (
              <div className="sidechat-question-options">
                {waitingQuestion.options.map(option => (
                  <button
                    key={option}
                    type="button"
                    className="sidechat-question-option"
                    disabled={archived || submittingAnswer}
                    onClick={() => void submitAnswer(option)}
                  >
                    {option}
                  </button>
                ))}
              </div>
            )}
            <form className="sidechat-question-form" onSubmit={handleAnswerSubmit}>
              <label className="sr-only" htmlFor={`sidechat-answer-${waitingQuestion.questionId}`}>回答子任务提问</label>
              <textarea
                id={`sidechat-answer-${waitingQuestion.questionId}`}
                className="sidechat-question-input"
                rows={2}
                value={answerText}
                disabled={archived || submittingAnswer}
                placeholder={archived
                  ? '当前会话已归档，取消归档后可回答此提问'
                  : (waitingQuestion.options?.length ? '或输入自定义回答…' : '输入你的回答…')}
                onChange={event => setAnswerText(event.target.value)}
                onKeyDown={event => {
                  if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    if (archived) return;
                    void submitAnswer(answerText);
                  }
                }}
              />
              {answerNotice && <p className="sidechat-question-notice" role="status">{answerNotice}</p>}
              {answerError && <p className="sidechat-question-error" role="alert">{answerError}</p>}
              <div className="sidechat-question-actions">
                <Button variant="primary" size="sm" type="submit" disabled={archived || !answerText.trim() || submittingAnswer}>
                  {submittingAnswer ? '提交中…' : '提交回答'}
                </Button>
              </div>
            </form>
          </section>
        )}

        {task.status === 'waiting_human' && !waitingQuestion && waitDeadlineText && (
          <section className="sidechat-takeover-card" aria-label="等待回答截止">
            <div className="sidechat-resource-head">
              <CircleHelp size={15} />
              <strong>子任务正在等待你的回答</strong>
            </div>
            <p className="sidechat-wait-deadline">超时截止：{waitDeadlineText}</p>
          </section>
        )}

        {waitingTakeover && (
          <section className="sidechat-takeover-card" aria-label="等待接管">
            <div className="sidechat-resource-head">
              <Clock3 size={15} />
              <strong>子任务正在等待你接管操作</strong>
            </div>
            {task.progress && <p className="sidechat-resource-reason">{task.progress}</p>}
            {waitDeadlineText && (
              <p className="sidechat-wait-deadline">超时截止：{waitDeadlineText}</p>
            )}
          </section>
        )}

        <div
          className="sidechat-body"
          ref={bodyRef}
          onScroll={event => {
            const node = event.currentTarget;
            stickRef.current = node.scrollHeight - node.scrollTop - node.clientHeight < 32;
          }}
        >
          <div className="sidechat-instruction-box">
            <span className="sidechat-instruction-label">初始指令</span>
            <Markdown source={task.instruction} className="sidechat-instruction-text" />
          </div>

          {task.status === 'interrupted' && (
            <div className="sidechat-banner sidechat-recovery-banner" role="status">
              <AlertCircle size={14} />
              <span>{task.interruptedReason || task.error || '任务已中断。'} 续跑将基于已有上下文开启新一轮执行。</span>
            </div>
          )}

          {!!task.pendingSideEffects?.length && (
            <section className="sidechat-effects" aria-label="外部操作核验">
              <div className="sidechat-question-head"><ShieldAlert size={15} /><strong>外部操作核验</strong></div>
              {task.pendingSideEffects.some(effect => effect.status === 'unverified') && (
                <p>{archived ? '取消归档后可提交核验结果。' : '请检查原操作是否生效。批准重试仅对相同工具和参数生效一次。'}</p>
              )}
              <ul>
                {task.pendingSideEffects.map(effect => (
                  <SideEffectCard key={effect.effectId} effect={effect} archived={archived} onResolve={onResolveSideEffect} />
                ))}
              </ul>
            </section>
          )}

          {detail?.loading && !detail.loaded && events.length === 0 && commands.length === 0 && (
            <div className="sidechat-empty-state">
              <span className="loading-spinner" />
              <span>正在加载子任务执行记录…</span>
            </div>
          )}

          {detail?.error && (
            <div className="sidechat-banner error" role="alert">
              <AlertCircle size={13} />
              <span>加载详情失败：{detail.error}</span>
              <button
                type="button"
                className="sidechat-retry-btn"
                onClick={() => void Promise.resolve(onLoadDetail(task.taskId)).catch(() => {})}
              >
                <RefreshCw size={11} />
                <span>重试</span>
              </button>
            </div>
          )}

          {runs.map(section => (
            <section key={section.runSeq} className="sidechat-run-section" aria-label={`执行代次 run #${section.runSeq}`}>
              {(runs.length > 1 || section.runSeq > 1) && (
                <div className="sidechat-run-divider">
                  <span>run #{section.runSeq}</span>
                </div>
              )}
              {section.runSeq > 1 && section.instruction && (
                <div className="sidechat-resume-instruction">
                  <CornerDownRight size={12} />
                  <span>续跑指令：{section.instruction}</span>
                </div>
              )}
              {section.items.length === 0 && !detail?.loading && section.runSeq === task.runSeq && !terminal && (
                <p className="sidechat-waiting-stream">
                  {task.progress || '任务正在执行中，等待输出流…'}
                </p>
              )}
              <div className="sidechat-timeline">
                {section.items.map(item => {
                  if (item.kind === 'tool') {
                    return <SideChatToolItemView key={item.id} item={item} />;
                  }
                  if (item.kind === 'command') {
                    return <SideChatCommandItemView key={item.id} command={item.command} />;
                  }
                  if (item.kind === 'note') {
                    return (
                      <div key={item.id} className={`sidechat-note tone-${item.tone}`}>
                        {item.text}
                      </div>
                    );
                  }
                  return (
                    <div key={item.id} className="sidechat-assistant-entry">
                      {item.thinking && (
                        <details className="sidechat-thought">
                          <summary>
                            <span className="thought-label">思考</span>
                            <span className="thought-preview">{item.thinking}</span>
                            <ChevronDown size={12} className="thought-toggle" />
                          </summary>
                          <blockquote className="thought-body">{item.thinking}</blockquote>
                        </details>
                      )}
                      {item.text && (
                        <div className={`sidechat-assistant-text${item.streaming ? ' streaming' : ''}`}>
                          <Markdown source={item.text} />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
              {section.completedSummary && (
                <div className="sidechat-final-card">
                  <div className="sidechat-final-label">
                    {runs.length > 1 || section.runSeq > 1 ? `run #${section.runSeq} 完成摘要` : '完成摘要'}
                  </div>
                  <p>{section.completedSummary}</p>
                </div>
              )}
            </section>
          ))}

          {showFinalError && (
            <div className="sidechat-final-card error">
              <div className="sidechat-final-label">执行异常</div>
              <p>{task.error}</p>
            </div>
          )}

          {showFinalSummary && (
            <div className="sidechat-final-card summary">
              <div className="sidechat-final-label">执行结果摘要</div>
              <p>{task.summary}</p>
            </div>
          )}

          {task.artifacts.length > 0 && (
            <div className="sidechat-artifacts-section">
              <div className="sidechat-final-label">产出工件</div>
              <div className="async-task-artifacts">
                {task.artifacts.map(artifact => artifact.contentUrl ? (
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
            </div>
          )}
        </div>

        <footer className="sidechat-footer">
          {archived && (
            <div className="sidechat-archived-banner" role="status">
              <Archive size={13} />
              <span>当前会话已归档，取消归档后可续跑或发送指令</span>
            </div>
          )}

          {finishedFallback && (
            <div className="sidechat-fallback-banner" role="status">
              <div className="sidechat-fallback-copy">
                <AlertCircle size={13} />
                <span>{finishedFallback.message}（已保留输入内容，可直接续跑 run #{finishedFallback.nextRunSeq}）</span>
              </div>
            </div>
          )}

          {!isResumeMode ? (
            <form className="sidechat-composer" onSubmit={handleFooterSubmit}>
              <div className="sidechat-mode-row" role="group" aria-label="补充指令模式">
                <button
                  type="button"
                  className={`sidechat-mode-btn${mode === 'steer' ? ' active' : ''}`}
                  aria-pressed={mode === 'steer'}
                  disabled={archived || submittingCommand}
                  onClick={() => setMode('steer')}
                >
                  steer · 实时纠偏
                </button>
                <button
                  type="button"
                  className={`sidechat-mode-btn${mode === 'follow_up' ? ' active' : ''}`}
                  aria-pressed={mode === 'follow_up'}
                  disabled={archived || submittingCommand}
                  onClick={() => setMode('follow_up')}
                >
                  follow_up · 顺延补充
                </button>
              </div>
              <div className="sidechat-input-row">
                <label className="sr-only" htmlFor="sidechat-command-input">向子任务发送补充指令</label>
                <textarea
                  id="sidechat-command-input"
                  className="sidechat-textarea"
                  rows={2}
                  value={inputText}
                  disabled={archived || submittingCommand}
                  placeholder={archived
                    ? '当前会话已归档，取消归档后可续跑或发送指令'
                    : (mode === 'steer' ? '发送实时纠偏指令（将在当前步骤尽快切入）…' : '发送顺延补充指令（当前步骤完成后继续执行）…')}
                  onChange={event => setInputText(event.target.value)}
                  onKeyDown={event => {
                    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                      event.preventDefault();
                      if (archived) return;
                      void submitCommand();
                    }
                  }}
                />
                <Button variant="primary" size="sm" type="submit" disabled={archived || !inputText.trim() || submittingCommand}>
                  <Send size={12} />
                  <span>{submittingCommand ? '发送中…' : '发送'}</span>
                </Button>
              </div>
              {commandError && <p className="sidechat-composer-error" role="alert">{commandError}</p>}
            </form>
          ) : (
            <form className="sidechat-composer is-resume" onSubmit={handleFooterSubmit}>
              <div className="sidechat-resume-head">
                <RotateCw size={12} />
                <span>显式续跑（新建 run #{nextRunSeq}）</span>
              </div>
              <div className="sidechat-input-row">
                <label className="sr-only" htmlFor="sidechat-resume-input">输入续跑指令</label>
                <textarea
                  id="sidechat-resume-input"
                  className="sidechat-textarea"
                  rows={2}
                  value={inputText}
                  disabled={archived || submittingCommand}
                  placeholder={archived
                    ? '当前会话已归档，取消归档后可续跑或发送指令'
                    : `基于已有上下文发起 run #${nextRunSeq}，输入下一步目标或补充要求…`}
                  onChange={event => setInputText(event.target.value)}
                  onKeyDown={event => {
                    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                      event.preventDefault();
                      if (archived) return;
                      void submitResume();
                    }
                  }}
                />
                <Button variant="primary" size="sm" type="submit" disabled={archived || !inputText.trim() || submittingCommand}>
                  <RotateCw size={12} />
                  <span>{submittingCommand ? '续跑中…' : (finishedFallback ? '基于当前上下文续跑' : '续跑任务')}</span>
                </Button>
              </div>
              {commandError && <p className="sidechat-composer-error" role="alert">{commandError}</p>}
            </form>
          )}
        </footer>
      </aside>
      <Dialog.Root open={pendingReset !== null} onOpenChange={next => { if (!next) closeResetConfirm(); }}>
        <Dialog.Portal>
          <Dialog.Overlay className="modal-overlay" />
          <Dialog.Content className="modal-content" aria-describedby="sidechat-reset-fence-desc">
            <Dialog.Title>
              {pendingReset ? `安全复位${EXCLUSIVE_RESOURCE_LABELS[pendingReset.resource]}资源？` : '安全复位资源'}
            </Dialog.Title>
            <Dialog.Description id="sidechat-reset-fence-desc">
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
    </div>
  );
}

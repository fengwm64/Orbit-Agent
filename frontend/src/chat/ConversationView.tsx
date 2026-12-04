import { ConversationFiles } from './ConversationFiles';
import type { AsyncTaskSummary, ConversationFile } from '../app/types';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, Check, ChevronDown, ChevronRight, Copy, Layers, Pencil } from 'lucide-react';
import {
  buildReplyBlocks,
  duration,
  formatCost,
  formatElapsed,
  type Projection,
  type ReplyBlock,
  type TaskReply,
  type ToolCall,
} from './projection';
import type { WebSourceLookup } from './citations';
import { Markdown } from './Markdown.tsx';
import { ToolRowView } from './ToolRow';
import { OrbitMark } from '../components/Brand';
import { IconButton } from '../components/Button';
import { EnvironmentBubble } from '../environment/EnvironmentBubble';
import type { ControllableEnvironment, EnvironmentControlSnapshot } from '../environment/types';
import { useScrollFollow } from './useScrollFollow';

const pad2 = (value: number) => String(value).padStart(2, '0');

/** 消息上方居中时间戳：默认显示时分（HH:MM），点击切换显示完整日期与时间（YYYY-MM-DD HH:MM）。 */
function MessageTimestamp({ timestamp }: { timestamp: string }) {
  const [showDate, setShowDate] = useState(false);
  const parsed = Date.parse(timestamp);
  if (!Number.isFinite(parsed)) return null;
  const date = new Date(parsed);
  const hm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  const full = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${hm}`;
  return <div className="message-time-row">
    <button
      type="button"
      className="message-time"
      aria-pressed={showDate}
      title={showDate ? '点击仅显示时分' : '点击显示日期和时间'}
      onClick={() => setShowDate(value => !value)}
    >
      <time dateTime={timestamp}>{showDate ? full : hm}</time>
    </button>
  </div>;
}

/** 回复级指标：任务进行中每秒刷新耗时，用量为该任务全部模型响应的累计值。 */
function ReplyMetrics({ reply }: { reply: TaskReply }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (reply.state !== 'running') return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [reply.state]);
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
  let samples = 0, costSamples = 0;
  for (const segment of reply.segments) if (segment.type === 'message' && segment.message.usage) {
    samples++;
    const record = segment.message.usage;
    usage.input += Number(record.input) || 0; usage.output += Number(record.output) || 0;
    usage.cacheRead += Number(record.cacheRead) || 0; usage.cacheWrite += Number(record.cacheWrite) || 0;
    const cost = record.cost;
    if (cost && typeof cost === 'object') {
      costSamples++;
      usage.cost += Number((cost as Record<string, unknown>).total) || 0;
    }
  }
  const running = reply.state === 'running';
  return <span className="reply-metrics" title="任务累计用量与花费（进行中每秒刷新）；Input 包含缓存写入与读取；花费为 SDK 估算，以账单为准">
    <span>{running ? `进行中 ${formatElapsed(Math.max(0, now - Date.parse(reply.timestamp)))}` : duration(reply.durationMs)}</span>
    {samples > 0 && <><span>Input {(usage.input + usage.cacheRead + usage.cacheWrite).toLocaleString()}</span><span>Cache {usage.cacheRead.toLocaleString()}</span><span>Output {usage.output.toLocaleString()}</span><span title={costSamples ? 'SDK 估算花费，fast 请求按 2x 校正，以账单为准' : '旧会话未记录花费'}>{formatCost(costSamples ? usage.cost : undefined)}</span></>}
  </span>;
}

function UserMessage({ conversationId, attachments, text: value, timestamp, editingEnabled, onEdit }: {
  conversationId: string; attachments?: ConversationFile[]; text: string; timestamp: string; editingEnabled: boolean; onEdit(): void;
}) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try { await navigator.clipboard.writeText(value); setCopied(true); setTimeout(() => setCopied(false), 1600); }
    catch { setCopied(false); }
  };
  return <article className="chat-message user-message">
    <MessageTimestamp timestamp={timestamp} />
    <div className="message-heading"><span>你</span></div>
    {!!attachments?.length && <div className="user-attachments"><ConversationFiles id={conversationId} files={attachments} /></div>}
    {value && <div className="user-bubble">{value}</div>}
    <div className="message-actions" data-active={copied ? '' : undefined}>
      {copied && <span className="copy-feedback"><Check size={12} />已复制</span>}
      {value && <IconButton label="复制这条消息" onClick={() => void copy()}>{copied ? <Check size={14} /> : <Copy size={14} />}</IconButton>}
      {editingEnabled && <IconButton label="修改并从此处重新生成" onClick={onEdit}><Pencil size={14} /></IconButton>}
    </div>
  </article>;
}

/** 执行过程块内的模型思考摘要：默认折叠，点击展开原文。 */
function ProcessThought({ text }: { text: string }) {
  return <div className="process-message">
    <details className="process-thought">
      <summary>
        <OrbitMark size={11} />
        <span className="thought-label">思考</span>
        <span className="thought-sep">·</span>
        <span className="thought-preview">{text}</span>
        <ChevronDown size={12} className="thought-toggle" aria-hidden="true" />
      </summary>
      <blockquote className="process-text process-raw thought-body">{text}</blockquote>
    </details>
  </div>;
}

type ProcessBlock = Extract<ReplyBlock, { kind: 'process' }>;

function TaskProcessBlock({
  block,
  replyState,
  isLatestProcess,
  isLastBlock,
  onOpenCall,
}: {
  block: ProcessBlock;
  replyState: TaskReply['state'];
  isLatestProcess: boolean;
  isLastBlock: boolean;
  onOpenCall(card: ToolCall): void;
}) {
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const open = manualOpen ?? isLatestProcess;
  const [stepsMax, setStepsMax] = useState<number>();
  const [stepsOverflow, setStepsOverflow] = useState(false);
  const [resizeTick, setResizeTick] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  useEffect(() => {
    const onResize = () => setResizeTick(value => value + 1);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // 活跃执行过程块自然向下生长；仅在触达会话底部（输入框上方）时封顶并转为内部滚动。
  useLayoutEffect(() => {
    const node = listRef.current;
    if (!node || !open || !isLatestProcess) { setStepsMax(undefined); return; }
    const viewport = node.closest('.conversation');
    if (!viewport) return;
    const viewportRect = viewport.getBoundingClientRect();
    const nodeRect = node.getBoundingClientRect();
    const availableToBottom = Math.round(viewportRect.bottom - nodeRect.top - 24);
    setStepsMax(Math.max(180, Math.min(440, availableToBottom)));
  }, [open, isLatestProcess, block.items.length, resizeTick]);

  // 仅当步骤区真的溢出时隔离滚动链接：内容未溢出时滚轮正常冒泡到外层会话。
  useLayoutEffect(() => {
    const node = listRef.current;
    if (!node || !open) { setStepsOverflow(false); return; }
    const measure = () => setStepsOverflow(node.scrollHeight > node.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    if (node.firstElementChild) observer.observe(node.firstElementChild);
    return () => observer.disconnect();
  }, [open, stepsMax, block.items.length, resizeTick]);

  useEffect(() => {
    if (!isLatestProcess || !open || !stick.current) return;
    const node = listRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  });

  const toolItems = block.items.filter(item => item.kind === 'tool');
  const errorCount = toolItems.filter(item => item.card.status === 'error').length;
  const summaryCount = toolItems.length > 0
    ? `${toolItems.length} 次工具调用${errorCount ? ` · ${errorCount} 次错误` : ''}`
    : `${block.items.length} 段思考`;

  const statusKey = isLatestProcess
    ? 'running'
    : !isLastBlock || replyState === 'completed'
      ? 'completed'
      : replyState;
  const statusLabel = statusKey === 'running' ? '执行中'
    : statusKey === 'completed' ? '已结束'
    : statusKey === 'cancelled' ? '已停止'
    : statusKey === 'interrupted' ? '已中断'
    : '未完成';

  return <details className="execution-process" open={open}>
    <summary onClick={event => { event.preventDefault(); setManualOpen(!open); }}>
      <ChevronRight size={15} />
      <strong>执行过程</strong>
      <span>{summaryCount}</span>
      <span className={`process-status ${statusKey}`}>{statusLabel}</span>
    </summary>
    <div
      className={`execution-steps${stepsOverflow ? ' is-capped' : ''}`}
      ref={listRef}
      style={stepsMax === undefined ? undefined : { maxHeight: stepsMax }}
      onScroll={event => {
        const node = event.currentTarget;
        stick.current = node.scrollHeight - node.scrollTop - node.clientHeight < 24;
      }}
    >
      <div className="execution-steps-inner">
        {block.items.map(item => item.kind === 'tool'
          ? <ToolRowView key={item.id} card={item.card} onOpen={onOpenCall} />
          : <ProcessThought key={item.id} text={item.text} />)}
      </div>
    </div>
  </details>;
}

function AssistantReply({
  conversationId,
  reply,
  sources,
  environmentControl,
  previewingEnv,
  onOpenCall,
  onOpenEnvironment,
  asyncTasks,
  onOpenAsyncTask,
}: {
  conversationId: string;
  reply: TaskReply;
  sources?: WebSourceLookup;
  environmentControl?: EnvironmentControlSnapshot;
  previewingEnv?: ControllableEnvironment;
  onOpenCall(card: ToolCall): void;
  onOpenEnvironment?: (env: ControllableEnvironment) => void;
  asyncTasks: ReadonlyMap<string, AsyncTaskSummary>;
  onOpenAsyncTask?(taskId: string): void;
}) {
  const blocks = buildReplyBlocks(reply);
  const lastBlock = blocks[blocks.length - 1];
  const lastTextBlock = blocks.findLast(block => block.kind === 'text');
  const taskReferences = reply.subagentIds?.flatMap(taskId => {
    const task = asyncTasks.get(taskId);
    return task ? [{ taskId, title: task.title || task.instruction }] : [];
  });
  const hasStreamingText = blocks.some(block => block.kind === 'text' && block.message.streaming);
  const hasRunningTool = blocks.some(
    block => block.kind === 'process' && block.items.some(
      item => item.kind === 'tool' && (item.card.status === 'running' || item.card.status === 'waiting'),
    ),
  );

  return <article className={`chat-message assistant-reply ${reply.state}`}>
    <MessageTimestamp timestamp={reply.timestamp} />
    <div className="message-heading">
      <OrbitMark size={22} thinking={reply.state === 'running'} />
      <strong>Orbit</strong>
      <span className="agent-badge">AGENT</span>
      {reply.wake?.kind === 'subagent_report_wake' && (
        <span className="reply-wake-badge" title={reply.wake.summary || reply.wake.title}>
          <Layers size={11} />
          <span>{reply.wake.title}</span>
        </span>
      )}
      <ReplyMetrics reply={reply} />
    </div>
    <div className="assistant-content">
      {blocks.map(block => {
        if (block.kind === 'text') {
          return <div className="reply-answer" key={block.id}>
            <div className={block.message.streaming ? 'assistant-message streaming' : 'assistant-message'}>
              <Markdown source={block.message.text} sources={sources}
                tasks={block === lastTextBlock ? taskReferences : undefined} onOpenTask={onOpenAsyncTask} />
            </div>
          </div>;
        }
        const isLastBlock = block === lastBlock;
        const isLatestProcess = reply.state === 'running' && isLastBlock;
        return <TaskProcessBlock
          key={block.id}
          block={block}
          replyState={reply.state}
          isLatestProcess={isLatestProcess}
          isLastBlock={isLastBlock}
          onOpenCall={onOpenCall}
        />;
      })}
      {!lastTextBlock && !!taskReferences?.length && <Markdown source="" tasks={taskReferences} onOpenTask={onOpenAsyncTask} />}
      {reply.state === 'running' && !hasStreamingText && !hasRunningTool && <div className="thinking-row"><span /><span /><span />正在规划下一步</div>}
      {!!reply.deliveredArtifacts?.length && <ConversationFiles id={conversationId} files={reply.deliveredArtifacts} delivered />}
      {!!reply.environments?.length && (
        <div className="env-bubble-row">
          {reply.environments.map(summary => (
            <EnvironmentBubble
              key={summary.environment}
              conversationId={conversationId}
              summary={summary}
              isControlling={environmentControl?.[summary.environment]?.owner === 'user'}
              isPreviewing={previewingEnv === summary.environment}
              onOpen={env => onOpenEnvironment?.(env)}
            />
          ))}
        </div>
      )}
    </div>
  </article>;
}

export function ConversationView({
  conversationId,
  projection,
  editingEnabled,
  environmentControl,
  previewingEnv,
  onEdit,
  onOpenCall,
  onOpenEnvironment,
  asyncTasks,
  onOpenAsyncTask,
}: {
  conversationId: string;
  projection: Projection;
  editingEnabled: boolean;
  environmentControl?: EnvironmentControlSnapshot;
  previewingEnv?: ControllableEnvironment;
  onEdit(message: { text: string; taskId: string; attachments?: ConversationFile[] }): void;
  onOpenCall(card: ToolCall): void;
  onOpenEnvironment?: (env: ControllableEnvironment) => void;
  asyncTasks?: readonly AsyncTaskSummary[];
  onOpenAsyncTask?(taskId: string): void;
}) {
  const scroll = useScrollFollow(conversationId);
  const tasksById = useMemo(() => new Map(asyncTasks?.map(task => [task.taskId, task])), [asyncTasks]);
  return <div className="message-stream">
    <div className="conversation" ref={scroll.viewport} role="log" aria-label="会话消息">
      <div className="conversation-content" ref={scroll.content}>
        {projection.items.map(item => item.type === 'user'
          ? <UserMessage key={conversationId + item.key} conversationId={conversationId} attachments={item.attachments} text={item.text} timestamp={item.timestamp} editingEnabled={editingEnabled}
            onEdit={() => onEdit({ text: item.text, taskId: item.taskId, attachments: item.attachments })} />
          : <AssistantReply
            key={conversationId + item.reply.taskId}
            conversationId={conversationId}
            reply={item.reply}
            sources={projection.webSources}
            environmentControl={environmentControl}
            previewingEnv={previewingEnv}
            onOpenCall={onOpenCall}
            onOpenEnvironment={onOpenEnvironment}
            asyncTasks={tasksById}
            onOpenAsyncTask={onOpenAsyncTask}
          />)}
      </div>
    </div>
    <button ref={scroll.jump} className="jump-latest" hidden onClick={scroll.reset}><ArrowDown size={14} />回到最新消息</button>
  </div>;
}

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUpRight, Check, ChevronDown, ChevronRight, Copy, MessageSquareText, Pencil, Sparkles } from 'lucide-react';
import type { ReplyMessage, ToolCall } from './projection';
import type { WebSourceLookup } from './citations';
import { Markdown } from './Markdown.tsx';
import { duration, formatCost, formatElapsed, type Projection, type TaskReply } from './projection';
import { ToolRowView } from './ToolRow';
import { OrbitMark } from '../components/Brand';
import { IconButton } from '../components/Button';
import { useScrollFollow } from './useScrollFollow';
import { useMedia } from '../layout/WorkspaceLayout';

const time = (timestamp: string) => new Date(timestamp).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });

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
function UserMessage({ text: value, timestamp, editingEnabled, onEdit }: {
  text: string; timestamp: string; editingEnabled: boolean; onEdit(): void;
}) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try { await navigator.clipboard.writeText(value); setCopied(true); setTimeout(() => setCopied(false), 1600); }
    catch { setCopied(false); }
  };
  return <article className="chat-message user-message">
    <div className="message-heading"><span>你</span><time>{time(timestamp)}</time></div>
    <div className="user-bubble">{value}</div>
    <div className="message-actions">
      {copied && <span className="copy-feedback"><Check size={12} />已复制</span>}
      <IconButton label="复制这条消息" onClick={() => void copy()}>{copied ? <Check size={14} /> : <Copy size={14} />}</IconButton>
      {editingEnabled && <IconButton label="修改并从此处重新生成" onClick={onEdit}><Pencil size={14} /></IconButton>}
    </div>
  </article>;
}
/** 执行流中的历史模型输出：工具调用间隙的思考与文字，按事件顺序插在工具行之间。 */
function ProcessMessage({ message, sources }: { message: ReplyMessage; sources?: WebSourceLookup }) {
  return <div className="process-message">
    {message.thinking && <details className="process-thought">
      <summary>
        <OrbitMark size={11} />
        <span className="thought-label">思考</span>
        <span className="thought-sep">·</span>
        <span className="thought-preview">{message.thinking}</span>
        <ChevronDown size={12} className="thought-toggle" aria-hidden="true" />
      </summary>
      <blockquote className="process-text process-raw thought-body">{message.thinking}</blockquote>
    </details>}
    {message.text && <div className="process-body">
      <MessageSquareText size={13} className="process-body-icon" aria-hidden="true" />
      <div className="process-text process-answer"><Markdown source={message.text} sources={sources} /></div>
    </div>}
  </div>;
}
function TaskProcess({ reply, sources, onOpenCall }: {
  reply: TaskReply; sources?: WebSourceLookup; onOpenCall(card: ToolCall): void;
}) {
  const mobile = useMedia('(max-width: 759px)');
  // 默认展开：completed 不展开；移动端已取消的任务折叠（小屏执行行占满首屏），桌面保持展开。
  const [open, setOpen] = useState(reply.state !== 'completed' && !(mobile && reply.state === 'cancelled'));
  const [stepsMax, setStepsMax] = useState<number>();
  const [stepsOverflow, setStepsOverflow] = useState(false);
  const [resizeTick, setResizeTick] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const steps = reply.segments.filter(segment => segment.type === 'tool');
  useEffect(() => setOpen(reply.state !== 'completed' && !(mobile && reply.state === 'cancelled')), [reply.state, mobile]);
  useEffect(() => {
    const onResize = () => setResizeTick(value => value + 1);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  // 步骤窗上界（仅任务进行中）：按步骤区在内容流中的位置量到会话视口底部，即任务列表底部到输入框
  // 之间的真实空间；与滚动位置无关（两矩形随滚动同移），测量稳定。120px 留给底部回答区。
  // 任务结束后不限高、不拉伸，步骤自然展开、回答紧随其后，避免步骤窗下方出现大片空白。
  useLayoutEffect(() => {
    const node = listRef.current;
    if (!node || !open || reply.state !== 'running') { setStepsMax(undefined); return; }
    const content = node.closest('.conversation-content');
    const viewport = node.closest('.conversation');
    if (!content || !viewport) return;
    const top = node.getBoundingClientRect().top - content.getBoundingClientRect().top;
    setStepsMax(Math.max(Math.round(viewport.clientHeight - top - 120), 140));
  }, [open, reply.state, steps.length, resizeTick]);
  // 仅当步骤区真的溢出时隔离滚动链接：内容未溢出时若带 contain，滚轮无法冒泡到外层会话。
  useLayoutEffect(() => {
    const node = listRef.current;
    if (!node) { setStepsOverflow(false); return; }
    const measure = () => setStepsOverflow(node.scrollHeight > node.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    // 限高容器自身盒尺寸不变，内容增减（如思考行展开/折叠）不会触发它的 RO；须同时观察内容层。
    if (node.firstElementChild) observer.observe(node.firstElementChild);
    return () => observer.disconnect();
  }, [open, stepsMax, steps.length, resizeTick]);
  // 任务进行中把步骤区固定在底部；步骤区有界自滚，不推挤整个会话。
  useEffect(() => {
    if (reply.state !== 'running' || !open || !stick.current) return;
    const node = listRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  });
  if (!steps.length) return null;
  const tools = steps.filter(segment => segment.type === 'tool').length;
  // 按事件顺序渲染工具与历史模型输出：stopReason=toolUse 的消息已归档，插入调用间隙；
  // 未归档消息（正在流式或最终回答）留在下方回答区，不在执行流重复。
  const render = reply.segments.map(segment => segment.type === 'tool'
    ? <ToolRowView key={segment.tool.key} card={segment.tool} onOpen={onOpenCall} />
    : segment.message.archived && (segment.message.text || segment.message.thinking)
      ? <ProcessMessage key={segment.message.key} message={segment.message} sources={sources} />
      : null);
  return <details className="execution-process" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><ChevronRight size={15} /><strong>执行过程</strong><span>{tools ? `${tools} 次工具调用` : `${steps.length} 个步骤`}{reply.toolErrors ? ` · ${reply.toolErrors} 次错误` : ''}</span>
      <span className={`process-status ${reply.state}`}>{reply.state === 'running' ? '执行中' : reply.state === 'completed' ? '已结束' : reply.state === 'cancelled' ? '已停止' : reply.state === 'interrupted' ? '已中断' : '未完成'}</span>
    </summary>
    <div className={`execution-steps${stepsOverflow ? ' is-capped' : ''}`} ref={listRef} style={stepsMax === undefined ? undefined : { maxHeight: stepsMax }} onScroll={event => {
      const node = event.currentTarget;
      stick.current = node.scrollHeight - node.scrollTop - node.clientHeight < 24;
    }}><div className="execution-steps-inner">{render}</div></div>
  </details>;
}
function AssistantReply({ reply, sources, onOpenCall }: {
  reply: TaskReply; sources?: WebSourceLookup; onOpenCall(card: ToolCall): void;
}) {
  const answers = reply.segments.filter(segment => segment.type === 'message' && !segment.message.archived);
  return <article className={`chat-message assistant-reply ${reply.state}`}>
    <div className="message-heading"><OrbitMark size={22} thinking={reply.state === 'running'} /><strong>Orbit</strong><span className="agent-badge">AGENT</span><time>{time(reply.timestamp)}</time><ReplyMetrics reply={reply} /></div>
    <div className="assistant-content">
      <TaskProcess reply={reply} sources={sources} onOpenCall={onOpenCall} />
      <div className="reply-answer">{answers.map(segment => segment.type === 'message' &&
        <div className={segment.message.streaming ? 'assistant-message streaming' : 'assistant-message'} key={segment.message.key}><Markdown source={segment.message.text} sources={sources} /></div>)}</div>
      {reply.state === 'running' && !answers.length && <div className="thinking-row"><span /><span /><span />正在规划下一步</div>}
      {reply.note && <div className={`run-note ${reply.state}`}>{reply.note}</div>}
    </div>
  </article>;
}
function Welcome({ onPrompt }: { onPrompt(prompt: string): void }) {
  const suggestions = [
    ['看看手机现在在哪里', '观察手机当前界面，告诉我现在在哪个 App，以及有哪些可用的操作。'],
    ['了解当前页面', '观察当前手机界面，说明有哪些可点击的控件；先不要操作。'],
    ['查看可用应用', '列出手机上当前可启动的应用，先不要打开任何应用。'],
  ];
  return <div className="welcome">
    <div className="welcome-mark"><Sparkles size={25} strokeWidth={1.5} /></div>
    <div className="welcome-kicker">YOUR PERSONAL AGENT</div>
    <h2>今天想完成什么？</h2>
    <p>描述一个手机任务，Orbit 会观察、规划并执行。<br />你可以在这里跟进每一步，也在右侧看见它的发生。</p>
    <div className="suggestions">{suggestions.map(([label, prompt]) => <button key={label} onClick={() => onPrompt(prompt)}>{label}<ArrowUpRight size={14} /></button>)}</div>
  </div>;
}

export function ConversationView({ conversationId, projection, editingEnabled, onPrompt, onEdit, onOpenCall }: {
  conversationId: string; projection: Projection; editingEnabled: boolean; onPrompt(prompt: string): void;
  onEdit(message: { text: string; taskId: string }): void;
  onOpenCall(card: ToolCall): void;
}) {
  const scroll = useScrollFollow(conversationId);
  return <div className="conversation-area">
    <div className="conversation" ref={scroll.viewport} role="log" aria-label="会话消息">
      <div className="conversation-content" ref={scroll.content}>
        {!projection.items.length ? <Welcome onPrompt={onPrompt} /> : projection.items.map(item => item.type === 'user'
          ? <UserMessage key={item.key} text={item.text} timestamp={item.timestamp} editingEnabled={editingEnabled}
            onEdit={() => onEdit({ text: item.text, taskId: item.taskId })} />
          : <AssistantReply key={item.reply.taskId} reply={item.reply} sources={projection.webSources} onOpenCall={onOpenCall} />)}
      </div>
    </div>
    <button ref={scroll.jump} className="jump-latest" hidden onClick={scroll.reset}><ArrowDown size={14} />回到最新消息</button>
  </div>;
}

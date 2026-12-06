import type { WaterfallGroup, WaterfallItem, WaterfallMarker } from 'react-waterfall-timeline';
import type { WorkspaceEvent } from '../app/types';
import { describeArgs, toolLabels, type ConversationItem, type TaskReply, type ToolCall } from './projection';

/** 模型输出的内容块；type 之外的字段按块类型保留，不丢弃。 */
export interface ContentBlock {
  type: string;
  text?: string;
  thinking?: string;
  redacted?: boolean;
  id?: string;
  name?: string;
  arguments?: Record<string, unknown>;
  argumentsError?: string;
  textSignature?: string;
  thinkingSignature?: string;
  thoughtSignature?: string;
  [key: string]: unknown;
}

type Quantiles = { p50: number; p95: number; p99: number };

/** 会话级计时统计：本任务内所有模型请求的首 token 延迟与两项速度分位数。 */
export interface SessionTiming {
  count: number;
  ttft: Quantiles;
  prefillThroughput: Quantiles;
  genThroughput: Quantiles;
}

/** 线性插值分位数（type-7）；samples 需非空且已为有限数。 */
function percentile(samples: number[], p: number): number {
  if (samples.length === 1) return samples[0];
  const sorted = [...samples].sort((a, b) => a - b);
  const index = (sorted.length - 1) * p;
  const lo = Math.floor(index), hi = Math.ceil(index);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (index - lo);
}

/** 上下文投影决策摘要（与后端 model_input.projection.decision 对齐）。 */
export interface ProjectionDecision {
  mode: 'none' | 'tail_phone' | 'watermark_sweep' | 'steady';
  triggered: boolean;
  reason?: string;
  imageWatermarkBefore: number;
  domWatermarkBefore: number;
  bashWatermarkBefore?: number;
  tailPrunedCount: number;
  reclaimedImages: number;
  reclaimedSnapshots: number;
  reclaimedBashOutputs?: number;
  reclaimedEstimatedTokens: number;
  estimatedContextTokens: number;
  contextBudgetTokens: number;
  maxUnprunedImages: number;
  cacheRatio: number;
}

/** 连续请求之间的编码前缀稳定性摘要（对应 model_input.prefixComparison）。 */
export interface PrefixComparisonSummary {
  staticMatches: boolean;
  unchangedItems: number;
  previousItems: number;
  currentItems: number;
  firstChangedItem: number | null;
}

/** 详情数据：工具调用复用投影卡片；模型请求存用量与完整输出；user/harness 为瞬时行。 */
export interface TraceEntry {
  /** 稳定标识（即 entries 的 key），用于把选中条目序列化到 URL 并在刷新后还原。 */
  id: string;
  kind: 'tool' | 'model' | 'user' | 'harness';
  card?: ToolCall;
  model?: { requestId?: string; name: string; no: number; round?: number; durationMs?: number; stopReason?: string; errorMessage?: string; usage?: Record<string, unknown>;
    cumulativeUsage?: Record<string, number>;
    text?: string; thinking?: string; content?: ContentBlock[]; tools?: ToolCall[];
    ttftMs?: number; generationMs?: number;
    prefillThroughput?: number; genThroughput?: number; sessionTiming?: SessionTiming;
    /** 本次请求发送前的上下文投影裁剪（无变化或缺诊断时不携带）。 */
    projection?: {
      textBytesBefore: number; textBytesAfter: number;
      imagesBefore: number; imagesAfter: number;
      decision?: ProjectionDecision;
    };
    /** 完整保存模型输入时的投影决策摘要（包含未裁剪轮次），供诊断与契约消费。 */
    projectionDecision?: ProjectionDecision;
    /** 相对上一条模型请求的前缀稳定性诊断。 */
    prefixComparison?: PrefixComparisonSummary };
  text?: string;
  label?: string;
  note?: string;
  /** harness 注入类型标识（对应 backend harness_context.kind）。 */
  harnessKind?: string;
  /** harness 注入的关联元数据（backend harness_context 事件的 meta 字段）。 */
  meta?: unknown;
  at?: number;
  offset?: number;
}

export interface TraceModel {
  items: WaterfallItem[];
  markers: WaterfallMarker[];
  /** 每轮分组的标题（左上角小徽章），按轮次顺序排列。 */
  groups?: WaterfallGroup[];
  /** item.id → 详情数据；瀑布条目与消息流工具行点击共用。 */
  entries: Map<string, TraceEntry>;
  origin: number;
  totalMs: number;
  counts: { requests: number; tools: number; errors: number };
}

/** 行首胶囊：标记条目类型（用户/助手/工具/Harness）。 */
export const TRACE_PILLS: Record<TraceEntry['kind'], string> = {
  user: '用户', model: '助手', tool: '工具', harness: 'Harness',
};

/** hex 常量：库以内联样式上色，CSS var() 兼容性不做假设。 */
const COLORS = {
  model: '#818cf8',
  running: '#6366f1', done: '#10b981', error: '#ef4444', interrupted: '#94a3b8',
  state: '#94a3b8', human: '#a855f7', user: '#10b981',
};

/** 生成速度物理上限（tok/s）：超过即判定计时被 delta flush 污染，回退到 durationMs 分母。 */
const MAX_GEN_TOKENS_PER_SEC = 500;

const toolColor = (card: ToolCall) => {
  if (card.status === 'error') return COLORS.error;
  if (card.status === 'interrupted') return COLORS.interrupted;
  if (card.status === 'done') return card.tool === 'ask_human' ? COLORS.human : (card.tool === 'task_plan' || card.tool === 'task_progress') ? COLORS.state : COLORS.done;
  return card.tool === 'ask_human' ? COLORS.human : COLORS.running;
};

const parseOr = (timestamp: string, fallback: number) => {
  const value = Date.parse(timestamp);
  return Number.isFinite(value) ? value : fallback;
};

const excerpt = (text: string, limit = 64) => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
};

const toolItemName = (card: ToolCall) => {
  const input = describeArgs(card.tool, card.args);
  const output = card.modelOutput?.text ? ` → ${excerpt(card.modelOutput.text.replace(/\s+/g, ' '), 40)}` : '';
  return excerpt(`${card.tool} · ${input}${output}`, 96);
};


const VALID_PROJECTION_MODES = new Set(['none', 'tail_phone', 'watermark_sweep', 'steady']);

function parseProjectionDecision(raw: unknown): ProjectionDecision | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.mode !== 'string' || !VALID_PROJECTION_MODES.has(obj.mode) || typeof obj.triggered !== 'boolean') {
    return undefined;
  }
  return {
    mode: obj.mode as ProjectionDecision['mode'],
    triggered: obj.triggered,
    ...(typeof obj.reason === 'string' ? { reason: obj.reason } : {}),
    imageWatermarkBefore: Number(obj.imageWatermarkBefore) || 0,
    domWatermarkBefore: Number(obj.domWatermarkBefore) || 0,
    ...(obj.bashWatermarkBefore !== undefined ? { bashWatermarkBefore: Number(obj.bashWatermarkBefore) || 0 } : {}),
    tailPrunedCount: Number(obj.tailPrunedCount) || 0,
    reclaimedImages: Number(obj.reclaimedImages) || 0,
    reclaimedSnapshots: Number(obj.reclaimedSnapshots) || 0,
    ...(obj.reclaimedBashOutputs !== undefined ? { reclaimedBashOutputs: Number(obj.reclaimedBashOutputs) || 0 } : {}),
    reclaimedEstimatedTokens: Number(obj.reclaimedEstimatedTokens) || 0,
    estimatedContextTokens: Number(obj.estimatedContextTokens) || 0,
    contextBudgetTokens: Number(obj.contextBudgetTokens) || 0,
    maxUnprunedImages: Number(obj.maxUnprunedImages) || 0,
    cacheRatio: Number(obj.cacheRatio) || 0,
  };
}

function parsePrefixComparison(raw: unknown): PrefixComparisonSummary | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.previousItems !== 'number' || typeof obj.unchangedItems !== 'number') return undefined;
  return {
    staticMatches: Boolean(obj.staticMatches),
    unchangedItems: obj.unchangedItems,
    previousItems: obj.previousItems,
    currentItems: Number(obj.currentItems) || 0,
    firstChangedItem: typeof obj.firstChangedItem === 'number' ? obj.firstChangedItem : null,
  };
}

/** 条目是否代表失败（工具错误或模型请求失败），供时间线行标记与侧栏复用。 */
export function isTraceEntryError(entry?: TraceEntry): boolean {
  if (!entry) return false;
  if (entry.kind === 'tool') return entry.card?.status === 'error';
  if (entry.kind === 'model') return entry.model?.stopReason === 'error' || Boolean(entry.model?.errorMessage);
  return false;
}

/** 组装最近一次任务的瀑布数据：工具 span 来自投影卡片，模型 span 由 model_request→model_input_usage 顺序配对，
    用户消息与任务边界为瞬时行（零宽 bar，靠行标签展示）。 */
export function buildTrace(events: WorkspaceEvent[], reply: TaskReply, userTs?: string): TraceModel {
  const origin = Date.parse(userTs ?? reply.timestamp);
  const entries = new Map<string, TraceEntry>();
  let maxEnd = 0;

  const addItem = (id: string, name: string, kind: TraceEntry['kind'], start: number, color: string,
    entry: Omit<TraceEntry, 'id' | 'kind' | 'at' | 'offset'>) => {
    entries.set(id, { ...entry, id, kind, at: start + origin, offset: start });
    items.push({ id, name, startTime: start, endTime: start, color });
  };
  const items: WaterfallItem[] = [];

  for (const segment of reply.segments) {
    if (segment.type !== 'tool') continue;
    const card = segment.tool;
    const start = Math.max(0, parseOr(card.startedAt, origin) - origin);
    const active = card.status === 'running' || card.status === 'waiting';
    const end = card.durationMs !== undefined ? start + card.durationMs : active ? undefined : start;
    if (end !== undefined) maxEnd = Math.max(maxEnd, end);
    items.push({ id: card.key, name: toolItemName(card), startTime: start, endTime: end, color: toolColor(card) });
    entries.set(card.key, { id: card.key, kind: 'tool', card, at: start + origin, offset: start });
  }

  interface OpenRequest { no: number; start: number; requestId?: string; name: string; openIndex: number;
    projection?: NonNullable<TraceEntry['model']>['projection'];
    projectionDecision?: NonNullable<TraceEntry['model']>['projectionDecision'];
    prefixComparison?: PrefixComparisonSummary }
  /** 请求开启后紧随的 model_input 事件携带上下文投影摘要与前缀稳定性诊断；
      扫描到下一个 model_request 为止，projection 仅在确实裁剪或触发水位线策略时携带。 */
  const modelInputAfter = (from: number): {
    projection?: OpenRequest['projection'];
    projectionDecision?: OpenRequest['projectionDecision'];
    prefixComparison?: PrefixComparisonSummary;
  } => {
    for (let index = from + 1; index < events.length; index++) {
      const next = events[index];
      if (next.taskId !== undefined && next.taskId !== reply.taskId) continue;
      if (next.event === 'model_request') return {};
      if (next.event !== 'model_input') continue;
      const rawProjection = next.projection as
        | { original?: { textBytes?: unknown; images?: unknown[] }; projected?: { textBytes?: unknown; images?: unknown[] }; decision?: unknown }
        | undefined;
      const decision = parseProjectionDecision(rawProjection?.decision);
      const before = rawProjection?.original, after = rawProjection?.projected;
      let projection: OpenRequest['projection'];
      if (before && after) {
        const textBytesBefore = Number(before.textBytes) || 0, textBytesAfter = Number(after.textBytes) || 0;
        const imagesBefore = Array.isArray(before.images) ? before.images.length : 0;
        const imagesAfter = Array.isArray(after.images) ? after.images.length : 0;
        if (textBytesBefore !== textBytesAfter || imagesBefore !== imagesAfter || Boolean(decision?.triggered)) {
          projection = {
            textBytesBefore, textBytesAfter, imagesBefore, imagesAfter,
            ...(decision ? { decision } : {}),
          };
        }
      }
      const prefixComparison = parsePrefixComparison(next.prefixComparison);
      return {
        ...(projection ? { projection } : {}),
        ...(decision ? { projectionDecision: decision } : {}),
        ...(prefixComparison ? { prefixComparison } : {}),
      };
    }
    return {};
  };
  const open: OpenRequest[] = [];
  /** 助手消息按事件序号配对：取「请求开启之后」的首条未消费消息，天然规避同任务回卷留下的陈旧事件。
      先预扫描全部消息再配对——后端对 message_end 的两个订阅里 observeUsage 先于 writeSessionEvent，
      model_input_usage 总在 assistant_message 之前落盘，若边走边收集会永远配不到当前请求的回答。 */
  const assistantMsgs: { index: number; model?: string; text: string; thinking: string; content: ContentBlock[]; stopReason?: string; errorMessage?: string }[] = [];
  events.forEach((event, index) => {
    if (event.taskId !== reply.taskId || event.event !== 'assistant_message') return;
    assistantMsgs.push({ index,
      model: typeof event.model === 'string' ? event.model : undefined,
      text: typeof event.text === 'string' ? event.text : '',
      thinking: typeof event.thinking === 'string' ? event.thinking : '',
      content: Array.isArray(event.content) ? event.content as ContentBlock[] : [],
      stopReason: typeof event.stopReason === 'string' ? event.stopReason : undefined,
      errorMessage: typeof event.errorMessage === 'string' ? event.errorMessage : undefined });
  });
  /** 每个请求的流式 delta 绝对时间，用于算首 token 延迟与生成时长。 */
  const deltas: { index: number; at: number }[] = [];
  const usedMsgs = new Set<number>();
  /** model 条目的事件窗口起点（openIndex），用于把工具调用归属到触发它的请求。 */
  const modelOpenIndex = new Map<string, number>();
  /** 截止本次请求的累计用量（含本次）。input 为未缓存输入，totalInput=input+cacheRead+cacheWrite。
      cost.* 为 SDK 估算花费（fast 请求后端已 ×2），随用量一起累计。 */
  const cumulative: Record<string, number> = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0, totalInput: 0,
    costInput: 0, costOutput: 0, costCacheRead: 0, costCacheWrite: 0, costTotal: 0, costSamples: 0 };
  let requests = 0;
  let modelErrors = 0;
  events.forEach((event, index) => {
    if (event.taskId !== reply.taskId) return;
    if (event.event === 'assistant_delta') {
      deltas.push({ index, at: parseOr(event.timestamp, origin) });
    } else if (event.event === 'model_request') {
      const modelInput = modelInputAfter(index);
      open.push({
        no: ++requests,
        start: Math.max(0, parseOr(event.timestamp, origin) - origin),
        requestId: typeof event.id === 'string' ? event.id : undefined,
        name: typeof event.model === 'string' ? event.model : '',
        openIndex: index,
        ...modelInput,
      });
    } else if (event.event === 'model_input_usage') {
      const explicitRequest = open.shift();
      const endOffset = Math.max(0, parseOr(event.timestamp, origin) - origin);
      const fallbackDuration = Number(event.durationMs) || 0;
      const request: OpenRequest = explicitRequest ?? {
        no: ++requests,
        start: Math.max(0, endOffset - fallbackDuration),
        name: typeof event.model === 'string' ? event.model : '',
        openIndex: index,
      };
      const durationMs = Number(event.durationMs)
        || Math.max(0, endOffset - request.start);
      const id = `model-${event.sequence}`;
      const end = request.start + durationMs;
      maxEnd = Math.max(maxEnd, end);
      const msgIndex = explicitRequest
        ? assistantMsgs.findIndex((msg, msgNo) => !usedMsgs.has(msgNo) && msg.index > request.openIndex)
        : assistantMsgs.findIndex((msg, msgNo) => !usedMsgs.has(msgNo) && Math.abs(msg.index - index) <= 1);
      const msg = msgIndex >= 0 ? (usedMsgs.add(msgIndex), assistantMsgs[msgIndex]) : undefined;
      if (!request.name && msg?.model) request.name = msg.model;
      const text = msg?.text ?? '';
      const thinking = msg?.thinking ?? '';
      const stopReason = typeof event.stopReason === 'string' ? event.stopReason : msg?.stopReason;
      const errorMessage = msg?.errorMessage ?? (typeof event.errorMessage === 'string' ? event.errorMessage : undefined);
      const isError = stopReason === 'error' || Boolean(errorMessage);
      const isAborted = stopReason === 'aborted';
      if (isError) modelErrors++;
      const name = isError
        ? (errorMessage ? `请求失败 · ${excerpt(errorMessage, 56)}` : `模型请求 #${request.no}（失败）`)
        : text ? excerpt(text)
        : thinking ? excerpt(thinking)
        : isAborted ? `模型请求 #${request.no}（已中止）`
        : `模型请求 #${request.no}`;
      // 首 token 延迟取首个 delta − 请求开始。生成时长 = 总时长 − 首 token 延迟，
      // 不用「末 delta − 首 delta」：上游整段返回再切成多个 delta 快速 flush 时，
      // delta 时间戳会挤在几毫秒内，分母趋零导致吞吐量爆表。
      const windowDeltas = deltas.filter(d => d.index > request.openIndex && d.index < index);
      const ttftMs = windowDeltas.length ? Math.max(0, windowDeltas[0].at - (request.start + origin)) : undefined;
      const generationMs = ttftMs !== undefined && durationMs > ttftMs ? durationMs - ttftMs : undefined;
      const usage = event.usage && typeof event.usage === 'object' ? event.usage as Record<string, unknown> : undefined;
      const reqInput = Number(usage?.input) || 0;
      const reqCacheRead = Number(usage?.cacheRead) || 0;
      const reqCacheWrite = Number(usage?.cacheWrite) || 0;
      const reqOutput = Number(usage?.output) || 0;
      const reqReasoning = Number(usage?.reasoning) || 0;
      const reqTotalInput = Number(usage?.totalInput) || (reqInput + reqCacheRead + reqCacheWrite);
      const reqTotalTokens = Number(usage?.totalTokens) || (reqTotalInput + reqOutput);
      cumulative.input += reqInput;
      cumulative.output += reqOutput;
      cumulative.cacheRead += reqCacheRead;
      cumulative.cacheWrite += reqCacheWrite;
      cumulative.reasoning += reqReasoning;
      cumulative.totalInput += reqTotalInput;
      cumulative.totalTokens += reqTotalTokens;
      // cost 是嵌套对象，单独展开累计（fast 请求后端已 ×2）。
      const cost = usage?.cost && typeof usage.cost === 'object' ? usage.cost as Record<string, unknown> : undefined;
      if (cost) cumulative.costSamples += 1;
      cumulative.costInput += Number(cost?.input) || 0;
      cumulative.costOutput += Number(cost?.output) || 0;
      cumulative.costCacheRead += Number(cost?.cacheRead) || 0;
      cumulative.costCacheWrite += Number(cost?.cacheWrite) || 0;
      cumulative.costTotal += Number(cost?.total) || 0;
      const cumulativeUsage = { ...cumulative };
      const outputTokens = Number(usage?.output) || 0;
      // Prefill 速度 = 实际计算的输入 tokens（不算已缓存的 cacheRead，含新写入的 cacheWrite）÷ 首 token 延迟。
      const prefillTokens = (Number(usage?.input) || 0) + (Number(usage?.cacheWrite) || 0);
      const prefillThroughput = ttftMs && ttftMs > 0 && prefillTokens > 0 ? prefillTokens / (ttftMs / 1000) : undefined;
      // 生成速度 = (输出 tokens − 1) ÷ (结束 − 首 token 时间)。首 token 归 prefill，故减 1；output≤1 时无定义。
      // delta 时间戳是「写出时刻」非「生成时刻」：上游整段返回再 flush 时首 delta 逼近结束，
      // generationMs 被压到极小使速度爆表。超过物理上限即判定计时失真，回退到可靠的 durationMs 作保守分母。
      const genTokens = Math.max(0, outputTokens - 1);
      let genThroughput: number | undefined;
      if (genTokens > 0 && generationMs && generationMs > 0) {
        const rate = genTokens / (generationMs / 1000);
        genThroughput = rate > MAX_GEN_TOKENS_PER_SEC && durationMs > 0
          ? genTokens / (durationMs / 1000) // 回退：用整段墙钟，避免爆表
          : rate;
      }
      const color = isError ? COLORS.error : isAborted ? COLORS.interrupted : COLORS.model;
      items.push({ id, name, startTime: request.start, endTime: end, color });
      modelOpenIndex.set(id, request.openIndex);
      entries.set(id, {
        id, kind: 'model',
        model: {
          requestId: request.requestId, name: request.name,
          no: request.no, durationMs,
          stopReason,
          ...(errorMessage ? { errorMessage } : {}),
          usage, cumulativeUsage, text, thinking, content: msg?.content ?? [],
          ttftMs, generationMs, prefillThroughput, genThroughput,
          ...(request.projectionDecision ? { projectionDecision: request.projectionDecision } : {}),
          ...(request.projection ? { projection: request.projection } : {}),
          ...(request.prefixComparison ? { prefixComparison: request.prefixComparison } : {}),
        },
        at: request.start + origin, offset: request.start,
      });
    }
  });

  // 把每个工具调用归属到「触发它」的模型请求：用 tool_execution_start 的事件序号落入哪个请求窗口判定。
  const toolStartIndex = new Map<string, number>();
  events.forEach((event, index) => {
    if (event.taskId === reply.taskId && event.event === 'tool_execution_start' && event.toolCallId) {
      toolStartIndex.set(String(event.toolCallId), index);
    }
  });
  const toolCards = reply.segments.filter(seg => seg.type === 'tool').map(seg => (seg as { type: 'tool'; tool: ToolCall }).tool);
  for (const modelEntry of modelEntriesForTools()) {
    const open = modelOpenIndex.get(modelEntry.id) ?? -1;
    const next = nextRequestIndex(open);
    const ownTools = toolCards.filter(card => {
      const idx = toolStartIndex.get(card.callId);
      return idx !== undefined && idx > open && idx < next;
    });
    if (ownTools.length) modelEntry.model!.tools = ownTools;
  }
  function modelEntriesForTools() {
    return [...entries.values()].filter(entry => entry.kind === 'model' && entry.model);
  }
  function nextRequestIndex(open: number) {
    const later = [...modelOpenIndex.values()].filter(idx => idx > open);
    return later.length ? Math.min(...later) : Infinity;
  }

  // 会话级计时：汇总本任务所有模型请求的 TTFT 与两项速度样本，算 P50/P95/P99 挂到每个模型条目。
  const modelEntries = modelEntriesForTools();
  if (modelEntries.length) {
    const finite = (v?: number): v is number => v !== undefined && Number.isFinite(v);
    const ttftSamples = modelEntries.map(e => e.model!.ttftMs).filter(finite);
    const prefillTpSamples = modelEntries.map(e => e.model!.prefillThroughput).filter(finite);
    const genTpSamples = modelEntries.map(e => e.model!.genThroughput).filter(finite);
    // 延迟（TTFT）：高分位=最慢=差情况，取高端。速度（Prefill/生成）：高分位应=最慢=差情况，取低端（1−p）。
    const quartiles = (samples: number[], lowerTail = false): Quantiles => {
      if (!samples.length) return { p50: 0, p95: 0, p99: 0 };
      const at = (p: number) => percentile(samples, lowerTail ? 1 - p : p);
      return { p50: percentile(samples, 0.5), p95: at(0.95), p99: at(0.99) };
    };
    const sessionTiming: SessionTiming = {
      count: modelEntries.length,
      ttft: quartiles(ttftSamples),
      prefillThroughput: quartiles(prefillTpSamples, true),
      genThroughput: quartiles(genTpSamples, true),
    };
    for (const entry of modelEntries) entry.model!.sessionTiming = sessionTiming;
  }

  for (const event of events) {
    if (event.taskId !== reply.taskId) continue;
    if (event.event === 'user_message') {
      const start = Math.max(0, parseOr(event.timestamp, origin) - origin);
      const text = typeof event.text === 'string' ? event.text : '';
      addItem(`user-${event.sequence}`, excerpt(text, 60), 'user', start, COLORS.user, { text });
    }
  }

  // Harness 注入：backend 在向模型上下文静默注入附加信息（附件清单、循环提醒、联网预算提醒/
  // 硬挡、接管唤醒、eval 落盘）时发布 harness_context 事件（backend/src/agent/events.ts），
  // 这里统一读真实事件成行；注入的确切正文与关联元数据进详情侧栏。
  for (const event of events) {
    if (event.taskId !== reply.taskId) continue;
    if (event.event !== 'harness_context') continue;
    const start = Math.max(0, parseOr(event.timestamp, origin) - origin);
    const kind = typeof event.kind === 'string' ? event.kind : undefined;
    const title = typeof event.title === 'string'
      ? event.title
      : kind === 'subagent_report_wake' ? '后台任务汇报唤醒'
      : kind === 'compaction' ? '上下文压缩'
      : 'Harness 注入';
    const summary = typeof event.summary === 'string' ? event.summary : '';
    const color = kind === 'subagent_report_wake' ? COLORS.human
      : kind === 'compaction' ? COLORS.model
      : COLORS.state;
    addItem(`harness-${event.sequence}`, summary ? `${title} · ${summary}` : title, 'harness', start, color, {
      label: title,
      ...(kind ? { harnessKind: kind } : {}),
      note: typeof event.note === 'string' ? event.note : undefined,
      text: typeof event.text === 'string' ? event.text : undefined,
      meta: event.meta,
    });
  }

  items.sort((a, b) => (a.startTime ?? 0) - (b.startTime ?? 0));

  const totalMs = Math.max(maxEnd, Number(reply.durationMs) || 0, 1000);
  const markers: WaterfallMarker[] = [];
  if (reply.state !== 'running') {
    const endColor = reply.state === 'completed' ? COLORS.done : reply.state === 'cancelled' ? COLORS.state : COLORS.error;
    markers.push({ id: 'end', time: Number(reply.durationMs) || maxEnd, color: endColor });
  }

  return { items, markers, entries, origin, totalMs, counts: { requests, tools: reply.toolCalls, errors: reply.toolErrors + modelErrors } };
}

interface Round { no: number; reply: TaskReply; userTs?: string }

/** 从投影的活动分支按 user→reply 切分会话轮次；孤立 reply（如重生成）按自身时间戳补一轮。 */
function conversationRounds(items: ConversationItem[]): Round[] {
  const rounds: Round[] = [];
  let pendingUser: string | undefined;
  for (const item of items) {
    if (item.type === 'user') { pendingUser = item.timestamp; continue; }
    rounds.push({ no: rounds.length + 1, reply: item.reply, userTs: pendingUser });
    pendingUser = undefined;
  }
  return rounds;
}

/** 会话级多轮时间线：把每轮的 buildTrace 结果平移到同一个时间原点，按轮分组并显示轮次徽章。
    新消息到来时旧轮条目依然保留；不同 taskId 的事件不会串线（buildTrace 内部按 taskId 过滤）。 */
export function buildConversationTrace(events: WorkspaceEvent[], items: ConversationItem[]): TraceModel {
  const rounds = conversationRounds(items);
  if (!rounds.length) return { items: [], markers: [], entries: new Map(), origin: Date.now(), totalMs: 1000,
    counts: { requests: 0, tools: 0, errors: 0 } };
  const origin = Date.parse(rounds[0].userTs ?? rounds[0].reply.timestamp);
  const allItems: WaterfallItem[] = [];
  const allMarkers: WaterfallMarker[] = [];
  const entries = new Map<string, TraceEntry>();
  const groups: WaterfallGroup[] = [];
  let requests = 0, tools = 0, errors = 0, maxEnd = 0;
  // 轮间空闲不进时间轴：每轮紧接上一轮排布。真实数据里用户可能在两轮之间隔数小时，
  // 若按墙上时钟铺开，ruler 会为巨大 duration 生成海量刻度并拖垮渲染；详情的 at 仍保留绝对时刻。
  const ROUND_GAP = 1000;
  let roundStart = 0;
  let priorCumulative: Record<string, number> | undefined;

  for (const round of rounds) {
    const part = buildTrace(events, round.reply, round.userTs);
    const shift = roundStart; // 轮内 startTime 相对该轮原点，平移到累计位置（at 保持绝对时间）
    const groupId = `round-${round.no}`;
    groups.push({ id: groupId, name: `第 ${round.no} 轮` });
    for (const item of part.items) {
      allItems.push({ ...item, groupId,
        startTime: item.startTime === undefined ? undefined : item.startTime + shift,
        endTime: item.endTime === undefined ? undefined : item.endTime + shift });
      if (item.endTime !== undefined) maxEnd = Math.max(maxEnd, item.endTime + shift);
    }
    for (const marker of part.markers) allMarkers.push({ ...marker, id: `${groupId}-${marker.id}`, time: marker.time + shift });
    // at 已是绝对时间；只平移相对会话原点的 offset，并将会话累计用量沿轮次累加截止到当前请求。
    let roundMaxNo = -1;
    let roundFinalCumulative: Record<string, number> | undefined;
    for (const [id, entry] of part.entries) {
      let model = entry.model;
      if (model) {
        let cumulativeUsage = model.cumulativeUsage;
        if (cumulativeUsage) {
          const merged: Record<string, number> = {};
          for (const key of Object.keys(cumulativeUsage)) {
            merged[key] = (priorCumulative?.[key] ?? 0) + cumulativeUsage[key];
          }
          cumulativeUsage = merged;
          if (model.no > roundMaxNo) {
            roundMaxNo = model.no;
            roundFinalCumulative = merged;
          }
        }
        model = { ...model, round: round.no, ...(cumulativeUsage ? { cumulativeUsage } : {}) };
      }
      entries.set(id, {
        ...entry,
        ...(model ? { model } : {}),
        offset: entry.offset === undefined ? undefined : entry.offset + shift,
      });
    }
    if (roundFinalCumulative) priorCumulative = roundFinalCumulative;
    requests += part.counts.requests; tools += part.counts.tools; errors += part.counts.errors;
    maxEnd = Math.max(maxEnd, part.totalMs + shift);
    roundStart = maxEnd + ROUND_GAP;
  }
  // 库按 groups 顺序渲染分组，组内保持 items 的原有顺序（每轮内部已按时间排好）。
  allItems.sort((a, b) => (a.startTime ?? 0) - (b.startTime ?? 0));
  // 只有一轮时不显示分组徽章，保持原有单轮布局；多轮才按轮次标记。
  const single = rounds.length === 1;
  return { items: single ? allItems.map(({ groupId: _groupId, ...item }) => item) : allItems,
    markers: allMarkers, groups: single ? undefined : groups, entries, origin,
    totalMs: Math.max(maxEnd, 1000), counts: { requests, tools, errors } };
}

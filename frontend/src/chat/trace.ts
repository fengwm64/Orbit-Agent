import type { WaterfallItem, WaterfallMarker } from 'react-waterfall-timeline';
import type { WorkspaceEvent } from '../app/types';
import { describeArgs, toolLabels, type TaskReply, type ToolCall } from './projection';

/** 详情数据：工具调用复用投影卡片；模型请求存用量与助手正文；user/harness 为瞬时行。 */
export interface TraceEntry {
  kind: 'tool' | 'model' | 'user' | 'harness';
  card?: ToolCall;
  model?: { requestId?: string; name: string; no: number; durationMs?: number; stopReason?: string; usage?: Record<string, unknown>; text?: string };
  text?: string;
  label?: string;
  note?: string;
  at?: number;
  offset?: number;
}

export interface TraceModel {
  items: WaterfallItem[];
  markers: WaterfallMarker[];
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

const toolColor = (card: ToolCall) => {
  if (card.status === 'error') return COLORS.error;
  if (card.status === 'interrupted') return COLORS.interrupted;
  if (card.status === 'done') return card.tool === 'ask_human' ? COLORS.human : card.tool === 'task_state' ? COLORS.state : COLORS.done;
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

const toolItemName = (card: ToolCall) =>
  excerpt(`${card.tool} · ${describeArgs(card.tool, card.args)}`, 72);


/** 组装最近一次任务的瀑布数据：工具 span 来自投影卡片，模型 span 由 model_request→model_input_usage 顺序配对，
    用户消息与任务边界为瞬时行（零宽 bar，靠行标签展示）。 */
export function buildTrace(events: WorkspaceEvent[], reply: TaskReply, userTs?: string): TraceModel {
  const origin = Date.parse(userTs ?? reply.timestamp);
  const entries = new Map<string, TraceEntry>();
  let maxEnd = 0;

  const addItem = (id: string, name: string, kind: TraceEntry['kind'], start: number, color: string,
    entry: Omit<TraceEntry, 'kind' | 'at' | 'offset'>) => {
    entries.set(id, { ...entry, kind, at: start + origin, offset: start });
    items.push({ id, name, startTime: start, endTime: start, color });
  };
  const items: WaterfallItem[] = [];

  for (const segment of reply.segments) {
    if (segment.type !== 'tool') continue;
    const card = segment.tool;
    const start = Math.max(0, parseOr(card.startedAt, origin) - origin);
    const end = card.durationMs === undefined ? undefined : start + card.durationMs;
    if (end !== undefined) maxEnd = Math.max(maxEnd, end);
    items.push({ id: card.key, name: toolItemName(card), startTime: start, endTime: end, color: toolColor(card) });
    entries.set(card.key, { kind: 'tool', card, at: start + origin, offset: start });
  }

  interface OpenRequest { no: number; start: number; requestId?: string; name: string; openIndex: number }
  const open: OpenRequest[] = [];
  /** 助手消息按事件序号配对：取「请求开启之后」的首条未消费消息，天然规避同任务回卷留下的陈旧事件。 */
  const assistantMsgs: { index: number; text: string }[] = [];
  const usedMsgs = new Set<number>();
  let requests = 0;
  events.forEach((event, index) => {
    if (event.taskId !== reply.taskId) return;
    if (event.event === 'assistant_message') {
      assistantMsgs.push({ index, text: typeof event.text === 'string' ? event.text : '' });
    } else if (event.event === 'model_request') {
      open.push({
        no: ++requests,
        start: Math.max(0, parseOr(event.timestamp, origin) - origin),
        requestId: typeof event.id === 'string' ? event.id : undefined,
        name: typeof event.model === 'string' ? event.model : '',
        openIndex: index,
      });
    } else if (event.event === 'model_input_usage' && open.length) {
      const request = open.shift()!;
      const durationMs = Number(event.durationMs)
        || Math.max(0, parseOr(event.timestamp, origin) - origin - request.start);
      const id = `model-${event.sequence}`;
      const end = request.start + durationMs;
      maxEnd = Math.max(maxEnd, end);
      const msgIndex = assistantMsgs.findIndex((msg, msgNo) => !usedMsgs.has(msgNo) && msg.index > request.openIndex);
      const text = msgIndex >= 0 ? (usedMsgs.add(msgIndex), assistantMsgs[msgIndex].text) : '';
      const name = text ? excerpt(text) : `模型请求 #${request.no}`;
      items.push({ id, name, startTime: request.start, endTime: end, color: COLORS.model });
      entries.set(id, {
        kind: 'model',
        model: {
          requestId: request.requestId, name: request.name,
          no: request.no, durationMs,
          stopReason: typeof event.stopReason === 'string' ? event.stopReason : undefined,
          usage: event.usage && typeof event.usage === 'object' ? event.usage as Record<string, unknown> : undefined,
          text,
        },
        at: request.start + origin, offset: request.start,
      });
    }
  });

  for (const event of events) {
    if (event.taskId !== reply.taskId) continue;
    if (event.event === 'user_message') {
      const start = Math.max(0, parseOr(event.timestamp, origin) - origin);
      const text = typeof event.text === 'string' ? event.text : '';
      addItem(`user-${event.sequence}`, excerpt(text, 60), 'user', start, COLORS.user, { text });
    }
  }

  // Harness 循环调用警告：backend 在 transformContext 注入模型上下文的同时发布
  // tool_loop_warning 事件（backend/src/agent/create-session.ts），这里读真实事件成行。
  for (const event of events) {
    if (event.taskId !== reply.taskId) continue;
    if (event.event !== 'tool_loop_warning') continue;
    const start = Math.max(0, parseOr(event.timestamp, origin) - origin);
    const tool = typeof event.tool === 'string' ? event.tool : '';
    const count = Number(event.consecutiveCalls) || 0;
    addItem(`harness-loop-${event.sequence}`, `循环调用警告 · ${tool} ×${count}`, 'harness', start, COLORS.state, {
      label: '循环调用警告',
      note: typeof event.message === 'string' ? event.message : `连续 ${count} 次调用 ${tool} 且参数相同。`,
    });
  }

  items.sort((a, b) => (a.startTime ?? 0) - (b.startTime ?? 0));

  const totalMs = Math.max(maxEnd, Number(reply.durationMs) || 0, 1000);
  const markers: WaterfallMarker[] = [];
  if (reply.state !== 'running') {
    const endColor = reply.state === 'completed' ? COLORS.done : reply.state === 'cancelled' ? COLORS.state : COLORS.error;
    markers.push({ id: 'end', time: Number(reply.durationMs) || maxEnd, color: endColor });
  }

  return { items, markers, entries, origin, totalMs, counts: { requests, tools: reply.toolCalls, errors: reply.toolErrors } };
}

import type { ObservationReference, TapRecord, WorkspaceEvent } from '../app/types';
import {
  buildWebSourceIndex,
  cleanWebExcerpt,
  dedupeTitle,
  extractFetchExcerpt,
  type WebSource,
  type WebSourceLookup,
} from './citations';

export const toolLabels: Record<string, string> = {
  agent_wait: '等待与恢复', ask_human: '请求你的确认', web_search: '搜索网页', web_fetch: '读取网页',
  phone_observe: '观察手机界面', phone_tap: '点击屏幕',
  phone_key: '执行按键', phone_open_app: '打开应用', phone_input_text: '输入文字', phone_scroll: '滚动屏幕',
  phone_drag: '拖拽屏幕', task_plan: '创建任务计划', task_progress: '更新任务进度', phone_list_apps: '查看可用应用',
};
export const duration = (ms?: number) => ms === undefined ? '—' : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
/** 进行中任务的实时计时；满一分钟改用 m+s 组合，长任务更易读。 */
export const formatElapsed = (ms: number) => ms < 60_000 ? `${Math.floor(ms / 1000)}s` : `${Math.floor(ms / 60_000)}m${String(Math.floor((ms % 60_000) / 1000)).padStart(2, '0')}s`;
/** 金额很小：小额保留到 6 位小数，大额 4 位，避免 $0.0000 或过长小数。undefined 表示无数据（旧事件未记录 cost）。 */
export const formatCost = (value: number | undefined | null): string => {
  if (value === undefined || value === null || !Number.isFinite(value)) return '—';
  if (value <= 0) return '$0';
  const digits = value < 0.01 ? 6 : 4;
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value);
};
const record = (value: unknown) => (value && typeof value === 'object' ? value as Record<string, any> : {});
const text = (value: unknown, fallback = '') => typeof value === 'string' ? value : fallback;

export function describeArgs(tool: string, value: unknown) {
  const args = record(value);
  if (tool === 'agent_wait') return `等待 ${args.durationSeconds} 秒 · ${text(args.reason)}`;
  if (tool === 'task_plan') return text(args.objective);
  if (tool === 'task_progress') return `${text(args.stepId)} · ${args.status === 'blocked' ? '受阻' : '完成'}`;
  if (tool === 'ask_human') return `求助人类 · ${text(args.question)}`;
  if (tool === 'web_search') return `搜索「${text(args.query)}」`;
  if (tool === 'web_fetch') return `读取 ${text(args.url)}`;
  if (tool === 'phone_list_apps') return args.query ? `筛选「${args.query}」` : '列出可启动应用';
  if (tool === 'phone_tap') return `${({ long_press: '长按', double_tap: '双击' } as Record<string, string>)[text(args.kind)] || '点击'}截图 (${args.x}, ${args.y})`;
  if (tool === 'phone_key') return `执行按键 ${text(args.key)}`;
  if (tool === 'phone_input_text') return `输入「${text(args.text)}」`;
  if (tool === 'phone_scroll') return `${({ up: '向上', down: '向下', left: '向左', right: '向右' } as Record<string, string>)[text(args.direction)] || ''}滚动 ${args.distance ?? '—'} 屏`;
  if (tool === 'phone_drag') return `按住 ${args.holdMs ?? '—'} ms，拖动 ${args.durationMs ?? '—'} ms`;
  if (args.packageName) return text(args.appName, text(args.packageName));
  if (args.reason) return text(args.reason);
  if (tool === 'phone_observe') return '读取当前界面截图与观察结果';
  return Object.entries(args).map(([key, value]) => `${key}: ${typeof value === 'object' ? JSON.stringify(value) : value}`).join(' · ') || '等待执行结果';
}
export function describeResult(event: WorkspaceEvent) {
  const result = record(event.result);
  if (record(result.error).message) return text(record(result.error).message);
  if (result.cancelled) return '已取消';
  if (event.tool === 'agent_wait' && !event.isError) return `已等待 ${duration(Number(result.elapsedMs))} · ${text(result.reason)}`;
  if (event.tool === 'ask_human' && !event.isError) return `已收到回答「${text(result.answer)}」`;
  if (event.tool === 'web_search' && !event.isError) return `${Number(result.count) || 0} 条结果`;
  if (event.tool === 'web_fetch' && !event.isError) {
    const size = Number(result.returnedLength) || 0;
    return `${text(result.title) || '（无标题）'} · ${size} 字符${result.truncated ? '（仅开头）' : ''}`;
  }
  if (event.tool === 'phone_list_apps' && Array.isArray(result.apps)) return `${result.apps.length} 个应用`;
  if (result.kind === 'phone_observation') {
    const size = result.image ? `${record(result.image).width} × ${record(result.image).height}` : '截图不可用';
    const state = result.actionable === false ? '只读观察' : result.stability === 'partially_stable' ? '局部动态 · 静止区域可操作' : '可操作';
    return `${size} · ${state}${record(result.actionError).message ? ` · ${result.actionError.message}` : ''}`;
  }
  if (record(result.navigation).message) return text(record(result.navigation).message);
  if (result.status === 'completed' && result.observationStatus === 'unavailable') return `动作已完成，后观察不可用：${text(record(result.observationError).message, '请核验当前界面')}`;
  if (result.observationStatus === 'ready' && Number(record(result.observationMeta).attempts) > 1) return `动作已完成，后观察经 ${record(result.observationMeta).attempts} 次采集恢复`;
  if (event.isError && Array.isArray(event.result)) return event.result.filter(part => part.type === 'text').map(part => part.text).join(' ');
  if (result.status === 'unknown') return '结果未知，请勿重复执行';
  if (event.isError) return result.status === 'rejected' ? '已拒绝' : '工具错误';
  return '';
}

export interface ReplyMessage { key: string; text: string; thinking?: string; timestamp: string; streaming: boolean; archived: boolean; usage?: Record<string, unknown>; durationMs?: number; model?: string }
export interface ToolCall {
  key: string; callId: string; tool: string; args: unknown; result: unknown; summary: string; initialSummary: string;
  startedAt: string; status: 'running' | 'waiting' | 'done' | 'error' | 'interrupted'; durationMs?: number;
  observation?: ObservationReference; afterObservation?: ObservationReference;
  modelOutput?: { text: string; images: number };
  taps: TapRecord[]; question?: { text: string; options?: string[] }; answer?: string;
}
export type ReplySegment = { type: 'message'; message: ReplyMessage } | { type: 'tool'; tool: ToolCall };
export interface TaskStep { id: string; title: string; status: 'pending' | 'in_progress' | 'done' | 'blocked'; evidence?: string }
export interface TaskReply {
  taskId: string; timestamp: string; state: 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
  segments: ReplySegment[]; activeMessageKey?: string; toolCalls: number; toolErrors: number;
  taskState?: { objective: string; steps: TaskStep[] }; note?: string; durationMs?: number;
}
export type ConversationItem = { type: 'user'; key: string; taskId: string; text: string; timestamp: string } | { type: 'reply'; reply: TaskReply };
export interface Projection {
  items: ConversationItem[]; observations: Record<string, ObservationReference>; screens: Record<string, { width: number; height: number }>;
  taps: Record<string, TapRecord[]>; webSources: WebSourceLookup; turns: number; calls: number; cache: number; input: number;
}

/** 将活动事件分支投影成 React 数据；不操作 DOM，也不读取手机。 */
export function projectEvents(events: WorkspaceEvent[]): Projection {
  const items: ConversationItem[] = [];
  const replies = new Map<string, TaskReply>();
  const messages = new Map<string, ReplyMessage>();
  const tools = new Map<string, ToolCall>();
  const observations: Projection['observations'] = {};
  const screens: Projection['screens'] = {};
  const taps: Projection['taps'] = {};
  const tapsByCall = new Map<string, string>();
  const collectedSources: WebSource[] = [];
  let currentTaskId = '';
  let turns = 0, calls = 0, cache = 0, input = 0;

  const reply = (taskId: string, timestamp: string) => {
    let value = replies.get(taskId);
    if (!value) {
      value = { taskId, timestamp, state: 'running', segments: [], toolCalls: 0, toolErrors: 0 };
      replies.set(taskId, value); items.push({ type: 'reply', reply: value });
    }
    return value;
  };
  const archive = (value: TaskReply) => {
    const active = value.activeMessageKey ? messages.get(value.activeMessageKey) : undefined;
    if (active) active.archived = true;
    value.activeMessageKey = undefined;
  };
  const message = (value: TaskReply, key: string, timestamp: string): ReplyMessage => {
    let message = messages.get(key);
    if (!message) {
      archive(value);
      message = { key, text: '', timestamp, streaming: false, archived: false };
      messages.set(key, message); value.segments.push({ type: 'message', message }); value.activeMessageKey = key;
    }
    return message;
  };
  const tool = (event: WorkspaceEvent, value: TaskReply) => {
    const callId = text(event.toolCallId);
    const key = `${value.taskId}:${callId}`;
    let card = tools.get(key);
    if (!card) {
      archive(value);
      const initialSummary = event.args === undefined ? '调用参数未保留' : describeArgs(text(event.tool), event.args);
      card = { key, callId, tool: text(event.tool), args: event.args, result: undefined, summary: initialSummary,
        initialSummary, startedAt: text(event.timestamp), status: 'running', taps: [] };
      tools.set(key, card); value.segments.push({ type: 'tool', tool: card }); value.toolCalls++;
    }
    return card;
  };
  const finish = (event: WorkspaceEvent, value: TaskReply) => {
    const interrupted = event.event === 'task_interrupted';
    value.state = event.event === 'task_completed' ? 'completed' : event.event === 'task_cancelled' ? 'cancelled' : interrupted ? 'interrupted' : 'failed';
    // 结束事件缺 durationMs 时按任务起止时间推算，避免标题只剩「—」。
    value.durationMs = Number(event.durationMs) || Math.max(0, Date.parse(event.timestamp) - Date.parse(value.timestamp)) || undefined;
    for (const segment of value.segments) {
      if (segment.type === 'message') segment.message.streaming = false;
      else if (['running', 'waiting'].includes(segment.tool.status)) {
        segment.tool.status = 'interrupted'; segment.tool.summary = '未收到结束事件，结果未确认';
        if (segment.tool.question && !segment.tool.answer) segment.tool.answer = '（任务已结束，未收到回答）';
      }
    }
    value.note = event.event === 'task_completed'
      ? `${event.turns} 轮 · ${event.toolCalls} 次工具调用 · ${duration(Number(event.durationMs))}${event.toolErrors ? ` · ${event.toolErrors} 次工具错误` : ''}`
      : event.event === 'task_cancelled' ? '已停止本轮任务；已经提交的手机动作不会撤销。'
      : interrupted ? text(event.message) : `本轮未完成：${text(event.message)}`;
  };

  for (let index = 0; index < events.length; index++) {
    const event = events[index];
    if (event.event === 'history_rewound') return projectEvents([
      ...events.slice(0, index).filter(item => item.sequence < Number(event.beforeSequence) && item.event !== 'history_rewound'),
      ...events.slice(index + 1),
    ]);
    if (event.event === 'session_reset') return projectEvents([]);
    if (event.event === 'turn_start') turns++;
    if (event.event === 'assistant_message' && event.usage) {
      cache += Number(record(event.usage).cacheRead) || 0; input += Number(record(event.usage).input) || 0;
    }
    if (event.event === 'user_message') {
      currentTaskId = text(event.taskId, `task-${event.sequence}`);
      items.push({ type: 'user', key: `user-${event.sequence}`, taskId: currentTaskId, text: text(event.text), timestamp: event.timestamp });
      continue;
    }
    const taskId = text(event.taskId, currentTaskId || 'unassigned');
    if (event.event === 'task_started') reply(taskId, event.timestamp);
    if (event.event === 'assistant_delta' || event.event === 'assistant_message') {
      const value = reply(taskId, event.timestamp);
      const key = `${taskId}-${text(event.messageId)}`;
      const item = message(value, key, event.timestamp);
      if (event.event === 'assistant_delta') { item.text += text(event.delta); item.streaming = true; }
      else {
        if (event.text || messages.has(key)) item.text = text(event.text, item.text);
        item.thinking = text(event.thinking) || undefined;
        item.streaming = false; item.usage = record(event.usage); item.durationMs = Number(event.durationMs) || undefined; item.model = text(event.model);
        if (event.stopReason === 'toolUse') archive(value);
      }
    }
    if (event.event === 'tool_execution_start') {
      const value = reply(taskId, event.timestamp); tool(event, value);
      if (event.tool === 'phone_tap') {
        const args = record(event.args); const observationId = text(args.observationId);
        if (observationId) {
          (taps[observationId] ??= []).push({ callId: text(event.toolCallId), x: Number(args.x), y: Number(args.y),
            kind: text(args.kind, 'tap'), status: 'running' });
          tapsByCall.set(text(event.toolCallId), observationId);
        }
      }
    }
    if (event.event === 'tool_execution_update') {
      const value = reply(taskId, event.timestamp); const card = tool(event, value); const result = record(event.result);
      card.result = event.result;
      if (event.tool === 'agent_wait') { card.status = 'waiting'; card.summary = describeArgs(text(event.tool), event.result); }
      if (event.tool === 'ask_human' && result.phase === 'asking') {
        card.status = 'waiting'; card.summary = describeArgs(text(event.tool), event.args ?? { question: result.question });
        card.question = { text: text(result.question), options: Array.isArray(result.options) ? result.options : undefined };
      }
    }
    if (event.event === 'tool_execution_end') {
      const value = reply(taskId, event.timestamp); const card = tool(event, value); calls++;
      if (card.status !== 'error' && event.isError) value.toolErrors++;
      card.status = event.isError ? 'error' : 'done'; const duration = Number(event.durationMs); card.durationMs = Number.isFinite(duration) ? duration : undefined; card.result = event.result;
      const modelOutput = record(event.modelOutput);
      if (typeof modelOutput.text === 'string') card.modelOutput = { text: modelOutput.text, images: Number(modelOutput.images) || 0 };
      card.summary = describeResult(event) || card.initialSummary;
      if (event.tool === 'phone_tap') {
        const observationId = tapsByCall.get(card.callId);
        const tap = observationId ? taps[observationId]?.find(item => item.callId === card.callId) : undefined;
        if (tap) { tap.status = event.isError ? 'error' : 'ok'; tap.detail = card.summary; }
      }
      if (!event.isError && event.tool === 'web_search' && Array.isArray(record(event.result).results)) {
        for (const item of record(event.result).results as Record<string, unknown>[]) {
          const url = text(item?.url);
          if (!url) continue;
          const title = dedupeTitle(text(item.title));
          collectedSources.push({
            url,
            title,
            siteName: text(item.siteName) || undefined,
            siteIcon: text(item.siteIcon) || undefined,
            date: text(item.date).slice(0, 10) || undefined,
            summary: cleanWebExcerpt(text(item.snippet) || text(item.summary), title) || undefined,
            authority: typeof item.authority === 'number' ? item.authority : undefined,
          });
        }
      }
      if (!event.isError && event.tool === 'web_fetch') {
        const resultRecord = record(event.result);
        const url = text(resultRecord.url) || text(record(card.args).url);
        if (url) {
          const title = dedupeTitle(text(resultRecord.title));
          collectedSources.push({
            url,
            title,
            summary: extractFetchExcerpt(text(record(event.modelOutput).text), title) || undefined,
          });
        }
      }
      if (!event.isError && (event.tool === 'task_plan' || event.tool === 'task_progress')) {
        const snapshot = record(event.result);
        if (snapshot.kind === 'task_snapshot' && typeof snapshot.objective === 'string' && Array.isArray(snapshot.steps))
          value.taskState = { objective: snapshot.objective, steps: snapshot.steps };
      }
      if (event.tool === 'ask_human' && card.question && !card.answer) card.answer = text(record(event.result).answer, '（未收到回答）');
      const reference = event.observation as ObservationReference | undefined;
      if (reference?.observationId) {
        observations[reference.observationId] = reference;
        if (reference.image) screens[reference.observationId] = reference.image;
        card.afterObservation = reference;
        const tapBase = event.tool === 'phone_tap' ? tapsByCall.get(card.callId) : undefined;
        card.observation = tapBase ? observations[tapBase] ?? reference : reference;
        card.taps = tapBase ? taps[tapBase] ?? [] : [];
      }
    }
    if (['task_completed', 'task_failed', 'task_cancelled', 'task_interrupted'].includes(event.event)) finish(event, reply(taskId, event.timestamp));
  }
  return { items, observations, screens, taps, webSources: buildWebSourceIndex(collectedSources), turns, calls, cache, input };
}

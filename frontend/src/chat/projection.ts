import type { ConversationFile, ObservationReference, TapRecord, WorkspaceEvent } from '../app/types';
import { extractHostname } from '../environment/types';
import {
  buildWebSourceIndex,
  cleanWebExcerpt,
  dedupeTitle,
  extractFetchExcerpt,
  type WebSource,
  type WebSourceLookup,
} from './citations';

export const toolLabels: Record<string, string> = {
  agent_wait: '等待与恢复',
  ask_human: '请求你的确认',
  web_search: '搜索网页',
  web_fetch: '读取网页',
  phone_observe: '观察手机界面',
  phone_tap: '点击屏幕',
  phone_key: '执行按键',
  phone_open_app: '打开应用',
  phone_input_text: '输入文字',
  phone_scroll: '滚动屏幕',
  phone_drag: '拖拽屏幕',
  phone_list_apps: '查看可用应用',
  task_plan: '创建任务计划',
  task_progress: '更新任务进度',
  task_create: '创建后台任务',
  task_status: '查看后台任务',
  task_cancel: '取消后台任务',
  task_send: '向后台任务发指令',
  task_resume: '续跑后台任务',
  task_group: '管理任务组',
  report_deliver_markdown: '交付 Markdown 报告',
  browser_observe: '观察网页',
  browser_act: '操作网页',
  computer_bash: '运行命令',
  computer_read: '读取文件',
  computer_write: '写入文件',
  computer_edit: '编辑文件',
  computer_ls: '查看目录',
  computer_find: '查找文件',
  computer_grep: '搜索代码',
  artifact_deliver: '交付文件',
  artifact_save: '保存工件',
  artifact_use: '载入工件',
  memory_read: '读取记忆',
  memory_grep: '检索记忆',
  memory_note: '记录记忆',
};

export const isComputerTool = (tool: string) => tool.startsWith('computer_');
export const isBrowserTool = (tool: string) => tool.startsWith('browser_');
export const isPhoneTool = (tool: string) => tool.startsWith('phone_');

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

function isConversationFile(value: unknown): value is ConversationFile {
  const file = record(value);
  return typeof file.artifactId === 'string' && typeof file.name === 'string' &&
    typeof file.mimeType === 'string' && typeof file.bytes === 'number';
}

function describeBrowserCommands(args: Record<string, any>): string {
  if (Array.isArray(args.commands) && args.commands.length > 0) {
    const first = record(args.commands[0]);
    const label = describeBrowserCommands(first);
    return args.commands.length > 1 ? `${label} 等 ${args.commands.length} 步` : label;
  }
  const command = text(args.command);
  const action = command || text(args.action);
  const sub = command ? text(args.action) : '';
  const targetRef = text(args.ref) || (typeof args.target === 'string' ? args.target : text(record(args.target).ref));
  if (action === 'navigate' && args.url) return `访问 ${extractHostname(text(args.url)) || text(args.url)}`;
  if (action === 'click') return targetRef ? `点击元素 ${targetRef}` : '点击页面';
  if (action === 'mouse') {
    if (sub === 'wheel') return '滚动页面';
    if (sub === 'click') return '点击页面';
    return sub ? `鼠标 ${sub}` : '鼠标操作';
  }
  if (action === 'type' || action === 'fill') return args.text ? `输入「${text(args.text).slice(0, 32)}」` : '输入内容';
  if (action === 'press') return `按键 ${text(args.key)}`;
  if (action === 'scroll') return '滚动页面';
  if (action === 'back') return '后退一页';
  if (action === 'forward') return '前进一页';
  if (action === 'reload') return '刷新页面';
  if (action === 'wait') return args.download ? '等待文件下载' : '等待页面就绪';
  if (action === 'tab') {
    if (sub === 'new') return args.url ? `新标签页打开 ${extractHostname(text(args.url))}` : '新建标签页';
    if (sub === 'close') return '关闭标签页';
    if (sub === 'switch' || sub === 'select') return `切换标签页 ${text(args.tab)}`;
    return '管理标签页';
  }
  if (action === 'tab_new') return args.url ? `新标签页打开 ${extractHostname(text(args.url))}` : '新建标签页';
  if (action === 'tab_switch') return `切换标签页 ${text(args.tab)}`;
  if (action === 'tab_close') return '关闭标签页';
  if (action === 'dialog') return (args.decision === 'dismiss' || sub === 'dismiss') ? '取消弹窗' : '确认弹窗';
  if (args.url) return `访问 ${extractHostname(text(args.url)) || text(args.url)}`;
  return action ? `执行 ${action}` : '执行网页操作';
}

function describeBrowserAction(args: Record<string, any>): string {
  const base = describeBrowserCommands(args);
  const observe = text(args.observe);
  if (observe === 'both') return `${base} · 请求快照和截图`;
  if (observe === 'snapshot') return `${base} · 请求快照`;
  if (observe === 'none') return `${base} · 跳过补采`;
  return base;
}

export function describeArgs(tool: string, value: unknown) {
  const args = record(value);
  if (tool === 'agent_wait') return `等待 ${args.durationSeconds} 秒 · ${text(args.reason)}`;
  if (tool === 'task_plan') return text(args.objective);
  if (tool === 'task_progress') return `${text(args.stepId)} · ${args.status === 'blocked' ? '受阻' : '完成'}`;
  if (tool === 'task_create') {
    const label = text(args.title) || text(args.instruction).replace(/\s+/g, ' ').trim();
    return label ? (label.length > 64 ? `${label.slice(0, 64)}…` : label) : '启动后台任务';
  }
  if (tool === 'task_status') return text(args.taskId) ? `查询 ${text(args.taskId)}` : '查看全部后台任务';
  if (tool === 'task_cancel') return text(args.taskId) ? `取消 ${text(args.taskId)}` : '取消后台任务';
  if (tool === 'task_send') {
    const mode = args.type === 'follow_up' ? '顺延补充' : args.type === 'steer' ? '实时纠偏' : text(args.type);
    const target = text(args.taskId);
    const body = text(args.text).replace(/\s+/g, ' ').trim();
    const excerptBody = body.length > 48 ? `${body.slice(0, 48)}…` : body;
    return [mode, target, excerptBody ? `「${excerptBody}」` : ''].filter(Boolean).join(' · ') || '发送补充指令';
  }
  if (tool === 'task_resume') {
    const target = text(args.taskId);
    const body = text(args.instruction).replace(/\s+/g, ' ').trim();
    const excerptBody = body.length > 48 ? `${body.slice(0, 48)}…` : body;
    return [target, excerptBody].filter(Boolean).join(' · ') || '续跑后台任务';
  }
  if (tool === 'task_group') {
    const actionMap: Record<string, string> = {
      create: '创建任务组',
      add: '添加成员',
      seal: '封口等待汇聚',
      status: '查看状态',
      list: '列出任务组',
    };
    const action = actionMap[text(args.action)] ?? text(args.action);
    const label = text(args.title) || text(args.groupId);
    return [action, label].filter(Boolean).join(' · ') || '管理任务组';
  }
  if (tool === 'report_deliver_markdown') {
    return text(args.title) || text(args.fileName) || text(args.path) || '交付 Markdown 报告';
  }
  if (tool === 'ask_human') return `求助人类 · ${text(args.question)}`;
  if (tool === 'web_search') return `搜索「${text(args.query)}」`;
  if (tool === 'web_fetch') return `读取 ${text(args.url)}`;
  if (tool === 'phone_list_apps') return args.query ? `筛选「${args.query}」` : '列出可启动应用';
  if (tool === 'phone_tap') return `${({ long_press: '长按', double_tap: '双击' } as Record<string, string>)[text(args.kind)] || '点击'}截图 (${args.x}, ${args.y})`;
  if (tool === 'phone_key') return `执行按键 ${text(args.key)}`;
  if (tool === 'phone_input_text') return `输入「${text(args.text)}」`;
  if (tool === 'phone_scroll') return `${({ up: '向上', down: '向下', left: '向左', right: '向右' } as Record<string, string>)[text(args.direction)] || ''}滚动 ${args.distance ?? '—'} 屏`;
  if (tool === 'phone_drag') return `按住 ${args.holdMs ?? '—'} ms，拖动 ${args.durationMs ?? '—'} ms`;
  if (tool === 'browser_observe') return args.url ? `观察 ${extractHostname(text(args.url))}` : '获取当前网页画面与结构';
  if (tool === 'browser_act') return describeBrowserAction(args);
  if (tool === 'computer_bash') {
    const cmd = text(args.command).replace(/\s+/g, ' ').trim();
    return cmd ? (cmd.length > 80 ? `${cmd.slice(0, 80)}…` : cmd) : '运行命令';
  }
  if (tool === 'computer_read') {
    const path = text(args.path);
    const range = args.offset !== undefined || args.limit !== undefined
      ? ` (${args.offset ?? 1}${args.limit ? `+${args.limit}` : ''})` : '';
    return path ? `${path}${range}` : '读取文件';
  }
  if (tool === 'computer_write') {
    const path = text(args.path);
    const content = text(args.content);
    const lines = content ? content.split('\n').length : 0;
    return path ? `${path}${lines ? ` · ${lines} 行` : ''}` : '写入文件';
  }
  if (tool === 'computer_edit') return text(args.path) || '编辑文件';
  if (tool === 'computer_ls') return text(args.path) || '.';
  if (tool === 'computer_find') return [text(args.pattern), text(args.path)].filter(Boolean).join(' · ') || '查找文件';
  if (tool === 'computer_grep') return [text(args.pattern), text(args.path)].filter(Boolean).join(' · ') || '搜索代码';
  if (tool === 'artifact_save') return text(args.fileName) || text(args.browserDownload) || text(args.computerPath) || text(args.phoneObservationId) || '保存工件';
  if (tool === 'artifact_deliver') return text(args.fileName) || text(args.title) || text(args.browserDownload) || text(args.computerPath) || text(args.artifactId) || '交付文件';
  if (tool === 'artifact_use') {
    const target = args.target === 'browser' ? '浏览器' : args.target === 'computer' ? '工作区' : text(args.target);
    return [text(args.name) || text(args.artifactId), target ? `→ ${target}` : ''].filter(Boolean).join(' ') || '载入工件';
  }
  if (tool === 'memory_read') {
    const target = text(args.target);
    const range = args.offset !== undefined || args.limit !== undefined
      ? ` (${args.offset ?? 0}${args.limit ? `+${args.limit}` : ''})` : '';
    return target ? `${target}${range}` : '读取记忆';
  }
  if (tool === 'memory_grep') {
    const scope = args.scope === 'wiki' ? '知识库' : args.scope === 'skills' ? '技能库' : '';
    const query = text(args.query);
    return [query ? `检索「${query}」` : '检索记忆', scope].filter(Boolean).join(' · ');
  }
  if (tool === 'memory_note') {
    const mode = args.mode === 'remember' ? '永久记住' : args.mode === 'candidate' ? '候选记录' : text(args.mode);
    const body = text(args.content).replace(/\s+/g, ' ').trim();
    const excerptBody = body.length > 48 ? `${body.slice(0, 48)}…` : body;
    return [mode, excerptBody ? `「${excerptBody}」` : ''].filter(Boolean).join(' · ') || '记录记忆';
  }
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
  if (isBrowserTool(text(event.tool)) && !event.isError) {
    const obs = record(event.observation);
    const title = text(obs.title) || text(result.title);
    const host = extractHostname(text(obs.url) || text(result.url));
    if (title && host) return `${title} · ${host}`;
    if (title || host) return title || host;
  }
  if (event.tool === 'task_create' && !event.isError) {
    const task = record(result.task);
    const title = text(task.title) || text(result.title);
    const id = text(task.taskId) || text(result.taskId);
    if (title) return `已创建「${title}」`;
    if (id) return `已创建 ${id}`;
  }
  if (event.tool === 'task_status' && !event.isError) {
    if (Array.isArray(result.tasks)) return `${result.tasks.length} 个后台任务`;
    const task = record(result.task);
    const title = text(task.title) || text(result.title) || text(task.taskId) || text(result.taskId);
    const status = text(task.status) || text(result.status);
    if (title && status) return `${title} · ${status}`;
    if (status) return status;
  }
  if (event.tool === 'task_cancel' && !event.isError) {
    const outcome = text(result.outcome);
    if (outcome === 'cancelled') return '已取消';
    if (outcome === 'cancel_requested') return '已请求取消';
    if (outcome === 'already_finalizing') return '任务正在收尾中';
    if (outcome === 'already_terminal') return '任务已结束';
  }
  if (event.tool === 'task_send' && !event.isError) {
    if (result.accepted === false) {
      return result.reason === 'task_already_finished' ? '任务已结束，未送达' : text(result.message, '未送达');
    }
    const command = record(result.command);
    const stateLabels: Record<string, string> = {
      accepted: '已受理',
      queued_in_sdk: '已排入',
      applied: '已纳入上下文',
      unapplied: '未应用',
    };
    const state = stateLabels[text(command.state) || text(result.state)];
    if (state) return state;
  }
  if (event.tool === 'task_resume' && !event.isError) {
    const task = record(result.task);
    const title = text(task.title) || text(result.title) || text(task.taskId) || text(result.taskId);
    const runSeq = Number(task.runSeq ?? result.runSeq);
    if (title && Number.isFinite(runSeq) && runSeq > 0) return `已续跑「${title}」· run #${runSeq}`;
    if (Number.isFinite(runSeq) && runSeq > 0) return `已续跑 run #${runSeq}`;
    if (title) return `已续跑「${title}」`;
  }
  if (event.tool === 'task_group' && !event.isError) {
    if (Array.isArray(result.groups)) return `${result.groups.length} 个任务组`;
    const group = record(result.group);
    const title = text(group.title) || text(group.groupId) || text(result.groupId);
    const stateLabels: Record<string, string> = { open: '建组中', sealed: '等待齐备', batched: '已汇总' };
    const state = stateLabels[text(group.state) || text(result.state)];
    const summaryText = [title, state].filter(Boolean).join(' · ');
    if (summaryText) return summaryText;
  }
  if (event.tool === 'report_deliver_markdown' && !event.isError) {
    const name = text(result.name) || text(result.fileName) || text(result.title) || text(record(result.artifact).name);
    if (name) return `已交付 ${name}`;
  }
  if (event.tool === 'artifact_save' && !event.isError) {
    const name = text(result.name) || text(record(result.artifact).name);
    if (name) return `已保存 ${name}`;
  }
  if (event.tool === 'artifact_use' && !event.isError) {
    const path = text(result.path) || text(result.name);
    if (path) return `已载入 ${path}`;
  }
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
export interface EnvironmentSessionSummary {
  environment: 'browser' | 'phone';
  status: 'working' | 'done' | 'error';
  toolCalls: number;
  latestObservation?: ObservationReference;
  url?: string;
  title?: string;
  lastAction?: string;
}
export interface TaskReply {
  taskId: string; timestamp: string; state: 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
  segments: ReplySegment[]; activeMessageKey?: string; toolCalls: number; toolErrors: number;
  taskState?: { objective: string; steps: TaskStep[] };
  deliveredArtifacts?: ConversationFile[];
  subagentIds?: string[];
  environments?: EnvironmentSessionSummary[];
  wake?: { kind: string; title: string; summary?: string };
  note?: string; durationMs?: number;
}
export type ConversationItem = { type: 'user'; attachments?: ConversationFile[]; key: string; taskId: string; text: string; timestamp: string } | { type: 'reply'; reply: TaskReply };
export interface Projection {
  items: ConversationItem[]; observations: Record<string, ObservationReference>; screens: Record<string, { width: number; height: number }>;
  taps: Record<string, TapRecord[]>; webSources: WebSourceLookup;
  latestBrowserObservation?: ObservationReference;
  latestPhoneObservation?: ObservationReference;
  turns: number; calls: number; cache: number; input: number;
}

export type ProcessStepItem =
  | { kind: 'thinking'; id: string; text: string; streaming?: boolean }
  | { kind: 'tool'; id: string; card: ToolCall };

export type ReplyBlock =
  | { kind: 'process'; id: string; items: ProcessStepItem[]; environments: EnvironmentSessionSummary[] }
  | { kind: 'text'; id: string; message: ReplyMessage };

function hasObservationScreenshot(obs: ObservationReference, card?: ToolCall): boolean {
  if (obs.screenshotAvailable === false) return false;
  if (obs.screenshotAvailable === true) return true;
  return card?.modelOutput ? card.modelOutput.images > 0 : true;
}

function summarizeToolEnvironments(cards: ToolCall[]): EnvironmentSessionSummary[] {
  const order: ('browser' | 'phone')[] = [];
  const map = new Map<'browser' | 'phone', ToolCall[]>();
  for (const card of cards) {
    const env = isBrowserTool(card.tool) ? 'browser' : isPhoneTool(card.tool) ? 'phone' : undefined;
    if (!env) continue;
    let bucket = map.get(env);
    if (!bucket) {
      bucket = [];
      map.set(env, bucket);
      order.push(env);
    }
    bucket.push(card);
  }
  if (!order.length) return [];
  return order.map(environment => {
    const envCards = map.get(environment)!;
    let latestObservation: ObservationReference | undefined;
    let url: string | undefined;
    let title: string | undefined;
    for (const card of envCards) {
      const obs = card.afterObservation ?? card.observation;
      if (obs && (environment === 'browser' ? obs.kind === 'browser' || isBrowserTool(card.tool) : obs.kind !== 'browser')) {
        if (hasObservationScreenshot(obs, card) || !latestObservation) latestObservation = obs;
        if (obs.url) url = obs.url;
        if (obs.title) title = obs.title;
      }
      const res = record(card.result);
      if (typeof res.url === 'string' && res.url) url = res.url;
      if (typeof res.title === 'string' && res.title) title = res.title;
      if (environment === 'browser') {
        const args = record(card.args);
        if (typeof args.url === 'string' && args.url && !url) url = args.url;
      }
    }
    const last = envCards[envCards.length - 1];
    const hasRunning = envCards.some(card => card.status === 'running' || card.status === 'waiting');
    const status: EnvironmentSessionSummary['status'] =
      hasRunning ? 'working'
      : last?.status === 'error' ? 'error'
      : 'done';
    return {
      environment,
      status,
      toolCalls: envCards.length,
      latestObservation,
      url,
      title,
      lastAction: last ? (last.summary || last.initialSummary) : undefined,
    };
  });
}

function summarizeReplyEnvironments(reply: TaskReply): EnvironmentSessionSummary[] | undefined {
  const cards = reply.segments.flatMap(segment => segment.type === 'tool' ? [segment.tool] : []);
  const summaries = summarizeToolEnvironments(cards);
  return summaries.length > 0 ? summaries : undefined;
}

/** 按时间顺序将单轮回复切分为交错的执行过程块与正文文本块。 */
export function buildReplyBlocks(reply: TaskReply): ReplyBlock[] {
  const blocks: ReplyBlock[] = [];
  let currentProcess: { id: string; items: ProcessStepItem[]; toolCards: ToolCall[] } | null = null;

  const ensureProcess = (seedId: string) => {
    if (!currentProcess) {
      currentProcess = { id: seedId, items: [], toolCards: [] };
    }
    return currentProcess;
  };

  const flushProcess = () => {
    if (!currentProcess) return;
    if (currentProcess.items.length > 0) {
      blocks.push({
        kind: 'process',
        id: currentProcess.id,
        items: currentProcess.items,
        environments: summarizeToolEnvironments(currentProcess.toolCards),
      });
    }
    currentProcess = null;
  };

  for (const segment of reply.segments) {
    if (segment.type === 'message') {
      const msg = segment.message;
      if (msg.thinking?.trim()) {
        ensureProcess(`${msg.key}:process`).items.push({
          kind: 'thinking',
          id: `${msg.key}:thinking`,
          text: msg.thinking,
          streaming: msg.streaming,
        });
      }
      if (msg.text) {
        flushProcess();
        blocks.push({ kind: 'text', id: msg.key, message: msg });
      }
    } else {
      const card = segment.tool;
      const proc = ensureProcess(`${card.key}:process`);
      proc.items.push({ kind: 'tool', id: card.key, card });
      proc.toolCards.push(card);
    }
  }

  flushProcess();
  return blocks;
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
  let latestBrowserObservation: ObservationReference | undefined;
  let latestPhoneObservation: ObservationReference | undefined;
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
      items.push({ type: 'user', key: `user-${event.sequence}`, taskId: currentTaskId, text: text(event.text), timestamp: event.timestamp,
        attachments: Array.isArray(event.attachments) ? event.attachments.filter(isConversationFile) : undefined });
      continue;
    }
    const taskId = text(event.taskId, currentTaskId || 'unassigned');
    if (event.event === 'task_started') reply(taskId, event.timestamp);
    if (event.event === 'harness_context' && event.kind === 'subagent_report_wake' && taskId !== 'unassigned') {
      const value = reply(taskId, event.timestamp);
      value.wake = {
        kind: 'subagent_report_wake',
        title: text(event.title, '后台任务汇报唤醒'),
        summary: text(event.summary) || undefined,
      };
    }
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
      card.status = event.isError ? 'error' : 'done';
      // Pi SDK 在参数校验/拦截即时报错路径发射 tool_execution_end 时不带 durationMs，
      // 此时按起止时间戳差值补齐（保底 0ms），确保已结束的工具调用在时间线上收口，不一直拉虚线。
      const rawDuration = event.durationMs === undefined || event.durationMs === null ? NaN : Number(event.durationMs);
      const startMs = Date.parse(card.startedAt);
      const endMs = Date.parse(event.timestamp);
      card.durationMs = Number.isFinite(rawDuration)
        ? Math.max(0, rawDuration)
        : Number.isFinite(startMs) && Number.isFinite(endMs)
          ? Math.max(0, endMs - startMs)
          : 0;
      card.result = event.result;
      const modelOutput = record(event.modelOutput);
      if (typeof modelOutput.text === 'string') card.modelOutput = { text: modelOutput.text, images: Number(modelOutput.images) || 0 };
      card.summary = describeResult(event) || card.initialSummary;
      if (!event.isError && event.tool === 'task_create') {
        const result = record(event.result);
        const subagentId = text(result.taskId) || text(record(result.task).taskId);
        if (subagentId) {
          const ids = value.subagentIds ??= [];
          if (!ids.includes(subagentId)) ids.push(subagentId);
        }
      }
      if (event.tool === 'phone_tap') {
        const observationId = tapsByCall.get(card.callId);
        const tap = observationId ? taps[observationId]?.find(item => item.callId === card.callId) : undefined;
        if (tap) { tap.status = event.isError ? 'error' : 'ok'; tap.detail = card.summary; }
      }
      if (!event.isError && event.tool === 'artifact_deliver' && isConversationFile(event.result)) {
        const delivered = event.result;
        const list = (value.deliveredArtifacts ??= []);
        if (!list.some(item => item.artifactId === delivered.artifactId)) {
          list.push(delivered);
        }
      }
      if (!event.isError && event.tool === 'report_deliver_markdown') {
        const file = isConversationFile(event.result)
          ? event.result
          : isConversationFile(record(event.result).artifact)
            ? (record(event.result).artifact as ConversationFile)
            : undefined;
        if (file) {
          const list = (value.deliveredArtifacts ??= []);
          if (!list.some(item => item.artifactId === file.artifactId)) {
            list.push(file);
          }
        }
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
        if (reference.kind === 'browser' || isBrowserTool(text(event.tool))) {
          if (hasObservationScreenshot(reference, card) || !latestBrowserObservation) latestBrowserObservation = reference;
        } else latestPhoneObservation = reference;
        card.afterObservation = reference;
        const tapBase = event.tool === 'phone_tap' ? tapsByCall.get(card.callId) : undefined;
        card.observation = tapBase ? observations[tapBase] ?? reference : reference;
        card.taps = tapBase ? taps[tapBase] ?? [] : [];
      }
    }
    if (['task_completed', 'task_failed', 'task_cancelled', 'task_interrupted'].includes(event.event)) finish(event, reply(taskId, event.timestamp));
  }
  for (const value of replies.values()) {
    value.environments = summarizeReplyEnvironments(value);
  }
  return {
    items, observations, screens, taps, webSources: buildWebSourceIndex(collectedSources),
    latestBrowserObservation, latestPhoneObservation, turns, calls, cache, input,
  };
}

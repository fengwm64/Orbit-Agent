import { renderMarkdown } from './markdown.mjs';
import { replyMetrics } from './reply-metrics.mjs';
import { createMessageActions } from './message-actions.mjs';
import { ScrollFollow } from './scroll-follow.mjs';
export { renderMarkdown, parseMarkdown } from './markdown.mjs';
export { replyMetrics } from './reply-metrics.mjs';
export { ModelSelector } from './model-selector.mjs';
export { MessageEditor } from './message-editor.mjs';
export { PhoneLayout } from './phone-layout.mjs';

export const toolLabels = {
  agent_wait: ['◷', 'agent_wait'],
  phone_observe: ['◎', 'phone_observe'], phone_tap: ['↖', 'phone_tap'],
  phone_key: ['⌨', 'phone_key'],
  phone_open_app: ['▣', 'phone_open_app'], phone_input_text: ['⌨', 'phone_input_text'], phone_swipe: ['↕', 'phone_swipe'],
  phone_drag: ['↔', 'phone_drag'],
  task_state: ['☷', 'task_state'],
  phone_apps: ['▦', 'phone_apps'], roll_dice: ['⚄', 'roll_dice'],
};
const time = timestamp => new Date(timestamp).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
export const duration = ms => ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
const stringify = value => JSON.stringify(value, null, 2) ?? '—';
function element(tag, className, text) {
  const node = document.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = text; return node;
}
const tokenCount = value => value === undefined ? '—' : value.toLocaleString('en-US');
function renderReplyMetrics(container, event, streaming = false) {
  const metrics = replyMetrics(event);
  const elapsed = metrics.durationMs === undefined ? (streaming ? '生成中' : '—')
    : `${metrics.estimated ? '≈' : ''}${duration(metrics.durationMs)}`;
  const items = [
    [`耗时 ${elapsed}`, metrics.estimated ? '历史事件按模型请求开始至消息结束的时间估算；不含之前的工具执行。'
      : '本次模型调用从请求开始到回复结束的耗时；不含之前的工具执行。'],
    [`Input ${tokenCount(metrics.input)}`, '本次模型调用的输入总 tokens，包含缓存读取与写入。'],
    [`Output ${tokenCount(metrics.output)}`, '本次模型调用的输出 tokens。'],
    [`Cache ${tokenCount(metrics.cacheRead)}`, `本次模型调用命中的缓存读取 tokens，已计入 Input。缓存写入：${tokenCount(metrics.cacheWrite)}。`],
  ];
  container.replaceChildren(...items.map(([text, title]) => {
    const item = element('span', 'reply-metric', text); item.title = title; return item;
  }));
}

export function describeArgs(tool, args = {}) {
  if (tool === 'agent_wait') return `等待 ${args.durationMs / 1000} 秒 · ${args.reason}`;
  if (tool === 'phone_apps') return args.query ? `筛选「${args.query}」` : '列出可启动应用';
  if (tool === 'phone_tap') return `${({ long_press: '长按', double_tap: '双击' })[args.kind] || '点击'}屏幕 (${args.x}, ${args.y})`;
  if (tool === 'phone_key') return `执行按键 ${args.key}`;
  if (tool === 'phone_input_text') return `输入「${args.text ?? ''}」`;
  if (args.packageName) return args.appName || args.packageName;
  if (args.reason) return args.reason;
  if (tool === 'phone_observe') return '读取当前界面截图';
  if (tool === 'phone_swipe') return '执行一次滑动手势';
  if (tool === 'phone_drag') return `按住 ${args.holdMs ?? '—'} ms，拖动 ${args.durationMs ?? '—'} ms`;
  return Object.entries(args).map(([key, value]) => `${key}: ${typeof value === 'object' ? JSON.stringify(value) : value}`).join(' · ') || '等待执行结果';
}
function describeResult(event) {
  const result = event.result;
  if (result?.error?.message) return result.error.message;
  if (event.tool === 'agent_wait' && !event.isError) return `已等待 ${duration(result?.elapsedMs)} · ${result?.reason || ''}`;
  if (event.tool === 'phone_apps' && Array.isArray(result?.apps)) return `${result.apps.length} 个应用`;
  if (result?.kind === 'phone_observation') return `${result.components.length} 个组件 · ${result.app?.appName || result.app?.packageName || '未知应用'} · ${result.consistency === 'inconsistent' ? '树图不一致' : result.stability === 'unsettled' ? '只读观察' : result.stability === 'partially_stable' ? '部分区域稳定' : ({ paired: '树与截图', accessibility_only: '仅无障碍', screenshot_only: '仅截图' })[result.sourceMode] || '观察'}`;
  if (result?.navigation?.message) return result.navigation.message;
  if (result?.status === 'completed' && result.observationStatus === 'unavailable') return `动作已完成，后观察不可用：${result.observationError?.message || '请核验当前界面'}`;
  if (result?.observationStatus === 'ready' && result.observationMeta?.attempts > 1) return `动作已完成，后观察经 ${result.observationMeta.attempts} 次采集恢复`;
  if (event.isError && Array.isArray(result)) return result.filter(part => part.type === 'text').map(part => part.text).join(' ');
  if (result?.status === 'unknown') return '结果未知，请勿重复执行';
  if (event.isError) return result?.status === 'rejected' ? '已拒绝' : '工具错误';
  return '';
}

export class Conversation {
  tools = new Map();
  messages = new Map();
  replies = new Map();
  screens = new Map();
  entries = [];
  latest = 0;
  currentTaskId;
  editingEnabled = false;
  constructor(container, jump, { onObservation, onEdit, onTap } = {}) {
    this.onObservation = onObservation;
    this.onEdit = onEdit;
    this.onTap = onTap;
    this.container = container;
    this.jump = jump;
    this.content = container.querySelector(':scope > .conversation-content');
    if (!this.content) {
      this.content = element('div', 'conversation-content');
      this.content.append(...container.childNodes); container.append(this.content);
    }
    this.scroller = new ScrollFollow(container, this.content, jump);
  }
  scroll() { this.scroller.scroll(); }
  setEditingEnabled(enabled) {
    this.editingEnabled = enabled;
    for (const message of this.messages.values()) message.actions?.setEditingEnabled(enabled);
  }
  rewind(beforeSequence) {
    const entries = this.entries.filter(event => event.sequence < beforeSequence && event.event !== 'history_rewound');
    const latest = this.latest;
    this.clear(); this.latest = 0;
    for (const event of entries) this.apply(event);
    this.latest = latest;
  }
  clear() {
    for (const message of this.messages.values()) {
      if (message.renderFrame !== undefined) cancelAnimationFrame(message.renderFrame);
      message.actions?.dispose();
    }
    this.container.querySelectorAll('.chat-message').forEach(node => node.remove());
    this.tools.clear(); this.messages.clear(); this.replies.clear(); this.screens.clear(); this.entries = [];
    this.currentTaskId = undefined;
    document.querySelector('#welcome').hidden = false;
    this.scroller.reset();
  }
  append(node) {
    document.querySelector('#welcome').hidden = true;
    this.content.append(node);
    this.scroll();
  }
  taskId(event) { return event.taskId || this.currentTaskId || 'unassigned'; }
  reply(id, timestamp) {
    if (this.replies.has(id)) return this.replies.get(id);
    const node = element('article', 'chat-message assistant task-reply');
    node.dataset.taskId = id; node.dataset.state = 'running';
    const heading = element('div', 'message-heading');
    heading.append(element('span', 'avatar', '✳'), element('span', '', 'Orbit'), element('time', 'message-time', time(timestamp)));
    const bubble = element('div', 'message-bubble');
    const metrics = element('div', 'reply-metrics'); metrics.setAttribute('aria-label', '当前模型回复统计');
    renderReplyMetrics(metrics, undefined, true);
    const process = element('details', 'execution-process'); process.open = true; process.hidden = true;
    const toggle = element('summary', 'process-summary');
    const count = element('span', 'process-count');
    const status = element('span', 'process-status', '执行中');
    toggle.append(element('span', 'process-chevron', '›'), element('span', 'process-title', '执行过程'), count, status);
    const steps = element('div', 'execution-steps');
    process.append(toggle, steps);
    const answer = element('div', 'reply-answer');
    const note = element('div', 'run-note'); note.hidden = true;
    bubble.append(metrics, process, answer, note); node.append(heading, bubble);
    const reply = { id, node, bubble, metrics, process, count, status, steps, answer, note,
      activeMessage: undefined, toolCalls: 0, toolErrors: 0, finished: false };
    this.replies.set(id, reply); this.append(node);
    return reply;
  }
  processSummary(reply) {
    reply.process.hidden = reply.steps.childElementCount === 0;
    reply.count.textContent = reply.toolCalls ? `${reply.toolCalls} 次工具调用${reply.toolErrors ? ` · ${reply.toolErrors} 次错误` : ''}` : `${reply.steps.childElementCount} 个步骤`;
  }
  archiveMessage(reply) {
    const message = reply.activeMessage;
    if (!message) return;
    message.node.classList.add('intermediate-message'); message.metrics.hidden = false;
    reply.steps.append(message.node);
    reply.activeMessage = undefined;
    this.processSummary(reply);
  }
  message(key, role, text, timestamp, streaming = false, telemetry, reply) {
    if (!this.messages.has(key)) {
      const body = element('div', 'message-text');
      let node, metrics, actions;
      if (role === 'assistant') {
        reply ??= this.reply(telemetry?.taskId || key, timestamp);
        this.archiveMessage(reply);
        node = element('div', 'assistant-message');
        metrics = element('div', 'reply-metrics message-metrics'); metrics.hidden = true;
        metrics.setAttribute('aria-label', '该步骤的模型回复统计');
        node.append(metrics, body); reply.answer.append(node);
      } else {
        node = element('article', 'chat-message user');
        const heading = element('div', 'message-heading');
        heading.append(element('span', '', '你'), element('time', 'message-time', time(timestamp)));
        actions = createMessageActions({ getText: () => this.messages.get(key).text,
          onEdit: this.onEdit && (() => this.onEdit({ text: this.messages.get(key).text, taskId: telemetry.taskId })) });
        actions.setEditingEnabled(this.editingEnabled);
        node.dataset.taskId = telemetry.taskId;
        node.append(heading, body, actions.node); this.append(node);
      }
      const message = { node, body, metrics, reply, actions, text: '', renderFrame: undefined };
      this.messages.set(key, message);
      if (reply) reply.activeMessage = message;
    }
    const message = this.messages.get(key);
    message.text = text;
    message.node.classList.toggle('streaming', streaming);
    if (message.metrics && (!streaming || !message.metrics.childElementCount)) renderReplyMetrics(message.metrics, telemetry, streaming);
    if (message.reply) renderReplyMetrics(message.reply.metrics, telemetry, streaming);
    const render = () => {
      message.renderFrame = undefined;
      if (role === 'user') message.body.textContent = message.text;
      else renderMarkdown(message.body, message.text);
      this.scroll();
    };
    if (streaming) {
      if (message.renderFrame === undefined) message.renderFrame = requestAnimationFrame(render);
    } else {
      if (message.renderFrame !== undefined) cancelAnimationFrame(message.renderFrame);
      render();
    }
  }
  tool(event, reply) {
    const key = `${reply.id}:${event.toolCallId}`;
    if (this.tools.has(key)) return this.tools.get(key);
    this.archiveMessage(reply);
    const [icon] = toolLabels[event.tool] || ['◇', event.tool];
    const node = element('details', 'tool-card running'); node.dataset.callId = event.toolCallId;
    const heading = element('summary');
    const copy = element('div', 'tool-copy');
    const summary = element('div', 'tool-summary', event.args === undefined ? '调用参数未保留' : describeArgs(event.tool, event.args));
    copy.append(element('div', 'tool-title', event.tool), summary);
    const elapsed = element('span', 'tool-time');
    const outcome = element('span', 'tool-outcome', '执行中');
    heading.append(element('span', 'tool-icon', icon), copy, elapsed, outcome);
    const details = element('div', 'tool-details');
    const result = element('pre', '', '等待结果…');
    details.append(element('div', 'detail-label', `${event.tool} · 参数`),
      element('pre', '', event.args === undefined ? '未保留开始事件，无法查看参数。' : stringify(event.args)),
      element('div', 'detail-label', '执行结果'), result);
    node.append(heading, details);
    const card = { node, summary, initialSummary: summary.textContent, elapsed, outcome, result, reply, ended: false };
    this.tools.set(key, card); reply.steps.append(node); reply.toolCalls++;
    this.processSummary(reply); this.scroll();
    return card;
  }
  finish(event, reply) {
    reply.finished = true;
    const completed = event.event === 'task_completed';
    reply.node.dataset.state = completed ? 'completed' : event.event === 'task_cancelled' ? 'cancelled' : 'failed';
    reply.status.textContent = completed ? '已结束' : event.event === 'task_cancelled' ? '已停止' : '未完成';
    for (const message of this.messages.values()) {
      if (message.reply !== reply) continue;
      if (message.node.classList.contains('streaming')) {
        if (message.renderFrame !== undefined) {
          cancelAnimationFrame(message.renderFrame); message.renderFrame = undefined;
          renderMarkdown(message.body, message.text);
        }
        renderReplyMetrics(message.metrics);
        if (reply.activeMessage === message) renderReplyMetrics(reply.metrics);
      }
      message.node.classList.remove('streaming');
    }
    for (const card of this.tools.values()) if (card.reply === reply && !card.ended) {
      card.node.classList.remove('running'); card.outcome.textContent = '已中断';
      card.summary.textContent = '未收到结束事件，结果未确认';
    }
    this.processSummary(reply);
    // 只折叠本轮执行过程，最终答复保持可见；失败/停止时保留过程便于检查。
    reply.process.open = !completed;
    reply.note.hidden = false;
    reply.note.classList.toggle('error', event.event === 'task_failed');
    reply.note.textContent = completed ? `${event.turns} 轮 · ${event.toolCalls} 次工具调用 · ${duration(event.durationMs)}${event.toolErrors ? ` · ${event.toolErrors} 次工具错误` : ''}`
      : event.event === 'task_cancelled' ? '已停止本轮任务；已经提交的手机动作不会撤销。' : `本轮未完成：${event.message}`;
    this.scroll();
  }
  apply(event) {
    if (event.sequence <= this.latest) return false;
    this.latest = event.sequence; this.entries.push(event);
    if (event.event === 'session_reset') { this.clear(); return true; }
    if (event.event === 'history_rewound') {
      this.rewind(event.beforeSequence); this.entries.push(event); return true;
    }
    if (event.event === 'user_message') {
      this.scroller.reset();
      this.currentTaskId = event.taskId || `task-${event.sequence}`;
      this.message(`user-${event.sequence}`, 'user', event.text, event.timestamp, false, event);
    }
    const taskId = this.taskId(event);
    const key = `${taskId}-${event.messageId}`;
    if (event.event === 'task_started') this.reply(taskId, event.timestamp);
    if (event.event === 'assistant_delta') {
      const existing = this.messages.get(key)?.text || '';
      this.message(key, 'assistant', existing + event.delta, event.timestamp, true, undefined, this.reply(taskId, event.timestamp));
    }
    if (event.event === 'assistant_message') {
      const reply = this.reply(taskId, event.timestamp);
      if (event.text || this.messages.has(key)) {
        const text = event.text || (['error', 'aborted'].includes(event.stopReason) ? this.messages.get(key)?.text : '') || '';
        this.message(key, 'assistant', text, event.timestamp, false, event, reply);
        if (event.stopReason === 'toolUse') this.archiveMessage(reply);
      } else renderReplyMetrics(reply.metrics, event);
    }
    if (event.event === 'tool_execution_start') {
      this.tool(event, this.reply(taskId, event.timestamp));
      if (event.tool === 'phone_tap') this.onTap?.({ ...event.args, screen: this.screens.get(event.args?.observationId), timestamp: event.timestamp });
    }
    if (event.event === 'tool_execution_update' && event.tool === 'agent_wait') {
      const card = this.tool(event, this.reply(taskId, event.timestamp));
      card.outcome.textContent = '等待中'; card.summary.textContent = describeArgs(event.tool, event.result);
      card.result.textContent = stringify(event.result); this.scroll();
    }
    if (event.event === 'tool_execution_end') {
      const reply = this.reply(taskId, event.timestamp);
      const card = this.tool(event, reply);
      if (!card.ended && event.isError) reply.toolErrors++;
      card.ended = true; card.node.classList.remove('running'); card.node.classList.toggle('error', event.isError);
      card.outcome.textContent = event.isError ? '需恢复' : '已返回';
      card.elapsed.textContent = event.durationMs === undefined ? '' : duration(event.durationMs);
      card.summary.textContent = describeResult(event) || card.initialSummary; card.result.textContent = stringify(event.result);
      if (event.observation?.snapshotId && event.observation.screen) {
        this.screens.set(event.observation.snapshotId, event.observation.screen);
        if (this.screens.size > 64) this.screens.delete(this.screens.keys().next().value);
      }
      if (event.observation && !card.node.querySelector('.view-observation')) {
        const button = element('button', 'view-observation', '查看布局 ↗');
        button.type = 'button'; button.setAttribute('aria-label', '查看本次无障碍观察布局');
        button.addEventListener('click', click => {
          click.preventDefault(); click.stopPropagation(); this.onObservation?.(event.observation);
        });
        card.node.querySelector('summary').append(button);
      }
      this.processSummary(reply); this.scroll();
    }
    if (['task_completed', 'task_failed', 'task_cancelled'].includes(event.event)) this.finish(event, this.reply(taskId, event.timestamp));
    return true;
  }
}

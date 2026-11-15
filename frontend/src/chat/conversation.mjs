import { renderMarkdown } from './markdown.mjs';
import { createMessageActions } from './message-actions.mjs';
import { ScrollFollow } from './scroll-follow.mjs';
export { renderMarkdown, parseMarkdown } from './markdown.mjs';
export { ModelSelector } from './model-selector.mjs';
export { MessageEditor } from './message-editor.mjs';
export { PhoneLayout } from './phone-layout.mjs';

export const toolLabels = {
  agent_wait: ['◷', 'agent_wait'],
  ask_human: ['✋', 'ask_human'],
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

export function describeArgs(tool, args = {}) {
  if (tool === 'agent_wait') return `等待 ${args.durationMs / 1000} 秒 · ${args.reason}`;
  if (tool === 'ask_human') return `求助人类 · ${args.question}`;
  if (tool === 'phone_apps') return args.query ? `筛选「${args.query}」` : '列出可启动应用';
  if (tool === 'phone_tap') return `${({ long_press: '长按', double_tap: '双击' })[args.kind] || '点击'}截图 (${args.x}, ${args.y})`;
  if (tool === 'phone_key') return `执行按键 ${args.key}`;
  if (tool === 'phone_input_text') return `输入「${args.text ?? ''}」`;
  if (args.packageName) return args.appName || args.packageName;
  if (args.reason) return args.reason;
  if (tool === 'phone_observe') return '读取当前界面截图';
  if (tool === 'phone_swipe') return '执行一次滑动手势';
  if (tool === 'phone_drag') return `按住 ${args.holdMs ?? '—'} ms，拖动 ${args.durationMs ?? '—'} ms`;
  return Object.entries(args).map(([key, value]) => `${key}: ${typeof value === 'object' ? JSON.stringify(value) : value}`).join(' · ') || '等待执行结果';
}

/** 只描述模型真正收到的字段：应用、截图尺寸与可操作状态。 */
function describeResult(event) {
  const result = event.result;
  if (result?.error?.message) return result.error.message;
  if (event.tool === 'agent_wait' && !event.isError) return `已等待 ${duration(result?.elapsedMs)} · ${result?.reason || ''}`;
  if (event.tool === 'ask_human' && !event.isError) return `已收到回答「${result?.answer || ''}」`;
  if (event.tool === 'phone_apps' && Array.isArray(result?.apps)) return `${result.apps.length} 个应用`;
  if (result?.kind === 'phone_observation') {
    const app = result.app?.appName || result.app?.packageName || '未知应用';
    const size = result.image ? `${result.image.width} × ${result.image.height}` : '截图不可用';
    const state = result.actionable === false ? '只读观察'
      : result.stability === 'partially_stable' ? '局部动态 · 静止区域可操作' : '可操作';
    return `${app} · ${size} · ${state}`;
  }
  if (result?.navigation?.message) return result.navigation.message;
  if (result?.status === 'completed' && result.observationStatus === 'unavailable') return `动作已完成，后观察不可用：${result.observationError?.message || '请核验当前界面'}`;
  if (result?.observationStatus === 'ready' && result.observationMeta?.attempts > 1) return `动作已完成，后观察经 ${result.observationMeta.attempts} 次采集恢复`;
  if (event.isError && Array.isArray(result)) return result.filter(part => part.type === 'text').map(part => part.text).join(' ');
  if (result?.status === 'unknown') return '结果未知，请勿重复执行';
  if (event.isError) return result?.status === 'rejected' ? '已拒绝' : '工具错误';
  return '';
}

function renderTaskList(reply, state) {
  const targets = Array.isArray(state?.targets) ? state.targets : [];
  const done = targets.filter(target => target.status === 'done').length;
  let node = reply.taskList;
  if (!node) {
    node = element('details', 'task-list'); node.open = true;
    reply.taskList = node;
    reply.bubble.prepend(node);
  }
  const heading = element('summary', 'task-list-heading');
  heading.append(element('span', 'task-list-title', '任务列表'),
    element('span', 'task-list-progress', `${done}/${targets.length}`),
    element('span', 'task-list-chevron', '⌃'));
  const body = element('div', 'task-list-body');
  const allDone = targets.length > 0 && done === targets.length;
  body.append(element('p', 'task-list-state', allDone ? '所有任务已完成' : state?.objective || '进行中'));
  const list = element('ul', 'task-list-items');
  for (const target of targets) {
    const item = element('li', `task-item ${target.status || 'pending'}`);
    const mark = element('span', 'task-mark', target.status === 'done' ? '✓' : target.status === 'needs_recovery' ? '!' : '○');
    const label = element('span', 'task-label', target.label || target.key);
    if (target.note) label.title = target.note;
    item.append(mark, label);
    list.append(item);
  }
  body.append(list);
  node.replaceChildren(heading, body);
}

export class Conversation {
  tools = new Map();
  messages = new Map();
  replies = new Map();
  screens = new Map();
  taps = new Map();
  tapsByCall = new Map();
  observationsById = new Map();
  entries = [];
  latest = 0;
  currentTaskId;
  editingEnabled = false;
  constructor(container, jump, { onObservation, onEdit, onTap, onAnswer } = {}) {
    this.onObservation = onObservation;
    this.onEdit = onEdit;
    this.onTap = onTap;
    this.onAnswer = onAnswer;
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
    this.taps.clear(); this.tapsByCall.clear(); this.observationsById.clear();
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
    const process = element('details', 'execution-process'); process.open = true; process.hidden = true;
    const toggle = element('summary', 'process-summary');
    const count = element('span', 'process-count');
    const status = element('span', 'process-status', '执行中');
    toggle.append(element('span', 'process-chevron', '›'), element('span', 'process-title', '执行过程'), count, status);
    const steps = element('div', 'execution-steps');
    process.append(toggle, steps);
    const answer = element('div', 'reply-answer');
    const note = element('div', 'run-note'); note.hidden = true;
    bubble.append(process, answer, note); node.append(heading, bubble);
    const reply = { id, node, bubble, process, count, status, steps, answer, note,
      activeMessage: undefined, toolCalls: 0, toolErrors: 0, finished: false, taskList: undefined };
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
    message.node.classList.add('intermediate-message');
    reply.steps.append(message.node);
    reply.activeMessage = undefined;
    this.processSummary(reply);
  }
  message(key, role, text, timestamp, streaming = false, telemetry, reply) {
    if (!this.messages.has(key)) {
      const body = element('div', 'message-text');
      let node, actions;
      if (role === 'assistant') {
        reply ??= this.reply(telemetry?.taskId || key, timestamp);
        this.archiveMessage(reply);
        node = element('div', 'assistant-message');
        node.append(body); reply.answer.append(node);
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
      const message = { node, body, reply, actions, text: '', renderFrame: undefined };
      this.messages.set(key, message);
      if (reply) reply.activeMessage = message;
    }
    const message = this.messages.get(key);
    message.text = text;
    message.node.classList.toggle('streaming', streaming);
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
    const outcome = element('span', 'tool-outcome', '执行中');
    heading.append(element('span', 'tool-icon', icon), copy, outcome);
    const details = element('div', 'tool-details');
    const result = element('pre', '', '等待结果…');
    details.append(element('div', 'detail-label', `${event.tool} · 参数`),
      element('pre', '', event.args === undefined ? '未保留开始事件，无法查看参数。' : stringify(event.args)),
      element('div', 'detail-label', '执行结果'), result);
    const elapsed = element('span', 'tool-time');
    node.append(heading, details, elapsed);
    const card = { node, summary, initialSummary: summary.textContent, elapsed, outcome, result, reply, ended: false,
      callId: event.toolCallId, questionPanel: undefined, answered: false };
    this.tools.set(key, card); reply.steps.append(node); reply.toolCalls++;
    this.processSummary(reply); this.scroll();
    return card;
  }
  /** ask_human 的问题卡片：问题正文 + 选项按钮组或自由输入，提交后锁定。 */
  renderQuestion(card, asking) {
    const panel = element('div', 'ask-panel');
    panel.append(element('p', 'ask-question', asking.question));
    const form = element('form', 'ask-form');
    const submit = answer => void this.submitAnswer(card, answer);
    if (Array.isArray(asking.options) && asking.options.length > 0) {
      const options = element('div', 'ask-options');
      for (const option of asking.options) {
        const button = element('button', 'ask-option', option);
        button.type = 'button';
        button.addEventListener('click', () => submit(option));
        options.append(button);
      }
      form.append(options);
    }
    const row = element('div', 'ask-input-row');
    const input = element('textarea', 'ask-input');
    input.rows = 2;
    input.placeholder = asking.options ? '或输入其他回答…' : '输入你的回答…';
    const send = element('button', 'ask-submit', '提交回答');
    send.type = 'submit';
    row.append(input, send);
    form.append(row, element('p', 'ask-error'));
    form.addEventListener('submit', event => {
      event.preventDefault();
      const value = input.value.trim();
      if (value) submit(value);
    });
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); form.requestSubmit(); }
    });
    panel.append(form);
    card.questionPanel = panel;
    card.node.append(panel);
    card.node.open = true;
    card.node.classList.add('asking');
    input.focus();
    this.scroll();
  }
  async submitAnswer(card, answer) {
    if (card.answered || !card.questionPanel) return;
    const panel = card.questionPanel;
    panel.classList.add('submitting');
    panel.classList.remove('has-error');
    try {
      await this.onAnswer?.({ toolCallId: card.callId, answer });
      this.lockQuestion(card, answer);
    } catch (error) {
      panel.classList.remove('submitting');
      panel.classList.add('has-error');
      panel.querySelector('.ask-error').textContent = error?.message || '提交失败，请重试。';
    }
  }
  /** 锁定问题卡片并展示最终回答；任务结束或回放历史时也会进入此状态。 */
  lockQuestion(card, answer) {
    if (card.answered || !card.questionPanel) return;
    card.answered = true;
    const panel = card.questionPanel;
    panel.classList.remove('submitting', 'has-error');
    panel.classList.add('answered');
    panel.querySelector('.ask-form')?.remove();
    const reply = element('div', 'ask-answer');
    reply.append(element('span', 'ask-answer-label', '你的回答'), element('span', 'ask-answer-text', answer));
    panel.append(reply);
    card.node.classList.remove('asking');
    this.scroll();
  }
  finish(event, reply) {
    reply.finished = true;
    const completed = event.event === 'task_completed';
    reply.node.dataset.state = completed ? 'completed' : event.event === 'task_cancelled' ? 'cancelled' : 'failed';
    reply.status.textContent = completed ? '已结束' : event.event === 'task_cancelled' ? '已停止' : '未完成';
    for (const message of this.messages.values()) {
      if (message.reply !== reply) continue;
      if (message.node.classList.contains('streaming') && message.renderFrame !== undefined) {
        cancelAnimationFrame(message.renderFrame); message.renderFrame = undefined;
        renderMarkdown(message.body, message.text);
      }
      message.node.classList.remove('streaming');
    }
    for (const card of this.tools.values()) if (card.reply === reply && !card.ended) {
      card.node.classList.remove('running'); card.outcome.textContent = '已中断';
      card.summary.textContent = '未收到结束事件，结果未确认';
      if (card.questionPanel && !card.answered) this.lockQuestion(card, '（任务已结束，未收到回答）');
    }
    this.processSummary(reply);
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
      }
    }
    if (event.event === 'tool_execution_start') {
      this.tool(event, this.reply(taskId, event.timestamp));
      if (event.tool === 'phone_tap') {
        const args = event.args || {};
        this.onTap?.({ ...args, image: this.screens.get(args.observationId), timestamp: event.timestamp });
        if (args.observationId) {
          const list = this.taps.get(args.observationId) ?? [];
          list.push({ callId: event.toolCallId, x: Number(args.x), y: Number(args.y), kind: args.kind || 'tap', status: 'running', detail: '' });
          this.taps.set(args.observationId, list);
          this.tapsByCall.set(event.toolCallId, args.observationId);
        }
      }
    }
    if (event.event === 'tool_execution_update' && event.tool === 'agent_wait') {
      const card = this.tool(event, this.reply(taskId, event.timestamp));
      card.outcome.textContent = '等待中'; card.summary.textContent = describeArgs(event.tool, event.result);
      card.result.textContent = stringify(event.result); this.scroll();
    }
    if (event.event === 'tool_execution_update' && event.tool === 'ask_human' && event.result?.phase === 'asking') {
      const card = this.tool(event, this.reply(taskId, event.timestamp));
      card.outcome.textContent = '等待你的回答'; card.summary.textContent = describeArgs(event.tool, event.args ?? { question: event.result.question });
      card.result.textContent = stringify(event.result);
      if (!card.questionPanel) this.renderQuestion(card, event.result);
    }
    if (event.event === 'tool_execution_end') {
      const reply = this.reply(taskId, event.timestamp);
      const card = this.tool(event, reply);
      if (!card.ended && event.isError) reply.toolErrors++;
      card.ended = true; card.node.classList.remove('running'); card.node.classList.toggle('error', event.isError);
      card.outcome.textContent = event.isError ? '需恢复' : '已返回';
      card.elapsed.textContent = event.durationMs === undefined ? '' : `耗时 ${duration(event.durationMs)}`;
      const outcomeText = describeResult(event) || card.initialSummary;
      card.summary.textContent = outcomeText; card.result.textContent = stringify(event.result);
      if (event.tool === 'phone_tap') {
        for (const list of this.taps.values()) {
          const tap = list.find(item => item.callId === event.toolCallId);
          if (tap) { tap.status = event.isError ? 'error' : 'ok'; tap.detail = outcomeText; }
        }
      }
      if (event.tool === 'task_state' && event.result?.kind === 'task_state') renderTaskList(reply, event.result);
      if (event.tool === 'ask_human' && card.questionPanel && !card.answered) {
        // 回放历史或回答已在别处提交：直接以记录的回答锁定。
        this.lockQuestion(card, event.result?.answer || '（未收到回答）');
      }
      if (event.observation?.observationId) {
        this.observationsById.set(event.observation.observationId, event.observation);
        if (event.observation.image) {
          this.screens.set(event.observation.observationId, event.observation.image);
          if (this.screens.size > 64) this.screens.delete(this.screens.keys().next().value);
        }
      }
      if (event.observation && !card.node.querySelector('.view-observation')) {
        // 点击卡片直接打开「点击所依据的那张观察」，才能看到标记落在哪里。
        const tapBase = event.tool === 'phone_tap' ? this.tapsByCall.get(event.toolCallId) : undefined;
        const reference = tapBase ? (this.observationsById.get(tapBase) ?? event.observation) : event.observation;
        const button = element('button', 'view-observation', tapBase ? '查看点击位置 ↗' : '查看观察结果 ↗');
        button.type = 'button';
        button.setAttribute('aria-label', tapBase ? '查看本次点击在观察截图上的位置' : '查看本次模型收到的观察结果');
        button.addEventListener('click', click => {
          click.preventDefault(); click.stopPropagation();
          this.onObservation?.(reference, this.taps.get(reference?.observationId) ?? []);
        });
        card.node.querySelector('summary').append(button);
      }
      this.processSummary(reply); this.scroll();
    }
    if (['task_completed', 'task_failed', 'task_cancelled'].includes(event.event)) this.finish(event, this.reply(taskId, event.timestamp));
    return true;
  }
}

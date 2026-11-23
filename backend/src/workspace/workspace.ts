import { clampThinkingLevel, thinkingLevels, type ThinkingLevel } from '../agent/thinking.js';
import { RequestStore } from '../diagnostics/request-store.js';
import { randomUUID } from 'node:crypto';
import type { AgentSession, SessionManager } from '@earendil-works/pi-coding-agent';
import type { ConversationStore } from './conversation-store.js';
import type { EventWriter } from '../agent/events.js';
import { runTask } from '../tasks/run-task.js';
import { ObservationStore } from './observations.js';
import type { VisibleObservation } from '../diagnostics/tool-observation.js';
import type { ModelChoice } from '../agent/model-choices.js';
import { providerForModel } from '../app/model-config.js';
import type { AskHumanChannel } from '../tools/ask-human.js';

export interface WorkspaceAgent {
  session: AgentSession;
  resetContext?(): void;
  dispose(): Promise<void>;
}
export interface WorkspaceEvent {
  sequence: number;
  timestamp: string;
  event: string;
  taskId?: string;
  [key: string]: unknown;
}
export type TaskStatus = 'idle' | 'preparing' | 'running' | 'waiting' | 'cancelling' | 'completed' | 'failed' | 'cancelled' | 'interrupted';

/** 一个工作台对应一个 Pi 会话；任务串行，断开浏览器不打断任务。 */
export class Workspace {
  private readonly workspaceId = randomUUID();
  private agent?: WorkspaceAgent;
  private controller?: AbortController;
  private job?: Promise<void>;
  private resetting = false;
  private closed = false;
  private sequence = 0;
  private evictedThrough = 0;
  private readonly listeners = new Set<(event: WorkspaceEvent) => void>();
  private journal: WorkspaceEvent[] = [];
  private readonly checkpoints = new Map<string, string>();
  private readonly requests: RequestStore;
  private readonly observations: ObservationStore;
  private status: TaskStatus = 'idle';
  private taskId?: string;
  private startedAt?: string;
  private thinkingLevel: ThinkingLevel = 'medium';
  private fast = false;
  private modelId: string;
  private waiting?: { toolCallId: string; wakeAt?: string; reason: string; question?: { text: string; options?: string[] } };
  private pendingQuestion?: { toolCallId: string; resolve: (answer: string) => void; reject: (error: Error) => void };

  constructor(private readonly options: {
    model: string;
    models?: readonly ModelChoice[];
    eventRetention: number;
    observationRetention: number;
    secrets?: string[];
    /** 每次任务开始前调用：确保设备连接仍然可用，而不是只在首次创建 Agent 时检查。 */
    ensureDevice?(signal: AbortSignal): Promise<void>;
    prepareAgent(signal: AbortSignal, modelId: string, write: EventWriter, sessionManager?: SessionManager, serviceTier?: () => 'fast' | undefined): Promise<WorkspaceAgent>;
    store?: ConversationStore;
  }) {
    const snapshot = options.store?.snapshot();
    if (snapshot) {
      this.journal = snapshot.events;
      this.sequence = snapshot.sequence;
      this.modelId = snapshot.metadata.model;
      this.thinkingLevel = snapshot.metadata.thinkingLevel as ThinkingLevel;
      this.fast = snapshot.metadata.fast ?? false;
      this.status = snapshot.metadata.status;
      this.taskId = snapshot.metadata.activeTask?.taskId ?? this.journal.findLast(event => event.event === 'user_message')?.taskId;
      this.startedAt = snapshot.metadata.activeTask?.startedAt ?? this.journal.findLast(event => event.event === 'user_message')?.timestamp;
    } else this.modelId = options.model;
    this.requests = new RequestStore(options.observationRetention, options.secrets ?? [], options.store?.requestsDirectory);
    this.observations = new ObservationStore(options.observationRetention, options.secrets ?? [], options.store?.observationsDirectory);
    this.requests.restore(this.journal.filter(event => event.event === 'model_request').map(event => ({
      id: String(event.id), role: String(event.role), model: String(event.model), timestamp: event.timestamp,
    })));
    if (options.store?.metadata.piFile) this.restoreCheckpoints(options.store.piSessionManager());
    if (options.store) this.recoverInterrupted();
  }

  get busy() { return !!this.job || this.resetting; }
  state() {
    return { workspaceId: this.workspaceId, conversationId: this.options.store?.id, capabilities: { observations: true, modelSelection: !!this.options.models, messageEditing: true }, status: this.status, busy: this.busy, model: this.modelId,
      models: this.models(), thinkingLevel: this.thinkingLevel, fast: this.fast,
      sessionId: this.agent?.session.sessionId, taskId: this.taskId, startedAt: this.startedAt, sequence: this.sequence, waiting: this.waiting };
  }
  eventsAfter(sequence: number) { return this.journal.filter(event => event.sequence > sequence); }
  historyMissingAfter(sequence: number) { return sequence < this.evictedThrough; }
  observation(id: string) {
    if (this.options.store && !this.journal.some(event => (event.observation as { id?: string } | undefined)?.id === id)) return undefined;
    return this.observations.get(id);
  }
  summary() {
    const metadata = this.options.store?.metadata;
    return { id: this.options.store?.id ?? this.workspaceId, title: metadata?.title ?? '新会话',
      createdAt: metadata?.createdAt ?? new Date().toISOString(), updatedAt: metadata?.updatedAt ?? new Date().toISOString(),
      model: this.modelId, status: this.status, busy: this.busy, taskId: this.taskId, titleSource: metadata?.titleSource };
  }
  modelRequests() { return this.requests.list(); }
  modelRequest(id: string) { return this.requests.get(id); }
  models(): readonly ModelChoice[] { return this.options.models ?? [{ id: this.options.model, name: this.options.model, thinkingLevels: [...thinkingLevels], supportsFast: false }]; }
  private redact(text: string) {
    for (const secret of this.options.secrets ?? []) if (secret) text = text.split(secret).join('[REDACTED]');
    return text;
  }
  subscribe(listener: (event: WorkspaceEvent) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** ask_human 的回答通道：问题挂起在 pendingQuestion 上，人类经 answerQuestion 提交回答；任务取消时中止。 */
  readonly askHuman: AskHumanChannel = (request, signal) => new Promise((resolve, reject) => {
    const settle = () => { this.pendingQuestion = undefined; };
    const onAbort = () => { settle(); reject(signal!.reason instanceof Error ? signal!.reason : new Error('任务已取消，提问已中止。')); };
    signal?.addEventListener('abort', onAbort, { once: true });
    this.pendingQuestion = {
      toolCallId: request.toolCallId,
      resolve: answer => { signal?.removeEventListener('abort', onAbort); settle(); resolve({ answer }); },
      reject: error => { signal?.removeEventListener('abort', onAbort); settle(); reject(error); },
    };
  });

  answerQuestion(toolCallId: string, answer: string) {
    const pending = this.pendingQuestion;
    if (!pending || pending.toolCallId !== toolCallId) return false;
    pending.resolve(answer);
    return true;
  }

  private publish: EventWriter = (event, fields = {}) => {
    if (event === 'model_request') fields = this.requests.add(String(fields.role), String(fields.model), fields.payload);
    // fast 模式：Pi 1.4.0 的 streamSimple 不透传 serviceTier，SDK 不会自动叠加 2x 计费倍率；
    // 这里在写事件的统一入口按 2x 校正 cost，保证 heading 与时间线用量 tab 显示真实花费。
    if (this.fast && (event === 'model_input_usage' || event === 'assistant_message') && fields.usage) {
      const usage = fields.usage as Record<string, unknown>;
      const cost = usage.cost as Record<string, unknown> | undefined;
      if (cost) {
        usage.cost = Object.fromEntries(Object.entries(cost).map(([key, value]) =>
          [key, typeof value === 'number' ? value * 2 : value]));
      }
    }
    let stateChanged = false;
    if (event === 'tool_execution_update' && this.status === 'running') {
      if (fields.tool === 'agent_wait') {
        const schedule = fields.result as { phase: string; wakeAt: string; reason: string };
        if (schedule?.phase === 'waiting') {
          this.waiting = { toolCallId: String(fields.toolCallId), wakeAt: schedule.wakeAt, reason: this.redact(schedule.reason) };
          this.status = 'waiting'; stateChanged = true;
        }
      } else if (fields.tool === 'ask_human') {
        const asking = fields.result as { phase: string; question: string; options?: string[] };
        if (asking?.phase === 'asking' && typeof asking.question === 'string') {
          this.waiting = { toolCallId: String(fields.toolCallId), reason: asking.question,
            question: { text: this.redact(asking.question), options: asking.options?.map(option => this.redact(option)) } };
          this.status = 'waiting'; stateChanged = true;
        }
      }
    }
    if (event === 'tool_execution_end' && this.waiting?.toolCallId === fields.toolCallId) {
      this.waiting = undefined;
      if (this.status === 'waiting') this.status = 'running';
      stateChanged = true;
    }
    if (fields.observation) fields = { ...fields, observation: this.observations.add(String(fields.toolCallId), fields.observation as VisibleObservation) };
    let serialized = JSON.stringify({ ...fields, sequence: ++this.sequence, timestamp: new Date().toISOString(), event, taskId: this.taskId });
    for (const secret of this.options.secrets ?? []) if (secret) serialized = serialized.split(secret).join('[REDACTED]');
    const entry: WorkspaceEvent = JSON.parse(serialized);
    this.options.store?.append(entry);
    this.journal.push(entry);
    if (!this.options.store && this.journal.length > this.options.eventRetention) {
      const removed = this.journal.shift()!;
      this.evictedThrough = removed.sequence;
      if (removed.event === 'user_message' && removed.taskId) this.checkpoints.delete(removed.taskId);
    }
    if (this.options.store && ['workspace_state', 'user_message', 'session_ready', 'model_changed', 'history_rewound',
      'task_completed', 'task_failed', 'task_cancelled', 'task_interrupted'].includes(event)) {
      const store = this.options.store;
      const fallback = event === 'user_message' && store.metadata.title === '新会话' &&
        (!store.metadata.titleSource || store.metadata.titleSource === 'new' || store.metadata.titleSource === 'fallback');
      store.update({
        title: fallback ? String(fields.text).trim().slice(0, 80) : store.metadata.title,
        titleSource: fallback ? 'fallback' : store.metadata.titleSource ?? 'fallback',
        model: this.modelId, thinkingLevel: this.thinkingLevel, fast: this.fast, status: this.status, updatedAt: entry.timestamp,
      });
    }
    for (const listener of this.listeners) listener(entry);
    if (stateChanged) this.publish('workspace_state', this.state());
  };

  submit(prompt: string, modelId = this.modelId, thinkingLevel = this.thinkingLevel, fast = this.fast) {
    return this.start(prompt, modelId, thinkingLevel, fast);
  }

  regenerate(taskId: string, prompt: string, modelId = this.modelId, thinkingLevel = this.thinkingLevel, fast = this.fast) {
    const original = this.journal.find(event => event.event === 'user_message' && event.taskId === taskId);
    if (!original) throw new Error('这条消息已不在当前历史中，请刷新后重试。');
    return this.start(prompt, modelId, thinkingLevel, fast, original);
  }

  private start(prompt: string, modelId: string, thinkingLevel: ThinkingLevel, fast: boolean, original?: WorkspaceEvent) {
    if (this.closed) throw new Error('工作台正在关闭。');
    if (this.busy) throw new Error('当前任务尚未结束，请先停止或等待完成。');
    if (!prompt.trim()) throw new Error('请输入任务。');
    const modelChoice = this.models().find(model => model.id === modelId);
    if (!modelChoice) throw new Error('请选择项目已配置的模型。');
    // 钳制到所选模型实际支持的档位：旧快照/UI 暂存的档位可能对当前模型无效，
    // 保证写进 state、事件与 Pi 会话的都是真正生效的值。
    thinkingLevel = clampThinkingLevel(thinkingLevel, modelChoice.thinkingLevels);
    // 同步到实例字段：publish('user_message') 会按 this.thinkingLevel 回写元数据，
    // 提前赋值避免钳制值被旧值覆盖（prepare 失败时也不会残留脏档位）。
    this.thinkingLevel = thinkingLevel;
    // fast 仅 GPT（supportsFast）可用：非支持模型强制关闭，防伪造请求绕过限制。
    fast = fast && modelChoice.supportsFast;
    this.fast = fast;
    this.taskId = randomUUID();
    this.startedAt = new Date().toISOString();
    this.status = !original && this.agent && this.agent.session.model?.id === modelId ? 'running' : 'preparing';
    this.options.store?.update({ model: modelId, thinkingLevel, fast, status: this.status,
      activeTask: { taskId: this.taskId, startedAt: this.startedAt,
        recoveryLeafId: this.agent?.session.sessionManager.getLeafId() ?? this.options.store.metadata.leafId ?? null } });
    this.controller = new AbortController();
    const controller = this.controller;
    if (!original) this.publish('user_message', { text: prompt.trim(), model: modelId, thinkingLevel });
    // 先占用执行槽，后开始异步准备，避免两个 HTTP 请求同时进入。
    this.job = Promise.resolve().then(async () => {
      let started = false;
      try {
        controller.signal.throwIfAborted();
        // ADB 转发可能因 USB 重连/adb server 重启随时失效，每个任务都要重新确认。
        await this.options.ensureDevice?.(controller.signal);
        const prepare = async () => {
          if (this.agent) return;
          this.agent = await this.options.prepareAgent(controller.signal, modelId, this.publish,
            this.options.store?.piSessionManager(), () => this.fast ? 'fast' : undefined);
          if (this.options.store) {
            this.options.store.savePiSession(this.agent.session.sessionManager);
            this.restoreCheckpoints();
          }
          this.modelId = modelId;
          this.publish('session_ready', { sessionId: this.agent.session.sessionId, model: this.modelId });
        };
        if (original) {
          const discarded = this.journal.filter(event => event.sequence >= original.sequence);
          // 准备失败的任务还没有 Pi 消息；从之后第一个真正提交过的任务回退即可。
          const checkpoint = discarded.map(event => this.checkpoints.get(event.taskId!)).find(Boolean);
          if (!this.agent && this.options.store) {
            const activeTask = this.options.store.metadata.activeTask;
            const leafId = checkpoint ?? null;
            if (activeTask) this.options.store.update({ activeTask: { ...activeTask, recoveryLeafId: leafId }, leafId, resumeLeafId: leafId });
          }
          if (checkpoint && this.agent) {
            const activeTask = this.options.store?.metadata.activeTask;
            if (activeTask) this.options.store?.update({ activeTask: { ...activeTask, recoveryLeafId: checkpoint } });
            const result = await this.agent.session.navigateTree(checkpoint, { summarize: false });
            if (result.cancelled || result.aborted) throw new Error('会话回退未完成，请重试。');
          }
          for (const event of discarded) if (event.taskId) this.checkpoints.delete(event.taskId);
          this.journal = this.journal.filter(event => event.sequence < original.sequence && event.event !== 'history_rewound');
          this.requests.clear();
          this.requests.restore(this.journal.filter(event => event.event === 'model_request').map(event => ({
            id: String(event.id), role: String(event.role), model: String(event.model), timestamp: event.timestamp,
          })));
          this.observations.retain(new Set(this.journal.flatMap(event => {
            const reference = event.observation as { id: string } | undefined;
            return reference ? [reference.id] : [];
          })));
          this.publish('history_rewound', { beforeSequence: original.sequence, replacedTaskId: original.taskId });
          this.publish('user_message', { text: prompt.trim(), model: modelId, thinkingLevel });
        }
        await prepare();
        const agent = this.agent;
        if (!agent) throw new Error('会话准备失败，请重试。');
        if (agent.session.model?.id !== modelId) {
          const model = agent.session.modelRuntime.getModel(providerForModel(modelId), modelId);
          if (!model) throw new Error(`会话未加载模型 ${modelId}，请检查模型配置。`);
          await agent.session.setModel(model, { persist: false });
          this.modelId = modelId;
          this.publish('model_changed', { model: modelId, sessionId: agent.session.sessionId });
        }
        controller.signal.throwIfAborted();
        agent.resetContext?.();
        agent.session.setThinkingLevel(thinkingLevel, { persist: false });
        this.thinkingLevel = thinkingLevel;
        this.status = 'running';
        this.publish('workspace_state', this.state());
        started = true;
        // Pi 的状态条目不进入模型上下文；作为本轮用户消息之前的精确回退点。
        this.checkpoints.set(this.taskId!, agent.session.sessionManager.appendCustomEntry('orbit_task_checkpoint', { taskId: this.taskId }));
        await runTask(agent.session, prompt.trim(), controller.signal, this.publish, { streamText: true, includeObservations: true });
        this.status = 'completed';
      } catch (error) {
        this.status = controller.signal.aborted ? 'cancelled' : 'failed';
        // runTask 已报告运行失败；准备阶段失败由工作台报告。
        if (!started) this.publish(controller.signal.aborted ? 'task_cancelled' : 'task_failed', {
          message: error instanceof Error ? error.message : String(error),
        });
      } finally {
        this.waiting = undefined;
        this.pendingQuestion?.reject(new Error('任务已结束，不再等待回答。'));
        this.pendingQuestion = undefined;
        this.job = undefined;
        this.controller = undefined;
        this.options.store?.update({ activeTask: undefined, resumeLeafId: undefined, status: this.status,
          leafId: this.agent?.session.sessionManager.getLeafId() ?? this.options.store.metadata.leafId ?? null });
        this.publish('workspace_state', this.state());
      }
    });
    this.publish('workspace_state', this.state());
    return this.taskId;
  }

  cancel() {
    if (!this.controller) return false;
    this.status = 'cancelling';
    this.controller.abort(new Error('用户停止了任务。'));
    this.publish('workspace_state', this.state());
    return true;
  }

  private restoreCheckpoints(manager = this.agent?.session.sessionManager) {
    if (!manager) return;
    const activeTasks = new Set(this.journal.filter(event => event.event === 'user_message').map(event => event.taskId));
    for (const entry of manager.getBranch()) {
      if (entry.type !== 'custom' || entry.customType !== 'orbit_task_checkpoint') continue;
      const taskId = (entry.data as { taskId?: string } | undefined)?.taskId;
      if (taskId && activeTasks.has(taskId)) this.checkpoints.set(taskId, entry.id);
    }
  }

  private recoverInterrupted() {
    const store = this.options.store!;
    const active = store.metadata.activeTask;
    const lastUser = this.journal.findLast(event => event.event === 'user_message');
    const taskId = active?.taskId ?? lastUser?.taskId;
    const terminal = (id?: string) => this.journal.some(event => event.taskId === id &&
      ['task_completed', 'task_failed', 'task_cancelled', 'task_interrupted'].includes(event.event));
    if (!taskId || terminal(taskId)) {
      if (active) store.update({ activeTask: undefined });
      return;
    }
    this.taskId = taskId;
    this.startedAt = active?.startedAt ?? lastUser?.timestamp;
    this.status = 'interrupted';
    store.update({ activeTask: undefined, status: 'interrupted',
      resumeLeafId: active?.recoveryLeafId ?? store.metadata.leafId ?? null });
    this.publish('task_interrupted', { message: '服务重启导致本轮任务中断；已执行的手机动作不会撤销，新消息将从中断前的模型上下文继续。' });
    this.publish('workspace_state', this.state());
  }

  async reset() {
    if (this.options.store) throw new Error('持久化会话请通过新建会话保留历史。');
    if (this.busy) throw new Error('任务运行中，请先停止再新建会话。');
    this.resetting = true;
    try {
      await this.agent?.dispose();
      this.agent = undefined;
      this.status = 'idle';
      this.taskId = undefined;
      this.startedAt = undefined;
      this.journal = [];
      this.evictedThrough = 0;
      this.checkpoints.clear();
      this.observations.clear();
      this.requests.clear();
      this.publish('session_reset');
    } finally {
      this.resetting = false;
      this.publish('workspace_state', this.state());
    }
  }

  async close() {
    this.closed = true;
    this.cancel();
    await this.job;
    await this.agent?.dispose();
    this.observations.clear();
    this.listeners.clear();
  }
}

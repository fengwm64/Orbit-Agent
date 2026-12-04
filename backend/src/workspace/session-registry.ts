import { TurnCoordinator } from './turn-coordinator.js';
import type { SubagentService } from '../subagent/service.js';
import { TaskGroupConflict, taskSummary, type DeliveryBatch } from '../subagent/ledger.js';
import { reportHistory, type ReportTurn } from '../subagent/report.js';
import { defaultCapabilities, type AsyncTaskCapability, type AsyncTaskGroupSummary, type AsyncTaskSummary } from '../subagent/types.js';
import type { AsyncTaskActions } from '../tools/async-tasks.js';
import { ArtifactStore } from '../artifacts/store.js';
import type { ComputerDriver } from '../computer/driver.js';
import { ConversationFiles, type MessageAttachments } from './attachments.js';
import type { ControllableEnvironment, EnvironmentControlGate } from '../environment/control-gate.js';
import { randomUUID } from 'node:crypto';
import type { SessionManager } from '@earendil-works/pi-coding-agent';
import type { EventWriter } from '../agent/events.js';
import type { ModelChoice } from '../agent/model-choices.js';
import { defaultThinkingLevel, thinkingLevels, type ThinkingLevel } from '../agent/thinking.js';
import { ConversationStore } from './conversation-store.js';
import type { TitleGenerator } from './title-generator.js';
import { EnvironmentControlConflict, Workspace, type WorkspaceAgent, type WorkspaceEvent } from './workspace.js';

export function asyncTaskCapabilities(value: unknown): AsyncTaskCapability[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.some(capability => !supportedCapabilities.includes(capability)) ||
      new Set(value).size !== value.length) {
    throw new AsyncTaskInputError('capabilities 支持不重复的 web、computer、browser 和 phone。');
  }
  return value;
}

export function requiredTaskText(value: unknown, name: string) {
  if (typeof value !== 'string' || !value.trim()) throw new AsyncTaskInputError(`${name} 必须为非空文本。`);
  return value.trim();
}

const supportedCapabilities: readonly AsyncTaskCapability[] = [...defaultCapabilities, 'phone'];

export class AsyncTaskInputError extends Error {}
export class WorkspaceClosingError extends Error {
  constructor() { super('工作台正在关闭。'); }
}

export interface ConversationSummary {
  id: string; title: string; createdAt: string; updatedAt: string;
  model: string; status: string; busy: boolean; taskId?: string;
  runningSubagentCount?: number;
  unreadSubagentCount?: number;
  titleSource?: 'new' | 'fallback' | 'generated' | 'manual';
}
export type ConversationSnapshot = ReturnType<Workspace['state']> & {
  serverId: string;
  cursor: number;
  conversation: ConversationSummary;
  events: WorkspaceEvent[];
  asyncTasks: AsyncTaskSummary[];
  taskGroups: AsyncTaskGroupSummary[];
};

export interface GlobalWorkspaceEvent extends WorkspaceEvent {
  cursor: number;
  conversationId: string;
  summary: ConversationSummary;
  replacementId?: string;
}
interface RegistryOptions {
  subagents?: SubagentService;
  artifactStore?: ArtifactStore;
  createComputer?(sessionId: string): ComputerDriver;
  root: string;
  model: string;
  models?: readonly ModelChoice[];
  eventRetention: number;
  observationRetention: number;
  secrets?: string[];
  titleGenerator?: TitleGenerator;
  maxTitleLength?: number;
  ensureDevice?(signal: AbortSignal | undefined, options?: { serial?: string }): Promise<void>;
  /** 当前使用的手机设备（可变持有者），工作台里可切换；generation 随切换递增，供运行时识别旧绑定。 */
  phoneDevice?: { serial?: string; generation: number };
  prepareAgent(workspace: Workspace, signal: AbortSignal, modelId: string, write: EventWriter, sessionManager: SessionManager | undefined, serviceTier: (() => 'fast' | undefined) | undefined, controlGate: EnvironmentControlGate): Promise<WorkspaceAgent>;
}

/** 会话注册、持久化加载、标题与会话内 turn 调度。 */
export class SessionRegistry {
  readonly artifacts: ArtifactStore;
  readonly serverId = randomUUID();
  private readonly stores = new Map<string, ConversationStore>();
  private readonly workspaces = new Map<string, Workspace>();
  private readonly listeners = new Set<(event: GlobalWorkspaceEvent) => void>();
  private readonly titleJobs = new Map<string, { controller: AbortController; promise: Promise<void> }>();
  private readonly deleting = new Set<string>();
  private journal: GlobalWorkspaceEvent[] = [];
  private cursor = 0;
  private evictedThrough = 0;
  private phoneControl?: { conversationId: string; count: number };
  private phoneTurn?: string;
  private readonly coordinators = new Map<string, TurnCoordinator>();
  private readonly reportWakeups = new Map<string, { timer?: ReturnType<typeof setTimeout> }>();
  private readonly phoneDevice?: { serial?: string; generation: number };
  private closing = false;

  constructor(private readonly options: RegistryOptions) {
    this.artifacts = options.artifactStore ?? new ArtifactStore();
    for (const store of ConversationStore.list(options.root)) this.stores.set(store.id, store);
    if (!this.stores.size) {
      const store = ConversationStore.create(options.root, options.model, this.defaultThinking());
      this.stores.set(store.id, store);
    }
    for (const store of this.stores.values()) if (store.metadata.activeTask) this.get(store.id);
    this.phoneDevice = options.phoneDevice;
  }

  get busy() { return [...this.coordinators.values()].some(turns => turns.busy); }
  get isClosing() { return this.closing; }
  get subagents() { return this.options.subagents; }
  get phoneSerial() { return this.phoneDevice?.serial; }
  /** 切换当前使用的手机设备；投屏、agent 任务与手动控制随即全部跟随。代次递增使运行时丢弃旧 ADB 绑定。
   *  任务运行中拒绝切换：检查与代次/serial 变更在同一个同步调用里完成，杜绝探测期间的 TOCTOU。 */
  setPhoneDevice(serial?: string) {
    if (this.busy || this.phoneTurn) throw new Error('任务运行中，请先停止再切换设备。');
    if (this.phoneControl || this.otherLeaseHolder(undefined, 'phone')) throw new Error('手机控制进行中，请稍后再切换设备。');
    if (this.phoneDevice) {
      this.phoneDevice.serial = serial;
      this.phoneDevice.generation++;
    }
  }
  models(): readonly ModelChoice[] { return this.options.models ?? [{ id: this.options.model, name: this.options.model, thinkingLevels: [...thinkingLevels], supportsFast: false }]; }

  /** 新会话默认档：优先使用 models.toml 声明的 defaultThinkingLevel，否则取支持档位中位；仅在创建时取一次，恢复旧会话不改。 */
  private defaultThinking() {
    const choice = this.models().find(model => model.id === this.options.model);
    return choice?.defaultThinkingLevel ?? defaultThinkingLevel(choice?.thinkingLevels ?? [...thinkingLevels]);
  }

  list(): ConversationSummary[] {
    return [...this.stores.values()].map(store => {
      const loaded = this.workspaces.get(store.id);
      return this.withTaskCount(loaded?.summary() ?? { id: store.id, title: store.metadata.title, createdAt: store.metadata.createdAt,
        updatedAt: store.metadata.updatedAt, model: store.metadata.model, status: store.metadata.status, busy: false,
        titleSource: store.metadata.titleSource });
    }).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  }

  private withTaskCount(summary: ConversationSummary): ConversationSummary {
    const ledger = this.subagents?.ledger;
    return ledger ? { ...summary, runningSubagentCount: ledger.countActive(summary.id),
      unreadSubagentCount: ledger.countUnread(summary.id) } : summary;
  }

  async startSubagents() {
    const emit = (conversationId: string, event: string, fields: Record<string, unknown>) => {
      if (this.stores.has(conversationId) && !this.deleting.has(conversationId)) {
        this.emit(conversationId, { sequence: 0, timestamp: new Date().toISOString(), event, ...fields });
      }
    };
    await this.subagents?.start({
      change: (event, task) => emit(task.conversationId, event, { task }),
      event: (id, taskEvent) => emit(id, 'async_task_event', { taskId: taskEvent.taskId, runSeq: taskEvent.runSeq, taskEvent }),
      command: (id, command) => emit(id, 'async_task_command_updated', { taskId: command.taskId, runSeq: command.runSeq, command }),
      group: group => emit(group.conversationId, 'async_task_group_updated', { group }),
      wake: id => this.wakeReport(id),
    });
  }

  createAsyncTask(id: string, input: Record<string, unknown>) {
    if (this.closing) throw new WorkspaceClosingError();
    const workspace = this.get(id);
    if (!workspace) throw new Error('会话不存在。');
    const service = this.subagents;
    if (!service) throw new Error('异步子任务服务未配置。');
    const { title, capabilities, model, groupId } = input;
    if (Object.keys(input).some(key => !['title', 'instruction', 'capabilities', 'model', 'groupId'].includes(key))) {
      throw new AsyncTaskInputError('子任务请求包含未知字段。');
    }
    const instruction = requiredTaskText(input.instruction, 'instruction');
    const group = groupId === undefined ? undefined : requiredTaskText(groupId, 'groupId');
    if (title !== undefined && (typeof title !== 'string' || !title.trim())) throw new AsyncTaskInputError('title 必须为非空文本。');
    if (model !== undefined && !this.models().some(choice => choice.id === model)) throw new AsyncTaskInputError('请选择项目已配置的模型。');
    return service.create(id, { title: typeof title === 'string' ? title.trim() : Array.from(instruction.trim().replace(/\s+/g, ' ')).slice(0, 80).join(''),
      instruction, groupId: group, capabilities: asyncTaskCapabilities(capabilities) ?? [...defaultCapabilities], model: typeof model === 'string' ? model : workspace.summary().model,
      originLeafId: workspace.originLeafId() });
  }

  asyncTaskActions(id: string): AsyncTaskActions | undefined {
    const service = this.subagents;
    if (!service) return;
    return {
      create: input => this.createAsyncTask(id, input),
      status: taskId => {
        if (!taskId) return { tasks: service.list(id) };
        const run = service.get(id, taskId);
        if (!run) throw new Error('子任务不存在。');
        return { task: taskSummary(run) };
      },
      send: (taskId, mode, text, runSeq) => {
        const response = service.send(id, taskId, mode, requiredTaskText(text, 'text'), 'main_agent', runSeq);
        if (!response) throw new Error('子任务不存在。');
        return response;
      },
      resume: (taskId, instruction, runSeq) => {
        const task = this.resumeAsyncTask(id, taskId, runSeq, instruction);
        if (!task) throw new Error('子任务不存在。');
        return task;
      },
      group: ({ action, groupId, title }) => {
        if (this.closing) throw new WorkspaceClosingError();
        if (action === 'open') {
          if (groupId !== undefined) throw new AsyncTaskInputError('打开任务组时只能指定 title。');
          return service.openGroup(id, title === undefined ? undefined : requiredTaskText(title, 'title'));
        }
        if (title !== undefined) throw new AsyncTaskInputError('封组时只能指定 groupId。');
        const group = service.sealGroup(id, requiredTaskText(groupId, 'groupId'));
        if (!group) throw new TaskGroupConflict('任务组不存在。');
        return group;
      },
      cancel: (taskId, runSeq, reason) => {
        const result = service.cancel(id, taskId, runSeq, reason);
        if (!result) throw new Error('子任务不存在。');
        return result;
      },
    };
  }

  resumeAsyncTask(id: string, taskId: string, runSeq: number, instruction: unknown, capabilities?: unknown) {
    if (this.closing) throw new WorkspaceClosingError();
    const workspace = this.get(id);
    if (workspace) return this.subagents?.resume(id, taskId, runSeq, requiredTaskText(instruction, 'instruction'),
      workspace.originLeafId(), asyncTaskCapabilities(capabilities));
  }

  get eventCursor() { return this.cursor; }

  has(id: string) { return this.stores.has(id); }

  get(id: string) {
    if (this.deleting.has(id)) return undefined;
    const existing = this.workspaces.get(id);
    if (existing) return existing;
    const store = this.stores.get(id);
    if (!store) return undefined;
    let workspace!: Workspace;
    workspace = new Workspace({
      model: store.metadata.model, models: this.options.models,
      eventRetention: this.options.eventRetention, observationRetention: this.options.observationRetention,
      secrets: this.options.secrets, store,
      files: new ConversationFiles(this.artifacts, id, () => {
        if (!this.options.createComputer) throw new Error('未配置 Computer 环境。');
        return this.options.createComputer(id);
      }),
      prepareAgent: (signal, modelId, write, controlGate, sessionManager, serviceTier) =>
        this.options.prepareAgent(workspace, signal, modelId, write, sessionManager, serviceTier, controlGate),
    });
    this.workspaces.set(id, workspace);
    const turns = new TurnCoordinator(workspace, () => this.tryReport(id));
    this.coordinators.set(id, turns);
    workspace.subscribe(event => {
      if (!workspace.busy) this.releaseAgentPhone(id);
      this.emit(id, event);
      if (event.event === 'user_message') this.startTitleJob(id);
      if (event.event === 'workspace_state' && !workspace.busy) queueMicrotask(() => turns.drain());
    });
    return workspace;
  }

  create() {
    if (this.closing) throw new WorkspaceClosingError();
    for (const summary of this.list()) {
      if (this.deleting.has(summary.id) || summary.busy || this.subagents?.ledger.list(summary.id).length) continue;
      const store = this.stores.get(summary.id)!;
      if (store.metadata.piFile || store.metadata.activeTask) continue;
      const workspace = this.get(summary.id)!;
      if (!workspace.eventsAfter(0).some(event => event.event === 'user_message')) return { workspace, created: false };
    }
    return { workspace: this.createWorkspace(), created: true };
  }

  private createWorkspace() {
    const store = ConversationStore.create(this.options.root, this.options.model, this.defaultThinking());
    this.stores.set(store.id, store);
    const workspace = this.get(store.id)!;
    this.emit(store.id, { sequence: 0, timestamp: new Date().toISOString(), event: 'conversation_created' });
    return workspace;
  }

  rename(id: string, value: string) {
    const store = this.stores.get(id);
    if (!store || this.deleting.has(id)) return undefined;
    const title = value.trim().replace(/\s+/g, ' ');
    const maximum = this.options.maxTitleLength ?? 80;
    if (!title) throw new Error('会话标题不能为空。');
    if (Array.from(title).length > maximum) throw new Error(`会话标题不能超过 ${maximum} 个字符。`);
    store.update({ title, titleSource: 'manual' });
    this.titleJobs.get(id)?.controller.abort();
    this.emit(id, { sequence: 0, timestamp: new Date().toISOString(), event: 'conversation_updated' });
    return this.list().find(item => item.id === id)!;
  }

  /** 手动控制手机前的设备保障：与任务共用 ensureDevice（ADB 转发 + 健康检查）。 */
  async ensurePhoneDevice(signal: AbortSignal) {
    await this.options.ensureDevice?.(signal);
  }

  private otherLeaseHolder(id: string | undefined, kind: ControllableEnvironment) {
    for (const [otherId, workspace] of this.workspaces) {
      if (otherId !== id && workspace.controlGate.owner(kind) === 'user') return otherId;
    }
    return undefined;
  }

  browserInUse(id: string) {
    const workspace = this.workspaces.get(id);
    // 子任务驱动在该 run 结束时释放，因此活着的子任务驱动持续持有资源。
    return !this.stores.has(id) || !!(workspace?.busy || workspace?.controlGate.isUserControlling('browser'));
  }

  async acquireEnvironmentControl(id: string, kind: ControllableEnvironment) {
    const workspace = this.get(id);
    if (!workspace) return undefined;
    if (kind === 'phone') {
      if ((this.phoneTurn && this.phoneTurn !== id) ||
          (this.phoneControl && this.phoneControl.conversationId !== id) ||
          this.otherLeaseHolder(id, 'phone')) {
        throw new EnvironmentControlConflict('手机正在由另一个会话使用。');
      }
    }
    return workspace.acquireEnvironmentControl(kind);
  }

  async releaseAllEnvironmentControls() {
    const releases: Promise<unknown>[] = [];
    for (const workspace of this.workspaces.values()) {
      for (const kind of ['browser', 'phone'] as const) {
        if (workspace.controlGate.owner(kind) === 'user') {
          releases.push(workspace.releaseEnvironmentControl(kind).catch(() => {}));
        }
      }
    }
    await Promise.all(releases);
  }

  async controlPhone<T>(workspace: Workspace, operation: () => Promise<T>): Promise<T> {
    const id = workspace.summary().id;
    if ((this.phoneTurn && this.phoneTurn !== id) ||
        (this.phoneControl && this.phoneControl.conversationId !== id) || this.otherLeaseHolder(id, 'phone')) {
      throw new EnvironmentControlConflict('手机正在由另一个会话使用。');
    }
    // 手机是全局物理设备。跨会话拒绝并发，同会话由工作台串行派发。
    const control = this.phoneControl ??= { conversationId: id, count: 0 };
    control.count++;
    try { return await workspace.controlPhone(operation); }
    finally {
      if (--control.count === 0) this.phoneControl = undefined;
    }
  }

  async runAgentPhone<T>(id: string, operation: () => Promise<T>): Promise<T> {
    if ((this.phoneTurn && this.phoneTurn !== id) || this.phoneControl || this.otherLeaseHolder(id, 'phone')) {
      throw new EnvironmentControlConflict('手机正在由另一个会话使用。');
    }
    this.phoneTurn = id;
    return operation();
  }

  releaseAgentPhone(id: string) {
    if (this.phoneTurn === id) this.phoneTurn = undefined;
  }

  async delete(id: string) {
    const store = this.stores.get(id);
    if (!store) return undefined;
    if (this.closing || this.deleting.has(id)) throw new Error('会话正在删除，请稍后重试。');
    if (this.coordinators.get(id)?.busy || this.subagents?.ledger.countActive(id)) throw new Error('任务运行中，请先停止再删除会话。');
    this.deleting.add(id);
    const summary = this.list().find(item => item.id === id)!;
    try {
      const workspace = this.workspaces.get(id);
      workspace?.files.stopTransfers();
      const job = this.titleJobs.get(id);
      job?.controller.abort();
      if (job) await job.promise;
      if (workspace) {
        this.coordinators.get(id)?.close();
        this.coordinators.delete(id);
        await workspace.close(true);
        this.workspaces.delete(id);
      }
      await this.artifacts.deleteSession(id);
      store.delete();
      this.stores.delete(id);
      const replacementId = this.stores.size ? this.list()[0].id : this.createWorkspace().summary().id;
      this.emit(id, { sequence: 0, timestamp: new Date().toISOString(), event: 'conversation_deleted', replacementId }, summary);
      return replacementId;
    } finally { this.deleting.delete(id); }
  }

  bootstrap() {
    return { serverId: this.serverId, cursor: this.cursor, conversations: this.list(),
      models: this.models(), titleMaxLength: this.options.maxTitleLength ?? 80,
      capabilities: { observations: true, modelSelection: !!this.options.models, messageEditing: true } };
  }

  snapshot(id: string): ConversationSnapshot | undefined {
    const workspace = this.get(id);
    if (!workspace) return undefined;
    return { ...workspace.state(), serverId: this.serverId, cursor: this.cursor,
      conversation: this.withTaskCount(workspace.summary()), events: workspace.eventsAfter(0),
      asyncTasks: this.subagents?.list(id) ?? [], taskGroups: this.subagents?.ledger.groups(id) ?? [] };
  }

  reserveInput(id: string) {
    if (this.closing) throw new WorkspaceClosingError();
    return this.coordinators.get(id)?.reserveInput();
  }

  submit(id: string, prompt: string, model?: string, thinking?: ThinkingLevel, fast?: boolean, attachments?: MessageAttachments) {
    return this.start(id, (workspace, acceptedId) => workspace.submit(prompt, model, thinking, fast, attachments, acceptedId));
  }

  regenerate(id: string, taskId: string, prompt: string, model?: string, thinking?: ThinkingLevel, fast?: boolean, attachments?: MessageAttachments) {
    return this.start(id, (workspace, acceptedId) => workspace.regenerate(taskId, prompt, model, thinking, fast, attachments, acceptedId));
  }

  private start(id: string, start: (workspace: Workspace, acceptedId: string) => void) {
    if (this.closing) throw new WorkspaceClosingError();
    const workspace = this.get(id);
    if (workspace) return this.coordinators.get(id)!.submit(acceptedId => start(workspace, acceptedId));
  }

  cancel(id: string) { return this.get(id)?.cancel(); }

  private wakeReport(id: string) {
    if (this.closing || this.reportWakeups.has(id)) return;
    const service = this.subagents!;
    const deliveries = service.ledger.deliveries(id);
    if (!deliveries.length) return;
    const workspace = this.get(id);
    if (!workspace) {
      if (this.deleting.has(id)) return;
      for (const batch of deliveries) {
        service.setDeliveryState(batch.batchId, batch.state, 'deferred_archived', batch.runKeys);
      }
      return;
    }
    const wakeup: { timer?: ReturnType<typeof setTimeout> } = {};
    this.reportWakeups.set(id, wakeup);
    if (!this.coordinators.get(id)!.busy) {
      wakeup.timer = setTimeout(() => {
        wakeup.timer = undefined;
        this.tryReport(id);
      }, service.reportCoalesceMs);
      wakeup.timer.unref();
    }
  }

  private tryReport(id: string) {
    const wakeup = this.reportWakeups.get(id);
    const workspace = this.get(id);
    if (this.closing || !wakeup || wakeup.timer || !workspace || this.coordinators.get(id)!.busy) return;
    this.reportWakeups.delete(id);
    const service = this.subagents!;
    let batches: DeliveryBatch[] = [];
    for (const batch of service.ledger.deliveries(id)) {
      if (batch.groupId || batch.state !== 'pending' || batch.attempts) {
        if (!batches.length) batches.push(batch);
        break;
      }
      batches.push(batch);
    }
    if (!batches.length) return;
    void workspace.report(manager => {
      const branch = new Set(manager.getBranch().map(entry => entry.id));
      const selected: DeliveryBatch[] = [];
      for (const batch of batches) {
        const history = reportHistory(manager, batch.batchId);
        if (history.reported) {
          service.setDeliveryState(batch.batchId, batch.state, 'reported', batch.runKeys);
          continue;
        }
        const runs = batch.runKeys.map(key => service.ledger.get(key));
        if (!history.injected && (runs.some(run => run.originLeafId && !branch.has(run.originLeafId)) ||
            history.discarded)) {
          service.setDeliveryState(batch.batchId, batch.state, 'orphaned_branch', batch.runKeys);
          continue;
        }
        selected.push(batch);
      }
      batches = selected;
      if (!selected.length) return;
      const batch = service.ledger.coalesce(selected);
      batches = [batch];
      const tasks = batch.runKeys.map(key => taskSummary(service.ledger.get(key)));
      const update = (from: DeliveryBatch['state'], to: DeliveryBatch['state']) =>
        service.setDeliveryState(batch.batchId, from, to, batch.runKeys);
      return {
        batchId: batch.batchId, tasks,
        onInjecting: () => {
          update('pending', 'injecting');
          this.emit(id, { sequence: 0, timestamp: new Date().toISOString(), event: 'async_task_report_started',
            batchId: batch.batchId, taskIds: batch.taskIds });
        },
        onInjected: () => update('injecting', 'injected'),
        onReported: () => {
          update('injected', 'reported');
          update('injecting', 'reported');
        },
      } satisfies ReportTurn;
    }, {
      onStopped: () => { for (const batch of batches) service.stopReport(batch); },
      onFailed: () => { for (const batch of batches) service.failReport(batch); },
    }).catch(error => {
      if (!this.closing) console.warn(`[subagent] 会话 ${id} 汇报失败：${error instanceof Error ? error.message : String(error)}`);
    }).finally(() => this.wakeReport(id));
  }

  private startTitleJob(id: string) {
    if (!this.options.titleGenerator || this.closing || this.deleting.has(id) || this.titleJobs.has(id)) return;
    const store = this.stores.get(id);
    const workspace = this.workspaces.get(id);
    if (!store || !workspace || store.metadata.titleSource !== 'fallback') return;
    const first = workspace.eventsAfter(0).find(event => event.event === 'user_message');
    if (!first) return;
    const fallbackTitle = store.metadata.title;
    const controller = new AbortController();
    const job = { controller, promise: Promise.resolve() };
    job.promise = (async () => {
      try {
        const title = await this.options.titleGenerator!(String(first.text || fallbackTitle), controller.signal);
        if (this.closing || this.deleting.has(id) || this.stores.get(id) !== store ||
            store.metadata.titleSource !== 'fallback' || store.metadata.title !== fallbackTitle) return;
        store.update({ title, titleSource: 'generated' });
        this.emit(id, { sequence: 0, timestamp: new Date().toISOString(), event: 'conversation_updated' });
      } catch (error) {
        if (!controller.signal.aborted) console.warn(`[title] ${id} 标题生成失败：${error instanceof Error ? error.message : String(error)}`);
      } finally {
        if (this.titleJobs.get(id) === job) this.titleJobs.delete(id);
      }
    })();
    this.titleJobs.set(id, job);
  }

  eventsAfter(cursor: number) { return this.journal.filter(event => event.cursor > cursor); }
  historyMissingAfter(cursor: number) { return cursor < this.evictedThrough; }
  subscribe(listener: (event: GlobalWorkspaceEvent) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(conversationId: string, event: WorkspaceEvent, summaryOverride?: ConversationSummary) {
    const workspace = this.workspaces.get(conversationId);
    const summary = summaryOverride ?? (workspace ? this.withTaskCount(workspace.summary()) : this.list().find(item => item.id === conversationId)!);
    const entry: GlobalWorkspaceEvent = { ...event, cursor: ++this.cursor, conversationId, summary };
    this.journal.push(entry);
    if (this.journal.length > this.options.eventRetention) this.evictedThrough = this.journal.shift()!.cursor;
    for (const listener of this.listeners) listener(entry);
  }

  beginShutdown() {
    if (this.closing || this.busy || this.subagents?.ledger.hasActive()) return false;
    this.freezeAdmissions();
    return true;
  }

  freezeAdmissions() {
    this.closing = true;
  }

  async close() {
    this.freezeAdmissions();
    for (const wakeup of this.reportWakeups.values()) clearTimeout(wakeup.timer);
    this.reportWakeups.clear();
    for (const turns of this.coordinators.values()) turns.close();
    const jobs = [...this.titleJobs.values()];
    for (const job of jobs) job.controller.abort();
    await Promise.all(jobs.map(job => job.promise));
    try {
      const closed = await Promise.allSettled([...this.workspaces.values()].map(workspace => workspace.close()));
      const errors = closed.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
      if (errors.length) throw new AggregateError(errors, '部分工作台会话关闭失败。');
    } finally {
      this.listeners.clear();
      await this.subagents?.close();
    }
  }
}

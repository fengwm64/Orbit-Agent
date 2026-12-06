import { dirname, join } from 'node:path';
import { defaultDebugRequestsMaxBytes } from '../app/ui-config.js';
import { TraceReader } from '../trace/trace-reader.js';
import { archiveConversation } from '../trace/trace-archive.js';
import { harnessConfig } from '../app/harness-config.js';
import { ResourceArbiter, ResourceConflict, type ResourceLease } from '../environment/resource-arbiter.js';
import { TurnCoordinator } from './turn-coordinator.js';
import type { SubagentService } from '../subagent/service.js';
import { TaskGroupConflict, type TaskRun, type DeliveryBatch } from '../subagent/ledger.js';
import { reportHistory, type ReportTurn } from '../subagent/report.js';
import { defaultCapabilities, type AsyncTaskCapability, type AsyncTaskGroupSummary, type AsyncTaskSummary, type DeferredReportBatch, type ExclusiveResourceFenceState, type ExclusiveResourceKind, type RunKey } from '../subagent/types.js';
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

export class ConversationArchiveConflict extends Error {}

export class AsyncTaskInputError extends Error {}
export class WorkspaceClosingError extends Error {
  constructor() { super('工作台正在关闭。'); }
}

export interface ConversationSummary {
  id: string; title: string; createdAt: string; updatedAt: string;
  model: string; status: string; busy: boolean; taskId?: string;
  runningSubagentCount?: number;
  unreadSubagentCount?: number;
  archived?: boolean;
  archivedAt?: string;
  deferredReportCount?: number;
  titleSource?: 'new' | 'fallback' | 'generated' | 'manual';
}
export type ConversationSnapshot = ReturnType<Workspace['state']> & {
  serverId: string;
  cursor: number;
  conversation: ConversationSummary;
  events: WorkspaceEvent[];
  asyncTasks: AsyncTaskSummary[];
  taskGroups: AsyncTaskGroupSummary[];
  deferredBatches: DeferredReportBatch[];
  resourceFences: ExclusiveResourceFenceState[];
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
  debugRequests?: boolean;
  debugRequestsMaxBytes?: number;
  secrets?: string[];
  memory?: import('../memory/store.js').MemoryStore;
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
  readonly arbiter: ResourceArbiter;
  readonly traces: TraceReader;
  private readonly archiveRoot: string;
  readonly serverId = randomUUID();
  private readonly stores = new Map<string, ConversationStore>();
  private readonly workspaces = new Map<string, Workspace>();
  private readonly listeners = new Set<(event: GlobalWorkspaceEvent) => void>();
  private readonly titleJobs = new Map<string, { controller: AbortController; promise: Promise<void> }>();
  private readonly deleting = new Set<string>();
  private journal: GlobalWorkspaceEvent[] = [];
  private cursor = 0;
  private evictedThrough = 0;
  private readonly coordinators = new Map<string, TurnCoordinator>();
  private readonly takeover = new Map<string, { controller: AbortController; lease?: ResourceLease; ready: Promise<unknown>; releasing?: boolean }>();
  private unsubscribeArbitration?: () => void;
  private readonly reportWakeups = new Map<string, { timer?: ReturnType<typeof setTimeout> }>();
  private readonly phoneDevice?: { serial?: string; generation: number };
  private closing = false;

  constructor(private readonly options: RegistryOptions) {
    this.archiveRoot = join(dirname(options.root), 'trace-archive');
    this.traces = new TraceReader({ workbenchRoot: options.root, archiveRoot: this.archiveRoot,
      sqlitePath: options.subagents?.sqlitePath, secrets: options.secrets });
    this.arbiter = options.subagents?.arbiter ?? new ResourceArbiter(harnessConfig.subagent.fenceSafetyMarginMs);
    this.artifacts = options.artifactStore ?? new ArtifactStore();
    this.subagents?.ledger.setArchiveLookup(id => this.stores.get(id)?.metadata.archived === true);
    for (const store of ConversationStore.list(options.root)) this.stores.set(store.id, store);
    if (!this.stores.size) {
      const store = ConversationStore.create(options.root, options.model, this.defaultThinking());
      this.stores.set(store.id, store);
    }
    for (const store of this.stores.values()) if (store.metadata.activeTask) this.get(store.id);
    this.phoneDevice = options.phoneDevice;
    this.unsubscribeArbitration = this.arbiter.subscribe(() => {
      const id = this.stores.keys().next().value;
      if (id) this.emit(id, { sequence: 0, timestamp: new Date().toISOString(),
        event: 'resource_arbitration_updated', resources: this.arbitration() });
    });
  }

  get busy() { return [...this.coordinators.values()].some(turns => turns.busy); }
  get isClosing() { return this.closing; }
  get subagents() { return this.options.subagents; }
  get phoneSerial() { return this.phoneDevice?.serial; }
  /** 切换当前使用的手机设备；投屏、agent 任务与手动控制随即全部跟随。代次递增使运行时丢弃旧 ADB 绑定。
   *  任务运行中拒绝切换：检查与代次/serial 变更在同一个同步调用里完成，杜绝探测期间的 TOCTOU。 */
  setPhoneDevice(serial?: string) {
    if (this.busy) throw new Error('任务运行中，请先停止再切换设备。');
    if (this.arbitration().some(state => state.resource === 'phone' && (state.owner || state.fenced))) throw new Error('手机控制进行中，请稍后再切换设备。');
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
    const metadata = this.stores.get(summary.id)?.metadata;
    summary = { ...summary, archived: metadata?.archived, archivedAt: metadata?.archivedAt };
    return ledger ? { ...summary, deferredReportCount: ledger.countDeferred(summary.id), runningSubagentCount: ledger.countActive(summary.id),
      unreadSubagentCount: ledger.countUnread(summary.id) } : summary;
  }

  async startSubagents() {
    const emit = (conversationId: string, event: string, fields: Record<string, unknown>) => {
      if (this.stores.has(conversationId) && !this.deleting.has(conversationId)) {
        this.emit(conversationId, { sequence: 0, timestamp: new Date().toISOString(), event, ...fields });
      }
    };
    this.subagents?.ledger.resolveLegacyDeliveryBranches((id, ancestor, leaf) =>
      this.get(id)?.branchIds(leaf).includes(ancestor) ?? ancestor === leaf);
    await this.subagents?.start({
      change: (event, task) => emit(task.conversationId, event, { task }),
      event: (id, taskEvent) => emit(id, 'async_task_event', { taskId: taskEvent.taskId, runSeq: taskEvent.runSeq, taskEvent }),
      command: (id, command) => emit(id, 'async_task_command_updated', { taskId: command.taskId, runSeq: command.runSeq, command }),
      group: group => emit(group.conversationId, 'async_task_group_updated', { group }),
      branchEligible: run => this.branchEligible(run),
      persistedEntries: id => this.stores.get(id)?.persistedPiEntries() ?? [],
      deferred: id => this.emitDeferred(id),
      wake: id => this.wakeReport(id),
    });
  }

  createAsyncTask(id: string, input: Record<string, unknown>, writeAnchor?: (key: RunKey) => string) {
    if (this.closing) throw new WorkspaceClosingError();
    const workspace = this.get(id);
    if (!workspace) throw new Error('会话不存在。');
    this.assertUnarchived(id);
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
      originLeafId: workspace.originLeafId() }, writeAnchor);
  }

  asyncTaskActions(id: string): AsyncTaskActions | undefined {
    const service = this.subagents;
    if (!service) return;
    return {
      create: input => this.createAsyncTask(id, input, key => this.get(id)!.appendSubagentAnchor(key)),
      status: taskId => {
        if (!taskId) return { tasks: service.list(id) };
        const run = service.get(id, taskId);
        if (!run) throw new Error('子任务不存在。');
        return { task: service.summary(run) };
      },
      send: (taskId, mode, text, runSeq) => {
        const response = service.send(id, taskId, mode, requiredTaskText(text, 'text'), 'main_agent', runSeq);
        if (!response) throw new Error('子任务不存在。');
        return response;
      },
      resume: (taskId, instruction, runSeq) => {
        const task = this.resumeAsyncTask(id, taskId, runSeq, instruction, undefined, key => this.get(id)!.appendSubagentAnchor(key));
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
        const group = service.sealGroup(id, requiredTaskText(groupId, 'groupId'),
          (ancestor, leaf) => this.get(id)!.branchIds(leaf).includes(ancestor));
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

  resumeAsyncTask(id: string, taskId: string, runSeq: number, instruction: unknown, capabilities?: unknown,
    writeAnchor?: (key: RunKey) => string) {
    if (this.closing) throw new WorkspaceClosingError();
    const workspace = this.get(id);
    if (workspace) this.assertUnarchived(id);
    if (workspace) return this.subagents?.resume(id, taskId, runSeq, requiredTaskText(instruction, 'instruction'),
      workspace.persistedLeafId(), asyncTaskCapabilities(capabilities), writeAnchor);
  }

  get eventCursor() { return this.cursor; }

  frozenMemoryPrefix(id: string) { return this.stores.get(id)?.metadata.frozenMemoryPrefix; }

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
      secrets: this.options.secrets, store, memory: this.options.memory, traces: this.traces,
      debugRequests: this.options.debugRequests ? { root: join(dirname(this.options.root), 'debug', 'requests'),
        conversationId: id, maxBytes: this.options.debugRequestsMaxBytes ?? defaultDebugRequestsMaxBytes } : undefined,
      runBrowser: (signal, operation) => this.runBrowserView(id, signal, operation),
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
      this.emit(id, event);
      if (event.event === 'user_message') this.startTitleJob(id);
      if (event.event === 'history_rewound') this.subagents?.refreshBranch(id);
      if (event.event === 'workspace_state' && !workspace.busy) queueMicrotask(() => turns.drain());
    });
    return workspace;
  }

  create() {
    if (this.closing) throw new WorkspaceClosingError();
    for (const summary of this.list()) {
      if (this.deleting.has(summary.id) || summary.busy || summary.archived || this.subagents?.ledger.list(summary.id).length) continue;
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

  async acquireEnvironmentControl(id: string, kind: ControllableEnvironment) {
    const workspace = this.get(id);
    if (!workspace) return undefined;
    const key = `${id}:${kind}`;
    const existing = this.takeover.get(key);
    if (existing) return existing.ready;
    const controller = new AbortController();
    const entry: { controller: AbortController; lease?: ResourceLease; ready: Promise<unknown>; releasing?: boolean } = {
      controller, ready: Promise.resolve(),
    };
    this.takeover.set(key, entry);
    entry.ready = (async () => {
      try {
        return await workspace.acquireEnvironmentControl(kind, async () => {
          entry.lease = await this.arbiter.acquire({ kind: 'user_takeover', id }, [kind], {
            signal: controller.signal,
            blocked: state => {
              if (state?.fenced || state?.reason === 'user_takeover') {
                controller.abort(new ResourceConflict(state.reason));
              }
            },
          });
          controller.signal.throwIfAborted();
        });
      } catch (error) {
        entry.lease?.release();
        if (this.takeover.get(key) === entry) this.takeover.delete(key);
        throw error;
      }
    })();
    return entry.ready;
  }

  async releaseEnvironmentControl(id: string, kind: ControllableEnvironment) {
    const workspace = this.get(id) ?? this.workspaces.get(id);
    if (!workspace) return;
    const key = `${id}:${kind}`;
    const entry = this.takeover.get(key);
    if (entry) {
      entry.releasing = true;
      entry.controller.abort(new ResourceConflict('已结束接管。'));
    }
    await entry?.ready.catch(() => {});
    try {
      return await workspace.releaseEnvironmentControl(kind,
        !this.arbitration().some(state => state.resource === kind && state.fenced));
    } finally {
      entry?.lease?.release();
      if (entry && this.takeover.get(key) === entry) this.takeover.delete(key);
    }
  }

  async runAgentExclusive<T>(id: string, kind: ControllableEnvironment, signal: AbortSignal | undefined, operation: () => Promise<T>) {
    const lease = await this.arbiter.acquire({ kind: 'main', id }, [kind], { signal });
    try {
      signal?.throwIfAborted();
      return await operation();
    } finally { lease.release(); }
  }

  runBrowserView<T>(id: string, signal: AbortSignal | undefined, operation: () => Promise<T>) {
    const state = this.arbitration().find(state => state.resource === 'browser');
    if (state?.owner?.kind === 'user_takeover' && state.owner.id === id) {
      return this.controlBrowser(id, operation);
    }
    return this.runAgentExclusive(id, 'browser', signal, operation);
  }

  async controlBrowser<T>(id: string, operation: () => Promise<T>) {
    const state = this.arbitration().find(state => state.resource === 'browser');
    if (state?.owner?.kind !== 'user_takeover' || state.owner.id !== id || this.takeover.get(`${id}:browser`)?.releasing) throw new ResourceConflict('请先点击「控制浏览器」获取控制权。');
    if (state?.fenced) throw new ResourceConflict(state.reason ?? '浏览器正在隔离。');
    return operation();
  }

  async releaseAllEnvironmentControls() {
    const releases: Promise<unknown>[] = [];
    for (const workspace of this.workspaces.values()) {
      for (const kind of ['browser', 'phone'] as const) {
        if (workspace.controlGate.owner(kind) === 'user' || this.takeover.has(`${workspace.summary().id}:${kind}`)) {
          releases.push(this.releaseEnvironmentControl(workspace.summary().id, kind).catch(() => {}));
        }
      }
    }
    await Promise.all(releases);
  }

  async controlPhone<T>(workspace: Workspace, operation: () => Promise<T>): Promise<T> {
    const id = workspace.summary().id;
    const state = this.arbitration().find(state => state.resource === 'phone');
    if (state?.fenced) throw new ResourceConflict(state.reason ?? '手机正在隔离。');
    if (this.takeover.get(`${id}:phone`)?.releasing) throw new EnvironmentControlConflict('请先点击「控制手机」获取控制权。');
    if (state?.owner?.kind !== 'user_takeover' || state.owner.id !== id) {
      throw new EnvironmentControlConflict('当前会话未获取手机控制权。');
    }
    return workspace.controlPhone(operation);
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
        await this.releaseEnvironmentControl(id, 'phone');
        await this.releaseEnvironmentControl(id, 'browser');
        await workspace.close(true);
        this.workspaces.delete(id);
      }
      archiveConversation(store, this.subagents?.finishedSessions(id) ?? [], this.archiveRoot, this.options.secrets);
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
      resourceFences: this.arbitration(), models: this.models(), titleMaxLength: this.options.maxTitleLength ?? 80,
      capabilities: { observations: true, modelSelection: !!this.options.models, messageEditing: true, debugRequests: this.options.debugRequests ?? false } };
  }

  snapshot(id: string): ConversationSnapshot | undefined {
    const workspace = this.get(id);
    if (!workspace) return undefined;
    return { ...workspace.state(), serverId: this.serverId, cursor: this.cursor,
      conversation: this.withTaskCount(workspace.summary()), events: workspace.eventsAfter(0),
      asyncTasks: this.subagents?.list(id) ?? [], taskGroups: this.subagents?.ledger.groups(id) ?? [],
      deferredBatches: this.deferredBatches(id), resourceFences: this.arbitration() };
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

  arbitration() { return this.arbiter.snapshot(); }

  arbitrationSnapshot() { return { cursor: this.cursor, resources: this.arbitration() }; }

  async resetFence(kind: ExclusiveResourceKind) {
    await this.arbiter.reset(kind);
    const snapshot = this.arbitrationSnapshot();
    return { ...snapshot, resource: snapshot.resources.find(state => state.resource === kind)! };
  }

  deferredBatches(id: string) { return this.subagents?.ledger.deferredBatches(id) ?? []; }

  private emitDeferred(id: string) {
    if (!this.stores.has(id) || this.deleting.has(id)) return;
    this.emit(id, { sequence: 0, timestamp: new Date().toISOString(),
      event: 'deferred_batches_updated', deferredBatches: this.deferredBatches(id) });
  }

  private assertUnarchived(id: string) {
    if (this.stores.get(id)?.metadata.archived) throw new ConversationArchiveConflict('会话已归档。');
  }

  assertTaskChatWritable(id: string) {
    if (this.stores.get(id)?.metadata.archived === true) {
      throw new ConversationArchiveConflict('会话已归档，取消归档后可发送指令或回答提问。');
    }
  }

  setArchived(id: string, archived: boolean) {
    const store = this.stores.get(id);
    if (!store || this.deleting.has(id)) return;
    if (archived && this.coordinators.get(id)?.busy) {
      throw new ConversationArchiveConflict('会话正在处理消息或汇报，请等待当前任务结束后再归档。');
    }
    if (Boolean(store.metadata.archived) !== archived) {
      if (!archived) this.deferArchived(id);
      store.update({ archived, archivedAt: archived ? new Date().toISOString() : undefined });
      if (archived) this.deferArchived(id);
      this.emit(id, { sequence: 0, timestamp: new Date().toISOString(), event: 'conversation_updated' });
    }
    return this.withTaskCount(this.get(id)!.summary());
  }

  async importDelivery(id: string, batchId: string) {
    const workspace = this.get(id);
    if (!workspace) return;
    this.assertUnarchived(id);
    return this.coordinators.get(id)!.atIdle(() => {
      this.assertUnarchived(id);
      const keys = this.subagents?.ledger.importDelivery(id, batchId, workspace.persistedLeafId());
      if (keys === undefined) return;
      if (!keys) throw new ConversationArchiveConflict('该批次当前不可导入。');
      this.subagents!.deliveryChanged(keys);
      this.emitDeferred(id);
      this.wakeReport(id);
      const deferredBatches = this.deferredBatches(id);
      return { cursor: this.eventCursor, batchId, accepted: true as const, deferredBatches, deferredReportCount: deferredBatches.length };
    });
  }

  private branchEligible(run: TaskRun) {
    if (run.deliveryState === 'cross_branch') return false;
    const anchor = run.deliveryBatchId
      ? this.subagents!.ledger.deliveryAnchor(run.deliveryBatchId) : run.deliveryAnchorLeafId;
    return !anchor || !!this.get(run.conversationId)?.branchIds().includes(anchor);
  }

  private deferArchived(id: string) {
    const service = this.subagents;
    if (!service) return;
    clearTimeout(this.reportWakeups.get(id)?.timer);
    this.reportWakeups.delete(id);
    const batches = service.ledger.deliveries(id, true);
    for (const batch of batches) service.setDeliveryState(batch.batchId, batch.state, 'deferred_archived', batch.runKeys);
    if (batches.length) this.emitDeferred(id);
  }

  private wakeReport(id: string) {
    if (this.closing) return;
    if (this.stores.get(id)?.metadata.archived) return this.deferArchived(id);
    if (this.reportWakeups.has(id)) return;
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
    if (this.stores.get(id)?.metadata.archived) return this.deferArchived(id);
    const wakeup = this.reportWakeups.get(id);
    const workspace = this.get(id);
    if (this.closing || !wakeup || wakeup.timer || !workspace || this.coordinators.get(id)!.busy) return;
    this.reportWakeups.delete(id);
    const service = this.subagents!;
    let batches: DeliveryBatch[] = [];
    for (const batch of service.ledger.deliveries(id)) {
      if (batch.groupId || batch.imported || batch.state !== 'pending' || batch.attempts) {
        if (!batches.length) batches.push(batch);
        break;
      }
      batches.push(batch);
    }
    if (!batches.length) return;
    void workspace.report(manager => {
      if (this.stores.get(id)?.metadata.archived) {
        this.deferArchived(id);
        return;
      }
      const branch = manager.getBranch().map(entry => entry.id);
      const ancestry = new Set(branch);
      const selected: DeliveryBatch[] = [];
      for (const batch of batches) {
        const history = reportHistory(manager, batch.batchId);
        if (history.reported) {
          service.setDeliveryState(batch.batchId, batch.state, 'reported', batch.runKeys);
          continue;
        }
        if ((batch.anchor && !ancestry.has(batch.anchor)) || (history.discarded && !batch.imported)) {
          service.setDeliveryState(batch.batchId, batch.state, 'orphaned_branch', batch.runKeys);
          this.emitDeferred(id);
          continue;
        }
        selected.push(batch);
      }
      batches = selected;
      if (!selected.length) return;
      const anchors = new Set(selected.map(batch => batch.anchor));
      const batch = service.ledger.coalesce(selected, branch.findLast(entry => anchors.has(entry)) ?? null);
      batches = [batch];
      const tasks = batch.runKeys.map(key => service.summary(service.ledger.get(key)));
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
    }).finally(() => {
      if (!this.stores.get(id)?.metadata.archived) this.wakeReport(id);
    });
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
      this.subagents?.stopRuns();
      for (const workspace of this.workspaces.values()) workspace.cancel();
      await this.releaseAllEnvironmentControls();
      const closed = await Promise.allSettled([...this.workspaces.values()].map(workspace => workspace.close()));
      const errors = closed.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
      if (errors.length) throw new AggregateError(errors, '部分工作台会话关闭失败。');
    } finally {
      this.unsubscribeArbitration?.();
      this.listeners.clear();
      await this.subagents?.close();
    }
  }
}

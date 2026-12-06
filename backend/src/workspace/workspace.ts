import type { ConversationFiles, MessageAttachments } from './attachments.js';
import { clampThinkingLevel, thinkingLevels, type ThinkingLevel } from '../agent/thinking.js';
import type { MemoryStore } from '../memory/store.js';
import { harnessConfig } from '../app/harness-config.js';
import { harnessContextType, taskCheckpointType, traceBranch } from '../trace/trace-data.js';
import type { TraceReader } from '../trace/trace-reader.js';
import { adjustedUsage } from '../diagnostics/model-input.js';
import { RequestStore, type RequestDebugOptions } from '../diagnostics/request-store.js';
import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import { appendReportMessage, hasReportMarker, reportArgs, reportEntryType, reportHistory, reportInvocation, reportPrompt, type ReportTurn } from '../subagent/report.js';
import { persistedEntries, taskAnchorType } from '../subagent/recovery.js';
import type { RunKey } from '../subagent/types.js';
import { reportDeliverMarkdownMetadata } from '../tools/report-deliver-markdown.js';
import type { SynthesisScope } from '../subagent/synthesis.js';
import { randomUUID } from 'node:crypto';
import type { AgentSession, SessionManager } from '@earendil-works/pi-coding-agent';
import type { ConversationStore, TaskCheckpoint } from './conversation-store.js';
import type { EventWriter } from '../agent/events.js';
import { runTask } from '../tasks/run-task.js';
import { ObservationStore, type ObservationReference } from './observations.js';
import type { VisibleObservation } from '../diagnostics/tool-observation.js';
import type { ModelChoice } from '../agent/model-choices.js';
import { providerForModel } from '../app/model-config.js';
import type { AskHumanChannel } from '../tools/ask-human.js';
import { EnvironmentControlGate, type ControllableEnvironment } from '../environment/control-gate.js';
import type { EnvironmentHandle } from '../environment/handle.js';
import type { BrowserObservation } from '../browser/driver.js';
import { clampBrowserViewport, type BrowserControlRequest } from '../browser/control.js';
import type { BrowserControlResult, BrowserLiveFrame, BrowserLiveState } from './browser-live.js';

export interface WorkspaceAgent {
  session: AgentSession;
  environments?: EnvironmentHandle;
  /** 用户任务边界：重置任务状态、联网预算与已初始化的观察帧；SDK 重试/续跑不经过这里。 */
  beginTask?(): void;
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

type ToolWaiting = { kind?: undefined; toolCallId: string; wakeAt?: string; reason: string; question?: { text: string; options?: string[] } };
type TakeoverWaiting = { kind: 'takeover'; environment: ControllableEnvironment; reason: string };

export class EnvironmentControlConflict extends Error {}

const browserUnavailable = '当前会话没有运行中的浏览器会话。';
const phoneLeaseRequired = '请先点击「控制手机」获取控制权。';

/** 一个工作台对应一个 Pi 会话；任务串行，断开浏览器不打断任务。 */
export class Workspace {
  readonly controlGate = new EnvironmentControlGate();
  private readonly workspaceId = randomUUID();
  private preferredBrowserViewport?: { width: number; height: number };
  private agent?: WorkspaceAgent;
  private controller?: AbortController;
  private job?: Promise<void>;
  synthesisScope?: SynthesisScope;
  private reportBaseStatus?: TaskStatus;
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
  private waiting?: ToolWaiting | TakeoverWaiting;
  private cachedLatestBrowserObservation?: ObservationReference;
  private phoneControl?: Promise<unknown>;
  private phoneRelease?: Promise<ReturnType<EnvironmentControlGate['snapshot']>>;
  private pendingQuestion?: { toolCallId: string; resolve: (answer: string) => void; reject: (error: Error) => void };

  constructor(private readonly options: {
    model: string;
    models?: readonly ModelChoice[];
    eventRetention: number;
    observationRetention: number;
    secrets?: string[];
    runBrowser?<T>(signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T>;
    prepareAgent(signal: AbortSignal, modelId: string, write: EventWriter, controlGate: EnvironmentControlGate, sessionManager?: SessionManager, serviceTier?: () => 'fast' | undefined): Promise<WorkspaceAgent>;
    store?: ConversationStore;
    memory?: MemoryStore;
    traces?: TraceReader;
    debugRequests?: RequestDebugOptions;
    files?: ConversationFiles;
  }) {
    if (options.store?.metadata.reportTurn) options.store.piSessionManager();
    const snapshot = options.store?.snapshot(options.traces);
    if (snapshot) {
      this.journal = snapshot.events;
      this.sequence = snapshot.sequence;
      this.modelId = snapshot.metadata.model;
      this.thinkingLevel = snapshot.metadata.thinkingLevel as ThinkingLevel;
      this.fast = snapshot.metadata.fast ?? false;
      this.status = snapshot.metadata.status;
      this.taskId = snapshot.metadata.activeTask?.taskId ?? this.journal.findLast(event => event.event === 'user_message')?.taskId;
      this.startedAt = snapshot.metadata.activeTask?.startedAt ?? this.journal.findLast(event => event.event === 'user_message')?.timestamp;
    } else {
      this.modelId = options.model;
      const choice = this.models().find(model => model.id === options.model);
      if (choice?.defaultThinkingLevel) this.thinkingLevel = choice.defaultThinkingLevel;
    }
    this.requests = new RequestStore(options.observationRetention, options.secrets ?? [], options.debugRequests);
    this.observations = new ObservationStore(options.observationRetention, options.secrets ?? []);
    if (options.store && (options.store.metadata.piFile || options.store.metadata.reportTurn)) {
      this.restoreCheckpoints(options.store.piSessionManager());
    }
    if (options.store) this.recoverInterrupted();
    this.cachedLatestBrowserObservation = this.findLatestBrowserObservation();
    this.controlGate.subscribe(({ entry, snapshot }) => {
      this.updateTakeoverWaiting();
      this.publish('environment_control_changed', { ...entry, environmentControl: snapshot });
      this.publish('workspace_state', this.state());
    });
  }

  get busy() { return !!this.job || this.resetting; }
  state() {
    return { workspaceId: this.workspaceId, conversationId: this.options.store?.id, capabilities: { observations: true, modelSelection: !!this.options.models, messageEditing: true, debugRequests: !!this.options.debugRequests }, status: this.status, busy: this.busy, model: this.modelId,
      models: this.models(), thinkingLevel: this.thinkingLevel, fast: this.fast,
      sessionId: this.agent?.session.sessionId, taskId: this.taskId, startedAt: this.startedAt, sequence: this.sequence, waiting: this.waiting, environmentControl: this.controlGate.snapshot() };
  }
  eventsAfter(sequence: number) { return this.journal.filter(event => event.sequence > sequence); }
  historyMissingAfter(sequence: number) { return sequence < this.evictedThrough; }
  observation(id: string) {
    const cached = this.observations.get(id);
    if (cached) return cached;
    const convId = this.options.store?.id;
    if (!convId || !this.journal.some(event => (event.observation as ObservationReference | undefined)?.id === id)) return;
    const observation = this.options.traces?.readToolObservation(convId, id);
    if (observation) this.observations.add(id, observation);
    return observation;
  }
  async acquireEnvironmentControl(environment: ControllableEnvironment, waitForOwnership?: () => Promise<void>) {
    if (environment === 'phone') {
      if (this.phoneRelease) await this.phoneRelease;
      return this.controlGate.acquire(environment, { waitInFlight: async () => {
        await waitForOwnership?.();
        await this.agent?.environments?.phone.waitForInFlight();
      } });
    }
    const browser = this.agent?.environments?.browser;
    if (!browser?.hasActiveSession()) throw new EnvironmentControlConflict(browserUnavailable);
    return this.controlGate.acquire(environment, { waitInFlight: async () => {
      await waitForOwnership?.();
      await browser.waitForInFlight();
      if (!browser.hasActiveSession()) throw new EnvironmentControlConflict(browserUnavailable);
    } });
  }

  async releaseEnvironmentControl(environment: ControllableEnvironment, cleanup = true) {
    if (environment === 'browser') {
      const wasControlling = this.controlGate.isUserControlling('browser');
      await this.agent?.environments?.browser.waitForInFlight();
      if (wasControlling && cleanup) await this.agent?.environments?.browser.releaseHeldInput().catch(() => {});
      const snapshot = this.controlGate.release(environment);
      // 若 Agent 正处于 ask_human 挂起等待，用户结束浏览器接管并点击「完成」后立即唤醒 Agent 继续处理。
      // 唤醒回答由 Harness 生成而非用户输入，以 harness_context 事件留痕注入正文与来源。
      if (wasControlling && this.pendingQuestion && !this.resetting && !this.closed) {
        const pending = this.pendingQuestion;
        const answer = '用户已在浏览器中完成接管操作，请调用 browser_observe 观察最新页面并继续处理。';
        this.publish('harness_context', {
          kind: 'takeover_wake', title: '接管唤醒', summary: '浏览器',
          text: answer, note: '用户结束浏览器接管后，Harness 自动以该回答唤醒挂起的 ask_human。',
          meta: { toolCallId: pending.toolCallId },
        });
        pending.resolve(answer);
      }
      return snapshot;
    }
    if (!this.phoneControl) return this.releasePhoneControl();
    this.phoneRelease ??= this.phoneControl.then(() => {}, () => {}).then(() => this.releasePhoneControl())
      .finally(() => { this.phoneRelease = undefined; });
    return this.phoneRelease;
  }

  private releasePhoneControl() {
    return this.controlGate.release('phone', { onRelease: () => this.agent?.environments?.phone.reset() });
  }

  async controlPhone<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closed || this.resetting || this.phoneRelease) {
      throw new EnvironmentControlConflict(phoneLeaseRequired);
    }
    const phoneState = this.controlGate.snapshot().phone;
    if (phoneState.owner !== 'user') throw new EnvironmentControlConflict(phoneLeaseRequired);
    if (!phoneState.acquiredAt) throw new EnvironmentControlConflict('正在等待上一条手机操作结束，请稍候。');
    const pending = (this.phoneControl?.then(() => {}, () => {}) ?? Promise.resolve()).then(operation);
    this.phoneControl = pending;
    try { return await pending; }
    finally { if (this.phoneControl === pending) this.phoneControl = undefined; }
  }

  browserLiveState(): BrowserLiveState {
    return this.browserState();
  }

  async browserLiveFrame(signal?: AbortSignal): Promise<BrowserLiveFrame> {
    const observation = await this.agent?.environments?.browser.captureLiveFrame(signal);
    return this.browserFrame(observation);
  }

  async resizeBrowserViewport(viewport: { width: number; height: number }, signal?: AbortSignal): Promise<BrowserLiveFrame> {
    signal?.throwIfAborted();
    this.preferredBrowserViewport = clampBrowserViewport(viewport.width, viewport.height);
    const observation = await this.agent?.environments?.browser.resizeViewport(viewport.width, viewport.height, signal);
    return this.browserFrame(observation);
  }

  async controlBrowser(request: BrowserControlRequest, signal?: AbortSignal): Promise<BrowserControlResult> {
    if (this.closed || this.resetting) throw new EnvironmentControlConflict('请先点击「控制浏览器」获取控制权。');
    const browserState = this.controlGate.snapshot().browser;
    if (browserState.owner !== 'user') throw new EnvironmentControlConflict('请先点击「控制浏览器」获取控制权。');
    if (!browserState.acquiredAt) throw new EnvironmentControlConflict('正在等待上一条浏览器操作结束，请稍候。');
    const browser = this.agent?.environments?.browser;
    if (!browser?.hasActiveSession()) throw new EnvironmentControlConflict(browserUnavailable);
    try {
      const { ok, error, observation } = await browser.executeUserControl(request, signal);
      return { ok, ...(error !== undefined ? { error: this.redact(error) } : {}), frame: this.browserFrame(observation) };
    } catch (error) {
      if (!browser.hasActiveSession()) throw new EnvironmentControlConflict(browserUnavailable);
      throw error;
    }
  }

  private findLatestBrowserObservation(): ObservationReference | undefined {
    for (let index = this.journal.length - 1; index >= 0; index--) {
      const reference = this.journal[index].observation as ObservationReference | undefined;
      if (reference?.kind === 'browser') return reference;
    }
    return undefined;
  }

  private redactOptional(value?: string) {
    return value === undefined ? undefined : this.redact(value);
  }

  private browserFrame(observation?: BrowserObservation): BrowserLiveFrame {
    const state = this.browserState(observation);
    const image = observation?.screenshot;
    return image ? { ...state, image: { width: image.width, height: image.height },
      screenshot: { mimeType: image.mimeType, data: image.base64 } } : state;
  }

  private browserState(observation?: BrowserObservation): BrowserLiveState {
    const browser = this.agent?.environments?.browser;
    const active = browser?.hasActiveSession() ?? false;
    const latest = this.cachedLatestBrowserObservation;
    const metadata = active ? observation ?? browser?.lastObserved() : latest;
    const tabs = (metadata?.tabs ?? []).map(tab => ({
      ...tab,
      ...(tab.url !== undefined ? { url: this.redact(tab.url) } : {}),
      ...(tab.title !== undefined ? { title: this.redact(tab.title) } : {}),
    }));
    const dialog = metadata?.dialog ? {
      ...metadata.dialog,
      ...(metadata.dialog.message !== undefined ? { message: this.redact(metadata.dialog.message) } : {}),
    } : undefined;
    return { active, viewport: browser?.viewportSize ?? this.preferredBrowserViewport,
      ...(active && browser ? { viewportRevision: browser.currentViewportRevision } : {}),
      latestObservationId: latest?.id,
      url: this.redactOptional(metadata?.url), title: this.redactOptional(metadata?.title),
      tab: metadata?.tab, tabs, dialog, epoch: metadata?.epoch };
  }

  private updateTakeoverWaiting() {
    if (this.status !== 'running' && this.waiting?.kind !== 'takeover') return;
    const { browser, phone } = this.controlGate.snapshot();
    const paused = [browser, phone].find(entry => entry.pausedAgent);
    if (paused && (this.status === 'running' || this.status === 'waiting')) {
      this.waiting = { kind: 'takeover', environment: paused.environment,
        reason: paused.environment === 'browser' ? '用户正在控制浏览器' : '用户正在控制手机' };
      this.status = 'waiting';
    } else if (!paused && this.waiting?.kind === 'takeover') {
      this.waiting = undefined;
      if (this.busy && !this.controller?.signal.aborted) this.status = 'running';
    }
  }

  get files() {
    if (!this.options.files) throw new Error('会话文件服务未配置。');
    return this.options.files;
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

  private publish = (event: string, fields: Record<string, unknown> = {}, taskId = this.taskId) => {
    if (event === 'model_request') fields = this.requests.add(String(fields.role), String(fields.model), fields.payload);
    // fast 模式：Pi 1.4.0 的 streamSimple 不透传 serviceTier，SDK 不会自动叠加 2x 计费倍率；
    // 这里在写事件的统一入口按 2x 校正 cost，保证 heading 与时间线用量 tab 显示真实花费。
    if ((event === 'model_input_usage' || event === 'assistant_message') && fields.usage) {
      fields = { ...fields, usage: adjustedUsage(fields.usage as { cost?: object }, this.fast) };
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
    if (event === 'tool_execution_end' && this.waiting && !this.waiting.kind && this.waiting.toolCallId === fields.toolCallId) {
      this.waiting = undefined;
      if (this.status === 'waiting') this.status = 'running';
      this.updateTakeoverWaiting();
      stateChanged = true;
    }
    if (fields.observation) fields = { ...fields, observation: this.observations.add(String(fields.toolCallId), fields.observation as VisibleObservation) };
    let serialized = JSON.stringify({ ...fields, sequence: ++this.sequence, timestamp: new Date().toISOString(), event, taskId });
    for (const secret of this.options.secrets ?? []) if (secret) serialized = serialized.split(secret).join('[REDACTED]');
    const entry: WorkspaceEvent = JSON.parse(serialized);
    const manager = this.agent?.session.sessionManager;
    if (event === 'harness_context' && manager) {
      const context = { ...fields, taskId, ...(fields.kind === 'subagent_report_wake' ? { fast: this.fast } : {}) };
      // Pi notifies subscribers before appending the message that triggered them.
      queueMicrotask(() => manager.appendCustomEntry(harnessContextType, context));
    }
    this.journal.push(entry);
    const obsRef = entry.observation as ObservationReference | undefined;
    if (obsRef?.kind === 'browser') this.cachedLatestBrowserObservation = obsRef;
    if (!this.options.store && this.journal.length > this.options.eventRetention) {
      const removed = this.journal.shift()!;
      this.evictedThrough = removed.sequence;
      if (removed.event === 'user_message' && removed.taskId) this.checkpoints.delete(removed.taskId);
      if ((removed.observation as ObservationReference | undefined)?.id === this.cachedLatestBrowserObservation?.id) {
        this.cachedLatestBrowserObservation = this.findLatestBrowserObservation();
      }
    }
    if (this.options.store && ['workspace_state', 'user_message', 'session_ready', 'model_changed', 'history_rewound',
      'task_completed', 'task_failed', 'task_cancelled', 'task_interrupted'].includes(event)) {
      const store = this.options.store;
      const fallback = event === 'user_message' && store.metadata.title === '新会话' &&
        (!store.metadata.titleSource || store.metadata.titleSource === 'new' || store.metadata.titleSource === 'fallback');
      store.update({
        title: fallback ? String(fields.text || (fields.attachments as MessageAttachments['items'])?.[0]?.name || '新会话').trim().slice(0, 80) : store.metadata.title,
        titleSource: fallback ? 'fallback' : store.metadata.titleSource ?? 'fallback',
        model: this.modelId, thinkingLevel: this.thinkingLevel, fast: this.fast,
        status: this.reportBaseStatus ?? this.status, updatedAt: entry.timestamp,
      });
    }
    for (const listener of this.listeners) listener(entry);
    if (stateChanged) this.publish('workspace_state', this.state());
  };

  submit(prompt: string, modelId = this.modelId, thinkingLevel = this.thinkingLevel, fast = this.fast, attachments?: MessageAttachments, acceptedId?: string) {
    return this.start(prompt, modelId, thinkingLevel, fast, attachments, undefined, acceptedId);
  }

  regenerate(taskId: string, prompt: string, modelId = this.modelId, thinkingLevel = this.thinkingLevel, fast = this.fast, attachments?: MessageAttachments, acceptedId?: string) {
    const original = this.journal.find(event => event.event === 'user_message' && event.taskId === taskId);
    if (!original) throw new Error('这条消息已不在当前历史中，请刷新后重试。');
    return this.start(prompt, modelId, thinkingLevel, fast, attachments, original, acceptedId);
  }

  private start(prompt: string, modelId: string, thinkingLevel: ThinkingLevel, fast: boolean, attachments?: MessageAttachments, original?: WorkspaceEvent, acceptedId?: string) {
    if (this.closed) throw new Error('工作台正在关闭。');
    if (this.busy) throw new Error('当前任务尚未结束，请先停止或等待完成。');
    if (!prompt.trim() && !attachments?.items.length) throw new Error('请输入任务。');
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
    this.taskId = acceptedId ?? randomUUID();
    this.startedAt = new Date().toISOString();
    this.status = !original && this.agent && this.agent.session.model?.id === modelId ? 'running' : 'preparing';
    const checkpoint: TaskCheckpoint = { taskId: this.taskId, rawPrompt: prompt.trim(),
      model: modelId, thinkingLevel, fast, attachments: attachments?.items };
    this.options.store?.update({ model: modelId, thinkingLevel, fast, status: this.status,
      activeTask: { taskId: this.taskId, startedAt: this.startedAt, checkpoint,
        recoveryLeafId: this.agent?.session.sessionManager.getLeafId() ?? this.options.store.metadata.leafId ?? null } });
    this.controller = new AbortController();
    const controller = this.controller;
    const message = { text: checkpoint.rawPrompt, model: modelId, thinkingLevel, fast, attachments: checkpoint.attachments };
    // 先占用执行槽，再发布消息和开始异步准备。
    this.job = Promise.resolve().then(async () => {
      let started = false;
      let preparationError: string | undefined;
      try {
        controller.signal.throwIfAborted();
        // 设备保障由 PhoneRuntimeHandle 在 phone 工具执行前按需进行，纯联网任务不触碰手机。
        if (original) {
          const discarded = this.journal.filter(event => event.sequence >= original.sequence);
          // 准备失败的任务还没有 Pi 消息；从之后第一个真正提交过的任务回退即可。
          const discardedCheckpoint = discarded.map(event => this.checkpoints.get(event.taskId!)).find(Boolean);
          const manager = this.agent?.session.sessionManager ?? this.options.store?.piSessionManager();
          const beforeCheckpoint = discardedCheckpoint ? manager?.getEntry(discardedCheckpoint)?.parentId ?? null : undefined;
          if (beforeCheckpoint !== undefined) {
            const store = this.options.store;
            const activeTask = store?.metadata.activeTask;
            if (activeTask) store.update({ activeTask: { ...activeTask, recoveryLeafId: beforeCheckpoint },
              leafId: beforeCheckpoint, resumeLeafId: beforeCheckpoint });
            if (this.agent) {
              const { session } = this.agent;
              if (beforeCheckpoint === null) session.sessionManager.resetLeaf();
              else session.sessionManager.branch(beforeCheckpoint);
              session.refreshContext();
            }
          }
          for (const event of discarded) if (event.taskId) this.checkpoints.delete(event.taskId);
          this.journal = this.journal.filter(event => event.sequence < original.sequence && event.event !== 'history_rewound');
          this.observations.retain(new Set(this.journal.flatMap(event => {
            const reference = event.observation as { id: string } | undefined;
            return reference ? [reference.id] : [];
          })));
          this.cachedLatestBrowserObservation = this.findLatestBrowserObservation();
          this.publish('history_rewound', { beforeSequence: original.sequence, replacedTaskId: original.taskId });
          this.publish('user_message', message);
        }
        await this.prepareSession(controller, modelId);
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
        this.options.store?.savePiSession(agent.session.sessionManager, true);
        agent.beginTask?.();
        agent.session.setThinkingLevel(thinkingLevel, { persist: false });
        this.thinkingLevel = thinkingLevel;
        this.status = 'running';
        this.publish('workspace_state', this.state());
        started = true;
        // Pi 的状态条目不进入模型上下文；作为本轮用户消息之前的精确回退点。
        this.checkpoints.set(this.taskId!, agent.session.sessionManager.appendCustomEntry(taskCheckpointType, checkpoint));
        // 附件清单拼接进模型 prompt、图片以内联块随请求发送：注入内容以 harness_context 事件留痕。
        if (attachments?.manifest) {
          const { files, inlineImages, skipped } = attachments.report;
          this.publish('harness_context', {
            kind: 'attachments', title: '附件上下文注入',
            summary: `${files} 附件 · ${inlineImages} 图内联${skipped.length ? ` · ${skipped.length} 图跳过` : ''}`,
            text: attachments.manifest,
            note: '附件清单拼接在用户消息正文之后注入模型上下文；imageBlock 标记的图片另以内联图片块随本轮请求发送。',
            meta: { files, inlineImages, ...(skipped.length ? { skippedImages: skipped } : {}) },
          });
        }
        const modelPrompt = [prompt.trim(), attachments?.manifest].filter(Boolean).join('\n\n');
        await runTask(agent.session, modelPrompt, controller.signal, this.publish,
          { streamText: true, includeObservations: true, images: attachments?.images });
        this.status = 'completed';
      } catch (error) {
        this.status = controller.signal.aborted ? 'cancelled' : 'failed';
        // runTask 已报告运行失败；准备阶段失败由工作台报告。
        preparationError = error instanceof Error ? error.message : String(error);
        if (!started) this.publish(controller.signal.aborted ? 'task_cancelled' : 'task_failed', { message: preparationError });
      } finally {
        this.waiting = undefined;
        this.pendingQuestion?.reject(new Error('任务已结束，不再等待回答。'));
        this.pendingQuestion = undefined;
        this.job = undefined;
        this.controller = undefined;
        const store = this.options.store;
        if (store) {
          const manager = this.agent?.session.sessionManager;
          const file = manager?.getSessionFile();
          if (file && existsSync(file)) store.savePiSession(manager!);
          else if (file && store.metadata.piFile === basename(file)) store.update({ piFile: undefined, leafId: null });
          const active = store.metadata.activeTask;
          const checkpointId = this.checkpoints.get(checkpoint.taskId);
          const durable = file && existsSync(file) && checkpointId && manager?.getBranch().some(entry => entry.id === checkpointId);
          store.update({ activeTask: undefined, resumeLeafId: undefined, status: this.status,
            unpersistedTask: !durable && active ? { ...active, error: preparationError } : undefined,
            leafId: store.metadata.piFile ? manager?.getLeafId() ?? store.metadata.leafId ?? null : null });
        }
        this.publish('workspace_state', this.state());
      }
    });
    if (!original) this.publish('user_message', message);
    this.publish('workspace_state', this.state());
    return this.taskId;
  }

  get frozenMemoryPrefix() { return this.options.store?.metadata.frozenMemoryPrefix; }

  private async prepareSession(controller: AbortController, modelId: string) {
    if (this.agent) return;
    const { store, memory } = this.options;
    if (store && memory && !store.metadata.frozenMemoryPrefix) {
      const indexes = await memory.readFrozenIndexes();
      controller.signal.throwIfAborted();
      store.update({ frozenMemoryPrefix: { ...indexes, capturedAt: new Date().toISOString() } });
    }
    const manager = store?.piSessionManager();
    const resumed = manager?.getLeafId() != null;
    this.agent = await this.options.prepareAgent(controller.signal, modelId, this.publish, this.controlGate,
      manager, () => this.fast ? 'fast' : undefined);
    const { session } = this.agent;
    if (resumed && harnessConfig.compaction.enabled) {
      const usage = session.getContextUsage();
      if (usage?.tokens != null && usage.tokens >= usage.contextWindow * harnessConfig.compaction.coldWakeupThresholdRatio) {
        controller.signal.throwIfAborted();
        const abort = () => { session.abortCompaction(); };
        controller.signal.addEventListener('abort', abort, { once: true });
        try { await session.compact(); }
        finally { controller.signal.removeEventListener('abort', abort); }
      }
    }
    if (this.preferredBrowserViewport) {
      const { width, height } = this.preferredBrowserViewport;
      const browser = this.agent.environments?.browser;
      if (browser) {
        const resize = () => browser.resizeViewport(width, height, controller.signal);
        await (browser.hasActiveSession() && this.options.runBrowser ? this.options.runBrowser(controller.signal, resize) : resize());
      }
    }
    this.restoreCheckpoints();
    this.modelId = modelId;
    this.publish('session_ready', { sessionId: this.agent.session.sessionId, model: this.modelId });
  }

  persistedLeafId() {
    const manager = this.agent?.session.sessionManager;
    const file = manager?.getSessionFile();
    return file && existsSync(file) ? manager!.getLeafId() : this.storedLeafId();
  }

  branchIds(leaf?: string) {
    const manager = this.agent?.session.sessionManager ??
      (this.options.store?.metadata.piFile ? this.options.store.piSessionManager() : undefined);
    if (!manager || (leaf && !manager.getEntry(leaf))) return [];
    return manager.getBranch(leaf).map(entry => entry.id);
  }

  private storedLeafId() {
    const metadata = this.options.store?.metadata;
    return metadata?.resumeLeafId !== undefined ? metadata.resumeLeafId : metadata?.leafId ?? null;
  }

  originLeafId() {
    return this.agent ? this.agent.session.sessionManager.getLeafId() : this.storedLeafId();
  }

  appendSubagentAnchor(run: RunKey) {
    const manager = this.agent?.session.sessionManager;
    const file = manager?.getSessionFile();
    // The current user turn must already be durable before its tools can dispatch.
    if (!this.job || !manager || !file || !existsSync(file)) throw new Error('主会话当前轮次尚未持久化。');
    return manager.appendCustomEntry(taskAnchorType, run);
  }

  private publishReportEvent(event: string, fields: Record<string, unknown> | undefined, batchId: string) {
    if (event === 'assistant_message' && Array.isArray(fields?.content)) {
      fields = { ...fields, content: fields.content.map(part => {
        if (part.type !== 'toolCall' || part.name !== reportDeliverMarkdownMetadata.name) return part;
        return { type: part.type, id: part.id, name: part.name, arguments: reportArgs(part.arguments ?? {}) };
      }) };
    }
    if (fields?.tool === reportDeliverMarkdownMetadata.name) {
      if (event === 'tool_execution_start') {
        fields = { ...fields, args: reportArgs((fields.args ?? {}) as Record<string, unknown>) };
      }
      if (event === 'tool_execution_end' && !fields.isError) {
        const delivery = fields.result as { artifactId?: string; name?: string } | undefined;
        if (delivery?.artifactId) {
          const delivered = this.journal.some(entry => entry.taskId === batchId && entry.event === 'tool_execution_end' &&
            entry.tool === reportDeliverMarkdownMetadata.name && !entry.isError &&
            (entry.result as { artifactId?: string } | undefined)?.artifactId === delivery.artifactId);
          fields = delivered
            ? { ...fields, result: { name: delivery.name, existingArtifactId: delivery.artifactId, duplicate: true } }
            : { ...fields, details: { delivery } };
        }
      }
    }
    this.publish(event, fields);
  }

  async report(select: (manager: SessionManager) => ReportTurn | undefined, lifecycle: {
    onStopped(): void;
    onFailed(): void;
  }) {
    if (this.busy || this.closed || this.options.store?.metadata.archived) return;
    const controller = new AbortController();
    const previous = { taskId: this.taskId, startedAt: this.startedAt, status: this.status };
    this.reportBaseStatus = previous.status;
    this.controller = controller;
    this.stopReport = lifecycle.onStopped;
    this.job = Promise.resolve().then(async () => {
      let turn: ReportTurn | undefined;
      try {
        await this.prepareSession(controller, this.modelId);
        controller.signal.throwIfAborted();
        const agent = this.agent!;
        const { session } = agent;
        const manager = session.sessionManager;
        turn = select(manager);
        if (!turn) return;
        const history = reportHistory(manager, turn.batchId);
        if (history.reported) {
          turn.onReported();
          return;
        }
        this.taskId = turn.batchId;
        this.startedAt = new Date().toISOString();
        this.status = 'running';
        const prompt = reportPrompt(turn.tasks);
        turn.onInjecting();
        const piFile = manager.getSessionFile();
        if (piFile) this.options.store?.update({ reportTurn: { batchId: turn.batchId, piFile: basename(piFile) } });
        // An explicit import on another branch can use the existing batch in
        // its invocation. The original durable marker remains unique.
        if (!history.injected && !history.discarded) {
          await appendReportMessage(session, turn.batchId, prompt);
        }
        const batchId = turn.batchId;
        const wakeRecorded = manager.getBranch().some(entry => {
          if (entry.type !== 'custom' || entry.customType !== harnessContextType) return false;
          const { taskId, kind } = entry.data as { taskId?: string; kind?: string };
          return taskId === batchId && kind === 'subagent_report_wake';
        });
        if (!wakeRecorded) this.publish('harness_context', {
          kind: 'subagent_report_wake', title: '子任务汇报', summary: `${turn.tasks.length} 个子任务`,
          text: prompt, meta: { batchId, taskIds: turn.tasks.map(task => task.taskId) },
        });
        let confirmed = false;
        const confirmInjection = () => {
          if (confirmed || !piFile) return;
          confirmed = hasReportMarker(persistedEntries(piFile, { containing: [reportEntryType] }), turn!.batchId);
          if (confirmed) turn!.onInjected();
        };
        confirmInjection();
        this.synthesisScope = { conversationId: this.summary().id, batchId: turn.batchId,
          artifactIds: new Set(turn.tasks.flatMap(task => task.artifacts.filter(artifact => artifact.grantedToParent).map(artifact => artifact.artifactId))) };
        try {
          agent.beginTask?.();
          session.setThinkingLevel(this.thinkingLevel, { persist: false });
          this.publish('workspace_state', this.state());
          await runTask(session, reportInvocation(turn.batchId, history.discarded ? prompt : undefined), controller.signal,
            (event, fields) => {
              if (event === 'turn_start') confirmInjection();
              this.publishReportEvent(event, fields, turn!.batchId);
            }, { streamText: true });
          confirmInjection();
          if (!reportHistory(manager, turn.batchId).reported) throw new Error('汇报 turn 没有完成回复。');
          this.saveReportLeaf();
          turn.onReported();
        } finally {
          this.synthesisScope = undefined;
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          lifecycle.onFailed();
          throw error;
        }
      } finally {
        try { if (turn) this.saveReportLeaf(); }
        finally {
          this.taskId = previous.taskId;
          this.startedAt = previous.startedAt;
          this.status = previous.status;
          this.reportBaseStatus = undefined;
          this.stopReport = undefined;
          this.controller = undefined;
          this.job = undefined;
          this.publish('workspace_state', this.state());
        }
      }
    });
    this.publish('workspace_state', this.state());
    await this.job;
  }

  private saveReportLeaf() {
    const store = this.options.store;
    const manager = this.agent?.session.sessionManager;
    if (!store || !manager) return;
    store.savePiSession(manager);
    store.update({ leafId: manager.getLeafId(), resumeLeafId: undefined, reportTurn: undefined });
  }

  rejectQueuedTurn(taskId: string, error: unknown) {
    this.publish('task_failed', { message: error instanceof Error ? error.message : String(error) }, taskId);
  }

  private stopReport?: () => void;

  cancel() {
    if (!this.controller) return false;
    if (!this.closed) this.stopReport?.();
    this.status = 'cancelling';
    this.controller.abort(new Error('用户停止了任务。'));
    this.publish('workspace_state', this.state());
    return true;
  }

  private restoreCheckpoints(manager = this.agent?.session.sessionManager) {
    if (!manager) return;
    const activeTasks = new Set(this.journal.filter(event => event.event === 'user_message').map(event => event.taskId));
    for (const entry of manager.getBranch()) {
      if (entry.type !== 'custom' || entry.customType !== taskCheckpointType) continue;
      const taskId = (entry.data as { taskId?: string } | undefined)?.taskId;
      if (taskId && activeTasks.has(taskId)) this.checkpoints.set(taskId, entry.id);
    }
  }

  private recoverInterrupted() {
    const store = this.options.store!;
    const active = store.metadata.activeTask;
    if (!active) return;
    const leafId = store.traceLeafId();
    const file = store.traceFile();
    const durable = file && traceBranch(file, leafId).some(entry => entry.type === 'custom' &&
      entry.customType === taskCheckpointType && (entry.data as TaskCheckpoint).taskId === active.taskId);
    this.status = 'interrupted';
    store.update({ activeTask: undefined, status: this.status, leafId,
      unpersistedTask: durable ? undefined : active, resumeLeafId: active.recoveryLeafId });
  }

  async reset() {
    if (this.options.store) throw new Error('持久化会话请通过新建会话保留历史。');
    if (this.busy) throw new Error('任务运行中，请先停止再新建会话。');
    this.resetting = true;
    try {
      await this.releaseEnvironmentControl('phone');
      await this.releaseEnvironmentControl('browser');
      await this.agent?.dispose();
      this.agent = undefined;
      this.status = 'idle';
      this.taskId = undefined;
      this.startedAt = undefined;
      this.journal = [];
      this.cachedLatestBrowserObservation = undefined;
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

  async close(purgeFiles = false) {
    this.closed = true;
    this.cancel();
    this.controlGate.dispose();
    await this.job?.catch(() => {}); // 汇报失败由 SessionRegistry 报告。
    await this.phoneControl?.catch(() => {});
    await this.agent?.dispose();
    await this.options.files?.close(purgeFiles);
    this.observations.clear();
    this.listeners.clear();
  }
}

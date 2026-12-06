import { TraceReader } from '../trace/trace-reader.js';
import { ResourceArbiter, type RemoteCheck, type ResourceLease } from '../environment/resource-arbiter.js';
import { DualQuotaScheduler } from './dual-quota-scheduler.js';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { Queue, QueueEvents, Worker, type RedisOptions } from 'bullmq';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { CommandDispatcher } from './command-dispatcher.js';
import { SideChatDeltaRedactor, sideChatText } from './events.js';
import { persistedCommandIds } from './execute.js';
import { argsFingerprint, childSessionPath, repairDanglingToolCalls, sideEffectDomain, taskAnchorId, terminalReply } from './recovery.js';
import { hasReportMarker } from './report.js';
import type { AskHumanAnswer, AskHumanChannel } from '../tools/ask-human.js';
import type { ArtifactStore } from '../artifacts/store.js';
import type { SubagentPolicy } from '../app/harness-config.js';
import { isTerminal, TaskLedger, taskSummary, type DeliveryBatch, type TaskRun } from './ledger.js';
import { jobIdFor, type AsyncTaskArtifactRef, type AsyncTaskCapability, type AsyncTaskCommand, type AsyncTaskCommandSource,
  type AsyncTaskEvent, type AsyncTaskGroupSummary, type AsyncTaskWaitingQuestion, type AsyncTaskSummary, type RunKey, type TaskInput,
  type ExclusiveResourceKind, type SideEffectResolution, type TaskResumeRejection, type TerminalStatus } from './types.js';

interface CommandTarget {
  streaming(): boolean;
  deliver(command: AsyncTaskCommand, triggerTurn: boolean): Promise<void>;
  clearQueued(): void;
  finalText(): string;
}

export interface SubagentInteraction {
  askHuman: AskHumanChannel;
  admitTool(toolName: string, args: unknown, fingerprint?: string): void;
  resumeNotice(): string | undefined;
  runExclusive<T>(kind: ExclusiveResourceKind, signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T>;
  attach(target: CommandTarget): void;
  refreshApplied(): void;
  text(value: string, max?: number): string;
  deltaRedactor(): SideChatDeltaRedactor;
  drain(): void;
  write(event: string, fields?: Record<string, unknown>): void;
}

interface ActiveRun {
  key: RunKey;
  controller: AbortController;
  target?: CommandTarget;
  question?: { id: string; resolve(answer: AskHumanAnswer): void; expire(): void };
  lease?: ResourceLease;
  interrupted?: string;
}

interface ServiceOptions {
  policy: SubagentPolicy;
  traceArchiveRoot?: string;
  connection: RedisOptions;
  prefix?: string;
  artifacts: ArtifactStore;
  secrets?: readonly string[];
  remoteChecks?: Partial<Record<ExclusiveResourceKind, RemoteCheck>>;
  execute(run: TaskRun, signal: AbortSignal, progress: (text: string) => void,
    onDispose: (dispose: () => Promise<void>) => void, interaction: SubagentInteraction): Promise<string>;
}

interface ServiceEvents {
  change(event: 'async_task_created' | 'async_task_updated', task: AsyncTaskSummary): void;
  event?(conversationId: string, taskEvent: AsyncTaskEvent): void;
  command?(conversationId: string, command: AsyncTaskCommand): void;
  group?(group: AsyncTaskGroupSummary): void;
  branchEligible?(run: TaskRun): boolean;
  deferred?(conversationId: string): void;
  persistedEntries?(conversationId: string): SessionEntry[];
  wake(conversationId: string): void;
}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const staleRunMessage = '子任务代次已变化。';
type WriteAnchor = (key: RunKey) => string;

export class SubagentService {
  readonly ledger: TaskLedger;
  readonly arbiter: ResourceArbiter;
  private readonly quota: DualQuotaScheduler;
  private instanceId?: string;
  private readonly queue: Queue<RunKey>;
  private readonly queueEvents: QueueEvents;
  private readonly worker: Worker<RunKey>;
  private readonly inFlight = new Map<string, ActiveRun>();
  private readonly dispatcher: CommandDispatcher;
  private readonly traces: TraceReader;
  // Live deltas share the frontend sequence namespace with projected history.
  // Use a process-wide high starting point so a resumed run cannot reuse prior delta numbers.
  private nextLiveSequence = Date.now() * 1000;
  private readonly liveSequences = new Map<string, { runSeq: number; keys: Map<string, number> }>();
  private readonly publishing = new Map<string, Promise<void>>();
  private reconcileJob?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;
  private observer?: ServiceEvents;
  private closing?: Promise<void>;
  private stopping = false;
  private started = false;
  private ready = false;

  constructor(private readonly options: ServiceOptions) {
    const { policy, prefix } = options;
    this.ledger = new TaskLedger(policy.sqlitePath);
    this.quota = new DualQuotaScheduler(policy.maxActiveRunning, policy.maxWaitingTasks);
    this.arbiter = new ResourceArbiter(policy.fenceSafetyMarginMs, this.ledger, options.remoteChecks);
    this.arbiter.schedule(this.quota);
    const dataDir = dirname(dirname(policy.sqlitePath));
    this.traces = new TraceReader({ workbenchRoot: join(dataDir, 'workbench'),
      archiveRoot: options.traceArchiveRoot ?? join(dataDir, 'trace-archive'), sqlitePath: policy.sqlitePath, secrets: options.secrets });
    this.dispatcher = new CommandDispatcher(options.connection, prefix ?? 'bull', policy.queueName, error => this.log(error));
    options.artifacts.setGrantVisibility((owner, requester, artifactId) => this.ledger.canReadArtifact(owner, requester, artifactId));
    const transport = { prefix, connection: options.connection };
    this.queue = new Queue(policy.queueName, {
      prefix, connection: { ...options.connection, enableOfflineQueue: false, maxRetriesPerRequest: 0 },
      defaultJobOptions: { attempts: 1 },
    });
    this.queueEvents = new QueueEvents(policy.queueName, { ...transport, autorun: false, lastEventId: '0-0' });
    this.worker = new Worker(policy.queueName, async job => {
      if (job.id !== jobIdFor(job.data)) throw new Error('BullMQ 子任务标识不匹配。');
      await this.process(job.data);
    }, { ...transport, autorun: false, concurrency: policy.maxActiveRunning + policy.maxWaitingTasks,
      lockDuration: policy.lockDurationMs, maxStalledCount: 0 });
    this.queue.on('error', error => this.log(error));
    this.worker.on('error', error => this.log(error));
    this.queueEvents.on('error', error => this.log(error));
    this.queueEvents.on('completed', ({ jobId }) => this.onJobSettled(jobId));
    this.queueEvents.on('failed', ({ jobId }) => this.onJobSettled(jobId));
  }

  async start(observer: ServiceEvents) {
    if (this.started || this.closing) throw new Error('异步子任务服务已启动或已关闭。');
    this.started = true;
    this.instanceId = randomUUID();
    this.observer = observer;
    const { sqlitePath } = this.options.policy;
    const replies = new Map<string, { summary: string; artifacts: AsyncTaskArtifactRef[] }>();
    for (const run of this.ledger.finalizing()) {
      if (run.finalStatus !== 'completed') continue;
      const reply = terminalReply(sqlitePath, run);
      if (reply !== undefined) replies.set(run.jobId, { summary: this.cleanText(reply), artifacts: await this.grantArtifacts(run) });
    }
    const parentEntries = new Map<string, SessionEntry[]>();
    const entries = (id: string) => {
      if (!parentEntries.has(id)) parentEntries.set(id, observer.persistedEntries?.(id) ?? []);
      return parentEntries.get(id)!;
    };
    const recovered = this.ledger.recover(this.coreInstanceId, {
      anchor: run => taskAnchorId(entries(run.conversationId), run),
      reportInjected: (id, batchId) => hasReportMarker(entries(id), batchId),
      finalReply: run => replies.get(run.jobId),
      appliedCommands: run => persistedCommandIds(sqlitePath, run.taskId),
    });
    for (const run of recovered) {
      this.writeFinished(run);
      this.emitStatus(run);
      if (run.deliveryState === 'deferred_archived') this.observer?.deferred?.(run.conversationId);
    }
    await this.queue.waitUntilReady();
    await this.removeRecoveredJobs();
    const client = await this.queue.getBackend().client;
    client.on('ready', () => { void this.reconcile(); });
    await this.queueEvents.waitUntilReady();
    this.ready = true;
    this.dispatcher.start(jobId => this.drainStreaming(jobId));
    // 从可重放的事件流开始订阅。启动扫描和 SQLite 状态消化历史通知。
    void this.queueEvents.run().catch(error => this.log(error));
    void this.worker.run().catch(error => this.log(error));
    this.timer = setInterval(() => { void this.reconcile(); }, this.options.policy.reconcileIntervalMs);
    this.timer.unref();
    await this.reconcile();
  }

  get reportCoalesceMs() { return this.options.policy.reportCoalesceMs; }
  get coreInstanceId() {
    if (!this.instanceId) throw new Error('异步子任务服务尚未启动。');
    return this.instanceId;
  }

  create(conversationId: string, input: TaskInput, writeAnchor?: WriteAnchor) {
    if (!this.ready || this.stopping || this.closing) throw new Error('异步子任务服务未就绪。');
    const run = this.confirmAnchor(this.ledger.create(conversationId, input), writeAnchor);
    this.emit(run, 'async_task_created');
    if (run.groupId) this.emitGroup(run.conversationId, run.groupId);
    void this.publish(run);
    return this.summary(run);
  }

  list(conversationId: string) { return this.ledger.list(conversationId).map(run => this.summary(run)); }
  refreshBranch(conversationId: string) {
    this.ledger.bumpBranchVersion(conversationId);
    for (const run of this.ledger.list(conversationId)) this.emit(run);
  }

  summary(run: TaskRun) {
    const pendingSideEffects = this.ledger.sideEffects(run.taskId);
    return taskSummary({ ...run, branchEligible: this.observer?.branchEligible?.(run) ?? true,
      ...(pendingSideEffects.length ? { pendingSideEffects } : {}) });
  }
  get(conversationId: string, taskId: string) {
    return this.ledger.find(conversationId, taskId);
  }

  get sqlitePath() { return this.options.policy.sqlitePath; }

  finishedSessions(conversationId: string) {
    return this.ledger.list(conversationId).filter(run => isTerminal(run.status))
      .map(({ taskId }) => ({ taskId, file: childSessionPath(this.sqlitePath, taskId) }));
  }

  detail(conversationId: string, taskId: string) {
    const run = this.get(conversationId, taskId);
    if (!run) return;
    const task = this.summary(run);
    task.pendingSideEffects ??= [];
    return { task, pendingSideEffects: task.pendingSideEffects,
      events: this.readHistory(taskId, this.ledger.terminalRuns(taskId)), commands: this.ledger.commands(taskId) };
  }

  resolveSideEffect(conversationId: string, taskId: string, effectId: string, resolution: SideEffectResolution,
    note?: string, runSeq?: number) {
    const effect = this.ledger.resolveSideEffect(conversationId, taskId, effectId, resolution, note, runSeq);
    if (typeof effect !== 'object') return effect;
    const run = this.get(conversationId, taskId)!;
    this.emit(run);
    return { task: this.summary(run), effect };
  }

  private confirmAnchor(run: TaskRun, writeAnchor?: WriteAnchor) {
    const anchor = writeAnchor ? writeAnchor({ taskId: run.taskId, runSeq: run.runSeq }) : run.deliveryAnchorLeafId;
    if (!this.ledger.confirmAnchor(run, anchor)) throw new Error('子任务派发锚点已结算。');
    return this.ledger.get(run);
  }

  private readHistory(taskId: string, terminalRuns: TaskRun[]) {
    const events = this.traces.projectSubagentEvents(this.sqlitePath, taskId, terminalRuns);
    const live = this.liveSequences.get(taskId);
    if (!live) return events;
    return events.map(event => event.runSeq === live.runSeq ? { ...event, sequence: this.eventSequence(live.keys, event) } : event)
      .sort((a, b) => a.sequence - b.sequence);
  }

  private eventSequence(keys: Map<string, number>, event: Omit<AsyncTaskEvent, 'sequence'>) {
    if (event.event === 'assistant_delta') return this.nextLiveSequence++;
    const key = JSON.stringify([event.runSeq, event.event, event.msgId ?? event.messageId ?? event.toolCallId ?? event.questionId]);
    const existing = keys.get(key);
    if (existing !== undefined) return existing;
    const sequence = this.nextLiveSequence++;
    keys.set(key, sequence);
    return sequence;
  }

  // Acceptance, SDK submission and closing admission run synchronously on the core's
  // event loop. SQLite guards each durable transition, including answer vs cancel.
  send(conversationId: string, taskId: string, type: 'steer' | 'follow_up', text: string, source: AsyncTaskCommandSource, runSeq: number) {
    const run = this.get(conversationId, taskId);
    if (!run) return;
    const task = this.summary(run);
    if (runSeq !== run.runSeq) return { accepted: false as const, reason: 'run_seq_mismatch', message: staleRunMessage, task };
    const command = !this.stopping && !this.closing && this.ledger.acceptCommand(run, type, source, text);
    if (!command) return { accepted: false as const, reason: 'task_already_finished', message: '子任务已停止接收命令。', task };
    this.emitCommand(run, command);
    void this.dispatcher.wake(run.jobId);
    return { accepted: true as const, command, task };
  }

  answer(conversationId: string, taskId: string, questionId: string, answer: string) {
    const run = this.get(conversationId, taskId);
    if (!run) return;
    const waiting = this.inFlight.get(run.jobId)?.question;
    if (waiting?.id === questionId && run.waitDeadlineAt && Date.parse(run.waitDeadlineAt) <= Date.now()) waiting.expire();
    const command = !this.stopping && !this.closing && waiting?.id === questionId && this.ledger.answer(run, questionId, answer, true);
    const updated = this.ledger.get(run);
    const task = this.summary(updated);
    if (!command || !waiting) return { accepted: false as const, reason: 'question_settled', message: '该问题已结算。', task };
    waiting.resolve({ answer, msgId: command.msgId });
    this.emitStatus(updated);
    this.emitCommand(run, command);
    this.write(run, 'ask_human_answered', { questionId, answer: this.cleanText(answer), msgId: command.msgId });
    return { accepted: true as const, command, task };
  }

  resume(conversationId: string, taskId: string, runSeq: number, instruction: string, originLeafId: string | null,
    capabilities?: AsyncTaskCapability[], writeAnchor?: WriteAnchor): AsyncTaskSummary | TaskResumeRejection | undefined {
    const pending = this.ready && !this.stopping && !this.closing &&
      this.ledger.resume(conversationId, taskId, { instruction, originLeafId, capabilities }, runSeq);
    if (!pending) {
      const current = this.get(conversationId, taskId);
      if (!current) return;
      const task = this.summary(current);
      return current.runSeq !== runSeq
        ? { reason: 'run_seq_mismatch', message: staleRunMessage, task }
        : { reason: 'task_not_terminal', message: '当前子任务代次尚未结束。', task };
    }
    const run = this.confirmAnchor(pending, writeAnchor);
    this.emit(run);
    void this.publish(run);
    return this.summary(run);
  }

  markRead(conversationId: string, taskId: string, token: string, runSeq: number) {
    if (!Number.isSafeInteger(runSeq) || runSeq < 1) throw new RangeError('runSeq 必须为正整数。');
    if (typeof token !== 'string' || !token.trim()) throw new RangeError('token 必须为非空文本。');
    const run = this.get(conversationId, taskId);
    if (!run) return;
    if (this.ledger.markRead({ taskId, runSeq }, token)) this.emit(this.get(conversationId, taskId)!);
    return this.summary(this.get(conversationId, taskId)!);
  }

  openGroup(conversationId: string, title?: string) {
    const group = this.ledger.openGroup(conversationId, title);
    this.observer?.group?.(group);
    return group;
  }

  sealGroup(conversationId: string, groupId: string, contains?: (ancestor: string, leaf: string) => boolean) {
    const previous = this.ledger.group(conversationId, groupId);
    if (!previous) return;
    const group = this.ledger.sealGroup(conversationId, groupId, contains)!;
    this.notifyGroup(previous, group);
    return group;
  }

  private emitGroup(conversationId: string, groupId: string) {
    this.observer?.group?.(this.ledger.group(conversationId, groupId));
  }

  private notifyGroup(previous: AsyncTaskGroupSummary, group: AsyncTaskGroupSummary) {
    if (previous.version === group.version) return;
    this.observer?.group?.(group);
    if (group.state === 'batched' && previous.state !== 'batched') {
      for (const key of group.members) this.emit(this.ledger.get(key));
      if (group.deliveryState === 'cross_branch' || group.deliveryState === 'deferred_archived') {
        this.observer?.deferred?.(group.conversationId);
      }
      this.observer?.wake(group.conversationId);
    }
  }

  private write(run: TaskRun, event: string, fields: Record<string, unknown> = {}, timestamp = new Date().toISOString()) {
    let live = this.liveSequences.get(run.taskId);
    if (!live || live.runSeq !== run.runSeq) {
      live = { runSeq: run.runSeq, keys: new Map() };
      this.liveSequences.set(run.taskId, live);
    }
    const entry = { ...fields, event, timestamp, taskId: run.taskId, runSeq: run.runSeq };
    const sequence = this.eventSequence(live.keys, entry);
    this.observer?.event?.(run.conversationId, { ...entry, sequence });
  }

  private writeFinished(run: TaskRun) {
    try {
      this.write(run, `task_${run.status}`, {
        status: run.status,
        summary: run.summary === undefined ? undefined : this.cleanText(run.summary),
        message: run.error === undefined ? undefined : this.cleanText(run.error),
      }, run.finishedAt);
    } catch (error) { this.log(error); }
    finally { this.liveSequences.delete(run.taskId); }
  }

  private emitCommand(run: TaskRun, command: AsyncTaskCommand) {
    this.observer?.command?.(run.conversationId, command);
    if (command.state === 'applied') {
      this.write(run, 'command_applied', { msgId: command.msgId, source: command.source, mode: command.type,
        text: this.cleanText(command.text) });
    }
  }

  private refreshApplied(run: TaskRun) {
    const queued = this.ledger.pendingCommands(run).filter(command => command.state === 'queued_in_sdk');
    if (!queued.length) return;
    let persisted: Set<string>;
    try {
      persisted = persistedCommandIds(this.options.policy.sqlitePath, run.taskId);
    } catch (error) {
      this.log(error);
      return;
    }
    for (const { msgId } of queued) {
      if (!persisted.has(msgId)) continue;
      const command = this.ledger.advanceCommand(msgId, 'queued_in_sdk', 'applied');
      if (command) this.emitCommand(run, command);
    }
  }

  private interrupt(run: TaskRun, active: ActiveRun, reason: string) {
    if (!this.beginFinalizing(run, { status: 'interrupted', error: reason })) return;
    active.interrupted = reason;
    active.controller.abort(new Error(reason));
  }

  private activeLease(run: TaskRun, signal: AbortSignal, resources: ExclusiveResourceKind[] = [],
    blocked?: (state: AsyncTaskSummary['waitingResource'], takeover: boolean) => void) {
    return this.arbiter.acquire({ kind: 'subagent', id: run.taskId, runSeq: run.runSeq }, resources, {
      quota: this.quota, signal, blocked,
    });
  }

  private async restoreAfterToolAbort(run: TaskRun, active: ActiveRun, signal: AbortSignal) {
    if (!signal.aborted || active.controller.signal.aborted || active.lease) return;
    if (this.ledger.clearWait(run)) this.emitStatus(this.ledger.get(run));
    active.lease = await this.activeLease(run, active.controller.signal);
    if (this.ledger.running(run)) this.emitStatus(this.ledger.get(run));
  }

  private async runExclusive<T>(run: TaskRun, active: ActiveRun, kind: ExclusiveResourceKind, signal: AbortSignal | undefined,
    operation: () => Promise<T>) {
    const execution = active.controller.signal;
    const combined = signal ? AbortSignal.any([signal, execution]) : execution;
    combined.throwIfAborted();
    const other = kind === 'phone' ? 'browser' : 'phone';
    const resources: ExclusiveResourceKind[] = run.capabilities.includes(other) ? [kind, other] : [kind];
    if (active.lease && this.arbiter.tryUpgrade(active.lease, resources)) {
      try {
        combined.throwIfAborted();
        return await operation();
      } finally { active.lease.releaseResources(); }
    }
    const waiting = this.quota.tryWaiting();
    if (!waiting) {
      this.interrupt(run, active, 'waiting_capacity_exceeded');
      throw execution.reason;
    }
    const previousLease = active.lease;
    active.lease = undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let deadlineAt: number | undefined;
    const ensureNotExpired = () => {
      if (deadlineAt === undefined || Date.now() < deadlineAt) return;
      this.interrupt(run, active, 'wait_timeout');
      combined.throwIfAborted();
    };
    try {
      const nextLease = this.activeLease(run, combined, resources, (state, takeover) => {
        ensureNotExpired();
        if (takeover && !timer) {
          const timeout = this.options.policy.takeoverTimeoutMs;
          const deadline = Date.now() + timeout;
          if (this.ledger.waitTakeover(run, new Date(deadline).toISOString())) {
            deadlineAt = deadline;
            timer = setTimeout(() => this.interrupt(run, active, 'wait_timeout'), timeout);
            this.emitStatus(this.ledger.get(run));
          }
        } else if (!takeover) {
          if (timer) {
            clearTimeout(timer);
            timer = undefined;
            deadlineAt = undefined;
            this.ledger.endTakeover(run);
          }
          if (state && this.ledger.waitResource(run, state)) this.emitStatus(this.ledger.get(run));
        }
      });
      previousLease?.release();
      active.lease = await nextLease;
      ensureNotExpired();
      if (timer) this.ledger.endTakeover(run);
      if (this.ledger.running(run)) this.emitStatus(this.ledger.get(run));
    } catch (error) {
      active.lease?.releaseResources();
      clearTimeout(timer);
      await this.restoreAfterToolAbort(run, active, combined);
      throw error;
    } finally {
      clearTimeout(timer);
      waiting();
    }
    try {
      combined.throwIfAborted();
      return await operation();
    } finally { active.lease.releaseResources(); }
  }

  private interaction(run: TaskRun, active: ActiveRun): SubagentInteraction {
    return {
      admitTool: (toolName, args, fingerprint) => {
        if (!sideEffectDomain(toolName, args)) return;
        active.controller.signal.throwIfAborted();
        const outcome = this.ledger.admitSideEffect(run.taskId, toolName, fingerprint ?? argsFingerprint(args));
        if (outcome === 'blocked') throw new Error('副作用操作被核验闸门拦截。请使用只读工具核验，或请用户在工作台确认单次重试。');
        if (outcome === 'consumed') this.emit(run);
      },
      resumeNotice: () => {
        const effects = this.ledger.sideEffects(run.taskId);
        if (!effects.length) return;
        const needsReview = effects.some(effect => effect.status === 'unverified' || effect.status === 'approved_once');
        return [
          needsReview ? '上次运行存在没有确认结果的外部操作。' : '以下是旧代次外部操作的核验记录。',
          ...effects.map(effect => `${effect.toolName}（${effect.effectId}，${effect.argsSummary}，${effect.status}）`),
        ].join('\n');
      },
      attach: target => { active.target = target; },
      drain: () => this.drainStreaming(run.jobId),
      write: (event, fields) => this.write(run, event, fields),
      refreshApplied: () => this.refreshApplied(run),
      text: (value, max) => this.cleanText(value, max),
      deltaRedactor: () => new SideChatDeltaRedactor(this.options.secrets),
      runExclusive: (kind, signal, operation) => this.runExclusive(run, active, kind, signal, operation),
      askHuman: async ({ toolCallId, question, options }, signal) => {
        const execution = active.controller.signal;
        const combined = signal ? AbortSignal.any([signal, execution]) : execution;
        combined.throwIfAborted();
        const releaseWaiting = this.quota.tryWaiting();
        if (!releaseWaiting) {
          this.interrupt(run, active, 'waiting_capacity_exceeded');
          throw execution.reason;
        }
        try {
          active.lease?.release();
          active.lease = undefined;
          const questionId = randomUUID();
          const waiting: AsyncTaskWaitingQuestion = { questionId, toolCallId, text: this.cleanText(question),
            options: options?.map(option => this.cleanText(option, 256)), askedAt: new Date().toISOString() };
          const timeout = this.options.policy.askHumanTimeoutMs;
          const deadline = new Date(Date.now() + timeout).toISOString();
          if (!this.ledger.ask(run, waiting, deadline)) throw new Error('当前子任务不能挂起提问。');
          const answer = await new Promise<{ value: AskHumanAnswer; lease: Promise<ResourceLease> }>((resolve, reject) => {
            const expire = () => {
              if (active.question?.id === questionId) this.interrupt(run, active, 'wait_timeout');
            };
            const timer = setTimeout(expire, timeout);
            const clear = () => {
              clearTimeout(timer);
              active.question = undefined;
              combined.removeEventListener('abort', abort);
            };
            const abort = () => { clear(); reject(combined.reason); };
            active.question = { id: questionId, expire, resolve: value => {
              clear();
              const lease = this.activeLease(run, combined);
              // The grant can settle in the same event-loop turn as cancellation.
              void lease.catch(() => {});
              resolve({ value, lease });
            } };
            combined.addEventListener('abort', abort, { once: true });
            this.emitStatus(this.ledger.get(run));
            this.write(run, 'ask_human_asked', { ...waiting });
          });
          active.lease = await answer.lease;
          if (this.ledger.running(run)) this.emitStatus(this.ledger.get(run));
          combined.throwIfAborted();
          return answer.value;
        } catch (error) {
          await this.restoreAfterToolAbort(run, active, combined);
          throw error;
        } finally { releaseWaiting(); }
      },
    };
  }

  private cleanText(value: string, max?: number) {
    return sideChatText(value, max, this.options.secrets);
  }

  private async submitCommand(run: TaskRun, target: CommandTarget, command: AsyncTaskCommand, triggerTurn: boolean) {
    const queued = this.ledger.advanceCommand(command.msgId, 'accepted', 'queued_in_sdk');
    if (queued) this.emitCommand(run, queued);
    try {
      await target.deliver(command, triggerTurn);
      this.refreshApplied(run);
      if (triggerTurn && this.ledger.pendingCommands(run).some(pending => pending.msgId === command.msgId)) {
        throw new Error('Pi 会话未持久化续跑消息。');
      }
    } catch (error) {
      this.refreshApplied(run);
      const unapplied = this.ledger.advanceCommand(command.msgId, 'queued_in_sdk', 'unapplied', this.cleanText(errorText(error)));
      if (unapplied) this.emitCommand(run, unapplied);
      if (triggerTurn) throw error;
      this.log(error);
    }
  }

  private drainStreaming(jobId?: string) {
    if (this.stopping || this.closing) return;
    for (const id of jobId === undefined ? this.inFlight.keys() : [jobId]) {
      const active = this.inFlight.get(id);
      if (!active?.target?.streaming() || active.controller.signal.aborted) continue;
      const run = this.ledger.get(active.key);
      if (run.cancelRequested || run.status === 'finalizing' || isTerminal(run.status)) continue;
      for (const command of this.ledger.pendingCommands(run)) {
        if (command.state === 'accepted') void this.submitCommand(run, active.target, command, false).catch(error => this.log(error));
      }
    }
  }

  private emitAbandoned(run: TaskRun, previous: AsyncTaskCommand[]) {
    const pending = new Set(previous.map(command => command.msgId));
    if (!pending.size) return;
    for (const command of this.ledger.commands(run.taskId, run.runSeq)) {
      if (pending.has(command.msgId) && command.state === 'unapplied') this.emitCommand(run, command);
    }
  }

  cancel(conversationId: string, taskId: string, runSeq: number, reason = '已请求取消子任务。') {
    const run = this.get(conversationId, taskId);
    if (!run) return undefined;
    if (runSeq !== run.runSeq) return { outcome: 'run_seq_mismatch' as const, message: staleRunMessage, task: this.summary(run) };
    const previousGroup = run.groupId ? this.ledger.group(conversationId, run.groupId) : undefined;
    const commands = this.ledger.pendingCommands(run);
    const outcome = this.ledger.requestCancel(run, reason);
    this.emitAbandoned(run, commands);
    if (previousGroup) this.notifyGroup(previousGroup, this.ledger.group(conversationId, previousGroup.groupId));
    if (outcome === 'cancelled') {
      this.writeFinished(this.ledger.get(run));
      this.inFlight.get(run.jobId)?.controller.abort(new Error(reason));
      void this.queue.remove(run.jobId).catch(error => this.log(error));
      if (this.ledger.get(run).deliveryState === 'deferred_archived') this.observer?.deferred?.(conversationId);
      this.observer?.wake(conversationId);
    } else if (outcome === 'cancel_requested') {
      this.inFlight.get(run.jobId)?.controller.abort(new Error(reason));
    }
    const updated = this.ledger.get(run);
    if (updated.version !== run.version) this.emit(updated);
    return { outcome, task: this.summary(updated) };
  }

  setDeliveryState(batchId: string, from: Parameters<TaskLedger['setDeliveryState']>[1],
    to: Parameters<TaskLedger['setDeliveryState']>[2], keys: RunKey[]) {
    if (this.ledger.setDeliveryState(batchId, from, to)) this.deliveryChanged(keys);
  }

  deliveryChanged(keys: RunKey[]) {
    for (const key of keys) this.emitStatus(this.ledger.get(key));
  }

  stopReport(batch: DeliveryBatch) {
    if (this.ledger.pauseDelivery(batch.batchId)) {
      for (const key of batch.runKeys) this.emit(this.ledger.get(key));
    }
  }

  failReport(batch: DeliveryBatch) {
    const { reportMaxAttempts, reportRetryBaseMs, reportRetryMaxMs } = this.options.policy;
    if (this.ledger.failDeliveryAttempt(batch.batchId, reportMaxAttempts, reportRetryBaseMs, reportRetryMaxMs)) {
      for (const key of batch.runKeys) this.emit(this.ledger.get(key));
    }
  }

  async reconcile() {
    if (!this.ready || this.stopping || this.closing) return;
    this.reconcileJob ??= this.scan().catch(error => this.log(error)).finally(() => { this.reconcileJob = undefined; });
    await this.reconcileJob;
  }

  private async scan() {
    this.drainStreaming();
    void this.arbiter.reconcile();
    for (const batch of this.ledger.deliveries()) this.observer?.wake(batch.conversationId);
    for (const run of this.ledger.claimedBy(this.coreInstanceId)) {
      if (this.inFlight.has(run.jobId)) continue;
      this.beginFinalizing(run, { status: 'interrupted', error: 'Worker 已结束，子任务未能正常结算。' });
    }
    for (const run of this.ledger.finalizing()) {
      if (this.inFlight.has(run.jobId)) continue;
      try {
        await this.finalize(run);
        this.observer?.wake(run.conversationId);
      } catch (error) { this.log(error); }
    }
    await Promise.all([this.removeRecoveredJobs(), ...this.ledger.unpublished().map(run => this.publish(run, true))]);
  }

  private async removeRecoveredJobs() {
    for (const jobId of this.ledger.recoveryJobs()) {
      // BullMQ won't remove a job whose old worker lock is still live. SQLite
      // has settled it already, and reconciliation retries after the lock expires.
      if (await this.queue.remove(jobId) || !await this.queue.getJob(jobId)) this.ledger.clearRecoveryJob(jobId);
    }
  }

  private publish(run: TaskRun, repair = false) {
    const existing = this.publishing.get(run.jobId);
    if (existing) return existing;
    const operation = this.enqueue(run, repair).catch(error => this.log(error))
      .finally(() => this.publishing.delete(run.jobId));
    this.publishing.set(run.jobId, operation);
    return operation;
  }

  private async enqueue(run: TaskRun, repair: boolean) {
    if (repair) {
      const job = await this.queue.getJob(run.jobId);
      if (job) {
        const state = await job.getState();
        if (state !== 'failed' && state !== 'completed') {
          return;
        }
        const current = this.ledger.get(run);
        if (current.claimedAt || current.finishedAt) return;
        await job.remove();
      }
    }
    const current = this.ledger.get(run);
    if (current.claimedAt || current.finishedAt || this.closing) return;
    if (this.ledger.markQueued(run)) this.emitStatus(this.ledger.get(run));
    await this.queue.add('run', { taskId: run.taskId, runSeq: run.runSeq }, { jobId: run.jobId });
  }

  private async process(key: RunKey) {
    if (this.stopping || this.closing) return;
    const queued = this.ledger.get(key);
    if (!queued || queued.status !== 'queued' || queued.claimedAt || this.inFlight.has(queued.jobId)) return;
    const controller = new AbortController();
    const active: ActiveRun = { key, controller };
    this.inFlight.set(queued.jobId, active);
    try {
      try { active.lease = await this.activeLease(queued, controller.signal); }
      catch (error) {
        if (controller.signal.aborted) return;
        throw error;
      }
      if (controller.signal.aborted) return;
      const run = this.ledger.claim(key, this.coreInstanceId);
      if (!run) return;
      this.emitStatus(run);
      let dispose: (() => Promise<void>) | undefined;
      let result: { status: TerminalStatus; summary?: string; error?: string };
      try {
        controller.signal.throwIfAborted();
        if (run.runSeq > 1) {
          const version = run.version;
          repairDanglingToolCalls(this.options.policy.sqlitePath, this.ledger, run);
          if (this.ledger.get(run).version !== version) this.emit(run);
        }
        const summary = await this.options.execute(run, controller.signal, text => {
          if (this.ledger.progress(run, text)) this.emit(this.ledger.get(run));
        }, cleanup => { dispose = cleanup; }, this.interaction(run, active));
        result = { status: 'completed', summary: this.cleanText(summary) };
      } catch (error) {
        result = { status: 'failed', error: this.cleanText(errorText(error)) };
      }
      let finalizing = !!active.interrupted;
      try {
        // The prompt can settle between acceptance and XREAD. Drain at the idle
        // boundary with native custom turns, then close admission in the same
        // synchronous segment as the final empty check.
        while (active.target && !controller.signal.aborted && result.status === 'completed') {
          this.refreshApplied(run);
          const pending = this.ledger.pendingCommands(run).filter(command => command.type !== 'ask_human_reply');
          if (!pending.length) break;
          // If Pi settled with anything still queued, clear the unused SDK queue before replaying its ledger entries.
          if (pending.some(command => command.state === 'queued_in_sdk')) active.target.clearQueued();
          try {
            const [command] = pending;
            await this.submitCommand(run, active.target, command, true);
            result.summary = this.cleanText(active.target.finalText());
          } catch (error) {
            result = { status: 'failed', error: this.cleanText(errorText(error)) };
          }
        }
        finalizing ||= this.beginFinalizing(run, result);
      } finally {
        active.lease?.release();
        try { await dispose?.(); } catch (error) { this.log(error); }
      }
      if (finalizing) await this.finalize(run);
    } finally {
      active.lease?.release();
      this.inFlight.delete(queued.jobId);
    }
  }

  private beginFinalizing(run: TaskRun, result: { status: TerminalStatus; summary?: string; error?: string }) {
    this.refreshApplied(run);
    const commands = this.ledger.pendingCommands(run);
    const changed = this.ledger.beginFinalizing(run, this.coreInstanceId, result);
    if (changed) {
      this.emitAbandoned(run, commands);
      this.emitStatus(this.ledger.get(run));
    }
    return changed;
  }

  private async grantArtifacts(run: TaskRun) {
    const artifacts: AsyncTaskArtifactRef[] = [];
    for (const entry of await this.options.artifacts.list({ sessionId: run.taskId })) {
      await this.options.artifacts.grant(run.taskId, entry.artifactId, run.conversationId);
      const { artifactId, name, mimeType, bytes } = entry;
      artifacts.push({ artifactId, name, mimeType, bytes, grantedToParent: true,
        contentUrl: `/api/conversations/${encodeURIComponent(run.conversationId)}/artifacts/${encodeURIComponent(artifactId)}/content` });
    }
    return artifacts;
  }

  private async finalize(key: RunKey) {
    const run = this.ledger.get(key);
    const artifacts = await this.grantArtifacts(run);
    const previousGroup = run.groupId ? this.ledger.group(run.conversationId, run.groupId) : undefined;
    if (this.ledger.finishFinalizing(run, artifacts)) {
      const finished = this.ledger.get(run);
      this.writeFinished(finished);
      if (previousGroup) this.notifyGroup(previousGroup, this.ledger.group(run.conversationId, previousGroup.groupId));
      this.emit(finished);
      if (!finished.groupId && finished.deliveryState === 'deferred_archived') this.observer?.deferred?.(run.conversationId);
    }
  }

  private onJobSettled(jobId: string) {
    if (this.stopping || this.closing) return;
    const run = this.ledger.findJob(jobId);
    if (this.ledger.isRecoveryJob(jobId)) void this.reconcile();
    if (run?.deliveryState === 'pending') this.observer?.wake(run.conversationId);
    else if (run && !run.finishedAt) void this.reconcile();
  }

  private emit(run: TaskRun, event: Parameters<ServiceEvents['change']>[0] = 'async_task_updated') {
    const latest = this.ledger.find(run.conversationId, run.taskId);
    if (latest) this.observer?.change(event, this.summary(latest));
  }

  private emitStatus(run: TaskRun) {
    this.emit(run);
    if (run.groupId) this.emitGroup(run.conversationId, run.groupId);
  }

  private log(error: unknown) {
    const message = errorText(error);
    const url = this.options.connection.url;
    console.warn('[subagent]', url ? message.replaceAll(url, '[REDACTED]') : message);
  }

  stopRuns() {
    if (this.stopping) return;
    this.stopping = true;
    for (const { key, controller } of this.inFlight.values()) {
      const run = this.ledger.get(key);
      if (run.claimedAt) this.ledger.requestCancel(key, '工作台正在关闭。');
      controller.abort(new Error('工作台正在关闭。'));
    }
  }

  close() {
    this.closing ??= Promise.resolve().then(async () => {
      clearInterval(this.timer);
      this.observer = undefined;
      try { await this.worker.pause(true); } catch (error) { this.log(error); }
      this.stopRuns();
      try {
        const results = await Promise.allSettled([this.worker.close(), this.queueEvents.close(), this.dispatcher.close(), this.reconcileJob, ...this.publishing.values()]);
        for (const result of results) if (result.status === 'rejected') this.log(result.reason);
        for (const run of this.ledger.finalizing()) {
          if (run.claimedByCoreId !== this.instanceId) continue;
          try { await this.finalize(run); } catch (error) { this.log(error); }
        }
      } finally {
        try { await this.queue.close(); } finally { await this.arbiter.settleChecks(); this.ledger.close(); }
      }
    });
    return this.closing;
  }
}

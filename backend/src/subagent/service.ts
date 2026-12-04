import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { Queue, QueueEvents, Worker, type RedisOptions } from 'bullmq';
import { CommandDispatcher } from './command-dispatcher.js';
import { AsyncTaskEvents, SideChatDeltaRedactor, sideChatText } from './events.js';
import { persistedCommandIds } from './execute.js';
import type { AskHumanAnswer, AskHumanChannel } from '../tools/ask-human.js';
import type { ArtifactStore } from '../artifacts/store.js';
import type { SubagentPolicy } from '../app/harness-config.js';
import { isTerminal, TaskLedger, taskSummary, type DeliveryBatch, type TaskRun } from './ledger.js';
import { jobIdFor, type AsyncTaskArtifactRef, type AsyncTaskCapability, type AsyncTaskCommand, type AsyncTaskCommandSource,
  type AsyncTaskEvent, type AsyncTaskGroupSummary, type AsyncTaskWaitingQuestion, type AsyncTaskSummary, type RunKey, type TaskInput,
  type TaskResumeRejection, type TerminalStatus } from './types.js';

interface CommandTarget {
  streaming(): boolean;
  deliver(command: AsyncTaskCommand, triggerTurn: boolean): Promise<void>;
  clearQueued(): void;
  finalText(): string;
}

export interface SubagentInteraction {
  askHuman: AskHumanChannel;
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
  question?: { id: string; resolve(answer: AskHumanAnswer): void };
}

interface ServiceOptions {
  policy: SubagentPolicy;
  connection: RedisOptions;
  prefix?: string;
  artifacts: ArtifactStore;
  secrets?: readonly string[];
  execute(run: TaskRun, signal: AbortSignal, progress: (text: string) => void,
    onDispose: (dispose: () => Promise<void>) => void, interaction: SubagentInteraction): Promise<string>;
}

interface ServiceEvents {
  change(event: 'async_task_created' | 'async_task_updated', task: AsyncTaskSummary): void;
  event?(conversationId: string, taskEvent: AsyncTaskEvent): void;
  command?(conversationId: string, command: AsyncTaskCommand): void;
  group?(group: AsyncTaskGroupSummary): void;
  wake(conversationId: string): void;
}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const staleRunMessage = '子任务代次已变化。';

export class SubagentService {
  readonly ledger: TaskLedger;
  readonly coreInstanceId = randomUUID();
  private readonly queue: Queue<RunKey>;
  private readonly queueEvents: QueueEvents;
  private readonly worker: Worker<RunKey>;
  private readonly inFlight = new Map<string, ActiveRun>();
  private readonly dispatcher: CommandDispatcher;
  private readonly taskEvents: AsyncTaskEvents;
  private readonly recoveredGroups = new Map<string, string>();
  private readonly publishing = new Map<string, Promise<void>>();
  private reconcileJob?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;
  private observer?: ServiceEvents;
  private closing?: Promise<void>;
  private started = false;

  constructor(private readonly options: ServiceOptions) {
    const { policy, prefix } = options;
    this.ledger = new TaskLedger(policy.sqlitePath);
    this.taskEvents = new AsyncTaskEvents(join(dirname(policy.sqlitePath), 'events'));
    const interrupted = this.ledger.activeClaims();
    for (const run of interrupted) this.refreshApplied(run);
    this.ledger.recover(this.coreInstanceId);
    for (const run of interrupted) if (run.groupId) this.recoveredGroups.set(run.groupId, run.conversationId);
    const terminalByTask = new Map<string, TaskRun[]>();
    for (const run of this.ledger.terminalRuns()) {
      const runs = terminalByTask.get(run.taskId);
      if (runs) runs.push(run);
      else terminalByTask.set(run.taskId, [run]);
    }
    for (const [taskId, runs] of terminalByTask) {
      try { this.readHistory(taskId, runs); } catch (error) { this.log(error); }
      finally { this.taskEvents.release(taskId); }
    }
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
    }, { ...transport, autorun: false, concurrency: policy.workerConcurrency,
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
    this.observer = observer;
    for (const [groupId, conversationId] of this.recoveredGroups) this.emitGroup(conversationId, groupId);
    this.recoveredGroups.clear();
    this.dispatcher.start(jobId => this.drainStreaming(jobId));
    for (const run of this.ledger.finalizing()) {
      try { await this.finalize(run); } catch (error) { this.log(error); }
    }
    await this.queue.waitUntilReady();
    const client = await this.queue.getBackend().client;
    client.on('ready', () => { void this.reconcile(); });
    await this.queueEvents.waitUntilReady();
    // 从可重放的事件流开始订阅。启动扫描和 SQLite 状态消化历史通知。
    void this.queueEvents.run().catch(error => this.log(error));
    void this.worker.run().catch(error => this.log(error));
    this.timer = setInterval(() => { void this.reconcile(); }, this.options.policy.reconcileIntervalMs);
    this.timer.unref();
    await this.reconcile();
  }

  get reportCoalesceMs() { return this.options.policy.reportCoalesceMs; }

  create(conversationId: string, input: TaskInput) {
    if (this.closing) throw new Error('异步子任务服务正在关闭。');
    const run = this.ledger.create(conversationId, input);
    this.emit(run, 'async_task_created');
    if (run.groupId) this.emitGroup(run.conversationId, run.groupId);
    void this.publish(run);
    return taskSummary(run);
  }

  list(conversationId: string) { return this.ledger.list(conversationId).map(taskSummary); }
  get(conversationId: string, taskId: string) {
    return this.ledger.find(conversationId, taskId);
  }

  detail(conversationId: string, taskId: string) {
    const run = this.get(conversationId, taskId);
    if (!run) return;
    return { task: taskSummary(run), events: this.readHistory(taskId, this.ledger.terminalRuns(taskId)), commands: this.ledger.commands(taskId) };
  }

  private readHistory(taskId: string, terminalRuns: TaskRun[]) {
    const events = this.taskEvents.read(taskId);
    const seen = new Set(events.map(entry => `${entry.runSeq}:${entry.event}`));
    for (const run of terminalRuns) {
      const event = `task_${run.status}`;
      if (!seen.has(`${run.runSeq}:${event}`)) events.push(this.appendFinished(run));
    }
    return events;
  }

  // Acceptance, SDK submission and closing admission run synchronously on the core's
  // event loop. SQLite guards each durable transition, including answer vs cancel.
  send(conversationId: string, taskId: string, type: 'steer' | 'follow_up', text: string, source: AsyncTaskCommandSource, runSeq: number) {
    const run = this.get(conversationId, taskId);
    if (!run) return;
    const task = taskSummary(run);
    if (runSeq !== run.runSeq) return { accepted: false as const, reason: 'run_seq_mismatch', message: staleRunMessage, task };
    const command = !this.closing && this.ledger.acceptCommand(run, type, source, text);
    if (!command) return { accepted: false as const, reason: 'task_already_finished', message: '子任务已停止接收命令。', task };
    this.emitCommand(run, command);
    void this.dispatcher.wake(run.jobId);
    return { accepted: true as const, command, task };
  }

  answer(conversationId: string, taskId: string, questionId: string, answer: string) {
    const run = this.get(conversationId, taskId);
    if (!run) return;
    const waiting = this.inFlight.get(run.jobId)?.question;
    const command = !this.closing && waiting?.id === questionId && this.ledger.answer(run, questionId, answer);
    const updated = this.ledger.get(run);
    const task = taskSummary(updated);
    if (!command || !waiting) return { accepted: false as const, reason: 'question_settled', message: '该问题已结算。', task };
    waiting.resolve({ answer, msgId: command.msgId });
    this.emitStatus(updated);
    this.emitCommand(run, command);
    this.write(run, 'ask_human_answered', { questionId, answer: this.cleanText(answer), msgId: command.msgId });
    return { accepted: true as const, command, task };
  }

  resume(conversationId: string, taskId: string, runSeq: number, instruction: string, originLeafId: string | null,
    capabilities?: AsyncTaskCapability[]): AsyncTaskSummary | TaskResumeRejection | undefined {
    const run = !this.closing && this.ledger.resume(conversationId, taskId, { instruction, originLeafId, capabilities }, runSeq);
    if (!run) {
      const current = this.get(conversationId, taskId);
      if (!current) return;
      const task = taskSummary(current);
      return current.runSeq !== runSeq
        ? { reason: 'run_seq_mismatch', message: staleRunMessage, task }
        : { reason: 'task_not_terminal', message: '当前子任务代次尚未结束。', task };
    }
    this.emit(run);
    void this.publish(run);
    return taskSummary(run);
  }

  markRead(conversationId: string, taskId: string, token: string, runSeq: number) {
    if (!Number.isSafeInteger(runSeq) || runSeq < 1) throw new RangeError('runSeq 必须为正整数。');
    if (typeof token !== 'string' || !token.trim()) throw new RangeError('token 必须为非空文本。');
    const run = this.get(conversationId, taskId);
    if (!run) return;
    if (this.ledger.markRead({ taskId, runSeq }, token)) this.emit(this.get(conversationId, taskId)!);
    return taskSummary(this.get(conversationId, taskId)!);
  }

  openGroup(conversationId: string, title?: string) {
    const group = this.ledger.openGroup(conversationId, title);
    this.observer?.group?.(group);
    return group;
  }

  sealGroup(conversationId: string, groupId: string) {
    const previous = this.ledger.group(conversationId, groupId);
    if (!previous) return;
    const group = this.ledger.sealGroup(conversationId, groupId)!;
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
      this.observer?.wake(group.conversationId);
    }
  }

  private write(run: TaskRun, event: string, fields: Record<string, unknown> = {}) {
    const entry = this.taskEvents.append(run, event, fields);
    this.observer?.event?.(run.conversationId, entry);
  }

  private appendFinished(run: TaskRun) {
    return this.taskEvents.append(run, `task_${run.status}`, {
      status: run.status,
      summary: run.summary === undefined ? undefined : this.cleanText(run.summary),
      message: run.error === undefined ? undefined : this.cleanText(run.error),
    }, run.finishedAt);
  }

  private writeFinished(run: TaskRun) {
    try {
      const entry = this.appendFinished(run);
      this.observer?.event?.(run.conversationId, entry);
    } catch (error) { this.log(error); }
    finally { this.taskEvents.release(run.taskId); }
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

  private interaction(run: TaskRun, active: ActiveRun): SubagentInteraction {
    return {
      attach: target => { active.target = target; },
      drain: () => this.drainStreaming(run.jobId),
      write: (event, fields) => this.write(run, event, fields),
      refreshApplied: () => this.refreshApplied(run),
      text: (value, max) => this.cleanText(value, max),
      deltaRedactor: () => new SideChatDeltaRedactor(this.options.secrets),
      askHuman: ({ toolCallId, question, options }, signal) => {
        const execution = active.controller.signal;
        execution.throwIfAborted();
        signal?.throwIfAborted();
        const questionId = randomUUID();
        const waiting: AsyncTaskWaitingQuestion = { questionId, toolCallId, text: this.cleanText(question),
          options: options?.map(option => this.cleanText(option, 256)), askedAt: new Date().toISOString() };
        if (!this.ledger.ask(run, waiting)) throw new Error('当前子任务不能挂起提问。');
        return new Promise((resolve, reject) => {
          const combined = signal ? AbortSignal.any([signal, execution]) : execution;
          const clear = () => {
            if (active.question?.id === questionId) active.question = undefined;
            combined.removeEventListener('abort', abort);
          };
          const abort = () => {
            clear();
            if (this.ledger.withdrawQuestion(run, questionId)) this.emitStatus(this.ledger.get(run));
            reject(combined.reason);
          };
          active.question = { id: questionId, resolve: answer => { clear(); resolve(answer); } };
          combined.addEventListener('abort', abort, { once: true });
          this.emitStatus(this.ledger.get(run));
          this.write(run, 'ask_human_asked', { ...waiting });
        });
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
    if (this.closing) return;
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
    if (runSeq !== run.runSeq) return { outcome: 'run_seq_mismatch' as const, message: staleRunMessage, task: taskSummary(run) };
    const previousGroup = run.groupId ? this.ledger.group(conversationId, run.groupId) : undefined;
    const commands = this.ledger.pendingCommands(run);
    const outcome = this.ledger.requestCancel(run, reason);
    this.emitAbandoned(run, commands);
    if (previousGroup) this.notifyGroup(previousGroup, this.ledger.group(conversationId, previousGroup.groupId));
    if (outcome === 'cancelled') {
      this.writeFinished(this.ledger.get(run));
      void this.queue.remove(run.jobId).catch(error => this.log(error));
      this.observer?.wake(conversationId);
    } else if (outcome === 'cancel_requested') {
      this.inFlight.get(run.jobId)?.controller.abort(new Error(reason));
    }
    const updated = this.ledger.get(run);
    if (updated.version !== run.version) this.emit(updated);
    return { outcome, task: taskSummary(updated) };
  }

  setDeliveryState(batchId: string, from: Parameters<TaskLedger['setDeliveryState']>[1],
    to: Parameters<TaskLedger['setDeliveryState']>[2], keys: RunKey[]) {
    if (this.ledger.setDeliveryState(batchId, from, to)) {
      for (const key of keys) this.emit(this.ledger.get(key));
    }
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
    if (this.closing) return;
    this.reconcileJob ??= this.scan().catch(error => this.log(error)).finally(() => { this.reconcileJob = undefined; });
    await this.reconcileJob;
  }

  private async scan() {
    this.drainStreaming();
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
    await Promise.all(this.ledger.unpublished().map(run => this.publish(run, true)));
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
          if (this.ledger.markQueued(run)) this.emitStatus(this.ledger.get(run));
          return;
        }
        const current = this.ledger.get(run);
        if (current.claimedAt || current.finishedAt) return;
        await job.remove();
      }
    }
    const current = this.ledger.get(run);
    if (current.claimedAt || current.finishedAt || this.closing) return;
    await this.queue.add('run', { taskId: run.taskId, runSeq: run.runSeq }, { jobId: run.jobId });
    if (this.ledger.markQueued(run)) this.emitStatus(this.ledger.get(run));
  }

  private async process(key: RunKey) {
    if (this.closing) return;
    const run = this.ledger.claim(key, this.coreInstanceId);
    if (!run) return;
    const controller = new AbortController();
    const active: ActiveRun = { key, controller };
    this.inFlight.set(run.jobId, active);
    try {
      this.emitStatus(run);
      let dispose: (() => Promise<void>) | undefined;
      let result: { status: TerminalStatus; summary?: string; error?: string };
      try {
        controller.signal.throwIfAborted();
        const summary = await this.options.execute(run, controller.signal, text => {
          if (this.ledger.progress(run, text)) this.emit(this.ledger.get(run));
        }, cleanup => { dispose = cleanup; }, this.interaction(run, active));
        result = { status: 'completed', summary: this.cleanText(summary) };
      } catch (error) {
        result = { status: 'failed', error: this.cleanText(errorText(error)) };
      }
      let finalizing = false;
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
        finalizing = this.beginFinalizing(run, result);
      } finally {
        try { await dispose?.(); } catch (error) { this.log(error); }
      }
      if (finalizing) await this.finalize(run);
    } finally {
      this.taskEvents.release(run.taskId);
      this.inFlight.delete(run.jobId);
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

  private async finalize(key: RunKey) {
    const run = this.ledger.get(key);
    const artifacts: AsyncTaskArtifactRef[] = [];
    for (const entry of await this.options.artifacts.list({ sessionId: run.taskId })) {
      await this.options.artifacts.grant(run.taskId, entry.artifactId, run.conversationId);
      const { artifactId, name, mimeType, bytes } = entry;
      artifacts.push({ artifactId, name, mimeType, bytes, grantedToParent: true,
        contentUrl: `/api/conversations/${encodeURIComponent(run.conversationId)}/artifacts/${encodeURIComponent(artifactId)}/content` });
    }
    const previousGroup = run.groupId ? this.ledger.group(run.conversationId, run.groupId) : undefined;
    if (this.ledger.finishFinalizing(run, artifacts)) {
      const finished = this.ledger.get(run);
      this.writeFinished(finished);
      if (previousGroup) this.notifyGroup(previousGroup, this.ledger.group(run.conversationId, previousGroup.groupId));
      this.emit(finished);
    }
  }

  private onJobSettled(jobId: string) {
    if (this.closing) return;
    const run = this.ledger.findJob(jobId);
    if (run?.deliveryState === 'pending') this.observer?.wake(run.conversationId);
    else if (run && !run.finishedAt) void this.reconcile();
  }

  private emit(run: TaskRun, event: Parameters<ServiceEvents['change']>[0] = 'async_task_updated') {
    const latest = this.ledger.find(run.conversationId, run.taskId);
    if (latest) this.observer?.change(event, taskSummary(latest));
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

  close() {
    this.closing ??= Promise.resolve().then(async () => {
      clearInterval(this.timer);
      this.observer = undefined;
      try { await this.worker.pause(true); } catch (error) { this.log(error); }
      for (const { key, controller } of this.inFlight.values()) {
        this.ledger.requestCancel(key, '工作台正在关闭。');
        controller.abort(new Error('工作台正在关闭。'));
      }
      try {
        const results = await Promise.allSettled([this.worker.close(), this.queueEvents.close(), this.dispatcher.close(), this.reconcileJob, ...this.publishing.values()]);
        for (const result of results) if (result.status === 'rejected') this.log(result.reason);
        for (const run of this.ledger.finalizing()) {
          try { await this.finalize(run); } catch (error) { this.log(error); }
        }
      } finally {
        try { await this.queue.close(); } finally { this.ledger.close(); }
      }
    });
    return this.closing;
  }
}

import { randomUUID } from 'node:crypto';
import { Queue, QueueEvents, Worker, type RedisOptions } from 'bullmq';
import type { ArtifactStore } from '../artifacts/store.js';
import type { SubagentPolicy } from '../app/harness-config.js';
import { TaskLedger, taskSummary, type DeliveryBatch, type TaskRun } from './ledger.js';
import { jobIdFor, type AsyncTaskArtifactRef, type AsyncTaskSummary, type RunKey, type TaskInput, type TerminalStatus } from './types.js';

interface ServiceOptions {
  policy: SubagentPolicy;
  connection: RedisOptions;
  prefix?: string;
  artifacts: ArtifactStore;
  execute(run: TaskRun, signal: AbortSignal, progress: (text: string) => void,
    onDispose: (dispose: () => Promise<void>) => void): Promise<string>;
}

interface ServiceEvents {
  change(event: 'async_task_created' | 'async_task_updated', task: AsyncTaskSummary): void;
  wake(conversationId: string): void;
}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

export class SubagentService {
  readonly ledger: TaskLedger;
  readonly coreInstanceId = randomUUID();
  private readonly queue: Queue<RunKey>;
  private readonly queueEvents: QueueEvents;
  private readonly worker: Worker<RunKey>;
  private readonly inFlight = new Map<string, { key: RunKey; controller: AbortController }>();
  private readonly publishing = new Map<string, Promise<void>>();
  private reconcileJob?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;
  private observer?: ServiceEvents;
  private closing?: Promise<void>;
  private started = false;

  constructor(private readonly options: ServiceOptions) {
    const { policy, prefix } = options;
    this.ledger = new TaskLedger(policy.sqlitePath);
    this.ledger.recover(this.coreInstanceId);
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
    void this.publish(run);
    return taskSummary(run);
  }

  list(conversationId: string) { return this.ledger.list(conversationId).map(taskSummary); }
  get(conversationId: string, taskId: string) {
    return this.ledger.find(conversationId, taskId);
  }

  cancel(conversationId: string, taskId: string, reason = '已请求取消子任务。') {
    const run = this.get(conversationId, taskId);
    if (!run) return undefined;
    const outcome = this.ledger.requestCancel(run, reason);
    if (outcome === 'cancelled') {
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
    for (const batch of this.ledger.deliveries()) this.observer?.wake(batch.conversationId);
    for (const run of this.ledger.claimedBy(this.coreInstanceId)) {
      if (this.inFlight.has(run.jobId)) continue;
      if (this.ledger.beginFinalizing(run, this.coreInstanceId, { status: 'interrupted', error: 'Worker 已结束，子任务未能正常结算。' })) {
        this.emit(this.ledger.get(run));
      }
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
          if (this.ledger.markQueued(run)) this.emit(this.ledger.get(run));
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
    if (this.ledger.markQueued(run)) this.emit(this.ledger.get(run));
  }

  private async process(key: RunKey) {
    if (this.closing) return;
    const run = this.ledger.claim(key, this.coreInstanceId);
    if (!run) return;
    const controller = new AbortController();
    this.inFlight.set(run.jobId, { key, controller });
    try {
      this.emit(run);
      let dispose: (() => Promise<void>) | undefined;
      let result: { status: TerminalStatus; summary?: string; error?: string };
      try {
        controller.signal.throwIfAborted();
        const summary = await this.options.execute(run, controller.signal, text => {
          if (this.ledger.progress(run, text)) this.emit(this.ledger.get(run));
        }, cleanup => { dispose = cleanup; });
        result = { status: 'completed', summary };
      } catch (error) {
        result = { status: 'failed', error: errorText(error) };
      }
      let finalizing = false;
      try {
        finalizing = this.ledger.beginFinalizing(run, this.coreInstanceId, result);
        if (finalizing) this.emit(this.ledger.get(run));
      } finally {
        try { await dispose?.(); } catch (error) { this.log(error); }
      }
      if (finalizing) await this.finalize(run);
    } finally {
      this.inFlight.delete(run.jobId);
    }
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
    if (this.ledger.finishFinalizing(run, artifacts)) this.emit(this.ledger.get(run));
  }

  private onJobSettled(jobId: string) {
    if (this.closing) return;
    const run = this.ledger.findJob(jobId);
    if (run?.deliveryState === 'pending') this.observer?.wake(run.conversationId);
    else if (run && !run.finishedAt) void this.reconcile();
  }

  private emit(run: TaskRun, event: Parameters<ServiceEvents['change']>[0] = 'async_task_updated') {
    this.observer?.change(event, taskSummary(run));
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
        const results = await Promise.allSettled([this.worker.close(), this.queueEvents.close(), this.reconcileJob, ...this.publishing.values()]);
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

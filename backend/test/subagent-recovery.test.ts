import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { loadEnvFile } from 'node:process';
import { test, type TestContext } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import type { ToolCall } from '@earendil-works/pi-ai';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { backendDirectory, loadRedisUrl } from '../src/app/config.js';
import { harnessConfig } from '../src/app/harness-config.js';
import { ArtifactStore } from '../src/artifacts/store.js';
import { createSubagentExecutor } from '../src/subagent/execute.js';
import { TaskLedger } from '../src/subagent/ledger.js';
import { childRunType, childSessionPath, persistedEntries, taskAnchorType } from '../src/subagent/recovery.js';
import { SubagentService } from '../src/subagent/service.js';
import type { AsyncTaskStatus, PendingSideEffect, TaskInput } from '../src/subagent/types.js';
import { ConversationStore } from '../src/workspace/conversation-store.js';
import { createWorkspaceServer } from '../src/workspace/http-server.js';
import { defaultFactories } from '../src/workspace/prepare-agent.js';
import { SessionRegistry } from '../src/workspace/session-registry.js';
import { stubWeb } from './web-fixtures.js';

const model = 'gpt-6-luna';
const input: TaskInput = { model, title: '恢复测试', instruction: '运行', capabilities: ['browser', 'computer', 'phone'], originLeafId: null };
const ui = { host: '127.0.0.1', port: 0, browserApplication: '', phoneAddress: 'http://127.0.0.1:8765',
  phoneDevicePort: 8765, phoneRequestTimeoutMs: 500, eventRetention: 200, observationRetention: 2,
  heartbeatMs: 1000, maxRequestBytes: 10000 };

async function fixture(t: TestContext) {
  loadEnvFile(new URL('../.env', import.meta.url));
  const connection = { url: loadRedisUrl() };
  const prefix = `orbit-test-${randomUUID()}`;
  const root = await mkdtemp(join(tmpdir(), 'orbit-m4-recovery-'));
  const policy = { ...harnessConfig.subagent, sqlitePath: join(root, 'ledger.sqlite'),
    reportCoalesceMs: 60000, reconcileIntervalMs: 60000 };
  const redis = new Redis(connection.url, { maxRetriesPerRequest: 0, connectTimeout: 3000 });
  const queue = new Queue(policy.queueName, { prefix, connection });
  const artifacts = new ArtifactStore(join(root, 'artifacts'));
  let close: (() => Promise<void>) | undefined;
  t.after(async () => {
    try { await close?.(); } finally {
      await queue.close();
      try {
        const keys = await redis.keys(`${prefix}:*`);
        if (keys.length) await redis.del(...keys);
      } finally { redis.disconnect(); await rm(root, { recursive: true, force: true }); }
    }
  });
  return { connection, prefix, root, policy, queue, artifacts, onClose: (operation: () => Promise<void>) => { close = operation; } };
}

async function until(predicate: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 5000;
  while (!await predicate()) {
    assert(Date.now() < deadline, '等待恢复状态超时');
    await setTimeout(20);
  }
}

function queueRun(ledger: TaskLedger, run: ReturnType<TaskLedger['create']>) {
  assert(ledger.confirmAnchor(run, run.deliveryAnchorLeafId));
  assert(ledger.markQueued(run));
  return ledger.get(run);
}

test('启动屏障结算旧认领及未认领代次，并对账派发和汇报锚点', { timeout: 20000 }, async t => {
  const f = await fixture(t);
  const parent = ConversationStore.create(join(f.root, 'conversations'), model, 'high');
  const main = parent.piSessionManager();
  main.appendMessage({ role: 'user', content: '派发任务', timestamp: Date.now() });
  parent.savePiSession(main);
  const ledger = new TaskLedger(f.policy.sqlitePath);
  const running = queueRun(ledger, ledger.create(parent.id, input));
  const waiting = queueRun(ledger, ledger.create(parent.id, input));
  const queued = queueRun(ledger, ledger.create(parent.id, input));
  const enqueuePending = ledger.create(parent.id, input);
  assert(ledger.confirmAnchor(enqueuePending, null));
  assert(ledger.claim(running, 'old-core'));
  assert(ledger.claim(waiting, 'old-core'));
  assert(ledger.waitResource(waiting, { resources: ['phone'], queuedAt: waiting.createdAt, reason: 'occupied' }));
  const claimAt = ledger.get(running).claimedAt;

  const anchorMissing = ledger.create(parent.id, input);
  const anchorWritten = ledger.create(parent.id, input);
  const anchor = main.appendCustomEntry(taskAnchorType, { taskId: anchorWritten.taskId, runSeq: 1 });
  const finalizing = queueRun(ledger, ledger.create(parent.id, input));
  assert(ledger.claim(finalizing, 'old-core'));
  assert(ledger.beginFinalizing(finalizing, 'old-core', { status: 'completed', summary: '缺少落盘回复' }));
  const savedReplies = (['completed', 'cancelled'] as const).map(status => {
    const run = queueRun(ledger, ledger.create(parent.id, input));
    assert(ledger.claim(run, 'old-core'));
    const path = childSessionPath(f.policy.sqlitePath, run.taskId);
    const child = SessionManager.open(path, dirname(path), backendDirectory);
    child.appendCustomEntry(childRunType, { taskId: run.taskId, runSeq: run.runSeq });
    child.appendMessage({ role: 'user', content: input.instruction, timestamp: Date.now() });
    child.appendMessage({ role: 'assistant', stopReason: 'stop', timestamp: Date.now(),
      content: [{ type: 'text', text: '已落盘回复' }], api: 'openai-responses', provider: 'test', model,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
    assert(ledger.beginFinalizing(run, 'old-core', { status }));
    return run;
  });

  const reportWritten = ledger.create(parent.id, input);
  const reportMissing = ledger.create(parent.id, input);
  for (const task of [reportWritten, reportMissing]) assert.equal(ledger.requestCancel(task, '测试汇报'), 'cancelled');
  const batchWritten = ledger.get(reportWritten).deliveryBatchId!;
  const batchMissing = ledger.get(reportMissing).deliveryBatchId!;
  for (const id of [batchWritten, batchMissing]) assert(ledger.setDeliveryState(id, 'pending', 'injecting'));
  main.appendCustomMessageEntry('orbit_subagent_report', '结果', false, { batchId: batchWritten });
  // A record whose write was interrupted cannot confirm the second batch.
  appendFileSync(main.getSessionFile()!, JSON.stringify({ type: 'custom_message', customType: 'orbit_subagent_report',
    details: { batchId: batchMissing } }));
  ledger.close();

  for (const run of [running, waiting, queued]) {
    await f.queue.add('run', { taskId: run.taskId, runSeq: run.runSeq }, { jobId: run.jobId });
  }
  const executions: string[] = [];
  const service = new SubagentService({ ...f, async execute(run) { executions.push(run.jobId); return 'unexpected'; } });
  f.onClose(() => service.close());
  await service.start({ change() {}, wake() {}, persistedEntries: () => parent.persistedPiEntries() });

  for (const run of [running, waiting, queued, enqueuePending, anchorWritten, finalizing]) {
    const settled = service.ledger.get(run);
    const summary = service.summary(settled);
    assert.equal(summary.status, 'interrupted');
    assert(summary.interruptedReason && summary.finishedAt && summary.unread && summary.unreadToken);
    assert.equal(summary.waitingResource, undefined);
    assert.equal(service.ledger.claim(run, 'new-core'), undefined);
    assert.equal(await f.queue.getJob(run.jobId), undefined);
  }
  assert.equal(service.ledger.get(running).claimedAt, claimAt);
  assert.equal(service.ledger.get(running).claimedByCoreId, 'old-core');
  assert.equal(service.ledger.get(anchorWritten).deliveryAnchorLeafId, anchor);
  assert.equal(service.ledger.get(anchorMissing).status, 'cancelled');
  assert.equal(service.ledger.get(anchorMissing).deliveryState, 'none');
  assert.equal(service.ledger.get(savedReplies[0]).status, 'completed');
  assert.equal(service.ledger.get(savedReplies[0]).summary, '已落盘回复');
  assert.equal(service.ledger.get(savedReplies[1]).status, 'interrupted');
  assert.equal(service.ledger.get(reportWritten).deliveryState, 'injected');
  assert.equal(service.ledger.get(reportMissing).deliveryState, 'pending');
  assert.deepEqual(service.ledger.recover('another-core'), []);
  assert.equal(service.ledger.get(reportWritten).deliveryState, 'injected');

  // Even a stale producer recreating the job after the cleanup cannot execute the generation.
  await f.queue.add('run', { taskId: running.taskId, runSeq: running.runSeq }, { jobId: running.jobId });
  await until(async () => await f.queue.getJobState(running.jobId) === 'completed');
  assert.deepEqual(executions, []);
});

function reply(response: ServerResponse, ...items: object[]) {
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  response.end([
    ...items.map((item, output_index) => ({ type: 'response.output_item.done', output_index, item })),
    { type: 'response.completed', response: { id: 'resp_test', status: 'completed', output: items } },
  ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
}

const tool = (id: string, name: string, args: ToolCall['arguments']): ToolCall =>
  ({ type: 'toolCall', id, name, arguments: args });
const wireTool = (call: ToolCall) => ({ type: 'function_call', id: `fc_${call.id}`, call_id: call.id, name: call.name,
  arguments: JSON.stringify(call.arguments), status: 'completed' });

test('续跑修复旧工具调用，实际工具闸门放行只读核验并原子消耗单次批准', { timeout: 20000 }, async t => {
  const f = await fixture(t);
  const root = join(f.root, 'conversations');
  const parent = ConversationStore.create(root, model, 'high');
  const ledger = new TaskLedger(f.policy.sqlitePath);
  const previous = queueRun(ledger, ledger.create(parent.id, input));
  assert(ledger.claim(previous, 'old-core'));
  const path = childSessionPath(f.policy.sqlitePath, previous.taskId);
  const child = SessionManager.open(path, dirname(path), backendDirectory);
  child.appendCustomEntry(childRunType, { taskId: previous.taskId, runSeq: 1 });
  child.appendMessage({ role: 'user', content: input.instruction, timestamp: Date.now() });
  const browser = tool('call_old_browser', 'browser_act', { commands: [{ command: 'eval', script: 'document.title' }] });
  const bash = tool('call_old_bash', 'computer_bash', { command: 'printf private-bash-text' });
  const phone = tool('call_old_phone', 'phone_input_text', { observationId: 'obs-previous', text: 'private-phone-text', mode: 'insert' });
  const read = tool('call_old_read', 'computer_read', { path: 'result.txt' });
  const calls = [browser, bash, phone, read];
  child.appendMessage({ role: 'assistant', stopReason: 'toolUse', timestamp: Date.now(), content: calls,
    api: 'openai-responses', provider: 'test', model,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  // One complete tool result in the same batch must be preserved verbatim.
  child.appendMessage({ role: 'toolResult', toolCallId: read.id, toolName: read.name, isError: false,
    content: [{ type: 'text', text: 'read before crash' }], timestamp: Date.now() });
  appendFileSync(path, '{"type":"message","message":');
  ledger.close();

  let requests = 0;
  let firstPrompt = '';
  let allowRetries!: () => void;
  const retry = new Promise<void>(resolve => { allowRetries = resolve; });
  const upstream = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    switch (++requests) {
      case 1:
        firstPrompt = body;
        reply(response, ...calls.map(call => wireTool({ ...call, id: call.id.replace('old_', 'blocked_') })));
        break;
      case 2:
        await retry;
        reply(response, wireTool(tool('call_approved_bash', bash.name, bash.arguments)),
          wireTool(tool('call_replayed_bash', bash.name, bash.arguments)));
        break;
      default:
        reply(response, { type: 'message', id: 'msg_done', role: 'assistant', status: 'completed',
          content: [{ type: 'output_text', text: '恢复完成', annotations: [] }] });
    }
  });
  t.after(() => { allowRetries(); upstream.closeAllConnections(); upstream.close(); });
  upstream.listen(0, ui.host);
  await once(upstream, 'listening');
  const modelAddress = upstream.address();
  assert(modelAddress && typeof modelAddress !== 'string');

  const settings = { ...ui, artifacts: f.artifacts, web: stubWeb(), phoneDevice: { generation: 0 },
    async ensureDevice() { assert.fail('拦截的手机工具不得访问设备'); } };
  const environments = defaultFactories(settings);
  const createComputer = environments.computer.create;
  let bashCalls = 0;
  let reads = 0;
  environments.computer.create = id => {
    const handle = createComputer(id);
    handle.driver.execBash = async () => {
      assert.equal(service.ledger.sideEffects(previous.taskId).find(effect => effect.toolName === bash.name)?.status, 'consumed');
      bashCalls++;
      return { exitCode: 0 };
    };
    handle.driver.access = async () => {};
    handle.driver.readFile = async () => { reads++; return Buffer.from('read after resume'); };
    return handle;
  };
  const createBrowser = environments.browser.create;
  environments.browser.create = id => {
    const handle = createBrowser(id);
    handle.driver.act = async () => assert.fail('拦截的浏览器工具不得访问远端');
    return handle;
  };

  const config = { apiKey: 'test-key', baseUrl: `http://${ui.host}:${modelAddress.port}/v1`, modelId: model };
  const service = new SubagentService({ ...f, execute: createSubagentExecutor(config, { ...settings, environments }, f.policy.sqlitePath) });
  const registry = new SessionRegistry({ ...ui, root, model, subagents: service,
    async prepareAgent() { throw new Error('此用例由子任务执行'); } });
  const app = createWorkspaceServer(registry, ui, { libraryRoot: join(f.root, 'library') });
  f.onClose(async () => { allowRetries(); await app.close(); });
  await registry.startSubagents();
  app.server.listen(0, ui.host);
  await once(app.server, 'listening');
  const address = app.server.address();
  assert(address && typeof address !== 'string');
  const base = `http://${ui.host}:${address.port}/api/conversations/${parent.id}`;
  const taskPath = `${base}/tasks/${previous.taskId}`;
  const post = (url: string, body: object) => fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const status = (): AsyncTaskStatus | undefined => service.get(parent.id, previous.taskId)?.status;
  assert.equal(status(), 'interrupted');
  assert.equal((await post(taskPath + '/resume', { runSeq: 1, instruction: '继续核验' })).status, 200);
  await until(() => {
    const run = service.get(parent.id, previous.taskId)!;
    assert.notEqual(run.status, 'failed', run.error);
    return requests >= 2;
  });
  assert.match(firstPrompt, /上次运行存在没有确认结果的外部操作/);
  assert.equal(bashCalls, 0);
  assert.equal(reads, 1);
  const detail = await (await fetch(taskPath + '/detail')).json();
  const effects: PendingSideEffect[] = detail.pendingSideEffects;
  assert.deepEqual(detail.task.pendingSideEffects, effects);
  assert.deepEqual(effects.map(effect => [effect.toolName, effect.domain, effect.status, effect.runSeq]), [
    ['browser_act', 'browser', 'unverified', 1], ['computer_bash', 'computer', 'unverified', 1],
    ['phone_input_text', 'phone', 'unverified', 1],
  ]);
  assert.doesNotMatch(JSON.stringify(effects), /document\.title|private-(bash|phone)-text/);
  const blocked = detail.events.filter((event: { event: string; runSeq: number; isError?: boolean }) => event.event === 'tool_execution_end' && event.runSeq === 2 && event.isError);
  assert.equal(blocked.length, 3);
  assert(blocked.every((event: { result: string }) => event.result.includes('核验闸门')));

  const resolve = (id: string) => `${taskPath}/side-effects/${id}/resolve`;
  const bashPath = resolve(effects[1].effectId);
  const approval = { resolution: 'approve_once', runSeq: 1, note: '允许重试一次' };
  assert.equal((await post(resolve('missing'), approval)).status, 404);
  assert.equal((await post(bashPath.replace(previous.taskId, 'missing'), approval)).status, 404);
  assert.equal((await post(bashPath, { ...approval, extra: true })).status, 400);
  assert.equal((await post(bashPath, { ...approval, runSeq: 2 })).status, 409);
  registry.setArchived(parent.id, true);
  assert.equal((await post(bashPath, approval)).status, 409);
  registry.setArchived(parent.id, false);
  const cursor = registry.eventCursor;
  const approved = await post(bashPath, approval);
  assert.equal(approved.status, 200);
  const { task, effect } = await approved.json();
  assert.equal(effect.status, 'approved_once');
  assert.equal(effect.resolutionNote, approval.note);
  assert.equal(task.runSeq, 2);
  assert(registry.eventsAfter(cursor).some(event => event.event === 'async_task_updated' &&
    (event.task as { pendingSideEffects: PendingSideEffect[] }).pendingSideEffects.some(item => item.status === 'approved_once')));
  assert.equal((await (await post(resolve(effects[0].effectId), { resolution: 'verified_done' })).json()).effect.status, 'verified_done');
  assert.equal((await (await post(resolve(effects[2].effectId), { resolution: 'verified_not_done' })).json()).effect.status, 'verified_not_done');

  allowRetries();
  await until(() => status() === 'completed');
  assert.equal(bashCalls, 1);
  assert.equal((await post(bashPath, approval)).status, 409);
  assert.deepEqual(service.ledger.sideEffects(previous.taskId).map(effect => effect.status),
    ['verified_done', 'consumed', 'verified_not_done']);
  const results = persistedEntries(path).flatMap(entry => entry.type === 'message' && entry.message.role === 'toolResult' ? [entry.message] : []);
  for (const call of [browser, bash, phone]) {
    const matches = results.filter(result => result.toolCallId.endsWith(call.id));
    assert.equal(matches.length, 1);
    assert(matches[0].isError);
  }
  assert.equal(results.filter(result => result.toolCallId.endsWith(read.id)).length, 1);
  assert.equal(results.find(result => result.toolCallId.endsWith('call_approved_bash'))?.isError, false);
  assert.equal(results.find(result => result.toolCallId.endsWith('call_replayed_bash'))?.isError, true);
});

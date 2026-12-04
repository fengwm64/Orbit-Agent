import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnvFile } from 'node:process';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { ArtifactStore } from '../src/artifacts/store.js';
import { loadRedisUrl } from '../src/app/config.js';
import { harnessConfig } from '../src/app/harness-config.js';
import { createSubagentExecutor } from '../src/subagent/execute.js';
import { TaskLedger } from '../src/subagent/ledger.js';
import { SubagentService } from '../src/subagent/service.js';
import { ConversationStore } from '../src/workspace/conversation-store.js';
import { createWorkspaceServer } from '../src/workspace/http-server.js';
import { defaultFactories, prepareWorkspaceAgent } from '../src/workspace/prepare-agent.js';
import { SessionRegistry } from '../src/workspace/session-registry.js';
import { stubWeb } from './web-fixtures.js';

function reply(response: ServerResponse, item: object) {
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  response.end([
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'resp_test', status: 'completed', output: [item] } },
  ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
}

async function until(predicate: () => boolean, explanation: string) {
  const start = Date.now();
  while (!predicate()) {
    assert(Date.now() - start < 10000, explanation);
    await setTimeout(20);
  }
}

test('远端 Redis 执行子代理，QueueEvents 自动汇报，启动对账恢复入队与汇报且不重复注入', { timeout: 30000 }, async t => {
  loadEnvFile(new URL('../.env', import.meta.url));
  const url = loadRedisUrl();
  const root = await mkdtemp(join(tmpdir(), 'orbit-subagent-redis-'));
  const prefix = `orbit-test-${randomUUID()}`;
  const redis = new Redis(url, { maxRetriesPerRequest: 0, connectTimeout: 3000 });
  redis.on('error', () => {});
  const policy = { ...harnessConfig.subagent, sqlitePath: join(root, 'ledger.sqlite'), reportCoalesceMs: 50,
    reconcileIntervalMs: 60000, reportRetryBaseMs: 100, reportRetryMaxMs: 200 };
  const connection = { url };
  const artifacts = new ArtifactStore(join(root, 'artifacts'));
  const modelId = 'gpt-6-luna';
  const rootOfConversations = join(root, 'conversations');
  type WireTool = { name: string };
  const bodies: { input: { type?: string; tools?: WireTool[] }[]; tools?: WireTool[] }[] = [];
  const toolNames = (request: typeof bodies[number]) =>
    [...(request.tools ?? []), ...request.input.filter(item => item.type === 'additional_tools').flatMap(item => item.tools ?? [])]
      .map(tool => tool.name);
  let artifactId: string | undefined;
  let issuedDelivery = false;
  let issuedQuestion = false;
  let reportMode: 'normal' | 'hang' | 'fail' = 'normal';
  let reportRequests = 0;
  const upstream = createServer(async (request, response) => {
    let raw = '';
    for await (const bytes of request) raw += bytes;
    const body = JSON.parse(raw);
    bodies.push(body);
    const latestUser = [...body.input].reverse().find((message: { role?: string }) => message.role === 'user');
    const userText = JSON.stringify(latestUser);
    const reporting = userText.includes('汇报上面的后台子任务结果');
    if (reporting) {
      reportRequests++;
      if (reportMode === 'hang') {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        response.flushHeaders();
        return;
      }
      if (reportMode === 'fail') {
        response.writeHead(401);
        response.end('report test failure');
        return;
      }
    }
    if (!issuedQuestion && userText.includes('主会话需要用户回答')) {
      issuedQuestion = true;
      reply(response, { type: 'function_call', id: 'fc_question', call_id: 'call_question', name: 'ask_human',
        arguments: JSON.stringify({ question: '请确认' }), status: 'completed' });
      return;
    }
    if (reporting && !issuedDelivery && artifactId) {
      issuedDelivery = true;
      reply(response, { type: 'function_call', id: 'fc_delivery', call_id: 'call_delivery', name: 'artifact_deliver',
        arguments: JSON.stringify({ artifactId }), status: 'completed' });
      return;
    }
    reply(response, { type: 'message', id: `msg_${bodies.length}`, role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: reporting ? '后台汇报完成' : '子任务已处理', annotations: [] }] });
  });
  let closeCurrent: (() => Promise<void>) | undefined;
  t.after(async () => {
    try { await closeCurrent?.(); }
    finally {
      upstream.closeAllConnections();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
      try {
        let cursor = '0';
        do {
          const [next, keys] = await redis.scan(cursor, 'MATCH', `${prefix}:*`, 'COUNT', 100);
          if (keys.length) await redis.unlink(...keys);
          cursor = next;
        } while (cursor !== '0');
        assert.deepEqual(await redis.keys(`${prefix}:*`), []);
      } finally {
        redis.disconnect();
        await rm(root, { recursive: true, force: true });
      }
    }
  });
  assert.equal(await redis.ping(), 'PONG');
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const address = upstream.address();
  assert(address && typeof address !== 'string');
  const config = { apiKey: 'local-test-key', baseUrl: `http://127.0.0.1:${address.port}/v1`, modelId };
  const ui = { host: '127.0.0.1', port: 0, browserApplication: '', phoneAddress: 'http://127.0.0.1:8765',
    phoneDevicePort: 8765, phoneRequestTimeoutMs: 1000, eventRetention: 250, observationRetention: 2, heartbeatMs: 1000,
    maxRequestBytes: 10000 };
  const settings = { ...ui, artifacts, web: stubWeb(), phoneDevice: { generation: 0 },
    async ensureDevice() { assert.fail('该用例不访问手机'); } };
  const environments = defaultFactories(settings);
  const execute = createSubagentExecutor(config, { ...settings, environments }, policy.sqlitePath);
  const executions: string[] = [];
  async function open(start = true) {
    const service = new SubagentService({ policy, prefix, connection, artifacts,
      async execute(run, signal, progress, onDispose) {
        executions.push(run.taskId);
        if (run.instruction === '运行中取消') {
          await new Promise<void>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
        }
        const summary = await execute(run, signal, progress, onDispose);
        if (run.instruction === '子代理独立执行') {
          const output = await artifacts.put({ sessionId: run.taskId }, 'result.txt', Buffer.from('artifact output'), { environment: 'host' });
          artifactId = output.artifactId;
        }
        return summary;
      } });
    const registry: SessionRegistry = new SessionRegistry({
      root: rootOfConversations, model: modelId, ...ui, subagents: service, artifactStore: artifacts,
      createComputer: id => environments.computer.create(id).driver,
      prepareAgent: (workspace, signal, model, write, manager, serviceTier, controlGate) =>
        prepareWorkspaceAgent({ ...config, modelId: model }, {
          ...settings, files: workspace.files, environments, controlGate, askHuman: workspace.askHuman,
          asyncTasks: registry.asyncTaskActions(workspace.summary().id),
          synthesisScope: () => workspace.synthesisScope,
        }, signal, write, manager, serviceTier),
    });
    closeCurrent = () => registry.close();
    if (start) await registry.startSubagents();
    const app = createWorkspaceServer(registry, ui, { libraryRoot: join(root, 'library') });
    app.server.listen(0, ui.host);
    await once(app.server, 'listening');
    closeCurrent = () => app.close();
    const addr = app.server.address();
    assert(addr && typeof addr !== 'string');
    return { registry, service, server: app.server, base: `http://127.0.0.1:${addr.port}` };
  }

  const first = await open();
  const id = first.registry.list()[0].id;
  const conversation = `${first.base}/api/conversations/${id}`;
  const post = (path: string, body: object) => fetch(path, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
  assert.equal((await post(conversation + '/tasks', { instruction: ' ' })).status, 400);
  const response = await post(conversation + '/tasks', { instruction: '子代理独立执行', capabilities: [] });
  assert.equal(response.status, 201);
  const { task } = await response.json();
  assert.equal(task.title, '子代理独立执行');
  assert.equal(task.status, 'enqueue_pending');
  assert.equal(task.runSeq, 1);
  assert.equal((await fetch(conversation + '/tasks/missing')).status, 404);
  await until(() => first.service.get(id, task.taskId)?.deliveryState === 'reported', '首个批次必须由 QueueEvents 唤醒');
  assert.deepEqual(executions, [task.taskId]);
  const snapshot = await (await fetch(conversation)).json();
  assert.equal(snapshot.cursor, first.registry.bootstrap().cursor);
  assert.equal(snapshot.conversation.runningSubagentCount, 0);
  assert.equal(snapshot.asyncTasks[0].status, 'completed');
  assert.equal(snapshot.asyncTasks[0].summary, '子任务已处理');
  assert.equal(snapshot.asyncTasks[0].artifacts[0].grantedToParent, true);
  assert.equal(await (await fetch(first.base + snapshot.asyncTasks[0].artifacts[0].contentUrl)).text(), 'artifact output');
  const detail = await (await fetch(conversation + '/tasks/' + task.taskId)).json();
  assert.deepEqual(detail.task, snapshot.asyncTasks[0]);
  assert.deepEqual(await (await fetch(conversation + '/tasks')).json(), { tasks: snapshot.asyncTasks });
  const cancelled = await post(conversation + '/tasks/' + task.taskId + '/cancel', {});
  assert.equal(cancelled.status, 200);
  assert.equal((await cancelled.json()).outcome, 'already_terminal');

  const initialReport = first.registry.eventsAfter(0).find(event => event.event === 'async_task_report_started');
  assert(initialReport);
  assert.deepEqual(initialReport.taskIds, [task.taskId]);
  assert(first.registry.eventsAfter(0).some(event => event.event === 'async_task_created' && event.summary.runningSubagentCount === 1));
  assert(snapshot.events.some((event: { event: string; tool: string; isError: boolean }) =>
    event.event === 'tool_execution_end' && event.tool === 'artifact_deliver' && !event.isError));
  const names = toolNames(bodies[0]);
  assert(names.includes('artifact_save'));
  assert(names.every(name => !/^(phone_|browser_|computer_|web_|task_(create|status|cancel)$)/.test(name)));
  assert(toolNames(bodies[1]).includes('artifact_deliver'));
  assert(toolNames(bodies[1]).every(name => !/^(phone_|browser_|computer_bash$|task_(create|cancel)$)/.test(name)));
  assert((await readFile(join(root, 'sessions', `${task.taskId}.jsonl`), 'utf8')).includes('子代理独立执行'));
  assert.equal((await post(conversation + '/messages', { prompt: '主会话需要用户回答' })).status, 202);
  const home = first.registry.get(id)!;
  await until(() => home.state().status === 'waiting', '主会话应等待 ask_human 的回答');
  const waitingChild = await (await post(conversation + '/tasks', { instruction: '问答期间的子任务', capabilities: [] })).json();
  await until(() => first.service.get(id, waitingChild.task.taskId)?.status === 'completed', '父会话等待期间，子任务可独立完成');
  assert.equal(first.service.get(id, waitingChild.task.taskId)?.deliveryState, 'pending');
  const nextInput = await post(conversation + '/messages', { prompt: '已受理的用户后续消息' });
  assert.equal(nextInput.status, 202);
  const nextId = (await nextInput.json()).taskId;
  const waiting = home.state().waiting;
  assert(waiting && !waiting.kind);
  assert.equal((await post(conversation + `/questions/${encodeURIComponent(waiting.toolCallId)}/answer`, { answer: '确认' })).status, 202);
  await until(() => first.service.get(id, waitingChild.task.taskId)?.deliveryState === 'reported', '问答和后续输入完成后应自动汇报');
  const nextAnswer = home.eventsAfter(0).find(event => event.event === 'task_completed' && event.taskId === nextId);
  const deferredReport = home.eventsAfter(0).find(event => event.kind === 'subagent_report_wake' &&
    (event.meta as { taskIds: string[] }).taskIds.includes(waitingChild.task.taskId));
  assert(nextAnswer && deferredReport && nextAnswer.sequence < deferredReport.sequence);

  const startedReports = reportRequests;
  reportMode = 'hang';
  const stopped = await (await post(conversation + '/tasks', { instruction: '停止自动汇报', capabilities: [] })).json();
  await until(() => reportRequests > startedReports, '汇报请求已进入模型');
  assert.equal((await post(conversation + '/cancel', {})).status, 202);
  assert.equal(first.service.get(id, stopped.task.taskId)?.deliveryState, 'paused_by_user');
  await until(() => !home.busy, '手动停止应结束自动汇报 turn');
  await first.service.reconcile();
  await setTimeout(2 * policy.reportCoalesceMs);
  assert.equal(reportRequests, startedReports + 1);

  reportMode = 'fail';
  const failed = await (await post(conversation + '/tasks', { instruction: '失败后退避', capabilities: [] })).json();
  for (let attempt = 1; attempt <= policy.reportMaxAttempts; attempt++) {
    await until(() => reportRequests >= startedReports + 1 + attempt && !home.busy, '失败汇报应释放主会话');
    await first.service.reconcile();
    if (attempt < policy.reportMaxAttempts) {
      assert.equal(first.service.ledger.deliveries(id).length, 0);
      await setTimeout(Math.min(policy.reportRetryMaxMs, policy.reportRetryBaseMs * 2 ** (attempt - 1)));
      await first.service.reconcile();
    }
  }
  assert.equal(first.service.get(id, failed.task.taskId)?.deliveryState, 'report_failed');
  assert.equal(first.service.ledger.deliveries(id).length, 0);
  reportMode = 'normal';

  await closeCurrent!();
  closeCurrent = undefined;

  const ledger = new TaskLedger(policy.sqlitePath);
  const store = ConversationStore.load(join(rootOfConversations, id));
  const originLeafId = store.metadata.leafId ?? null;
  const input = { title: '恢复后任务', instruction: '恢复执行', model: modelId, capabilities: [], originLeafId };
  const enqueuedBeforeCrash = ledger.create(id, input);
  const missingJob = ledger.create(id, input);
  const finishedBeforeCrash = ledger.create(id, input);
  ledger.claim(finishedBeforeCrash, 'old-core');
  ledger.beginFinalizing(finishedBeforeCrash, 'old-core', { status: 'completed', summary: '补投递汇报' });
  ledger.finishFinalizing(finishedBeforeCrash, []);
  const finalizingBeforeCrash = ledger.create(id, input);
  ledger.claim(finalizingBeforeCrash, 'old-core');
  ledger.beginFinalizing(finalizingBeforeCrash, 'old-core', { status: 'completed', summary: '收尾恢复' });
  const partialArtifact = await artifacts.put({ sessionId: finalizingBeforeCrash.taskId }, 'recovered.txt',
    Buffer.from('recovered'), { environment: 'host' });
  const nextArtifact = await artifacts.put({ sessionId: finalizingBeforeCrash.taskId }, 'next.txt',
    Buffer.from('next'), { environment: 'host' });
  // 模拟旧进程写完首个 manifest grant 后退出，账本仍停在 finalizing。
  await artifacts.grant(finalizingBeforeCrash.taskId, partialArtifact.artifactId, id);
  assert(ledger.setDeliveryState(String(initialReport.batchId), 'reported', 'injected'));
  ledger.close();
  const queue = new Queue(policy.queueName, { prefix, connection });
  try {
    const { taskId, runSeq, jobId } = enqueuedBeforeCrash;
    await queue.add('run', { taskId, runSeq }, { attempts: 1, jobId });
  } finally { await queue.close(); }

  const reopened = await open(false);
  const outputUrl = (artifactId: string) => `${reopened.base}/api/conversations/${id}/artifacts/${artifactId}/content`;
  assert.equal((await fetch(outputUrl(partialArtifact.artifactId))).status, 404);
  assert.equal((await fetch(outputUrl(nextArtifact.artifactId))).status, 404);
  assert.equal(await artifacts.get({ sessionId: id }, { artifactId: partialArtifact.artifactId }), undefined);
  assert.equal(reopened.service.get(id, stopped.task.taskId)?.deliveryState, 'paused_by_user');
  assert.equal(reopened.service.get(id, failed.task.taskId)?.deliveryState, 'report_failed');
  await reopened.registry.startSubagents();
  const recoverIds = [enqueuedBeforeCrash.taskId, missingJob.taskId, finishedBeforeCrash.taskId, finalizingBeforeCrash.taskId];
  await until(() => recoverIds.every(taskId => reopened.service.get(id, taskId)?.deliveryState === 'reported'),
    '启动扫描必须补投未入队任务及已结算批次');
  for (const key of [enqueuedBeforeCrash, missingJob]) assert.equal(executions.filter(taskId => taskId === key.taskId).length, 1);
  assert(!executions.includes(finishedBeforeCrash.taskId));
  assert(!executions.includes(finalizingBeforeCrash.taskId));
  assert.equal(reopened.service.get(id, finalizingBeforeCrash.taskId)?.artifacts[0].artifactId, partialArtifact.artifactId);
  assert(await artifacts.get({ sessionId: id }, { artifactId: partialArtifact.artifactId }));
  assert.equal(await (await fetch(outputUrl(partialArtifact.artifactId))).text(), 'recovered');
  assert.equal(await (await fetch(outputUrl(nextArtifact.artifactId))).text(), 'next');
  assert.equal(reopened.service.get(id, task.taskId)?.deliveryState, 'reported');
  assert(!reopened.registry.eventsAfter(0).some(event => event.event === 'async_task_report_started' && event.batchId === initialReport.batchId));
  const piDirectory = join(rootOfConversations, id, 'pi');
  const [piFile] = await readdir(piDirectory);
  const piEntries = (await readFile(join(piDirectory, piFile), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(piEntries.filter(entry => entry.customType === 'orbit_subagent_report' &&
    entry.details.batchId === initialReport.batchId).length, 1);

  const restoredConversation = `${reopened.base}/api/conversations/${id}`;
  const active = await (await post(restoredConversation + '/tasks', { instruction: '运行中取消', capabilities: [] })).json();
  const key = active.task;
  await until(() => reopened.service.get(id, key.taskId)?.status === 'running', '子任务必须运行后再尝试停机');
  const conflict = await fetch(reopened.base + '/api/shutdown', { method: 'POST' });
  assert.equal(conflict.status, 409);
  const cancel = await (await post(restoredConversation + '/tasks/' + key.taskId + '/cancel', {})).json();
  assert.equal(cancel.task.cancelRequested, true);
  assert.equal(cancel.task.status, 'running');
  assert(reopened.registry.eventsAfter(0).some(event => event.event === 'async_task_updated' &&
    (event.task as { version: number; taskId: string; cancelRequested: boolean }).taskId === key.taskId &&
    (event.task as { version: number; cancelRequested: boolean }).cancelRequested &&
    (event.task as { version: number }).version === cancel.task.version));
  await until(() => reopened.service.get(id, key.taskId)?.deliveryState === 'reported', '取消后应完成收尾与汇报');
  const shutdown = await fetch(reopened.base + '/api/shutdown', { method: 'POST' });
  assert.equal(shutdown.status, 200);
  assert.deepEqual(await shutdown.json(), { ok: true });
  await until(() => !reopened.server.listening, '停机响应完成后应自动关闭 HTTP 监听');
  await closeCurrent!();
  closeCurrent = undefined;
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnvFile } from 'node:process';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { ArtifactStore } from '../src/artifacts/store.js';
import { loadRedisUrl } from '../src/app/config.js';
import { harnessConfig } from '../src/app/harness-config.js';
import { createSubagentExecutor } from '../src/subagent/execute.js';
import { TaskLedger } from '../src/subagent/ledger.js';
import { taskAnchorType } from '../src/subagent/recovery.js';
import { SubagentService } from '../src/subagent/service.js';
import type { AsyncTaskEvent, AsyncTaskGroupSummary } from '../src/subagent/types.js';
import { ConversationStore } from '../src/workspace/conversation-store.js';
import { createWorkspaceServer } from '../src/workspace/http-server.js';
import { defaultFactories, prepareWorkspaceAgent } from '../src/workspace/prepare-agent.js';
import { SessionRegistry } from '../src/workspace/session-registry.js';
import { stubWeb } from './web-fixtures.js';

function reply(response: ServerResponse, ...items: object[]) {
  replyWithDeltas(response, [], ...items);
}

function replyWithDeltas(response: ServerResponse, deltas: string[], ...items: object[]) {
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  response.end([
    ...(deltas.length ? [
      { type: 'response.output_item.added', output_index: 0, item: { ...items[0], content: [], status: 'in_progress' } },
      ...deltas.map(delta => ({ type: 'response.output_text.delta', output_index: 0, delta })),
    ] : []),
    ...items.map((item, output_index) => ({ type: 'response.output_item.done', output_index, item })),
    { type: 'response.completed', response: { id: 'resp_test', status: 'completed', output: items } },
  ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
}

async function until(predicate: () => boolean, explanation: string) {
  const start = Date.now();
  while (!predicate()) {
    assert(Date.now() - start < 10000, explanation);
    await setTimeout(20);
  }
}

test('远端 Redis 子任务的命令、问答、续跑、封组投递与启动对账', { timeout: 45000 }, async t => {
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
  let groupId: string | undefined;
  let reportMarkdownCalls = 0;
  let toolDispatchedTaskId: string | undefined;
  const issuedTaskTools = new Set<string>();
  let serviceForFixture: SubagentService | undefined;
  let conversationForFixture: string | undefined;
  const issuedChildQuestions = new Set<string>();
  const encodedImage = 'iVBORw0KGgo' + 'A'.repeat(5000);
  let releaseResume!: () => void;
  const resumeGate = new Promise<void>(resolve => { releaseResume = resolve; });
  let reportEntered = false;
  let releaseReport!: () => void;
  const reportGate = new Promise<void>(resolve => { releaseReport = resolve; });
  const upstream = createServer(async (request, response) => {
    let raw = '';
    for await (const bytes of request) raw += bytes;
    const body = JSON.parse(raw);
    bodies.push(body);
    const latestUser = [...body.input].reverse().find((message: { role?: string }) => message.role === 'user');
    const userText = JSON.stringify(latestUser);
    if (userText.includes('M2显式续跑')) await resumeGate;
    const reporting = userText.includes('汇报上面的后台子任务结果');
    if (reporting) {
      reportRequests++;
      if (raw.includes('归档竞态回归')) {
        reportEntered = true;
        await reportGate;
      }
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
    const childQuestion = ['M2子任务提问', 'M2子任务取消提问'].find(marker => userText.includes(marker));
    if (childQuestion && !issuedChildQuestions.has(childQuestion)) {
      issuedChildQuestions.add(childQuestion);
      const deltas = [`进度 ${'正常文本 '.repeat(56)}local-test-`, `key 数据 ${encodedImage.slice(0, 180)}`,
        encodedImage.slice(180, 360), encodedImage.slice(360), ' 完成'];
      replyWithDeltas(response, deltas,
        { type: 'message', id: 'msg_redaction', role: 'assistant', status: 'completed',
          content: [{ type: 'output_text', text: deltas.join(''), annotations: [] }] },
        { type: 'reasoning', id: 'rs_child_question', summary: [{ type: 'summary_text', text: `需要用户确认 local-test-key ${encodedImage}` }] },
        { type: 'function_call', id: 'fc_child_question', call_id: 'call_child_question', name: 'ask_human',
          arguments: JSON.stringify({ question: `子任务需要选择 data:image/png;base64,${encodedImage}`, options: ['同意', '拒绝'] }),
          status: 'completed' });
      return;
    }
    const group = reporting && reportMarkdownCalls < 2 && groupId && conversationForFixture &&
      serviceForFixture?.ledger.group(conversationForFixture, groupId);
    if (reporting && group && group.batchId && userText.includes(group.batchId) && reportMarkdownCalls < 2) {
      const attempt = ++reportMarkdownCalls;
      reply(response, { type: 'function_call', id: `fc_markdown${attempt}`, call_id: `call_markdown${attempt}`, name: 'report_deliver_markdown',
        arguments: JSON.stringify({ fileName: attempt === 1 ? '汇总.md' : '汇总.MD', title: '合成报告',
          markdown: attempt === 1 ? '# 汇总内容\n第一份文档' : '# 不应覆写' }), status: 'completed' });
      return;
    }
    if (!issuedQuestion && userText.includes('主会话需要用户回答')) {
      issuedQuestion = true;
      reply(response, { type: 'function_call', id: 'fc_question', call_id: 'call_question', name: 'ask_human',
        arguments: JSON.stringify({ question: '请确认' }), status: 'completed' });
      return;
    }
    const taskTool = userText.includes('M4 主会话派发') ? 'task_create' :
      userText.includes('M4 主会话续跑') ? 'task_resume' : undefined;
    if (taskTool && !issuedTaskTools.has(taskTool)) {
      issuedTaskTools.add(taskTool);
      const args = taskTool === 'task_create' ? { title: 'M4 工具派发', instruction: '独立任务', capabilities: [] }
        : { taskId: toolDispatchedTaskId, runSeq: 1, instruction: '续跑任务' };
      reply(response, { type: 'function_call', id: `fc_${taskTool}`, call_id: `call_${taskTool}`, name: taskTool,
        arguments: JSON.stringify(args), status: 'completed' });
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
    releaseResume();
    releaseReport();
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
    const service = new SubagentService({ policy, prefix, connection, artifacts, secrets: [config.apiKey],
      async execute(run, signal, progress, onDispose, interaction) {
        executions.push(run.taskId);
        if (run.instruction === '运行中取消') {
          await new Promise<void>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
        }
        if (run.instruction === 'M2收到回答后提前退出') {
          await interaction.askHuman({ toolCallId: 'early-exit-call', question: '提前退出用例' }, signal);
          throw new Error('执行器在持久化工具结果前退出');
        }
        if (run.instruction === '归档时等待回答') {
          await interaction.askHuman({ toolCallId: 'archived-question', question: '请确认归档用例' }, signal);
          return '归档用例已回答';
        }
        const summary = await execute(run, signal, progress, onDispose, interaction);
        if (run.instruction === 'M2最后一次补派' || run.instruction === 'M2盘故障') {
          const text = run.instruction === 'M2盘故障' ? 'M2写失败指令' : 'M2收尾时已受理';
          service.ledger.acceptCommand(run, 'follow_up', 'main_agent', text);
        }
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
  serviceForFixture = first.service;
  conversationForFixture = id;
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
  const cancelled = await post(conversation + '/tasks/' + task.taskId + '/cancel', { runSeq: task.runSeq });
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
  assert.equal((await post(conversation + '/archive', {})).status, 409);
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

  // Keep the first member complete while the group is open. Its report must
  // remain absent until the group's fixed second member resolves.
  const actions = first.registry.asyncTaskActions(id)!;
  const openedGroup = actions.group({ action: 'open', title: 'M2 汇聚' });
  groupId = openedGroup.groupId;
  const groupPath = conversation + '/task-groups';
  const descriptor = (await (await post(conversation + '/tasks', { instruction: 'M2先完成', groupId, capabilities: [] })).json()).task;
  await until(() => first.service.get(id, descriptor.taskId)?.status === 'completed', '先完成的组成员需要进入终态');
  assert.equal(first.service.get(id, descriptor.taskId)?.deliveryState, 'none');
  assert(!first.service.ledger.deliveries(id).some(batch => batch.taskIds.includes(descriptor.taskId)));
  const groupUpdates = () => first.registry.eventsAfter(0).flatMap(event => {
    const group = event.group as AsyncTaskGroupSummary | undefined;
    return event.event === 'async_task_group_updated' && group && group.groupId === groupId ? [group] : [];
  });
  const completedMemberGroup = first.service.ledger.group(id, groupId);
  assert.deepEqual(groupUpdates().at(-1), completedMemberGroup);
  assert.equal(completedMemberGroup.state, 'open');
  assert.equal(completedMemberGroup.members[0].status, 'completed');
  const finalizingMemberGroup = groupUpdates().find(group => group.members[0]?.status === 'finalizing')!;
  assert.equal(completedMemberGroup.version, finalizingMemberGroup.version + 1);
  assert(completedMemberGroup.updatedAt > finalizingMemberGroup.updatedAt);
  const beforeChild = first.registry.eventCursor;
  const child = (await (await post(conversation + '/tasks', { instruction: 'M2子任务提问', groupId, capabilities: [] })).json()).task;
  const childPath = conversation + '/tasks/' + child.taskId;
  const summary = () => first.service.get(id, child.taskId)!;
  await until(() => summary().status === 'waiting_human', '子任务应挂起等待人类回答');
  for (const [action, input] of Object.entries({
    cancel: {}, commands: { type: 'steer', text: '代次校验' }, resume: { instruction: '代次校验' },
  })) {
    for (const runSeq of [undefined, 0, -1, 1.5, '1']) {
      assert.equal((await post(`${childPath}/${action}`, { ...input, runSeq })).status, 400);
    }
  }
  const earlyResume = await post(childPath + '/resume', { instruction: '提前续跑', runSeq: 1 });
  assert.equal(earlyResume.status, 409);
  assert.equal((await earlyResume.json()).reason, 'task_not_terminal');
  const question = summary().waitingQuestion!;
  assert.deepEqual(question.options, ['同意', '拒绝']);
  const waitingSummary = first.registry.list().find(row => row.id === id)!;
  const waitingToken = `question:1:${question.questionId}`;
  const read = await post(childPath + '/read', { runSeq: 1, token: waitingToken });
  assert.equal(read.status, 200);
  const readTask = (await read.json()).task;
  assert(readTask.userReadAt);
  assert.equal(readTask.unread, false);
  assert.equal(readTask.unreadToken, waitingToken);
  assert.equal(first.registry.list().find(row => row.id === id)?.unreadSubagentCount, waitingSummary.unreadSubagentCount! - 1);
  assert.equal(actions.group({ action: 'seal', groupId }).state, 'sealed');
  const sealed = (await (await fetch(groupPath)).json()).groups.find((item: { groupId: string }) => item.groupId === groupId);
  assert.deepEqual(sealed.members, [
    { taskId: descriptor.taskId, runSeq: 1, status: 'completed', title: descriptor.title },
    { taskId: child.taskId, runSeq: 1, status: 'waiting_human', title: child.title },
  ]);
  assert.equal((await post(conversation + '/tasks', { instruction: '迟到成员', groupId })).status, 409);

  const sent = await post(childPath + '/commands', { type: 'steer', text: 'M2下行指导', runSeq: 1 });
  assert.equal(sent.status, 202);
  const steer = (await sent.json()).command;
  const follow = (actions.send(child.taskId, 'follow_up', 'M2后续消息', 1) as { command: { msgId: string; state: string } }).command;
  assert.equal(steer.state, 'accepted');
  assert.equal(follow.state, 'accepted');
  await until(() => first.service.ledger.commands(child.taskId).filter(command => command.state === 'queued_in_sdk').length === 2,
    '单条 Redis Stream 应唤醒两个 Pi 命令');
  assert.equal(summary().waitingQuestion?.questionId, question.questionId);
  const stream = await redis.xrange(`${prefix}:${policy.queueName}:commands`, '-', '+');
  assert(stream.some(([, fields]) => fields.includes(`task-${child.taskId}-1`)));
  assert(!JSON.stringify(stream).includes('M2下行指导'));
  const streamTtl = await redis.ttl(`${prefix}:${policy.queueName}:commands`);
  assert(streamTtl > 0 && streamTtl <= 3600);
  const dispatcherName = `${prefix}:${policy.queueName}:commands`;
  const dispatcherClients = String(await redis.client('LIST')).split('\n').filter(line =>
    line.split(' ').includes(`name=${dispatcherName}`));
  assert.equal(dispatcherClients.length, 1);
  const dispatcherId = dispatcherClients[0].split(' ')[0].slice(3);
  const recoveredCommand = first.service.ledger.acceptCommand(summary(), 'steer', 'main_agent', 'M2已落盘待补派')!;
  assert.equal(await redis.client('KILL', 'ID', dispatcherId), 1);
  await until(() => first.service.ledger.commands(child.taskId).find(command => command.msgId === recoveredCommand.msgId)?.state === 'queued_in_sdk',
    'Redis 重连应从 SQLite 补派没有 XADD 的命令');
  const childAnswer = childPath + `/questions/${question.questionId}/answer`;
  assert.equal((await post(childPath + '/questions/incorrect/answer', { answer: '同意' })).status, 409);

  let release!: () => void;
  const finalizingGate = new Promise<void>(resolve => { release = resolve; });
  const listArtifacts = artifacts.list.bind(artifacts);
  const stub = t.mock.method(artifacts, 'list', async (scope: { sessionId: string }) => {
    if (scope.sessionId === child.taskId) await finalizingGate;
    return listArtifacts(scope);
  });
  let answerCommand: { msgId: string; type: string; state: string };
  try {
    const answered = await post(childAnswer, { answer: `同意 data:image/png;base64,${encodedImage}` });
    assert.equal(answered.status, 200);
    answerCommand = (await answered.json()).command;
    assert.equal(answerCommand.type, 'ask_human_reply');
    assert.equal(answerCommand.state, 'queued_in_sdk');
    const duplicate = await post(childAnswer, { answer: '迟答' });
    assert.equal(duplicate.status, 409);
    assert.equal((await duplicate.json()).reason, 'question_settled');
    await until(() => summary().status === 'finalizing', '子任务完成后先进入 finalizing');
    const tooLate = await post(childPath + '/commands', { type: 'steer', text: 'M2不应进入下一代', runSeq: 1 });
    assert.equal(tooLate.status, 409);
    assert.equal((await tooLate.json()).reason, 'task_already_finished');
  } finally {
    release();
    stub.mock.restore();
  }

  await until(() => summary().deliveryState === 'reported', '任务组应自动完成一次汇总');
  const batched = first.service.ledger.group(id, groupId)!;
  assert.equal(batched.state, 'batched');
  assert.equal(actions.group({ action: 'seal', groupId }).batchId, batched.batchId);
  assert.equal(first.registry.eventsAfter(0).filter(event => event.event === 'async_task_report_started' && event.batchId === batched.batchId).length, 1);
  assert(first.registry.eventsAfter(0).some(event => event.event === 'async_task_group_updated' && (event.group as { batchId?: string }).batchId === batched.batchId));
  const parentArtifacts = await artifacts.list({ sessionId: id });
  const [markdown, extra] = parentArtifacts.filter(entry => entry.report?.batchId === batched.batchId);
  assert(markdown && !extra);
  assert.equal(markdown.mimeType, 'text/markdown');
  assert.equal((await artifacts.get({ sessionId: id }, markdown))?.data.toString(), '# 汇总内容\n第一份文档');
  const reportEnds = home.eventsAfter(0).filter(event => event.event === 'tool_execution_end' &&
    event.taskId === batched.batchId && event.tool === 'report_deliver_markdown');
  assert.equal(reportEnds.length, 2);
  const cards = reportEnds.flatMap(event => event.details ? [(event.details as { delivery: object }).delivery] : []);
  assert.equal(cards.length, 1);
  assert.deepEqual(cards[0], reportEnds[0].result);
  assert.equal((cards[0] as { artifactId: string }).artifactId, markdown.artifactId);
  assert.deepEqual(reportEnds[1].result, { name: markdown.name, duplicate: true, existingArtifactId: markdown.artifactId });
  assert(!home.eventsAfter(0).some(event => event.taskId === batched.batchId && event.tool === 'artifact_deliver'));
  const listed = (await (await fetch(conversation + '/artifacts')).json()).artifacts;
  assert.equal(listed.filter((entry: { artifactId: string; delivered: boolean }) =>
    entry.artifactId === markdown.artifactId && entry.delivered).length, 1);
  assert(!JSON.stringify(home.eventsAfter(0)).includes('# 汇总内容'));
  const reportWires = bodies.filter(body => JSON.stringify(body.input).includes(batched.batchId!) &&
    toolNames(body).includes('report_deliver_markdown'));
  assert.equal(reportMarkdownCalls, 2);
  assert(reportWires.length >= 1, '汇报请求应声明 Markdown 工具');
  const forbidden = reportWires.flatMap(body => toolNames(body).filter(name =>
    /^(phone_|browser_|computer_bash$|task_(create|send|resume|group|cancel)$)/.test(name)));
  assert.deepEqual(forbidden, []);
  const detailM2 = await (await fetch(childPath + '/detail')).json();
  assert.equal(detailM2.cursor, first.registry.bootstrap().cursor);
  assert.deepEqual(detailM2.commands.map((command: { state: string }) => command.state), ['applied', 'applied', 'applied', 'applied']);
  assert(detailM2.task.unread);
  assert.equal(detailM2.task.waitingQuestion, undefined);
  assert.equal(detailM2.task.unreadToken, `terminal:1:${detailM2.task.finishedAt}`);
  for (const token of [undefined, '', ' ']) {
    assert.equal((await post(childPath + '/read', { runSeq: 1, token })).status, 400);
    assert.equal(summary().userReadAt, undefined);
  }
  const padded = await post(childPath + '/read', { runSeq: 1, token: ` ${detailM2.task.unreadToken}` });
  assert.equal((await padded.json()).task.unread, true);
  const lateRead = await post(childPath + '/read', { runSeq: 1, token: waitingToken });
  assert.equal(lateRead.status, 200);
  assert.equal((await lateRead.json()).task.unread, true);
  assert(detailM2.events.every((event: { sequence: number }, index: number) => event.sequence === index + 1));
  assert(detailM2.events.some((event: { event: string }) => event.event === 'ask_human_answered'));
  assert(detailM2.events.some((event: { event: string }) => event.event === 'assistant_message'));
  assert(detailM2.events.some((event: { event: string; instruction?: string }) =>
    event.event === 'task_started' && event.instruction === 'M2子任务提问'));
  const lines: AsyncTaskEvent[] = (await readFile(join(root, 'events', `${child.taskId}.jsonl`), 'utf8'))
    .trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(lines, detailM2.events);
  const sse = await fetch(`${first.base}/api/events?after=${beforeChild}`, { signal: AbortSignal.timeout(5000) });
  const reader = sse.body!.pipeThrough(new TextDecoderStream()).getReader();
  const streamed: AsyncTaskEvent[] = [];
  let buffer = '';
  try {
    while (!streamed.some(entry => entry.event === 'task_completed')) {
      const { value, done } = await reader.read();
      assert(!done, 'SSE 应发送子任务完成事件');
      buffer += value;
      const frames = buffer.split('\n\n');
      buffer = frames.pop()!;
      for (const frame of frames) {
        const data = frame.split('\n').find(line => line.startsWith('data: '));
        if (!data) continue;
        const entry = JSON.parse(data.slice(6));
        if (entry.event === 'async_task_event' && entry.taskId === child.taskId) streamed.push(entry.taskEvent);
      }
    }
  } finally {
    await reader.cancel();
  }
  assert.deepEqual(streamed, lines);
  for (const events of [lines, streamed]) {
    const toolStart = events.find(event => event.event === 'tool_execution_start');
    assert(toolStart);
    assert.deepEqual(toolStart.args, { question: '子任务需要选择 [图片]', options: ['同意', '拒绝'] });
    const toolEnd = events.find(event => event.event === 'tool_execution_end');
    assert(toolEnd);
    assert.equal(toolEnd.result, '用户回答：同意 [图片]');
    assert.equal(toolEnd.isError, false);
    assert(events.some(event => event.thinking === '需要用户确认 [REDACTED] [长编码数据]'));
    assert(events.some(event => event.event === 'task_completed' && event.summary === '子任务已处理'));
    const deltaText = events.filter(event => event.event === 'assistant_delta').map(event => event.delta).join('');
    assert.equal(deltaText, `进度 ${'正常文本 '.repeat(56)}[REDACTED] 数据 [长编码数据] 完成`);
    assert(!JSON.stringify(events).includes('local-test-'));
    assert(!JSON.stringify(events).includes(encodedImage.slice(0, 256)));
  }
  for (const { msgId } of [steer, follow]) {
    const states = first.registry.eventsAfter(0).flatMap(event => {
      const command = event.command as { msgId: string; state: string } | undefined;
      return command && command.msgId === msgId ? [command.state] : [];
    });
    assert.deepEqual(states, ['accepted', 'queued_in_sdk', 'applied']);
  }
  assert(first.registry.eventsAfter(0).some(event => event.event === 'async_task_event' && event.taskId === child.taskId));
  const afterFinish = await post(childPath + '/commands', { type: 'follow_up', text: '结束后的命令', runSeq: 1 });
  assert.equal(afterFinish.status, 409);
  assert.equal((await afterFinish.json()).reason, 'task_already_finished');
  const resumeBody = { instruction: 'M2显式续跑', capabilities: [], runSeq: 1 };
  const attempts = await Promise.all([post(childPath + '/resume', resumeBody), post(childPath + '/resume', resumeBody)]);
  assert.deepEqual(attempts.map(response => response.status).sort(), [200, 409]);
  const resumed = attempts.find(response => response.status === 200)!;
  assert.equal((await attempts.find(response => response.status === 409)!.json()).task.runSeq, 2);
  const resumedTask = (await resumed.json()).task;
  assert.equal(resumedTask.runSeq, 2);
  assert.equal(resumedTask.userReadAt, undefined);
  try {
    await until(() => summary().runSeq === 2 && summary().status === 'running', '第二代应处于执行中');
    const lateCommand = await post(childPath + '/commands', { type: 'steer', text: 'M2旧代迟到命令', runSeq: 1 });
    assert.equal(lateCommand.status, 409);
    const rejected = await lateCommand.json();
    assert.equal(rejected.reason, 'run_seq_mismatch');
    assert.equal(rejected.task.runSeq, 2);
    assert.equal(rejected.task.status, 'running');
    const lateCancel = await post(childPath + '/cancel', { runSeq: 1 });
    assert.equal(lateCancel.status, 409);
    assert.equal((await lateCancel.json()).outcome, 'run_seq_mismatch');
    const lateResume = await post(childPath + '/resume', { instruction: 'M2旧代迟到续跑', runSeq: 1 });
    assert.equal(lateResume.status, 409);
    assert.equal((await lateResume.json()).reason, 'run_seq_mismatch');
    assert.equal(actions.cancel(child.taskId, 1).outcome, 'run_seq_mismatch');
    assert.equal((actions.send(child.taskId, 'steer', 'M2工具迟到命令', 1) as { reason: string }).reason, 'run_seq_mismatch');
    assert.equal((actions.resume(child.taskId, 'M2工具迟到续跑', 1) as { reason: string }).reason, 'run_seq_mismatch');
    assert.equal(summary().cancelRequested, false);
    assert.equal(summary().runSeq, 2);
  } finally {
    releaseResume();
  }
  await until(() => summary().deliveryState === 'reported', '新代次沿原 Pi 会话继续运行');
  const duplicateResume = await post(childPath + '/resume', { instruction: 'M2同源续跑', runSeq: 1 });
  assert.equal(duplicateResume.status, 409);
  assert.equal((await duplicateResume.json()).task.runSeq, 2);
  assert.equal(first.service.ledger.get({ taskId: child.taskId, runSeq: 3 }), undefined);
  assert.deepEqual(first.service.ledger.group(id, groupId)!.members, batched.members);
  const childPi = await readFile(join(root, 'sessions', `${child.taskId}.jsonl`), 'utf8');
  assert(childPi.includes('M2显式续跑') && childPi.includes('M2子任务提问') && childPi.includes(steer.msgId) && childPi.includes(follow.msgId));
  assert(!childPi.includes('M2不应进入下一代'));
  assert(childPi.split('\n').filter(Boolean).map(line => JSON.parse(line)).some(entry =>
    entry.type === 'message' && entry.message.role === 'toolResult' && entry.message.details?.msgId === answerCommand.msgId));
  assert(bodies.some(body => {
    const input = JSON.stringify(body.input);
    return input.includes('M2显式续跑') && input.includes('M2子任务提问') && input.includes('M2下行指导');
  }));
  assert.equal(first.service.ledger.commands(child.taskId, 2).length, 0);
  const childEventsPath = join(root, 'events', `${child.taskId}.jsonl`);
  const dropFirstCompletion = async (partial = '') => {
    const events = (await readFile(childEventsPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as AsyncTaskEvent);
    const remaining = events.filter(event => event.runSeq !== 1 || event.event !== 'task_completed');
    await writeFile(childEventsPath, remaining.map(event => JSON.stringify(event)).join('\n') + '\n' + partial);
  };
  const checkHistory = (events: AsyncTaskEvent[]) => {
    const completed = events.filter(event => event.event === 'task_completed').sort((a, b) => a.runSeq - b.runSeq);
    assert.deepEqual(completed.map(event => [event.runSeq, event.summary]), [[1, '子任务已处理'], [2, '子任务已处理']]);
    assert(events.every((entry, i) => i === 0 || entry.sequence > events[i - 1].sequence));
  };
  await dropFirstCompletion();
  const repaired = (await (await fetch(childPath + '/detail')).json()).events;
  checkHistory(repaired);
  assert.deepEqual((await (await fetch(childPath + '/detail')).json()).events, repaired);
  await dropFirstCompletion('{"event":"task_completed"');

  const tail = (await (await post(conversation + '/tasks', { instruction: 'M2最后一次补派', capabilities: [] })).json()).task;
  await until(() => first.service.get(id, tail.taskId)?.deliveryState === 'reported', '收尾边界必须清空已受理命令');
  assert.equal(first.service.ledger.commands(tail.taskId)[0].state, 'applied');
  assert(bodies.some(body => JSON.stringify(body.input).includes('M2收尾时已受理')), '收尾命令必须进入原代次模型上下文');

  const earlyExit = (await (await post(conversation + '/tasks', { instruction: 'M2收到回答后提前退出', capabilities: [] })).json()).task;
  const earlyPath = conversation + '/tasks/' + earlyExit.taskId;
  const earlyRun = () => first.service.get(id, earlyExit.taskId)!;
  await until(() => earlyRun().status === 'waiting_human', '提前退出用例应先挂起问题');
  const earlyAnswer = await post(earlyPath + `/questions/${earlyRun().waitingQuestion!.questionId}/answer`, { answer: '已选择' });
  assert.equal(earlyAnswer.status, 200);
  assert.equal((await earlyAnswer.json()).command.state, 'queued_in_sdk');
  await until(() => earlyRun().status === 'failed', '提前退出后应标为失败');
  const [lost] = first.service.ledger.commands(earlyExit.taskId);
  assert.equal(lost.state, 'unapplied');
  assert(!first.service.detail(id, earlyExit.taskId)!.events.some(event => event.event === 'command_applied'));

  type PiEntry = { type: string; content?: string };
  const persistence = SessionManager.prototype as unknown as { _persist(entry: PiEntry): void };
  const persist = persistence._persist;
  let writeFailed = false;
  const diskFault = t.mock.method(persistence, '_persist', function (this: SessionManager, entry: PiEntry) {
    if (entry.type === 'custom_message' && entry.content === 'M2写失败指令') {
      assert(this.getBranch().some(item => item.type === 'custom_message' && item.content === entry.content));
      writeFailed = true;
      throw Object.assign(new Error('模拟 Pi 持久化 EIO'), { code: 'EIO' });
    }
    persist.call(this, entry);
  });
  try {
    const fault = (await (await post(conversation + '/tasks', { instruction: 'M2盘故障', capabilities: [] })).json()).task;
    await until(() => first.service.get(id, fault.taskId)?.status === 'failed', '写盘失败应结束任务');
    assert(writeFailed);
    const [command] = first.service.ledger.commands(fault.taskId);
    assert.equal(command.state, 'unapplied');
    const pi = await readFile(join(root, 'sessions', `${fault.taskId}.jsonl`), 'utf8');
    assert(pi.includes('M2盘故障') && !pi.includes(command.msgId));
    assert(!first.service.detail(id, fault.taskId)!.events.some(event => event.event === 'command_applied'));
  } finally {
    diskFault.mock.restore();
  }

  const cancelledChild = (await (await post(conversation + '/tasks', { instruction: 'M2子任务取消提问', capabilities: [] })).json()).task;
  const cancelledPath = conversation + '/tasks/' + cancelledChild.taskId;
  const cancelling = () => first.service.get(id, cancelledChild.taskId)!;
  await until(() => cancelling().status === 'waiting_human', '取消用例应先挂起问题');
  const cancelledQuestion = cancelling().waitingQuestion!.questionId;
  const discarded = await post(cancelledPath + '/commands', { type: 'follow_up', text: 'M2待丢弃', runSeq: 1 });
  assert.equal(discarded.status, 202);
  await until(() => first.service.ledger.commands(cancelledChild.taskId)[0]?.state === 'queued_in_sdk', '取消前命令已入 Pi 队列');
  assert.equal((await post(cancelledPath + '/cancel', { runSeq: 1 })).status, 200);
  const lostAnswer = await post(cancelledPath + `/questions/${cancelledQuestion}/answer`, { answer: '迟到' });
  assert.equal(lostAnswer.status, 409);
  assert.equal((await lostAnswer.json()).reason, 'question_settled');
  await until(() => cancelling().status === 'cancelled', '取消应终结子任务');
  const [unapplied] = first.service.ledger.commands(cancelledChild.taskId);
  assert.equal(unapplied.state, 'unapplied');
  assert.equal(unapplied.unappliedReason, 'cancelled');
  assert.equal((await post(cancelledPath + '/resume', { instruction: 'M2取消后续跑', runSeq: 1 })).status, 200);
  await until(() => cancelling().deliveryState === 'reported', '取消后的续跑应完成');
  const cancelledPi = await readFile(join(root, 'sessions', `${cancelledChild.taskId}.jsonl`), 'utf8');
  assert(!cancelledPi.includes(unapplied.msgId) && cancelledPi.includes('M2取消后续跑'));

  serviceForFixture = undefined;
  await closeCurrent!();
  closeCurrent = undefined;

  const ledger = new TaskLedger(policy.sqlitePath);
  const store = ConversationStore.load(join(rootOfConversations, id));
  const originLeafId = store.metadata.leafId ?? null;
  const input = { title: '恢复后任务', instruction: '恢复执行', model: modelId, capabilities: [], originLeafId };
  const createBeforeCrash = (queued = true) => {
    const run = ledger.create(id, input);
    assert(ledger.confirmAnchor(run, originLeafId));
    if (queued) assert(ledger.markQueued(run));
    return run;
  };
  const enqueuedBeforeCrash = createBeforeCrash();
  const missingJob = createBeforeCrash(false);
  const acceptedBeforeCrash = ledger.acceptCommand(missingJob, 'steer', 'main_agent', 'M2启动补派')!;
  const finishedBeforeCrash = createBeforeCrash();
  ledger.claim(finishedBeforeCrash, 'old-core');
  ledger.beginFinalizing(finishedBeforeCrash, 'old-core', { status: 'completed', summary: '补投递汇报' });
  ledger.finishFinalizing(finishedBeforeCrash, []);
  const finalizingBeforeCrash = createBeforeCrash();
  ledger.claim(finalizingBeforeCrash, 'old-core');
  ledger.beginFinalizing(finalizingBeforeCrash, 'old-core', { status: 'completed', summary: '收尾恢复' });
  const finalizingSession = SessionManager.open(join(root, 'sessions', `${finalizingBeforeCrash.taskId}.jsonl`));
  finalizingSession.appendMessage({ role: 'user', content: '收尾恢复', timestamp: Date.now() });
  finalizingSession.appendMessage({ role: 'assistant', stopReason: 'stop', timestamp: Date.now(),
    content: [{ type: 'text', text: '收尾恢复' }], api: 'openai-responses', provider: 'test', model: modelId,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  const partialArtifact = await artifacts.put({ sessionId: finalizingBeforeCrash.taskId }, 'recovered.txt',
    Buffer.from('recovered'), { environment: 'host' });
  const nextArtifact = await artifacts.put({ sessionId: finalizingBeforeCrash.taskId }, 'next.txt',
    Buffer.from('next'), { environment: 'host' });
  // 模拟旧进程写完首个 manifest grant 后退出，账本仍停在 finalizing。
  await artifacts.grant(finalizingBeforeCrash.taskId, partialArtifact.artifactId, id);
  assert(ledger.setDeliveryState(String(initialReport.batchId), 'reported', 'injecting'));
  ledger.close();
  const queue = new Queue(policy.queueName, { prefix, connection });
  try {
    const { taskId, runSeq, jobId } = enqueuedBeforeCrash;
    await queue.add('run', { taskId, runSeq }, { attempts: 1, jobId });
  } finally { await queue.close(); }

  const reopened = await open(false);
  const restoredEvents = (await readFile(childEventsPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  checkHistory(restoredEvents);
  const recoveryDetail = await (await fetch(`${reopened.base}/api/conversations/${id}/tasks/${finishedBeforeCrash.taskId}/detail`)).json();
  assert.deepEqual(recoveryDetail.events.map((event: AsyncTaskEvent) => [event.event, event.runSeq, event.summary]),
    [['task_completed', 1, '补投递汇报']]);
  const outputUrl = (artifactId: string) => `${reopened.base}/api/conversations/${id}/artifacts/${artifactId}/content`;
  assert.equal((await fetch(outputUrl(partialArtifact.artifactId))).status, 404);
  assert.equal((await fetch(outputUrl(nextArtifact.artifactId))).status, 404);
  assert.equal(await artifacts.get({ sessionId: id }, { artifactId: partialArtifact.artifactId }), undefined);
  assert.equal(reopened.service.get(id, stopped.task.taskId)?.deliveryState, 'paused_by_user');
  assert.equal(reopened.service.get(id, failed.task.taskId)?.deliveryState, 'report_failed');
  await reopened.registry.startSubagents();
  const recoverIds = [enqueuedBeforeCrash.taskId, missingJob.taskId, finishedBeforeCrash.taskId, finalizingBeforeCrash.taskId];
  await until(() => recoverIds.every(taskId => reopened.service.get(id, taskId)?.deliveryState === 'reported'),
    '启动扫描必须结算旧代次并补投已结算批次');
  for (const key of [enqueuedBeforeCrash, missingJob]) {
    assert.equal(reopened.service.ledger.get(key).status, 'interrupted');
    assert(!executions.includes(key.taskId));
  }
  assert(!executions.includes(finishedBeforeCrash.taskId));
  assert.equal(reopened.service.ledger.commands(missingJob.taskId)[0].msgId, acceptedBeforeCrash.msgId);
  assert.equal(reopened.service.ledger.commands(missingJob.taskId)[0].state, 'unapplied');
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
  const cancel = await (await post(restoredConversation + '/tasks/' + key.taskId + '/cancel', { runSeq: key.runSeq })).json();
  assert.equal(cancel.task.cancelRequested, true);
  assert.equal(cancel.task.status, 'running');
  assert(reopened.registry.eventsAfter(0).some(event => event.event === 'async_task_updated' &&
    (event.task as { version: number; taskId: string; cancelRequested: boolean }).taskId === key.taskId &&
    (event.task as { version: number; cancelRequested: boolean }).cancelRequested &&
    (event.task as { version: number }).version === cancel.task.version));
  await until(() => reopened.service.get(id, key.taskId)?.deliveryState === 'reported', '取消后应完成收尾与汇报');
  const inFlightReport = await (await post(restoredConversation + '/tasks', { instruction: '归档竞态回归', capabilities: [] })).json();
  await until(() => reportEntered, '自动汇报应进入模型并等待响应');
  const archiveConflict = await post(restoredConversation + '/archive', {});
  assert.equal(archiveConflict.status, 409);
  assert.match((await archiveConflict.json()).message, /汇报/);
  releaseReport();
  await until(() => reopened.service.get(id, inFlightReport.task.taskId)?.deliveryState === 'reported' &&
    !reopened.registry.get(id)!.busy, '自动汇报正常结束后应释放归档边界');
  const late = await (await post(restoredConversation + '/tasks', { instruction: '归档时等待回答', capabilities: [] })).json();
  const lateRun = () => reopened.service.get(id, late.task.taskId)!;
  await until(() => lateRun().status === 'waiting_human', '待归档任务应先挂起问题');
  const latePath = restoredConversation + '/tasks/' + late.task.taskId;
  const questionId = lateRun().waitingQuestion!.questionId;
  const archive = await post(restoredConversation + '/archive', {});
  assert.equal(archive.status, 200);
  assert.equal((await archive.json()).conversation.archived, true);
  const archivedReports = reportRequests;
  assert.equal((await post(restoredConversation + '/tasks', { instruction: '不能派发' })).status, 409);
  const archivedChatError = { message: '会话已归档，取消归档后可发送指令或回答提问。' };
  const archivedCommand = await post(latePath + '/commands', { type: 'steer', text: '归档后禁止发送', runSeq: 1 });
  assert.equal(archivedCommand.status, 409);
  assert.deepEqual(await archivedCommand.json(), archivedChatError);
  const archivedAnswer = await post(latePath + `/questions/${encodeURIComponent(questionId)}/answer`, { answer: '归档后禁止回答' });
  assert.equal(archivedAnswer.status, 409);
  assert.deepEqual(await archivedAnswer.json(), archivedChatError);
  assert.deepEqual(reopened.service.ledger.commands(late.task.taskId), []);
  assert.equal(lateRun().waitingQuestion?.questionId, questionId);
  assert.equal((await post(latePath + '/cancel', { runSeq: 1 })).status, 200);
  await until(() => reopened.service.get(id, late.task.taskId)?.deliveryState === 'deferred_archived', '归档中的子任务应延迟投递');
  const batchId = reopened.service.get(id, late.task.taskId)!.deliveryBatchId;
  const importPath = restoredConversation + '/deliveries/' + batchId + '/import';
  assert.equal((await post(importPath, {})).status, 409);
  const unarchiveResponse = await post(restoredConversation + '/unarchive', {});
  assert.equal(unarchiveResponse.status, 200);
  const unarchive = await unarchiveResponse.json();
  const unarchivedSnapshot = await (await fetch(restoredConversation)).json();
  assert.equal(unarchive.cursor, unarchivedSnapshot.cursor);
  assert.equal(reopened.registry.eventsAfter(unarchive.cursor - 1)[0]?.event, 'conversation_updated');
  assert.equal(unarchive.conversation.archived, false);
  assert.equal(unarchive.conversation.deferredReportCount, 1);
  assert.deepEqual(unarchive.deferredBatches.map(({ batchId, reason }: { batchId: string; reason: string }) => [batchId, reason]),
    [[batchId, 'deferred_archived']]);
  await reopened.service.reconcile();
  await setTimeout(2 * policy.reportCoalesceMs);
  assert.equal(reportRequests, archivedReports);
  assert.equal((await post(restoredConversation + '/deliveries/missing/import', {})).status, 404);
  const importResponse = await post(importPath, {});
  assert.equal(importResponse.status, 200);
  const [deferredEvent] = reopened.registry.eventsAfter(unarchive.cursor).filter(event =>
    event.conversationId === id && event.event === 'deferred_batches_updated');
  assert(deferredEvent);
  assert.deepEqual(await importResponse.json(), {
    cursor: deferredEvent.cursor, batchId, accepted: true, deferredBatches: [], deferredReportCount: 0,
  });
  await until(() => reopened.service.get(id, late.task.taskId)?.deliveryState === 'reported', '导入后应触发受限汇总');
  assert.equal(reportRequests, archivedReports + 1);
  assert.equal((await post(importPath, {})).status, 409);

  const original = await (await post(restoredConversation + '/messages', { prompt: 'M3 最初分支' })).json();
  const restored = reopened.registry.get(id)!;
  await until(() => !restored.busy, '主会话应持久化原分支节点');
  const branchGroup = reopened.registry.asyncTaskActions(id)!.group({ action: 'open', title: '跨分叉' });
  const old = (await (await post(restoredConversation + '/tasks', { instruction: '运行中取消', capabilities: [] })).json()).task;
  const oldGroupMember = (await (await post(restoredConversation + '/tasks', {
    groupId: branchGroup.groupId, instruction: '旧分支成员', capabilities: [],
  })).json()).task;
  const anchor = reopened.service.get(id, old.taskId)!.deliveryAnchorLeafId;
  assert(anchor);
  await until(() => reopened.service.get(id, old.taskId)?.status === 'running', '旧分支任务应处于执行中');
  assert.equal((await post(restoredConversation + '/messages/' + original.taskId + '/regenerate',
    { prompt: 'M3 替换分支' })).status, 202);
  await until(() => !restored.busy, '主会话应持久化新分支节点');
  const newAnchor = restored.persistedLeafId();
  assert(newAnchor && newAnchor !== anchor);
  const newGroupMember = (await (await post(restoredConversation + '/tasks', {
    groupId: branchGroup.groupId, instruction: '新分支成员', capabilities: [],
  })).json()).task;
  const reportBeforeBranch = reportRequests;
  await post(restoredConversation + '/tasks/' + old.taskId + '/cancel', { runSeq: 1 });
  await until(() => reopened.service.get(id, old.taskId)?.deliveryState === 'orphaned_branch', '旧分支结果应标为孤立');
  const orphan = reopened.service.get(id, old.taskId)!;
  assert.equal(reopened.service.summary(orphan).branchEligible, false);
  assert(orphan.deliveryBatchId);
  const crossSealed = reopened.registry.asyncTaskActions(id)!.group({ action: 'seal', groupId: branchGroup.groupId });
  assert.equal(crossSealed.crossBranch, true);
  await until(() => reopened.service.ledger.group(id, branchGroup.groupId).deliveryState === 'cross_branch', '跨分叉任务组应生成延迟批次');
  const grouped = reopened.service.ledger.group(id, branchGroup.groupId);
  assert.deepEqual(reopened.registry.deferredBatches(id).find(batch => batch.batchId === grouped.batchId)?.taskIds,
    [oldGroupMember.taskId, newGroupMember.taskId]);
  assert.equal(reportRequests, reportBeforeBranch);
  assert.equal((await post(restoredConversation + '/tasks/' + old.taskId + '/resume',
    { instruction: '在新分支续跑', runSeq: 1 })).status, 200);
  assert.equal(reopened.service.get(id, old.taskId)!.deliveryAnchorLeafId, newAnchor);
  assert.equal(reopened.service.get(id, old.taskId)!.originLeafId, anchor);
  assert.equal(reopened.service.ledger.get(old).deliveryAnchorLeafId, anchor);
  await until(() => reopened.service.get(id, old.taskId)?.deliveryState === 'reported', '续跑应汇报到新分支');
  assert.equal(reopened.service.ledger.get(old).deliveryState, 'orphaned_branch');
  const importGroup = await post(restoredConversation + '/deliveries/' + grouped.batchId + '/import', {});
  assert.equal(importGroup.status, 200);
  const imported = await importGroup.json();
  assert.equal(imported.batchId, grouped.batchId);
  assert.equal(imported.accepted, true);
  assert.equal(imported.deferredReportCount, imported.deferredBatches.length);
  assert.deepEqual(imported.deferredBatches, reopened.registry.deferredBatches(id));
  assert(imported.deferredBatches.some((batch: { batchId: string }) => batch.batchId === orphan.deliveryBatchId));
  await until(() => reopened.service.ledger.group(id, branchGroup.groupId).deliveryState === 'reported', '手动导入跨分叉批次应汇报');
  assert(reopened.registry.eventsAfter(0).some(event => event.event === 'deferred_batches_updated'));

  assert.equal((await post(restoredConversation + '/messages', { prompt: 'M4 主会话派发' })).status, 202);
  await until(() => !restored.busy, '主会话派发轮次应结束');
  assert(reopened.service.list(id).some(run => run.title === 'M4 工具派发'),
    JSON.stringify(restored.eventsAfter(0).filter(event => event.event === 'tool_execution_end').at(-1)));
  await until(() => reopened.service.list(id).some(run => run.title === 'M4 工具派发' && run.deliveryState === 'reported'),
    '主会话派发工具需确认锚点并运行');
  toolDispatchedTaskId = reopened.service.list(id).find(run => run.title === 'M4 工具派发')!.taskId;
  assert.equal((await post(restoredConversation + '/messages', { prompt: 'M4 主会话续跑' })).status, 202);
  await until(() => {
    const run = reopened.service.get(id, toolDispatchedTaskId!);
    return run?.runSeq === 2 && run.deliveryState === 'reported';
  }, '主会话续跑工具需为新代次确认锚点');
  const mainEntries = ConversationStore.load(join(rootOfConversations, id)).piSessionManager().getEntries();
  const anchorsByRun = mainEntries.flatMap((entry, index) => {
    if (entry.type !== 'custom' || entry.customType !== taskAnchorType) return [];
    const key = entry.data as { taskId: string; runSeq: number };
    if (key.taskId !== toolDispatchedTaskId) return [];
    const run = reopened.service.ledger.get(key);
    assert.equal(run.deliveryAnchorLeafId, entry.id);
    assert(mainEntries.slice(index + 1).some(item => item.type === 'message' && item.message.role === 'toolResult' &&
      item.message.toolName === (key.runSeq === 1 ? 'task_create' : 'task_resume')));
    return [key.runSeq];
  });
  assert.deepEqual(anchorsByRun, [1, 2]);

  const shutdown = await fetch(reopened.base + '/api/shutdown', { method: 'POST' });
  assert.equal(shutdown.status, 200);
  assert.deepEqual(await shutdown.json(), { ok: true });
  await until(() => !reopened.server.listening, '停机响应完成后应自动关闭 HTTP 监听');
  await closeCurrent!();
  closeCurrent = undefined;
});

test('等待配额、领取顺序、接管截止和远端隔离贯穿 Worker', { timeout: 20000 }, async t => {
  loadEnvFile(new URL('../.env', import.meta.url));
  const url = loadRedisUrl();
  const root = await mkdtemp(join(tmpdir(), 'orbit-m3-quota-'));
  const prefix = `orbit-test-${randomUUID()}`;
  const policy = { ...harnessConfig.subagent, sqlitePath: join(root, 'ledger.sqlite'),
    maxActiveRunning: 1, maxWaitingTasks: 1, askHumanTimeoutMs: 1000, takeoverTimeoutMs: 150,
    fenceSafetyMarginMs: 20, reconcileIntervalMs: 60000 };
  const execution: string[] = [];
  let done!: () => void;
  const block = new Promise<void>(resolve => { done = resolve; });
  let released = false;
  const service = new SubagentService({
    policy, prefix, connection: { url }, artifacts: new ArtifactStore(join(root, 'artifacts')),
    remoteChecks: {
      phone: async (_, reset) => {
        if (!reset) return false;
        released = true;
        return true;
      },
    },
    async execute(task, signal, _progress, _dispose, interaction) {
      execution.push(task.instruction);
      if (task.instruction.startsWith('ask')) {
        const answer = await interaction.askHuman({ toolCallId: 'ask', question: task.instruction }, signal);
        execution.push(answer.answer);
      } else if (task.instruction === 'block') {
        await block;
        await interaction.runExclusive('browser', signal, async () => {
          assert(service.arbiter.snapshot().every(state => state.owner?.id === task.taskId));
          execution.push('exclusive upgrade');
        });
      } else if (task.instruction === 'cancel remote') {
        await interaction.runExclusive('phone', signal, async () => {
          const settle = service.arbiter.beginRequest('phone', Date.now() + 5000, { signal });
          try {
            await new Promise<void>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
          } finally { settle(false); }
        });
      } else if (task.instruction === 'resources') {
        await interaction.runExclusive('browser', signal, async () => {
          assert(service.arbiter.snapshot().every(state => state.owner?.id === task.taskId));
        });
      }
      return 'done';
    },
  });
  const ui = { host: '127.0.0.1', port: 0, browserApplication: '', phoneAddress: 'http://127.0.0.1:8765',
    phoneDevicePort: 8765, phoneRequestTimeoutMs: 1000, eventRetention: 200, observationRetention: 2, heartbeatMs: 1000,
    maxRequestBytes: 10000 };
  const registry = new SessionRegistry({ ...ui, root: join(root, 'conversations'), model: 'test', subagents: service,
    async prepareAgent() { throw new Error('归档会话不应启动汇报 turn'); },
  });
  const parent = registry.list()[0].id;
  registry.setArchived(parent, true);
  const app = createWorkspaceServer(registry, ui, { libraryRoot: join(root, 'library') });
  t.after(async () => {
    done();
    await app.close();
    const redis = new Redis(url, { maxRetriesPerRequest: 0, connectTimeout: 3000 });
    try {
      const keys = await redis.keys(`${prefix}:*`);
      if (keys.length) await redis.del(...keys);
    } finally { redis.disconnect(); await rm(root, { recursive: true, force: true }); }
  });
  await registry.startSubagents();
  app.server.listen(0, ui.host);
  await once(app.server, 'listening');
  const address = app.server.address();
  assert(address && typeof address !== 'string');
  const api = `http://${ui.host}:${address.port}/api/environments`;
  const create = (instruction: string) => service.create(parent, {
    title: instruction, instruction, model: 'test', capabilities: ['browser', 'phone'], originLeafId: null,
  });
  const run = ({ taskId }: { taskId: string }) => service.get(parent, taskId)!;
  const question = create('ask first');
  await until(() => !!run(question).waitingQuestion, '首个问题应挂起');
  assert(run(question).waitDeadlineAt);
  const overflow = create('ask excess');
  await until(() => run(overflow).status === 'interrupted', '等待池已满应立刻中断');
  assert.equal(run(overflow).error, 'waiting_capacity_exceeded');
  const active = create('block');
  await until(() => execution.includes('block'), '挂起任务应归还活跃令牌');
  const asked = run(question).waitingQuestion!;
  assert.equal(service.answer(parent, question.taskId, asked.questionId, 'answer')?.accepted, true);
  assert.equal(run(question).waitDeadlineAt, undefined);
  assert.equal(run(question).status, 'waiting_human');
  const queued = create('later');
  await setTimeout(policy.askHumanTimeoutMs + 20);
  assert.equal(run(question).status, 'waiting_human');
  assert.equal(run(queued).status, 'queued');
  done();
  await until(() => run(queued).status === 'completed' && run(question).status === 'completed', '批准的回答应先于后来者恢复');
  assert.equal(run(active).status, 'completed');
  assert(execution.includes('exclusive upgrade'));
  assert(execution.indexOf('exclusive upgrade') < execution.indexOf('answer'));
  assert(execution.indexOf('answer') < execution.indexOf('later'));
  const timedOut = create('ask timeout');
  await until(() => run(timedOut).status === 'interrupted', '问题超过截止时间应中断');
  assert.equal(run(timedOut).error, 'wait_timeout');

  const user = await service.arbiter.acquire({ kind: 'user_takeover', id: 'parent' }, ['phone']);
  const takeover = create('resources');
  await until(() => run(takeover).status === 'waiting_takeover', '有人工租约时联合请求应挂起');
  assert(run(takeover).waitDeadlineAt);
  assert.equal(service.arbiter.snapshot()[1].owner, undefined);
  await until(() => run(takeover).status === 'interrupted', '人工接管超过截止时间应中断');
  assert.equal(run(takeover).error, 'wait_timeout');
  user.release();

  const cancelled = create('cancel remote');
  await until(() => service.ledger.requests().length > 0, '远端请求应在发送前登记');
  assert.equal(service.cancel(parent, cancelled.taskId, 1)?.outcome, 'cancel_requested');
  await until(() => run(cancelled).status === 'cancelled', '取消应结束执行');
  assert.equal(service.arbiter.snapshot()[0].fenced, true);
  const waiting = create('resources');
  await until(() => run(waiting).status === 'waiting_resource', '封锁应拦截新请求');
  assert.equal(run(waiting).waitingResource?.fenced, true);
  assert(run(waiting).waitingResource?.fencedUntil);
  assert.equal(service.arbiter.snapshot()[1].owner, undefined);
  const arbitration = await (await fetch(api + '/arbitration')).json();
  const bootstrap = await (await fetch(api.replace(/environments$/, 'bootstrap'))).json();
  assert.equal(arbitration.cursor, bootstrap.cursor);
  assert.deepEqual(arbitration.resources, bootstrap.resourceFences);
  assert.equal(arbitration.resources.find((state: { resource: string }) => state.resource === 'phone').fenced, true);
  const reset = await fetch(api + '/phone/reset-fence', { method: 'POST' });
  assert.equal(reset.status, 200);
  const resetSnapshot = await reset.json();
  assert.equal(resetSnapshot.resource.fenced, false);
  assert.deepEqual(resetSnapshot.resource, resetSnapshot.resources.find((state: { resource: string }) => state.resource === 'phone'));
  assert(resetSnapshot.cursor > arbitration.cursor);
  assert.deepEqual(resetSnapshot.resources, registry.eventsAfter(0).find(event => event.cursor === resetSnapshot.cursor)?.resources ??
    registry.eventsAfter(0).findLast(event => event.cursor <= resetSnapshot.cursor && event.event === 'resource_arbitration_updated')?.resources);
  assert(released);
  assert(registry.eventsAfter(0).some(event => event.event === 'resource_arbitration_updated' &&
    (event.resources as { fenced: boolean }[]).some(state => state.fenced)));
  await until(() => run(waiting).status === 'completed', '复检通过后应同时授予两个资源');
  assert.equal(run(waiting).waitingResource, undefined);
});

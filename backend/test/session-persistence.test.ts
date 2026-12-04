import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { SessionRegistry } from '../src/workspace/session-registry.js';
import { ConversationStore } from '../src/workspace/conversation-store.js';
import { createOrbitSession } from '../src/agent/create-session.js';
import { reportHistory } from '../src/subagent/report.js';
import { echoTool } from './echo-tool.js';

async function upstream() {
  const bodies: any[] = [];
  const server = createServer((request, response) => {
    let text = ''; request.on('data', bytes => { text += bytes; });
    request.on('end', () => {
      bodies.push(JSON.parse(text));
      const item = { type: 'message', id: `msg_${bodies.length}`, role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: `答复-${bodies.length}`, annotations: [] }] };
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.end([
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { id: `resp_${bodies.length}`, status: 'completed', output: [item] } },
      ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
    });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert(address && typeof address !== 'string');
  return { server, bodies, url: `http://127.0.0.1:${address.port}/v1` };
}

function settled(registry: SessionRegistry, id: string) {
  return new Promise<void>(resolve => {
    const unsubscribe = registry.subscribe(event => {
      if (event.conversationId === id && event.event === 'workspace_state' && event.busy === false) {
        unsubscribe(); resolve();
      }
    });
  });
}

test('持久化会话跨重启恢复独立 Pi 上下文，重生成后继续沿活动分支', { timeout: 15000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-sessions-'));
  const model = await upstream();
  const makeRegistry = () => new SessionRegistry({ root, model: 'gpt-6-luna', eventRetention: 1000, observationRetention: 2,
    prepareAgent: (_workspace, _signal, _modelId, write, sessionManager) => createOrbitSession({
      apiKey: 'local-test-key', baseUrl: model.url, modelId: 'gpt-6-luna',
    }, [echoTool], { sessionManager, onDiagnostic: write }) });
  let registry = makeRegistry();
  t.after(async () => {
    await registry.close();
    model.server.closeAllConnections(); await new Promise<void>(resolve => model.server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });
  const a = registry.list()[0].id;
  let done = settled(registry, a); const firstTask = registry.submit(a, '第一轮原文')!; await done;
  const b = registry.create().workspace.summary().id;
  done = settled(registry, b); registry.submit(b, 'B 会话独立口令'); await done;
  const sessionA = registry.get(a)!.state().sessionId;
  await registry.close();

  registry = makeRegistry();
  assert.deepEqual(new Set(registry.list().map(item => item.title)), new Set(['第一轮原文', 'B 会话独立口令']));
  assert.equal(registry.snapshot(a)!.events.filter(event => event.event === 'user_message').length, 1);
  assert((registry.get(a) as unknown as { checkpoints: Map<string, string> }).checkpoints.has(firstTask), '重启后应重建原任务 checkpoint');
  done = settled(registry, a); registry.regenerate(a, firstTask, '第一轮修改后'); await done;
  await registry.close();

  registry = makeRegistry();
  const users = registry.snapshot(a)!.events.filter(event => event.event === 'user_message');
  assert.deepEqual(users.map(event => event.text), ['第一轮修改后']);
  assert.doesNotMatch(JSON.stringify(ConversationStore.load(join(root, a)).piSessionManager().getBranch()), /第一轮原文/);
  done = settled(registry, a); registry.submit(a, '继续 A'); await done;
  assert.equal(registry.get(a)!.state().sessionId, sessionA);
  const finalInput = JSON.stringify(model.bodies.at(-1).input);
  assert.match(finalInput, /第一轮修改后/);
  assert.doesNotMatch(finalInput, /第一轮原文|B 会话独立口令/);
});

test('异常中断只恢复一次且不自动调用模型，恢复后可以在不同会话并行提交', { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = ConversationStore.create(root, 'test', 'medium');
  store.append({ sequence: 1, timestamp: new Date().toISOString(), event: 'user_message', taskId: 'unfinished', text: '未完成任务' });
  store.append({ sequence: 2, timestamp: new Date().toISOString(), event: 'task_started', taskId: 'unfinished' });
  store.update({ activeTask: { taskId: 'unfinished', startedAt: new Date().toISOString(), recoveryLeafId: null }, status: 'running' });
  let preparations = 0;
  const registry = new SessionRegistry({ root, model: 'test', eventRetention: 100, observationRetention: 2,
    prepareAgent: async () => { preparations++; throw new Error('恢复不应准备 Agent'); } });
  const events = registry.snapshot(store.id)!.events;
  assert.equal(events.filter(event => event.event === 'task_interrupted').length, 1);
  assert.equal(registry.snapshot(store.id)!.status, 'interrupted');
  assert.equal(preparations, 0);
  await registry.close();

  const reopened = new SessionRegistry({ root, model: 'test', eventRetention: 100, observationRetention: 2,
    prepareAgent: async () => { throw new Error('不应调用'); } });
  assert.equal(reopened.snapshot(store.id)!.events.filter(event => event.event === 'task_interrupted').length, 1);
  const waiting = new SessionRegistry({ root, model: 'test', eventRetention: 100, observationRetention: 2,
    prepareAgent: async (_workspace, signal) => { signal.throwIfAborted(); await new Promise<void>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })); throw new Error('取消'); } });
  const other = waiting.create().workspace.summary().id;
  assert(waiting.submit(store.id, '会话一'));
  assert(waiting.submit(other, '会话二'));
  assert(waiting.get(store.id)!.busy && waiting.get(other)!.busy);
  await waiting.close();
  await reopened.close();
});

test('汇报 turn 崩溃恢复后清空旧 resumeLeafId，二次打开 Pi 会话不回退分支', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-report-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = ConversationStore.create(root, 'test', 'medium');
  const manager = store.piSessionManager();
  const oldLeaf = manager.appendMessage({
    role: 'user',
    content: '旧分支起点',
    timestamp: Date.now(),
  });
  const piFile = basename(manager.getSessionFile()!);
  const batchId = 'batch-recover-1';
  manager.appendCustomMessageEntry('orbit_subagent_report', '子任务结果摘要', false, { batchId });
  store.update({
    piFile,
    leafId: oldLeaf,
    resumeLeafId: oldLeaf,
    reportTurn: { batchId, piFile },
  });

  const first = store.piSessionManager();
  assert.deepEqual(reportHistory(first, batchId), { injected: true, reported: false, discarded: false });
  assert.equal(store.metadata.resumeLeafId, undefined);
  assert.equal(store.metadata.reportTurn, undefined);

  const second = store.piSessionManager();
  assert.deepEqual(reportHistory(second, batchId), { injected: true, reported: false, discarded: false });
});

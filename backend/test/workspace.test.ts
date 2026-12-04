import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { Workspace, type WorkspaceEvent } from '../src/workspace/workspace.js';
import { createWorkspaceServer, type UiConfig } from '../src/workspace/http-server.js';
import { createOrbitSession } from '../src/agent/create-session.js';
import { echoTool } from './echo-tool.js';
import { SessionRegistry } from '../src/workspace/session-registry.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function complete(response: ServerResponse, text: string) {
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const item = { type: 'message', id: 'msg_test', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
  response.end([
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'resp_test', status: 'completed', output: [item] } },
  ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
}
function settled(workspace: Workspace) {
  return new Promise<void>(resolve => {
    const unsubscribe = workspace.subscribe(event => {
      if (event.event === 'workspace_state' && event.busy === false) { unsubscribe(); resolve(); }
    });
  });
}

test('停机拒绝忙碌主会话，并在响应发完之前冻结新消息和新会话', { timeout: 10000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-shutdown-'));
  const config: UiConfig = { host: '127.0.0.1', port: 0, browserApplication: '', phoneAddress: 'http://127.0.0.1:8765',
    phoneDevicePort: 8765, phoneRequestTimeoutMs: 1000, eventRetention: 30, observationRetention: 2,
    heartbeatMs: 1000, maxRequestBytes: 2000 };
  const registry = new SessionRegistry({ ...config, root, model: 'test', async prepareAgent(_workspace, signal) {
    signal.throwIfAborted();
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  } });
  let shutdownResponseFinished = false;
  const app = createWorkspaceServer(registry, config, {
    libraryRoot: join(root, 'library'),
    onShutdown() { shutdownResponseFinished = true; },
  });
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
  app.server.listen(0, config.host);
  await once(app.server, 'listening');
  const address = app.server.address();
  assert(address && typeof address !== 'string');
  const base = `http://${config.host}:${address.port}`;
  const post = (path: string, body?: object) => fetch(base + path, { method: 'POST',
    ...(body && { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }) });
  const csrf = await fetch(base + '/api/shutdown', { method: 'POST', headers: { Origin: 'https://example.com' } });
  assert.equal(csrf.status, 403);
  const created = await post('/api/conversations');
  const snapshot = await created.json();
  const id = snapshot.conversation.id;
  const path = '/api/conversations/' + id;
  assert.equal(snapshot.cursor, registry.bootstrap().cursor);
  const workspace = registry.get(id)!;
  const done = settled(workspace);
  assert.equal((await post(path + '/messages', { prompt: '运行中' })).status, 202);
  assert((await (await fetch(base + path)).json()).cursor > snapshot.cursor);
  const busy = await post('/api/shutdown');
  assert.equal(busy.status, 409);
  assert.deepEqual(await busy.json(), { message: '当前有运行中的主会话或后台子任务，请先停止再重载。' });
  assert.equal(registry.isClosing, false);
  assert.equal((await post(path + '/cancel')).status, 202);
  await done;
  app.server.prependOnceListener('request', (_request, response) => {
    response.once('finish', () => assert.equal(registry.isClosing, true));
  });
  const stopped = await post('/api/shutdown');
  assert.equal(stopped.status, 200);
  assert.deepEqual(await stopped.json(), { ok: true });
  assert.equal(shutdownResponseFinished, true);
  assert.equal((await post(path + '/messages', { prompt: '冻结后' })).status, 409);
  assert.equal((await post(path + '/tasks', { instruction: '冻结后' })).status, 409);
  assert.equal((await post('/api/conversations')).status, 409);
  await app.close();
  assert.equal(app.server.listening, false);
});

test('工作台复用真实 Pi 会话、串行拒绝重复任务；错误/取消后可继续，新会话才清空上下文', { timeout: 15000 }, async () => {
  const bodies: any[] = [];
  let mode = 'complete';
  let hanging: (() => void) | undefined;
  const upstream = createServer((request, response) => {
    let body = ''; request.on('data', bytes => { body += bytes; });
    request.on('end', () => {
      bodies.push(JSON.parse(body));
      if (mode === 'hang') { response.writeHead(200, { 'Content-Type': 'text/event-stream' }); response.flushHeaders(); hanging?.(); }
      else if (mode === 'fail') { response.writeHead(401); response.end('test upstream failure'); }
      else complete(response, '测试回复');
    });
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  const address = upstream.address(); assert(address && typeof address !== 'string');
  let preparations = 0;
  const workspace = new Workspace({ model: 'gpt-6-luna', eventRetention: 1000, observationRetention: 2, secrets: ['secret-marker'],
    async prepareAgent() {
      preparations++;
      return createOrbitSession({ apiKey: 'local-test-key', baseUrl: `http://127.0.0.1:${address.port}/v1`, modelId: 'gpt-6-luna' }, [echoTool]);
    },
  });
  const events: WorkspaceEvent[] = []; workspace.subscribe(event => events.push(event));
  try {
    let done = settled(workspace); workspace.submit('记住口令：secret-marker');
    assert.throws(() => workspace.submit('重复任务'), /尚未结束/);
    await done;
    const sessionId = workspace.state().sessionId;
    const workspaceId = workspace.state().workspaceId;
    done = settled(workspace); workspace.submit('继续上轮'); await done;
    assert.equal(preparations, 1); assert.equal(workspace.state().sessionId, sessionId);
    assert(bodies[1].input.some((item: any) => JSON.stringify(item).includes('记住口令')));
    assert(!JSON.stringify(events).includes('secret-marker'));
    assert.equal(workspace.state().status, 'completed');

    mode = 'hang';
    const started = new Promise<void>(resolve => { hanging = resolve; });
    done = settled(workspace); workspace.submit('等待'); await started;
    workspace.cancel(); assert.equal(workspace.state().status, 'cancelling'); await done;
    assert.equal(workspace.state().status, 'cancelled'); assert(events.some(event => event.event === 'task_cancelled'));

    mode = 'fail'; done = settled(workspace); workspace.submit('模拟失败'); await done;
    assert.equal(workspace.state().status, 'failed');
    mode = 'complete'; done = settled(workspace); workspace.submit('失败后继续'); await done;
    assert.equal(workspace.state().status, 'completed');
    const previous = events.at(-1)!.sequence;
    await workspace.reset();
    assert.equal(workspace.state().workspaceId, workspaceId);
    assert.equal(workspace.state().sessionId, undefined);
    assert.deepEqual(workspace.eventsAfter(0).map(event => event.event), ['session_reset', 'workspace_state']);
    assert(workspace.eventsAfter(0)[0].sequence > previous);
    done = settled(workspace); workspace.submit('全新会话'); await done;
    assert.equal(preparations, 2); assert.notEqual(workspace.state().sessionId, sessionId);
  } finally { await workspace.close(); upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve())); }
});

test('准备阶段失败和取消均释放执行槽，取消不会提交模型 prompt', { timeout: 5000 }, async () => {
  const workspace = new Workspace({ model: 'test', eventRetention: 20, observationRetention: 2,
    prepareAgent: async signal => {
      await new Promise<void>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      throw new Error('不应执行');
    },
  });
  const done = settled(workspace); workspace.submit('取消准备');
  await new Promise(resolve => setImmediate(resolve)); workspace.cancel(); await done;
  assert.equal(workspace.state().status, 'cancelled'); assert.equal(workspace.busy, false);
  await workspace.close();
  const failed = new Workspace({ model: 'test', eventRetention: 20, observationRetention: 2, prepareAgent: async () => { throw new Error('设备未连接'); } });
  const finished = settled(failed); failed.submit('test'); await finished;
  assert.equal(failed.state().status, 'failed'); assert.equal(failed.busy, false);
  assert(failed.eventsAfter(0).some(event => event.message === '设备未连接'));
  await failed.close();
});

test('浏览器接管结束后自动唤醒挂起的 ask_human 并发布 harness_context 事件', { timeout: 5000 }, async () => {
  const fakeSession = {
    sessionId: 's-wake', model: { id: 'test' }, setThinkingLevel() {}, abort() {},
    subscribe: () => () => {}, prompt: async () => {},
    sessionManager: { appendCustomEntry: () => 'leaf', getLeafId: () => 'leaf', getBranch: () => [] },
  };
  const browser = { hasActiveSession: () => true, waitForInFlight: async () => {}, releaseHeldInput: async () => {} };
  const workspace = new Workspace({ model: 'test', eventRetention: 50, observationRetention: 2,
    prepareAgent: async () => ({
      session: fakeSession as never,
      environments: { browser: browser as never } as never,
      dispose: async () => {},
    }) });
  const events: WorkspaceEvent[] = []; workspace.subscribe(event => events.push(event));
  try {
    const done = settled(workspace); workspace.submit('先跑一轮'); await done;
    await workspace.acquireEnvironmentControl('browser');
    const waiting = workspace.askHuman({ toolCallId: 'call-wake', question: '请在浏览器中完成登录' });
    await workspace.releaseEnvironmentControl('browser');
    const { answer } = await waiting;
    assert.match(answer, /browser_observe/);
    // 唤醒回答是 Harness 生成的注入：事件留痕确切正文与来源（对应的 ask_human 工具调用）。
    const wake = events.find(event => event.event === 'harness_context' && event.kind === 'takeover_wake');
    assert(wake);
    assert.equal(wake.title, '接管唤醒');
    assert.equal(wake.text, answer);
    assert.deepEqual(wake.meta, { toolCallId: 'call-wake' });
  } finally { await workspace.close(); }
});

test('HTTP 多会话工作台提供页面与可续接 SSE，拒绝外站操作和非法任务', { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-http-'));
  const registry = new SessionRegistry({ root, model: 'test', eventRetention: 50, observationRetention: 2,
    prepareAgent: async (_workspace, signal) => { await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })); throw new Error(); },
  });
  const id = registry.list()[0].id;
  const workspace = registry.get(id)!;
  const config: UiConfig = { host: '127.0.0.1', port: 0, browserApplication: 'Google Chrome', phoneAddress: 'http://127.0.0.1:8765', phoneDevicePort: 8765, phoneRequestTimeoutMs: 5000,
    eventRetention: 50, observationRetention: 2, heartbeatMs: 1000, maxRequestBytes: 1000 };
  const app = createWorkspaceServer(registry, config);
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
  app.server.listen(0, config.host); await once(app.server, 'listening');
  const address = app.server.address(); assert(address && typeof address !== 'string');
  const base = `http://${config.host}:${address.port}`;
  const post = (path: string, body: unknown, origin = base) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body) });
  const messages = `/api/conversations/${id}/messages`;
  assert.match(await (await fetch(base)).text(), /id="root"/);
  assert.equal((await fetch(base + '/.env')).status, 404);
  assert.equal((await fetch(base + '/api/state')).status, 404);
  assert.equal((await post(messages, { prompt: '外站' }, 'https://other.example')).status, 403);
  assert.equal((await post(messages, { prompt: '' })).status, 400);
  assert.equal((await post(messages, null)).status, 400);
  assert.equal((await post(messages, { prompt: '任务', model: 'unknown-model' })).status, 400);
  assert.equal((await post(messages, { prompt: '任务', model: 123 })).status, 400);
  assert.equal((await post(`${messages}/missing/regenerate`, { prompt: '替换' })).status, 409);
  assert.equal((await post(messages, { prompt: 'x'.repeat(2000) })).status, 413);
  assert.equal((await post(messages, { prompt: '任务' })).status, 202);
  const taskId = workspace.state().taskId;
  const initial = registry.eventsAfter(0);
  const abort = new AbortController();
  const stream = await fetch(base + '/api/events', { headers: { 'Last-Event-ID': String(initial[0].cursor) }, signal: abort.signal });
  const chunk = await stream.body!.getReader().read();
  const text = new TextDecoder().decode(chunk.value);
  assert(text.includes('workspace_state')); assert(!text.includes('user_message'));
  abort.abort();
  const done = settled(workspace); assert.equal((await post(`/api/conversations/${id}/cancel`, {})).status, 202); await done;
  assert.equal((await (await fetch(base + `/api/conversations/${id}`)).json()).status, 'cancelled');
  assert.equal((await post(`${messages}/${taskId}/regenerate`, { prompt: '跨站修改' }, 'https://other.example')).status, 403);
  assert.equal((await post(`${messages}/${taskId}/regenerate`, { prompt: '  ' })).status, 400);
  assert.equal((await post(`${messages}/${taskId}/regenerate`, { prompt: '修改后重新生成' })).status, 202);
  const regenerated = settled(workspace); workspace.cancel(); await regenerated;
  assert.deepEqual(workspace.eventsAfter(0).filter(event => event.event === 'user_message').map(event => event.text), ['修改后重新生成']);
  const createdResponse = await post('/api/conversations', {});
  assert.equal(createdResponse.status, 201);
  const created = await createdResponse.json();
  const reusedResponse = await post('/api/conversations', {});
  assert.equal(reusedResponse.status, 200);
  assert.equal((await reusedResponse.json()).conversationId, created.conversationId);
  assert.equal(registry.list().length, 2);
  const renamedResponse = await fetch(`${base}/api/conversations/${created.conversationId}`, { method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ title: '手动标题' }) });
  assert.equal(renamedResponse.status, 200);
  assert.equal((await renamedResponse.json()).title, '手动标题');
  const deletedResponse = await fetch(`${base}/api/conversations/${created.conversationId}`, { method: 'DELETE', headers: { Origin: base } });
  assert.equal(deletedResponse.status, 200);
  assert.equal((await deletedResponse.json()).replacementId, id);
  assert.equal((await fetch(`${base}/api/conversations/${created.conversationId}`, { method: 'DELETE', headers: { Origin: base } })).status, 404);
});

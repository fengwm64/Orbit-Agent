import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { SessionRegistry } from '../src/workspace/session-registry.js';
import { createTitleGenerator } from '../src/workspace/title-generator.js';

function options(root: string, titleGenerator?: (prompt: string, signal: AbortSignal) => Promise<string>) {
  return { root, model: 'test', eventRetention: 100, observationRetention: 2, titleGenerator, maxTitleLength: 40,
    prepareAgent: async () => { throw new Error('测试不应准备 Agent'); } };
}

test('空会话复用、物理删除与最后会话替代、手动标题跨重启', { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-management-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const registry = new SessionRegistry(options(root));
  const initial = registry.list()[0].id;
  assert.equal(registry.create().created, false);
  assert.equal(registry.create().workspace.summary().id, initial);
  registry.rename(initial, '手动命名的空会话');
  assert.equal(registry.create().workspace.summary().id, initial);
  const done = new Promise<void>(resolve => {
    const unsubscribe = registry.subscribe(event => {
      if (event.conversationId === initial && event.event === 'workspace_state' && event.busy === false) { unsubscribe(); resolve(); }
    });
  });
  registry.submit(initial, '已有内容'); await done;
  const second = registry.create();
  assert.equal(second.created, true);
  assert.notEqual(second.workspace.summary().id, initial);
  assert.equal(await registry.delete(second.workspace.summary().id), initial);
  const replacement = await registry.delete(initial);
  assert(replacement);
  assert.equal(registry.list().length, 1);
  assert.notEqual(replacement, initial);
  assert.equal(existsSync(join(root, initial)), false);
  assert.equal(existsSync(join(root, second.workspace.summary().id)), false);
  assert.equal(registry.create().created, false);
  assert.equal(registry.create().workspace.summary().id, replacement);
  registry.rename(replacement, '重启后保留的标题');
  await registry.close();

  const reopened = new SessionRegistry(options(root));
  assert.equal(reopened.list()[0].title, '重启后保留的标题');
  assert.equal(reopened.list()[0].id, replacement);
  await reopened.close();
});

test('标题模型使用配置的单次无工具请求并清洗结果', { timeout: 5000 }, async t => {
  const bodies: any[] = [];
  const upstream = createServer((request, response) => {
    let text = ''; request.on('data', bytes => { text += bytes; });
    request.on('end', () => {
      bodies.push(JSON.parse(text));
      const item = { type: 'message', id: 'msg_title', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: '**「打开淘宝并查看首页」**', annotations: [] }] };
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.end([
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { id: 'resp_title', status: 'completed', output: [item] } },
      ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
    });
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  t.after(() => { upstream.closeAllConnections(); return new Promise<void>(resolve => upstream.close(() => resolve())); });
  const address = upstream.address(); assert(address && typeof address !== 'string');
  const generate = await createTitleGenerator({ apiKey: 'local-test-key', baseUrl: `http://127.0.0.1:${address.port}/v1`, modelId: 'gpt-6-luna' }, {
    model: 'deepseek-flash', prompt: '根据首条任务生成不超过20个汉字的标题，只输出标题正文。',
    timeoutMs: 2000, maxTokens: 64, maxTitleLength: 40,
  });
  assert.equal(await generate('打开淘宝', new AbortController().signal), '打开淘宝并查看首页');
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].model, 'deepseek-flash');
  assert.equal(bodies[0].tool_choice, 'none');
  assert.equal(bodies[0].tools, undefined);
  assert.match(JSON.stringify(bodies[0]), /根据首条任务生成不超过20个汉字的标题/);
});

test('自动标题不落盘覆盖手动标题，迟到结果不重建已删目录', { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-title-race-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let finishTitle!: (title: string) => void;
  let titleStarted!: () => void;
  const started = new Promise<void>(resolve => { titleStarted = resolve; });
  const registry = new SessionRegistry({ ...options(root, (_prompt, _signal) => new Promise<string>(resolve => {
    finishTitle = resolve; titleStarted();
  })), prepareAgent: async (_workspace, signal) => {
    signal.throwIfAborted();
    await new Promise<void>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    throw new Error('取消');
  } });
  const id = registry.list()[0].id;
  registry.submit(id, '打开淘宝');
  await started;
  registry.rename(id, '手动标题优先');
  finishTitle('不应覆盖的自动标题');
  const stopped = new Promise<void>(resolve => {
    const unsubscribe = registry.subscribe(event => {
      if (event.conversationId === id && event.event === 'workspace_state' && event.busy === false) { unsubscribe(); resolve(); }
    });
  });
  registry.cancel(id); await stopped;
  await registry.delete(id);
  assert.equal(existsSync(join(root, id)), false);
  await registry.close();
});

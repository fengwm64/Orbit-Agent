import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ArtifactStore } from '../src/artifacts/store.js';
import { loadModelChoices } from '../src/agent/model-choices.js';
import { createOrbitSession } from '../src/agent/create-session.js';
import { SessionRegistry } from '../src/workspace/session-registry.js';
import { Workspace } from '../src/workspace/workspace.js';
import { echoTool } from './echo-tool.js';

const testOptions = { apiKey: 'local-test-key', baseUrl: 'http://127.0.0.1:1/v1' };

test('模型选项来自项目配置，默认模型去重，自定义模型保留协议与图像能力', async () => {
  const choices = await loadModelChoices('gpt-6-luna', testOptions);
  assert.deepEqual(choices.map(model => model.id), ['gpt-6-luna', 'gpt-5.6-terra', 'deepseek-flash', 'kimi-k3', 'mimo-v2.6-flash', 'MiniMax-M3.1-Flash']);
  assert.equal(choices[0].api, 'openai-responses'); assert.equal(choices[1].api, 'openai-responses');
  assert(choices[1].input?.includes('image'));
  await assert.rejects(loadModelChoices('unknown-model', testOptions), /未在 models.toml 中配置/);
});

test('loadModelChoices 暴露七档交集（含 max）与模型默认思考档位', async () => {
  const choices = await loadModelChoices('deepseek-flash', testOptions);
  assert.equal(choices[0].id, 'deepseek-flash');
  const byId = new Map(choices.map(choice => [choice.id, choice]));
  assert.deepEqual(byId.get('deepseek-flash')?.thinkingLevels, ['off', 'low', 'high', 'max']);
  assert.equal(byId.get('deepseek-flash')?.defaultThinkingLevel, 'high');
  assert.deepEqual(byId.get('gpt-6-luna')?.thinkingLevels, ['off', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(byId.get('gpt-6-luna')?.defaultThinkingLevel, undefined);
  assert.deepEqual(byId.get('kimi-k3')?.thinkingLevels, ['low', 'high', 'max']);
  assert.deepEqual(byId.get('mimo-v2.6-flash')?.thinkingLevels, ['off', 'high']);
});

test('SessionRegistry 默认创建 deepseek-flash / high 新会话，并透传 high 与 max 请求参数', { timeout: 10000 }, async () => {
  const requests: any[] = [];
  const server = createServer(async (request, response) => {
    let text = ''; for await (const bytes of request) text += bytes;
    requests.push(JSON.parse(text));
    const item = { type: 'message', id: `msg_${requests.length}`, role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: 'ok', annotations: [] }] };
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end([
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: `resp_${requests.length}`, status: 'completed', output: [item] } },
    ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert(address && typeof address !== 'string');
  const root = await mkdtemp(join(tmpdir(), 'orbit-default-thinking-'));
  const choices = await loadModelChoices('deepseek-flash', testOptions);
  const registry = new SessionRegistry({
    artifactStore: new ArtifactStore(join(root, 'artifacts')),
    root: join(root, 'workbench'),
    model: 'deepseek-flash',
    models: choices,
    eventRetention: 1000,
    observationRetention: 2,
    prepareAgent: (_workspace, _signal, modelId, write, sessionManager, serviceTier) =>
      createOrbitSession({ apiKey: 'local-test-key', baseUrl: `http://127.0.0.1:${address.port}/v1`, modelId },
        [echoTool], { onDiagnostic: write, sessionManager, serviceTier }),
  });
  const id = registry.list()[0].id;
  const run = async (thinkingLevel?: 'high' | 'max') => {
    const done = new Promise<void>(resolve => {
      const unsubscribe = registry.subscribe(event => {
        if (event.conversationId === id && event.event === 'workspace_state' && event.busy === false) {
          unsubscribe();
          resolve();
        }
      });
    });
    registry.submit(id, `思考 ${thinkingLevel ?? 'default'}`, 'deepseek-flash', thinkingLevel);
    await done;
  };
  try {
    assert.equal(registry.get(id)!.state().model, 'deepseek-flash');
    assert.equal(registry.get(id)!.state().thinkingLevel, 'high');
    await run();
    assert.equal(requests[0].model, 'deepseek-flash');
    assert.equal(requests[0].reasoning?.effort, 'high');
    await run('max');
    assert.equal(registry.get(id)!.state().thinkingLevel, 'max');
    assert.equal(requests[1].reasoning?.effort, 'max');
  } finally {
    await registry.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test('选择初始模型与切换模型使用同一 Pi 会话，保留历史、工具和亲和 ID；新会话保留所选模型', { timeout: 10000 }, async () => {
  const requests: { path: string; body: any; affinity: unknown }[] = [];
  const server = createServer(async (request, response) => {
    let text = ''; for await (const bytes of request) text += bytes;
    const body = JSON.parse(text);
    requests.push({ path: request.url!, body, affinity: request.headers['session-id'] });
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (request.url === '/v1/chat/completions') {
      for (const choice of [{ index: 0, delta: { role: 'assistant', content: 'GUI 回复' }, finish_reason: null },
        { index: 0, delta: {}, finish_reason: 'stop' }]) {
        response.write(`data: ${JSON.stringify({ id: `chat_${requests.length}`, object: 'chat.completion.chunk', model: body.model, choices: [choice] })}\n\n`);
      }
      response.end('data: [DONE]\n\n');
    } else {
      const item = { type: 'message', id: `msg_${requests.length}`, role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: 'Luna 回复', annotations: [] }] };
      response.end([
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { id: `resp_${requests.length}`, status: 'completed', output: [item] } },
      ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
    }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert(address && typeof address !== 'string');
  const choices = await loadModelChoices('gpt-6-luna', testOptions);
  const deepseekId = 'deepseek-flash';
  const lunaId = 'gpt-6-luna';
  const prepared: Awaited<ReturnType<typeof createOrbitSession>>[] = [];
  const workspace = new Workspace({ model: 'gpt-6-luna', models: choices, eventRetention: 1000, observationRetention: 2,
    async prepareAgent(_signal, modelId) {
      const agent = await createOrbitSession({ apiKey: 'local-test-key', baseUrl: `http://127.0.0.1:${address.port}/v1`, modelId }, [echoTool]);
      prepared.push(agent); return agent;
    },
  });
  const run = async (prompt: string, model?: string) => {
    const done = new Promise<void>(resolve => {
      const unsubscribe = workspace.subscribe(event => { if (event.event === 'workspace_state' && event.busy === false) { unsubscribe(); resolve(); } });
    });
    workspace.submit(prompt, model); await done;
    assert.equal(workspace.state().status, 'completed');
  };
  try {
    assert.throws(() => workspace.submit('非法模型', 'unknown'), /已配置/);
    assert.equal(workspace.eventsAfter(0).length, 0);
    await run('记住这条最初的消息', deepseekId);
    const sessionId = workspace.state().sessionId;
    assert.equal(workspace.state().model, deepseekId);
    await run('切换 Luna 后继续', lunaId);
    assert.equal(prepared[0].model.id, lunaId);
    await run('切回 DeepSeek 后继续', deepseekId);
    assert.equal(prepared.length, 1); assert.equal(workspace.state().sessionId, sessionId);
    assert.deepEqual(prepared[0].session.getActiveToolNames(), ['echo_test']);
    assert.deepEqual(requests.map(request => request.body.model), [deepseekId, lunaId, deepseekId]);
    assert.deepEqual(requests.map(request => request.affinity), [sessionId, sessionId, sessionId]);
    assert.match(JSON.stringify(requests[1].body.input), /记住这条最初的消息/);
    assert.match(JSON.stringify(requests[2].body.input), /切换 Luna 后继续/);
    assert.equal(requests[0].path, '/v1/responses');
    assert(requests[0].body.max_output_tokens > 4096 && requests[0].body.max_output_tokens <= 384000); assert.equal(requests[1].body.max_output_tokens, 128000);
    assert.equal(workspace.eventsAfter(0).filter(event => event.event === 'model_changed').length, 2);
    await workspace.reset(); assert.equal(workspace.state().model, deepseekId);
    await run('新会话默认继续使用所选模型');
    assert.equal(prepared.length, 2); assert.notEqual(workspace.state().sessionId, sessionId);
    assert.equal(requests.at(-1)!.body.model, deepseekId);
    assert(!JSON.stringify(requests.at(-1)!.body.input).includes('记住这条最初的消息'));
  } finally {
    await workspace.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createOrbitSession } from '../src/agent/create-session.js';
import { echoTool } from './echo-tool.js';
import { runTask } from '../src/tasks/run-task.js';
import { writeSessionEvent } from '../src/agent/events.js';

async function captureServiceTier(fast: boolean, modelId = 'gpt-6-luna'): Promise<unknown> {
  let captured: unknown;
  const server = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    captured = JSON.parse(text).service_tier;
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const item = { type: 'message', id: 'msg_fast', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: 'ok', annotations: [] }] };
    response.end([
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'resp_fast', status: 'completed', output: [item] } },
    ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const agent = await createOrbitSession(
    { apiKey: 'test-key', baseUrl: `http://127.0.0.1:${address.port}/v1`, modelId },
    [echoTool],
    { serviceTier: () => fast ? 'fast' : undefined },
  );
  try {
    await runTask(agent.session, 'go', new AbortController().signal, () => {});
  } finally {
    await agent.dispose();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  return captured;
}

test('fast 模式在 openai-responses 请求体写入 service_tier=fast，关闭时不写', async () => {
  assert.equal(await captureServiceTier(true), 'fast');
  assert.equal(await captureServiceTier(false), undefined);
});

test('模型算出的 usage.cost 原样透传到 model_input_usage 与 assistant_message 事件', async () => {
  const events: { event: string; usage?: Record<string, unknown> }[] = [];
  const write = (event: string, fields: Record<string, unknown> = {}) =>
    events.push({ event, usage: fields.usage as Record<string, unknown> | undefined });
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) { /* drain */ }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const item = { type: 'message', id: 'm', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: 'ok', annotations: [] }] };
    const result = { id: 'r', status: 'completed', output: [item],
      usage: { input_tokens: 100, output_tokens: 50 } };
    response.end([
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: result },
    ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const agent = await createOrbitSession(
    { apiKey: 'test-key', baseUrl: `http://127.0.0.1:${address.port}/v1`, modelId: 'gpt-6-luna' },
    [echoTool], { onDiagnostic: write },
  );
  agent.session.subscribe(event => writeSessionEvent(event, write));
  try {
    await runTask(agent.session, 'go', new AbortController().signal, () => {});
  } finally {
    await agent.dispose();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  for (const name of ['model_input_usage', 'assistant_message']) {
    const event = events.find(item => item.event === name);
    assert(event, `${name} 事件应存在`);
    assert.equal(typeof (event.usage?.cost as Record<string, unknown>).total, 'number');
    assert(Number((event.usage?.cost as Record<string, unknown>).total) > 0);
  }
});

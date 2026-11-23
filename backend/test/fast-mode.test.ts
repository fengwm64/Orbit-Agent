import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createOrbitSession } from '../src/agent/create-session.js';
import { echoTool } from './echo-tool.js';
import { runTask } from '../src/tasks/run-task.js';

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

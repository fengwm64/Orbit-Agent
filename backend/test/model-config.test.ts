import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { test } from 'node:test';
import { createOrbitSession } from '../src/agent/create-session.js';
import { runTask } from '../src/tasks/run-task.js';
import { rollDiceTool } from '../src/tools/roll-dice.js';

const modelId = 'deepseek-flash';
function stream(response: ServerResponse, item: object) {
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const event of [
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'resp_test', status: 'completed', output: [item] } },
  ]) response.write(`data: ${JSON.stringify(event)}\n\n`);
  response.end();
}

test('自定义 deepseek-flash 使用 Responses 并完成原生工具循环', async () => {
  let requests = 0;
  const affinityIds: unknown[] = [];
  const server = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    const body = JSON.parse(text);
    affinityIds.push(request.headers['session-id']);
    assert.equal(request.url, '/v1/responses');
    assert.equal(body.model, modelId);
    if (++requests === 1) {
      stream(response, { type: 'function_call', id: 'fc_roll', call_id: 'call_roll', name: 'roll_dice', arguments: '{"sides":6}', status: 'completed' });
    } else {
      const result = body.input.find((item: { type: string }) => item.type === 'function_call_output');
      assert(result);
      const value = JSON.parse(result.output).value;
      stream(response, { type: 'message', id: 'msg_result', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: `点数是 ${value}`, annotations: [] }] });
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  const agent = await createOrbitSession({ apiKey: 'test-key', baseUrl: `http://127.0.0.1:${address.port}/v1`, modelId }, [rollDiceTool]);
  try {
    assert.deepEqual(agent.model.input, ['text', 'image']);
    assert.equal(agent.model.contextWindow, 1000000);
    const result = await runTask(agent.session, '掷骰子', new AbortController().signal, () => {});
    assert.equal(requests, 2);
    assert.deepEqual(affinityIds, [agent.session.sessionId, agent.session.sessionId]);
    assert.equal(result.toolCalls, 1);
    assert.equal(result.toolErrors, 0);
    assert.match(result.finalText, /^点数是 [1-6]$/);
  } finally {
    await agent.dispose();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

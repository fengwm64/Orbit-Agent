import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Workspace } from '../src/workspace/workspace.js';
import { createOrbitSession } from '../src/agent/create-session.js';
import { echoTool } from './echo-tool.js';

/** 假网关：返回固定 usage，让 Pi 算出确定的 cost（gpt-6-luna 100 in / 50 out ≈ $0.000035）。 */
async function runWithFast(fast: boolean) {
  const upstream = createServer(async (request, response) => {
    for await (const _chunk of request) { /* drain */ }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const item = { type: 'message', id: 'm', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: 'ok', annotations: [] }] };
    const result = { id: 'r', status: 'completed', output: [item], usage: { input_tokens: 100, output_tokens: 50 } };
    response.end([
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: result },
    ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const address = upstream.address();
  assert(address && typeof address !== 'string');
  const workspace = new Workspace({ model: 'gpt-6-luna', eventRetention: 100, observationRetention: 2,
    models: [{ id: 'gpt-6-luna', name: 'gpt-6-luna', thinkingLevels: ['off', 'low', 'medium', 'high', 'xhigh'], supportsFast: true }],
    async prepareAgent(signal, modelId, write) {
      return createOrbitSession({ apiKey: 'k', baseUrl: `http://127.0.0.1:${address.port}/v1`, modelId }, [echoTool],
        { onDiagnostic: write });
    },
  });
  const events: Record<string, unknown>[] = [];
  workspace.subscribe(event => events.push(event as unknown as Record<string, unknown>));
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('任务超时')), 8000);
      workspace.subscribe(event => {
        if (event.event === 'task_completed') { clearTimeout(timer); resolve(); }
      });
      workspace.submit('go', 'gpt-6-luna', 'medium', fast);
    });
  } finally {
    await workspace.close();
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
  }
  return events;
}

test('fast 任务把 usage.cost 按 2x 校正后写入 assistant_message / model_input_usage 事件', async () => {
  const normal = await runWithFast(false);
  const fast = await runWithFast(true);
  const costOf = (events: Record<string, unknown>[], name: string) => {
    const event = events.find(item => item.event === name);
    const usage = event?.usage as Record<string, unknown> | undefined;
    return (usage?.cost as Record<string, number> | undefined)?.total;
  };
  const baseTotal = costOf(normal, 'assistant_message');
  const fastTotal = costOf(fast, 'assistant_message');
  assert.equal(typeof baseTotal, 'number');
  assert(baseTotal! > 0);
  assert(Math.abs(fastTotal! - baseTotal! * 2) < 1e-9, `fast 花费应为 2x：${fastTotal} vs ${baseTotal}`);
  // 两个消费端事件都被校正。
  const fastInput = costOf(fast, 'model_input_usage');
  assert(Math.abs(fastInput! - baseTotal! * 2) < 1e-9);
});

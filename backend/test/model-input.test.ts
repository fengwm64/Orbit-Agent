import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import type { Message } from '@earendil-works/pi-ai';
import { normalizeContext } from '@earendil-works/pi-ai';
import { Type } from 'typebox';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { describeContext, describePayload, comparePayloadPrefix, ModelInputDiagnostics } from '../src/diagnostics/model-input.js';
import { runContextProbe, replayCall } from '../src/diagnostics/context-probe.js';
import { fixture, result, tree } from './context-fixtures.js';

test('诊断只保存规模与指纹，不保存正文、图像数据或认证参数；支持两种请求形态', () => {
  const base64 = Buffer.from('private-image-content').toString('base64');
  for (const payload of [
    { api_key: 'secret-api-key', instructions: 'private-prompt', input: [{ type: 'function_call_output', call_id: 'call',
      output: [{ type: 'input_text', text: 'private-tool-output' }, { type: 'input_image', image_url: 'data:image/jpeg;base64,' + base64 }] }] },
    { messages: [{ role: 'user', content: [{ type: 'text', text: 'private-prompt' },
      { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + base64 } }] }] },
  ]) {
    const summary = describePayload(payload), serialized = JSON.stringify(summary);
    assert.equal(summary.images.length, 1);
    assert.equal(summary.images[0].sha256, createHash('sha256').update('private-image-content').digest('hex'));
    for (const secret of ['secret-api-key', 'private-prompt', 'private-tool-output', base64]) assert(!serialized.includes(secret));
    assert.equal(summary.requestBytes, Buffer.byteLength(JSON.stringify(payload)));
  }
});

test('单次决策探针在有效报告后通过 Pi finishTurn 结束，不等待模型重复提交', { timeout: 10000 }, async () => {
  let requests = 0, reports = 0;
  const server = createServer(async (_request, response) => {
    requests++;
    const item = { type: 'function_call', id: 'fc_report', call_id: 'call_report', name: 'report', arguments: '{}', status: 'completed' };
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end([{ type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'resp_report', status: 'completed', output: [item] } }]
      .map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert(address && typeof address !== 'string');
  const report: ToolDefinition = { name: 'report', label: '报告', description: '报告一次', parameters: Type.Object({}),
    async execute() { reports++; return { content: [{ type: 'text', text: '已记录' }], details: {} }; } };
  try {
    await runContextProbe({ apiKey: 'test', baseUrl: `http://127.0.0.1:${address.port}/v1`, modelId: 'gpt-6-luna' },
      'evidence', [{ role: 'user', content: '报告一次', timestamp: 0 }], [report], AbortSignal.timeout(5000), () => {}, 'report');
    assert.equal(requests, 1); assert.equal(reports, 1);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('探针取消直接中断实际 Pi Agent 请求，不遗留模型循环', { timeout: 10000 }, async () => {
  const controller = new AbortController();
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' }); response.flushHeaders();
    controller.abort(new Error('cancel probe'));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert(address && typeof address !== 'string');
  try {
    await assert.rejects(runContextProbe({ apiKey: 'test', baseUrl: `http://127.0.0.1:${address.port}/v1`, modelId: 'gpt-6-luna' },
      'latest', [{ role: 'user', content: '等待', timestamp: 0 }], [], controller.signal, () => {}), /cancel probe/);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('图片与节点来源诊断能指出最新图片早于动作，无需查询手机', () => {
  const summary = describeContext(fixture().slice(0, -1));
  assert.equal(summary.images.length, 1); assert.equal(summary.images[0].actionsSinceCapture, 1);
  assert.equal(summary.images[0].snapshotId, 'before'); assert.equal(summary.observationSnapshots, 2);
});

test('诊断写入失败不取消模型请求，已有 onPayload 替换结果被原样保留', async () => {
  type Stream = Parameters<ModelInputDiagnostics['wrap']>[0];
  let options: Parameters<Stream>[2];
  const fake: Stream = (_model, _context, value) => { options = value; return undefined as never; };
  const diagnostics = new ModelInputDiagnostics('latest', () => { throw new Error('disk unavailable'); });
  const replacement = { input: [{ role: 'user', content: 'replaced' }] };
  diagnostics.wrap(fake)({ id: 'test', api: 'openai-responses' } as Parameters<Stream>[0], normalizeContext({ messages: [] }), { onPayload: () => replacement });
  assert.equal(await options!.onPayload!({ input: [] }, {} as Parameters<Stream>[0]), replacement);
});

test('真实 Pi 编码后的请求与诊断图片一致，历史策略标签不改变统一投影且用量可关联', { timeout: 20000 }, async () => {
  const bodies: any[] = [];
  const server = createServer(async (request, response) => {
    let body = ''; for await (const chunk of request) body += chunk;
    bodies.push(JSON.parse(body));
    const item = { type: 'message', id: 'msg_probe', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: '已核验', annotations: [] }] };
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end([
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'resp_probe', status: 'completed', output: [item],
        usage: { input_tokens: 1000, output_tokens: 10, total_tokens: 1010, input_tokens_details: { cached_tokens: 100 } } } },
    ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert(address && typeof address !== 'string');
  const history: Message[] = [];
  for (const message of fixture()) {
    if (message.role === 'toolResult') history.push(replayCall(message.toolCallId, message.toolName, {}, 'gpt-6-luna'));
    history.push(message as Message);
  }
  const original = JSON.stringify(history), summaries: any[] = [];
  try {
    for (const strategy of ['latest', 'evidence'] as const) {
      const events: { event: string; value: any }[] = [];
      await runContextProbe({ apiKey: 'private-api-key', baseUrl: `http://127.0.0.1:${address.port}/v1`, modelId: 'gpt-6-luna' },
        strategy, history, [], AbortSignal.timeout(10000), (event, value) => events.push({ event, value }));
      const captured = events.find(event => event.event === 'model_request')!.value;
      assert.equal(captured.role, 'main');
      assert.deepEqual(JSON.parse(JSON.stringify(captured.payload)), bodies.at(-1));
      const input = events.find(event => event.event === 'model_input')!.value;
      const usage = events.find(event => event.event === 'model_input_usage')!.value;
      assert.equal(input.imageSequenceMatches, true);
      assert.equal(input.payload.images.length, 1);
      assert.equal(input.context.observationSnapshots, 0);
      assert.equal(input.requestIndex, usage.requestIndex); assert.equal(usage.usage.totalInput, 1000);
      assert(!JSON.stringify(events).includes('private-api-key'));
      summaries.push(input);
    }
    assert.equal(JSON.stringify(history), original);
    assert.equal(bodies.length, 2);
    assert.equal(describePayload(bodies[0]).images.length, 1); assert.equal(describePayload(bodies[1]).images.length, 1);
    assert(summaries.every(value => value.payload.requestBytes > 0));
    // 新观察和新任务版本不能回写首次请求早期的工具输出。
    const next = result('phone_observe', 'new-tree', tree('new-tree'));
    const extended = [...history, replayCall('new-tree', 'phone_observe', {}, 'gpt-6-luna'), next as Message];
    await runContextProbe({ apiKey: 'private-api-key', baseUrl: `http://127.0.0.1:${address.port}/v1`, modelId: 'gpt-6-luna' },
      'evidence', extended, [], AbortSignal.timeout(10000), () => {});
    const prior = describePayload(bodies[1]), nextPayload = describePayload(bodies[2]);
    const prefix = comparePayloadPrefix(prior, nextPayload);
    assert.equal(prefix.staticMatches, true);
    assert(prefix.unchangedItems >= prior.items - 1);
    assert.equal(nextPayload.images.length, 0);
    assert.equal(JSON.stringify(history), original);

  } finally {
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
  }
});


test('前缀诊断只统计编码一致性，不把条目数当作命中 token；配置变化时归零', () => {
  const before = describePayload({ model: 'test', instructions: 'fixed', tools: [], input: [
    { role: 'user', content: 'task' }, { role: 'assistant', content: 'old observation' }] });
  const after = describePayload({ model: 'test', instructions: 'fixed', tools: [], input: [
    { role: 'user', content: 'task' }, { role: 'assistant', content: 'new observation' }] });
  assert.deepEqual(comparePayloadPrefix(before, after), { staticMatches: true, unchangedItems: 1,
    previousItems: 2, currentItems: 2, firstChangedItem: 1 });
  const changed = describePayload({ model: 'test', instructions: 'changed', input: [] });
  assert.equal(comparePayloadPrefix(before, changed).staticMatches, false);
  assert.equal(comparePayloadPrefix(before, changed).unchangedItems, 0);
});

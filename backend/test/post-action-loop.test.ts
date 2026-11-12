import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { PhoneClient } from '@orbit/phone-host';
import { createOrbitSession } from '../src/agent/create-session.js';
import { createPhoneActionTools } from '../src/tools/phone-actions.js';
import { runTask } from '../src/tasks/run-task.js';

test('真实 Pi 一次动作内部收敛 settling，下一轮直接收到新观察，无额外模型恢复回合', { timeout: 10000 }, async () => {
  let posts = 0, queries = 0, modelCalls = 0, requestId = '';
  const phone = createServer(async (request, response) => {
    let body = ''; for await (const bytes of request) body += bytes;
    if (request.method === 'POST') { posts++; requestId = JSON.parse(body).requestId; } else queries++;
    const result = { protocolVersion: 1, sessionEpoch: 'phone-test', requestId, status: 'completed', dispatchAttempted: true,
      goalVerified: false, observationStatus: queries ? 'ready' : 'settling', observationRetryAfterMs: 1,
      ...(queries ? { afterObservation: { snapshotId: 'after-snapshot', actionable: true, nodes: [{ text: '返回后的真实界面' }] } } : {}) };
    response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(result));
  });
  const upstream = createServer(async (request, response) => {
    let text = ''; for await (const bytes of request) text += bytes;
    modelCalls++;
    if (modelCalls === 2) {
      const input = JSON.stringify(JSON.parse(text).input);
      assert.match(input, /after-snapshot/); assert.match(input, /返回后的真实界面/);
      assert.match(input, /observationStatus\\?":\\?"ready/);
      assert.doesNotMatch(input, /observationStatus\\?":\\?"settling/);
    }
    const item = modelCalls === 1
      ? { type: 'function_call', id: 'fc_back', call_id: 'call_back', name: 'phone_key', arguments: '{"snapshotId":"before","key":"BACK"}', status: 'completed' }
      : { type: 'message', id: 'msg_done', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '已核验返回后的界面', annotations: [] }] };
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end([{ type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: `resp_${modelCalls}`, status: 'completed', output: [item] } }]
      .map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
  });
  phone.listen(0, '127.0.0.1'); upstream.listen(0, '127.0.0.1');
  await Promise.all([once(phone, 'listening'), once(upstream, 'listening')]);
  const phoneAddress = phone.address(), modelAddress = upstream.address();
  assert(phoneAddress && typeof phoneAddress !== 'string'); assert(modelAddress && typeof modelAddress !== 'string');
  const agent = await createOrbitSession({ apiKey: 'local-test-key', baseUrl: `http://127.0.0.1:${modelAddress.port}/v1`, modelId: 'gpt-6-luna' },
    createPhoneActionTools(new PhoneClient(`http://127.0.0.1:${phoneAddress.port}`, 1000)));
  try {
    const result = await runTask(agent.session, '返回一次，并直接核验工具附带的新观察。', new AbortController().signal, () => {});
    assert.equal(result.finalText, '已核验返回后的界面'); assert.equal(result.toolCalls, 1);
    assert.equal(posts, 1); assert.equal(queries, 1); assert.equal(modelCalls, 2);
  } finally {
    await agent.dispose(); phone.closeAllConnections(); upstream.closeAllConnections();
    await Promise.all([new Promise<void>(resolve => phone.close(() => resolve())), new Promise<void>(resolve => upstream.close(() => resolve()))]);
  }
});

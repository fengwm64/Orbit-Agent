import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { PhoneClient, ActionOutcomeUnknownError } from '../src/client/phone-client.mjs';

async function serverClient(t, handler) {
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    await handler(request, response, body ? JSON.parse(body) : undefined);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return new PhoneClient(`http://127.0.0.1:${server.address().port}`, 500);
}
function answer(response, body, status = 200) {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify({ protocolVersion: 2, sessionEpoch: 'test', ...body }));
}

test('点击与返回分别发送目标，保留请求 ID、原生派发状态', async t => {
  const requests = [];
  const client = await serverClient(t, (request, response, body) => {
    requests.push(body);
    answer(response, { requestId: body.requestId, status: 'completed', dispatchAttempted: true,
      goalVerified: false });
  });
  const point = await client.tap({ kind: 'long_press', requestId: 'point', snapshotId: 'image', x: 287, y: 640 });
  await client.key({ key: 'BACK', requestId: 'back', snapshotId: 'current' });
  await client.inputText({ requestId: 'input', snapshotId: 'focused', text: '广州美食攻略', mode: 'insert' });
  await client.swipe({ requestId: 'swipe', snapshotId: 'current', startX: 0.5, startY: 0.8, endX: 0.5, endY: 0.3, durationMs: 400 });
  await client.scroll({ requestId: 'scroll', snapshotId: 'current', direction: 'up', distance: 0.5 });
  await client.drag({ requestId: 'drag', snapshotId: 'current', startX: 0.25, startY: 0.5, endX: 0.75, endY: 0.5, holdMs: 200, durationMs: 500 });
  assert.deepEqual(requests, [
    { requestId: 'point', snapshotId: 'image', x: 287, y: 640, kind: 'tap', tapKind: 'long_press' },
    { key: 'BACK', requestId: 'back', snapshotId: 'current', kind: 'key' },
    { requestId: 'input', snapshotId: 'focused', text: '广州美食攻略', mode: 'insert', kind: 'input_text' },
    { requestId: 'swipe', snapshotId: 'current', startX: 0.5, startY: 0.8, endX: 0.5, endY: 0.3, durationMs: 400, kind: 'swipe' },
    { requestId: 'scroll', snapshotId: 'current', direction: 'up', distance: 0.5, kind: 'scroll' },
    { requestId: 'drag', snapshotId: 'current', startX: 0.25, startY: 0.5, endX: 0.75, endY: 0.5, holdMs: 200, durationMs: 500, kind: 'drag' },
  ]);
  assert.equal(point.goalVerified, false);
});

test('POST 结果丢失时只查询原请求，绝不重复 POST', async t => {
  let posts = 0;
  let queries = 0;
  const requestId = 'call|with/slash';
  const client = await serverClient(t, (request, response, body) => {
    if (request.method === 'POST') {
      posts += 1;
      assert.equal(body.requestId, requestId);
      request.socket.destroy();
    } else {
      queries += 1;
      assert.equal(decodeURIComponent(request.url.slice('/actions/'.length)), requestId);
      answer(response, { requestId, status: 'completed', dispatchAttempted: true, goalVerified: false });
    }
  });
  const result = await client.inputText({ requestId, snapshotId: 'image', text: '广州美食攻略', mode: 'insert' });
  assert.equal(result.status, 'completed');
  assert.equal(posts, 1);
  assert.equal(queries, 1);
});

test('查询也失败时保留结果未知，不重新执行；预先取消不发送请求', async t => {
  let posts = 0;
  const client = await serverClient(t, (request) => { if (request.method === 'POST') posts += 1; request.socket.destroy(); });
  await assert.rejects(client.tap({ kind: 'tap', requestId: 'uncertain', snapshotId: 'image', x: 1, y: 2 }),
    error => error instanceof ActionOutcomeUnknownError && error.requestId === 'uncertain');
  assert.equal(posts, 1);
  const controller = new AbortController();
  controller.abort(new Error('cancelled'));
  await assert.rejects(client.tap({ kind: 'tap', requestId: 'cancelled', snapshotId: 'image', x: 1, y: 2 }, controller.signal), /cancelled/);
  assert.equal(posts, 1);
});

test('设备报告未知结果时不伪装成成功', async t => {
  const client = await serverClient(t, (_request, response, body) => {
    answer(response, { requestId: body.requestId, status: 'unknown', dispatchAttempted: true, goalVerified: false }, 202);
  });
  const result = await client.tap({ kind: 'tap', requestId: 'pending', snapshotId: 'image', x: 1, y: 2 });
  assert.equal(result.status, 'unknown');
  assert.equal(result.goalVerified, false);
});

test('App 目录与导航请求在 HTTP 中原样传递', async t => {
  const requests = [];
  const client = await serverClient(t, (request, response, body) => {
    if (request.url === '/apps') return answer(response, { apps: [{ packageName: 'test.app', appName: '测试应用' }], homeApp: null });
    requests.push(body);
    answer(response, { requestId: body.requestId, status: 'completed', dispatchAttempted: true, goalVerified: false });
  });
  assert.equal((await client.apps()).apps[0].appName, '测试应用');
  await client.key({ key: 'HOME', requestId: 'home', snapshotId: 'before' });
  await client.openApp({ requestId: 'open', packageName: 'test.app' });
  await client.inputText({ requestId: 'input', snapshotId: 'input', text: '广州美食攻略', mode: 'insert' });
  assert.deepEqual(requests.map(r => r.kind), ['key', 'open_app', 'input_text']);
  assert.equal(requests[1].packageName, 'test.app');
  assert.equal('snapshotId' in requests[1], false);
});

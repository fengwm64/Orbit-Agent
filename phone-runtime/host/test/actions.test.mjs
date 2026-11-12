import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { PhoneClient, ActionOutcomeUnknownError } from '../src/client/phone-client.mjs';
import { setTimeout as delay } from 'node:timers/promises';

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
  response.end(JSON.stringify({ protocolVersion: 1, sessionEpoch: 'test', ...body }));
}

test('点击与返回分别发送目标，保留请求 ID、状态和动作后观察', async t => {
  const requests = [];
  const client = await serverClient(t, (request, response, body) => {
    requests.push(body);
    answer(response, { requestId: body.requestId, status: 'completed', dispatchAttempted: true,
      goalVerified: false, observationError: { code: 'post_observation_failed', message: 'changed' } });
  });
  const node = await client.clickNode({ requestId: 'node', snapshotId: 'tree', nodeId: 'n1' });
  const point = await client.tap({ kind: 'long_press', requestId: 'point', snapshotId: 'image', x: 287, y: 640 });
  await client.key({ key: 'BACK', requestId: 'back', snapshotId: 'current' });
  await client.inputText({ requestId: 'input', snapshotId: 'focused', nodeId: 'n2', text: '广州美食攻略', mode: 'insert' });
  await client.swipe({ requestId: 'swipe', snapshotId: 'current', startX: 0.5, startY: 0.8, endX: 0.5, endY: 0.3, durationMs: 400 });
  await client.drag({ requestId: 'drag', snapshotId: 'current', startX: 0.25, startY: 0.5, endX: 0.75, endY: 0.5, holdMs: 200, durationMs: 500 });
  assert.deepEqual(requests, [
    { requestId: 'node', snapshotId: 'tree', nodeId: 'n1', kind: 'click_node' },
    { requestId: 'point', snapshotId: 'image', x: 287, y: 640, kind: 'tap', tapKind: 'long_press' },
    { key: 'BACK', requestId: 'back', snapshotId: 'current', kind: 'key' },
    { requestId: 'input', snapshotId: 'focused', nodeId: 'n2', text: '广州美食攻略', mode: 'insert', kind: 'input_text' },
    { requestId: 'swipe', snapshotId: 'current', startX: 0.5, startY: 0.8, endX: 0.5, endY: 0.3, durationMs: 400, kind: 'swipe' },
    { requestId: 'drag', snapshotId: 'current', startX: 0.25, startY: 0.5, endX: 0.75, endY: 0.5, holdMs: 200, durationMs: 500, kind: 'drag' },
  ]);
  assert.equal(node.status, 'completed');
  assert.equal(node.observationError.code, 'post_observation_failed');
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
  const result = await client.inputText({ requestId, snapshotId: 'tree', nodeId: 'n1', text: '广州美食攻略', mode: 'insert' });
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

test('动作完成后在同一工具期限内查询 settling；只派发一次，重连不重启采集', async t => {
  let posts = 0, queries = 0;
  const client = await serverClient(t, (request, response, body) => {
    if (request.method === 'POST') posts++; else queries++;
    const ready = queries === 2;
    answer(response, { requestId: body?.requestId || 'settle', status: 'completed', dispatchAttempted: true,
      goalVerified: false, observationStatus: ready ? 'ready' : 'settling', observationRetryAfterMs: 5,
      ...(ready ? { afterObservation: { snapshotId: 'new', actionable: true } } : {}) });
  });
  const result = await client.key({ key: 'BACK', requestId: 'settle', snapshotId: 'old' });
  assert.equal(result.status, 'completed'); assert.equal(result.observationStatus, 'ready');
  assert.equal(result.afterObservation.snapshotId, 'new'); assert.equal(posts, 1); assert.equal(queries, 2);
});

test('后观察查询断开、跨进程和等待期限耗尽，均保留已确认 completed', async t => {
  for (const mode of ['disconnect', 'epoch', 'timeout']) {
    let posts = 0;
    const client = await serverClient(t, (request, response) => {
      if (request.method === 'POST') posts++;
      if (request.method === 'GET' && mode === 'disconnect') { request.socket.destroy(); return; }
      answer(response, { requestId: 'settle', status: 'completed', dispatchAttempted: true, goalVerified: false,
        observationStatus: 'settling', observationRetryAfterMs: mode === 'timeout' ? 1000 : 5,
        ...(request.method === 'GET' && mode === 'epoch' ? { sessionEpoch: 'another-phone-process' } : {}) });
    });
    const result = await client.key({ key: 'BACK', requestId: 'settle', snapshotId: 'old' });
    assert.equal(result.status, 'completed'); assert.equal(result.sessionEpoch, 'test');
    assert.equal(result.observationStatus, 'unavailable'); assert.equal(result.observationError.code, 'observation_wait_interrupted');
    assert.equal(posts, 1);
  }
});

test('用户取消后观察等待会及时结束，仍不重复已完成的动作', async t => {
  const controller = new AbortController(); let posts = 0;
  const client = await serverClient(t, (request, response, body) => {
    if (request.method === 'POST') posts++;
    answer(response, { requestId: body.requestId, status: 'completed', dispatchAttempted: true,
      observationStatus: 'settling', observationRetryAfterMs: 1000 });
    setTimeout(() => controller.abort(new Error('user stopped waiting')), 10);
  });
  const result = await client.key({ key: 'HOME', requestId: 'cancel-wait', snapshotId: 'old' }, controller.signal);
  assert.equal(result.status, 'completed'); assert.equal(result.observationStatus, 'unavailable'); assert.equal(posts, 1);
});

test('命令与收尾各有期限，慢派发不消耗已经确认完成后的观察等待', async t => {
  let posts = 0, queries = 0;
  const client = await serverClient(t, async (request, response) => {
    await delay(300);
    if (request.method === 'POST') posts++; else queries++;
    answer(response, { requestId: 'phases', status: 'completed', dispatchAttempted: true,
      observationStatus: request.method === 'POST' ? 'settling' : 'ready', observationRetryAfterMs: 5,
      ...(request.method === 'GET' ? { afterObservation: { snapshotId: 'new', actionable: true } } : {}) });
  });
  const result = await client.key({ key: 'BACK', requestId: 'phases', snapshotId: 'old' });
  assert.equal(result.observationStatus, 'ready'); assert.equal(posts, 1); assert.equal(queries, 1);
});

test('收尾失败仍返回只读树与采样证据，不重发动作或自动重新观察', async t => {
  const paths = [];
  const client = await serverClient(t, (request, response) => {
    paths.push(request.url);
    answer(response, { requestId: 'partial', status: 'completed', dispatchAttempted: true,
      observationStatus: request.method === 'POST' ? 'settling' : 'unavailable', observationRetryAfterMs: 5,
      ...(request.method === 'GET' ? {
        afterObservation: { snapshotId: 'partial-tree', actionable: false },
        observationError: { code: 'layout_unsettled', message: 'still moving' },
        observationMeta: { samples: [{ attempt: 2, decision: 'sampling', change: 'geometry' }] },
      } : {}) });
  });
  const result = await client.key({ key: 'BACK', requestId: 'partial', snapshotId: 'old' });
  assert.equal(result.status, 'completed'); assert.equal(result.afterObservation.actionable, false);
  assert.equal(result.observationMeta.samples[0].change, 'geometry');
  assert.deepEqual(paths, ['/actions', '/actions/partial']);
});

test('ADB 后观察请求传递目标与来源，由手机端统一收敛，不污染普通观察', async t => {
  const paths = [];
  const client = await serverClient(t, (request, response) => {
    paths.push(request.url); answer(response, { observationStatus: 'ready', afterObservation: { snapshotId: 'new' } });
  });
  await client.observeAfterAction({ expectedPackage: 'target.app', originPackage: 'home.app' });
  await client.observe();
  assert.equal(paths[0], '/observe?settle=true&expectedPackage=target.app&originPackage=home.app');
  assert.equal(paths[1], '/observe');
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
  await client.openApp({ requestId: 'open', snapshotId: 'home', packageName: 'test.app' });
  await client.inputText({ requestId: 'input', snapshotId: 'input', nodeId: 'n1', text: '广州美食攻略', mode: 'insert' });
  assert.deepEqual(requests.map(r => r.kind), ['key', 'open_app', 'input_text']);
  assert.equal(requests[1].packageName, 'test.app');
});

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { PhoneClient, PhoneRequestError } from '../src/client/phone-client.mjs';

async function withServer(t, respond) {
  const server = createServer((request, response) => {
    const { status = 200, body, headers = {}, binary } = respond(request.url, request.method);
    response.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    response.end(binary ?? JSON.stringify(body));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  return new PhoneClient(`http://127.0.0.1:${server.address().port}`, 5000);
}

test('HTTP 健康不等于无障碍就绪；查询返回实际状态', async t => {
  let connected = false;
  const client = await withServer(t, path => ({ body: {
    protocolVersion: 1, sessionEpoch: 'epoch-1',
    ...(path === '/health' ? { status: 'ok' } : { accessibility: { connected }, capabilities: [] }),
  } }));
  assert.equal((await client.status()).capabilities.accessibility.connected, false);
  connected = true;
  assert.equal((await client.status()).capabilities.accessibility.connected, true);
});

test('截图传输保留二进制与几何信息，拒绝不匹配或缺失的元数据', async t => {
  // 此处验证传输的字节完整性；真实 PNG 编码在真机验证。
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const metadata = { protocolVersion: 1, kind: 'screenshot', mimeType: 'image/png', byteLength: png.length,
    image: { width: 574, height: 1280 }, imageToScreen: { scaleX: 1080 / 574, scaleY: 2408 / 1280 } };
  let omitMetadata = false;
  const client = await withServer(t, (path, method) => {
    assert.equal(path, '/screenshot');
    assert.equal(method, 'GET');
    return { binary: png, headers: { 'Content-Type': 'image/png',
      ...(omitMetadata ? {} : { 'X-Orbit-Metadata': JSON.stringify(metadata) }) } };
  });
  const result = await client.screenshot();
  assert(Buffer.from(result.data).equals(png));
  assert.equal(result.metadata.imageToScreen.scaleY, 2408 / 1280);
  metadata.byteLength += 1;
  await assert.rejects(client.screenshot(), /不完整/);
  omitMetadata = true;
  await assert.rejects(client.screenshot(), /缺少元数据/);
});

test('截图限流保留 retryAfterMs 且不自动重试', async t => {
  let requests = 0;
  const client = await withServer(t, () => {
    requests += 1;
    return { status: 429, body: { error: 'screenshot_rate_limited', message: '截图过快', retryAfterMs: 350 } };
  });
  await assert.rejects(client.screenshot(), error => error instanceof PhoneRequestError && error.status === 429 && error.retryAfterMs === 350);
  assert.equal(requests, 1);
});

test('截图超时覆盖读取图片响应体的阶段', async t => {
  const server = createServer((_request, response) => {
    response.writeHead(200, {
      'Content-Type': 'image/png', 'Content-Length': 8,
      'X-Orbit-Metadata': JSON.stringify({ protocolVersion: 1, kind: 'screenshot', mimeType: 'image/png', byteLength: 8 }),
    });
    response.flushHeaders();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const client = new PhoneClient(`http://127.0.0.1:${server.address().port}`, 50);
  await assert.rejects(client.screenshot(), error => ['TimeoutError', 'AbortError'].includes(error.name));
});

test('观察使用 POST 并保留快照，服务不可用时保留结构化错误', async t => {
  let ready = true;
  const client = await withServer(t, (path, method) => {
    assert.equal(path, '/observe');
    assert.equal(method, 'POST');
    return ready
      ? { body: { protocolVersion: 1, snapshotId: 'snapshot-1', nodes: [{ nodeId: 'n0', text: 'Orbit' }] } }
      : { status: 503, body: { error: 'accessibility_unavailable', message: '无障碍服务尚未连接。' } };
  });
  assert.equal((await client.observe()).snapshotId, 'snapshot-1');
  ready = false;
  await assert.rejects(client.observe(), error => error instanceof PhoneRequestError && error.status === 503 && error.code === 'accessibility_unavailable');
});

test('不兼容协议和 HTTP 错误不会被当成有效能力', async t => {
  let invalidProtocol = true;
  const client = await withServer(t, () => invalidProtocol
    ? { body: { protocolVersion: 2 } }
    : { status: 503, body: {} });
  await assert.rejects(client.status(), /协议版本/);
  invalidProtocol = false;
  await assert.rejects(client.status(), /HTTP 503/);
});

test('两次查询跨越进程重启时拒绝合并结果', async t => {
  const client = await withServer(t, path => ({ body: {
    protocolVersion: 1, sessionEpoch: path === '/health' ? 'old-process' : 'new-process',
  } }));
  await assert.rejects(client.status(), /进程已重启/);
});

test('手机未响应时按调用方配置超时，不无限等待', async t => {
  const server = createServer(() => {});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  const client = new PhoneClient(`http://127.0.0.1:${server.address().port}`, 50);
  await assert.rejects(client.status(), { name: 'TimeoutError' });
});


test('观察变化的诊断信息跨 HTTP 保留，便于录制定位事件来源', async t => {
  const diagnostics = { startVersion: 10, endVersion: 12, windowId: 1, events: [{ type: 'TYPE_WINDOW_CONTENT_CHANGED', packageName: 'launcher', windowId: 1 }] };
  const client = await withServer(t, () => ({ status: 409, body: { error: 'observation_changed', message: 'changed', diagnostics } }));
  await assert.rejects(client.observe(), error => {
    assert.deepEqual(error.diagnostics, diagnostics);
    return error.code === 'observation_changed';
  });
});

test('联合观察使用单次 POST 并解码图片，保留来源错误与并发时间线', async t => {
  const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const meta = { protocolVersion: 1, sessionEpoch: 'e', captureId: 'test', commitEligible: true, sourceMode: 'paired', stability: 'stable', consistency: 'paired_verified', dynamicRegions: [], accessibility: { snapshotId: 'tree' },
    screenshot: { metadata: { byteLength: bytes.length, mimeType: 'image/png' } }, errors: {},
    timings: { accessibility: { startedMs: 0, endedMs: 10 }, screenshot: { startedMs: 1, endedMs: 15 } } };
  const json = Buffer.from(JSON.stringify(meta));
  const framed = Buffer.concat([Buffer.from([json.length >>> 24, json.length >>> 16 & 255, json.length >>> 8 & 255, json.length & 255]), json, bytes]);
  const client = await withServer(t, (path, method) => {
    assert.equal(path, '/capture'); assert.equal(method, 'POST');
    return { binary: framed, headers: { 'Content-Type': 'application/octet-stream' } };
  });
  const capture = await client.fusedCapture();
  assert.deepEqual(capture.screenshot.data, new Uint8Array(bytes));
  assert.equal(capture.accessibility.snapshotId, 'tree');
  assert(capture.timings.screenshot.startedMs < capture.timings.accessibility.endedMs);
});

test('联合采集接受独立的观察期限，仍响应调用方取消', async t => {
  const server = createServer((_request, response) => {
    setTimeout(() => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ protocolVersion: 1, captureId: 'test', commitEligible: true, sourceMode: 'accessibility_only', stability: 'stable', consistency: 'single_source', dynamicRegions: [], accessibility: { snapshotId: 'tree' }, errors: {}, timings: {} }));
    }, 30);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const client = new PhoneClient(`http://127.0.0.1:${server.address().port}`, 5);
  assert.equal((await client.fusedCapture(undefined, 1000)).accessibility.snapshotId, 'tree');
  const abort = new AbortController();
  const pending = client.fusedCapture(abort.signal, 1000);
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});

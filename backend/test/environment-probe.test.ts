import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { probeEndpoint, probeFactory } from '../src/environment/probe.js';
import { EnvironmentManager } from '../src/environment/manager.js';
import type { EnvironmentKind, EnvironmentFactory, HealthReport } from '../src/environment/types.js';
import type { ComputerDriver } from '../src/computer/driver.js';
import type { BrowserDriver } from '../src/browser/driver.js';
import type { PhoneRuntimeHandle } from '../src/agent/phone-runtime-handle.js';
import { defaultFactories } from '../src/workspace/prepare-agent.js';
import { createWorkspaceServer, type UiConfig } from '../src/workspace/http-server.js';
import { SessionRegistry } from '../src/workspace/session-registry.js';

/** 本地 HTTP 桩：随机端口监听，返回 base URL；close 先断残留连接再关服务。 */
function listen(handler: (request: IncomingMessage, response: ServerResponse) => void): Promise<{ base: string; close(): Promise<void> }> {
  return new Promise(resolve => {
    const server = createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      assert(address && typeof address !== 'string');
      resolve({
        base: `http://127.0.0.1:${address.port}`,
        close: () => new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()); }),
      });
    });
  });
}

/** 取一个确定无监听的端口（listen 后立即 close）：对它发起连接必然 ECONNREFUSED。 */
async function refusedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}

/** 探测桩工厂：只带 descriptor + probe，create 永不调用。 */
function stubFactory(kind: EnvironmentKind, label: string, probe?: (signal?: AbortSignal) => Promise<HealthReport>): EnvironmentFactory<never> {
  return {
    descriptor: { kind, label, endpoint: `stub://${kind}` },
    ...(probe ? { probe } : {}),
    create: () => { throw new Error('探测桩不创建驱动。'); },
  };
}

function cannedReport(kind: EnvironmentKind, status: HealthReport['status']): HealthReport {
  return { kind, label: kind, endpoint: `stub://${kind}`, status, probedAt: new Date().toISOString() };
}

test('probeEndpoint：HTTP 任何应答（200/401/405/404）都是 healthy', async () => {
  const stub = await listen((request, response) => {
    if (request.url === '/ok') { response.writeHead(200); response.end(); }
    else if (request.url === '/unauth') { response.writeHead(401); response.end(); }
    else if (request.url === '/method') { response.writeHead(405); response.end(); }
    else { response.writeHead(404); response.end(); }
  });
  try {
    for (const path of ['/ok', '/unauth', '/method', '/whatever']) {
      const report = await probeEndpoint({ kind: 'computer', label: 'Computer 沙盒', endpoint: `${stub.base}${path}` });
      assert.equal(report.status, 'healthy');
      assert.equal(report.detail, undefined);
      assert.equal(report.kind, 'computer');
      assert.equal(report.endpoint, `${stub.base}${path}`);
      assert(!Number.isNaN(Date.parse(report.probedAt)));
    }
  } finally {
    await stub.close();
  }
});

test('probeEndpoint：连接拒绝返回 unavailable 且 detail 带错误信息', async () => {
  const port = await refusedPort();
  const report = await probeEndpoint({ kind: 'browser', label: 'Browser 沙盒', endpoint: `http://127.0.0.1:${port}` });
  assert.equal(report.status, 'unavailable');
  assert(report.detail && report.detail.length > 0);
  assert.match(report.detail, /fetch failed|ECONNREFUSED/i);
});

test('probeEndpoint：服务收请求不响应时按预算超时返回 unavailable', async () => {
  const stub = await listen(() => { /* 收请求不响应 */ });
  try {
    // 短 timeout 桩：caller 信号 100ms 与内置 3s 预算取 any，先到先中止。
    const report = await probeEndpoint({ kind: 'phone', label: '手机设备', endpoint: stub.base }, AbortSignal.timeout(100));
    assert.equal(report.status, 'unavailable');
    assert(report.detail && report.detail.length > 0);
  } finally {
    await stub.close();
  }
});

test('probeFactory：缺省回退 probeEndpoint，probe 抛错归入该条目 unavailable 不外抛', async () => {
  const stub = await listen((_request, response) => { response.writeHead(200); response.end(); });
  try {
    const fallback = await probeFactory({ descriptor: { kind: 'computer', label: 'Computer 沙盒', endpoint: stub.base } });
    assert.equal(fallback.status, 'healthy');

    const boom = await probeFactory({
      descriptor: { kind: 'browser', label: 'Browser 沙盒', endpoint: 'stub://browser' },
      probe: async () => { throw new Error('探测实现崩溃'); },
    });
    assert.equal(boom.status, 'unavailable');
    assert.match(boom.detail ?? '', /探测实现崩溃/);
    assert.equal(boom.kind, 'browser');
  } finally {
    await stub.close();
  }
});

test('probeAll：三工厂并行探测，失败不连坐，顺序稳定 computer/browser/phone', async () => {
  const manager = new EnvironmentManager(
    stubFactory('computer', 'Computer 沙盒', async () => cannedReport('computer', 'healthy')),
    stubFactory('browser', 'Browser 沙盒', async () => ({ ...cannedReport('browser', 'unavailable'), detail: 'Steel 不可达' })),
    stubFactory('phone', '手机设备', async () => {
      await new Promise(resolve => setTimeout(resolve, 20)); // 慢探测：并行下不拖垮其余条目
      return cannedReport('phone', 'healthy');
    }) as EnvironmentFactory<PhoneRuntimeHandle>,
  );
  const reports = await manager.probeAll();
  assert.deepEqual(reports.map(report => report.kind), ['computer', 'browser', 'phone']);
  assert.equal(reports[0].status, 'healthy');
  assert.equal(reports[1].status, 'unavailable');
  assert.equal(reports[1].detail, 'Steel 不可达');
  assert.equal(reports[2].status, 'healthy');
});

test('defaultFactories 的 phone probe：/health + /capabilities 会话一致 → healthy', async () => {
  const epoch = 'probe-epoch-1';
  const stub = await listen((request, response) => {
    // 形状对照 phone-client.d.mts 的 PhoneStatus：sessionEpoch 一致 + accessibility.connected。
    if (request.url === '/health') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ protocolVersion: 2, sessionEpoch: epoch, status: 'ok' }));
    } else if (request.url === '/capabilities') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ protocolVersion: 2, sessionEpoch: epoch, accessibility: { connected: true }, capabilities: [] }));
    } else {
      response.writeHead(404); response.end();
    }
  });
  try {
    const factories = defaultFactories({
      phoneAddress: stub.base, phoneRequestTimeoutMs: 1000,
      phoneDevice: { serial: 'probe-test', generation: 0 }, ensureDevice: async () => {},
    });
    const report = await factories.phone.probe?.();
    assert(report);
    assert.equal(report.status, 'healthy');
    assert.equal(report.kind, 'phone');
    assert.equal(report.endpoint, stub.base);
  } finally {
    await stub.close();
  }
});

test('defaultFactories 的 phone probe：不可达地址 → unavailable + detail', async () => {
  const port = await refusedPort();
  const factories = defaultFactories({
    phoneAddress: `http://127.0.0.1:${port}`, phoneRequestTimeoutMs: 1000,
    phoneDevice: { serial: 'probe-test', generation: 0 }, ensureDevice: async () => {},
  });
  const report = await factories.phone.probe?.();
  assert(report);
  assert.equal(report.status, 'unavailable');
  assert(report.detail && report.detail.length > 0);
});

test('GET /api/environments 返回 200 + 三条目 JSON（失败不连坐）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orbit-envprobe-'));
  const registry = new SessionRegistry({
    root: dir,
    model: 'm',
    models: [{ id: 'm', name: 'M', api: 'openai-responses', input: ['text'], thinkingLevels: ['off'], supportsFast: false }],
    eventRetention: 100,
    observationRetention: 10,
    prepareAgent: async () => { throw new Error('unused'); },
  });
  const config: UiConfig = {
    host: '127.0.0.1', port: 0, browserApplication: 'Google Chrome', phoneAddress: 'http://127.0.0.1:8765',
    phoneDevicePort: 8765, phoneRequestTimeoutMs: 5000, eventRetention: 100, observationRetention: 10,
    heartbeatMs: 10_000, maxRequestBytes: 65_536,
  };
  const app = createWorkspaceServer(registry, config, {
    environments: {
      computer: stubFactory('computer', 'Computer 沙盒', async () => cannedReport('computer', 'healthy')) as EnvironmentFactory<ComputerDriver>,
      browser: stubFactory('browser', 'Browser 沙盒', async () => cannedReport('browser', 'unavailable')) as EnvironmentFactory<BrowserDriver>,
      phone: stubFactory('phone', '手机设备', async () => cannedReport('phone', 'healthy')) as EnvironmentFactory<PhoneRuntimeHandle>,
    },
  });
  await new Promise<void>(resolve => app.server.listen(0, '127.0.0.1', resolve));
  try {
    const address = app.server.address();
    assert(address && typeof address !== 'string');
    const response = await fetch(`http://127.0.0.1:${address.port}/api/environments`);
    assert.equal(response.status, 200);
    const reports = await response.json() as HealthReport[];
    assert.deepEqual(reports.map(entry => entry.kind), ['computer', 'browser', 'phone']);
    assert.deepEqual(reports.map(entry => entry.status), ['healthy', 'unavailable', 'healthy']);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp as mkdtempAsync, rm } from 'node:fs/promises';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PhoneScreenshotStaging, SCREENSHOT_STAGING_DIR } from '../src/phone-observation/screenshot-staging.js';
import { looksLikeConnectionFailure } from '../src/phone-observation/tools.js';
import { ObservationRuntime } from '../src/phone-observation/runtime.js';
import { createDeferredPhoneTools } from '../src/phone-observation/tools.js';
import { PhoneRuntimeHandle } from '../src/agent/phone-runtime-handle.js';
import type { DeviceIdentity } from '../src/agent/phone-runtime-handle.js';
import { createPhoneRuntime } from '../src/agent/phone-runtime.js';
import { createServer, type ServerResponse } from 'node:http';
import type { PhoneClient, PhoneScreenshot, ScreenCapture, ScreenshotMetadata } from '@orbit/phone-host';
import type { PhoneActionQueue } from '../src/devices/phone-action-queue.js';

const PNG_MAGIC = [137, 80, 78, 71];

function screenshot(overrides: Partial<ScreenshotMetadata> = {}): PhoneScreenshot {
  const metadata: ScreenshotMetadata = { protocolVersion: 2, sessionEpoch: 'epoch', snapshotId: 'snap-1', kind: 'screenshot',
    displayId: 0, capturedAt: 'now', capturedUptimeMs: 0, captureMs: 1, processingMs: 1,
    scope: 'display', mimeType: 'image/png', byteLength: 8, screen: { width: 100, height: 200, rotation: 0 },
    image: { width: 50, height: 100 }, crop: { left: 0, top: 0, right: 100, bottom: 200 },
    imageToScreen: { offsetX: 0, offsetY: 0, scaleX: 2, scaleY: 2 }, ...overrides };
  return { metadata, data: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]) };
}

test('PhoneScreenshotStaging 落盘成功：文件存在、PNG 魔数、路径含会话与截图 ID', async () => {
  const root = await mkdtempAsync(join(tmpdir(), 'orbit-staging-'));
  try {
    const staging = new PhoneScreenshotStaging('conv-42', root);
    const saved = await staging.persist(screenshot());
    assert.ok(saved, '返回落盘路径');
    assert.ok(saved!.includes('conv-42'), '路径含 sessionId');
    assert.ok(saved!.includes('snap-1'), '路径含 snapshotId');
    assert.ok(saved!.endsWith('.png'));
    assert.ok(existsSync(saved!), '文件已落盘');
    const bytes = readFileSync(saved!);
    assert.deepEqual([...bytes.subarray(0, 4)], PNG_MAGIC, 'PNG 魔数');
    assert.equal(bytes.length, 8);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('PhoneScreenshotStaging 落盘失败返回 undefined 且不抛出', () => {
  // 注入一个「文件」路径当根目录：mkdir 必失败且不可创建。
  const outer = mkdtempSync(join(tmpdir(), 'orbit-staging-block-'));
  const blocker = join(outer, 'occupied');
  writeFileSync(blocker, 'not-a-dir');
  try {
    const staging = new PhoneScreenshotStaging('conv-1', join(blocker, 'nested', 'deeper'));
    return staging.persist(screenshot()).then(saved => {
      assert.equal(saved, undefined, 'best-effort：失败返回 undefined');
    });
  } finally { rmSync(outer, { recursive: true, force: true }); }
});

test('SCREENSHOT_STAGING_DIR 与 Browser 暂存目录同款相对路径', () => {
  assert.equal(SCREENSHOT_STAGING_DIR, '.data/phone-screenshots');
});

test('looksLikeConnectionFailure：连接类失败为真，其它失败为假', () => {
  for (const positive of ['fetch failed', 'ECONNREFUSED 127.0.0.1:8765', 'request timeout after 5000ms',
    'socket hang up', 'adb forward 失效', 'tunnel closed', '等待超时', '连接已断开']) {
    assert.equal(looksLikeConnectionFailure(positive), true, positive);
  }
  for (const negative of ['请先在手机上启用 Orbit Phone 无障碍服务。', '手机端需要升级以支持稳定性验证观察，请运行设备更新脚本。', '无障碍服务未绑定', '']) {
    assert.equal(looksLikeConnectionFailure(negative), false, negative);
  }
});

test('phone_unavailable：连接类失败含重建指引，非连接失败不含', async () => {
  const context = {} as never;
  const makeTools = (error: Error) => {
    const handle = new PhoneRuntimeHandle({
      phoneAddress: 'http://127.0.0.1:8765', phoneRequestTimeoutMs: 1000,
      identity: () => ({ serial: 'usb-1', generation: 0 }),
      ensureDevice: async () => { throw error; },
    });
    return createDeferredPhoneTools(handle);
  };
  const [observe] = makeTools(new Error('fetch failed'));
  const connection = await observe.execute('r1', {}, new AbortController().signal, undefined, context);
  const text = connection.content.find(part => part.type === 'text');
  assert(text?.type === 'text');
  assert.match(text.text, /手机不可用：fetch failed/);
  assert.match(text.text, /重建隧道与 ADB 转发/);
  assert.match(text.text, /127\.0\.0\.1:15555/);

  const [observeOther] = makeTools(new Error('无障碍服务未绑定'));
  const other = await observeOther.execute('r2', {}, new AbortController().signal, undefined, context);
  const otherText = other.content.find(part => part.type === 'text');
  assert(otherText?.type === 'text');
  assert.match(otherText.text, /^手机不可用：无障碍服务未绑定。可先用联网工具/);
  assert.doesNotMatch(otherText.text, /重建隧道/);
});

function observationFixture(capture: ScreenCapture, persister?: { persist(s: PhoneScreenshot): Promise<string | undefined> }) {
  let persisted = 0;
  const client = { capture: async () => capture, commitCapture: async () => ({ valid: true }) } as unknown as PhoneClient;
  const phone = { tap: async () => ({ status: 'completed' }) } as unknown as PhoneActionQueue;
  const instrumented: typeof persister = persister && {
    async persist(s: PhoneScreenshot) { persisted++; return persister.persist(s); },
  };
  const runtime = new ObservationRuntime(client, phone, 1000, true, instrumented);
  return { runtime, count: () => persisted };
}

test('ObservationRuntime 有 persister 时 observe 触发一次 persist；无 persister 行为不变', async () => {
  const capture: ScreenCapture = { protocolVersion: 2, sessionEpoch: 'epoch', captureId: 'cap-1', commitEligible: true,
    stability: 'stable', inputFocusVerified: true, dynamicRegions: [],
    screenshot: screenshot({ snapshotId: 'snap-9' }), timings: { elapsedMs: 1, attempts: 1 } };
  const paths: (string | undefined)[] = [];
  const withPersister = observationFixture(capture, { async persist(s: PhoneScreenshot) { paths.push(`staged/${s.metadata.snapshotId}.png`); return paths.at(-1); } });
  const { observation } = await withPersister.runtime.observe();
  assert.equal(observation.observationId, 'cap-1');
  assert.equal(withPersister.count(), 1, 'observe 触发一次 persist');
  assert.deepEqual(paths, ['staged/snap-9.png']);
  // persister 抛异常也不影响观察（runtime 双保险吞掉）。
  const throwing = observationFixture(capture, { persist: () => Promise.reject(new Error('disk on fire')) });
  const still = await throwing.runtime.observe();
  assert.equal(still.observation.observationId, 'cap-1', '落盘异常不冒泡');

  const bare = observationFixture(capture);
  const unchanged = await bare.runtime.observe();
  assert.equal(unchanged.observation.observationId, 'cap-1');
  assert.equal(bare.count(), 0, '无 persister 不触发 persist');
});

test('createPhoneRuntime 接线：persister 进 ObservationRuntime，observe 触发落盘', async () => {
  const capture: ScreenCapture = { protocolVersion: 2, sessionEpoch: 'epoch', captureId: 'cap-1', commitEligible: true,
    stability: 'stable', inputFocusVerified: true, dynamicRegions: [],
    screenshot: screenshot({ snapshotId: 'snap-7' }), timings: { elapsedMs: 1, attempts: 1 } };
  const persisted: string[] = [];
  const client = {
    status: async () => ({ health: { sessionEpoch: 'epoch' },
      capabilities: { sessionEpoch: 'epoch', accessibility: { connected: true }, capabilities: ['screen_capture', 'input_text'] } }),
    capture: async () => capture, commitCapture: async () => ({ valid: true }),
  } as unknown as PhoneClient;
  // 生产接线的目标片段：handle.initialize 无 createRuntime 时以 createPersister() 传给 createPhoneRuntime。
  const runtime = await createPhoneRuntime(client, { persister: { async persist(s: PhoneScreenshot) {
    persisted.push(s.metadata.snapshotId); return `staged/${s.metadata.snapshotId}.png`; } } });
  const { observation } = await runtime.observe();
  assert.equal(observation.observationId, 'cap-1');
  assert.deepEqual(persisted, ['snap-7'], '生产路径：观察一次即落盘一次');
});

test('handle 接缝：无 createRuntime 时 createPersister 真进链路，换机重建再取', async () => {
  // 本地 HTTP server 桩手机端：/health + /capabilities（status()）与 /capture + /capture/commit（observe()）。
  const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const reply = (response: ServerResponse, body: unknown) =>
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  let snapshotCounter = 0;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (url.pathname === '/health') return reply(response, { protocolVersion: 2, sessionEpoch: 'e', status: 'ok' });
    if (url.pathname === '/capabilities')
      return reply(response, { protocolVersion: 2, sessionEpoch: 'e', accessibility: { connected: true }, capabilities: ['screen_capture'] });
    if (url.pathname === '/capture') {
      snapshotCounter++;
      const snapshotId = `snap-${snapshotCounter}`;
      // 二进制协议：4 字节元数据长度 + 元数据 JSON（capture 信封内嵌 screenshot.metadata）+ PNG 数据。
      const captureEnvelope = { protocolVersion: 2, sessionEpoch: 'e', captureId: snapshotId, commitEligible: true,
        stability: 'stable', inputFocusVerified: true, dynamicRegions: [],
        screenshot: { metadata: { ...screenshot().metadata, snapshotId, byteLength: png.length } },
        timings: { elapsedMs: 1, attempts: 1 } };
      const meta = Buffer.from(JSON.stringify(captureEnvelope));
      const head = Buffer.alloc(4); head.writeUInt32BE(meta.length);
      response.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(Buffer.concat([head, meta, Buffer.from(png)]));
      return;
    }
    if (url.pathname === '/capture/commit') return reply(response, { protocolVersion: 2, sessionEpoch: 'e', valid: true });
    response.writeHead(404).end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert(address && typeof address !== 'string');
  const device: DeviceIdentity = { serial: 'usb-1', generation: 0 };
  const persistEvents: string[] = [];
  let persisterCalls = 0;
  try {
    const handle = new PhoneRuntimeHandle({
      phoneAddress: `http://127.0.0.1:${address.port}`, phoneRequestTimeoutMs: 5000,
      identity: () => ({ serial: device.serial, generation: device.generation }),
      ensureDevice: async () => {},
      // 无 createRuntime：走生产 initialize 分支，createPersister 必须生效。
      createPersister: () => { persisterCalls++; return { async persist(s: PhoneScreenshot) {
        persistEvents.push(s.metadata.snapshotId); return `staged/${s.metadata.snapshotId}.png`; } }; },
    });
    await (await handle.tool('phone_observe')).execute('r1', {}, undefined, undefined, {} as never);
    // 换机重建：第二次初始化再取一次 persister，同一工厂闭包目录不变。
    device.serial = 'usb-2'; device.generation++;
    await (await handle.tool('phone_observe')).execute('r2', {}, undefined, undefined, {} as never);
    assert.equal(persisterCalls, 2, '两次初始化各取一次 persister');
    assert.deepEqual(persistEvents, ['snap-1', 'snap-2'], '两次观察都真实落盘且 snapshotId 各不相同');
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

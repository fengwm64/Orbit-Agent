import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ObservationStore } from '../src/workspace/observations.js';
import { visibleObservation, visibleResult } from '../src/diagnostics/tool-observation.js';
import { writeSessionEvent } from '../src/agent/events.js';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Workspace } from '../src/workspace/workspace.js';
import { createWorkspaceServer } from '../src/workspace/http-server.js';
import { createOrbitSession } from '../src/agent/create-session.js';
import { Type } from 'typebox';
import { SessionRegistry } from '../src/workspace/session-registry.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const observation = {
  kind: 'phone_observation', observationId: 'obs-1', capturedAt: '2026-11-06T00:00:00Z',
  actionable: true, inputFocusVerified: false, summary: '当前手机观察', screenshotAvailable: true, stability: 'stable',
  screen: { width: 1080, height: 2408, rotation: 0 }, image: { width: 574, height: 1280 },
};
const modelObservation = { observationId: 'obs-1', image: observation.image,
  actionable: true, inputFocusVerified: false, stability: 'stable' };
const imagePart = { type: 'image' as const, mimeType: 'image/png', data: 'aGVsbG8=' };
const result = (value: unknown, options: { image?: boolean; summary?: unknown; capture?: unknown } = {}) => ({
  content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value) },
    ...(options.image ? [imagePart] : [])],
  details: { summary: options.summary ?? value, ...(options.capture ? { capture: options.capture } : {}) },
});

test('工作台从 details.summary 提取观察与截图，不暴露诊断树', () => {
  const value = result(modelObservation, { image: true, summary: observation, capture: { nodes: [{ text: 'private-tree' }] } });
  const visible = visibleObservation(value)!;
  assert.equal(visible.observationId, 'obs-1');
  assert.deepEqual(visible.image, { width: 574, height: 1280 });
  assert.deepEqual(visible.screenshot, { mimeType: 'image/png', data: 'aGVsbG8=' });
  assert(!JSON.stringify(visible).includes('private-tree'));
  const after = visibleObservation(result({ status: 'completed' },
    { summary: { status: 'completed', afterObservation: observation } }))!;
  assert.equal(after.observationId, 'obs-1');
  assert.equal(visibleObservation(result({ status: 'completed' })), undefined);
  assert.equal(visibleObservation({ content: [{ type: 'text', text: 'not-json' }] }), undefined);
});

test('工作台结果读取 details.summary，不回退到诊断树', () => {
  const value = result(modelObservation, { summary: observation, capture: { kind: 'ui_tree', nodes: 42 } });
  assert.deepEqual(visibleResult(value), observation);
  assert(!JSON.stringify(visibleResult(value)).includes('ui_tree'));
});

test('显示缓存有界、脱敏，不修改模型原始结果；过期和清空不冒充新快照', () => {
  const store = new ObservationStore(2, ['test-secret']);
  const visible = visibleObservation(result(modelObservation, { summary: { ...observation, summary: 'test-secret' } }))!;
  const reference = store.add('call|1', visible);
  assert.equal(reference.id, 'call|1');
  assert.equal(reference.observationId, 'obs-1');
  assert.equal(store.get('call|1')!.summary, '[REDACTED]');
  const display = store.get('call|1')!;
  assert.equal(display.observationId, 'obs-1');
  assert.equal(display.capturedAt, observation.capturedAt);
  store.add('call2', visible); store.add('call3', visible);
  assert.equal(store.get('call|1'), undefined); assert(store.get('call2'));
  store.retain(new Set(['call3']));
  assert.equal(store.get('call2'), undefined); assert(store.get('call3'));
  store.clear(); assert.equal(store.get('call3'), undefined);
});

test('CLI 保留轻量摘要；工作台显式订阅时附带观察', () => {
  const value = result(modelObservation, { image: true, summary: observation, capture: { nodes: 1 } });
  const event = { type: 'tool_execution_end' as const, toolCallId: 'call1', toolName: 'phone_observe', result: value, isError: false };
  let fields: Record<string, unknown> = {};
  const write = (_event: string, value = {}) => { fields = value; };
  writeSessionEvent(event, write);
  assert.equal(fields.observation, undefined);
  assert.deepEqual(fields.result, observation);
  writeSessionEvent(event, write, { includeObservations: true });
  assert.equal((fields.observation as Record<string, unknown> | undefined)?.observationId, 'obs-1');
  assert.deepEqual(fields.result, observation);
});

test('真实 Pi 观察变为懒加载引用；内存淘汰后仍可从持久化 HTTP 读取', { timeout: 10000 }, async t => {
  let requests = 0;
  const upstream = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      requests++;
      const item = requests % 2 ? { type: 'function_call', id: `fc_${requests}`, call_id: `call_${requests}`,
        name: 'phone_observe', arguments: '{}', status: 'completed' } : { type: 'message', id: `msg_${requests}`, role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: '观察完成', annotations: [] }] };
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.end([
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { id: `resp_${requests}`, status: 'completed', output: [item] } },
      ].map(value => `data: ${JSON.stringify(value)}\n\n`).join(''));
    });
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  const upstreamAddress = upstream.address(); assert(upstreamAddress && typeof upstreamAddress !== 'string');
  const root = await mkdtemp(join(tmpdir(), 'orbit-observations-'));
  const registry = new SessionRegistry({ root, model: 'gpt-6-luna', eventRetention: 1000, observationRetention: 1,
    prepareAgent: (_workspace, _signal, _modelId, write, sessionManager) => createOrbitSession({ apiKey: 'local-test-key', baseUrl: `http://127.0.0.1:${upstreamAddress.port}/v1`, modelId: 'gpt-6-luna' },
      [{ name: 'phone_observe', label: '观察', description: '测试观察', parameters: Type.Object({}), execute: async () => (
        result(modelObservation, { image: true, summary: observation, capture: { kind: 'ui_tree', nodes: 999 } })) }],
      { sessionManager, onDiagnostic: write }),
  });
  const id = registry.list()[0].id;
  const workspace = registry.get(id)!;
  const app = createWorkspaceServer(registry, { host: '127.0.0.1', port: 0, browserApplication: 'Google Chrome', phoneAddress: 'http://127.0.0.1:8765',
    phoneDevicePort: 8765, phoneRequestTimeoutMs: 5000, eventRetention: 1000, observationRetention: 1, heartbeatMs: 1000, maxRequestBytes: 1000 });
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  const address = app.server.address(); assert(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const run = () => new Promise<void>(resolve => {
    const unsubscribe = workspace.subscribe(event => { if (event.event === 'workspace_state' && event.busy === false) { unsubscribe(); resolve(); } });
    workspace.submit('观察');
  });
  const urlOf = (reference: any) => `${base}/api/conversations/${id}/observations/${encodeURIComponent(reference.id)}`;
  try {
    await run();
    const first = workspace.eventsAfter(0).find(event => event.event === 'tool_execution_end')!.observation as any;
    assert.equal(first.observationId, 'obs-1');
    assert(!JSON.stringify(first).includes('999'));
    const response = await fetch(urlOf(first)); assert.equal(response.status, 200);
    const display = await response.json();
    assert.equal(display.observationId, 'obs-1');
    assert.equal(display.screenshot.data, 'aGVsbG8=');
    assert.equal(requests, 2);
    await run(); assert.equal((await fetch(urlOf(first))).status, 200);
    const second = workspace.eventsAfter(0).filter(event => event.event === 'tool_execution_end').at(-1)!.observation;
    assert.equal((await fetch(urlOf(second))).status, 200);
    registry.create(); assert.equal((await fetch(urlOf(second))).status, 200);
  } finally {
    await app.close(); upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve()));
  }
});

test('浏览器观察与动作引用携带页面元数据，PNG 独立存储', () => {
  const page = { title: 'Orbit', url: 'https://example.com/', tab: 't2', tabs: [{ tab: 't2' }],
    dialog: { id: 'd-1', type: 'alert' }, epoch: 7, image: { width: 111, height: 222 } };
  const store = new ObservationStore(1, []);
  for (const summary of [{ kind: 'browser_observation', ...page }, { kind: 'browser_act', observation: page }]) {
    const browser = visibleObservation(result(summary, { image: true }))!;
    assert.match(browser.observationId, /^browser-7-[a-f0-9]{8}$/);
    assert.equal(browser.kind, 'browser');
    assert.equal(browser.summary, 'Orbit · https://example.com/');
    assert.deepEqual(browser.image, page.image);
    const reference = store.add('browser-call', browser);
    assert.equal(reference.kind, 'browser');
    assert.deepEqual(reference.dialog, page.dialog);
    assert.deepEqual(reference.tabs, page.tabs);
    assert.equal(reference.url, page.url);
    assert(!('screenshot' in reference));
    assert.deepEqual(store.get(reference.id)?.screenshot, { mimeType: 'image/png', data: imagePart.data });
  }
  const noImage = visibleObservation(result({ kind: 'browser_act', observation: { tabs: [] } }))!;
  assert.deepEqual(noImage.image, { width: 1280, height: 720 });
  assert.equal(noImage.screenshotAvailable, false);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PhoneObservation } from '@orbit/phone-host';
import { ObservationStore } from '../src/workspace/observations.js';
import { toolObservation } from '../src/diagnostics/tool-observation.js';
import { writeSessionEvent } from '../src/agent/events.js';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Workspace } from '../src/workspace/workspace.js';
import { createWorkspaceServer } from '../src/workspace/http-server.js';
import { createOrbitSession } from '../src/agent/create-session.js';
import { Type } from 'typebox';

const observation: PhoneObservation = {
  protocolVersion: 1, sessionEpoch: 'test', snapshotId: 'snap-1', capturedAt: '2026-11-06T00:00:00Z',
  windowId: 1, contentVersion: 1, captureMs: 20, packageName: 'test.app', screen: { width: 1080, height: 2408, rotation: 0 },
  visitedNodes: 1, truncated: false, nodes: [{ nodeId: 'n1', parentId: null, className: 'TextView', resourceId: 'test.app/id/input',
    bounds: { left: 0, top: 100, right: 500, bottom: 200 }, text: 'private-password', description: 'private-description', hint: 'private-hint',
    enabled: true, editable: true, clickable: true, password: true, scrollable: false, checkable: false, checked: false }],
};
const content = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });

test('只提取已有的节点观察或动作后观察，不将摘要、截图或应用字段误认作观察', () => {
  assert.deepEqual(toolObservation(content({ ...observation, kind: 'ui_tree' })), { ...observation, kind: 'ui_tree' });
  assert.deepEqual(toolObservation(content({ status: 'completed', afterObservation: observation })), observation);
  assert.equal(toolObservation(content({ nodes: 1, snapshotId: 'summary' })), undefined);
  assert.equal(toolObservation(content({ kind: 'screenshot', screen: observation.screen })), undefined);
  assert.equal(toolObservation({ content: [{ type: 'text', text: 'not-json' }, { type: 'image' }] }), undefined);
});

test('显示缓存有界、隐藏密码并脱敏，不修改模型原始结果；过期和清空不冒充新快照', () => {
  const store = new ObservationStore(2, ['test-secret']);
  const reference = store.add('call|1', { ...observation, appName: 'test-secret' });
  assert.equal(reference.id, 'call|1'); assert.equal(reference.nodes, 1); assert.equal(reference.appName, '[REDACTED]');
  const display = store.get('call|1')!;
  assert.equal(display.snapshotId, observation.snapshotId); assert.equal(display.capturedAt, observation.capturedAt);
  assert.equal(display.nodes[0].text, null); assert.equal(display.nodes[0].description, null); assert.equal(display.nodes[0].hint, null);
  assert.equal(observation.nodes[0].text, 'private-password');
  store.add('call2', observation); store.add('call3', observation);
  assert.equal(store.get('call|1'), undefined); assert(store.get('call2'));
  store.retain(new Set(['call3']));
  assert.equal(store.get('call2'), undefined); assert(store.get('call3'));
  store.clear(); assert.equal(store.get('call3'), undefined);
});

test('CLI 保留轻量摘要；工作台显式订阅时附带显示观察', () => {
  const result = { ...content(observation), details: { summary: { nodes: 1 } } };
  const event = { type: 'tool_execution_end' as const, toolCallId: 'call1', toolName: 'phone_observe', result, isError: false };
  let fields: Record<string, unknown> = {};
  const write = (_event: string, value = {}) => { fields = value; };
  writeSessionEvent(event, write);
  assert.equal(fields.observation, undefined); assert.deepEqual(fields.result, { nodes: 1 });
  writeSessionEvent(event, write, { includeObservations: true });
  assert.deepEqual(fields.observation, observation); assert.deepEqual(fields.result, { nodes: 1 });
});

test('真实 Pi 观察经工作台变为懒加载引用；HTTP 保留原快照，淘汰或清空后明确返回 410', { timeout: 10000 }, async () => {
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
  const workspace = new Workspace({ model: 'gpt-6-luna', eventRetention: 1000, observationRetention: 1,
    prepareAgent: () => createOrbitSession({ apiKey: 'local-test-key', baseUrl: `http://127.0.0.1:${upstreamAddress.port}/v1`, modelId: 'gpt-6-luna' },
      [{ name: 'phone_observe', label: '观察', description: '测试观察', parameters: Type.Object({}), execute: async () => ({ ...content(observation), details: { summary: { nodes: observation.nodes.length } } }) }]),
  });
  const app = createWorkspaceServer(workspace, { host: '127.0.0.1', port: 0, browserApplication: 'Google Chrome', phoneAddress: 'http://127.0.0.1:8765',
    phoneDevicePort: 8765, phoneRequestTimeoutMs: 5000, eventRetention: 1000, observationRetention: 1, heartbeatMs: 1000, maxRequestBytes: 1000 });
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  const address = app.server.address(); assert(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const run = () => new Promise<void>(resolve => {
    const unsubscribe = workspace.subscribe(event => { if (event.event === 'workspace_state' && event.busy === false) { unsubscribe(); resolve(); } });
    workspace.submit('观察');
  });
  const urlOf = (reference: any) => `${base}/api/observations/${encodeURIComponent(reference.id)}`;
  try {
    await run();
    const first = workspace.eventsAfter(0).find(event => event.event === 'tool_execution_end')!.observation as any;
    assert.equal(first.nodes, 1); assert(!JSON.stringify(first).includes('private-password'));
    const response = await fetch(urlOf(first)); assert.equal(response.status, 200);
    const display = await response.json(); assert.equal(display.snapshotId, 'snap-1'); assert.equal(display.nodes[0].text, null);
    assert.equal(requests, 2); // 查看历史节点不引入额外工具执行或模型请求。
    await run(); assert.equal((await fetch(urlOf(first))).status, 410);
    const second = workspace.eventsAfter(0).filter(event => event.event === 'tool_execution_end').at(-1)!.observation;
    assert.equal((await fetch(urlOf(second))).status, 200);
    await workspace.reset(); assert.equal((await fetch(urlOf(second))).status, 410);
  } finally {
    await app.close(); upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve()));
  }
});

test('融合组件只在显示边界转为布局节点，原图与原始无障碍可追溯', () => {
  const fused = { kind: 'phone_observation', observationId: 'fused-1', capturedAt: observation.capturedAt,
    app: { packageName: 'test.app', appName: '测试' }, summary: '测试页面', sourceMode: 'accessibility_only', consistency: 'single_source', stability: 'stable',
    sources: { accessibility: 'available', screenshot: 'unavailable' }, screen: observation.screen,
    components: [{ id: 'c1', label: '测试按钮', bounds: observation.nodes[0].bounds, clickable: true, editable: false, scrollable: false }] };
  const result = { ...content(fused), details: { capture: { tree: observation,
    screenshot: { metadata: { mimeType: 'image/jpeg' }, data: 'image-data' } } } };
  const display = toolObservation(result)!;
  assert.equal(display.snapshotId, 'fused-1'); assert.equal(display.nodes[0].nodeId, 'c1');
  assert.equal(display.nodes[0].text, '测试按钮'); assert.equal(display.fusion?.sourceMode, 'accessibility_only');
  assert.equal(display.preview?.data, 'image-data'); assert.equal(display.rawTree?.snapshotId, 'snap-1');
  const store = new ObservationStore(2, []); store.add('fused', display);
  assert.equal(store.get('fused')?.rawTree?.nodes[0].text, null);
  assert.equal(observation.nodes[0].text, 'private-password'); assert.equal(fused.components[0].id, 'c1');
});

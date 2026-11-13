import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer, type ServerResponse } from 'node:http';
import { PhoneClient, type FusedCapture, type ScreenshotMetadata } from '@orbit/phone-host';
import { ObservationRuntime } from '../src/phone-observation/runtime.js';
import { createUnifiedPhoneTools } from '../src/phone-observation/tools.js';
import type { PhoneActionQueue } from '../src/devices/phone-action-queue.js';
import { createOrbitSession } from '../src/agent/create-session.js';
import { runTask } from '../src/tasks/run-task.js';
import { projectContext } from '../src/agent/context/project.js';
import { tree } from './context-fixtures.js';
import { harnessConfig } from '../src/app/harness-config.js';

function fixture() {
  const accessibility = tree('tree');
  const metadata: ScreenshotMetadata = { protocolVersion: 1, sessionEpoch: 'epoch', snapshotId: 'image', kind: 'screenshot',
    packageName: 'desktop', windowId: 1, actionable: true, capturedAt: 'now', capturedUptimeMs: 0, captureMs: 1, processingMs: 1,
    scope: 'display', mimeType: 'image/png', byteLength: 3, screen: accessibility.screen,
    image: { width: 50, height: 100 }, imageToScreen: { scaleX: 2, scaleY: 2 } };
  const capture: FusedCapture = { protocolVersion: 1, sessionEpoch: 'epoch', captureId: 'test-capture', commitEligible: true, sourceMode: 'paired', consistency: 'paired_verified',
    stability: 'stable', dynamicRegions: [], unknownRegions: [], snapshotRevision: 1, connectionGeneration: 1, contextVersion: 1, eventVersion: 1, accessibility,
    screenshot: { metadata, data: new Uint8Array([255,216,255]) }, errors: {}, timings: { elapsedMs: 3, attempts: 1,
      accessibility: { startedMs: 0, endedMs: 2 }, screenshot: { startedMs: 0, endedMs: 3 } } };
  let failure = false;
  let observed = 0;
  const client = { fusedCapture: async () => {
    if (failure) throw new Error('capture failed');
    return { ...capture, captureId: `test-capture-${++observed}` };
  }, commitCapture: async () => true } as unknown as PhoneClient;
  const calls: { kind: string; args: unknown }[] = [];
  const phone = { scope: { observe() {} }, tap: async (args: unknown) => { calls.push({ kind: 'tap', args }); return { status: 'completed', dispatchAttempted: true }; },
    key: async (args: unknown) => { calls.push({ kind: 'key', args }); return { status: 'completed', dispatchAttempted: true }; },
    inputText: async (args: unknown) => { calls.push({ kind: 'input', args }); return { status: 'completed', dispatchAttempted: true }; },
  } as unknown as PhoneActionQueue;
  const runtime = new ObservationRuntime(client, phone, harnessConfig.observation.timeoutMs);
  return { runtime, phone, capture, calls, failCapture: () => { failure = true; } };
}
const context = {} as Parameters<ReturnType<typeof createUnifiedPhoneTools>[number]['execute']>[4];
const text = (result: Awaited<ReturnType<ReturnType<typeof createUnifiedPhoneTools>[number]['execute']>>) => {
  const part = result.content.find(part => part.type === 'text');
  return part?.type === 'text' ? JSON.parse(part.text) : null;
};

test('phone_observe gives the Agent a screenshot and keeps accessibility in diagnostics', async () => {
  const f = fixture(), tools = createUnifiedPhoneTools(f.phone, f.runtime);
  assert(!tools.some(tool => ['phone_click', 'phone_read_ui'].includes(tool.name)));
  const result = await tools.find(tool => tool.name === 'phone_observe')!.execute('observe', {}, undefined, undefined, context);
  const observation = text(result);
  assert.equal(observation.kind, 'phone_observation');
  assert.equal(observation.screenshotAvailable, true);
  assert.equal('sourceMode' in observation, false);
  assert.equal('sources' in observation, false);
  assert.equal('components' in observation, false);
  assert.equal('actionSpace' in observation, false);
  assert(result.content.some(part => part.type === 'image' && part.mimeType === 'image/png'));
  const details = result.details as { summary: { components: unknown[]; sourceMode: string; sources: { accessibility: string } };
    capture: { tree: { nodes: unknown[] }; timings: unknown } };
  assert.equal(details.summary.sourceMode, 'paired');
  assert.equal(details.summary.sources.accessibility, 'available');
  assert.equal(details.summary.components.length, 2);
  assert.equal(details.capture.tree.nodes.length, 2);
  assert(details.capture.timings);
});

test('screen actions are bound to the current screenshot observation', async () => {
  const f = fixture(), tools = createUnifiedPhoneTools(f.phone, f.runtime);
  const observed = await tools.find(tool => tool.name === 'phone_observe')!.execute('observe', {}, undefined, undefined, context);
  const observation = text(observed);
  const tap = tools.find(tool => tool.name === 'phone_tap')!;
  await tap.execute('tap', { observationId: observation.observationId, x: 30, y: 40 }, undefined, undefined, context);
  assert.deepEqual(f.calls[0], { kind: 'tap', args: { requestId: 'tap', snapshotId: 'image', x: 30, y: 40, kind: 'tap' } });
  await assert.rejects(f.runtime.tap('stale', observation.observationId, 60, 80, 'tap'), /observation_required/);
});

test('tap forwards press kinds and phone_key replaces separate navigation keys', async () => {
  const f = fixture(), tools = createUnifiedPhoneTools(f.phone, f.runtime);
  assert(!tools.some(tool => ['phone_back', 'phone_home'].includes(tool.name)));
  for (const kind of ['long_press', 'double_tap'] as const) {
    const observed = await tools.find(tool => tool.name === 'phone_observe')!.execute(`observe-${kind}`, {}, undefined, undefined, context);
    await tools.find(tool => tool.name === 'phone_tap')!.execute(kind,
      { observationId: text(observed).observationId, x: 30, y: 40, kind }, undefined, undefined, context);
    assert.deepEqual(f.calls.at(-1), { kind: 'tap', args: { requestId: kind, snapshotId: 'image', x: 30, y: 40, kind } });
  }
  const observed = await tools.find(tool => tool.name === 'phone_observe')!.execute('observe-key', {}, undefined, undefined, context);
  await tools.find(tool => tool.name === 'phone_key')!.execute('search',
    { observationId: text(observed).observationId, key: 'SEARCH' }, undefined, undefined, context);
  assert.deepEqual(f.calls.at(-1), { kind: 'key', args: { requestId: 'search', key: 'SEARCH', snapshotId: 'image' } });
});

test('text input requires a unique focused non-password editor and stays hidden from model context', async () => {
  const f = fixture(), tree = f.capture.accessibility!;
  tree.nodes = [{ ...tree.nodes[0], nodeId: 'field', editable: true, clickable: false, focused: true }];
  const tools = createUnifiedPhoneTools(f.phone, f.runtime);
  const observed = await tools.find(tool => tool.name === 'phone_observe')!.execute('observe', {}, undefined, undefined, context);
  const observation = text(observed);
  const input = await tools.find(tool => tool.name === 'phone_input_text')!.execute('type',
    { observationId: observation.observationId, text: 'query', mode: 'replace' }, undefined, undefined, context);
  assert.equal(text(input).status, 'completed');
  assert.deepEqual(f.calls[0], { kind: 'input', args: { requestId: 'type', snapshotId: 'tree', nodeId: 'field', text: 'query', mode: 'replace' } });
  const projected = projectContext([{ role: 'toolResult', toolName: 'phone_observe', toolCallId: 'o', isError: false, timestamp: 0,
    content: observed.content as never }]);
  assert(!JSON.stringify(projected).includes('field'));
});

test('failed post-action observation keeps completed tap and expires its snapshot', async () => {
  const f = fixture(), tools = createUnifiedPhoneTools(f.phone, f.runtime);
  const observed = await tools.find(tool => tool.name === 'phone_observe')!.execute('observe', {}, undefined, undefined, context);
  const observation = text(observed);
  f.failCapture();
  const result = await tools.find(tool => tool.name === 'phone_tap')!.execute('tap',
    { observationId: observation.observationId, x: 4, y: 8 }, undefined, undefined, context);
  const value = text(result);
  assert.equal(value.status, 'completed');
  assert.equal(value.stopTask, true);
  assert.equal(value.observationStatus, 'unavailable');
  assert.equal(f.calls.length, 1);
  assert.throws(() => f.runtime.snapshot(observation.observationId), /observation_required/);
});

function complete(response: ServerResponse, item: object) {
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  response.end([{ type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'r', status: 'completed', output: [item] } }]
    .map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
}

test('Pi receives screenshot-only observation, taps it, and replaces stale context', { timeout: 10000 }, async () => {
  const f = fixture(), bodies: any[] = [];
  const server = createServer(async (request, response) => {
    let raw = ''; for await (const bytes of request) raw += bytes;
    const body = JSON.parse(raw); bodies.push(body);
    if (bodies.length === 1) return complete(response, { type: 'function_call', id: 'fc_o', call_id: 'call_o',
      name: 'phone_observe', arguments: '{}', status: 'completed' });
    if (bodies.length === 2) {
      const output = body.input.find((item: any) => item.type === 'function_call_output');
      const observation = JSON.parse(typeof output.output === 'string' ? output.output : output.output.find((part: any) => part.type === 'input_text').text);
      assert.equal(observation.kind, 'phone_observation');
      assert.equal('components' in observation, false);
      assert.equal('actionSpace' in observation, false);
      return complete(response, { type: 'function_call', id: 'fc_t', call_id: 'call_t', name: 'phone_tap',
        arguments: JSON.stringify({ observationId: observation.observationId, x: 10, y: 20 }), status: 'completed' });
    }
    const results = body.input.filter((item: any) => item.type === 'function_call_output').map((item: any) => JSON.parse(typeof item.output === 'string' ? item.output : item.output.find((part: any) => part.type === 'input_text').text));
    assert.equal(results[0].kind, 'observation_placeholder');
    assert.equal(results[1].afterObservation.kind, 'phone_observation');
    assert.equal('components' in results[1].afterObservation, false);
    assert(raw.includes('input_image'));
    assert.equal((raw.match(/"type":"input_image"/g) ?? []).length, 1, '请求中只保留最新一张观察截图');
    assert(raw.includes('"detail":"original"'));
    complete(response, { type: 'message', id: 'msg', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: '已点击并核验', annotations: [] }] });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert(address && typeof address !== 'string');
  const agent = await createOrbitSession({ apiKey: 'test', baseUrl: `http://127.0.0.1:${address.port}/v1`, modelId: 'gpt-6-luna' },
    createUnifiedPhoneTools(f.phone, f.runtime));
  try {
    const result = await runTask(agent.session, '观察并点击搜索按钮', new AbortController().signal, () => {});
    assert.equal(result.toolCalls, 2); assert.equal(result.finalText, '已点击并核验');
    assert.equal(f.calls.length, 1); assert.equal(bodies.length, 3);
  } finally { await agent.dispose(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('tree and screenshot inconsistency remains diagnostic-only', async () => {
  const f = fixture();
  f.capture.stability = 'unsettled';
  f.capture.consistency = 'inconsistent';
  const result = await f.runtime.observe();
  assert.equal(result.observation.actionable, false);
  assert.equal(result.observation.components.length, 0);
  assert.equal(result.raw.screenshot, f.capture.screenshot);
  assert.equal(result.raw.accessibility, f.capture.accessibility);
});

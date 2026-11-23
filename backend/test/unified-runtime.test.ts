import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer, type ServerResponse } from 'node:http';
import { PhoneClient, PhoneRequestError, type ScreenCapture, type ScreenshotMetadata } from '@orbit/phone-host';
import { ObservationRuntime } from '../src/phone-observation/runtime.js';
import { createUnifiedPhoneTools } from '../src/phone-observation/tools.js';
import type { PhoneActionQueue } from '../src/devices/phone-action-queue.js';
import { createOrbitSession } from '../src/agent/create-session.js';
import { runTask } from '../src/tasks/run-task.js';
import { projectContext } from '../src/agent/context/project.js';
import { harnessConfig } from '../src/app/harness-config.js';
import { observationOf, summaryOf } from '../src/tools/result.js';
import { Value } from 'typebox/value';
import { phoneScrollMetadata } from '../src/tools/phone-actions.js';

function fixture(overrides: Partial<ScreenCapture> = {}) {
  const metadata: ScreenshotMetadata = { protocolVersion: 2, sessionEpoch: 'epoch', snapshotId: 'image', kind: 'screenshot',
    displayId: 0, capturedAt: 'now', capturedUptimeMs: 0, captureMs: 1, processingMs: 1,
    scope: 'display', mimeType: 'image/png', byteLength: 3, screen: { width: 100, height: 200, rotation: 0 },
    image: { width: 50, height: 100 }, crop: { left: 0, top: 0, right: 100, bottom: 200 },
    imageToScreen: { offsetX: 0, offsetY: 0, scaleX: 2, scaleY: 2 } };
  const capture: ScreenCapture = { protocolVersion: 2, sessionEpoch: 'epoch', captureId: 'test-capture', commitEligible: true,
    stability: 'stable', inputFocusVerified: true, dynamicRegions: [],
    screenshot: { metadata, data: new Uint8Array([137,80,78,71]) },
    timings: { elapsedMs: 3, attempts: 2 }, ...overrides };

  let failure = false;
  let observed = 0;
  const client = { capture: async () => {
    if (failure) throw new Error('capture failed');
    return { ...capture, captureId: `test-capture-${++observed}` };
  }, commitCapture: async () => ({ valid: true }) } as unknown as PhoneClient;
  const calls: { kind: string; args: unknown }[] = [];
  const phone = { tap: async (args: unknown) => { calls.push({ kind: 'tap', args }); return { status: 'completed', dispatchAttempted: true }; },
    key: async (args: unknown) => { calls.push({ kind: 'key', args }); return { status: 'completed', dispatchAttempted: true }; },
    inputText: async (args: unknown) => { calls.push({ kind: 'input', args }); return { status: 'completed', dispatchAttempted: true }; },
  } as unknown as PhoneActionQueue;
  const runtime = new ObservationRuntime(client, phone, harnessConfig.observation.timeoutMs);
  return { runtime, phone, capture, calls, failCapture: () => { failure = true; } };
}
const context = {} as Parameters<ReturnType<typeof createUnifiedPhoneTools>[number]['execute']>[4];
const text = (result: Awaited<ReturnType<ReturnType<typeof createUnifiedPhoneTools>[number]['execute']>>) => {
  const part = result.content.find(part => part.type === 'text');
  if (part?.type !== 'text') return { text: '', observationId: undefined, inputFocusVerified: undefined } as Record<string, any>;
  return { text: part.text, observationId: observationOf(result)?.observationId,
    inputFocusVerified: observationOf(result)?.inputFocusVerified, ...summaryOf(result) } as Record<string, any>;
};

test('phone_observe gives the Agent a screenshot and has no accessibility tree even in diagnostics', async () => {
  const f = fixture(), tools = createUnifiedPhoneTools(f.phone, f.runtime);
  assert(!tools.some(tool => ['phone_click', 'phone_read_ui'].includes(tool.name)));
  const result = await tools.find(tool => tool.name === 'phone_observe')!.execute('observe', {}, undefined, undefined, context);
  const observation = text(result);
  const full = (result.details as { summary: Record<string, unknown> }).summary;
  assert.equal(full.kind, 'phone_observation');
  assert.equal(full.screenshotAvailable, true);
  assert.equal(typeof observation.observationId!, 'string');
  assert.equal('sourceMode' in observation, false);
  assert.equal('sources' in observation, false);
  assert.equal('components' in observation, false);
  assert.equal('actionSpace' in observation, false);
  assert(result.content.some(part => part.type === 'image' && part.mimeType === 'image/png'));
  assert(!JSON.stringify(result.details).includes('nodes'));
  assert(!JSON.stringify(result.details).includes('tree'));
});

test('screen actions are bound to the current screenshot observation', async () => {
  const f = fixture(), tools = createUnifiedPhoneTools(f.phone, f.runtime);
  const observed = await tools.find(tool => tool.name === 'phone_observe')!.execute('observe', {}, undefined, undefined, context);
  const observation = text(observed);
  const tap = tools.find(tool => tool.name === 'phone_tap')!;
  const tapped = await tap.execute('tap', { observationId: observation.observationId!, x: 30, y: 40 }, undefined, undefined, context);
  const tapText = tapped.content.find(part => part.type === 'text');
  assert.match(tapText?.type === 'text' ? tapText.text : '', /^设备动作：已提交/);
  assert(!(tapText?.type === 'text' ? tapText.text : '').includes('protocolVersion'));
  assert.deepEqual(f.calls[0], { kind: 'tap', args: { requestId: 'tap', snapshotId: 'image', x: 30, y: 40, kind: 'tap' } });
  await assert.rejects(f.runtime.tap('stale', observation.observationId!, 60, 80, 'tap'), /observation_required/);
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

test('text input exposes only the focus-verified boolean without focus details', async () => {
  const f = fixture();
  const tools = createUnifiedPhoneTools(f.phone, f.runtime);
  const observed = await tools.find(tool => tool.name === 'phone_observe')!.execute('observe', {}, undefined, undefined, context);
  const observation = text(observed);
  assert.equal(observation.inputFocusVerified, true);
  const input = await tools.find(tool => tool.name === 'phone_input_text')!.execute('type',
    { observationId: observation.observationId!, text: 'query', mode: 'replace' }, undefined, undefined, context);
  assert.equal(text(input).status, 'completed');
  const inputText = input.content.find(part => part.type === 'text');
  assert.match(inputText?.type === 'text' ? inputText.text : '', /^设备动作：已提交/);
  assert(!(inputText?.type === 'text' ? inputText.text : '').includes('protocolVersion'));
  assert.deepEqual(f.calls[0], { kind: 'input', args: { requestId: 'type', snapshotId: 'image', text: 'query', mode: 'replace' } });
  const projected = projectContext([{ role: 'toolResult', toolName: 'phone_observe', toolCallId: 'o', isError: false, timestamp: 0,
    content: observed.content as never }]);
  assert(!JSON.stringify(projected).includes('field'));
  assert(!JSON.stringify(projected).includes('editor'));
});

test('rejected input keeps the attached observation visibly focus-unverified', async () => {
  const f = fixture({ inputFocusVerified: false });
  f.phone.inputText = async () => ({ protocolVersion: 2, sessionEpoch: 'epoch', requestId: 'type',
    status: 'rejected', dispatchAttempted: false, goalVerified: false,
    error: { code: 'input_focus_unavailable', message: '观察时没有可验证的输入焦点；重新点击目标输入框取得 inputFocusVerified=true 的新观察后再输入，用同一观察重试无效。' } });
  const tools = createUnifiedPhoneTools(f.phone, f.runtime);
  const observed = await tools.find(tool => tool.name === 'phone_observe')!.execute('observe', {}, undefined, undefined, context);
  const observation = text(observed);
  assert.equal(observation.inputFocusVerified, false);
  const result = await tools.find(tool => tool.name === 'phone_input_text')!.execute('type',
    { observationId: observation.observationId!, text: 'query', mode: 'insert' }, undefined, undefined, context);
  const details = result.details as { summary: { status: string; error: { code: string; message: string }; afterObservation: { inputFocusVerified: boolean } } };
  assert.equal(details.summary.status, 'rejected');
  assert.equal(details.summary.error.code, 'input_focus_unavailable');
  assert.match(details.summary.error.message, /inputFocusVerified=true/);
  assert.equal(details.summary.afterObservation.inputFocusVerified, false);
});

test('failed post-action observation keeps completed tap and expires its snapshot', async () => {
  const f = fixture(), tools = createUnifiedPhoneTools(f.phone, f.runtime);
  const observed = await tools.find(tool => tool.name === 'phone_observe')!.execute('observe', {}, undefined, undefined, context);
  const observation = text(observed);
  f.failCapture();
  const result = await tools.find(tool => tool.name === 'phone_tap')!.execute('tap',
    { observationId: observation.observationId!, x: 4, y: 8 }, undefined, undefined, context);
  const details = result.details as { status: string; observationStatus: string; stopTask?: boolean };
  assert.equal(details.status, 'completed');
  assert.equal(details.stopTask, true);
  assert.equal(details.observationStatus, 'unavailable');
  assert.equal(f.calls.length, 1);
  assert.throws(() => f.runtime.snapshot(observation.observationId!), /observation_required/);
});

function complete(response: ServerResponse, item: object) {
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  response.end([{ type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'r', status: 'completed', output: [item] } }]
    .map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
}

test('Pi receives screenshot-only observation, taps it, and replaces stale context', { timeout: 10000 }, async () => {
  const f = fixture(), bodies: any[] = [];
  const parseOutput = (item: any) => {
    const value = typeof item.output === 'string' ? item.output : item.output.find((part: any) => part.type === 'input_text').text;
    const observationId = /^观察：(.+)$/m.exec(value)?.[1];
    if (!observationId) throw new Error(`模型输出缺少纯文本观察 ID：${value}`);
    assert(!value.includes('{'));
    return { observationId };
  };
  const server = createServer(async (request, response) => {
    let raw = ''; for await (const bytes of request) raw += bytes;
    const body = JSON.parse(raw); bodies.push(body);
    if (bodies.length === 1) return complete(response, { type: 'function_call', id: 'fc_o', call_id: 'call_o',
      name: 'phone_observe', arguments: '{}', status: 'completed' });
    if (bodies.length === 2) {
      const output = body.input.find((item: any) => item.type === 'function_call_output');
      const observation = parseOutput(output);
      assert.equal(typeof observation.observationId!, 'string');
      assert.equal('components' in observation, false);
      assert.equal('actionSpace' in observation, false);
      return complete(response, { type: 'function_call', id: 'fc_t', call_id: 'call_t', name: 'phone_tap',
        arguments: JSON.stringify({ observationId: observation.observationId!, x: 10, y: 20 }), status: 'completed' });
    }
    assert(raw.includes('该观察已被替换'));
    assert(raw.includes('观察：'));
    assert(raw.includes('设备动作：已提交'));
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

test('稳定截图提交失败保留真实稳定性与失败原因', async () => {
  const f = fixture();
  const client = { capture: async () => f.capture, commitCapture: async () => ({ valid: false, reason: 'snapshot_changed' }) } as unknown as PhoneClient;
  const runtime = new ObservationRuntime(client, f.phone, 1000);
  const { observation } = await runtime.observe();
  assert.equal(observation.actionable, false);
  assert.equal(observation.stability, 'stable');
  assert.equal(observation.actionError?.code, 'snapshot_changed');
  assert.throws(() => runtime.snapshot(observation.observationId!), /snapshot_changed/);
});

test('所有工具 Schema 拒绝额外参数，手机动作不包含诊断 reason', () => {
  const f = fixture(), tools = createUnifiedPhoneTools(f.phone, f.runtime);
  for (const tool of tools) {
    const schema = tool.parameters as { properties?: Record<string, unknown>; anyOf?: { properties: Record<string, unknown>; additionalProperties: boolean }[]; additionalProperties?: boolean };
    const variants = schema.anyOf ?? [schema as { properties: Record<string, unknown>; additionalProperties?: boolean }];
    for (const variant of variants) {
      assert(!('reason' in variant.properties), tool.name);
      assert.equal(variant.additionalProperties, false, tool.name);
    }
  }
});


test('滚动 Schema 分别约束纵向与横向距离', () => {
  const check = (direction: string, distance: number) => Value.Check(phoneScrollMetadata.parameters,
    { observationId: 'current', direction, distance });
  assert.equal(check('up', 0.9), true);
  assert.equal(check('down', 0.9), true);
  assert.equal(check('right', 0.8), true);
  assert.equal(check('right', 0.9), false);
  assert.equal(check('left', 0.81), false);
  assert.equal(check('up', 0.09), false);
});

test('设备 HTTP 拒绝保留未派发事实，不伪装成动作未知', async () => {
  const f = fixture();
  f.phone.tap = async () => { throw new PhoneRequestError(409, 'action_busy', 'busy'); };
  const tools = createUnifiedPhoneTools(f.phone, f.runtime);
  const { observation } = await f.runtime.observe();
  const result = await tools.find(tool => tool.name === 'phone_tap')!.execute('busy',
    { observationId: observation.observationId!, x: 4, y: 8 }, undefined, undefined, context);
  assert.equal(text(result).status, 'rejected');
  assert.equal(text(result).dispatchAttempted, false);
  assert.equal(text(result).error?.code, 'action_busy');
  const errorDetails = result.details as { summary?: { status?: string } };
  assert.equal(errorDetails.summary?.status, 'rejected');
});

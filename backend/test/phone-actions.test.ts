import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ExtensionToolContext } from '@earendil-works/pi-coding-agent';
import { createPhoneActionTools } from '../src/tools/phone-actions.js';
import type { NodeClickRequest, TapRequest, SwipeRequest, KeyRequest, TextInputRequest, PhoneActionResult } from '@orbit/phone-host';
import { actionContent } from '../src/tools/phone-action-result.js';

test('后观察事件明细留在录制 details，不重复塞给模型；恢复成功不误报失败', () => {
  const result: PhoneActionResult = { protocolVersion: 1, sessionEpoch: 'test', requestId: 'once', status: 'completed',
    dispatchAttempted: true, goalVerified: false, observationStatus: 'ready',
    observationMeta: { attempts: 2, waitMs: 100, captureMs: 20, elapsedMs: 120, targetReached: null,
      failures: [{ code: 'observation_changed', reason: 'window_context_changed', diagnostics: { capturedObservation: { text: 'diagnostic-only-content' } } }] },
  };
  const toolResult = actionContent(result);
  assert.equal(toolResult.isError, false);
  assert.doesNotMatch(toolResult.content[0].text, /diagnostic-only-content/);
  assert.match(JSON.stringify(toolResult.details.observationDiagnostics), /diagnostic-only-content/);
  assert.match(toolResult.content[0].text, /window_context_changed/);
});

test('动作工具使用 SDK 调用 ID 去重，坐标原样交给设备，后观察失败不覆盖命令完成', async () => {
  const requests: (NodeClickRequest | TapRequest | SwipeRequest | KeyRequest | TextInputRequest)[] = [];
  const result: PhoneActionResult = {
    protocolVersion: 1, sessionEpoch: 'test', requestId: 'call', status: 'completed',
    dispatchAttempted: true, goalVerified: false,
    observationError: { code: 'post_observation_failed', message: 'changed' },
  };
  const [key, input, swipe, drag] = createPhoneActionTools({
    clickNode: async request => { requests.push(request); return { ...result, requestId: request.requestId }; },
    tap: async request => { requests.push(request); return { ...result, requestId: request.requestId }; },
    inputText: async request => { requests.push(request); return { ...result, requestId: request.requestId }; },
    swipe: async request => { requests.push(request); return { ...result, requestId: request.requestId }; },
    drag: async request => { requests.push(request); return { ...result, requestId: request.requestId }; },
    key: async request => { requests.push(request); return { ...result, requestId: request.requestId }; },
  });
  const context = {} as ExtensionToolContext;
  const backResult = await key.execute('sdk-back-call', { snapshotId: 'current', key: 'BACK' }, undefined, undefined, context);
  await input.execute('sdk-input-call', { snapshotId: 'focused', nodeId: 'n3', text: '广州美食攻略', mode: 'replace' }, undefined, undefined, context);
  await swipe.execute('sdk-swipe-call', { snapshotId: 'current', startX: 0.5, startY: 0.8, endX: 0.5, endY: 0.3, durationMs: 400 }, undefined, undefined, context);
  assert.equal(swipe.executionMode, 'sequential');
  await drag.execute('sdk-drag-call', { snapshotId: 'current', startX: 0.25, startY: 0.5, endX: 0.75, endY: 0.5, holdMs: 200, durationMs: 500 }, undefined, undefined, context);
  assert.equal(drag.executionMode, 'sequential');
  assert.deepEqual(requests, [
    { requestId: 'sdk-back-call', snapshotId: 'current', key: 'BACK' },
    { requestId: 'sdk-input-call', snapshotId: 'focused', nodeId: 'n3', text: '广州美食攻略', mode: 'replace' },
    { requestId: 'sdk-swipe-call', snapshotId: 'current', startX: 0.5, startY: 0.8, endX: 0.5, endY: 0.3, durationMs: 400 },
    { requestId: 'sdk-drag-call', snapshotId: 'current', startX: 0.25, startY: 0.5, endX: 0.75, endY: 0.5, holdMs: 200, durationMs: 500 },
  ]);
  assert(backResult.content[0].type === 'text');
  const value = JSON.parse(backResult.content[0].text);
  assert.equal(value.status, 'completed');
  assert.equal(value.goalVerified, false);
  assert.equal(value.observationError.code, 'post_observation_failed');
});

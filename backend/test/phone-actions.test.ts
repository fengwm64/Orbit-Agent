import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ExtensionToolContext } from '@earendil-works/pi-coding-agent';
import { createPhoneActionTools } from '../src/tools/phone-actions.js';
import type { PhoneActionQueue } from '../src/devices/phone-action-queue.js';
import type { ObservationRuntime } from '../src/phone-observation/runtime.js';
import type { KeyRequest, SwipeRequest, DragRequest, TextInputRequest, PhoneActionResult } from '@orbit/phone-host';
import { actionContent } from '../src/tools/phone-action-result.js';

const completed: PhoneActionResult = { protocolVersion: 2, sessionEpoch: 'test', requestId: 'once', status: 'completed',
  dispatchAttempted: true, goalVerified: false,
};

type Requests = (KeyRequest | SwipeRequest | DragRequest | TextInputRequest)[];

function harness() {
  const requests: Requests = [];
  const phone = {
    key: async (request: KeyRequest) => { requests.push(request); return { ...completed, requestId: request.requestId }; },
    swipe: async (request: SwipeRequest) => { requests.push(request); return { ...completed, requestId: request.requestId }; },
    drag: async (request: DragRequest) => { requests.push(request); return { ...completed, requestId: request.requestId }; },
  } as unknown as PhoneActionQueue;
  const observations = {
    snapshot: (observationId: string) => observationId,
    reset: () => {},
    input: async (requestId: string, observationId: string, text: string, mode: 'insert' | 'replace') => {
      requests.push({ requestId, snapshotId: observationId, text, mode } as TextInputRequest);
      return { ...completed, requestId };
    },
  } as unknown as ObservationRuntime;
  return { requests, tools: createPhoneActionTools(phone, observations) };
}

test('模型只见 observationId，宿主解析快照并在派发前使旧观察失效', async () => {
  const { tools, requests } = harness();
  const context = {} as ExtensionToolContext;
  for (const tool of tools) {
    const properties = (tool.parameters as { properties: Record<string, unknown>; additionalProperties?: boolean }).properties;
    assert('observationId' in properties);
    assert(!('snapshotId' in properties));
    assert(!('nodeId' in properties));
    assert.equal((tool.parameters as { additionalProperties?: boolean }).additionalProperties, false);
    assert.equal(tool.executionMode, 'sequential');
  }
  const [key, input, swipe, drag] = tools;
  const backResult = await key.execute('sdk-back-call', { reason: '根据当前画面执行动作并核验预期变化', observationId: 'current', key: 'BACK' }, undefined, undefined, context);
  await input.execute('sdk-input-call', { reason: '根据当前画面执行动作并核验预期变化', observationId: 'focused', text: '广州美食攻略', mode: 'replace' }, undefined, undefined, context);
  await swipe.execute('sdk-swipe-call', { reason: '根据当前画面执行动作并核验预期变化', observationId: 'current', startX: 0.5, startY: 0.8, endX: 0.5, endY: 0.3, durationMs: 400 }, undefined, undefined, context);
  await drag.execute('sdk-drag-call', { reason: '根据当前画面执行动作并核验预期变化', observationId: 'current', startX: 0.25, startY: 0.5, endX: 0.75, endY: 0.5, holdMs: 200, durationMs: 500 }, undefined, undefined, context);
  assert.deepEqual(requests, [
    { requestId: 'sdk-back-call', snapshotId: 'current', key: 'BACK' },
    { requestId: 'sdk-input-call', snapshotId: 'focused', text: '广州美食攻略', mode: 'replace' },
    { requestId: 'sdk-swipe-call', snapshotId: 'current', startX: 0.5, startY: 0.8, endX: 0.5, endY: 0.3, durationMs: 400 },
    { requestId: 'sdk-drag-call', snapshotId: 'current', startX: 0.25, startY: 0.5, endX: 0.75, endY: 0.5, holdMs: 200, durationMs: 500 },
  ]);
  assert.equal(backResult.content[0].type, 'text');
  const value = JSON.parse(backResult.content[0].type === 'text' ? backResult.content[0].text : '');
  assert.equal(value.status, 'completed');
  assert.equal(value.goalVerified, false);
});

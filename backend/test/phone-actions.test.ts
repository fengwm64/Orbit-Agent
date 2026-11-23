import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ExtensionToolContext } from '@earendil-works/pi-coding-agent';
import { createPhoneActionTools } from '../src/tools/phone-actions.js';
import type { PhoneActionQueue } from '../src/devices/phone-action-queue.js';
import type { ObservationRuntime } from '../src/phone-observation/runtime.js';
import type { KeyRequest, ScrollRequest, DragRequest, TextInputRequest, PhoneActionResult } from '@orbit/phone-host';
import { actionContent } from '../src/tools/phone-action-result.js';

const completed: PhoneActionResult = { protocolVersion: 2, sessionEpoch: 'test', requestId: 'once', status: 'completed',
  dispatchAttempted: true, goalVerified: false,
};

type Requests = (KeyRequest | ScrollRequest | DragRequest | TextInputRequest)[];

function harness() {
  const requests: Requests = [];
  const phone = {
    key: async (request: KeyRequest) => { requests.push(request); return { ...completed, requestId: request.requestId }; },
    scroll: async (request: ScrollRequest) => { requests.push(request); return { ...completed, requestId: request.requestId }; },
    drag: async (request: DragRequest) => { requests.push(request); return { ...completed, requestId: request.requestId }; },
  } as unknown as PhoneActionQueue;
  const observations = {
    snapshot: (observationId: string) => observationId,
    reset: () => {},
    input: async (requestId: string, observationId: string, text: string, mode: 'insert' | 'replace') => {
      requests.push({ requestId, snapshotId: observationId, text, mode } as TextInputRequest);
      return { ...completed, requestId };
    },
    drag: async (requestId: string, observationId: string, points: Omit<DragRequest, 'requestId' | 'snapshotId'>) => {
      requests.push({ requestId, snapshotId: observationId, ...points });
      return { ...completed, requestId };
    },
  } as unknown as ObservationRuntime;
  return { requests, tools: createPhoneActionTools(phone, observations) };
}

test('模型只见 observationId，宿主解析快照并在派发前使旧观察失效', async () => {
  const { tools, requests } = harness();
  const context = {} as ExtensionToolContext;
  for (const tool of tools) {
    const schema = tool.parameters as { properties?: Record<string, unknown>; anyOf?: { properties: Record<string, unknown>; additionalProperties: boolean }[]; additionalProperties?: boolean };
    const variants = schema.anyOf ?? [schema as { properties: Record<string, unknown>; additionalProperties?: boolean }];
    for (const variant of variants) {
      assert('observationId' in variant.properties);
      assert(!('snapshotId' in variant.properties));
      assert(!('nodeId' in variant.properties));
      assert(!('reason' in variant.properties));
      assert.equal(variant.additionalProperties, false);
    }
    assert.equal(tool.executionMode, 'sequential');
  }
  const [key, input, scroll, drag] = tools;
  const backResult = await key.execute('sdk-back-call', { observationId: 'current', key: 'BACK' }, undefined, undefined, context);
  await input.execute('sdk-input-call', { observationId: 'focused', text: '广州美食攻略', mode: 'replace' }, undefined, undefined, context);
  await scroll.execute('sdk-scroll-call', { observationId: 'current', direction: 'up', distance: 0.5 }, undefined, undefined, context);
  await drag.execute('sdk-drag-call', { observationId: 'current', startX: 25, startY: 50, endX: 75, endY: 50, holdMs: 200, durationMs: 500 }, undefined, undefined, context);
  assert.deepEqual(requests, [
    { requestId: 'sdk-back-call', snapshotId: 'current', key: 'BACK' },
    { requestId: 'sdk-input-call', snapshotId: 'focused', text: '广州美食攻略', mode: 'replace' },
    { requestId: 'sdk-scroll-call', snapshotId: 'current', direction: 'up', distance: 0.5 },
    { requestId: 'sdk-drag-call', snapshotId: 'current', startX: 25, startY: 50, endX: 75, endY: 50, holdMs: 200, durationMs: 500 },
  ]);
  assert.equal(backResult.content[0].type, 'text');
  assert.match(backResult.content[0].type === 'text' ? backResult.content[0].text : '', /^设备动作：已提交/);
});

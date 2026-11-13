import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FusedCapture, PhoneClient, ScreenshotMetadata } from '@orbit/phone-host';
import { harnessConfig } from '../src/app/harness-config.js';
import type { PhoneActionQueue } from '../src/devices/phone-action-queue.js';
import { ObservationRuntime } from '../src/phone-observation/runtime.js';
import { observationResult } from '../src/phone-observation/tools.js';
import { tree } from './context-fixtures.js';

const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);

function setup(taps: Record<string, unknown>[]) {
  const metadata: ScreenshotMetadata = {
    protocolVersion: 1, kind: 'screenshot', scope: 'display', mimeType: 'image/png',
    sessionEpoch: 'epoch', snapshotId: 'image', capturedAt: 'now', capturedUptimeMs: 0,
    captureMs: 1, processingMs: 1, byteLength: png.byteLength, actionable: true,
    screen: { width: 1080, height: 2408, rotation: 0 },
    image: { width: 574, height: 1280 },
    imageToScreen: { scaleX: 1080 / 574, scaleY: 2408 / 1280 },
  };
  const fused: FusedCapture = {
    protocolVersion: 1, sessionEpoch: 'epoch', captureId: 'capture-1', commitEligible: true,
    sourceMode: 'paired', consistency: 'paired_verified', stability: 'stable',
    dynamicRegions: [], unknownRegions: [], snapshotRevision: 1, connectionGeneration: 1,
    contextVersion: 1, eventVersion: 1, accessibility: tree('tree'),
    screenshot: { metadata, data: png }, errors: {},
    timings: { elapsedMs: 3, attempts: 1,
      accessibility: { startedMs: 0, endedMs: 2 }, screenshot: { startedMs: 0, endedMs: 3 } },
  };
  const client = { fusedCapture: async () => fused, commitCapture: async () => true } as unknown as PhoneClient;
  const phone = {
    tap: async (request: Record<string, unknown>) => {
      taps.push(request);
      return { status: 'completed', dispatchAttempted: true };
    },
  } as unknown as PhoneActionQueue;
  return new ObservationRuntime(client, phone, harnessConfig.observation.timeoutMs);
}

test('手机端 720P 预算截图原样以 PNG Base64 发送，image 尺寸直接取设备截图元数据', async () => {
  const captured = await setup([]).observe();
  assert.deepEqual(captured.observation.image, { width: 574, height: 1280 });
  const part = observationResult(captured).content.find(item => item.type === 'image');
  assert.equal(part && part.type === 'image' ? part.mimeType : undefined, 'image/png');
  assert.equal(part && part.type === 'image' ? part.data : undefined, Buffer.from(png).toString('base64'));
});

test('模型按图片尺寸给坐标，后端原样透传；越界按图片尺寸拒绝', async () => {
  const taps: Record<string, unknown>[] = [];
  const runtime = setup(taps);
  const { observation } = await runtime.observe();
  await assert.rejects(runtime.tap('too-far', observation.observationId, 574, 10, 'tap'), /超出观察截图范围/);
  await runtime.tap('tap-1', observation.observationId, 287, 640, 'tap');
  assert.equal(taps.length, 1);
  assert.equal(taps[0].x, 287);
  assert.equal(taps[0].y, 640);
  assert.equal(taps[0].snapshotId, 'image');
});

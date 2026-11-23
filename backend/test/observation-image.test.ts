import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ScreenCapture, PhoneClient, ScreenshotMetadata } from '@orbit/phone-host';
import { harnessConfig } from '../src/app/harness-config.js';
import type { PhoneActionQueue } from '../src/devices/phone-action-queue.js';
import { ObservationRuntime } from '../src/phone-observation/runtime.js';
import { observationResult } from '../src/phone-observation/result.js';

const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);

function setup(taps: Record<string, unknown>[]) {
  const metadata: ScreenshotMetadata = {
    protocolVersion: 2, displayId: 0, kind: 'screenshot', scope: 'display', mimeType: 'image/png',
    sessionEpoch: 'epoch', snapshotId: 'image', capturedAt: 'now', capturedUptimeMs: 0,
    captureMs: 1, processingMs: 1, byteLength: png.byteLength, actionable: true,
    screen: { width: 1080, height: 2408, rotation: 0 },
    image: { width: 574, height: 1280 },
    crop: { left: 0, top: 132, right: 1080, bottom: 2276 },
    imageToScreen: { offsetX: 0, offsetY: 132, scaleX: 1080 / 574, scaleY: 2144 / 1280 },
  };
  const fused: ScreenCapture = {
    protocolVersion: 2, sessionEpoch: 'epoch', captureId: 'capture-1', commitEligible: true,
    stability: 'stable', inputFocusVerified: true, dynamicRegions: [], screenshot: { metadata, data: png },
    timings: { elapsedMs: 3, attempts: 2 },
  };
  const client = { capture: async () => fused, commitCapture: async () => ({ valid: true }) } as unknown as PhoneClient;
  const phone = {
    tap: async (request: Record<string, unknown>) => {
      taps.push(request);
      return { status: 'completed', dispatchAttempted: true };
    },
    drag: async (request: Record<string, unknown>) => {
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
  await assert.rejects(runtime.tap('too-far', observation.observationId, 574, 10, 'tap'), /超出截图范围/);
  await runtime.tap('tap-1', observation.observationId, 287, 640, 'tap');
  assert.equal(taps.length, 1);
  assert.equal(taps[0].x, 287);
  assert.equal(taps[0].y, 640);
  assert.equal(taps[0].snapshotId, 'image');
});

test('拖拽使用截图像素，后端按 imageToScreen 转换为设备整屏比例', async () => {
  const requests: Record<string, unknown>[] = [];
  const runtime = setup(requests);
  const { observation } = await runtime.observe();
  await runtime.drag('drag-1', observation.observationId,
    { startX: 100, startY: 200, endX: 300, endY: 400, holdMs: 100, durationMs: 400 });
  assert.deepEqual(requests[0], { requestId: 'drag-1', snapshotId: 'image', holdMs: 100, durationMs: 400,
    startX: (100 * 1080 / 574) / 1079, startY: (132 + 200 * 2144 / 1280) / 2407,
    endX: (300 * 1080 / 574) / 1079, endY: (132 + 400 * 2144 / 1280) / 2407 });
  await assert.rejects(runtime.drag('drag-2', observation.observationId,
    { startX: 100, startY: 200, endX: 300, endY: 400, holdMs: 100, durationMs: 400 }), /observation_required/);
});

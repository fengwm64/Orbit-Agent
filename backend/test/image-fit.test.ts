import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import type { FusedCapture, PhoneClient, ScreenshotMetadata } from '@orbit/phone-host';
import { harnessConfig } from '../src/app/harness-config.js';
import type { PhoneActionQueue } from '../src/devices/phone-action-queue.js';
import { computeApiFit, fitModelImage } from '../src/phone-observation/image-fit.js';
import { ObservationRuntime } from '../src/phone-observation/runtime.js';
import { tree } from './context-fixtures.js';

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buffer: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}
function solidPng(width: number, height: number): Uint8Array {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  const scanlines = Buffer.alloc((width * 4 + 1) * height);
  return new Uint8Array(Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(scanlines)), chunk('IEND', Buffer.alloc(0)),
  ]));
}
function setup(width: number, height: number, taps: Record<string, unknown>[]) {
  const png = solidPng(width, height);
  const metadata: ScreenshotMetadata = {
    protocolVersion: 1, kind: 'screenshot', scope: 'display', mimeType: 'image/png',
    sessionEpoch: 'epoch', snapshotId: 'image', capturedAt: 'now', capturedUptimeMs: 0,
    captureMs: 1, processingMs: 1, byteLength: png.byteLength, actionable: true,
    screen: { width, height, rotation: 0 }, image: { width, height }, imageToScreen: { scaleX: 1, scaleY: 1 },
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

test('computeApiFit 同时受长边与像素预算约束，保持比例且从不放大', () => {
  assert.deepEqual(computeApiFit(2000, 1000), { width: 1516, height: 758 });
  assert.deepEqual(computeApiFit(1080, 2408), { width: 703, height: 1568 });
  assert.deepEqual(computeApiFit(4000, 3000), { width: 1238, height: 928 });
  assert.deepEqual(computeApiFit(574, 1280), { width: 574, height: 1280 });
  assert.deepEqual(computeApiFit(1280, 720), { width: 1280, height: 720 });
  assert.throws(() => computeApiFit(0, 100), /必须为正/);
});

test('超过上限的截图缩放为 PNG Base64，尺寸与 API-fit 一致', async () => {
  const image = await fitModelImage(solidPng(2000, 1000), { width: 2000, height: 1000 });
  const fit = computeApiFit(2000, 1000);
  assert.ok(Math.abs(image.width - fit.width) <= 1);
  assert.ok(Math.abs(image.height - fit.height) <= 1);
  assert.equal(Buffer.from(image.base64, 'base64').subarray(1, 4).toString('ascii'), 'PNG');
});

test('未超上限的截图保持原始字节，不触发 SDK 缩放', async () => {
  const bytes = solidPng(400, 300);
  const image = await fitModelImage(bytes, { width: 400, height: 300 });
  assert.deepEqual({ width: image.width, height: image.height }, { width: 400, height: 300 });
  assert.equal(image.base64, Buffer.from(bytes).toString('base64'));
});

test('模型按它看到的图片尺寸给坐标，宿主映射到设备截图像素', async () => {
  const taps: Record<string, unknown>[] = [];
  const runtime = setup(2000, 1000, taps);
  const { observation, modelImage } = await runtime.observe();
  assert(modelImage);
  assert.deepEqual(observation.image, { width: modelImage.width, height: modelImage.height });
  assert(observation.image.width < 2000, '大图应被缩放');

  const x = observation.image.width / 2, y = observation.image.height / 2;
  await runtime.tap('tap-1', observation.observationId, x, y, 'tap');
  assert.equal(taps.length, 1);
  assert.ok(Math.abs(Number(taps[0].x) - 1000) < 0.001);
  assert.ok(Math.abs(Number(taps[0].y) - 500) < 0.001);
  assert.equal(taps[0].snapshotId, 'image');
});

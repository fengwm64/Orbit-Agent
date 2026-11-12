import assert from 'node:assert/strict';
import test from 'node:test';
import { PhotonImage } from '@silvia-odwyer/photon-node';
import { AdbDevice, type AdbCommand, type DeviceOptions } from './adb.js';
import { AdbBackend } from './phone/backend.js';
import { parseUiTree } from './phone/ui-tree.js';
import { prepareImage } from './phone/image.js';
import { createPhoneTools } from './phone-tools.js';

const photon = new PhotonImage(new Uint8Array(400 * 800 * 4).fill(255), 400, 800);
const png = Buffer.from(photon.get_bytes());
photon.free();
const xml = (text: string, rotation = 0) => `<hierarchy rotation="${rotation}"><node text="${text}" class="android.widget.Button" clickable="true" enabled="true" bounds="[0,0][400,800]" /></hierarchy>`;

function fixture(options: DeviceOptions = {}) {
  const calls: string[][] = [];
  const state = { text: '电池', focus: 'Window{test u0 com.android.settings/.Settings}', failTap: false, failTree: false, breakTreeAfterTap: false };
  const command: AdbCommand = async (args) => {
    calls.push(args);
    const focus = `mCurrentFocus=${state.focus}`;
    if (args.includes('screencap')) return png;
    if (args[0] === 'exec-out' && args[1] === 'sh') {
      if (state.failTree) throw new Error('模拟观察失败');
      return Buffer.from(`Physical size: 400x800\n${focus}\n${xml(state.text)}\nUI hierchary dumped to: /dev/tty`);
    }
    if (args.includes('dumpsys')) return Buffer.from(focus);
    if (args.includes('tap')) {
      if (state.failTap) throw new Error('模拟设备断开');
      if (state.breakTreeAfterTap) state.failTree = true;
    }
    return Buffer.alloc(0);
  };
  return { device: new AdbDevice(new AdbBackend(command), options), calls, state };
}

const tapCalls = (calls: string[][]) => calls.filter((args) => args.includes('tap'));
const treeCalls = (calls: string[][]) => calls.filter((args) => args[0] === 'exec-out' && args[1] === 'sh');

test('结构化观察只执行一条采集命令，不截图，正确解码 XML 文字', async () => {
  const { device, calls, state } = fixture();
  state.text = '声音 &amp; 振动';
  const { observation, image } = await device.observe();
  assert.equal(observation.mode, 'tree');
  assert.equal(observation.width, 400);
  assert.equal(observation.elements[0].text, '声音 & 振动');
  assert.equal(image, undefined);
  assert.equal(calls.length, 1);
});

test('XML 解析处理横屏、override 尺寸和命令尾部状态文字', () => {
  const tree = parseUiTree(`Physical size: 400x800\nOverride size: 300x600\n${xml('test', 1)}\nstatus`);
  assert.equal(tree.width, 600);
  assert.equal(tree.height, 300);
});

test('越界和未知观察不会注入点击', async () => {
  const { device, calls } = fixture();
  await assert.rejects(device.tap('unknown', 0, 0), /观察已失效/);
  const { observation } = await device.observe();
  await assert.rejects(device.tap(observation.observationId, 400, 0), /观察画面范围/);
  assert.equal(tapCalls(calls).length, 0);
});

test('轻量检查阻止窗口变化，且不重复 dump', async () => {
  const { device, calls, state } = fixture();
  const { observation } = await device.observe();
  state.focus = 'Window{new u0 other.app/.Other}';
  await assert.rejects(device.tap(observation.observationId, 0, 0), /前台窗口已变化/);
  assert.equal(treeCalls(calls).length, 1);
  assert.equal(tapCalls(calls).length, 0);
});

test('严格模式阻止同一窗口内的节点变化', async () => {
  const { device, calls, state } = fixture({ tapValidation: 'tree' });
  const { observation } = await device.observe();
  state.text = '其他页面';
  await assert.rejects(device.tap(observation.observationId, 0, 0), /页面节点已变化/);
  assert.equal(tapCalls(calls).length, 0);
});

test('同一观察并发请求两次点击，仅执行一次，并返回新的观察', async () => {
  const { device, calls } = fixture();
  const { observation } = await device.observe();
  const results = await Promise.allSettled([
    device.tap(observation.observationId, 0, 0), device.tap(observation.observationId, 0, 0),
  ]);
  assert.deepEqual(results.map((result) => result.status), ['fulfilled', 'rejected']);
  assert.equal(tapCalls(calls).length, 1);
  if (results[0].status === 'fulfilled') {
    assert.notEqual(results[0].value.observation?.observationId, observation.observationId);
    assert.equal(results[0].value.observation?.mode, 'tree');
  }
});

test('点击结果不确定时，不允许用旧观察重试', async () => {
  const { device, calls, state } = fixture();
  const { observation } = await device.observe();
  state.failTap = true;
  await assert.rejects(device.tap(observation.observationId, 0, 0), /模拟设备断开/);
  await assert.rejects(device.tap(observation.observationId, 0, 0), /观察已失效/);
  assert.equal(tapCalls(calls).length, 1);
});

test('动作后的观察失败仍报告动作已完成', async () => {
  const { device, calls, state } = fixture();
  const { observation } = await device.observe();
  state.breakTreeAfterTap = true;
  const result = await device.tap(observation.observationId, 0, 0);
  assert.equal(result.status, 'command_completed');
  assert.match(result.observationError ?? '', /模拟观察失败/);
  assert.equal(tapCalls(calls).length, 1);
});

test('视觉观察不 dump，缩放后 JPEG 可解码，点击映射回原图', async () => {
  const { device, calls } = fixture({ imageMaxEdge: 400, afterAction: 'none' });
  const { observation, image } = await device.observe('image');
  assert.equal(treeCalls(calls).length, 0);
  assert.equal(observation.width, 200);
  assert.equal(observation.height, 400);
  assert.ok(image);
  const decoded = PhotonImage.new_from_byteslice(image.data);
  try { assert.equal(decoded.get_width(), 200); assert.equal(decoded.get_height(), 400); }
  finally { decoded.free(); }
  await device.tap(observation.observationId, 100, 200);
  assert.deepEqual(tapCalls(calls)[0], ['shell', 'input', 'tap', '200', '400']);
});

test('Pi 工具返回的结构化观察没有图片内容块', async () => {
  const { device } = fixture();
  const tool = createPhoneTools(device).find((tool) => tool.name === 'phone_observe')!;
  const result = await tool.execute('test', {}, undefined, undefined, undefined as never);
  assert.deepEqual(result.content.map((block) => block.type), ['text']);
});

test('损坏的截图明确报错，已取消的调用不执行 ADB', async () => {
  await assert.rejects(prepareImage(Buffer.from('invalid')), /不是 PNG/);
  const { device, calls } = fixture();
  const controller = new AbortController(); controller.abort();
  await assert.rejects(device.observe('tree', controller.signal), { name: 'AbortError' });
  assert.equal(calls.length, 0);
});

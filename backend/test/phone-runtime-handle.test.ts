import assert from 'node:assert/strict';
import test from 'node:test';
import type { PhoneClient } from '@orbit/phone-host';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { PhoneRuntimeHandle, type DeviceIdentity } from '../src/agent/phone-runtime-handle.js';
import { createDeferredPhoneTools } from '../src/phone-observation/tools.js';
import { summaryOf } from '../src/tools/result.js';

function fixture() {
  const device: DeviceIdentity = { serial: 'usb-1', generation: 0 };
  const calls = { ensure: 0, create: 0, check: 0, reset: 0, execute: 0 };
  const ensureSerials: (string | undefined)[] = [];
  let checkError: Error | undefined;
  let ensureError: Error | undefined;
  const stubTool = {
    name: 'phone_observe', label: '观察手机', description: '', parameters: {},
    async execute() { calls.execute++; return { content: [{ type: 'text' as const, text: '观察结果' }] }; },
  } as unknown as ToolDefinition;
  const handle = new PhoneRuntimeHandle({
    phoneAddress: 'http://127.0.0.1:8765', phoneRequestTimeoutMs: 1000,
    identity: () => ({ serial: device.serial, generation: device.generation }),
    ensureDevice: async (_signal, options) => {
      calls.ensure++;
      ensureSerials.push(options.serial);
      if (ensureError) throw ensureError;
    },
    createRuntime: (async (_client: PhoneClient) => {
      calls.create++;
      return {
        async check() { calls.check++; if (checkError) throw checkError; },
        reset() { calls.reset++; },
        async observe() { return { observation: { kind: 'phone_observation', observationId: 'obs-1' } }; },
        tools: [stubTool],
      };
    }) as never,
  });
  return {
    handle, calls, device, ensureSerials,
    failCheck(message: string) { checkError = new Error(message); },
    healCheck() { checkError = undefined; },
    failEnsure(message: string) { ensureError = new Error(message); },
    healEnsure() { ensureError = undefined; },
  };
}

const context = {} as never;

test('未使用手机时不建立连接：无初始化、无后观察、reset 无副作用', async () => {
  const { handle, calls } = fixture();
  assert.equal(await handle.observeIfInitialized(), undefined);
  handle.reset();
  assert.deepEqual(calls, { ensure: 0, create: 0, check: 0, reset: 0, execute: 0 });
});

test('首次 phone 工具才建立连接并委托执行；之后走快速体检', async () => {
  const { handle, calls } = fixture();
  const [observe] = createDeferredPhoneTools(handle);
  const signal = new AbortController().signal;
  const first = await observe.execute('r1', {}, signal, undefined, context);
  assert(!first.isError);
  assert.deepEqual(calls, { ensure: 1, create: 1, check: 0, reset: 0, execute: 1 });
  await observe.execute('r2', {}, signal, undefined, context);
  assert.equal(calls.ensure, 1, '健康时不重复全量保障');
  assert.equal(calls.check, 1, '后续调用只做体检');
  assert.equal(calls.execute, 2);
});

test('体检失败进入恢复路径：重新保障并重建 runtime', async () => {
  const { handle, calls, failCheck } = fixture();
  const [observe] = createDeferredPhoneTools(handle);
  const signal = new AbortController().signal;
  await observe.execute('r1', {}, signal, undefined, context);
  failCheck('转发失效');
  const result = await observe.execute('r2', {}, signal, undefined, context);
  assert(!result.isError);
  assert.equal(calls.ensure, 2, '体检失败后重新全量保障');
  assert.equal(calls.create, 2, 'runtime 被重建');
});

test('换设备时代次变化：重建 runtime 并按冻结身份保障', async () => {
  const { handle, calls, device, ensureSerials } = fixture();
  const [observe] = createDeferredPhoneTools(handle);
  const signal = new AbortController().signal;
  await observe.execute('r1', {}, signal, undefined, context);
  device.serial = 'usb-2';
  device.generation++;
  await observe.execute('r2', {}, signal, undefined, context);
  assert.equal(calls.create, 2, '换机后重建 runtime，旧 ADB 绑定一并丢弃');
  assert.deepEqual(ensureSerials, ['usb-1', 'usb-2']);
});

test('首次初始化即进入全量保障并冻结 serial，不复用旧端口转发', async () => {
  const { handle, calls, ensureSerials } = fixture();
  const [observe] = createDeferredPhoneTools(handle);
  await observe.execute('r1', {}, new AbortController().signal, undefined, context);
  assert.equal(calls.ensure, 1, '首次初始化必须走全量保障，而不是依赖端口健康');
  assert.equal(ensureSerials[0], 'usb-1');
});

test('初始化失败返回可恢复的 rejected，不粘住，后续可重试', async () => {
  const { handle, calls, failEnsure, healEnsure } = fixture();
  const [observe] = createDeferredPhoneTools(handle);
  const signal = new AbortController().signal;
  failEnsure('手机不可达');
  const failed = await observe.execute('r1', {}, signal, undefined, context);
  assert.equal(failed.isError, true);
  const summary = summaryOf(failed);
  assert.equal(summary.status, 'rejected');
  assert.equal(summary.dispatchAttempted, false);
  assert.equal((summary.error as { code: string }).code, 'phone_unavailable');
  assert(!('stopTask' in (failed.details as Record<string, unknown>)), '不终止任务');
  healEnsure();
  const recovered = await observe.execute('r2', {}, signal, undefined, context);
  assert(!recovered.isError);
  assert.equal(calls.ensure, 2);
  assert.equal(calls.create, 1);
});

test('已初始化后：等待/提问的后观察复用当前 runtime', async () => {
  const { handle } = fixture();
  const [observe] = createDeferredPhoneTools(handle);
  await observe.execute('r1', {}, new AbortController().signal, undefined, context);
  const captured = await handle.observeIfInitialized() as { observation: { observationId: string } };
  assert.equal(captured.observation.observationId, 'obs-1');
});

test('初始化进行中切换设备：新设备另起初始化，旧 runtime 被丢弃', async () => {
  const device: DeviceIdentity = { serial: 'usb-1', generation: 0 };
  const ensureSerials: (string | undefined)[] = [];
  let created = 0;
  let releaseFirst!: () => void;
  const barrier = new Promise<void>(resolve => { releaseFirst = resolve; });
  const handle = new PhoneRuntimeHandle({
    phoneAddress: 'http://127.0.0.1:8765', phoneRequestTimeoutMs: 1000,
    identity: () => ({ serial: device.serial, generation: device.generation }),
    ensureDevice: async (_signal, options) => { ensureSerials.push(options.serial); },
    createRuntime: (async () => {
      const mine = ++created;
      if (mine === 1) await barrier; // 第一台设备的初始化卡住
      return {
        async check() {},
        reset() {},
        async observe() { return { observation: { kind: 'phone_observation', observationId: `obs-${mine}` } }; },
        tools: [{ name: 'phone_observe',
          async execute() { return { content: [{ type: 'text' as const, text: `runtime-${mine}` }] }; } }],
      };
    }) as never,
  });
  const [observe] = createDeferredPhoneTools(handle);
  const first = observe.execute('r1', {}, new AbortController().signal, undefined, context);
  await new Promise(resolve => setTimeout(resolve, 10)); // 让第一台进入初始化
  device.serial = 'usb-2';
  device.generation++;
  const second = await observe.execute('r2', {}, new AbortController().signal, undefined, context);
  releaseFirst();
  await first;
  assert.equal(created, 2, '两台设备各自初始化一次');
  assert.deepEqual(ensureSerials, ['usb-1', 'usb-2'], '保障按初始化时冻结的设备身份执行');
  const text = second.content.find(part => part.type === 'text');
  assert(text?.type === 'text');
  assert.match(text.text, /runtime-2/, '切换后的调用必须使用新设备的 runtime');
});

test('旧设备初始化迟到失败：不清空已提交的新设备 runtime', async () => {
  const device: DeviceIdentity = { serial: 'usb-1', generation: 0 };
  let created = 0;
  let failFirst!: (error: Error) => void;
  const firstInit = new Promise<never>((_, reject) => { failFirst = reject; });
  const handle = new PhoneRuntimeHandle({
    phoneAddress: 'http://127.0.0.1:8765', phoneRequestTimeoutMs: 1000,
    identity: () => ({ serial: device.serial, generation: device.generation }),
    ensureDevice: async () => {},
    createRuntime: (async () => {
      const mine = ++created;
      if (mine === 1) return firstInit;
      return {
        async check() {},
        reset() {},
        async observe() { return { observation: { kind: 'phone_observation', observationId: 'obs-2' } }; },
        tools: [{ name: 'phone_observe',
          async execute() { return { content: [{ type: 'text' as const, text: `runtime-${mine}` }] }; } }],
      };
    }) as never,
  });
  const [observe] = createDeferredPhoneTools(handle);
  const first = observe.execute('r1', {}, new AbortController().signal, undefined, context);
  await new Promise(resolve => setTimeout(resolve, 10));
  device.serial = 'usb-2';
  device.generation++;
  await observe.execute('r2', {}, new AbortController().signal, undefined, context);
  assert.equal(created, 2);
  failFirst(new Error('旧设备掉线'));
  const stale = await first;
  assert.equal(stale.isError, true, '旧设备的调用以 rejected 收场');
  const captured = await handle.observeIfInitialized() as { observation: { observationId: string } };
  assert.equal(captured.observation.observationId, 'obs-2', '新 runtime 不被旧初始化的失败驱逐');
  assert.equal(created, 2, '不应发生第三次初始化');
});

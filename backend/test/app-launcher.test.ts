import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAdbAppLauncher } from '../src/devices/app-launcher.js';
import type { PhoneClient } from '@orbit/phone-host';

const phone = {
  status: async () => ({ health: { protocolVersion: 1, sessionEpoch: 'device' } }),
  observeAfterAction: async () => ({ protocolVersion: 1, sessionEpoch: 'device', observationStatus: 'ready', afterObservation: { protocolVersion: 1, sessionEpoch: 'device', snapshotId: 'after', packageName: 'app.target', actionable: true } }),
} as unknown as PhoneClient;
const request = { requestId: 'open', snapshotId: 'before', packageName: 'app.target' };

test('ADB 启动只绑定当前地址的既有转发，远程或无匹配连接不猜设备', async () => {
  let calls = 0;
  const run = async () => { calls++; return 'other-device tcp:9999 tcp:8765\n'; };
  assert.equal(await createAdbAppLauncher('http://192.168.1.2:8765', phone, 1000, run), undefined);
  assert.equal(calls, 0);
  assert.equal(await createAdbAppLauncher('http://127.0.0.1:8765', phone, 1000, run), undefined);
  assert.equal(calls, 1);
});

test('绑定后解析真实启动入口；重复调用共享结果，远程 Shell 参数被正确引用', async () => {
  let starts = 0;
  const run = async (args: string[]) => {
    if (args[0] === 'forward') return 'paired-device tcp:8765 tcp:8765\n';
    assert.deepEqual(args.slice(0, 3), ['-s', 'paired-device', 'shell']);
    if (args[3].includes("'resolve-activity'")) return 'app.target/.Main$Nested\n';
    assert(args[3].includes("'app.target/.Main$Nested'"));
    starts++; return 'Status: ok\n';
  };
  const launcher = await createAdbAppLauncher('http://127.0.0.1:8765', phone, 1000, run); assert(launcher);
  const [first, second] = await Promise.all([launcher.openApp(request), launcher.openApp(request)]);
  assert.equal(first, second); assert.equal(starts, 1);
  assert.equal(first.status, 'completed'); assert.equal(first.afterObservation?.packageName, 'app.target');
  await assert.rejects(launcher.openApp({ ...request, packageName: 'other.app' }), /request_conflict/);
});

test('转发换设备后拒绝执行，启动命令结果未知时不重新派发', async () => {
  let checks = 0;
  const changed = await createAdbAppLauncher('http://127.0.0.1:8765', phone, 1000, async () =>
    ++checks === 1 ? 'paired tcp:8765 tcp:8765\n' : 'different tcp:8765 tcp:8765\n');
  const rejected = await changed!.openApp(request);
  assert.equal(rejected.dispatchAttempted, false); assert.equal(rejected.error?.code, 'app_transport_changed');
  let starts = 0;
  const launcher = await createAdbAppLauncher('http://127.0.0.1:8765', phone, 1000, async args => {
    if (args[0] === 'forward') return 'paired tcp:8765 tcp:8765\n';
    if (args[3].includes("'resolve-activity'")) return 'app.target/.Main\n';
    starts++; throw new Error('ADB connection lost after start');
  });
  const unknown = await launcher!.openApp(request);
  assert.equal(unknown.status, 'unknown'); assert.equal(unknown.dispatchAttempted, true);
  assert.equal(await launcher!.openApp(request), unknown); assert.equal(starts, 1);
});

test('ADB 启动后调用统一收敛观察；观察不可用与进程变化不抹掉已确认启动', async () => {
  for (const mode of ['ready', 'unavailable', 'epoch']) {
    let starts = 0; let observations = 0;
    const device = { ...phone, observeAfterAction: async (options: unknown) => {
      observations++;
      assert.deepEqual(options, { expectedPackage: 'app.target', originPackage: 'home.app' });
      return { protocolVersion: 1, sessionEpoch: mode === 'epoch' ? 'new-process' : 'device',
        observationStatus: mode === 'unavailable' ? 'unavailable' : 'ready',
        ...(mode === 'unavailable' ? { observationError: { code: 'no_active_window', message: 'still transitioning' } }
          : { afterObservation: { packageName: 'app.target' } }) };
    } } as unknown as PhoneClient;
    const launcher = await createAdbAppLauncher('http://127.0.0.1:8765', device, 1000, async args => {
      if (args[0] === 'forward') return 'paired tcp:8765 tcp:8765\n';
      if (args[3].includes("'resolve-activity'")) return 'app.target/.Main\n';
      starts++; return 'Status: ok\n';
    });
    const launch = { ...request, originPackage: 'home.app' };
    const result = await launcher!.openApp(launch);
    assert.equal(result.status, 'completed'); assert.equal(result.sessionEpoch, 'device');
    assert.equal(result.observationStatus, mode === 'ready' ? 'ready' : 'unavailable');
    assert.equal(await launcher!.openApp(launch), result);
    assert.equal(starts, 1); assert.equal(observations, 1);
  }
});

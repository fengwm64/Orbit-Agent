import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { removeForward, resolveDevice } from '../src/transport/adb.mjs';

const TWO_DEVICES = 'List of devices attached\nbad-device\tdevice\ngood-device\tdevice\n\n';

/** 用临时 adb 替身记录每次调用的完整参数，返回读取调用日志的函数。 */
async function stubAdb(t, devices = TWO_DEVICES) {
  const dir = await mkdtemp(join(tmpdir(), 'orbit-transport-test-'));
  const log = join(dir, 'calls.log');
  await writeFile(join(dir, 'adb'), `#!/bin/sh
for arg in "$@"; do printf '%s\\n' "$arg" >> "$ADB_LOG"; done
printf -- '--\\n' >> "$ADB_LOG"
if [ "$1" = devices ]; then printf '%b' "$FAKE_DEVICES"; fi
`, { mode: 0o755 });
  await writeFile(log, '');
  const previousPath = process.env.PATH;
  const previousLog = process.env.ADB_LOG;
  const previousDevices = process.env.FAKE_DEVICES;
  process.env.PATH = `${dir}:${previousPath}`;
  process.env.ADB_LOG = log;
  process.env.FAKE_DEVICES = devices;
  t.after(async () => {
    process.env.PATH = previousPath;
    if (previousLog === undefined) delete process.env.ADB_LOG; else process.env.ADB_LOG = previousLog;
    if (previousDevices === undefined) delete process.env.FAKE_DEVICES; else process.env.FAKE_DEVICES = previousDevices;
    await rm(dir, { recursive: true, force: true });
  });
  return async () => (await readFile(log, 'utf8')).split('--\n').filter(Boolean)
    .map(block => block.trimEnd().split('\n'));
}

const healthByPort = ports => async url => {
  const port = Number(/:(\d+)\/health$/.exec(url)?.[1]);
  return new Response('{}', { status: ports[port] ?? 503 });
};

test('removeForward 多设备下带 -s，单设备下省略 -s', async t => {
  const calls = await stubAdb(t, 'List of devices attached\n');
  await removeForward(8795, 'vivo-device');
  await removeForward(8796);
  assert.deepEqual(await calls(), [
    ['-s', 'vivo-device', 'forward', '--remove', 'tcp:8795'],
    ['forward', '--remove', 'tcp:8796'],
  ]);
});

test('resolveDevice 显式 serial 原样返回，即使不在已授权列表中', async t => {
  const calls = await stubAdb(t);
  assert.equal(await resolveDevice({ serial: 'missing-device', devicePort: 8765 }), 'missing-device');
  // 不建立任何转发；显式指定不存在时留给下游 selectDevice 明确报错，不静默改选别的设备。
  assert.deepEqual(await calls(), [['devices']]);
});

test('resolveDevice 单设备直接选中，不建探测转发', async t => {
  const calls = await stubAdb(t, 'List of devices attached\nonly-device\tdevice\n\n');
  assert.equal(await resolveDevice({ devicePort: 8765 }), 'only-device');
  assert.deepEqual(await calls(), [['devices']]);
});

test('resolveDevice 多设备逐台探测，选中健康设备并清理两个探测口', async t => {
  const calls = await stubAdb(t);
  const fetchMock = t.mock.method(globalThis, 'fetch', healthByPort({ 8791: 200 }));
  assert.equal(await resolveDevice({ devicePort: 8765 }), 'good-device');
  assert.equal(fetchMock.mock.callCount(), 2);
  const log = await calls();
  const has = args => log.some(entry => entry.join(' ') === args);
  assert.deepEqual(log[0], ['devices']);
  assert(has('-s bad-device forward tcp:8790 tcp:8765'), '第一台不健康的设备也应被探测');
  assert(has('-s good-device forward tcp:8791 tcp:8765'), '第二台健康设备应被探测');
  assert(has('-s bad-device forward --remove tcp:8790'), '失败探测口应清理');
  assert(has('-s good-device forward --remove tcp:8791'), '成功探测口也应清理，不留转发');
});

test('resolveDevice 多设备都不可达时返回 undefined，探测口全部清理', async t => {
  const calls = await stubAdb(t);
  t.mock.method(globalThis, 'fetch', healthByPort({}));
  assert.equal(await resolveDevice({ devicePort: 8765 }), undefined);
  const log = await calls();
  const has = args => log.some(entry => entry.join(' ') === args);
  assert(has('-s bad-device forward --remove tcp:8790'));
  assert(has('-s good-device forward --remove tcp:8791'));
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionRegistry } from '../src/workspace/session-registry.js';

/** 设备切换的并发保护落在 registry 同步方法内：检查与变更之间没有 await，杜绝 TOCTOU。 */
test('任务运行中 setPhoneDevice 拒绝切换；空闲时正常递增代次', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-device-switch-'));
  const phoneDevice = { serial: 'usb-1' as string | undefined, generation: 0 };
  try {
    const registry = new SessionRegistry({ root, model: 'gpt-6-luna', eventRetention: 10, observationRetention: 1,
      phoneDevice, prepareAgent: async () => { throw new Error('测试不创建会话'); } });
    const id = registry.list()[0].id;
    const stopped = new Promise<void>(resolve => {
      registry.subscribe(event => { if (event.event === 'workspace_state' && !event.summary.busy) resolve(); });
    });
    registry.submit(id, 'test');
    assert.throws(() => registry.setPhoneDevice('usb-2'), /任务运行中，请先停止再切换设备/);
    assert.equal(phoneDevice.serial, 'usb-1', '拒绝切换时不得改动当前设备');
    assert.equal(phoneDevice.generation, 0);
    registry.cancel(id);
    await stopped;
    registry.setPhoneDevice('usb-2');
    assert.equal(phoneDevice.serial, 'usb-2');
    assert.equal(phoneDevice.generation, 1, '切换后代次递增，旧 ADB 绑定随之失效');
    await registry.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

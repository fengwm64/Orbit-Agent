import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { SessionRegistry } from '../src/workspace/session-registry.js';

test('主会话并发运行，各自串行派发已受理的用户输入，并只允许一个会话持有手机', { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-turns-'));
  const releases = new Map<string, () => void>();
  const calls: string[] = [];
  const registry = new SessionRegistry({
    root, model: 'test', eventRetention: 100, observationRetention: 1,
    async prepareAgent(workspace, signal) {
      const id = workspace.summary().id;
      calls.push(id);
      await new Promise<void>((resolve, reject) => {
        releases.set(id, resolve);
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      throw new Error('上游模拟结束');
    },
  });
  t.after(async () => { await registry.close(); await rm(root, { recursive: true, force: true }); });
  const first = registry.list()[0].id;
  registry.submit(first, '一号第一轮');
  const second = registry.create().workspace.summary().id;
  registry.submit(second, '二号第一轮');
  const queued = registry.submit(first, '一号第二轮');
  await setImmediate();
  assert.deepEqual(calls, [first, second]);
  assert(registry.get(first)!.busy);
  assert(registry.get(second)!.busy);
  await registry.acquireEnvironmentControl(first, 'phone');
  const blocked = new AbortController();
  const nextPhone = registry.runAgentExclusive(second, 'phone', blocked.signal, async () => assert.fail('不能同时使用手机'));
  blocked.abort(new Error('测试取消等待'));
  await assert.rejects(nextPhone, /测试取消等待/);
  await assert.rejects(registry.acquireEnvironmentControl(second, 'phone'), /user_takeover/);
  assert.throws(() => registry.setPhoneDevice('另一个设备'), /任务运行中/);
  await registry.releaseEnvironmentControl(first, 'phone');

  releases.get(first)!();
  await setImmediate();
  assert.deepEqual(calls, [first, second, first]);
  assert.equal(registry.get(first)!.state().taskId, queued);
  assert(registry.get(second)!.busy);
  await registry.runAgentExclusive(second, 'phone', undefined, async () => {});
  releases.get(second)!();
  releases.get(first)!();
  await setImmediate();
  assert.equal(registry.busy, false);
  assert(!('activeTask' in registry.bootstrap()));
  assert(!('activeTask' in registry.snapshot(first)!));
  assert(registry.eventsAfter(0).every(event => !('activeTask' in event)));
});

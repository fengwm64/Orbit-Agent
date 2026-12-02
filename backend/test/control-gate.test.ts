import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EnvironmentControlGate } from '../src/environment/control-gate.js';

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

test('接管立即阻挡新工具，等待在飞调用后授予控制；重入共享授予，释放只回调一次', async () => {
  const gate = new EnvironmentControlGate();
  const drain = latch();
  const changes: { owner: string; paused: boolean; ready: boolean }[] = [];
  const unsubscribe = gate.subscribe(({ environment, entry, snapshot }) => {
    assert.equal(environment, 'browser');
    assert.deepEqual(entry, snapshot.browser);
    changes.push({ owner: entry.owner, paused: entry.pausedAgent, ready: !!entry.acquiredAt });
  });
  assert.deepEqual(await gate.waitForAgent('browser'), { tookOver: false });
  let drains = 0;
  const acquire = () => gate.acquire('browser', { waitInFlight: () => { drains++; return drain.promise; } });
  const first = acquire();
  const second = acquire();
  assert.equal(gate.owner('browser'), 'user');
  assert.equal(gate.snapshot().browser.acquiredAt, undefined);
  assert.equal(gate.owner('phone'), 'agent');
  const waiter = gate.waitForAgent('browser');
  assert.equal(gate.snapshot().browser.pausedAgent, true);
  drain.resolve();
  const [granted, repeated] = await Promise.all([first, second]);
  assert.equal(drains, 1);
  assert(granted.browser.acquiredAt);
  assert.deepEqual(repeated, granted);
  granted.browser.owner = 'agent';
  assert.equal(gate.owner('browser'), 'user');
  let releases = 0;
  gate.release('browser', { onRelease: () => { releases++; } });
  gate.release('browser', { onRelease: () => { releases++; } });
  assert.equal(releases, 1);
  assert.deepEqual(await waiter, { tookOver: true });
  assert.deepEqual(changes, [
    { owner: 'user', paused: false, ready: false },
    { owner: 'user', paused: true, ready: false },
    { owner: 'user', paused: true, ready: true },
    { owner: 'agent', paused: false, ready: false },
  ]);
  unsubscribe();
  await gate.acquire('browser');
  assert.equal(changes.length, 4);
});

test('取消独立移除等待者，最后一个取消才解除暂停；关闭拒绝剩余等待', async () => {
  const gate = new EnvironmentControlGate();
  await gate.acquire('phone');
  const a = new AbortController();
  const b = new AbortController();
  const first = gate.waitForAgent('phone', a.signal);
  const second = gate.waitForAgent('phone', b.signal);
  const reason = new Error('停止工具');
  a.abort(reason);
  await assert.rejects(first, error => error === reason);
  assert.equal(gate.snapshot().phone.pausedAgent, true);
  b.abort(reason);
  await assert.rejects(second, error => error === reason);
  await assert.rejects(gate.waitForAgent('phone', b.signal), error => error === reason);
  assert.equal(gate.snapshot().phone.pausedAgent, false);
  assert.equal(gate.owner('phone'), 'user');
  const waiting = gate.waitForAgent('phone');
  gate.dispose();
  await assert.rejects(waiting, /环境控制已关闭/);
});

test('释放作废仍在等待的接管，不会覆盖下一次授予；保障失败释放代理等待', async () => {
  const gate = new EnvironmentControlGate();
  const old = latch();
  const stale = gate.acquire('browser', { waitInFlight: () => old.promise });
  await Promise.resolve();
  gate.release('browser');
  const fresh = await gate.acquire('browser');
  old.resolve();
  assert.deepEqual(await stale, fresh);
  gate.release('browser');
  const rejected = gate.acquire('browser', { waitInFlight: async () => { throw new Error('设备不可用'); } });
  const waiting = gate.waitForAgent('browser');
  await assert.rejects(rejected, /设备不可用/);
  assert.deepEqual(await waiting, { tookOver: true });
  assert.equal(gate.owner('browser'), 'agent');
});

test('同一轮接管发生在工具派发前时，工具等待本次以及紧接的下一次接管', async () => {
  const gate = new EnvironmentControlGate();
  let runs = 0;
  const agent = gate.runForAgent('browser', undefined, tookOver => { runs++; return tookOver; });
  await gate.acquire('browser');
  assert.equal(runs, 0);
  gate.release('browser');
  await gate.acquire('browser');
  assert.equal(runs, 0);
  gate.release('browser');
  assert.equal(await agent, true);
  assert.equal(runs, 1);
});

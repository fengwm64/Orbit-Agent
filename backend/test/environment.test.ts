import assert from 'node:assert/strict';
import test from 'node:test';
import { EnvironmentManager } from '../src/environment/manager.js';
import type { AggregateEnvironment } from '../src/environment/handle.js';
import type { EnvironmentDescriptor, EnvironmentFactory, SessionEnvironment } from '../src/environment/types.js';
import type { ComputerDriver } from '../src/computer/driver.js';
import type { BrowserDriver } from '../src/browser/driver.js';
import type { PhoneRuntimeHandle } from '../src/agent/phone-runtime-handle.js';

/** 桩驱动：记录 sessionId 与 beginTask/dispose 计数，充当驱动实例。 */
interface StubDriver { kind: string; sessionId: string; calls: { dispose: number; beginTask: number } }
type StubEnvironment = SessionEnvironment<StubDriver>;

/** 记录 create/dispose/beginTask 调用的桩环境工厂；driver 经显式 cast 冒充目标驱动类型（桩本质是替身）。 */
function stubFactory<T>(kind: StubEnvironment['kind'], label: string): EnvironmentFactory<T> & { created: SessionEnvironment<T>[] } {
  const descriptor: EnvironmentDescriptor = { kind, label, endpoint: `stub://${kind}` };
  const created: SessionEnvironment<T>[] = [];
  return {
    descriptor,
    created,
    create(sessionId) {
      const calls = { dispose: 0, beginTask: 0 };
      const environment = {
        kind, descriptor,
        driver: { kind, sessionId, calls },
        async dispose() { calls.dispose++; },
        beginTask() { calls.beginTask++; },
      } as SessionEnvironment<T>;
      created.push(environment);
      return environment;
    },
  };
}

const driverOf = <T>(environment: SessionEnvironment<T>) => environment.driver;

function managerFor(sessionId: string) {
  const computer = stubFactory<StubDriver>('computer', 'Computer 沙盒');
  const browser = stubFactory<StubDriver>('browser', 'Browser 沙盒');
  const phone = stubFactory<StubDriver>('phone', '手机设备');
  // 桩冒充具体驱动类型（转型集中在此，manager/handle 全程类型安全）。
  const manager = new EnvironmentManager(
    computer as unknown as EnvironmentFactory<ComputerDriver>,
    browser as unknown as EnvironmentFactory<BrowserDriver>,
    phone as unknown as EnvironmentFactory<PhoneRuntimeHandle>,
  );
  return { manager, computer, browser, phone, handle: manager.handle(sessionId) };
}

test('同 sessionId 两次 handle() 幂等：工厂只 create 一次，返回同一实例', () => {
  const { manager, computer, browser, phone, handle } = managerFor('c1');
  const again = manager.handle('c1');
  assert.equal(again, handle, '同会话必须复用同一 handle');
  assert.deepEqual(
    [computer.created.length, browser.created.length, phone.created.length], [1, 1, 1],
    '每个工厂只 create 一次');
});

test('不同 sessionId 各自 create：会话之间互不共享驱动', () => {
  const { manager, computer, browser, phone } = managerFor('c1');
  const other = manager.handle('c2');
  assert.notEqual(other, manager.handle('c1'));
  assert.deepEqual(
    [computer.created.length, browser.created.length, phone.created.length], [2, 2, 2],
    '第二个会话再 create 一次');
  assert.notEqual(other.computer, manager.handle('c1').computer, '驱动实例按会话隔离');
});

test('handle 聚合三环境驱动实例：computer/browser/phone 属性即工厂产出的 driver', () => {
  const { handle, computer, browser, phone } = managerFor('c7');
  assert.equal(handle.computer, driverOf(computer.created[0]));
  assert.equal(handle.browser, driverOf(browser.created[0]));
  assert.equal(handle.phone, driverOf(phone.created[0]));
});

test('beginTask 扇出三环境：三环境 beginTask 各调一次（phone→驱动 reset 的接线在生产工厂，此处桩只验证扇出）', () => {
  const { handle, computer, browser, phone } = managerFor('c1');
  handle.beginTask();
  assert.deepEqual(
    [driverOf(computer.created[0]).calls, driverOf(browser.created[0]).calls, driverOf(phone.created[0]).calls],
    [{ dispose: 0, beginTask: 1 }, { dispose: 0, beginTask: 1 }, { dispose: 0, beginTask: 1 }]);
});

test('dispose 聚合：computer/browser dispose 各调一次并吞错，phone dispose 不抛且驱动无收尾', async () => {
  const { handle, computer, browser, phone } = managerFor('c1');
  const originalComputer = computer.created[0].dispose;
  const originalBrowser = browser.created[0].dispose;
  computer.created[0].dispose = async () => { await originalComputer.call(computer.created[0]); throw new Error('computer 收尾失败'); };
  browser.created[0].dispose = async () => { await originalBrowser.call(browser.created[0]); throw new Error('browser 收尾失败'); };
  await handle.dispose();
  assert.equal(driverOf(computer.created[0]).calls.dispose, 1, 'computer dispose 被调且吞错');
  assert.equal(driverOf(browser.created[0]).calls.dispose, 1, 'browser dispose 被调且吞错');
  assert.equal(driverOf(phone.created[0]).calls.dispose, 0, 'phone dispose 是 no-op，驱动无收尾调用');
});

test('descriptor 形状：kind/label/endpoint 齐备', () => {
  const { handle, computer, browser, phone } = managerFor('c1');
  for (const factory of [computer, browser, phone]) {
    assert.equal(factory.descriptor.kind, factory.created[0].kind);
    assert.equal(factory.descriptor.label, factory.created[0].descriptor.label);
    assert.equal(factory.descriptor.endpoint, factory.created[0].descriptor.endpoint);
    assert(factory.descriptor.label.trim());
    assert(factory.descriptor.endpoint.trim());
  }
});

test('AggregateEnvironment 暴露 environments 数组供 beginTask/dispose 扇出', () => {
  // 白箱观察 manager 内部形状；桩冒充具体驱动类型（转型集中在此）。
  const manager = new EnvironmentManager(
    stubFactory<StubDriver>('computer', 'Computer 沙盒') as unknown as EnvironmentFactory<ComputerDriver>,
    stubFactory<StubDriver>('browser', 'Browser 沙盒') as unknown as EnvironmentFactory<BrowserDriver>,
    stubFactory<StubDriver>('phone', '手机设备') as unknown as EnvironmentFactory<PhoneRuntimeHandle>,
  );
  manager.handle('c1');
  const aggregate = (manager as unknown as { cache: Map<string, AggregateEnvironment> }).cache.get('c1');
  assert.equal(aggregate?.environments.length, 3);
});

test('装配层注入缝：桩 computer/browser 注入、phone 走生产工厂（beginTask 真接线 handle.reset）', async () => {
  const { prepareWorkspaceAgent } = await import('../src/workspace/prepare-agent.js');
  const computer = stubFactory<StubDriver>('computer', 'Computer 沙盒');
  const browser = stubFactory<StubDriver>('browser', 'Browser 沙盒');
  // phone 不注入桩：走生产缺省工厂，beginTask() → handle.reset() 是真实接线
  //（懒初始化下 reset 空安全，装配与任务边界全程不触设备）。
  const agent = await prepareWorkspaceAgent(
    { apiKey: 'test', baseUrl: 'http://127.0.0.1:1', modelId: 'gpt-6-luna' },
    {
      phoneAddress: 'http://127.0.0.1:8765', phoneRequestTimeoutMs: 1000,
      phoneDevice: { serial: 'usb-1', generation: 0 }, ensureDevice: async () => {},
      web: { search: async () => { throw new Error('unused'); }, fetch: async () => { throw new Error('unused'); } } as never,
      // 桩驱动冒充真实驱动类型注入装配层（替身集中转型一次）。
      environments: {
        computer: computer as unknown as EnvironmentFactory<ComputerDriver>,
        browser: browser as unknown as EnvironmentFactory<BrowserDriver>,
      },
    },
    new AbortController().signal,
  );
  try {
    // 生产 phone 接线真实行使：beginTask 扇出，phone 分支调 handle.reset() 不抛（未初始化空安全）。
    agent.beginTask();
    assert.equal(driverOf(computer.created[0]).calls.beginTask, 1, 'computer 桩驱动收到任务边界');
    assert.equal(driverOf(browser.created[0]).calls.beginTask, 1, 'browser 桩驱动收到任务边界');
    assert.equal(computer.created.length, 1, '注入的桩工厂只 create 一次');
  } finally {
    await agent.dispose();
  }
  assert.equal(driverOf(computer.created[0]).calls.dispose, 1, 'dispose 收尾 computer');
  assert.equal(driverOf(browser.created[0]).calls.dispose, 1, 'dispose 收尾 browser');
});

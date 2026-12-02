import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { createBrowserTools } from '../src/browser/tools.js';
import { visibleResult } from '../src/diagnostics/tool-observation.js';
import type { BrowserDriver } from '../src/browser/driver.js';
import { EnvironmentControlGate } from '../src/environment/control-gate.js';
import { createDeferredPhoneTools } from '../src/phone-observation/tools.js';

const context = {} as Parameters<ToolDefinition['execute']>[4];

test('browser_act 在接管释放后要求重新观察，browser_observe 得到接管后画面', async () => {
  const gate = new EnvironmentControlGate();
  const invocations: string[] = [];
  const driver = {
    batchLimit: 10,
    observe: async () => { invocations.push('observe'); return { tabs: [], title: '接管后的页面' }; },
    act: async () => { invocations.push('act'); throw new Error('旧动作不应执行'); },
  } as unknown as BrowserDriver;
  const [observe, act] = createBrowserTools(driver, gate);
  await gate.acquire('browser');
  const action = act.execute('action', { commands: [{ command: 'back' }] }, undefined, undefined, context);
  const observation = observe.execute('observe', {}, undefined, undefined, context);
  assert.equal(gate.snapshot().browser.pausedAgent, true);
  assert.equal(invocations.length, 0);
  gate.release('browser');
  const blocked = await action;
  assert.equal(blocked.isError, true);
  assert.deepEqual(visibleResult(blocked), { kind: 'browser_tool_error', error: 'user_took_over' });
  assert.match(JSON.stringify(blocked.content), /browser_observe/);
  assert.equal((visibleResult(await observation) as { title: string }).title, '接管后的页面');
  assert.deepEqual(invocations, ['observe']);
});

test('手机接管释放后仅观察和应用列表可继续，旧的动作不触及手机', async () => {
  const gate = new EnvironmentControlGate();
  const invocations: string[] = [];
  const tools = createDeferredPhoneTools({
    runInFlight: operation => operation(),
    tool: async name => ({
      name, label: name, description: name, parameters: Type.Object({}),
      execute: async () => { invocations.push(name); return { content: [], details: {} }; },
    }),
  }, gate);
  await gate.acquire('phone');
  const pending = tools.map(tool => tool.execute(tool.name, {}, undefined, undefined, context));
  assert.equal(invocations.length, 0);
  gate.release('phone');
  const results = await Promise.all(pending);
  assert.deepEqual(invocations, ['phone_observe', 'phone_list_apps']);
  tools.forEach((tool, index) => {
    if (invocations.includes(tool.name)) assert.equal(results[index].isError, undefined);
    else {
      assert.equal(results[index].isError, true);
      assert.match(JSON.stringify(results[index].content), /phone_observe/);
    }
  });
});

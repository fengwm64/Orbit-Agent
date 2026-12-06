import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PhoneRuntimeHandle } from '../src/agent/phone-runtime-handle.js';
import { createDeferredPhoneTools } from '../src/phone-observation/tools.js';
import { createHarnessTools } from '../src/agent/harness-tools.js';
import { toolCatalog } from '../src/tools/catalog.js';
import { TaskTracker } from '../src/tools/task-state.js';
import { ComputerDriver } from '../src/computer/driver.js';
import { createComputerTools } from '../src/computer/tools.js';
import { BrowserDriver } from '../src/browser/driver.js';
import { createBrowserTools } from '../src/browser/tools.js';
import { ArtifactStore } from '../src/artifacts/store.js';
import { createArtifactTools } from '../src/tools/artifacts.js';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { createAsyncTaskTools } from '../src/tools/async-tasks.js';
import { Value } from 'typebox/value';
import { createMemoryTools } from '../src/tools/memory.js';
import { memoryStore } from '../src/memory/store.js';
import { stubWeb } from './web-fixtures.js';

const asyncTools = createAsyncTaskTools({
  create: () => { throw new Error('catalog only'); },
  status: () => ({ tasks: [] }),
  cancel: () => { throw new Error('catalog only'); },
  send: () => { throw new Error('catalog only'); },
  resume: () => { throw new Error('catalog only'); },
  group: () => { throw new Error('catalog only'); },
});

test('定向修改子任务的工具要求正整数代次', () => {
  const inputs = {
    task_cancel: {},
    task_resume: { instruction: '继续执行' },
    task_send: { mode: 'steer', text: '补充指令' },
  };
  for (const [name, fields] of Object.entries(inputs)) {
    const { parameters, prepareArguments } = asyncTools.find(tool => tool.name === name)!;
    const params = { taskId: 'task-a', ...fields };
    assert.equal(Value.Check(parameters, params), false);
    assert.throws(() => prepareArguments!(params), /runSeq/);
    for (const runSeq of [0, -1, 1.5, '1', true, Number.MAX_SAFE_INTEGER + 1]) {
      const invalid = { ...params, runSeq };
      assert.equal(Value.Check(parameters, invalid), false);
      assert.throws(() => prepareArguments!(invalid), /runSeq/);
    }
    assert.equal(Value.Check(parameters, { ...params, runSeq: 1 }), true);
    assert.deepEqual(prepareArguments!({ ...params, runSeq: 1 }), { ...params, runSeq: 1 });
  }
});

/** catalog 是 UI 投影：名称、顺序和四项元数据必须与真实注册的工具一致，避免两处漂移。 */
test('toolCatalog 与注册工具的名称、顺序和元数据一致', () => {
  const registered = [
    ...createHarnessTools({ web: stubWeb(), askHuman: async () => ({ answer: '继续' }) }),
    ...createDeferredPhoneTools({} as PhoneRuntimeHandle),
    // 计算机沙盒工具与 prepare-agent.ts 同序：SDK 工厂声明 + computer_ 前缀。
    ...createComputerTools(new ComputerDriver({ gatewayUrl: 'http://127.0.0.1:1' })),
    // 浏览器沙盒工具与 prepare-agent.ts 同序：声明在 backend/src/browser/tools.ts。
    ...createBrowserTools(new BrowserDriver({
      baseUrl: 'http://127.0.0.1:1', token: 'test-token',
      viewport: { width: 1280, height: 720 }, maxCommandsPerBatch: 10,
    })),
    // 工件工具与 prepare-agent.ts 同序：声明在 backend/src/tools/artifacts.ts。
    ...createArtifactTools(new ArtifactStore(), {
      sessionId: 'catalog', browser: {} as BrowserDriver, computer: {} as ComputerDriver,
      phoneScreenshot: async () => undefined,
    }),
    ...createMemoryTools({ store: memoryStore, sessionId: 'catalog', sessionManager: SessionManager.inMemory() }),
    ...new TaskTracker().tools(),
    ...asyncTools,
  ];
  const catalog = toolCatalog();
  assert.deepEqual(catalog.map(tool => tool.name), registered.map(tool => tool.name));
  for (const [index, tool] of registered.entries()) {
    assert.equal(catalog[index].label, tool.label, `${tool.name} label 漂移`);
    assert.equal(catalog[index].description, tool.description, `${tool.name} description 漂移`);
    assert.deepEqual(JSON.parse(JSON.stringify(catalog[index].parameters)), JSON.parse(JSON.stringify(tool.parameters)),
      `${tool.name} parameters 漂移`);
  }
});

test('toolCatalog 每项都有可直接展示的描述与对象参数 schema', () => {
  for (const tool of toolCatalog()) {
    assert(tool.label.trim(), `${tool.name} 缺少 label`);
    assert(tool.description.trim(), `${tool.name} 缺少 description`);
    if (tool.name.startsWith('computer_')) {
      // 唯一例外：computer_* 的 schema 整体来自 SDK 工厂（AGENTS.md 工具声明条款），
      // 不做 additionalProperties 断言，只验证形状可用。
      assert.equal((tool.parameters as { type?: string }).type, 'object', `${tool.name} 参数必须是对象`);
      assert.doesNotThrow(() => JSON.parse(JSON.stringify(tool.parameters)), `${tool.name} 参数必须可序列化`);
      continue;
    }
    const parameters = tool.parameters as { type?: string; additionalProperties?: boolean; anyOf?: { type: string; additionalProperties: boolean }[] };
    const variants = parameters.anyOf ?? [parameters as { type?: string; additionalProperties?: boolean }];
    for (const variant of variants) {
      assert.equal(variant.type, 'object', `${tool.name} 参数必须是对象或对象联合`);
      assert.equal(variant.additionalProperties, false, `${tool.name} 必须拒绝额外参数`);
    }
    assert.doesNotThrow(() => JSON.parse(JSON.stringify(tool.parameters)), `${tool.name} 参数必须可序列化`);
  }
});

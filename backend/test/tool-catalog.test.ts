import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PhoneActionQueue } from '../src/devices/phone-action-queue.js';
import type { ObservationRuntime } from '../src/phone-observation/runtime.js';
import { createUnifiedPhoneTools } from '../src/phone-observation/tools.js';
import { createHarnessTools } from '../src/agent/harness-tools.js';
import { toolCatalog } from '../src/tools/catalog.js';
import { rollDiceTool } from '../src/tools/roll-dice.js';
import { taskStateTool } from '../src/tools/task-state.js';

/** catalog 是 UI 投影：名称、顺序和四项元数据必须与真实注册的工具一致，避免两处漂移。 */
test('toolCatalog 与注册工具的名称、顺序和元数据一致', () => {
  const registered = [
    rollDiceTool,
    ...createHarnessTools(undefined, async () => ({ answer: '继续' })),
    ...createUnifiedPhoneTools({} as PhoneActionQueue, {} as ObservationRuntime),
    taskStateTool,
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
    const parameters = tool.parameters as { type?: string; additionalProperties?: boolean };
    assert.equal(parameters.type, 'object', `${tool.name} 参数必须是对象`);
    assert.equal(parameters.additionalProperties, false, `${tool.name} 必须拒绝额外参数`);
    assert.doesNotThrow(() => JSON.parse(JSON.stringify(tool.parameters)), `${tool.name} 参数必须可序列化`);
  }
});

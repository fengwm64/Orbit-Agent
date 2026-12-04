import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clampThinkingLevel, defaultThinkingLevel, isThinkingLevel, thinkingLevels } from '../src/agent/thinking.js';

test('thinkingLevels 包含完整七档并校验通过', () => {
  assert.deepEqual(thinkingLevels, ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(isThinkingLevel('max'), true);
  assert.equal(isThinkingLevel('ultra'), false);
});

test('clampThinkingLevel：受支持时原值返回', () => {
  for (const level of thinkingLevels) assert.equal(clampThinkingLevel(level, thinkingLevels), level);
});

test('clampThinkingLevel：deepseek 四档、kimi 三档与 mimo 两档按前后就近钳制', () => {
  assert.equal(clampThinkingLevel('minimal', ['off', 'low', 'high', 'max']), 'low');
  assert.equal(clampThinkingLevel('medium', ['off', 'low', 'high', 'max']), 'high');
  assert.equal(clampThinkingLevel('xhigh', ['off', 'low', 'high', 'max']), 'max');
  assert.equal(clampThinkingLevel('max', ['off', 'low', 'high', 'max']), 'max');
  assert.equal(clampThinkingLevel('off', ['low', 'high', 'max']), 'low');
  assert.equal(clampThinkingLevel('medium', ['low', 'high', 'max']), 'high');
  assert.equal(clampThinkingLevel('medium', ['off', 'high']), 'high');
  assert.equal(clampThinkingLevel('max', ['off', 'high']), 'high');
});

test('clampThinkingLevel：空集合兜底返回原值', () => {
  assert.equal(clampThinkingLevel('medium', []), 'medium');
});

test('defaultThinkingLevel：各模型中档，off/on 两档取开', () => {
  assert.equal(defaultThinkingLevel(['off', 'low', 'medium', 'high', 'xhigh']), 'medium'); // 五档中位
  assert.equal(defaultThinkingLevel(['off', 'minimal', 'low', 'medium', 'high', 'xhigh']), 'low'); // 六档偏下中位
  assert.equal(defaultThinkingLevel(['off', 'low', 'high', 'max']), 'low'); // 四档未显式配 defaultThinkingLevel 时的计算值
  assert.equal(defaultThinkingLevel(['low', 'high', 'max']), 'high'); // kimi 三档
  assert.equal(defaultThinkingLevel(['off', 'high']), 'high'); // mimo 开关两档取开
  assert.equal(defaultThinkingLevel([]), 'medium');
});

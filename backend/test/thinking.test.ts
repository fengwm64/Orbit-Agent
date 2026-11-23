import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clampThinkingLevel, defaultThinkingLevel, thinkingLevels } from '../src/agent/thinking.js';

test('clampThinkingLevel：受支持时原值返回', () => {
  for (const level of thinkingLevels) assert.equal(clampThinkingLevel(level, thinkingLevels), level);
});

test('clampThinkingLevel：deepseek 三档与 kimi 两档按前后就近钳制', () => {
  assert.equal(clampThinkingLevel('minimal', ['off', 'low', 'high']), 'low');
  assert.equal(clampThinkingLevel('medium', ['off', 'low', 'high']), 'high');
  assert.equal(clampThinkingLevel('xhigh', ['off', 'low', 'high']), 'high');
  assert.equal(clampThinkingLevel('off', ['low', 'high']), 'low');
  assert.equal(clampThinkingLevel('medium', ['low', 'high']), 'high');
  assert.equal(clampThinkingLevel('medium', ['off', 'high']), 'high');
});

test('clampThinkingLevel：空集合兜底返回原值', () => {
  assert.equal(clampThinkingLevel('medium', []), 'medium');
});

test('defaultThinkingLevel：各模型中档，off/on 两档取开', () => {
  assert.equal(defaultThinkingLevel(['off', 'low', 'medium', 'high', 'xhigh']), 'medium'); // luna 五档
  assert.equal(defaultThinkingLevel(['off', 'minimal', 'low', 'medium', 'high', 'xhigh']), 'low'); // terra 六档取偏下中位
  assert.equal(defaultThinkingLevel(['off', 'low', 'high']), 'low'); // deepseek 三档
  assert.equal(defaultThinkingLevel(['low', 'high']), 'low'); // kimi 两档无 off
  assert.equal(defaultThinkingLevel(['off', 'high']), 'high'); // mimo 开关两档取开
  assert.equal(defaultThinkingLevel([]), 'medium');
});

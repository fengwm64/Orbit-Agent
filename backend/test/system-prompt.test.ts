import test from 'node:test';
import assert from 'node:assert/strict';
import { systemPrompt } from '../src/agent/system-prompt.js';

test('system prompt defines Orbit as a personal Android GUI assistant', () => {
  assert.match(systemPrompt, /你是 Orbit，一个具备 Android 手机 GUI 感知与操作能力的个人智能助手/);
  assert.match(systemPrompt, /跨 App 执行操作/);
  assert.doesNotMatch(systemPrompt, /学习项目的助手/);
  assert.doesNotMatch(systemPrompt, /用中文简短回答/);
});

test('system prompt does not hardcode tool names', () => {
  assert.doesNotMatch(systemPrompt, /(?:phone|agent|roll)_\w+/);
  assert.doesNotMatch(systemPrompt, /\btask_state\b/);
});

test('system prompt keeps cross-tool observation and action semantics', () => {
  for (const term of ['observationId', 'actionable=false', 'afterObservation', 'completed', 'unknown/pending']) {
    assert.ok(systemPrompt.includes(term), `systemPrompt should include ${term}`);
  }
});

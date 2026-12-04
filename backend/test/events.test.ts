import assert from 'node:assert/strict';
import { test } from 'node:test';
import { writeSessionEvent } from '../src/agent/events.js';
import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent';

test('assistant_message 完整保留模型输出的每个内容块，不丢弃任何块', () => {
  const content = [
    { type: 'thinking', thinking: '先在脑中规划。', thinkingSignature: 'sig-think' },
    { type: 'text', text: '开始执行。', textSignature: 'sig-text' },
    { type: 'toolCall', id: 'call-1', name: 'phone_tap', arguments: { x: 1, y: 2 }, thoughtSignature: 'sig-tool' },
    { type: 'thinking', thinking: '补充思考。', redacted: true },
  ];
  const event = {
    type: 'message_end' as const,
    message: {
      role: 'assistant' as const, content, model: 'gpt-6-luna',
      usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3 },
      stopReason: 'toolUse' as const, durationMs: 100, timestamp: 1,
    },
  };
  let fields: Record<string, unknown> = {};
  let name = '';
  writeSessionEvent(event as AgentSessionEvent, (eventName, value = {}) => { name = eventName; fields = value; });
  assert.equal(name, 'assistant_message');
  assert.deepEqual(fields.content, content);
  assert.equal(fields.text, '开始执行。');
  assert.equal(fields.thinking, '先在脑中规划。补充思考。');
  // 文本拼接丢失的签名/工具块字段，仍完整存在于 content 中。
  const blocks = fields.content as typeof content;
  assert.equal(blocks[0].thinkingSignature, 'sig-think');
  assert.equal(blocks[1].textSignature, 'sig-text');
  assert.equal(blocks[2].name, 'phone_tap');
  assert.deepEqual(blocks[2].arguments, { x: 1, y: 2 });
  assert.equal(blocks[3].redacted, true);
});

test('tool_execution_end 在 isError 时剥离 Validation failed 的 Received arguments，正常返回保留原文', () => {
  const captured: { event: string; fields: Record<string, unknown> }[] = [];
  const write = (event: string, fields: Record<string, unknown> = {}) => { captured.push({ event, fields }); };

  writeSessionEvent({
    type: 'tool_execution_end',
    toolCallId: 'c-err',
    toolName: 'task_plan',
    isError: true,
    result: {
      content: [{ type: 'text', text: 'Validation failed for tool "task_plan":\n  - steps.0: additional\n\nReceived arguments:\n{"objective":"x"}' }],
      details: {},
    },
  } as AgentSessionEvent, write);

  writeSessionEvent({
    type: 'tool_execution_end',
    toolCallId: 'c-ok',
    toolName: 'computer_read',
    isError: false,
    result: {
      content: [{ type: 'text', text: 'Validation failed for tool "x"\n\nReceived arguments:\n{"keep":1}' }],
      details: {},
    },
  } as AgentSessionEvent, write);

  assert.equal((captured[0].fields.modelOutput as { text: string }).text,
    'Validation failed for tool "task_plan":\n  - steps.0: additional');
  assert.equal((captured[1].fields.modelOutput as { text: string }).text,
    'Validation failed for tool "x"\n\nReceived arguments:\n{"keep":1}');
});

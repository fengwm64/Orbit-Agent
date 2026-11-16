import test from 'node:test';
import assert from 'node:assert/strict';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { warnToolLoop } from '../src/agent/context/tool-loop.js';
import { projectContext } from '../src/agent/context/project.js';
import type { ContextMessages } from '../src/agent/context/evidence.js';
import { result } from './context-fixtures.js';

function history(args: Record<string, unknown>[], name = 'phone_tap'): ContextMessages {
  return args.flatMap((arguments_, index) => [
    { role: 'assistant', content: [{ type: 'toolCall', id: String(index), name, arguments: arguments_ }],
      api: 'openai-responses', provider: 'openai', model: 'test', stopReason: 'toolUse', timestamp: index,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } as AssistantMessage,
    result(name, String(index), { status: 'completed', afterObservation: { kind: 'phone_observation', observationId: String(index) } }, 'image'),
  ]);
}
const warned = (messages: ContextMessages) => JSON.stringify(messages).includes('tool_loop_warning');

test('相同执行参数跨观察/原因变化触发提醒，键顺序不影响；保留原因及最新截图且不修改原记录', () => {
  const messages = history([
    { observationId: 'a', reason: '启动下载，预期显示进度', x: 10, y: 20 },
    { y: 20, x: 10, observationId: 'b', reason: '发现暂停，恢复下载' },
    { x: 10, y: 20, observationId: 'c', reason: '重复点击' },
  ]);
  const projected = warnToolLoop(projectContext(messages), 3);
  assert(warned(projected));
  assert(!warned(messages));
  assert.equal(JSON.stringify(projected).match(/tool_loop_warning/g)?.length, 1);
  assert.match(JSON.stringify(projected), /发现暂停，恢复下载/);
  assert.equal(projected.reduce((count, m) => count + (m.role === 'toolResult' ? m.content.filter(p => p.type === 'image').length : 0), 0), 1);
  assert.deepEqual(projected[0], messages[0]);
});

test('参数或工具不同不算连续重复；新用户消息重置；配置阈值生效', () => {
  assert(!warned(warnToolLoop(history([{ x: 1 }, { x: 2 }, { x: 3 }]), 3)));
  assert(!warned(warnToolLoop(history([{ x: 1 }, { x: 1 }]), 3)));
  assert(warned(warnToolLoop(history([{ x: 1 }, { x: 1 }]), 2)));
  const same = history([{ x: 1 }, { x: 1 }, { x: 1 }]);
  same.splice(4, 0, { role: 'user', content: '新任务', timestamp: 1 });
  assert(!warned(warnToolLoop(same, 3)));
  const mixed = history([{ x: 1 }, { x: 1 }, { x: 1 }]);
  const middle = mixed[2] as AssistantMessage;
  if (middle.content[0].type === 'toolCall') middle.content[0].name = 'phone_drag';
  assert(!warned(warnToolLoop(mixed, 3)));
});

test('非手机动作严格比较全部参数；循环提醒不标记工具失败', () => {
  assert(!warned(warnToolLoop(history([{ reason: 'a' }, { reason: 'b' }, { reason: 'c' }], 'agent_wait'), 3)));
  const output = warnToolLoop(history([{}, {}, {}], 'phone_observe'), 3);
  assert(warned(output));
  const last = output.at(-1)!;
  assert(last.role === 'toolResult' && !last.isError);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { projectContext } from '../src/agent/context/project.js';
import { describeContext } from '../src/diagnostics/model-input.js';
import { taskStateOf } from '../src/agent/context/evidence.js';
import { observationOf } from '../src/tools/result.js';
import { observed, result, shot, task, taskResult } from './context-fixtures.js';

const placeholder = '该观察已被替换；仅最新观察代表当前状态。';
const textOf = (message: ReturnType<typeof result>) => message.role === 'toolResult'
  ? message.content.filter(part => part.type === 'text').map(part => part.text).join('\n') : '';

test('旧观察原位替换为占位符，最新观察完整，原始会话不变', () => {
  const messages = [shot('one'), observed('phone_tap', 'two', 'two')];
  const original = structuredClone(messages), projected = projectContext(messages);
  assert.equal(textOf(projected[0]), placeholder);
  assert.equal(observationOf(projected[1])?.observationId, 'two');
  assert.match(textOf(projected[1]), /^设备动作：已提交/);
  assert.match(textOf(projected[1]), /观察：two/);
  assert(!textOf(projected[1]).includes('{'));
  assert.deepEqual(messages, original); assert.equal(describeContext(projected).observationSnapshots, 1);
  assert.deepEqual(projected.map(message => message.role === 'toolResult' && message.toolCallId), ['one', 'two']);
});

test('动作或观察失败不复用旧观察，任务卡与普通执行事实保留', () => {
  const messages = [taskResult('task', task), shot('one'), result('phone_key', 'back', '设备动作：结果未知，可能已执行；先核验，不要重复。', undefined,
    { summary: { status: 'unknown' } })];
  const projected = projectContext(messages);
  assert.equal(taskStateOf(projected[0])?.objective, task.objective);
  assert.equal(textOf(projected[1]), placeholder);
  assert.match(textOf(projected[2]), /结果未知/);
  assert.equal(describeContext(projected).observationSnapshots, 0);
});

test('失败的 task_progress 不覆盖上一份有效清单', () => {
  const bad = { ...result('task_progress', 'bad', '只能更新当前步骤'), isError: true };
  const projected = projectContext([taskResult('task', task), bad]);
  assert.equal(taskStateOf(projected[0])?.objective, task.objective);
  assert.match(textOf(projected[1]), /只能更新当前步骤/);
});

test('更新任务卡只保留最新版本，不搬移清单或注入运行时工作区', () => {
  const messages = [taskResult('old', task), shot('one'), taskResult('new', { ...task, revision: 2 })];
  const projected = projectContext(messages);
  assert.equal(textOf(projected[0]), '此前的进度回执已归档。');
  assert.equal(observationOf(projected[1])?.observationId, 'one');
  assert.equal(taskStateOf(projected[2])?.revision, 2);
  assert(!JSON.stringify(projected).includes('runtime_gui_context'));
});

test('新用户回合清除旧观察；用户上传图片不被观察投影修改', () => {
  const user = { role: 'user' as const, timestamp: 1, content: [{ type: 'image' as const, mimeType: 'image/png', data: 'abc' }] };
  const projected = projectContext([shot('one'), user]);
  assert.equal(textOf(projected[0]), placeholder); assert.deepEqual(projected[1], user);
});

test('每次请求只保留最新观察的一张截图，历史图片全部移除', () => {
  const messages = [shot('one'), observed('phone_tap', 'two', 'two', 'two'), shot('three')];
  const projected = projectContext(messages);
  const images = projected.flatMap(message => message.role === 'toolResult'
    ? message.content.filter(part => part.type === 'image') : []);
  assert.equal(images.length, 1);
  assert.deepEqual(images, [{ type: 'image', mimeType: 'image/png', data: Buffer.from('three').toString('base64') }]);
  assert.equal(textOf(projected[0]), placeholder);
  assert.equal(textOf(projected[1]), placeholder);
  assert.equal(observationOf(projected[2])?.observationId, 'three');
});

test('新用户回合归档上轮任务回执', () => {
  const messages = [taskResult('old', task), { role: 'user' as const, timestamp: 1, content: '新任务' }];
  const projected = projectContext(messages);
  assert.equal(textOf(projected[0]), '此前的进度回执已归档。');
  assert.equal(describeContext(projected).taskTargets, 0);
});

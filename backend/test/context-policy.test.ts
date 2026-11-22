import assert from 'node:assert/strict';
import { test } from 'node:test';
import { projectContext } from '../src/agent/context/project.js';
import { describeContext } from '../src/diagnostics/model-input.js';
import { compact, observed, result, shot, task, taskResult } from './context-fixtures.js';

const placeholder = '该观察已被替换；仅最新观察代表当前状态。';
const textOf = (message: ReturnType<typeof result>) => message.role === 'toolResult'
  ? message.content.filter(part => part.type === 'text').map(part => part.text).join('\n') : '';
const jsonOf = (message: ReturnType<typeof result>) => message.role === 'toolResult'
  ? message.content.filter(part => part.type === 'text').flatMap(part => part.text.split('\n'))
    .map(line => { try { return JSON.parse(line); } catch { return undefined; } })
    .find(value => value && (typeof value.observationId === 'string' || typeof value.objective === 'string'))
  : undefined;

test('旧观察原位替换为占位符，最新观察完整，原始会话不变', () => {
  const messages = [shot('one'), observed('phone_tap', 'two', 'two')];
  const original = structuredClone(messages), projected = projectContext(messages);
  assert.equal(textOf(projected[0]), placeholder);
  assert.deepEqual(jsonOf(projected[1]), compact('two'));
  assert.match(textOf(projected[1]), /^已完成。/);
  assert.deepEqual(messages, original); assert.equal(describeContext(projected).observationSnapshots, 1);
  assert.deepEqual(projected.map(message => message.role === 'toolResult' && message.toolCallId), ['one', 'two']);
});

test('动作或观察失败不复用旧观察，任务卡与普通执行事实保留', () => {
  const messages = [taskResult('task', task), shot('one'), result('phone_key', 'back', '动作结果未知：capture_failed — failed')];
  const projected = projectContext(messages);
  assert.equal(jsonOf(projected[0]).objective, task.objective);
  assert.equal(textOf(projected[1]), placeholder);
  assert.match(textOf(projected[2]), /动作结果未知/);
  assert.equal(describeContext(projected).observationSnapshots, 0);
});

test('失败的 task_state 不覆盖上一份有效清单', () => {
  const bad = { ...result('task_state', 'bad', '任务清单无效：key 重复'), isError: true };
  const projected = projectContext([taskResult('task', task), bad]);
  assert.equal(jsonOf(projected[0]).objective, task.objective);
  assert.match(textOf(projected[1]), /任务清单无效/);
});

test('更新任务卡只保留最新版本，不搬移清单或注入运行时工作区', () => {
  const messages = [taskResult('old', task), shot('one'), taskResult('new', { ...task, acceptance: '新条件' })];
  const projected = projectContext(messages);
  assert.equal(textOf(projected[0]), '该任务清单已被后续提交替换。');
  assert.deepEqual(jsonOf(projected[1]), compact('one'));
  assert.equal(jsonOf(projected[2]).acceptance, '新条件');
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
  assert.equal(textOf(projected[1]), `已完成。\n${placeholder}`);
  assert.deepEqual(jsonOf(projected[2]), compact('three'));
});

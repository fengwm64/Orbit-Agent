import assert from 'node:assert/strict';
import { test } from 'node:test';
import { projectContext } from '../src/agent/context/project.js';
import { describeContext } from '../src/diagnostics/model-input.js';
import { result, task } from './context-fixtures.js';

const observe = (id: string) => ({ kind: 'phone_observation', observationId: id, summary: '测试界面',
  screenshotAvailable: true, actionable: true, stability: 'stable', screen: { width: 100, height: 200, rotation: 0 } });
const parse = (message: ReturnType<typeof result>) => message.role === 'toolResult' && message.content[0].type === 'text' ? JSON.parse(message.content[0].text) : undefined;

test('旧融合观察原位替换为占位符，最新观察完整，原始会话不变', () => {
  const messages = [result('phone_observe', 'one', observe('one')), result('phone_tap', 'two', { status: 'completed', afterObservation: observe('two') })];
  const original = structuredClone(messages), projected = projectContext(messages);
  assert.equal(parse(projected[0]).kind, 'observation_placeholder');
  const metadata = observe('two');
  assert.deepEqual(parse(projected[1]).afterObservation, metadata);
  assert.equal(parse(projected[1]).status, 'completed');
  assert.deepEqual(messages, original); assert.equal(describeContext(projected).observationSnapshots, 1);
  assert.deepEqual(projected.map(m => m.role === 'toolResult' && m.toolCallId), ['one', 'two']);
});

test('动作或观察失败不复用旧观察，任务卡与普通执行事实保留', () => {
  const messages = [result('task_state', 'task', task), result('phone_observe', 'one', observe('one')),
    result('phone_key', 'back', { status: 'completed', observationError: { code: 'failed' } })];
  const projected = projectContext(messages);
  assert.deepEqual(parse(projected[0]), task); assert.equal(parse(projected[1]).kind, 'observation_placeholder');
  assert.equal(parse(projected[2]).observationError.code, 'failed');
  assert.equal(describeContext(projected).observationSnapshots, 0);
});

test('更新任务卡只保留最新版本，不搬移清单或注入运行时工作区', () => {
  const messages = [result('task_state', 'old', task), result('phone_observe', 'one', observe('one')),
    result('task_state', 'new', { ...task, acceptance: '新条件' })];
  const projected = projectContext(messages);
  assert.equal(parse(projected[0]).kind, 'superseded_task_state');
  assert.equal(parse(projected[1]).kind, 'phone_observation');
  assert.equal(parse(projected[2]).acceptance, '新条件');
  assert(!JSON.stringify(projected).includes('runtime_gui_context'));
});

test('新用户回合清除旧观察；用户上传图片不被观察投影修改', () => {
  const user = { role: 'user' as const, timestamp: 1, content: [{ type: 'image' as const, mimeType: 'image/png', data: 'abc' }] };
  const projected = projectContext([result('phone_observe', 'one', observe('one')), user]);
  assert.equal(parse(projected[0]).kind, 'observation_placeholder'); assert.deepEqual(projected[1], user);
});

test('每次请求只保留最新观察的一张截图，历史图片全部移除', () => {
  const shot = (id: string) => ({ type: 'image' as const, mimeType: 'image/png', data: id });
  const messages = [
    result('phone_observe', 'one', observe('one')),
    result('phone_tap', 'two', { status: 'completed', afterObservation: observe('two') }),
    result('phone_observe', 'three', observe('three')),
  ];
  for (const message of messages)
    if (message.role === 'toolResult') message.content.push(shot(message.toolCallId));
  const projected = projectContext(messages);
  const images = projected.flatMap(message => message.role === 'toolResult'
    ? message.content.filter(part => part.type === 'image') : []);
  assert.deepEqual(images, [shot('three')]);
  assert.equal(parse(projected[0]).kind, 'observation_placeholder');
  assert.equal(parse(projected[1]).afterObservation.kind, 'observation_placeholder');
  assert.equal(parse(projected[2]).kind, 'phone_observation');
});

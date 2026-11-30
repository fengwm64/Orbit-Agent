import assert from 'node:assert/strict';
import { test } from 'node:test';
import { projectContext } from '../src/agent/context/project.js';
import { describeContext } from '../src/diagnostics/model-input.js';
import { taskStateOf } from '../src/agent/context/evidence.js';
import { observationOf } from '../src/tools/result.js';
import type { ContextMessages } from '../src/agent/context/evidence.js';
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

// ── 浏览器观察的投影（P0-1：browser_observation / browser_act 嵌套观察同受裁剪） ──

/** browser_observe 工具结果：summary 即观察（含截图元信息），截图本体在 content image。 */
function browserShot(id: string, image = 'b'): ContextMessages[number] {
  return result('browser_observe', id, `页面：https://example.com/${id}\n截图尺寸：1280 × 632`, image,
    { summary: { kind: 'browser_observation', url: `https://example.com/${id}`, title: 'Example',
      screenshot: { mimeType: 'image/png', base64: 'stripped-from-summary', width: 1280, height: 632 } } });
}

/** browser_act 工具结果：观察嵌在 summary.observation，截图元信息已剥离。 */
function browserAct(id: string, image?: string): ContextMessages[number] {
  return result('browser_act', id, '命令结果（顺序执行，遇错即停）：\nclick: ok', image,
    { summary: { kind: 'browser_act', outcomes: [{ command: 'click', ok: true }],
      observation: { kind: 'browser_observation', url: `https://example.com/${id}`, screenshot: undefined } } });
}

test('浏览器 observe 后最新截图保留 1 张，旧浏览器观察被占位符替换', () => {
  const messages = [browserShot('one'), browserShot('two', 'two')];
  const projected = projectContext(messages);
  assert.equal(textOf(projected[0]), placeholder, '旧浏览器观察文本被占位');
  assert.match(textOf(projected[1]), /页面：https:\/\/example\.com\/two/);
  const images = projected.flatMap(message => message.role === 'toolResult'
    ? message.content.filter(part => part.type === 'image') : []);
  assert.equal(images.length, 1, '只保留最新一张浏览器截图');
  assert.equal(images[0].data, Buffer.from('two').toString('base64'));
});

test('browser_act 的嵌套观察同样被识别为当前观察', () => {
  const messages = [browserShot('one'), browserAct('act', 'act-img')];
  const projected = projectContext(messages);
  assert.equal(textOf(projected[0]), placeholder);
  const images = projected.flatMap(message => message.role === 'toolResult'
    ? message.content.filter(part => part.type === 'image') : []);
  assert.deepEqual(images, [{ type: 'image', mimeType: 'image/png', data: Buffer.from('act-img').toString('base64') }]);
});

test('手机与浏览器观察交错时「最新者胜」，其余全部占位', () => {
  const messages = [shot('phone-1'), browserShot('web-1', 'web-1'), observed('phone_tap', 'tap', 'phone-2'), browserShot('web-2', 'web-2')];
  const projected = projectContext(messages);
  assert.equal(textOf(projected[0]), placeholder);
  assert.equal(textOf(projected[1]), placeholder);
  assert.equal(textOf(projected[2]), placeholder);
  assert.match(textOf(projected[3]), /页面：https:\/\/example\.com\/web-2/);
  const images = projected.flatMap(message => message.role === 'toolResult'
    ? message.content.filter(part => part.type === 'image') : []);
  assert.equal(images.length, 1);
  assert.equal(images[0].data, Buffer.from('web-2').toString('base64'));
});

test('纯浏览器会话（无手机观察）投影不退化', () => {
  const messages = [browserShot('w1'), browserAct('a1'), browserShot('w2', 'w2')];
  const projected = projectContext(messages);
  const images = projected.flatMap(message => message.role === 'toolResult'
    ? message.content.filter(part => part.type === 'image') : []);
  assert.equal(images.length, 1);
  assert.equal(images[0].data, Buffer.from('w2').toString('base64'));
  assert.equal(textOf(projected[0]), placeholder);
  assert.equal(textOf(projected[1]), placeholder);
  assert.match(textOf(projected[2]), /页面：https:\/\/example\.com\/w2/);
});

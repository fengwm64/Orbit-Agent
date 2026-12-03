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

// ── N2：无截图的观察不顶掉上一张真实截图 ──────────────────────────────────────

test('N2：act（无截图）后上一张 observe 截图仍在；act 文本在被更新观察取代后占位', () => {
  const messages = [browserShot('one', 'one'), browserAct('act-no-img'), browserShot('two', 'two')];
  const projected = projectContext(messages);
  const images = projected.flatMap(message => message.role === 'toolResult'
    ? message.content.filter(part => part.type === 'image') : []);
  assert.equal(images.length, 1, '最新含图观察的截图保留（无图 act 未夺走前一张）');
  assert.equal(images[0].data, Buffer.from('two').toString('base64'));
  assert.equal(textOf(projected[0]), placeholder, '旧 observe 文本被占位');
  assert.equal(textOf(projected[1]), placeholder, '无图 act 文本在被更新观察取代后占位');
  assert.match(textOf(projected[2]), /页面：https:\/\/example\.com\/two/);
});

test('N2：screenshot 命令失败的 observe 不清空上一张截图', () => {
  const failedShot = result('browser_observe', 'bad', '页面：https://example.com/x', undefined,
    { summary: { kind: 'browser_observation', url: 'https://example.com/x', screenshot: undefined } });
  const messages = [browserShot('good', 'good'), failedShot];
  const projected = projectContext(messages);
  const images = projected.flatMap(message => message.role === 'toolResult'
    ? message.content.filter(part => part.type === 'image') : []);
  assert.equal(images.length, 1);
  assert.equal(images[0].data, Buffer.from('good').toString('base64'));
});

test('N2：无图 act 之后再次含图 observe，最新截图胜出', () => {
  const messages = [browserShot('w1', 'w1'), browserAct('a1'), browserShot('w2', 'w2'), browserAct('a2')];
  const projected = projectContext(messages);
  const images = projected.flatMap(message => message.role === 'toolResult'
    ? message.content.filter(part => part.type === 'image') : []);
  assert.equal(images.length, 1);
  assert.equal(images[0].data, Buffer.from('w2').toString('base64'), '保留的是最近一次含图观察的截图');
  // 末尾无图 act 是最新观察：其文本是当前信息（不占位），截图仍来自 w2——双轨各自语义。
  assert.match(textOf(projected[3]), /命令结果/, '最新无图 act 的文本保留为当前信息');
});

test('afterObservation 兜底收紧：缺 observationId 的对象不再被识别为屏幕观察', () => {
  const impostor = result('phone_tap', 'x', '设备动作：已提交', undefined, { summary: { afterObservation: { note: '任意对象' } } });
  const messages = [shot('one'), impostor];
  const projected = projectContext(messages);
  assert.equal(textOf(projected[0]), placeholder, 'shot 仍被占位（changesScreen 命中）');
  assert.match(textOf(projected[1]), /设备动作：已提交/, 'impostor 文本不被占位（未被认定为屏幕观察）');
  assert.equal(describeContext(projected).images.length, 1, '上一张截图未被顶掉');
});

test('browser_act 拆轨：旧观察仅替换观察快照，eval/download 等命令结果永久保留；参数拒绝不顶掉上帧观察', () => {
  const splitAct: ContextMessages[number] = {
    role: 'toolResult', toolCallId: 'a1', toolName: 'browser_act', timestamp: 1, isError: false,
    content: [
      { type: 'text', text: '命令结果（顺序执行，遇错即停）：\neval: ok. 值：https://www.ccf.org.cn/download?ID=ABC' },
      { type: 'text', text: '页面：https://www.ccf.org.cn/ — CCF\n可交互元素（ref 句柄）：\n- link "目录" [ref=e1]' },
    ],
    details: { summary: { kind: 'browser_act', outcomes: [{ command: 'eval', ok: true }],
      observation: { kind: 'browser_observation', url: 'https://www.ccf.org.cn/' } } },
  };
  const rejected: ContextMessages[number] = {
    role: 'toolResult', toolCallId: 'a2', toolName: 'browser_act', timestamp: 2, isError: true,
    content: [{ type: 'text', text: '浏览器命令被拒绝（invalid_request）：Unrecognized key: "ref"' }],
    details: { summary: { kind: 'browser_tool_error', error: 'invalid_request' } },
  };
  // 1. 参数校验失败（未触达页面）后，上一帧 splitAct 的命令结果和观察都完整保留
  const afterRejected = projectContext([splitAct, rejected]);
  assert.match(textOf(afterRejected[0]), /download\?ID=ABC/);
  assert.match(textOf(afterRejected[0]), /ref=e1/);

  // 2. 新观察到来后，splitAct 的观察帧被替换为占位符，但命令结果原文保留
  const afterNewObs = projectContext([splitAct, browserShot('two', 'two')]);
  const a1Parts = (afterNewObs[0] as Extract<ContextMessages[number], { role: 'toolResult' }>).content.filter(p => p.type === 'text');
  assert.equal(a1Parts.length, 2);
  assert.match(a1Parts[0].text, /download\?ID=ABC/, 'eval 命令结果必须保留');
  assert.equal(a1Parts[1].text, placeholder, '旧观察帧被占位');

  // 3. 新 user 回合同样保留历史命令结果，仅占位观察帧
  const afterUser = projectContext([splitAct, { role: 'user', timestamp: 3, content: '请回顾刚才的下载链接' }]);
  const uParts = (afterUser[0] as Extract<ContextMessages[number], { role: 'toolResult' }>).content.filter(p => p.type === 'text');
  assert.match(uParts[0].text, /download\?ID=ABC/);
  assert.equal(uParts[1].text, placeholder);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ContextProjector, createProjectionState, projectContext, sanitizeValidationErrorText } from '../src/agent/context/project.js';
import { harnessConfig } from '../src/app/harness-config.js';
import { describeContext } from '../src/diagnostics/model-input.js';
import { replayCall } from '../src/diagnostics/context-probe.js';
import type { ContextMessages } from '../src/agent/context/evidence.js';
import { observed, result, shot, task, taskResult } from './context-fixtures.js';

const placeholder = '该观察已被替换；如需当前状态，请重新观察。';
const textOf = (message: ContextMessages[number]) => message.role === 'toolResult'
  ? message.content.filter(part => part.type === 'text').map(part => part.text).join('\n') : '';
const user = (content: string): ContextMessages[number] => ({ role: 'user', content, timestamp: 0 });
const call = (id: string, name = 'phone_observe') => replayCall(id, name, {}, 'gpt-6-luna');
const smallDom = '页面：https://example.com';
const largeDom = '树'.repeat(512);
const receipt = '命令结果：eval 返回下载链接 https://example.com/report.pdf';
const model = { contextWindow: 500_000, cost: { input: 10, cacheRead: 1 } };

function browser(id: string, text = smallDom, withImage = false) {
  return result('browser_observe', id, text, withImage ? id : undefined, {
    summary: { kind: 'browser_observation', url: 'https://example.com' },
  });
}

function browserAct(id: string, text: string, withImage = false): ContextMessages[number] {
  return {
    role: 'toolResult', toolName: 'browser_act', toolCallId: id, isError: false, timestamp: 0,
    content: [
      { type: 'text', text: receipt },
      { type: 'text', text },
      ...(withImage ? [{ type: 'image' as const, mimeType: 'image/png', data: id }] : []),
    ],
    details: { summary: { kind: 'browser_act', observation: { url: 'https://example.com' } } },
  };
}

function attachment(id: string): ContextMessages[number] {
  return { role: 'user', timestamp: 0, content: [{ type: 'image', mimeType: 'image/png', data: id }] };
}

test('连续手机操作只回收紧邻上一帧，保留动作回执和原消息，状态持续单调', () => {
  const projector = new ContextProjector();
  const first = [user('开始'), call('old', 'phone_tap'), observed('phone_tap', 'old', 'old', 'old')];
  assert.equal(projector.project(first).decision.mode, 'none');
  const second = [...first, taskResult('plan', task), call('mid'), shot('mid')];
  const original = structuredClone(second);
  const singlePass = projectContext(second);
  assert.equal(describeContext(singlePass).images.length, 1);
  assert.match(textOf(singlePass[2]), /^设备动作：已提交[^\n]+\n该观察已被替换/);
  assert.deepEqual(second, original);
  assert.equal(projector.project(second).decision.mode, 'tail_phone');
  const third = [...second, call('new'), shot('new')];
  assert.equal(describeContext(projector.project(third).messages).images.length, 1);
  assert.deepEqual(projector.snapshot().tailPrunedCallIds, ['old', 'mid']);
  const resumed = new ContextProjector(projector.snapshot()).project([...third, user('下一轮')]);
  assert.equal(resumed.decision.mode, 'steady');
  assert.equal(describeContext(resumed.messages).images.length, 1);
});

test('手机队尾按 UTF-8 计算间隔，保留远距截图、浏览器截图和用户图', () => {
  const bridge = (text: string) => result('computer_read', 'gap', text);
  for (const [gap, count] of [['界'.repeat(500), 1], ['界'.repeat(501), 2]] as const) {
    const messages = [shot('far'), bridge(gap), call('tail'), shot('tail')];
    assert.equal(describeContext(projectContext(messages)).images.length, count);
  }
  for (const anchor of [browser('browser', smallDom, true), attachment('upload')]) {
    const messages = [shot('old'), anchor, call('tail'), shot('tail')];
    assert.equal(describeContext(projectContext(messages)).images.length, 3);
  }
  const state = createProjectionState();
  state.domWatermarkBefore = 2;
  const messages = [shot('prior'), browser('old-dom', '界'.repeat(1000)), call('new'), shot('new')];
  const projected = new ContextProjector(state).project(messages);
  assert.equal(projected.decision.mode, 'tail_phone', '间隔使用已占位文本的字节数');
});

test('无图的手机变更可回收上一帧，纯读工具与新用户回合仍保留历史', () => {
  const prefix = [call('old'), shot('old')];
  const noImageAction = [...prefix, call('tap', 'phone_tap'), observed('phone_tap', 'tap', 'tap')];
  assert.equal(describeContext(projectContext(noImageAction)).images.length, 0);
  const noImageObserve = [...prefix, call('read'), observed('phone_observe', 'read', 'read')];
  assert.deepEqual(projectContext(noImageObserve), noImageObserve);
  const history = [...prefix, taskResult('plan', task), browser('earlier', largeDom), attachment('old-user'),
    browserAct('later', largeDom), taskResult('progress', { ...task, revision: 2 }), user('继续')];
  assert.deepEqual(projectContext(history), history);
});

test('图片水位线只回收旧图与大快照，留住最新图、最新浏览器观察和当前用户图', () => {
  const narrowDom = '界'.repeat(511);
  const messages = [
    attachment('archived'), browser('small', narrowDom, true), browserAct('large-act', largeDom, true),
    browser('large-observe', largeDom, true), attachment('keep'), browserAct('small-act', smallDom, true),
    browser('latest-image', smallDom, true), browserAct('latest-observation', largeDom),
  ];
  const projector = new ContextProjector();
  const { messages: projected, decision } = projector.project(messages, model);
  assert.equal(decision.mode, 'watermark_sweep');
  assert.equal(decision.reason, 'image_watermark');
  assert.equal(decision.imageWatermarkBefore, 6);
  assert.equal(decision.domWatermarkBefore, 7);
  assert.equal(decision.maxUnprunedImages, 6);
  assert.equal(decision.reclaimedImages, 5);
  assert.equal(decision.reclaimedSnapshots, 2);
  assert.equal(decision.reclaimedEstimatedTokens, 5 * 1200 + 1024);
  assert.equal(describeContext(projected).images.length, 2);
  assert.match(JSON.stringify(projected[0]), /此前上传的图片已归档/);
  assert.equal(textOf(projected[1]), narrowDom);
  assert.equal(textOf(projected[2]), receipt + '\n' + placeholder);
  assert.equal(textOf(projected[3]), placeholder);
  assert.deepEqual(projected[4], messages[4]);
  assert.equal(textOf(projected[5]), receipt + '\n' + smallDom);
  assert.deepEqual(projected.slice(6), messages.slice(6));

  const checkpoint = projector.snapshot();
  assert.deepEqual(checkpoint.protectedUserImageIndexes, [4]);
  const continued = [...messages, browser('append', smallDom, true)];
  const steadyProjector = new ContextProjector(checkpoint);
  const steady = steadyProjector.project(continued, model);
  assert.equal(steady.decision.mode, 'steady');
  assert.deepEqual(steady.messages.slice(0, messages.length), projected);
  assert.equal(steady.decision.reclaimedImages, 0);

  // 追加新用户轮次时，水位线内仍受保护的历史用户附件保持不变，直到下次 watermark_sweep 才解除保护
  const followUpUser = { role: 'user' as const, content: [{ type: 'text' as const, text: '继续下一轮' }], timestamp: 1 };
  const nextTurnSteady = steadyProjector.project([...continued, followUpUser], model);
  assert.equal(nextTurnSteady.decision.mode, 'steady');
  assert.equal(nextTurnSteady.decision.triggered, false);
  assert.equal(nextTurnSteady.decision.reclaimedImages, 0);
  assert.deepEqual(nextTurnSteady.messages.slice(0, messages.length), projected);

  const sweepAgain = steadyProjector.project([
    ...continued,
    followUpUser,
    ...Array.from({ length: 12 }, (_, index) => browser(`fill-${index}`, smallDom, true)),
  ], model);
  assert.equal(sweepAgain.decision.mode, 'watermark_sweep');
  assert.equal(sweepAgain.decision.triggered, true);
  assert.deepEqual((sweepAgain.messages[4] as { content: unknown }).content, [
    { type: 'text', text: '此前上传的图片已归档，见附件清单。' },
  ]);
  assert.deepEqual(steadyProjector.snapshot().protectedUserImageIndexes, []);
});

test('压力回收要求有足量可回收内容，浏览器拒绝不会替代有效观察', () => {
  const error = result('browser_act', 'invalid', 'invalid_request', undefined, { summary: { kind: 'browser_tool_error' } });
  const modelUnderPressure = { ...model, contextWindow: 1000 };
  const smaller = [browser('older', largeDom), browser('latest', largeDom), error];
  assert.equal(new ContextProjector().project(smaller, modelUnderPressure).decision.mode, 'none');

  const bigger = [browser('older', '界'.repeat(4000)), browserAct('latest', largeDom), error];
  const { messages, decision } = new ContextProjector().project(bigger, modelUnderPressure);
  assert.equal(decision.reason, 'context_pressure');
  assert.equal(decision.contextBudgetTokens, 450);
  assert.equal(decision.domWatermarkBefore, 1);
  assert.equal(decision.imageWatermarkBefore, bigger.length);
  assert.equal(textOf(messages[0]), placeholder);
  assert.deepEqual(messages.slice(1), bigger.slice(1));
});

test('摊销收益与模型价差共同决定提前回收，保留最新含图消息中的所有图片', () => {
  const messages = [browser('older', '界'.repeat(12_000)), browser('latest', largeDom)];
  const settings = { ...harnessConfig.contextProjection, contextPressureMaxTokens: 70_000 };
  const favorable = new ContextProjector(undefined, settings).project(messages, model);
  assert.equal(favorable.decision.reason, 'token_roi');
  assert.equal(favorable.decision.contextBudgetTokens, 70_000);
  const expensiveCache = { ...model, cost: { input: 50, cacheRead: 1 } };
  const moreSurviving = [...messages, user('文'.repeat(5000))];
  const unfavorable = new ContextProjector(undefined, settings).project(moreSurviving, expensiveCache);
  assert.equal(unfavorable.decision.mode, 'none');
  assert.equal(unfavorable.decision.cacheRatio, 50);
  assert.equal(unfavorable.decision.maxUnprunedImages, 10);

  const sixImages: ContextMessages[number] = {
    role: 'user', timestamp: 0,
    content: Array.from({ length: 6 }, () => ({ type: 'image', mimeType: 'image/png', data: 'latest' })),
  };
  const protectedImages = new ContextProjector().project([sixImages]);
  assert.equal(protectedImages.decision.mode, 'none');
  assert.deepEqual(protectedImages.messages, [sixImages]);
});

test('projectContext 剥离 Validation failed 的 Received arguments，截断超长 Invalid arguments，不影响普通文本', () => {
  type ToolResultMsg = Extract<ContextMessages[number], { role: 'toolResult' }>;
  const validationErr: ToolResultMsg = {
    ...(result('task_plan', 'v1', 'Validation failed for tool "task_plan":\n  - steps.0.status: schema is false\n\nReceived arguments:\n{\n  "steps": []\n}') as ToolResultMsg),
    isError: true,
  };
  const longRaw = 'x'.repeat(620);
  const invalidJsonErr: ToolResultMsg = {
    ...(result('computer_write', 'v2', `Invalid arguments for tool "computer_write": Unterminated string\n\nReceived arguments:\n${longRaw}`) as ToolResultMsg),
    isError: true,
  };
  const shortInvalidErr: ToolResultMsg = {
    ...(result('echo', 'v3', 'Invalid arguments for tool "echo": Unexpected end\n\nReceived arguments:\n{"a":') as ToolResultMsg),
    isError: true,
  };
  const normalToolWithPhrase = result('computer_read', 'v4', 'Validation failed for tool "x":\n\nReceived arguments:\n{"keep": true}');
  const original: ContextMessages = structuredClone([validationErr, invalidJsonErr, shortInvalidErr, normalToolWithPhrase]);

  const projected = projectContext(original);
  assert.equal(textOf(projected[0]), 'Validation failed for tool "task_plan":\n  - steps.0.status: schema is false');
  assert.equal(
    textOf(projected[1]),
    `Invalid arguments for tool "computer_write": Unterminated string\n\nReceived arguments:\n${'x'.repeat(500)}…（已截断，共 620 字符）`,
  );
  assert.equal(textOf(projected[2]), textOf(shortInvalidErr));
  assert.equal(textOf(projected[3]), textOf(normalToolWithPhrase));
  assert.equal(sanitizeValidationErrorText('普通错误\n\nReceived arguments:\n{}'), '普通错误\n\nReceived arguments:\n{}');
  assert.match(textOf(original[0]), /Received arguments:/, '原始消息数组不被改写');
});

test('失败或无图 phone 动作不触发 tail_phone；生效时统计回收图像与 token 估算', () => {
  type ToolResultMsg = Extract<ContextMessages[number], { role: 'toolResult' }>;
  const phoneErrorNoImg: ToolResultMsg = {
    ...(result('phone_tap', 'p-err', 'Validation failed') as ToolResultMsg),
    isError: true,
  };

  const noTail = new ContextProjector().project([
    user('开始'),
    call('p1', 'phone_tap'),
    observed('phone_tap', 'p1', 'p1', 'p1'),
    call('p-err', 'phone_tap'),
    phoneErrorNoImg,
  ], model);
  assert.equal(noTail.decision.mode, 'none');
  assert.equal(noTail.decision.tailPrunedCount, 0);
  assert.equal(noTail.decision.reclaimedImages, 0);
  assert.equal((noTail.messages[2] as ToolResultMsg).content.some(p => p.type === 'image'), true);

  const tailed = new ContextProjector().project([
    user('开始'),
    call('p1', 'phone_tap'),
    observed('phone_tap', 'p1', 'p1', 'p1'),
    call('p2', 'phone_tap'),
    observed('phone_tap', 'p2', 'p2', 'p2'),
  ], model);
  assert.equal(tailed.decision.mode, 'tail_phone');
  assert.equal(tailed.decision.triggered, true);
  assert.equal(tailed.decision.tailPrunedCount, 1);
  assert.equal(tailed.decision.reclaimedImages, 1);
  assert(tailed.decision.reclaimedEstimatedTokens > 0);
  assert.equal((tailed.messages[2] as ToolResultMsg).content.some(p => p.type === 'image'), false);
  assert(textOf(tailed.messages[2]).includes(placeholder));
});

test('DOM 快照替换保留头尾元信息、非 DOM act 不顶替最新快照、跳过非观察类工具图片', () => {
  type ToolResultMsg = Extract<ContextMessages[number], { role: 'toolResult' }>;
  const domText = (url: string, bodyLen: number) => [
    `当前页面：${url}`,
    '可交互元素（ref 句柄）：',
    '节'.repeat(bodyLen),
    '待处理对话框 [alert]：请确认',
    'epoch：5',
  ].join('\n');

  const oldDom = browser('b-old', domText('https://old.example', 3000), true);
  const customImageTool: ToolResultMsg = {
    ...(result('artifact_deliver', 'art-1', '已生成图表') as ToolResultMsg),
    content: [
      { type: 'text', text: '已生成图表' },
      { type: 'image', mimeType: 'image/png', data: 'artifact-preview' },
    ],
  };
  const latestRealDom = browser('b-latest-dom', domText('https://latest.example', 2400), false);
  const noDomAct = browserAct('b-nodom', '当前标签页：t1\nURL：https://latest.example/next\nepoch：6', false);
  const latestImg = browser('b-img', '当前页面：https://latest.example/img', true);

  const settings = { ...harnessConfig.contextProjection, contextPressureMaxTokens: 1, minReclaimTokens: 1 };
  const swept = new ContextProjector(undefined, settings).project(
    [oldDom, customImageTool, latestRealDom, noDomAct, latestImg],
    model,
  );
  assert.equal(swept.decision.mode, 'watermark_sweep');
  assert.equal(swept.decision.reclaimedSnapshots, 1);

  const oldText = textOf(swept.messages[0]);
  assert.match(oldText, /当前页面：https:\/\/old\.example/);
  assert(oldText.includes(placeholder));
  assert.doesNotMatch(oldText, /节/);
  assert.match(oldText, /待处理对话框 \[alert\]：请确认/);
  assert.match(oldText, /epoch：5/);
  assert.equal((swept.messages[0] as ToolResultMsg).content.some(p => p.type === 'image'), false);

  // 非观察类工具图片不被水位线吞掉
  assert.equal((swept.messages[1] as ToolResultMsg).content.some(p => p.type === 'image'), true);
  // 没有 DOM 正文的 browser_act 不顶替 latestRealDom
  assert.match(textOf(swept.messages[2]), /节{100}/);
});

test('大体积旧 computer_bash 输出纳入水位线清理，保留退出码、小输出与最新大输出且前缀单调稳定', () => {
  type ToolResultMsg = Extract<ContextMessages[number], { role: 'toolResult' }>;
  const bashMsg = (id: string, bodyBytes: number, exitCode?: number): ToolResultMsg => {
    const body = '字'.repeat(Math.ceil(bodyBytes / 3));
    const text = exitCode !== undefined ? `${body}\nCommand exited with code ${exitCode}` : body;
    return {
      ...(result('computer_bash', id, text) as ToolResultMsg),
      isError: exitCode !== undefined && exitCode !== 0,
    };
  };

  const messages: ContextMessages = [
    bashMsg('b-old-ok', 5000),
    bashMsg('b-small', 500),
    bashMsg('b-old-fail', 5000, 1),
    bashMsg('b-latest-large', 5000),
  ];

  const settings = { ...harnessConfig.contextProjection, contextPressureMaxTokens: 1, minReclaimTokens: 100 };
  const projector = new ContextProjector(undefined, settings);
  const swept = projector.project(messages, model);
  assert.equal(swept.decision.mode, 'watermark_sweep');
  assert.equal(swept.decision.triggered, true);
  assert.equal(swept.decision.reclaimedBashOutputs, 2);
  assert.equal(swept.decision.bashWatermarkBefore, 3);
  assert(swept.decision.reclaimedEstimatedTokens >= 3000);

  assert.equal(textOf(swept.messages[0]), '该命令的较长输出已清理；如需复查请重新执行，或读取已写入的临时文件。');
  assert.deepEqual(swept.messages[1], messages[1]);
  assert.equal(textOf(swept.messages[2]), '该命令的较长输出已清理；如需复查请重新执行，或读取已写入的临时文件。\nCommand exited with code 1');
  assert.deepEqual(swept.messages[3], messages[3]);

  const checkpoint = projector.snapshot();
  assert.equal(checkpoint.bashWatermarkBefore, 3);
  const steady = new ContextProjector(checkpoint, harnessConfig.contextProjection).project(
    [...messages, bashMsg('b-next-small', 300)],
    model,
  );
  assert.equal(steady.decision.mode, 'steady');
  assert.equal(steady.decision.triggered, false);
  assert.equal(steady.decision.reclaimedBashOutputs, 0);
  assert.deepEqual(steady.messages.slice(0, messages.length), swept.messages);
});

test('旧 DOM 快照和长命令输出的占位符包含原始 trace 指针', () => {
  const state = { ...createProjectionState(), bashWatermarkBefore: 2, domWatermarkBefore: 2 };
  const messages: ContextMessages = [
    browser('page/1', '交互快照：\n' + '节'.repeat(6000)),
    result('computer_bash', 'bash/2', '字'.repeat(6000)),
    browser('page/2', '交互快照：\n' + '新'.repeat(6000)),
    result('computer_bash', 'bash/3', '终'.repeat(6000)),
  ];
  const projected = new ContextProjector(state, undefined, { kind: 'subagent', id: 'child' }).project(messages, model).messages;
  assert.match(textOf(projected[0]), /trace:\/\/subagent\/child\/page%2F1/);
  assert.match(textOf(projected[1]), /trace:\/\/subagent\/child\/bash%2F2/);
});

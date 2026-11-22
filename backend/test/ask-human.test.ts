import assert from 'node:assert/strict';
import test from 'node:test';
import { systemPrompt } from '../src/agent/system-prompt.js';
import { createAskHumanTool } from '../src/tools/ask-human.js';
import { createHarnessTools } from '../src/agent/harness-tools.js';

test('权限与条款交给人类，系统提示保留完整规则，工具描述给出提问口径', () => {
  const tool = createAskHumanTool(async () => ({ answer: '已处理' }));
  for (const term of ['通知、位置', '隐私政策', '服务条款', '优先于只读重试', 'actionable=false', '新观察核验'])
    assert.ok(systemPrompt.includes(term), term);
  assert.match(systemPrompt, /不要.*点击允许、拒绝、同意/);
  assert.doesNotMatch(systemPrompt, /每次提问前先尝试自主推进/);
  assert.match(systemPrompt, /下载或打开应用不代表用户授权完成首次设置/);
  assert.match(systemPrompt, /观察失败且没有已识别的人工接管事项时/);
  for (const term of ['权限授权', '隐私政策', '服务条款']) assert.ok(tool.description.includes(term), term);
  assert.match(tool.description, /不要自行点允许、拒绝或同意/);
});

test('只读时可挂起人工接管，回答后才获取新观察并保留仍只读的事实', async () => {
  let answer!: (value: { answer: string }) => void;
  let observations = 0;
  const updates: unknown[] = [];
  const full = { kind: 'phone_observation', observationId: 'after-human', capturedAt: 'now', actionable: false,
    inputFocusVerified: false, stability: 'stable', screenshotAvailable: true, summary: '当前手机截图',
    screen: { width: 1080, height: 2408, rotation: 0 }, image: { width: 100, height: 200 } };
  const tools = createHarnessTools(async () => {
    observations++;
    return { content: [{ type: 'text', text: JSON.stringify({ observationId: 'after-human', image: full.image,
      actionable: false, inputFocusVerified: false, stability: 'stable' }) }], details: { summary: full } };
  }, request => {
    assert.match(request.question, /位置权限/);
    return new Promise(resolve => { answer = resolve; });
  });
  const tool = tools.find(tool => tool.name === 'ask_human')!;
  const resultPromise = tool.execute('human-1', {
    question: '高德已打开，请在手机上处理位置权限弹窗，完成后回复。',
  }, undefined, update => updates.push(update), {} as Parameters<typeof tool.execute>[4]);
  assert.equal(observations, 0);
  assert.equal(updates.length, 1);
  answer({ answer: '已处理' });
  const result = await resultPromise;
  const part = result.content.find(part => part.type === 'text');
  assert(part?.type === 'text');
  assert.match(part.text, /^用户回答：已处理/);
  const details = result.details as { summary: { answer: string; phase: string; afterObservation: { observationId: string; actionable: boolean } } };
  assert.equal(details.summary.answer, '已处理');
  assert.equal(details.summary.phase, 'answered');
  assert.equal(details.summary.afterObservation.observationId, 'after-human');
  assert.equal(details.summary.afterObservation.actionable, false);
  assert.equal(observations, 1);
});

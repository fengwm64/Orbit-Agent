import assert from 'node:assert/strict';
import test from 'node:test';
import { systemPrompt } from '../src/agent/system-prompt.js';
import { askHumanMetadata } from '../src/tools/ask-human.js';
import { createHarnessTools } from '../src/agent/harness-tools.js';
import { stubWeb } from './web-fixtures.js';

test('人工接管政策在系统提示，工具和字段只描述提问交互', () => {
  assert.match(systemPrompt, /账号、支付、隐私、删除、发布.*先用 ask_human 取得用户明确确认/);
  assert.match(systemPrompt, /权限授权（包括通知、位置）、隐私政策或服务条款.*在手机上处理/);
  assert.match(systemPrompt, /禁止代点允许、拒绝或同意.*禁止通过返回或关闭绕过/);
  assert.match(systemPrompt, /人工接管优先于等待和只读重试.*画面不可操作也立即提问/);
  assert.match(systemPrompt, /登录、密码、验证码、人机滑块验证或支付确认.*禁止尝试绕过或在对话中索取敏感信息/);
  assert.match(systemPrompt, /用户完成后，手机用附带的新观察、浏览器用 browser_observe 核验实际状态/);
  assert.match(askHumanMetadata.description, /若本会话已使用手机，回答后附带一次新观察/);
  const options = askHumanMetadata.parameters.properties.options as { description?: string };
  assert.match(options.description ?? '', /可直接点选.*自由输入/);
  assert.doesNotMatch(JSON.stringify(askHumanMetadata), /权限授权|隐私政策|服务条款|登录|密码|验证码|支付/);
});

test('只读时可挂起人工接管，回答后才获取新观察并保留仍只读的事实', async () => {
  let answer!: (value: { answer: string }) => void;
  let observations = 0;
  const updates: unknown[] = [];
  const full = { kind: 'phone_observation', observationId: 'after-human', capturedAt: 'now', actionable: false,
    inputFocusVerified: false, stability: 'stable', screenshotAvailable: true, summary: '当前手机截图',
    screen: { width: 1080, height: 2408, rotation: 0 }, image: { width: 100, height: 200 } };
  const tools = createHarnessTools({ web: stubWeb(),
    observeAfter: async () => {
      observations++;
      return { observation: full, raw: { screenshot: undefined, timings: {} } } as never;
    },
    askHuman: request => {
      assert.match(request.question, /位置权限/);
      return new Promise(resolve => { answer = resolve; });
    } });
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

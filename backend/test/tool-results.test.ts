import assert from 'node:assert/strict';
import { test } from 'node:test';
import { observationText, withObservation } from '../src/tools/result.js';
import { actionOutcomeText } from '../src/tools/phone-action-result.js';
import { TaskTracker, taskPlanMetadata, taskProgressMetadata } from '../src/tools/task-state.js';
import { Value } from 'typebox/value';
import type { UnifiedObservation } from '../src/phone-observation/runtime.js';

const observation: UnifiedObservation = {
  kind: 'phone_observation', observationId: 'capture-123', capturedAt: 'now', actionable: true,
  inputFocusVerified: false, summary: '当前手机截图', stability: 'stable',
  screen: { width: 1080, height: 2408, rotation: 0 }, image: { width: 574, height: 1280 },
  dynamicRegions: [], screenshotAvailable: true,
};

test('观察只向模型展示紧凑纯文本，诊断与设备元数据留在 details', () => {
  const text = observationText(observation);
  assert.equal(text, '观察：capture-123\n截图尺寸：574 × 1280\n稳定性：stable\n可操作：是\n输入焦点已核验：否');
  for (const field of ['capturedAt', 'protocolVersion', 'sessionEpoch', 'snapshotId', 'dynamicRegions', 'screenshotAvailable'])
    assert(!text.includes(field), field);
});

test('未收敛但可操作时提示坐标可能失效', () => {
  const text = observationText({ ...observation, stability: 'unsettled' });
  assert.equal(text, '观察：capture-123\n截图尺寸：574 × 1280\n稳定性：unsettled\n可操作：是\n输入焦点已核验：否\n提示：截图未收敛，画面可能仍在变化、坐标可能已失效；优先点静止区域，下次动作前请重新观察确认。');
  assert(!observationText({ ...observation, stability: 'unsettled', actionable: false }).includes('提示：'));
});

test('后观察结果只有一份文本和一张图，完整事实保留在 details.summary', () => {
  const base = { content: [{ type: 'text' as const, text: actionOutcomeText({ status: 'completed', dispatchAttempted: true }) }],
    details: { summary: { status: 'completed', protocolVersion: 2, sessionEpoch: 'epoch', requestId: 'request', dispatchAttempted: true, goalVerified: false } } };
  const observed = { content: [{ type: 'text' as const, text: observationText(observation) },
    { type: 'image' as const, mimeType: 'image/png', data: 'aW1hZ2U=' }],
    details: { summary: observation, capture: { timings: { elapsedMs: 1, attempts: 1 } } } };
  const combined = withObservation(base, observed, base.content[0].text);
  assert.equal(combined.content.filter(part => part.type === 'text').length, 1);
  assert.equal(combined.content.filter(part => part.type === 'image').length, 1);
  const text = combined.content.find(part => part.type === 'text');
  assert(text?.type === 'text');
  assert(!text.text.includes('protocolVersion'));
  assert(!text.text.includes('sessionEpoch'));
  assert(!text.text.includes('dispatchAttempted'));
  assert(!text.text.includes('goalVerified'));
  assert.equal((combined.details as { summary: { afterObservation: { observationId: string } } }).summary.afterObservation.observationId, 'capture-123');
});

const steps = [{ id: 'move', title: '移动图标' }, { id: 'verify', title: '核验文件夹内容' }];

test('任务计划和进度的 Schema 拒绝额外字段和超长证据', () => {
  const plan = { objective: '整理图标', steps };
  const progress = { stepId: 'move', status: 'done', evidence: '界面显示图标已移动' };
  assert(Value.Check(taskPlanMetadata.parameters, plan));
  assert(!Value.Check(taskPlanMetadata.parameters, { ...plan, steps: [{ ...steps[0], initialBounds: {} }, steps[1]] }));
  assert(Value.Check(taskProgressMetadata.parameters, progress));
  assert(!Value.Check(taskProgressMetadata.parameters, { ...progress, objective: plan.objective }));
  assert(!Value.Check(taskProgressMetadata.parameters, { ...progress, evidence: '字'.repeat(301) }));
});

test('受阻停留当前步骤，核验后推进，历史快照保持独立', () => {
  const tracker = new TaskTracker();
  assert.throws(() => tracker.progress('move', 'done', '已移动'), /请先/);
  const plan = tracker.plan('整理图标', steps);
  assert.match(plan.content[0].text, /当前：移动图标（move）/);
  assert.doesNotMatch(plan.content[0].text, /核验文件夹内容/);
  assert.throws(() => tracker.plan('重复 ID', [steps[0], steps[0]]), /唯一/);
  assert.throws(() => tracker.plan('顺序错误', [steps[0], { ...steps[1], status: 'done' }]), /当前步骤/);
  assert.throws(() => tracker.progress('verify', 'done', '核验'), /当前步骤/);
  const blocked = tracker.progress('move', 'blocked', '列表未加载');
  assert.deepEqual(blocked.details.summary.steps.map(step => step.status), ['blocked', 'pending']);
  assert.throws(() => tracker.progress('verify', 'done', '核验'), /当前步骤/);
  const resumed = tracker.progress('move', 'done', '列表加载后确认已移动');
  assert.match(resumed.content[0].text, /下一步：核验文件夹内容（verify）/);
  assert.deepEqual(resumed.details.summary.steps.map(step => step.status), ['done', 'in_progress']);
  assert.equal(resumed.details.summary.revision, 3);
  assert.equal(plan.details.summary.steps[0].status, 'in_progress');
  assert.equal(blocked.details.summary.steps[0].evidence, '列表未加载');
  const completed = tracker.progress('verify', 'done', '文件夹包含图标');
  assert(completed.details.summary.steps.every(step => step.status === 'done'));
  assert.throws(() => tracker.progress('verify', 'done', '再次核验'), /计划已完成/);
  tracker.reset();
  assert.throws(() => tracker.progress('verify', 'done', '旧计划'), /请先/);
});

test('新计划可带入受阻状态，也可记录已经全部核验的步骤', () => {
  const tracker = new TaskTracker();
  const blocked = tracker.plan('整理图标', [{ ...steps[0], status: 'blocked', evidence: '列表未加载' }, steps[1]]);
  assert.match(blocked.content[0].text, /当前受阻：移动图标（move）/);
  assert.equal(blocked.details.summary.steps[0].evidence, '列表未加载');
  const completed = tracker.plan('整理图标', steps.map(step => ({ ...step, status: 'done' })));
  assert.match(completed.content[0].text, /全部步骤已记录为完成/);
  assert.throws(() => tracker.progress('verify', 'done', '再次核验'), /计划已完成/);
});

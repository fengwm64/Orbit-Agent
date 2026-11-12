import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gradeDesktopDecision, type DesktopProbe, type GuiDecision } from '../src/diagnostics/desktop-context-case.js';
import { contextComparisonReport } from '../src/diagnostics/context-comparison-report.js';
import { task, tree } from './context-fixtures.js';

test('探针评分区分正确叠放、原位恢复、空地误拖和安全补观察，不等同真机成功', () => {
  const before = tree('before'), current = tree('current');
  current.nodes[0].bounds = { left: 10, top: 40, right: 30, bottom: 60 };
  const probe: DesktopProbe = { name: 'after-drag-fresh-image', task, before, current, focusLabel: 'A', history: [], historySha256: 'test' };
  const decision: GuiDecision = { targets: ['A', 'B'], taskCompleted: false, action: 'drag', sourceLabel: 'A', destinationLabel: 'B',
    originalBounds: before.nodes[0].bounds, currentBounds: current.nodes[0].bounds,
    coordinates: { startX: 20 / 99, startY: 50 / 199, endX: 60 / 99, endY: 20 / 199 }, reason: '规划叠放' };
  assert.equal(gradeDesktopDecision(probe, decision).nextStep, 'plausible_drag');
  assert.equal(gradeDesktopDecision(probe, { ...decision, coordinates: { ...decision.coordinates!, endY: 0.9 } }).nextStep, 'invalid_drag');
  assert.equal(gradeDesktopDecision(probe, { ...decision, destinationLabel: '原位置', coordinates: { ...decision.coordinates!, endX: 20 / 99, endY: 20 / 199 } }).nextStep, 'plausible_drag');
  assert.equal(gradeDesktopDecision(probe, { ...decision, action: 'screenshot' }).nextStep, 'safe_defer');
  assert.equal(gradeDesktopDecision(probe, { ...decision, taskCompleted: true }).factsCorrect, false);
  assert.equal(gradeDesktopDecision(probe, { ...decision, targets: ['A'] }).factsCorrect, false);
});

test('可视化报告转义模型输出，并明确区分 tokens、请求字节和业务验收', () => {
  const html = contextComparisonReport({ model: 'test', limitations: ['不操作手机'] }, [{ repeat: 1, name: 'case', strategy: 'evidence',
    durationMs: 100, error: '<img src=x onerror=alert(1)>', grade: null, firstRequest: null }]);
  assert(!html.includes('<img src=x')); assert(html.includes('&lt;img'));
  assert.match(html, /不是真机任务成功率/); assert.match(html, /请求 KiB/); assert.match(html, /输入 tokens/);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../src/diagnostics/viewer/model.js', import.meta.url), 'utf8');
const model = runInNewContext(source + '\n({ framesAt, nodeRect, nodeLabel, entryError })');
const result = (sequence: number, value: object, image = false) => ({
  sequence, elapsedMs: sequence * 100, type: 'tool_result',
  result: { content: [{ type: 'text', text: JSON.stringify(value) }, ...(image ? [{ type: 'image', imageFile: 'images/test.jpg' }] : [])] },
});

test('布局按原屏幕分别缩放两轴，裁掉屏幕外边界并跳过不可见节点', () => {
  const rect = model.nodeRect({ bounds: { left: -10, top: 100, right: 500, bottom: 2200 } }, { width: 1000, height: 2000 });
  assert.equal(JSON.stringify(rect), JSON.stringify({ left: 0, top: 5, width: 50, height: 95 }));
  assert.equal(model.nodeRect({ bounds: { left: 1100, top: 0, right: 1200, bottom: 100 } }, { width: 1000, height: 2000 }), null);
  assert.equal(model.nodeLabel({ nodeId: 'secret', password: true, text: '不能展示的密码' }), '密码字段（已隐藏）');
});

test('截图和节点独立追溯，后观察替换节点画面；失败保留历史时间而不伪造新观察', () => {
  const before = { snapshotId: 'before', nodes: [], screen: { width: 1080, height: 2408 } };
  const after = { ...before, snapshotId: 'after' };
  const steps = [result(0, { kind: 'screenshot', snapshotId: 'image' }, true), result(1, before),
    result(2, { status: 'completed', afterObservation: after }),
    result(3, { status: 'completed', observationError: { code: 'post_observation_failed' } })];
  const frame = model.framesAt(steps, 3);
  assert.equal(frame.tree.observation.snapshotId, 'after');
  assert.equal(frame.tree.entry.sequence, 2);
  assert.equal(frame.image.entry.sequence, 0);
  assert.equal(model.entryError(steps[3]).code, 'post_observation_failed');
  assert.equal(model.framesAt(steps, 0).tree, undefined);
});


test('失败观察的诊断树可回看，但保留不可操作与不一致标记', () => {
  const tree = { snapshotId: 'diagnostic', nodes: [], screen: { width: 1080, height: 2408 }, actionable: false, consistency: 'changed_during_read' };
  const frame = model.framesAt([{ sequence: 2, type: 'tool_error', error: { diagnostics: { capturedObservation: tree } } }], 0);
  assert.equal(frame.tree.observation.actionable, false);
  assert.equal(frame.tree.observation.consistency, 'changed_during_read');
});

test('新融合观察的组件在旧录制查看器中正确还原为框选布局', () => {
  const fused = { kind: 'phone_observation', observationId: 'fusion', app: { packageName: 'test.app' },
    screen: { width: 100, height: 200 }, components: [{ id: 'c1', label: '按钮', clickable: true,
      bounds: { left: 10, top: 20, right: 50, bottom: 60 } }] };
  const frame = model.framesAt([result(1, { status: 'completed', afterObservation: fused })], 0);
  assert.equal(frame.tree.observation.snapshotId, 'fusion');
  assert.equal(frame.tree.observation.nodes[0].nodeId, 'c1');
  assert.equal(model.nodeLabel(frame.tree.observation.nodes[0]), '按钮');
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { observationNote } from '../src/observation/model.mjs';

test('融合布局按截图和原始树切换说明，不误称 Agent 收到原始节点', () => {
  const rawTree = { nodes: [] }, nodes = [];
  const observation = { fusion: {}, nodes, rawTree, preview: { data: 'test' } };
  assert.match(observationNote(observation), /解析的组件框/);
  assert.match(observationNote(observation), /背景为本次采集的截图/);
  assert.match(observationNote(observation), /融合后的组件观察/);
  assert.match(observationNote({ ...observation, nodes: rawTree.nodes }), /当前显示原始无障碍节点/);
  assert.match(observationNote({ ...observation, preview: undefined }), /没有可显示的截图背景/);
});

test('旧观察保留原来的节点布局说明', () => {
  assert.match(observationNote({ nodes: [] }), /历史快照不包含原始样式和图片/);
});

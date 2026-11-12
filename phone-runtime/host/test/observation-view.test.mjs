import test from 'node:test';
import assert from 'node:assert/strict';
import { nodeLabel, nodeRect, matchingNodes } from '../../../frontend/src/observation/model.mjs';

test('观察布局保留两轴比例，裁剪部分越界，跳过屏幕外与非法边界', () => {
  assert.deepEqual(nodeRect({ bounds: { left: -10, top: 100, right: 500, bottom: 2200 } }, { width: 1000, height: 2000 }),
    { left: 0, top: 5, width: 50, height: 95 });
  assert.equal(nodeRect({ bounds: { left: 1100, top: 0, right: 1200, bottom: 100 } }, { width: 1000, height: 2000 }), null);
  assert.equal(nodeRect({ bounds: { left: NaN, top: 0, right: 10, bottom: 10 } }, { width: 1000, height: 2000 }), null);
});

test('筛选可查节点与资源 ID，只读密码字段不泄漏标签、描述或搜索内容', () => {
  const plain = { nodeId: 'n1', resourceId: 'app/id/search', className: 'EditText', text: '搜索', enabled: true, editable: true };
  const secret = { nodeId: 'n2', password: true, text: 'secret-value', description: 'secret-description', hint: 'secret-hint' };
  const disabled = { nodeId: 'n3', text: '不可用', enabled: false, clickable: true };
  const observation = { nodes: [plain, secret, disabled] };
  assert.equal(nodeLabel(secret), '密码字段（已隐藏）');
  assert.deepEqual(matchingNodes(observation, 'search', false), [plain]);
  assert.deepEqual(matchingNodes(observation, 'secret', false), []);
  assert.deepEqual(matchingNodes(observation, '', true), [plain]);
});

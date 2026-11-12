import assert from 'node:assert/strict';
import { test } from 'node:test';
import { modelInputSummary, modelInputUsage } from '../../../frontend/src/chat/input-diagnostics.mjs';

test('模型输入摘要区分历史图片、节点规模和真实用量，不将字节估算成 tokens', () => {
  const summary = modelInputSummary({ context: { images: [{ beforeLatestAction: true }, { beforeLatestAction: false }],
    observationSnapshots: 1, observationNodes: 27 }, payload: { requestBytes: 10240 } });
  assert.match(summary, /2 张图片/); assert.match(summary, /1 张早于动作/); assert.match(summary, /27 个节点/);
  assert.match(summary, /10.0 KiB/); assert.doesNotMatch(summary, /token/i);
  assert.equal(modelInputUsage({ usage: { totalInput: 30102, cacheRead: 27136, output: 88 } }), 'Input 30,102 · Cache 27,136 · Output 88');
});

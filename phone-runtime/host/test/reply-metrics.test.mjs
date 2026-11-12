import test from 'node:test';
import assert from 'node:assert/strict';
import { replyMetrics } from '../../../frontend/src/conversation.mjs';

test('单条回复使用自己的 SDK 耗时与用量，Input 包含缓存，不将 Cache 重复相加到总消耗', () => {
  const metrics = replyMetrics({ durationMs: 2450, usage: { input: 476, output: 2, cacheRead: 1024, cacheWrite: 0 } });
  assert.deepEqual(metrics, { durationMs: 2450, estimated: false, input: 1500, output: 2, cacheRead: 1024, cacheWrite: 0 });
  const next = replyMetrics({ durationMs: 100, usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 20 } });
  assert.equal(next.input, 30); assert.equal(next.output, 5); assert.equal(next.durationMs, 100);
});

test('旧事件可估算单条模型响应时间；未知或非法数据不伪装成零', () => {
  const start = Date.parse('2026-11-06T03:00:00Z');
  const legacy = replyMetrics({ messageId: String(start), timestamp: '2026-11-06T03:00:02Z' });
  assert.equal(legacy.durationMs, 2000); assert.equal(legacy.estimated, true);
  assert.equal(legacy.input, undefined); assert.equal(legacy.output, undefined);
  assert.equal(replyMetrics({ messageId: 'not-a-timestamp' }).durationMs, undefined);
  assert.equal(replyMetrics({ messageId: String(start), timestamp: '2026-11-05T03:00:00Z' }).durationMs, undefined);
  assert.equal(replyMetrics({ usage: { input: -1, output: NaN, cacheRead: null, cacheWrite: 0 } }).input, undefined);
  const zero = replyMetrics({ durationMs: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
  assert.equal(zero.durationMs, 0); assert.equal(zero.input, 0);
});

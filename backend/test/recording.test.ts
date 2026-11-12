import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Type } from 'typebox';
import type { ExtensionToolContext, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { createRecording } from '../src/diagnostics/recording.js';
import { readRecording, replayRecording, summarizeRecording } from '../src/diagnostics/replay.js';
import { replayHtml } from '../src/diagnostics/replay-html.js';
const context = {} as ExtensionToolContext;

test('录制保留参数、节点、结构化拒绝和图像；重放不再次执行工具', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'orbit-recording-'));
  let executions = 0;
  const image = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const result = { content: [
    { type: 'text' as const, text: JSON.stringify({ status: 'rejected', error: { code: 'snapshot_unavailable' }, nodes: [{ nodeId: 'n1' }] }) },
    { type: 'image' as const, mimeType: 'image/jpeg', data: image.toString('base64') },
  ], details: { summary: { status: 'rejected' } } };
  const tool: ToolDefinition = { name: 'test', label: 'test', description: '', parameters: Type.Object({}), execute: async () => { executions++; return result; } };
  try {
    const recording = createRecording(directory);
    recording.start('model', 'task', [tool]);
    const [wrapped] = recording.wrapTools([tool]);
    assert.equal(await wrapped.execute('id', {}, undefined, undefined, context), result);
    recording.writer(() => {})('task_completed', { toolCalls: 1 });
    recording.close();
    const entries = readRecording(directory);
    const stored = entries.find(e => e.type === 'tool_result')!.result as { content: { imageFile?: string; data?: string }[] };
    assert.equal(stored.content[1].data, undefined);
    assert.deepEqual(readFileSync(join(directory, stored.content[1].imageFile!)), image);
    assert.deepEqual(entries.find(e => e.type === 'tool_request')!.parameters, {});
    const replayed: unknown[] = [];
    await replayRecording(entries, e => { replayed.push(e); });
    assert.deepEqual(replayed, entries);
    assert.equal(executions, 1);
    assert.equal(summarizeRecording(entries).errors.length, 1);
    assert.deepEqual(summarizeRecording(entries).unfinishedCalls, []);
  } finally { rmSync(directory, { recursive: true }); }
});

test('异常保留错误码，录制不吞异常、不覆盖文件；文本密钥脱敏', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'orbit-recording-'));
  const error = Object.assign(new Error('observation_changed private-key'), { code: 'observation_changed', status: 409 });
  const tool: ToolDefinition = { name: 'observe', label: 'observe', description: '', parameters: Type.Object({}), execute: async () => { throw error; } };
  try {
    const recording = createRecording(directory, ['private-key']);
    recording.start('model', '</script><script>private-key</script>', [tool]);
    await assert.rejects(recording.wrapTools([tool])[0].execute('error', {}, undefined, undefined, context), e => e === error);
    recording.close();
    const entries = readRecording(directory);
    assert.equal((entries.at(-1)!.error as { code: string }).code, 'observation_changed');
    assert(!readFileSync(join(directory, 'recording.jsonl'), 'utf8').includes('private-key'));
    assert.throws(() => createRecording(directory), { code: 'EEXIST' });
    const html = replayHtml(entries);
    assert(!html.includes('</script><script>'));
    assert(html.includes('\\u003c/script>'));
    assert.equal(summarizeRecording(entries).errors.length, 1);
  } finally { rmSync(directory, { recursive: true }); }
});

test('未完成工具调用在离线报告中保留，不补发', () => {
  const summary = summarizeRecording([
    { sequence: 0, elapsedMs: 0, timestamp: '', type: 'session', version: 1, model: 'test' },
    { sequence: 1, elapsedMs: 5, timestamp: '', type: 'tool_request', callId: 'pending', tool: 'phone_tap', parameters: {} },
  ]);
  assert.deepEqual(summary.unfinishedCalls, ['pending']);
});


test('工具执行后写盘失败仍返回原结果，后续工具不被录制故障阻断', async t => {
  t.mock.method(console, 'error', () => {});
  const directory = mkdtempSync(join(tmpdir(), 'orbit-recording-'));
  const result = { content: [{ type: 'image' as const, mimeType: 'image/jpeg', data: '/9j/2Q==' }], details: {} };
  let executions = 0;
  const tool: ToolDefinition = { name: 'action', label: 'action', description: '', parameters: Type.Object({}), execute: async () => { executions++; return result; } };
  const recording = createRecording(directory);
  try {
    recording.start('model', 'task', [tool]);
    writeFileSync(join(directory, 'images'), '阻挡图片目录创建');
    const [wrapped] = recording.wrapTools([tool]);
    assert.equal(await wrapped.execute('one', {}, undefined, undefined, context), result);
    let events = 0;
    recording.writer(() => { events++; })('tool_execution_end');
    assert.equal(await wrapped.execute('two', {}, undefined, undefined, context), result);
    assert.equal(events, 1);
    assert.equal(executions, 2);
    assert.deepEqual(summarizeRecording(readRecording(directory)).unfinishedCalls, ['one']);
  } finally { recording.close(); rmSync(directory, { recursive: true }); }
});

test('摘要保留观察错误元数据，完整诊断树留在原始录制中', () => {
  const diagnostic = { captureMs: 400, capturedObservation: { nodes: [{ text: '只应出现在完整记录中' }] } };
  const summary = summarizeRecording([
    { sequence: 0, elapsedMs: 0, timestamp: '', type: 'session', version: 1, model: 'test' },
    { sequence: 1, elapsedMs: 400, timestamp: '', type: 'tool_error', tool: 'phone_observe', error: { code: 'observation_changed', diagnostics: diagnostic } },
  ]);
  const error = summary.errors[0].error as { diagnostics: Record<string, unknown> };
  assert.equal(error.diagnostics.captureMs, 400);
  assert.equal(error.diagnostics.capturedObservation, undefined);
  assert.equal(diagnostic.capturedObservation.nodes.length, 1);
});

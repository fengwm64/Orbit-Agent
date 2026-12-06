import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { ArtifactStore } from '../src/artifacts/store.js';
import { RequestStore } from '../src/diagnostics/request-store.js';
import { TaskLedger } from '../src/subagent/ledger.js';
import { childRunType, childSessionPath } from '../src/subagent/recovery.js';
import { harnessContextType, subagentCommandType, taskCheckpointType } from '../src/trace/trace-data.js';
import { TraceReader } from '../src/trace/trace-reader.js';
import { formatTraceUri, parseTraceUri } from '../src/trace/trace-uri.js';
import { ConversationStore } from '../src/workspace/conversation-store.js';
import { SessionRegistry } from '../src/workspace/session-registry.js';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'orbit-trace-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workbenchRoot = join(root, 'workbench');
  const archiveRoot = join(root, 'trace-archive');
  const sqlitePath = join(root, 'subagent', 'ledger.sqlite');
  const secrets = ['hidden-token'];
  return { root, workbenchRoot, archiveRoot, sqlitePath, secrets, reader: new TraceReader({ workbenchRoot, archiveRoot, sqlitePath, secrets }) };
}

const image = { type: 'image' as const, mimeType: 'image/png', data: 'aGVsbG8=' };
function assistant(stopReason: AssistantMessage['stopReason'], content: AssistantMessage['content']): AssistantMessage {
  return { role: 'assistant', api: 'openai-responses', provider: 'test', model: 'test', timestamp: Date.now(),
    stopReason, content, usage: { input: 4, output: 2, cacheRead: 1, cacheWrite: 0, totalTokens: 7,
      cost: { input: 3, output: 0, cacheRead: 0, cacheWrite: 0, total: 3 } } };
}

function seedMain(root: string) {
  const store = ConversationStore.create(root, 'test', 'high');
  const manager = store.piSessionManager();
  manager.appendCustomEntry(taskCheckpointType, { taskId: 'turn', rawPrompt: '原始输入 hidden-token', model: 'test', thinkingLevel: 'high', fast: true });
  manager.appendMessage({ role: 'user', content: [{ type: 'text', text: '原始输入 hidden-token\n\n注入内容' }, image], timestamp: Date.now() });
  manager.appendCustomEntry(harnessContextType, { taskId: 'turn', kind: 'attachments', title: '附件', summary: '一张图' });
  manager.appendMessage(assistant('toolUse', [{ type: 'toolCall', id: 'call/a', name: 'phone_observe', arguments: {} }]));
  const output = manager.appendMessage({ role: 'toolResult', toolCallId: 'call/a', toolName: 'phone_observe', isError: false, timestamp: Date.now(),
    content: [{ type: 'text', text: '第一行\n第二行 hidden-token\n第三行' }, image],
    details: { summary: { kind: 'phone_observation', observationId: 'phone-frame', screenshotAvailable: true,
      capturedAt: new Date().toISOString(), screen: { width: 4, height: 8 }, image: { width: 4, height: 8 } },
    previewScreenshot: { base64: 'preview-private', mimeType: 'image/png' } } });
  const leaf = manager.appendMessage(assistant('stop', [{ type: 'text', text: '完成' }]));
  manager.branch(output);
  manager.appendMessage(assistant('stop', [{ type: 'text', text: '已丢弃分支' }]));
  store.savePiSession(manager);
  store.update({ leafId: leaf, status: 'completed' });
  return { store, output };
}

test('TraceReader 投影主任务、按需读取观察并按行取回工具结果', t => {
  const { workbenchRoot, reader } = fixture(t);
  const { store, output } = seedMain(workbenchRoot);
  const snapshot = store.snapshot(reader);
  assert.deepEqual(snapshot.events.map(event => event.event), ['user_message', 'harness_context',
    'model_input_usage', 'assistant_message', 'tool_execution_start', 'tool_execution_end',
    'model_input_usage', 'assistant_message', 'task_completed']);
  assert.equal(snapshot.sequence, snapshot.events.length);
  assert.equal(snapshot.events[0].text, '原始输入 [REDACTED]');
  assert.equal(snapshot.events[0].taskId, 'turn');
  assert.equal(snapshot.events[0].fast, true);
  assert.equal((snapshot.events[2].usage as AssistantMessage['usage']).cost.total, 6);
  assert.equal((snapshot.events[3].usage as AssistantMessage['usage']).cost.total, 6);
  assert.equal((snapshot.events[5].observation as { id: string }).id, 'call/a');
  assert.doesNotMatch(JSON.stringify(snapshot), /aGVsbG8|已丢弃分支|hidden-token/);
  assert.deepEqual(reader.readToolObservation(store.id, 'call/a')?.screenshot, { mimeType: image.mimeType, data: image.data });
  const uri = formatTraceUri({ kind: 'main', id: store.id, ref: 'call/a' });
  assert.deepEqual(parseTraceUri(uri), { kind: 'main', id: store.id, ref: 'call/a' });
  assert.throws(() => parseTraceUri('trace://main/%2e%2e'));
  assert.deepEqual(reader.readPointer(uri, { offset: 1, limit: 1 }),
    { text: '第二行 [REDACTED]', offset: 1, totalLines: 4, nextOffset: 2 });
  assert.match(reader.readPointer(formatTraceUri({ kind: 'main', id: store.id, ref: output }))!.text, /^第一行/);
  assert.deepEqual(readdirSync(store.directory).sort(), ['conversation.json', 'pi']);
});

test('TraceReader 从子任务 Pi 分支与 SQLite 终态重建侧聊', t => {
  const { sqlitePath, reader } = fixture(t);
  const ledger = new TaskLedger(sqlitePath);
  t.after(() => ledger.close());
  const run = ledger.create('parent', { title: '测试', instruction: '子任务', model: 'test', capabilities: [], originLeafId: null });
  assert(ledger.confirmAnchor(run, null));
  assert(ledger.markQueued(run));
  assert(ledger.claim(run, 'core'));
  const file = childSessionPath(sqlitePath, run.taskId);
  const manager = SessionManager.open(file);
  manager.appendCustomEntry(childRunType, { taskId: run.taskId, runSeq: 1, instruction: '子任务' });
  manager.appendMessage({ role: 'user', timestamp: Date.now(), content: '子任务' });
  manager.appendCustomMessageEntry(subagentCommandType, '追加 hidden-token', false, { msgId: 'command', source: 'main_agent', mode: 'steer' });
  manager.appendMessage(assistant('stop', [{ type: 'thinking', thinking: '思考' }, { type: 'text', text: '完成' }]));
  assert(ledger.beginFinalizing(run, 'core', { status: 'completed', summary: '总结' }));
  ledger.finishFinalizing(run, []);
  const events = reader.projectSubagentEvents(sqlitePath, run.taskId, ledger.terminalRuns(run.taskId));
  assert.deepEqual(events.map(event => event.event), ['task_started', 'command_applied', 'assistant_message', 'task_completed']);
  assert.equal(events[1].text, '追加 [REDACTED]');
  assert.equal(events[2].thinking, '思考');
  assert.equal(events.at(-1)?.summary, '总结');
  assert.match(reader.readPointer(formatTraceUri({ kind: 'subagent', id: run.taskId }))!.text, /追加 \[REDACTED\]/);
});

test('SessionRegistry.delete 冷归档主分支与已完成子任务，脱敏后仍可解析 trace URI', async t => {
  const { root, workbenchRoot, sqlitePath, archiveRoot, secrets, reader } = fixture(t);
  const { store } = seedMain(workbenchRoot);
  const childFile = childSessionPath(sqlitePath, 'child');
  const child = SessionManager.open(childFile);
  child.appendMessage({ role: 'user', content: [{ type: 'text', text: 'child hidden-token' }, image], timestamp: Date.now() });
  const artifacts = new ArtifactStore(join(root, 'artifacts'));
  // A ledger-backed service is exercised in the Redis integration tests. This fixture supplies its deletion contract.
  const service = {
    arbiter: undefined, sqlitePath, ledger: { setArchiveLookup() {}, countActive: () => 0, countUnread: () => 0, countDeferred: () => 0 },
    finishedSessions: () => [{ taskId: 'child', file: childFile }], stopRuns() {}, async close() {},
  } as unknown as NonNullable<ConstructorParameters<typeof SessionRegistry>[0]['subagents']>;
  const registry = new SessionRegistry({ root: workbenchRoot, model: 'test', eventRetention: 64, observationRetention: 2,
    subagents: service, artifactStore: artifacts, secrets, prepareAgent: async () => { throw new Error('unexpected'); } });
  t.after(() => registry.close());
  assert.equal(registry.bootstrap().capabilities.debugRequests, false);
  await registry.delete(store.id);
  assert.equal(existsSync(store.directory), false);
  assert.equal(existsSync(childFile), false);
  for (const [kind, id] of [['main', store.id], ['subagent', 'child']] as const) {
    const archived = readFileSync(join(archiveRoot, kind, `${id}.jsonl`), 'utf8');
    assert.match(archived, /\[图片已脱敏归档\]/);
    assert.doesNotMatch(archived, /aGVsbG8|previewScreenshot|preview-private|hidden-token|已丢弃分支/);
    assert(reader.readPointer(formatTraceUri({ kind, id })));
  }
  assert.match(reader.readPointer(formatTraceUri({ kind: 'main', id: store.id, ref: 'call/a' }))!.text, /第二行 \[REDACTED\]/);
  assert.equal(reader.readToolObservation(store.id, 'call/a')?.screenshot, undefined);
});

test('RequestStore 默认只用有界内存，调试模式在会话间淘汰最旧请求', async t => {
  const { root } = fixture(t);
  const memory = new RequestStore(1, ['hidden-token']);
  const removed = memory.add('main', 'test', { content: 'old' });
  const retained = memory.add('main', 'test', { content: 'hidden-token' });
  assert.equal(memory.get(removed.id), undefined);
  assert.deepEqual(memory.get(retained.id)?.payload, { content: '[REDACTED]' });
  assert.deepEqual(readdirSync(root), []);

  const debug = (conversationId: string) => new RequestStore(1, [], { root, conversationId, maxBytes: 240 });
  const a = debug('a').add('main', 'test', { content: 'A'.repeat(48) });
  await new Promise(resolve => setTimeout(resolve, 20));
  const b = debug('b').add('main', 'test', { content: 'B'.repeat(48) });
  assert.equal(debug('a').get(a.id), undefined);
  assert.deepEqual(debug('a').list(), []);
  assert.deepEqual(debug('b').list(), [b]);
  assert.deepEqual(debug('b').get(b.id)?.payload, { content: 'B'.repeat(48) });
});

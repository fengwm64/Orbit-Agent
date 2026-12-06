import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { Value } from 'typebox/value';
import type { PhoneRuntimeHandle } from '../src/agent/phone-runtime-handle.js';
import { ContextProjector, createProjectionState } from '../src/agent/context/project.js';
import { BrowserDriver } from '../src/browser/driver.js';
import { harnessConfig, type MemoryPolicy } from '../src/app/harness-config.js';
import { containsSensitiveSecret, redactMemoryText } from '../src/memory/redact.js';
import { createErrorRecoveryTracker, memorySignalType, type MemorySignal } from '../src/memory/signals.js';
import { MemoryStore } from '../src/memory/store.js';
import { guardSynthesisTool } from '../src/subagent/synthesis.js';
import { reportPrompt } from '../src/subagent/report.js';
import type { AsyncTaskSummary } from '../src/subagent/types.js';
import { createAsyncTaskTools } from '../src/tools/async-tasks.js';
import { createMemoryTools } from '../src/tools/memory.js';
import { summaryOf } from '../src/tools/result.js';
import { traceText } from '../src/trace/trace-data.js';
import { TraceReader } from '../src/trace/trace-reader.js';
import { ConversationStore } from '../src/workspace/conversation-store.js';
import { prepareWorkspaceAgent } from '../src/workspace/prepare-agent.js';
import { SessionRegistry } from '../src/workspace/session-registry.js';
import { observation } from './context-fixtures.js';
import { stubWeb } from './web-fixtures.js';

async function fixture(t: TestContext, policy: Partial<MemoryPolicy> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'orbit-memory-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const memoryRoot = join(root, 'memory');
  const store = new MemoryStore({ ...harnessConfig.memory, rootDir: memoryRoot, ...policy });
  const workbenchRoot = join(root, 'workbench');
  const traces = new TraceReader({ workbenchRoot, archiveRoot: join(root, 'archive'), secrets: ['runtime-secret'] });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: memoryRoot, encoding: 'utf8' }).trim();
  return { root, memoryRoot, workbenchRoot, store, traces, git };
}

function signals(manager: SessionManager) {
  return manager.getBranch().flatMap(entry => entry.type === 'custom' && entry.customType === memorySignalType
    ? [entry.data as MemorySignal] : []);
}

function signalTools(options: Partial<Parameters<typeof createMemoryTools>[0]> & { store: MemoryStore }) {
  const manager = options.sessionManager ?? SessionManager.inMemory();
  const tools = createMemoryTools({ sessionManager: manager, sessionId: 'main', secrets: ['runtime-secret'], ...options });
  const execute = async (name: string, id: string, params: Record<string, unknown>) => {
    const tool = tools.find(tool => tool.name === name)!;
    assert(Value.Check(tool.parameters, params));
    const result = await tool.execute(id, params, undefined, undefined, {} as Parameters<typeof tool.execute>[4]);
    return (result.details as { summary: Record<string, unknown> }).summary;
  };
  return { manager, execute };
}

test('记忆目录独立初始化并提交骨架，拒绝越界路径', async t => {
  const { root, memoryRoot, store, git } = await fixture(t);
  execFileSync('git', ['init', '--quiet', root]);
  await Promise.all([store.initialize(), store.initialize()]);
  assert.equal(git('rev-parse', '--show-prefix'), '');
  assert.equal(git('log', '-1', '--format=%an <%ae>'), 'Orbit Memory <orbit@local>');
  assert.equal(git('log', '--format=%s'), 'Initialize Orbit memory');
  assert.match(git('ls-files'), /wiki\/_archive\/\.gitkeep/);
  assert.match(git('ls-files'), /skills\/_deprecated\/\.gitkeep/);
  assert.match((await store.readFrozenIndexes()).memoryIndex, /BEGIN:HARD_CONSTRAINTS[\s\S]*END:WIKI_MAP/);
  assert.match((await store.readFrozenIndexes()).skillsIndex, /\[computer\][\s\S]*\[cross_env\]/);
  await mkdir(join(memoryRoot, '.state'));
  await writeFile(join(memoryRoot, '.state/hidden.md'), 'private');
  await writeFile(join(root, 'external.md'), 'outside');
  await symlink(join(root, 'external.md'), join(memoryRoot, 'wiki/profile/escape.md'));
  await symlink(join(memoryRoot, '.state'), join(memoryRoot, 'wiki/profile/private'));
  await symlink(join(memoryRoot, '.git'), join(memoryRoot, 'wiki/profile/git'));
  assert.equal(git('check-ignore', '.state/hidden.md'), '.state/hidden.md');
  for (const target of [join(memoryRoot, 'MEMORY.md'), 'C:\\MEMORY.md', 'wiki/../MEMORY.md', 'wiki/../../external.md',
    '.git/config', '.state/hidden.md', 'wiki/profile/escape.md', 'wiki/profile/private/hidden.md', 'wiki/profile/git/config', 'other.md']) {
    await assert.rejects(store.resolveMemoryPath(target), /记忆路径/);
  }
  await assert.rejects(store.readFile('wiki/profile/.gitkeep'), /Markdown/);
  await new MemoryStore({ ...harnessConfig.memory, rootDir: memoryRoot }).initialize();
  assert.equal(git('rev-list', '--count', 'HEAD'), '1');
  assert.equal(git('status', '--short', '--untracked-files=no'), '');
});

test('记忆工具按行和字符预算读取，搜索按范围限量并跳过历史目录', async t => {
  const { memoryRoot, store } = await fixture(t, { maxReadChars: 14, maxGrepMatches: 2 });
  await store.initialize();
  await writeFile(join(memoryRoot, 'wiki/profile/a.md'), 'Alpha\nALPHA two\nthird\n');
  await writeFile(join(memoryRoot, 'wiki/_archive/a.md'), 'alpha retired');
  await writeFile(join(memoryRoot, 'skills/_deprecated/old.md'), 'alpha deprecated');
  await writeFile(join(memoryRoot, 'skills/computer/new.md'), 'alpha available\nnext line');
  const tools = signalTools({ store });
  assert.deepEqual(await tools.execute('memory_read', 'read-1', { target: 'wiki/./profile/a.md', limit: 3 }), {
    path: 'wiki/profile/a.md', text: 'Alpha', offset: 0, totalLines: 3, nextOffset: 1, truncated: true,
  });
  assert.deepEqual(await tools.execute('memory_read', 'read-2', { target: 'wiki/profile/a.md', offset: 1, limit: 1 }), {
    path: 'wiki/profile/a.md', text: 'ALPHA two', offset: 1, totalLines: 3, nextOffset: 2, truncated: false,
  });
  assert.deepEqual(await tools.execute('memory_read', 'used-skill', { target: './skills/computer/new.md' }), {
    path: 'skills/computer/new.md', text: 'alpha availabl', offset: 0, totalLines: 2, nextOffset: 1, truncated: true,
  });
  assert.deepEqual(signals(tools.manager), [{ kind: 'skill_used', path: 'skills/computer/new.md', sourceCallId: 'used-skill' }]);
  assert.deepEqual(await tools.execute('memory_grep', 'grep-1', { query: 'alpha' }), { matches: [
    { path: 'wiki/profile/a.md', line: 1, text: 'Alpha' }, { path: 'wiki/profile/a.md', line: 2, text: 'ALPHA two' },
  ] });
  assert.deepEqual(await tools.execute('memory_grep', 'grep-2', { query: 'alpha', scope: 'skills' }), { matches: [
    { path: 'skills/computer/new.md', line: 1, text: 'alpha available' },
  ] });
  assert.deepEqual(await store.grep('alpha', { scope: 'wiki', maxMatches: 1 }), [
    { path: 'wiki/profile/a.md', line: 1, text: 'Alpha' },
  ]);
});

test('候选记忆脱敏，只有主代理能提交永久约束，拒绝超过配置的行数', async t => {
  const { store, git, memoryRoot } = await fixture(t);
  const main = signalTools({ store });
  const child = signalTools({ store, subagent: true });
  const sensitive = ['API key: synthetic', 'Bearer synthetic', 'Cookie: id=cookie-secret; other=x',
    'password="fake password"', '验证码是 123456', 'OTP: 442299', 'runtime-secret', 'sk-1234567890123456'];
  for (const text of sensitive) {
    assert(containsSensitiveSecret(text, ['runtime-secret']), text);
    assert.equal(redactMemoryText(text, ['runtime-secret']), '[REDACTED]');
    await assert.rejects(main.execute('memory_note', 'secret', { mode: 'remember', content: text }), /凭据或验证码/);
  }
  assert.deepEqual(signals(main.manager), []);
  await assert.rejects(child.execute('memory_note', 'no', { mode: 'remember', content: '请使用中文' }),
    /子代理不能直接写入永久记忆，请使用 mode="candidate"。/);
  await child.execute('memory_note', 'candidate', { mode: 'candidate', content: '首选深色模式。 Bearer synthetic', category: 'preference' });
  assert.deepEqual(signals(child.manager), [
    { kind: 'candidate_pref', content: '首选深色模式。 [REDACTED]', category: 'preference', sourceCallId: 'candidate' },
  ]);
  await assert.rejects(readFile(join(memoryRoot, 'MEMORY.md')), { code: 'ENOENT' });

  await Promise.all([
    main.execute('memory_note', 'remember/1', { mode: 'remember', content: '请使用中文', category: 'preference' }),
    main.execute('memory_note', 'remember/2', { mode: 'remember', content: '文档采用 Markdown' }),
  ]);
  const text = await readFile(join(memoryRoot, 'MEMORY.md'), 'utf8');
  assert.match(text, /BEGIN:HARD_CONSTRAINTS -->\n- 请使用中文 \(ref: trace:\/\/main\/main\/remember%2F1\)\n- 文档采用 Markdown .*\n<!-- END:HARD_CONSTRAINTS/);
  assert.equal(git('rev-list', '--count', 'HEAD'), '3');
  assert.equal(git('status', '--porcelain'), '');
  assert.deepEqual(signals(main.manager).map(signal => signal.kind), ['remember', 'remember']);

  const lock = join(memoryRoot, '.git/index.lock');
  await writeFile(lock, '');
  try {
    await assert.rejects(main.execute('memory_note', 'locked', { mode: 'remember', content: '写入受阻的约束' }), /index.lock/);
    assert.equal(await readFile(join(memoryRoot, 'MEMORY.md'), 'utf8'), text);
  } finally { await rm(lock); }

  const limit = harnessConfig.memory.memoryIndexMaxLines;
  const padding = '\n'.repeat(limit - text.trimEnd().split('\n').length);
  const atLimit = text.trimEnd() + padding + '\n';
  await writeFile(join(memoryRoot, 'MEMORY.md'), atLimit);
  await assert.rejects(main.execute('memory_note', 'over', { mode: 'remember', content: '超出上限' }), new RegExp(`${limit} 行上限`));
  assert.equal(await readFile(join(memoryRoot, 'MEMORY.md'), 'utf8'), atLimit);
  assert.equal(git('rev-list', '--count', 'HEAD'), '3');
  assert.equal(signals(main.manager).length, 2);
});

function assistant(text: string): AssistantMessage {
  return { role: 'assistant', api: 'openai-responses', provider: 'test', model: 'test', timestamp: Date.now(),
    stopReason: 'stop', content: [{ type: 'text', text }], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
}

test('memory_read 逐页读取折叠前的轨迹，分支回退排除已丢弃的候选信号', async t => {
  const { workbenchRoot, store, traces } = await fixture(t);
  const conversation = ConversationStore.create(workbenchRoot, 'test', 'medium');
  const manager = conversation.piSessionManager();
  manager.appendMessage({ role: 'user', content: '运行命令', timestamp: Date.now() });
  manager.appendMessage(assistant('正在处理'));
  const output = { role: 'toolResult' as const, toolName: 'computer_bash', toolCallId: 'bash/old', isError: false, timestamp: Date.now(),
    content: [{ type: 'text' as const, text: '第一行\n第二行 runtime-secret\n' + '字'.repeat(6000) }] };
  const branchPoint = manager.appendMessage(output);
  const tools = signalTools({ store, traces, sessionId: conversation.id, sessionManager: manager });
  await tools.execute('memory_note', 'discarded', { mode: 'candidate', content: '丢弃的候选' });
  const discarded = manager.getLeafId();
  manager.branch(branchPoint);
  await tools.execute('memory_note', 'retained', { mode: 'candidate', content: '保留的候选' });
  conversation.savePiSession(manager);
  conversation.update({ leafId: manager.getLeafId() });
  const active = traces.readActiveBranch('main', conversation.id);
  assert(!active.some(entry => entry.id === discarded));
  assert.match(JSON.stringify(active.filter(entry => entry.type === 'custom' && entry.customType === memorySignalType)), /保留的候选/);

  const state = { ...createProjectionState(), bashWatermarkBefore: 1 };
  const projected = new ContextProjector(state, undefined, { kind: 'main', id: conversation.id })
    .project([output, { ...output, toolCallId: 'new' }], { contextWindow: 500_000, cost: { input: 10, cacheRead: 1 } }).messages[0];
  assert(projected.role === 'toolResult');
  const target = traceText(projected.content).match(/trace:\/\/main\/[^\s。)）]+/)?.[0];
  assert(target, '折叠占位符必须提供 trace 引用');
  assert.deepEqual(await tools.execute('memory_read', 'open-1', { target, limit: 1 }),
    { text: '第一行', offset: 0, totalLines: 3, nextOffset: 1 });
  assert.deepEqual(await tools.execute('memory_read', 'open-2', { target, offset: 1, limit: 1 }),
    { text: '第二行 [REDACTED]', offset: 1, totalLines: 3, nextOffset: 2 });
  await assert.rejects(tools.execute('memory_read', 'other', { target: 'trace://main/another-conversation' }), /授权/);
});

test('恢复信号跨 turn_end 记录同任务内最近失败并脱敏，agent_end 后清空', async () => {
  const manager = SessionManager.inMemory();
  const track = createErrorRecoveryTracker(manager, ['runtime-secret']);
  const tool = (toolCallId: string, isError: boolean, content?: string) => track({
    type: 'tool_execution_end', toolCallId, isError, toolName: isError ? 'computer_bash' : 'computer_read',
    result: content === undefined ? {} : { content: [{ type: 'text', text: content }] },
  });
  tool('earlier', true);
  tool('failed', true, '授权失败 Bearer fake-value runtime-secret');
  track({ type: 'turn_end', message: assistant('retry'), toolResults: [] });
  tool('recovered', false);
  assert.equal(signals(manager).length, 0);
  await Promise.resolve();
  assert.deepEqual(signals(manager), [{ kind: 'error_recovery', failedTool: 'computer_bash', failedCallId: 'failed',
    error: '授权失败 [REDACTED] [REDACTED]', recoveryTool: 'computer_read', recoveryCallId: 'recovered' }]);
  tool('another-failure', true);
  track({ type: 'agent_end', messages: [], willRetry: false });
  tool('after-agent', false);
  await Promise.resolve();
  assert.equal(signals(manager).length, 1);
});

test('会话重开沿用已冻结的索引，新会话读取更新的内容，子代理提示词只注入技能', { timeout: 15000 }, async t => {
  const { workbenchRoot, memoryRoot, store } = await fixture(t);
  await store.initialize();
  await writeFile(join(memoryRoot, 'MEMORY.md'), '旧记忆\n');
  await writeFile(join(memoryRoot, 'SKILLS_INDEX.md'), '旧技能\n');
  const prompts: string[] = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const bytes of req) raw += bytes;
    const request = JSON.parse(raw) as { instructions?: string; input: { role?: string; content?: string }[] };
    prompts.push([request.instructions, ...request.input.filter(item => item.role === 'developer' || item.role === 'system')
      .map(item => item.content)].filter(value => typeof value === 'string').join('\n'));
    const item = { type: 'message', id: `msg_${prompts.length}`, role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: '收到', annotations: [] }] };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end([{ type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'resp_memory', status: 'completed', output: [item] } }]
      .map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const config = { apiKey: 'local-test-key', baseUrl: `http://127.0.0.1:${address.port}/v1`, modelId: 'gpt-6-luna' };
  const browser = { kind: 'browser' as const, label: '浏览器', endpoint: 'http://127.0.0.1:1' };
  const options = { web: stubWeb(), phoneAddress: 'http://127.0.0.1:1', phoneRequestTimeoutMs: 100, phoneDevice: { generation: 0 },
    async ensureDevice() { throw new Error('测试不连接手机'); }, memory: store,
    environments: { browser: { descriptor: browser, create: () => ({
      kind: browser.kind, descriptor: browser, beginTask() {}, async dispose() {},
      driver: new BrowserDriver({ baseUrl: browser.endpoint, token: 'test', viewport: { width: 800, height: 600 }, maxCommandsPerBatch: 3 }),
    }) } } };
  const makeRegistry = () => new SessionRegistry({ root: workbenchRoot, model: config.modelId, memory: store,
    eventRetention: 100, observationRetention: 2,
    prepareAgent: (workspace, signal, _model, write, manager) => prepareWorkspaceAgent(config,
      { ...options, frozenMemoryPrefix: workspace.frozenMemoryPrefix, sessionId: workspace.summary().id }, signal, write, manager),
  });
  let registry = makeRegistry();
  t.after(async () => {
    await registry.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  async function submit(id: string) {
    const done = new Promise<void>(resolve => {
      const off = registry.subscribe(event => {
        if (event.conversationId === id && event.event === 'workspace_state' && event.busy === false) { off(); resolve(); }
      });
    });
    registry.submit(id, '执行本地测试');
    await done;
    const failed = registry.snapshot(id)?.events.findLast(event => event.event === 'task_failed');
    assert.equal(registry.get(id)!.summary().status, 'completed', String(failed?.message));
  }
  const id = registry.list()[0].id;
  await submit(id);
  const frozen = ConversationStore.load(join(workbenchRoot, id)).metadata.frozenMemoryPrefix;
  assert(frozen?.capturedAt);
  assert.match(prompts[0], /<memory_index>\n旧记忆[\s\S]*<skills_index>\n旧技能/);
  await registry.close();

  await writeFile(join(memoryRoot, 'MEMORY.md'), '新记忆\n');
  await writeFile(join(memoryRoot, 'SKILLS_INDEX.md'), '新技能\n');
  registry = makeRegistry();
  await submit(id);
  assert.equal(prompts[1], prompts[0]);
  assert.deepEqual(ConversationStore.load(join(workbenchRoot, id)).metadata.frozenMemoryPrefix, frozen);
  await submit(registry.create().workspace.summary().id);
  assert.match(prompts[2], /<memory_index>\n新记忆[\s\S]*<skills_index>\n新技能/);

  const phone = { kind: 'phone' as const, label: '手机', endpoint: options.phoneAddress };
  const driver = { initialized: true, async observeIfInitialized() {
    return { raw: {}, observation: observation('after-wait') };
  } } as unknown as PhoneRuntimeHandle;
  const child = await prepareWorkspaceAgent(config, { ...options, sessionId: 'child', subagent: { capabilities: ['phone'] },
    environments: { ...options.environments, phone: { descriptor: phone, create: () => ({
      kind: phone.kind, descriptor: phone, driver, beginTask() {}, async dispose() {},
    }) } }, frozenMemoryPrefix: frozen }, new AbortController().signal);
  try {
    assert.match(child.session.systemPrompt, /<skills_index>\n旧技能/);
    assert.doesNotMatch(child.session.systemPrompt, /旧记忆|<memory_index>/);
    assert(child.session.getActiveToolNames().includes('phone_observe'));
    assert(child.session.getActiveToolNames().includes('memory_note'));
    const wait = child.session.agent.state.tools.find(tool => tool.name === 'agent_wait')!;
    const result = await wait.execute('wait', { durationSeconds: 0.001, reason: '测试后观察' });
    assert.equal((summaryOf(result).afterObservation as { observationId: string }).observationId, 'after-wait');
  } finally { await child.dispose(); }
});

test('task_create 接受 phone 并透传给调度，汇报携带子任务轨迹引用', async () => {
  const now = new Date().toISOString();
  const summary: AsyncTaskSummary = { taskId: 'child-1', conversationId: 'parent', runSeq: 1, version: 1, status: 'completed',
    title: '验收', instruction: '观察', capabilities: ['phone'], createdAt: now, updatedAt: now, artifacts: [], summary: '已完成' };
  const unavailable = () => { throw new Error('此用例不调用'); };
  const tool = createAsyncTaskTools({ create: input => { assert.deepEqual(input.capabilities, ['phone']); return summary; },
    status: unavailable, send: unavailable, cancel: unavailable, group: unavailable, resume: unavailable })[0];
  const input = { title: summary.title, instruction: summary.instruction, capabilities: ['phone'] };
  assert(Value.Check(tool.parameters, input));
  assert(!Value.Check(tool.parameters, { ...input, capabilities: ['other'] }));
  await tool.execute('dispatch', input, undefined, undefined, {} as Parameters<typeof tool.execute>[4]);
  const task = JSON.parse(reportPrompt([summary]).split('\n\n')[1])[0];
  assert.equal(task.traceRef, 'trace://subagent/child-1');
  const store = new MemoryStore();
  const sessionManager = SessionManager.inMemory();
  const [read] = createMemoryTools({ store, sessionManager, sessionId: summary.conversationId,
    ownsSubagentTrace: taskId => taskId === summary.taskId, traces: { readPointer: target => {
      assert.equal(target, task.traceRef);
      return { text: '子任务轨迹', offset: 0, totalLines: 1, nextOffset: undefined };
    } } });
  const reportRead = guardSynthesisTool(read, summary.conversationId, () => ({
    conversationId: summary.conversationId, batchId: 'batch', artifactIds: new Set(),
  }));
  const result = await reportRead.execute('read', { target: task.traceRef }, undefined, undefined, {} as Parameters<typeof read.execute>[4]);
  assert.equal(summaryOf(result).text, '子任务轨迹');
  await assert.rejects(reportRead.execute('other', { target: 'trace://subagent/other' }, undefined, undefined,
    {} as Parameters<typeof read.execute>[4]), /授权/);
});

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { harnessConfig } from '../src/app/harness-config.js';
import { collectPendingTraces, countPendingSignals, loadWatermark, saveWatermark } from '../src/memory/dreaming-collector.js';
import { startDreamingScheduler } from '../src/memory/dreaming-scheduler.js';
import { runDreaming, type DreamingPlan } from '../src/memory/dreaming.js';
import { parseSkillFrontmatter } from '../src/memory/frontmatter.js';
import { appendMemorySignal } from '../src/memory/signals.js';
import { MemoryStore } from '../src/memory/store.js';
import { childSessionPath } from '../src/subagent/recovery.js';
import { archiveConversation } from '../src/trace/trace-archive.js';
import { TraceReader } from '../src/trace/trace-reader.js';
import { formatTraceUri } from '../src/trace/trace-uri.js';
import { ConversationStore } from '../src/workspace/conversation-store.js';

const emptyPlan = (): DreamingPlan => ({ wikiUpdates: [], skillPatches: [], archives: [] });
const wikiPath = 'wiki/profile/preferences.md';
const skillPath = 'skills/computer/reopen.md';
const secrets = ['orbit-test-private-value'];

function reply(text: string): AssistantMessage {
  return { role: 'assistant', api: 'openai-responses', provider: 'test', model: 'test',
    timestamp: Date.now(), stopReason: 'stop', content: [{ type: 'text', text }], usage: {
      input: 4, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 7,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    } };
}

function skillPatch(outcome?: 'success' | 'failure', promoteVerified?: boolean): DreamingPlan['skillPatches'][number] {
  return { path: skillPath, title: 'Reopen the workspace', env: 'computer', triggers: ['stale workspace'],
    body: '## Symptoms\nStale workspace.\n## Root cause\nThe working directory moved.\n## Verified action\nReopen the workspace.',
    ...(outcome ? { outcome } : {}), ...(promoteVerified === undefined ? {} : { promoteVerified }) };
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'orbit-dreaming-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const memoryRoot = join(root, 'memory');
  const store = new MemoryStore({ ...harnessConfig.memory, rootDir: memoryRoot });
  const workbenchRoot = join(root, 'workbench');
  const archiveRoot = join(root, 'trace-archive');
  const sqlitePath = join(root, 'subagent', 'ledger.sqlite');
  const traces = new TraceReader({ workbenchRoot, archiveRoot, sqlitePath, secrets });
  const conversation = ConversationStore.create(workbenchRoot, 'test', 'high');
  const manager = conversation.piSessionManager();
  const finish = (text = 'Confirmed') => {
    const leaf = manager.appendMessage(reply(text));
    conversation.savePiSession(manager);
    conversation.update({ leafId: leaf, status: 'completed' });
    return leaf;
  };
  const turn = (text: string) => {
    const id = manager.appendMessage({ role: 'user', content: text, timestamp: Date.now() });
    finish();
    return id;
  };
  const collection = { memoryRoot, traces, secrets };
  const read = (path: string) => readFile(join(memoryRoot, path), 'utf8');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: memoryRoot, encoding: 'utf8' }).trim();
  const run = (options: Partial<Parameters<typeof runDreaming>[0]> = {}) => runDreaming({ store, traces, secrets, ...options });
  return { root, memoryRoot, workbenchRoot, archiveRoot, sqlitePath, store, conversation, manager, collection, turn, finish, read, git, run };
}

test('Dreaming consolidates main and subagent evidence and advances their cursors only after a successful commit', async t => {
  const { memoryRoot, sqlitePath, conversation, manager, finish, turn, run, read, git, collection } = await fixture(t);
  const mention = turn('Please use metric units.');
  const second = manager.appendMessage({ role: 'user', timestamp: Date.now(), content: [
    { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
    { type: 'text', text: 'Still use metric units. password: undisclosed-secret. orbit-test-private-value' },
  ] });
  appendMemorySignal(manager, { kind: 'candidate_pref', content: 'Use metric units' });
  const mainLeaf = finish();
  manager.branch(mention);
  finish('discarded branch');
  conversation.update({ leafId: mainLeaf });

  const childFile = childSessionPath(sqlitePath, 'repair');
  const child = SessionManager.open(childFile);
  child.appendMessage({ role: 'user', content: 'Fix the stale workspace', timestamp: Date.now() });
  child.appendMessage(reply('Checking the workspace'));
  child.appendMessage({ role: 'toolResult', toolCallId: 'failed', toolName: 'computer_ls', isError: true,
    timestamp: Date.now(), content: [{ type: 'text', text: 'Working directory moved' }] });
  child.appendMessage({ role: 'toolResult', toolCallId: 'recovery', toolName: 'computer_bash', isError: false,
    timestamp: Date.now(), content: [{ type: 'text', text: 'Workspace reopened' }] });
  const childLeaf = appendMemorySignal(child, { kind: 'error_recovery', failedTool: 'computer_ls',
    failedCallId: 'failed', error: 'Working directory moved', recoveryTool: 'computer_bash', recoveryCallId: 'recovery' });
  const mainUri = formatTraceUri({ kind: 'main', id: conversation.id });
  const childUri = 'trace://subagent/repair';
  const ref = formatTraceUri({ kind: 'main', id: conversation.id, ref: second });

  assert.deepEqual(await countPendingSignals(collection), { pendingTraces: 2, signalCount: 3 });
  const plan: DreamingPlan = {
    ...emptyPlan(),
    wikiUpdates: [{ path: wikiPath, title: 'Preferences', summary: 'Use metric units', tags: ['units'],
      body: `- Use metric units (ref: ${ref})` }],
    skillPatches: [skillPatch()],
  };
  const dryRun = await run({ dryRun: true, synthesize: async () => plan });
  assert.deepEqual(dryRun.plan, plan);
  assert.equal(dryRun.committed, false);
  await assert.rejects(access(memoryRoot), { code: 'ENOENT' });
  const result = await run({ synthesize: async input => {
    assert.deepEqual(input.traces.map(trace => trace.uri), [childUri, mainUri]);
    assert(input.traces[1].entries.some(entry => entry.ref === ref));
    assert(input.traces[0].entries.some(entry => entry.type === 'error_recovery'));
    assert.doesNotMatch(JSON.stringify(input), /aGVsbG8|discarded branch|undisclosed-secret|orbit-test-private-value/);
    return plan;
  } });
  assert.deepEqual(result, { ok: true, processedTraces: 2, signalCount: 3, wikiUpdated: 1, skillsPatched: 1, archived: 0,
    committed: true, commitHash: git('rev-parse', 'HEAD'), rolledBack: false, violations: [] });
  assert.equal(git('log', '-1', '--format=%s'), 'Dreaming: consolidate memory and skills');
  assert.match(await read(wikiPath), /\(ref: trace:\/\/main\//);
  assert.match(await read('MEMORY.md'), /\[Preferences\]\(wiki\/profile\/preferences.md\)/);
  assert.match(await read('SKILLS_INDEX.md'), /\[draft\] skills\/computer\/reopen.md/);
  const watermark = await loadWatermark(memoryRoot);
  assert.equal(watermark.traces[mainUri].lastEntryId, mainLeaf);
  assert.equal(watermark.traces[childUri].lastEntryId, childLeaf);
  assert.equal(git('status', '--porcelain'), '');
  const noOp = await run({ synthesize: async () => assert.fail('nothing should be synthesized') });
  assert.equal(noOp.processedTraces, 0);
  assert.equal(noOp.committed, false);
  assert.deepEqual(await loadWatermark(memoryRoot), watermark);
});

test('two failure outcomes open the circuit and success resets the streak and verifies the skill', async t => {
  const { turn, run, read } = await fixture(t);
  for (const [outcome, promote, status, streak] of [
    ['failure', true, 'draft', 1],
    ['failure', true, 'needs_recheck', 2],
    [undefined, true, 'needs_recheck', 2],
    ['success', true, 'verified', 0],
    ['success', false, 'verified', 0],
  ] as const) {
    turn(outcome ?? 'No new outcome');
    const result = await run({ synthesize: async ({ pages }) => {
      if (outcome === 'success') assert(pages.some(({ path }) => path === skillPath));
      return { ...emptyPlan(), skillPatches: [skillPatch(outcome, promote)] };
    } });
    assert.equal(result.ok, true);
    const { metadata } = parseSkillFrontmatter(await read(skillPath), 'computer');
    assert.deepEqual([metadata.status, metadata.fail_streak], [status, streak]);
    const index = await read('SKILLS_INDEX.md');
    const line = index.split('\n').find(row => row.includes(skillPath));
    assert(line?.startsWith(`- [${status}]`));
    assert.equal(line?.endsWith(`(fail_streak=${streak})`), streak > 0);
  }
});

test('gardener rolls back an invalid plan and leaves the previous watermark and Git head intact', async t => {
  const { memoryRoot, turn, run, read, git } = await fixture(t);
  turn('initial trace');
  await run({ synthesize: async () => emptyPlan() });
  const head = git('rev-parse', 'HEAD');
  const watermark = await read('.state/watermark.json');
  const index = await read('SKILLS_INDEX.md');
  turn('new trace');
  for (const [body, violation] of [
    ['- Missing evidence', 'missing_evidence'],
    ['[[wiki/profile/missing]]', 'broken_wikilink'],
    ['Short line\n'.repeat(121), 'line_limit'],
  ]) {
    const result = await run({ synthesize: async () => ({ ...emptyPlan(), skillPatches: [skillPatch('failure')],
      wikiUpdates: [{ path: wikiPath, title: 'Preferences', summary: 'Preferences', body }] }) });
    assert.deepEqual([result.ok, result.committed, result.rolledBack], [false, false, true]);
    assert(result.violations.some(({ code }) => code === violation));
    assert.equal(await read('.state/watermark.json'), watermark);
    assert.equal(await read('SKILLS_INDEX.md'), index);
    assert.equal(git('rev-parse', 'HEAD'), head);
    assert.equal(git('status', '--porcelain'), '');
    await assert.rejects(access(join(memoryRoot, wikiPath)), { code: 'ENOENT' });
    await assert.rejects(access(join(memoryRoot, skillPath)), { code: 'ENOENT' });
  }
});

test('collector enforces batch bounds, replays an active rewind, and follows main and subagent archives', async t => {
  const { memoryRoot, sqlitePath, archiveRoot, conversation, manager, finish, turn, collection, store } = await fixture(t);
  const rootEntry = turn('Common ancestor');
  const oldLeaf = finish('Retired evidence');
  const mainUri = formatTraceUri({ kind: 'main', id: conversation.id });
  const childUri = 'trace://subagent/archived-child';
  const childFile = childSessionPath(sqlitePath, 'archived-child');
  const childManager = SessionManager.open(childFile);
  childManager.appendMessage({ role: 'user', content: '\\"😀'.repeat(1_000), timestamp: Date.now() });
  childManager.appendMessage(reply('done'));
  await store.initialize();
  await saveWatermark(memoryRoot, { version: 1, traces: { [mainUri]: { lastEntryId: oldLeaf, updatedAt: new Date().toISOString() } } });
  manager.branch(rootEntry);
  appendMemorySignal(manager, { kind: 'remember', content: 'New branch preference' });
  const newLeaf = finish('Replacement');
  archiveConversation(conversation, [{ taskId: 'archived-child', file: childFile }], archiveRoot);
  conversation.delete();
  const first = await collectPendingTraces({ ...collection, maxTracesPerRun: 1, maxInputChars: 1000 });
  assert.equal(first.traces.length, 1);
  assert.equal(first.traces[0].uri, mainUri);
  assert.match(JSON.stringify(first.traces), /Common ancestor/);
  assert.doesNotMatch(JSON.stringify(first.traces), /Retired evidence/);
  assert.deepEqual([first.nextWatermark.traces[mainUri].lastEntryId, first.nextWatermark.traces[mainUri].archived], [newLeaf, true]);
  await saveWatermark(memoryRoot, first.nextWatermark);

  const second = await collectPendingTraces({ ...collection, maxTracesPerRun: 1, maxInputChars: 200 });
  assert.equal(second.traces[0].uri, childUri);
  assert(JSON.stringify(second.traces).length <= 200);
  assert.equal(second.traces[0].entries[0].truncated, true);
  assert.equal(second.nextWatermark.traces[childUri].archived, true);
  await saveWatermark(memoryRoot, second.nextWatermark);
  const third = await collectPendingTraces({ ...collection, maxTracesPerRun: 1, maxInputChars: 200 });
  assert.equal(third.traces[0].entries[0].text, 'done');
});

test('Dreaming moves archived pages and rejects malformed, sensitive and unsafe plans', async t => {
  const { root, memoryRoot, store, turn, run, read, git } = await fixture(t);
  turn('A preference');
  const wikiUpdate = { path: wikiPath, title: 'Preferences', summary: 'Use metric units',
    body: '- Use metric units (ref: library://manual/metric)' };
  const wikiPlan = { ...emptyPlan(), wikiUpdates: [wikiUpdate] };
  const makePlan = (update: Partial<typeof wikiUpdate>) => ({ ...wikiPlan, wikiUpdates: [{ ...wikiUpdate, ...update }] });
  await assert.rejects(run({ synthesize: async () => ({ ...wikiPlan, unexpected: true }) }), /schema/);
  await assert.rejects(run({ synthesize: async () => makePlan({ path: 'wiki/profile/../../MEMORY.md' }) }), /路径/);
  await assert.rejects(run({ synthesize: async () => makePlan({ body: 'password: abc123' }) }), /敏感内容/);
  await store.initialize();
  const external = join(root, 'external.md');
  await symlink(external, join(memoryRoot, wikiPath));
  await assert.rejects(run({ synthesize: async () => wikiPlan }), /工作树/);
  await assert.rejects(access(external), { code: 'ENOENT' });
  await rm(join(memoryRoot, wikiPath));

  assert.equal((await run({ synthesize: async () => wikiPlan })).wikiUpdated, 1);
  turn('The preference page is obsolete');
  const result = await run({ synthesize: async () => ({
    ...emptyPlan(), archives: [{ from: wikiPath, reason: 'Obsolete preference' }],
  }) });
  assert.equal(result.archived, 1);
  assert.match(await read('wiki/_archive/preferences.md'), /Preferences/);
  assert.doesNotMatch(await read('MEMORY.md'), /Preferences/);
  assert.equal(git('status', '--porcelain'), '');
});

test('production synthesis resolves the offline model and rejects responses outside the JSON schema', async t => {
  const { memoryRoot, turn, run } = await fixture(t);
  turn('An offline trace');
  const config = { apiKey: 'dreaming-test-key', baseUrl: 'https://gateway.example/v1' };
  let output = JSON.stringify(emptyPlan());
  const fetch = t.mock.method(globalThis, 'fetch', async (request: string | URL | Request, init?: RequestInit) => {
    const sent = new Request(request, init);
    assert.equal(sent.url, 'https://gateway.example/v1/responses');
    const body = await sent.json() as { model: string; tools?: unknown[] };
    assert.equal(body.model, 'deepseek-pro');
    assert.equal(body.tools?.length ?? 0, 0);
    const item = { type: 'message', id: 'msg_dreaming', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: output, annotations: [] }] };
    const events = [
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'resp_dreaming', status: 'completed', output: [item] } },
    ];
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  assert.deepEqual((await run({ config, dryRun: true })).plan, emptyPlan());
  output = 'Here is the plan: ' + JSON.stringify(emptyPlan());
  await assert.rejects(run({ config }), /JSON/);
  output = JSON.stringify({ ...emptyPlan(), skillPatches: [{ ...skillPatch(), fail_streak: 0 }] });
  await assert.rejects(run({ config }), /schema/);
  assert.equal(fetch.mock.callCount(), 3);
  await assert.rejects(access(memoryRoot), { code: 'ENOENT' });
});

test('concurrent Dreaming runs cannot apply the same failure twice', async t => {
  const { turn, run, read } = await fixture(t);
  turn('The skill failed');
  const plan = { ...emptyPlan(), skillPatches: [skillPatch('failure')] };
  let entered!: () => void;
  let release!: () => void;
  const synthesizing = new Promise<void>(resolve => { entered = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  const first = run({ synthesize: async () => {
    entered();
    await wait;
    return plan;
  } });
  await synthesizing;
  try { assert.equal((await run({ synthesize: async () => plan })).committed, true); }
  finally { release(); }
  await assert.rejects(first, /记忆库已变更/);
  assert.equal(parseSkillFrontmatter(await read(skillPath), 'computer').metadata.fail_streak, 1);
});

test('background scheduler observes idle transitions, coalesces checks, and aborts and joins work on close', async () => {
  let idle = true;
  let now = 0;
  let pendingTraces = 1;
  let signalCount = 0;
  let runs = 0;
  let runSignal: AbortSignal | undefined;
  let started: (() => void) | undefined;
  const errors: unknown[] = [];
  const options = {
    now: () => now,
    isIdle: () => idle,
    countPending: async () => ({ pendingTraces, signalCount }),
    run: async (signal: AbortSignal) => {
      runs++;
      if (started) {
        runSignal = signal;
        started();
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      }
    },
    onError: (error: unknown) => errors.push(error),
    policy: { enabled: true, idleMinutes: 2, signalThreshold: 3 },
  };
  assert.equal(startDreamingScheduler({ ...options, policy: { ...options.policy, enabled: false } }), undefined);
  const scheduler = startDreamingScheduler(options)!;
  try {
    await scheduler.check();
    now = 119_999;
    await scheduler.check();
    assert.equal(runs, 0);
    now++;
    await scheduler.check();
    assert.equal(runs, 1);
    idle = false;
    scheduler.observeActivity();
    signalCount = 3;
    await scheduler.check();
    assert.equal(runs, 1);
    idle = true;
    scheduler.observeActivity();
    pendingTraces = 0;
    await scheduler.check();
    assert.equal(runs, 1);
    pendingTraces = 1;
    const running = new Promise<void>(resolve => { started = resolve; });
    const flight = scheduler.check();
    await running;
    assert.equal(scheduler.check(), flight);
    assert.equal(runs, 2);
    assert.equal(runSignal?.aborted, false);
    await scheduler.close();
    assert.equal(runSignal?.aborted, true);
    await scheduler.check();
    assert.equal(runs, 2);
    assert.deepEqual(errors, []);
  } finally { await scheduler.close(); }
});

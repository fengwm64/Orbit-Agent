import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { TaskLedger, taskSummary } from '../src/subagent/ledger.js';
import { guardSynthesisTool, synthesisToolNames, type SynthesisScope } from '../src/subagent/synthesis.js';
import { Type } from 'typebox';

const input = { model: 'test', title: '标题', instruction: '执行工作', capabilities: [], originLeafId: null };

test('同一毫秒的进度、取消、终态和汇报迁移使用严格递增的版本', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 10000 });
  const ledger = new TaskLedger(':memory:');
  t.after(() => ledger.close());
  const run = ledger.create('parent', input);
  const history = [taskSummary(run)];
  const capture = () => history.push(taskSummary(ledger.get(run)));
  ledger.claim(run, 'core');
  capture();
  assert(ledger.progress(run, '正在处理'));
  capture();
  assert.equal(ledger.progress(run, '正在处理'), false);
  assert.equal(ledger.get(run).version, history.at(-1)!.version);
  ledger.requestCancel(run, '用户取消');
  capture();
  assert(history.at(-1)!.cancelRequested);
  ledger.requestCancel(run, '重复取消');
  assert.equal(ledger.get(run).version, history.at(-1)!.version);
  ledger.beginFinalizing(run, 'core', { status: 'completed' });
  capture();
  ledger.finishFinalizing(run, []);
  capture();
  const [batch] = ledger.deliveries('parent');
  ledger.setDeliveryState(batch.batchId, 'pending', 'injecting');
  capture();
  ledger.setDeliveryState(batch.batchId, 'injecting', 'injected');
  capture();
  ledger.setDeliveryState(batch.batchId, 'injected', 'reported');
  capture();
  assert(history.every((task, index) => task.updatedAt === run.updatedAt && task.version === run.version + index));
  assert.deepEqual(history.slice(-4).map(task => task.deliveryState), ['pending', 'injecting', 'injected', 'reported']);
});

test('汇报失败退避随账本持久化，达到次数上限后不再参与扫描', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 10000 });
  const root = mkdtempSync(join(tmpdir(), 'orbit-retry-'));
  const path = join(root, 'ledger.sqlite');
  let ledger = new TaskLedger(path);
  t.after(() => { ledger.close(); rmSync(root, { recursive: true, force: true }); });
  const run = ledger.create('parent', input);
  ledger.requestCancel(run, '取消排队');
  const [batch] = ledger.deliveries('parent');
  const fail = () => ledger.failDeliveryAttempt(batch.batchId, 4, 100, 150);
  assert.equal(fail(), false);
  ledger.close();
  ledger = new TaskLedger(path);
  for (const [before, ready, attempts] of [[10099, 10100, 1], [10249, 10250, 2], [10399, 10400, 3]]) {
    t.mock.timers.setTime(before);
    assert.deepEqual(ledger.deliveries(), []);
    t.mock.timers.setTime(ready);
    assert.equal(ledger.deliveries()[0].attempts, attempts);
    assert.equal(fail(), attempts === 3);
  }
  assert.equal(ledger.get(run).deliveryState, 'report_failed');
  t.mock.timers.setTime(20000);
  assert.deepEqual(ledger.deliveries(), []);
});

test('SQLite 原子认领允许 Worker 先于发布回执，旧代次永远不能被第二个 Core 认领', t => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-ledger-'));
  const path = join(root, 'ledger.sqlite');
  const writer = new TaskLedger(path);
  const worker = new TaskLedger(path);
  t.after(() => { writer.close(); worker.close(); rmSync(root, { recursive: true, force: true }); });
  const run = writer.create('parent', input);
  assert.equal(run.status, 'enqueue_pending');
  assert.match(run.jobId, /^task-[^:]+-1$/);
  const claimed = worker.claim(run, 'old-core');
  assert(claimed?.claimedAt);
  assert.equal(claimed.claimedByCoreId, 'old-core');
  assert.equal(writer.markQueued(run), false);
  assert.equal(writer.claim(run, 'new-core'), undefined);
  writer.recover('new-core');
  const interrupted = worker.get(run);
  assert.equal(interrupted.status, 'interrupted');
  assert.equal(interrupted.claimedByCoreId, 'old-core');
  assert.equal(interrupted.claimedAt, claimed.claimedAt);
  assert.equal(interrupted.deliveryState, 'pending');
  assert.equal(writer.claim(run, 'new-core'), undefined);
  assert.deepEqual(writer.deliveries('parent')[0].taskIds, [run.taskId]);
});

test('取消与 finalizing 在账本上线性化，终态及待汇报回执一起提交', () => {
  const ledger = new TaskLedger(':memory:');
  try {
    const pending = ledger.create('parent', input);
    assert.equal(ledger.requestCancel(pending, '取消排队'), 'cancelled');
    assert.equal(ledger.claim(pending, 'core'), undefined);
    assert.equal(ledger.get(pending).error, '取消排队');
    const running = ledger.create('parent', input);
    assert.equal(ledger.markQueued(running), true);
    assert(ledger.claim(running, 'core'));
    assert.equal(ledger.requestCancel(running, '取消运行'), 'cancel_requested');
    assert.equal(ledger.beginFinalizing(running, 'core', { status: 'completed', summary: '晚到结果' }), true);
    assert.equal(ledger.requestCancel(running, '晚到取消'), 'already_finalizing');
    ledger.recover('replacement');
    assert.equal(ledger.get(running).status, 'finalizing');
    assert.equal(ledger.get(running).finalStatus, 'cancelled');
    assert.equal(ledger.get(running).deliveryState, 'none');
    assert.equal(ledger.countActive('parent'), 1);
    assert.equal(ledger.finishFinalizing(running, []), true);
    assert.equal(ledger.finishFinalizing(running, []), false);
    assert.deepEqual([ledger.get(running).status, ledger.get(running).error, ledger.get(running).deliveryState],
      ['cancelled', '取消运行', 'pending']);
    assert.equal(ledger.requestCancel(running, '已结束'), 'already_terminal');
    assert.equal(ledger.countActive('parent'), 0);

    const completed = ledger.create('parent', input);
    ledger.claim(completed, 'replacement');
    ledger.beginFinalizing(completed, 'replacement', { status: 'completed', summary: '完成' });
    assert.equal(ledger.requestCancel(completed, '晚到取消'), 'already_finalizing');
    ledger.finishFinalizing(completed, []);
    assert.equal(ledger.get(completed).summary, '完成');
    assert.equal(ledger.get(completed).status, 'completed');
  } finally { ledger.close(); }
});

test('自动汇报工具从入口拦截写操作、沙盒路径、浏览器下载和越权工件', async () => {
  let scope: SynthesisScope | undefined = { conversationId: 'parent', artifactIds: new Set(['allowed']) };
  let calls = 0;
  const wrap = (name: string, conversationId = 'parent') => guardSynthesisTool({
    name, label: name, description: name, parameters: Type.Object({}),
    async execute() { calls++; return { content: [], details: {} }; },
  }, conversationId, () => scope);
  const context = {} as Parameters<ReturnType<typeof wrap>['execute']>[4];
  const execute = (name: string, args: Record<string, unknown>, conversationId?: string) =>
    wrap(name, conversationId).execute('call', args, undefined, undefined, context);
  const blocked = ['task_create', 'task_cancel', 'phone_observe', 'browser_observe', 'browser_act', 'computer_bash', 'artifact_save', 'artifact_use'];
  for (const name of blocked) await assert.rejects(execute(name, {}), /不能调用/);
  assert.deepEqual(synthesisToolNames([...blocked, 'computer_read', 'artifact_deliver']), ['computer_read', 'artifact_deliver']);
  for (const args of [{}, { artifactId: 'foreign' }, { computerPath: '/workspace/private' },
    { artifactId: 'allowed', browserDownload: 'other.zip' }, { artifactId: 'allowed', computerPath: '' },
    { artifactId: 'allowed', fileName: 'duplicate' }]) await assert.rejects(execute('artifact_deliver', args), /本批已授权/);
  await assert.rejects(execute('artifact_deliver', { artifactId: 'allowed' }, 'foreign'), /不能调用/);
  assert.equal(calls, 0);
  await execute('artifact_deliver', { artifactId: 'allowed', title: '产出' });
  scope = undefined;
  await execute('computer_bash', {});
  assert.equal(calls, 2);
});

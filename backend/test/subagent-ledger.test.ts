import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { SideChatDeltaRedactor } from '../src/subagent/events.js';
import { TaskLedger, taskSummary } from '../src/subagent/ledger.js';
import { guardSynthesisTool, synthesisToolNames, type SynthesisScope } from '../src/subagent/synthesis.js';
import { Type } from 'typebox';

const input = { model: 'test', title: '标题', instruction: '执行工作', capabilities: [], originLeafId: null };

function queueRun(ledger: TaskLedger, run: ReturnType<TaskLedger['create']>) {
  assert(ledger.confirmAnchor(run, run.deliveryAnchorLeafId));
  assert(ledger.markQueued(run));
  return ledger.get(run);
}

test('流式脱敏保留尾部并继续屏蔽已识别的长编码数据', () => {
  const secret = '测试密钥-' + '中'.repeat(300) + '-结尾';
  const image = 'data:image/png;base64,' + 'V'.repeat(1200);
  const encoding = 'A'.repeat(1300);
  const input = `前文 ${'普通文本 '.repeat(100)}${secret} 😀 ${image} 和 ${encoding} 结束`;
  const expected = `前文 ${'普通文本 '.repeat(100)}[REDACTED] 😀 [图片] 和 [长编码数据] 结束`;
  for (const chunkSize of [1, 13, 180, 255, 256, 500, input.length]) {
    const redactor = new SideChatDeltaRedactor([secret]);
    let result = '';
    for (let i = 0; i < input.length; i += chunkSize) result += redactor.push(input.slice(i, i + chunkSize));
    assert(result.startsWith('前文 '));
    assert.equal(result + redactor.flush(), expected);
    assert.equal(redactor.push('下条消息') + redactor.flush(), '下条消息');
  }
});

test('同一毫秒的进度、取消、终态和汇报迁移使用严格递增的版本', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 10000 });
  const ledger = new TaskLedger(':memory:');
  t.after(() => ledger.close());
  const run = queueRun(ledger, ledger.create('parent', input));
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

test('SQLite 只允许在锚点确认和登记排队后认领，旧代次永远不能被第二个 Core 认领', t => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-ledger-'));
  const path = join(root, 'ledger.sqlite');
  const writer = new TaskLedger(path);
  const worker = new TaskLedger(path);
  t.after(() => { writer.close(); worker.close(); rmSync(root, { recursive: true, force: true }); });
  const run = writer.create('parent', input);
  assert.equal(run.status, 'anchor_pending');
  assert.match(run.jobId, /^task-[^:]+-1$/);
  assert.equal(worker.claim(run, 'old-core'), undefined);
  assert(writer.confirmAnchor(run, null));
  assert.equal(worker.claim(run, 'old-core'), undefined);
  assert(writer.markQueued(run));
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
    const running = queueRun(ledger, ledger.create('parent', input));
    assert(ledger.claim(running, 'core'));
    assert.equal(ledger.requestCancel(running, '取消运行'), 'cancel_requested');
    assert.equal(ledger.beginFinalizing(running, 'core', { status: 'completed', summary: '晚到结果' }), true);
    assert.equal(ledger.requestCancel(running, '晚到取消'), 'already_finalizing');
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

    const completed = queueRun(ledger, ledger.create('parent', input));
    ledger.claim(completed, 'replacement');
    ledger.beginFinalizing(completed, 'replacement', { status: 'completed', summary: '完成' });
    assert.equal(ledger.requestCancel(completed, '晚到取消'), 'already_finalizing');
    ledger.finishFinalizing(completed, []);
    assert.equal(ledger.get(completed).summary, '完成');
    assert.equal(ledger.get(completed).status, 'completed');
  } finally { ledger.close(); }
});

test('自动汇报工具从入口拦截写操作、沙盒路径、浏览器下载和越权工件', async () => {
  let scope: SynthesisScope | undefined = { conversationId: 'parent', batchId: 'batch', artifactIds: new Set(['allowed']) };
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

test('命令状态、问答裁决、已读和续跑均限定在原代次', t => {
  const ledger = new TaskLedger(':memory:');
  t.after(() => ledger.close());
  const run = queueRun(ledger, ledger.create('parent', input));
  assert(ledger.claim(run, 'core'));
  assert.equal(ledger.resume('parent', run.taskId, input, run.runSeq), undefined);
  const question = { questionId: 'q1', toolCallId: 'call1', text: '确认？', askedAt: run.createdAt };
  assert(ledger.ask(run, question));
  assert.equal(ledger.countUnread('parent'), 1);
  const questionToken = taskSummary(ledger.get(run)).unreadToken;
  assert.equal(questionToken, 'question:1:q1');
  assert(ledger.markRead(run, questionToken));
  assert.equal(ledger.countUnread('parent'), 0);
  const steer = ledger.acceptCommand(run, 'steer', 'main_agent', '补充')!;
  const follow = ledger.acceptCommand(run, 'follow_up', 'user', '进一步')!;
  assert.equal(ledger.get(run).waitingQuestion?.questionId, question.questionId);
  assert.deepEqual([steer.seq, follow.seq], [1, 2]);
  assert(ledger.advanceCommand(steer.msgId, 'accepted', 'queued_in_sdk'));
  assert(ledger.advanceCommand(steer.msgId, 'queued_in_sdk', 'applied'));
  const answer = ledger.answer(run, question.questionId, '确认');
  assert.equal(answer?.state, 'queued_in_sdk');
  assert.equal(answer?.seq, 3);
  assert.equal(ledger.answer(run, question.questionId, '迟到'), undefined);
  assert.equal(ledger.get(run).status, 'running');
  assert(ledger.ask(run, { ...question, questionId: 'q2' }));
  ledger.requestCancel(run, '用户取消');
  assert.equal(ledger.answer(run, 'q2', '迟到'), undefined);
  assert(ledger.beginFinalizing(run, 'core', { status: 'completed' }));
  assert.equal(ledger.acceptCommand(run, 'follow_up', 'user', '迟到'), undefined);
  assert(ledger.finishFinalizing(run, []));
  const terminalToken = taskSummary(ledger.get(run)).unreadToken;
  assert.equal(terminalToken, `terminal:1:${ledger.get(run).finishedAt}`);
  assert.equal(ledger.markRead(run), false);
  assert.equal(ledger.markRead(run, ''), false);
  assert.equal(ledger.markRead(run, ` ${terminalToken}`), false);
  assert.equal(ledger.markRead(run, questionToken), false);
  assert.equal(ledger.get(run).userReadAt, undefined);
  assert.equal(ledger.countUnread('parent'), 1);
  const version = ledger.get(run).version;
  const next = ledger.resume('parent', run.taskId, { ...input, instruction: '续跑' }, 1)!;
  assert.equal(next.jobId, `task-${run.taskId}-2`);
  assert.equal(next.version, version + 1);
  assert.equal(ledger.get(run).instruction, input.instruction);
  assert.equal(ledger.countUnread('parent'), 0);
  assert.deepEqual(ledger.commands(run.taskId, 2), []);
  assert.deepEqual(ledger.commands(run.taskId, 1).map(command => command.state), ['applied', 'unapplied', 'unapplied']);
  ledger.requestCancel(next, '取消第二代');
  assert.equal(ledger.resume('parent', run.taskId, input, 1), undefined);
  assert.equal(ledger.markRead(run, terminalToken), false);
  assert.equal(ledger.find('parent', run.taskId).runSeq, 2);
});

test('封组和末个成员结算都会原子生成唯一的固定代次批次', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 10000 });
  const ledger = new TaskLedger(':memory:');
  t.after(() => ledger.close());
  for (const sealFirst of [false, true]) {
    const conversationId = String(sealFirst);
    const group = ledger.openGroup(conversationId, '并行研究');
    const a = ledger.create(conversationId, { ...input, groupId: group.groupId });
    const b = ledger.create(conversationId, { ...input, groupId: group.groupId });
    const afterJoin = ledger.group(conversationId, group.groupId);
    assert.equal(group.version, 1);
    assert.equal(afterJoin.version, group.version + 2);
    assert(afterJoin.updatedAt > group.updatedAt);
    assert.throws(() => ledger.create('other', { ...input, groupId: group.groupId }), /不存在或已封组/);
    ledger.requestCancel(a, '取消排队');
    const afterCancel = ledger.group(conversationId, group.groupId);
    assert.equal(afterCancel.version, afterJoin.version + 1);
    assert(afterCancel.updatedAt > afterJoin.updatedAt);
    assert.equal(ledger.get(a).deliveryState, 'none');
    assert.equal(ledger.deliveries(conversationId).length, 0);
    if (sealFirst) {
      assert.equal(ledger.sealGroup(conversationId, group.groupId)?.state, 'sealed');
      assert.throws(() => ledger.create(conversationId, { ...input, groupId: group.groupId }), /不存在或已封组/);
      assert.equal(ledger.deliveries(conversationId).length, 0);
    }
    ledger.requestCancel(b, '取消排队');
    const batched = ledger.sealGroup(conversationId, group.groupId)!;
    assert.equal(batched.state, 'batched');
    assert.equal(batched.version, afterCancel.version + 3);
    assert(batched.updatedAt > afterCancel.updatedAt);
    assert.deepEqual(ledger.sealGroup(conversationId, group.groupId), batched);
    const [batch, extra] = ledger.deliveries(conversationId);
    assert.equal(extra, undefined);
    assert.equal(batch.batchId, batched.batchId);
    assert.deepEqual(batch.runKeys, [a, b].map(({ taskId, runSeq }) => ({ taskId, runSeq })));
    const next = ledger.resume(conversationId, a.taskId, input, a.runSeq)!;
    assert.equal(next.groupId, undefined);
    assert.deepEqual(ledger.group(conversationId, group.groupId).members,
      [a, b].map(({ taskId, runSeq, title }) => ({ taskId, runSeq, title, status: 'cancelled' })));
    assert.equal(ledger.get(a).deliveryState, 'pending');
  }
});

test('M1 账本自动迁移，旧指令、能力、分支和投递仍属于第一代', t => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-ledger-m1-'));
  const path = join(root, 'ledger.sqlite');
  const old = new DatabaseSync(path);
  old.exec(`
    CREATE TABLE tasks(task_id TEXT PRIMARY KEY, conversation_id TEXT, title TEXT, instruction TEXT,
      capabilities TEXT, model TEXT, origin_leaf_id TEXT, created_at TEXT, updated_at TEXT, version INTEGER);
    CREATE TABLE session_deliveries(batch_id TEXT PRIMARY KEY, conversation_id TEXT, task_ids_json TEXT,
      run_keys_json TEXT, state TEXT CHECK(state IN ('pending','injecting','injected','reported','deferred_archived','orphaned_branch')),
      created_at TEXT, updated_at TEXT, outcome TEXT, attempts INTEGER, next_retry_at INTEGER);
    CREATE TABLE task_runs(task_id TEXT REFERENCES tasks(task_id), run_seq INTEGER, job_id TEXT, status TEXT,
      claimed_at TEXT, claimed_by_core_id TEXT, cancel_requested INTEGER DEFAULT 0, progress TEXT, summary TEXT,
      error TEXT, artifacts_json TEXT DEFAULT '[]', started_at TEXT, finished_at TEXT, updated_at TEXT, final_status TEXT,
      final_summary TEXT, final_error TEXT, batch_id TEXT REFERENCES session_deliveries(batch_id), PRIMARY KEY(task_id, run_seq));
    CREATE TABLE task_groups(group_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, title TEXT,
      state TEXT NOT NULL, batch_id TEXT REFERENCES session_deliveries(batch_id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    INSERT INTO task_groups VALUES ('old-group', 'parent', '旧任务组', 'open', NULL,
      '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');
    INSERT INTO tasks VALUES ('legacy', 'parent', 'M1', '旧指令', '["web"]', 'test', 'old-leaf', '0', '1', 7);
    INSERT INTO session_deliveries VALUES ('legacy-batch', 'parent', '["legacy"]',
      '[{"taskId":"legacy","runSeq":1}]', 'reported', '0', '1', NULL, 0, NULL);
    INSERT INTO task_runs(task_id, run_seq, job_id, status, summary, updated_at, finished_at, batch_id)
      VALUES ('legacy', 1, 'task-legacy-1', 'completed', '旧结果', '1', '1', 'legacy-batch');
  `);
  old.close();
  const ledger = new TaskLedger(path);
  t.after(() => { ledger.close(); rmSync(root, { recursive: true, force: true }); });
  const run = ledger.find('parent', 'legacy')!;
  assert.equal(ledger.group('parent', 'old-group').version, 1);
  assert.deepEqual([run.instruction, run.originLeafId, run.version, run.deliveryState], ['旧指令', 'old-leaf', 7, 'reported']);
  assert.equal(ledger.countUnread('parent'), 1);
  const next = ledger.resume('parent', run.taskId, { instruction: '新指令', originLeafId: null }, run.runSeq)!;
  assert.equal(next.runSeq, 2);
  assert.deepEqual(next.capabilities, ['web']);
  assert.equal(next.originLeafId, 'old-leaf');
  assert.equal(next.deliveryAnchorLeafId, null);
  assert.equal(ledger.get(run).instruction, '旧指令');
  assert.equal(ledger.get(run).deliveryState, 'reported');
  assert(ledger.setDeliveryState('legacy-batch', 'reported', 'cross_branch'));
  assert.deepEqual(ledger.deferredBatches('parent').map(batch => batch.batchId), ['legacy-batch']);
  assert.deepEqual(ledger.importDelivery('parent', 'legacy-batch', 'new-leaf'), [{ taskId: 'legacy', runSeq: 1 }]);
});

test('M2 续跑锚点迁移到各代次，初次派发锚点保留在任务上', t => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-ledger-m2-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'ledger.sqlite');
  const ledger = new TaskLedger(path);
  const first = ledger.create('parent', { ...input, originLeafId: 'initial-leaf' });
  ledger.requestCancel(first, '再次执行');
  const second = ledger.resume('parent', first.taskId, { instruction: '第二代', originLeafId: 'resumed-leaf' }, 1)!;
  ledger.close();
  const old = new DatabaseSync(path);
  old.exec('ALTER TABLE task_runs RENAME COLUMN delivery_anchor_leaf_id TO origin_leaf_id');
  old.close();
  const reopened = new TaskLedger(path);
  t.after(() => reopened.close());
  assert.equal(reopened.get(first).deliveryAnchorLeafId, 'initial-leaf');
  assert.equal(reopened.get(second).deliveryAnchorLeafId, 'resumed-leaf');
  assert.equal(reopened.get(second).originLeafId, 'initial-leaf');
});

test('M2 合并批次按全部 run_keys 重建锚点并延迟跨分叉批次', t => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-ledger-m2-batches-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'ledger.sqlite');
  const original = new TaskLedger(path);
  const merge = (anchors: string[]) => {
    const runs = anchors.map(originLeafId => original.create('parent', { ...input, originLeafId }));
    for (const run of runs) original.requestCancel(run, '测试汇报');
    const batches = original.deliveries('parent').filter(batch => runs.some(run => batch.taskIds.includes(run.taskId)));
    return original.coalesce(batches, anchors.at(-1));
  };
  const cross = merge(['left', 'right']);
  const same = merge(['descendant', 'root']);
  original.close();

  const old = new DatabaseSync(path);
  old.exec(`
    PRAGMA foreign_keys = OFF;
    CREATE TABLE m2_deliveries(batch_id TEXT PRIMARY KEY, conversation_id TEXT, task_ids_json TEXT,
      run_keys_json TEXT, state TEXT CHECK(state IN ('pending','injecting','injected','reported','deferred_archived','orphaned_branch')),
      created_at TEXT, updated_at TEXT, outcome TEXT, attempts INTEGER, next_retry_at INTEGER);
    INSERT INTO m2_deliveries SELECT batch_id, conversation_id, task_ids_json, run_keys_json, state,
      created_at, updated_at, outcome, attempts, next_retry_at FROM session_deliveries;
    DROP TABLE session_deliveries;
    ALTER TABLE m2_deliveries RENAME TO session_deliveries;
  `);
  old.close();

  const ledger = new TaskLedger(path);
  t.after(() => ledger.close());
  ledger.resolveLegacyDeliveryBranches((_id, ancestor, leaf) => ancestor === 'root' && leaf === 'descendant');
  assert.deepEqual(ledger.deferredBatches('parent').map(batch => [batch.batchId, batch.reason]), [[cross.batchId, 'cross_branch']]);
  assert.deepEqual(ledger.deliveries('parent').map(batch => [batch.batchId, batch.anchor]), [[same.batchId, 'descendant']]);
  assert.deepEqual(ledger.importDelivery('parent', cross.batchId, 'right'), cross.runKeys);
  ledger.resolveLegacyDeliveryBranches(() => false);
  assert.equal(ledger.deliveryAnchor(cross.batchId), 'right');
});

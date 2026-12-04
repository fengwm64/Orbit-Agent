import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { TaskLedger } from '../src/subagent/ledger.js';

const childCode = `
  import { acquireWorkspaceLock } from ${JSON.stringify(new URL('../src/app/instance-lock.ts', import.meta.url).href)};
  import { TaskLedger } from ${JSON.stringify(new URL('../src/subagent/ledger.ts', import.meta.url).href)};
  const [root, mode] = process.argv.slice(1);
  try {
    const release = acquireWorkspaceLock(root);
    const ledger = new TaskLedger(root + '/ledger.sqlite');
    ledger.recover(mode);
    if (mode === 'owner') {
      const run = ledger.create('parent', { title: 'task', instruction: 'run', capabilities: [], model: 'test', originLeafId: null });
      ledger.confirmAnchor(run, null);
      ledger.markQueued(run);
      console.log(JSON.stringify(ledger.claim(run, mode)));
      process.stdin.resume();
    } else {
      ledger.close();
      release();
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
`;

test('第二个进程在恢复前被实例锁拒绝，原进程被 SIGKILL 后内核释放锁', { timeout: 10000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-instance-'));
  const start = (mode: string) => spawn(process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', childCode, root, mode],
    { cwd: new URL('../', import.meta.url), stdio: ['pipe', 'pipe', 'pipe'] });
  const owner = start('owner');
  const ownerExit = once(owner, 'close');
  let ledger: TaskLedger | undefined;
  t.after(async () => {
    owner.kill('SIGKILL');
    await ownerExit;
    ledger?.close();
    await rm(root, { recursive: true, force: true });
  });
  const initial = await Promise.race([
    once(owner.stdout, 'data').then(([data]) => JSON.parse(String(data))),
    ownerExit.then(() => assert.fail('首个实例未取得锁')),
  ]);
  assert.equal(initial.status, 'running');
  assert.equal(initial.claimedByCoreId, 'owner');
  const duplicate = start('duplicate');
  let error = '';
  duplicate.stderr.on('data', data => { error += data; });
  assert.deepEqual(await once(duplicate, 'close'), [1, null]);
  assert.match(error, /已有 Orbit 工作台实例运行/);

  ledger = new TaskLedger(join(root, 'ledger.sqlite'));
  assert.deepEqual(ledger.get(initial), initial);
  owner.kill('SIGKILL');
  assert.deepEqual(await ownerExit, [null, 'SIGKILL']);
  assert.deepEqual(await once(start('replacement'), 'close'), [0, null]);
  const recovered = ledger.get(initial);
  assert.equal(recovered.status, 'interrupted');
  assert.equal(recovered.claimedByCoreId, initial.claimedByCoreId);
  assert.equal(recovered.claimedAt, initial.claimedAt);
});

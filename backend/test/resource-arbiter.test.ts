import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import type { PhoneClient } from '@orbit/phone-host';
import { test } from 'node:test';
import { DualQuotaScheduler } from '../src/subagent/dual-quota-scheduler.js';
import { ResourceArbiter, ResourceConflict } from '../src/environment/resource-arbiter.js';
import { browserRemoteCheck, phoneRemoteCheck } from '../src/environment/remote-resource-checks.js';
import { SteelClient } from '../src/browser/steel-client.js';
import { TaskLedger } from '../src/subagent/ledger.js';
import type { AsyncTaskWaitingResource } from '../src/subagent/types.js';

const phoneTask = { kind: 'subagent', id: 'phone-first', runSeq: 1 } as const;
const browserTask = { kind: 'subagent', id: 'browser-first', runSeq: 1 } as const;

test('联合授予前释放旧租约，双资源申请不持锁等待，活跃配额按队列授予', async () => {
  const arbiter = new ResourceArbiter(20);
  const quota = new DualQuotaScheduler(2, 2);
  arbiter.schedule(quota);
  const phone = await arbiter.acquire(phoneTask, ['phone'], { quota });
  const browser = await arbiter.acquire(browserTask, ['browser'], { quota });
  assert.equal(quota.tryActive(), undefined);
  phone.release();
  const waiting: AsyncTaskWaitingResource[] = [];
  const first = arbiter.acquire(phoneTask, ['phone', 'browser'], { quota, blocked: state => {
    if (state) waiting.push(state);
  } });
  assert.deepEqual(arbiter.snapshot().map(state => state.owner?.id), [undefined, browserTask.id]);
  assert.deepEqual(waiting[0].resources, ['phone', 'browser']);
  const spare = quota.tryActive();
  assert(spare);
  spare();
  browser.release();
  const second = arbiter.acquire(browserTask, ['browser', 'phone'], { quota });
  const granted = await first;
  assert.deepEqual(arbiter.snapshot().map(state => state.owner?.id), [phoneTask.id, phoneTask.id]);
  granted.release();
  const next = await second;
  assert.deepEqual(arbiter.snapshot().map(state => state.owner?.id), [browserTask.id, browserTask.id]);
  next.release();
});

test('Steel 中断请求在重启后仍隔离，复位发出 release 并核验远端空闲', async t => {
  const ledger = new TaskLedger(':memory:');
  t.after(() => ledger.close());
  let active: string | undefined = 'live';
  const requests: string[] = [];
  const fetchFn: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    requests.push(`${init?.method} ${path}`);
    if (path.endsWith('/release')) {
      active = undefined;
      return new Response(null, { status: 204 });
    }
    if (path.endsWith('/commands')) {
      return new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
      });
    }
    return Response.json({ sessions: active ? [{ id: active, status: 'live' }] : [] });
  };
  const options = { baseUrl: 'http://steel.local', token: 'test', fetchFn };
  const check = browserRemoteCheck(() => options, 150);
  const first = new ResourceArbiter(150, ledger, { browser: check });
  const owner = await first.acquire(browserTask, ['browser']);
  const controller = new AbortController();
  const submitted = new SteelClient({ ...options, arbiter: first }).commands('live', [{ command: 'snapshot' }], { signal: controller.signal });
  assert.equal(ledger.requests().length, 1);
  controller.abort(new Error('工具取消'));
  await assert.rejects(submitted, /工具取消/);
  assert.equal(first.snapshot()[1].fenced, true);
  await assert.rejects(first.reset('browser'), ResourceConflict);
  owner.release();

  const reopened = new ResourceArbiter(150, ledger, { browser: check });
  assert.equal(reopened.snapshot()[1].reason, 'core_restarted');
  await reopened.reconcile();
  assert.equal(reopened.snapshot()[1].fenced, true);
  const awaiting = reopened.acquire(phoneTask, ['phone', 'browser']);
  assert.equal(reopened.snapshot()[0].owner, undefined);
  assert.equal((await reopened.reset('browser')).fenced, false);
  assert.deepEqual(requests.slice(-3), ['GET /v1/sessions', 'POST /v1/sessions/live/release', 'GET /v1/sessions']);
  assert.deepEqual(ledger.requests(), []);
  (await awaiting).release();
});

test('建会话超时隔离 Steel，直到截止上界后确认没有残留会话', async t => {
  const ledger = new TaskLedger(':memory:');
  t.after(() => ledger.close());
  const options = {
    baseUrl: 'http://steel.local', token: 'test', requestTimeoutMs: 10,
    fetchFn: (async (_url, init) => {
      if (init?.method === 'GET') return Response.json({ sessions: [] });
      return new Promise<Response>((_, reject) =>
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true }));
    }) as typeof fetch,
  };
  const arbiter = new ResourceArbiter(5, ledger, { browser: browserRemoteCheck(() => options, 5) });
  const client = new SteelClient({ ...options, arbiter });
  await Promise.all([assert.rejects(client.createSession({ width: 1280, height: 720 }), /请求超时/), setTimeout(20)]);
  assert.equal(arbiter.snapshot()[1].fenced, true);
  await arbiter.reconcile();
  assert.equal(arbiter.snapshot()[1].fenced, false);
});

test('排在联合申请后且资源重叠的请求按顺序授予', async () => {
  const arbiter = new ResourceArbiter(20);
  const browser = await arbiter.acquire(browserTask, ['browser']);
  const joint = { kind: 'main', id: 'joint' } as const;
  const first = arbiter.acquire(joint, ['phone', 'browser']);
  const later = [phoneTask, browserTask, phoneTask, browserTask].map((owner, index) =>
    arbiter.acquire(owner, [index % 2 === 0 ? 'phone' : 'browser']));
  const independent = await arbiter.acquire({ kind: 'main', id: 'independent' }, []);
  independent.release();
  assert.equal(arbiter.snapshot()[0].owner, undefined);
  browser.release();
  const granted = await first;
  assert.deepEqual(arbiter.snapshot().map(state => state.owner?.id), [joint.id, joint.id]);
  granted.release();
  for (const next of later) (await next).release();
});

test('手机动作超过截止时间和安全余量后，仍须同一设备的原动作终态才能解封', async t => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-phone-fence-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'ledger.sqlite');
  const device = { deviceAddress: 'http://127.0.0.1:8765', deviceSerial: 'original-device' };
  let current = { ...device, deviceSerial: 'other-device' };
  let status: 'pending' | 'completed' = 'pending';
  let resultId = 'original-request';
  const calls: string[] = [];
  const check = phoneRemoteCheck(async (_target, verify) => verify({
    async actionResult(requestId) {
      calls.push(requestId);
      return { protocolVersion: 2, requestId: resultId, status, sessionEpoch: 'epoch', dispatchAttempted: true, goalVerified: false };
    },
    async capture() { calls.push('capture'); return { commitEligible: true } as Awaited<ReturnType<PhoneClient['capture']>>; },
    async commitCapture() { calls.push('commit'); return { valid: true }; },
  }, async () => current), 20);
  const firstLedger = new TaskLedger(path);
  const first = new ResourceArbiter(20, firstLedger);
  const deadlineAt = Date.now() - 1000;
  first.beginRequest('phone', deadlineAt, { ...device, requestToken: 'original-request' })(false);
  firstLedger.close();
  const ledger = new TaskLedger(path);
  t.after(() => ledger.close());
  assert.deepEqual(ledger.requests().map(({ requestToken, deadlineAt, deviceAddress, deviceSerial }) =>
    ({ requestToken, deadlineAt, deviceAddress, deviceSerial })), [{ requestToken: 'original-request', deadlineAt, ...device }]);
  const arbiter = new ResourceArbiter(20, ledger, { phone: check });
  await assert.rejects(arbiter.reset('phone'), /设备不一致/);
  assert.deepEqual(calls, []);
  assert.equal(arbiter.snapshot()[0].fenced, true);
  current = { ...device, deviceSerial: '' };
  await assert.rejects(arbiter.reset('phone'), /无法确认/);
  assert.deepEqual(calls, []);
  assert.equal(arbiter.snapshot()[0].fenced, true);
  current = device;
  await assert.rejects(arbiter.reset('phone'), /尚未确认/);
  assert.deepEqual(calls, ['original-request']);
  assert.equal(arbiter.snapshot()[0].fenced, true);
  status = 'completed';
  resultId = 'other-request';
  await assert.rejects(arbiter.reset('phone'), /尚未确认/);
  assert.equal(arbiter.snapshot()[0].fenced, true);
  resultId = 'original-request';
  assert.equal((await arbiter.reset('phone')).fenced, false);
  assert.deepEqual(calls, ['original-request', 'original-request', 'original-request']);
});

test('手机只读请求超过截止时间和安全余量，且同设备截图提交成功后解封', async () => {
  let allowCommit = false;
  const calls: string[] = [];
  const device = { deviceSerial: 'device', deviceAddress: 'http://127.0.0.1:8765' };
  const candidate = { commitEligible: true } as Awaited<ReturnType<PhoneClient['capture']>>;
  const check = phoneRemoteCheck(async (_target, verify) => verify({
    async actionResult() { calls.push('actionResult'); throw new Error('无动作记录'); },
    async capture() { calls.push('capture'); return candidate; },
    async commitCapture(capture) {
      assert.equal(capture, candidate);
      calls.push('commit');
      return { valid: allowCommit };
    },
  }, async () => device), 20);
  const arbiter = new ResourceArbiter(20, undefined, { phone: check });
  arbiter.beginRequest('phone', Date.now() - 1000, { ...device, transport: 'read' })(false);
  await assert.rejects(arbiter.reset('phone'), ResourceConflict);
  assert.equal(arbiter.snapshot()[0].fenced, true);
  allowCommit = true;
  assert.equal((await arbiter.reset('phone')).fenced, false);
  assert.deepEqual(calls, ['capture', 'commit', 'capture', 'commit']);
  arbiter.beginRequest('phone', Date.now() - 1000, { ...device, transport: 'adb' })(false);
  await assert.rejects(arbiter.reset('phone'), ResourceConflict);
  assert.equal(arbiter.snapshot()[0].fenced, true);
  assert.deepEqual(calls, ['capture', 'commit', 'capture', 'commit']);
});

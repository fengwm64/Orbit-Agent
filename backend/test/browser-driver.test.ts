import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { validateToolArguments } from '@earendil-works/pi-ai';
import { createOrbitSession } from '../src/agent/create-session.js';
import { PhoneRuntimeHandle } from '../src/agent/phone-runtime-handle.js';
import { ComputerDriver } from '../src/computer/driver.js';
import { createWorkspaceServer } from '../src/workspace/http-server.js';
import { SessionRegistry } from '../src/workspace/session-registry.js';
import type { WorkspaceEvent } from '../src/workspace/workspace.js';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BrowserDriver } from '../src/browser/driver.js';
import { createBrowserTools } from '../src/browser/tools.js';
import { EnvironmentControlGate } from '../src/environment/control-gate.js';
import { SteelRequestRejected, type SteelCommandsResponse } from '../src/browser/steel-client.js';

interface RecordedRequest { method: string; path: string; body: Buffer }

/** Steel 服务契约的最小 mock：记录请求，脚本化会话生命周期、commands 与 /files 应答。 */
async function mockSteel(handlers: {
  sessions?: () => unknown[];
  create?: (res: ServerResponse) => void;
  commands?: (sessionId: string, body: Record<string, unknown>, res: ServerResponse) => void | boolean;
  execution?: (sessionId: string, executionId: string, res: ServerResponse) => void | boolean;
  cancel?: (sessionId: string, executionId: string, res: ServerResponse) => void | boolean;
  release?: (sessionId: string, res: ServerResponse) => void;
  files?: (method: string, sessionId: string, rest: string, res: ServerResponse) => boolean;
} = {}) {
  const requests: RecordedRequest[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk as Buffer));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const path = req.url ?? '/';
      requests.push({ method: req.method ?? 'GET', path, body });
      let parsed: Record<string, unknown> = {};
      try { parsed = body.length ? JSON.parse(body.toString('utf8')) as Record<string, unknown> : {}; } catch { /* 非请求体 */ }
      if (req.method === 'GET' && path === '/v1/sessions') {
        json(res, { sessions: handlers.sessions ? handlers.sessions() : [] });
        return;
      }
      if (req.method === 'POST' && path === '/v1/sessions') {
        if (handlers.create) { handlers.create(res); return; }
        json(res, { id: nextSessionId(), status: 'idle', websocketUrl: 'ws://steel.test/' });
        return;
      }
      const commandsMatch = /^\/v1\/sessions\/([^/]+)\/commands$/.exec(path);
      if (req.method === 'POST' && commandsMatch) {
        const handled = handlers.commands?.(decodeURIComponent(commandsMatch[1]), parsed, res);
        if (!handled) notFound(res);
        return;
      }
      const execMatch = /^\/v1\/sessions\/([^/]+)\/commands\/executions\/([^/]+)$/.exec(path);
      if (req.method === 'GET' && execMatch) {
        const handled = handlers.execution?.(decodeURIComponent(execMatch[1]), decodeURIComponent(execMatch[2]), res);
        if (!handled) notFound(res);
        return;
      }
      const cancelMatch = /^\/v1\/sessions\/([^/]+)\/commands\/executions\/([^/]+)\/cancel$/.exec(path);
      if (req.method === 'POST' && cancelMatch) {
        if (handlers.cancel) {
          const handled = handlers.cancel(decodeURIComponent(cancelMatch[1]), decodeURIComponent(cancelMatch[2]), res);
          if (!handled) notFound(res);
          return;
        }
        json(res, { id: decodeURIComponent(cancelMatch[2]), state: 'cancelled' });
        return;
      }
      const releaseMatch = /^\/v1\/sessions\/([^/]+)\/release$/.exec(path);
      if (req.method === 'POST' && releaseMatch) {
        if (handlers.release) { handlers.release(decodeURIComponent(releaseMatch[1]), res); return; }
        json(res, { id: releaseMatch[1], status: 'released' });
        return;
      }
      // /context 与 /files 同为会话子资源：统一挂进 files 路由；rest 含子资源名前缀
      // （/files → ''，/files/x → '/x'，/context → '/context'），由 handler 自行区分。
      const filesMatch = /^\/v1\/sessions\/([^/]+)\/(files|context)(\/.*)?$/.exec(path);
      if (filesMatch) {
        const rest = filesMatch[2] === 'context' ? '/context' : decodeURIComponent(filesMatch[3] ?? '');
        const handled = handlers.files?.(req.method ?? 'GET', decodeURIComponent(filesMatch[1]), rest, res);
        if (handled) return;
      }
      notFound(res);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  return {
    requests,
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

let sessionCounter = 1;
function nextSessionId(): string {
  return `s-${(sessionCounter++).toString(36)}`;
}

/** json/notFound 返回 true 以便 handlers 用 `return json(...)` 表达「已应答」。 */
function json(res: ServerResponse, payload: unknown, status = 200): boolean {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
  return true;
}

function notFound(res: ServerResponse): boolean {
  return json(res, { error: { code: 'not_found', message: 'no handler' } }, 404);
}

/** 默认 commands 应答：snapshot + screenshot（1×1 PNG）+ tabs，形状照 PoC §2.2。 */
const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
// 带 APP 段和 SOF 段的 JPEG 测试头，尺寸为 1280×632。
function jpegFrame(sof = 0xc0): string {
  const header = Buffer.from('ffd8ffe000044a46ffc0000b080278050001011100ffd9', 'hex');
  header[9] = sof;
  return header.toString('base64');
}

function screenshotResult(format: unknown, jpeg = jpegFrame()) {
  return { command: 'screenshot', ok: true, format: format === 'jpeg' ? 'jpeg' : 'png',
    data: format === 'jpeg' ? jpeg : PNG_1PX };
}

function observeResponse(overrides: Partial<SteelCommandsResponse> = {}): SteelCommandsResponse {
  return {
    id: 'op-1', state: 'completed', ran: 3, replayed: false, epoch: 1,
    results: [
      { command: 'snapshot', ok: true, snapshotId: 's-1', snapshot: '- button "Go" [ref=e1]' },
      { command: 'screenshot', ok: true, format: 'png', data: PNG_1PX },
      { command: 'tab', ok: true, tabs: [{ tab: 't1', url: 'https://example.com/', title: 'Example Domain' }] },
    ],
    page: { tab: 't1', url: 'https://example.com/', title: 'Example Domain' },
    execution: { id: 'x-1', state: 'completed', ran: 3 },
    ...overrides,
  };
}

function staging(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-browser-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const driverOptions = { baseUrl: 'http://steel.test', token: 'test-token-not-secret', viewport: { width: 1280, height: 720 }, maxCommandsPerBatch: 10 };

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

test('懒绑定：创建后零请求，observe 触发建会话且复用', async t => {
  let creates = 0;
  const steel = await mockSteel({
    create: res => { creates += 1; json(res, { id: 's-a', status: 'idle' }); },
    commands: (_sessionId, _body, res) => json(res, observeResponse()),
  });
  t.after(() => steel.close());
  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl });
  assert.equal(steel.requests.length, 0, '创建不碰 Steel');
  await driver.observe();
  await driver.observe();
  const creates2 = steel.requests.filter(request => request.method === 'POST' && request.path === '/v1/sessions').length;
  assert.equal(creates, 1);
  assert.equal(creates2, 1, '会话只建一次');
  const commandCalls = steel.requests.filter(request => request.path.endsWith('/commands'));
  assert.equal(commandCalls.length, 4, '每次 observe 两条 commands（页面命令 + tab list）');
  await driver.dispose();
});

test('observe 映射：snapshot interactive + screenshot 进命令，观察带截图尺寸与 tabs', async t => {
  const steel = await mockSteel({
    commands: (_sessionId, body, res) => {
      const commands = body.commands as { command: string }[];
      if (commands[0]?.command === 'tab') return json(res, { id: 'op-2', state: 'completed', results: [{ command: 'tab', ok: true, tabs: [{ tab: 't9' }] }] });
      assert.deepEqual(commands.map(command => command.command), ['snapshot', 'screenshot']);
      assert.equal((commands[0] as { interactive?: boolean }).interactive, true);
      assert.deepEqual(commands[1], { command: 'screenshot', format: 'png' });
      return json(res, observeResponse());
    },
  });
  t.after(() => steel.close());
  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl });
  const observation = await driver.observe();
  assert.equal(observation.url, 'https://example.com/');
  assert.equal(observation.snapshotText, '- button "Go" [ref=e1]');
  assert.equal(observation.screenshot?.width, 1);
  assert.equal(observation.screenshot?.height, 1);
  assert.equal(observation.tabs[0]?.tab, 't9', 'tabs 来自独立的 tab list 调用');
  await driver.dispose();
});

test('act：结果透传 ok:false，下载即时取件落暂存（M2：不再等 dispose）', async t => {
  let sessionId: string | undefined;
  const payload = Buffer.from('report', 'utf8');
  const steel = await mockSteel({
    commands: (id, _body, res) => {
      sessionId ??= id;
      return json(res, { ...observeResponse(), results: [
        { command: 'wait', ok: true, waited: 'download', file: '/files/report.csv', bytes: payload.length },
        { command: 'click', ok: false, error: { code: 'stale_ref', message: 'element gone' } },
      ], page: { tab: 't1', url: 'https://example.com/x' } });
    },
    files: (method, _id, rest, res) => {
      if (method === 'GET' && rest === '') return json(res, { data: [{ path: '/files/report.csv', size: payload.length }] });
      if (method === 'GET' && rest === '/report.csv') { res.writeHead(200); res.end(payload); return true; }
      return false;
    },
  });
  t.after(() => steel.close());
  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl });
  const { outcomes, observation } = await driver.act([{ command: 'wait', download: true }, { command: 'click', target: 'e1' }]);
  assert.equal(outcomes[0].ok, true);
  assert.equal(outcomes[0].file, '/files/report.csv');
  assert.equal(outcomes[1].ok, false);
  assert.equal(outcomes[1].error?.code, 'stale_ref');
  assert.equal(observation.url, 'https://example.com/x');
  // M2 起下载即时取件：act 返回前已完成「列表 + GET」落暂存，取件记录进 sessionDownloads。
  const listGet = steel.requests.find(request => request.method === 'GET' && request.path === `/v1/sessions/${sessionId}/files`);
  const fileGet = steel.requests.find(request => request.method === 'GET' && request.path === `/v1/sessions/${sessionId}/files/report.csv`);
  assert.ok(listGet && fileGet, 'act 内即时取件（列表 + GET）');
  assert.equal(driver.sessionDownloads().length, 1, '取件记录可供 artifact_save 查询');
  assert.equal(driver.sessionDownloads()[0].file, 'report.csv');
  // dispose 不再重复取件（pendingDownloads 已清空）。
  steel.requests.length = 0;
  await driver.dispose();
  const listAgain = steel.requests.find(request => request.method === 'GET' && request.path === `/v1/sessions/${sessionId}/files`);
  assert.ok(!listAgain, 'dispose 无重复取件');
  await steel.close();
});

test('410 换绑：observe 命中 session_ended 自动换新会话重试一次', async t => {
  const sessionIds: string[] = [];
  const steel = await mockSteel({
    create: res => { json(res, { id: nextSessionId(), status: 'idle' }); },
    commands: (id, _body, res) => {
      sessionIds.push(id);
      if (sessionIds.length === 1) return json(res, { error: { code: 'session_ended', message: 'session was ended' } }, 410);
      return json(res, observeResponse());
    },
  });
  t.after(() => steel.close());
  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl });
  const observation = await driver.observe();
  assert.equal(observation.url, 'https://example.com/');
  const creates = steel.requests.filter(request => request.path === '/v1/sessions' && request.method === 'POST');
  assert.equal(creates.length, 2, '410 后换了新会话');
  assert.notEqual(sessionIds[0], sessionIds[1]);
  await driver.dispose();
});

test('410 守卫：并发迟到 410 不双开（第二个 410 复用已换上的新会话）', async t => {
  const sessionIds: string[] = [];
  let firstSessionSeen = false;
  const steel = await mockSteel({
    create: res => { json(res, { id: nextSessionId(), status: 'idle' }); },
    commands: (id, _body, res) => {
      sessionIds.push(id);
      const tombstone = () => json(res, { error: { code: 'session_ended', message: 'ended' } }, 410);
      // 会话 A（第一个出现的会话）永远 410；首次立即回，之后延迟返回，复现「迟到 410」。
      if (!firstSessionSeen) {
        firstSessionSeen = true;
        return tombstone();
      }
      if (sessionIds.filter(seen => seen === id).length === 1 && sessionIds[0] === id) {
        setTimeout(tombstone, 40);
        return true;
      }
      return json(res, observeResponse());
    },
  });
  t.after(() => steel.close());
  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl });
  const [r1, r2] = await Promise.all([driver.observe(), driver.observe()]);
  assert.ok(r1.url && r2.url);
  const creates = steel.requests.filter(request => request.path === '/v1/sessions' && request.method === 'POST');
  assert.equal(creates.length, 2, '只建 A、B 两个会话，无双开');
  const sessionA = sessionIds[0];
  const fresh = sessionIds.filter(id => id !== sessionA);
  assert.ok(fresh.length >= 1 && fresh.every(id => id === fresh[0]), '两个重试都落在新会话 B');
  await driver.dispose();
});

test('dispose：无下载时不调取件，只 release', async t => {
  let sessionId: string | undefined;
  const steel = await mockSteel({
    create: res => json(res, { id: 's-idle', status: 'idle' }),
    commands: (id, _body, res) => { sessionId ??= id; return json(res, observeResponse()); },
  });
  t.after(() => steel.close());
  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl, stagingDir: staging(t) });
  await driver.observe();
  await driver.dispose();
  const paths = steel.requests.map(request => request.path);
  assert.ok(paths.includes(`/v1/sessions/${sessionId}/release`));
  assert.ok(!paths.some(path => /\/files$/.test(path)), '无下载 → 无取件列表请求');
});

test('collectDownloads：strip /files 前缀、sha256 校验、落暂存目录', async t => {
  const content = Buffer.from('orbit-download-内容', 'utf8');
  let sessionId: string | undefined;
  const steel = await mockSteel({
    create: res => { sessionId = 's-dl'; return json(res, { id: 's-dl', status: 'idle' }); },
    commands: (id, _body, res) => { sessionId ??= id; return json(res, observeResponse()); },
    files: (method, id, rest, res) => {
      if (method === 'GET' && rest === '' && id === sessionId) return json(res, { data: [{ path: '/files/report.csv', size: content.length }] });
      if (method === 'GET' && rest === '/report.csv') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(content);
        return true;
      }
      return false;
    },
  });
  t.after(() => steel.close());
  const dir = staging(t);
  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl, stagingDir: dir });
  await driver.ensure();
  const { downloads: [download] } = await driver.collectDownloads(['/files/report.csv']);
  assert.equal(download.file, 'report.csv', 'strip /files 前缀');
  assert.equal(download.bytes, content.length);
  assert.equal(download.sha256, createHash('sha256').update(content).digest('hex'));
  assert.ok(existsSync(download.savedTo) && download.savedTo.startsWith(dir));
  assert.deepEqual(readFileSync(download.savedTo), content);
  await driver.dispose();
});

test('collectDownloads：路径注入被文件列表门控拒绝', async t => {
  const steel = await mockSteel({
    create: res => json(res, { id: 's-pwn', status: 'idle' }),
    files: (method, _id, rest, res) => {
      if (method === 'GET' && rest === '') return json(res, { data: [] });
      return false;
    },
  });
  t.after(() => steel.close());
  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl, stagingDir: staging(t) });
  await driver.ensure();
  // N1 后取件逐文件容错：路径注入文件不再 reject 整批，而是进 failed（门控拦截语义不变）。
  const { downloads, failed } = await driver.collectDownloads(['../../../tmp/pwned.txt']);
  assert.equal(downloads.length, 0);
  assert.equal(failed.length, 1, '注入路径被列表门控拒绝并记入 failed');
  assert.match(failed[0].error, /不在会话文件列表中/);
  await driver.dispose();
  assert.ok(!existsSync('/tmp/pwned.txt'));
});

test('act 即时取件失败：不阻塞 act 返回，日志醒目（M2：取件在 act 内不再等 dispose）', async t => {
  const lines: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => lines.push(args.join(' '));
  try {
    let sessionId: string | undefined;
    const steel = await mockSteel({
      create: res => json(res, { id: 's-fail', status: 'idle' }),
      commands: (id, _body, res) => { sessionId ??= id; return json(res, { ...observeResponse(), results: [
        { command: 'wait', ok: true, waited: 'download', file: '/files/lost.bin', bytes: 5 },
      ] }); },
      files: (method, _id, _rest, res) => {
        if (method === 'GET') return json(res, { error: { code: 'internal_error', message: 'files gone' } }, 500);
        return false;
      },
    });
    t.after(() => steel.close());
    const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl, stagingDir: staging(t) });
    const { outcomes } = await driver.act([{ command: 'wait', download: true }]);
    assert.equal(outcomes[0].ok, true, '取件失败不影响 act 结果透传');
    assert.ok(lines.some(line => line.includes('即时取件失败') && line.includes('lost.bin')), `失败日志醒目：${lines.join('\n')}`);
    await driver.dispose();
    assert.ok(steel.requests.some(request => request.path.endsWith('/release')), '失败仍正常 release');
  } finally {
    console.error = originalError;
  }
});

test('N1 取件部分失败：坏文件不吞批，好文件逐个落盘且失败逐条记录', async t => {
  const lines: string[] = [];
  const originalLog = console.log, originalError = console.error;
  console.log = (...args: unknown[]) => lines.push(args.join(' '));
  console.error = (...args: unknown[]) => lines.push(args.join(' '));
  try {
    const good = Buffer.from('good-content', 'utf8');
    const other = Buffer.from('other-content', 'utf8');
    const steel = await mockSteel({
      create: res => json(res, { id: 's-partial', status: 'idle' }),
      commands: (id, _body, res) => { void id; return json(res, { ...observeResponse(), results: [
        { command: 'wait', ok: true, waited: 'download', file: '/files/good.txt', bytes: good.length },
      ] }); },
      files: (method, _id, rest, res) => {
        if (method === 'GET' && rest === '') {
          return json(res, { data: [
            { path: '/files/ghost.bin', size: 99 },
            { path: '/files/good.txt', size: good.length },
            { path: '/files/other.txt', size: other.length },
          ] });
        }
        if (method === 'GET' && rest === '/good.txt') { res.writeHead(200); res.end(good); return true; }
        if (method === 'GET' && rest === '/other.txt') { res.writeHead(200); res.end(other); return true; }
        // ghost.bin 与 missing.bin：列表缺失/内容不符——列表里给了但 GET 500（missing file 实测 500 非 404）
        if (method === 'GET') return json(res, { error: { code: 'internal_error', message: 'File not found' } }, 500);
        return false;
      },
    });
    t.after(() => steel.close());
    const dir = staging(t);
    const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl, stagingDir: dir });
    await driver.ensure();
    // 三个文件：中间一个列表可见但 GET 失败；前后两个都能落盘。
    const { downloads, failed } = await driver.collectDownloads(['ghost.bin', 'good.txt', 'other.txt', 'missing.bin']);
    assert.deepEqual(downloads.map(item => item.file), ['good.txt', 'other.txt'], '坏文件之后的好文件仍被取件');
    assert.deepEqual(failed.map(item => item.file).sort(), ['ghost.bin', 'missing.bin'], '失败逐条汇总进 failed');
    assert.equal(downloads[0].sha256, createHash('sha256').update(good).digest('hex'));
    assert.ok(existsSync(downloads[0].savedTo) && existsSync(downloads[1].savedTo));
    assert.ok(lines.some(line => line.includes('下载取件失败：ghost.bin')), '失败逐条日志');
    assert.ok(lines.some(line => line.includes('下载取件完成：good.txt')), '成功逐条日志');
    await driver.dispose();
    await steel.close();
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
});

test('act 即时取件部分失败：成功文件打完成日志，只列真正失败的文件', async t => {
  const lines: string[] = [];
  const originalLog = console.log, originalError = console.error;
  console.log = (...args: unknown[]) => lines.push(args.join(' '));
  console.error = (...args: unknown[]) => lines.push(args.join(' '));
  try {
    const payload = Buffer.from('kept', 'utf8');
    const steel = await mockSteel({
      create: res => json(res, { id: 's-mixed', status: 'idle' }),
      commands: (id, _body, res) => { void id; return json(res, { ...observeResponse(), results: [
        { command: 'wait', ok: true, waited: 'download', file: '/files/kept.txt', bytes: payload.length },
        { command: 'wait', ok: true, waited: 'download', file: '/files/lost.bin', bytes: 5 },
      ] }); },
      files: (method, _id, rest, res) => {
        if (method === 'GET' && rest === '') return json(res, { data: [
          { path: '/files/kept.txt', size: payload.length }, { path: '/files/lost.bin', size: 5 },
        ] });
        if (method === 'GET' && rest === '/kept.txt') { res.writeHead(200); res.end(payload); return true; }
        if (method === 'GET') return json(res, { error: { code: 'internal_error', message: 'gone' } }, 500);
        return false;
      },
    });
    t.after(() => steel.close());
    const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl, stagingDir: staging(t) });
    await driver.act([{ command: 'wait', download: true }]);
    await driver.dispose();
    assert.ok(lines.some(line => line.includes('下载取件完成：kept.txt')), '成功文件打完成日志（不被误报丢失）');
    const lostLine = lines.find(line => line.includes('即时取件失败'));
    assert.ok(lostLine && lostLine.includes('lost.bin') && !lostLine.includes('kept.txt'), `失败清单只含失败文件：${lostLine ?? '(缺失)'}`);
    // 好文件已即时取件进 sessionDownloads（M2 查询面）。
    assert.equal(driver.sessionDownloads().length, 1);
    assert.equal(driver.sessionDownloads()[0].file, 'kept.txt');
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
});

test('错误分类：401/429/5xx → 可恢复 browser_unavailable；422 → SteelRequestRejected', async t => {
  const cases: { status: number; body: Record<string, unknown>; recoverable: boolean; match: RegExp }[] = [
    { status: 401, body: { error: { code: 'unauthorized', message: 'bad token' } }, recoverable: true, match: /鉴权失败/ },
    { status: 429, body: { error: { code: 'rate_limited', message: 'slow down' } }, recoverable: true, match: /繁忙/ },
    { status: 503, body: { error: { code: 'internal_error', message: 'boom' } }, recoverable: true, match: /暂时不可用/ },
    { status: 422, body: { error: { code: 'invalid_request', message: 'Unrecognized key' } }, recoverable: false, match: /被拒绝/ },
  ];
  for (const item of cases) {
    const steel = await mockSteel({
      create: res => json(res, { id: 's-err', status: 'idle' }),
      commands: (_id, _body, res) => json(res, item.body, item.status),
    });
    t.after(() => steel.close());
    const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl });
    await driver.ensure();
    if (item.recoverable) {
      await assert.rejects(() => driver.observe(), error => error instanceof Error && item.match.test(error.message) && !(error instanceof SteelRequestRejected));
    } else {
      await assert.rejects(() => driver.observe(), error => error instanceof SteelRequestRejected && item.match.test(error.message));
    }
    await driver.dispose();
    await steel.close();
  }
});

test('after 链路：请求携带上次响应 next，响应 next 更新；乱 token 422 降级重发一次不带 after', async t => {
  const lines: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => lines.push(args.join(' '));
  try {
    const commandBodies: Record<string, unknown>[] = [];
    const steel = await mockSteel({
      create: res => json(res, { id: 's-after', status: 'idle' }),
      commands: (_sessionId, body, res) => {
        commandBodies.push(body);
        // call 编号含 tab list（observe 每轮 2 次 commands：页面批 + tab 批）。
        // 第 3 次页面批触发 422（响应体里的 next 是干扰项，错误路径不采用）；
        // 降级重发的页面批拿新 next；随后的 tab 批携带它。
        const call = commandBodies.length;
        const isTabList = (body.commands as { command: string }[])[0]?.command === 'tab';
        if (call === 5) return json(res, { next: 'op_fresh', error: { code: 'invalid_operation_token', message: 'Operation stale-token is unknown or expired.' } }, 422);
        return json(res, { ...observeResponse(), next: `op_${call}`, epoch: 1 });
        void isTabList;
      },
    });
    t.after(() => steel.close());
    const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl });
    await driver.observe(); // 首发：无 after（call1 页面批 + call2 tab）
    await driver.observe(); // 第二次：带 after=op_1
    await driver.observe(); // 第三次：页面批（call5）422 → 降级重发（call6）→ tab（call7）
    assert.equal(commandBodies[0].after, undefined, '首发不带 after');
    assert.equal(commandBodies[2].after, 'op_2', '第二次页面批携带上次响应的 next（tab 批的 op_2）');
    assert.equal(commandBodies[4].after, 'op_4', '第三次页面批携带 op_4（tab 批的 next）');
    assert.equal(commandBodies[5].after, undefined, '422 降级重发不带 after');
    assert.deepEqual(commandBodies.slice(6).map(body => body.after), ['op_6'], 'tab list 重试带降级后的新鲜 next');
    assert.ok(lines.some(line => line.includes('after token 失效')), '降级记录日志');
    await driver.dispose();
    await steel.close();
  } finally {
    console.log = originalLog;
  }
});

test('epoch 回跳：响应 epoch 低于上次时记日志（会话换代提示），数值继续透传', async t => {
  const lines: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => lines.push(args.join(' '));
  try {
    // tab list 调用回最小响应（不带 epoch）；页面命令的 epoch 用闭包变量控制。
    let epoch = 7;
    const steel = await mockSteel({
      create: res => json(res, { id: 's-epoch', status: 'idle' }),
      commands: (_id, body, res) => {
        if ((body.commands as { command: string }[])[0]?.command === 'tab')
          return json(res, { id: 'op-t', state: 'completed', results: [{ command: 'tab', ok: true, tabs: [] }] });
        return json(res, { ...observeResponse({ epoch }) });
      },
    });
    t.after(() => steel.close());
    const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl });
    const first = await driver.observe();
    assert.equal(first.epoch, 7);
    epoch = 3;
    const second = await driver.observe(); // 同一会话内 epoch 回跳（外部 quick action 混用 / Steel 重建）
    assert.equal(second.epoch, 3);
    assert.ok(lines.some(line => line.includes('会话纪元变化') && line.includes('7') && line.includes('3')), lines.join('\n'));
    await driver.dispose();
    await steel.close();
  } finally {
    console.log = originalLog;
  }
});

test('410 换绑后 after 链作废：新会话首发不带旧 token', async t => {
  const sessionIds: string[] = [];
  const afters: (string | undefined)[] = [];
  const steel = await mockSteel({
    create: res => { json(res, { id: nextSessionId(), status: 'idle' }); },
    commands: (id, body, res) => {
      sessionIds.push(id);
      afters.push(body.after as string | undefined);
      // 只有手动注入的死会话返回 410（首个真实会话正常成功，让首发拿到 next）。
      if (id === 's-dead') return json(res, { error: { code: 'session_ended', message: 'ended' } }, 410);
      return json(res, { ...observeResponse(), next: 'op_new' });
    },
  });
  t.after(() => steel.close());
  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl });
  await driver.observe(); // 首发成功拿 next（call1 页面批 + call2 tab 批，均 op_new）
  // 强制换绑：手动把 sessionId 指向一个死会话（模拟外部顶掉）
  // 直接观察：第二次 observe 命中 410 → 换绑重试（call3 页面批在死会话上带旧 after，
  // call4 = 新会话页面批（after 已作废，不带）；call5 = tab 批（带 call4 的 op_new））
  (driver as unknown as { sessionId?: string }).sessionId = 's-dead';
  await driver.observe();
  assert.equal(afters[2], 'op_new', '换绑前最后一次成功响应的 next 被携带');
  assert.equal(afters[3], undefined, '换绑后的重试不带旧 after');
  await driver.dispose();
});

test('persistContext：dispose 导出 /context，下次建会话 create 请求体携带 sessionContext', async t => {
  const contextPayload = { cookies: [{ name: 'sid', value: 'abc' }], localStorage: { 'example.com': { token: 't1' } }, sessionStorage: {}, indexedDB: {} };
  let contextGets = 0;
  const steel = await mockSteel({
    create: res => { json(res, { id: nextSessionId(), status: 'idle' }); },
    commands: (_id, _body, res) => json(res, observeResponse()),
    files: (method, _id, rest, res) => {
      if (method === 'GET' && rest === '/context') { contextGets += 1; return json(res, contextPayload); }
      return false;
    },
  });
  t.after(() => steel.close());
  // mock 的 files 路由挂 /v1/sessions/{id}/files(\/.*)?，/context 也在其中（rest=/context）。
  const dir = mkdtempSync(join(tmpdir(), 'orbit-browser-ctx-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const driver = new BrowserDriver({
    ...driverOptions, baseUrl: steel.baseUrl, stagingDir: staging(t),
    contextDir: dir, persistContext: true,
  });
  await driver.observe();
  const createBody0 = JSON.parse(steel.requests.find(request => request.method === 'POST' && request.path === '/v1/sessions')!.body.toString('utf8')) as Record<string, unknown>;
  assert.equal(createBody0.sessionContext, undefined, '首次建会话无已保存登录态');
  await driver.dispose();
  assert.equal(contextGets, 1, 'dispose 导出一次 /context');
  const saved = JSON.parse(readFileSync(join(dir, 'context.json'), 'utf8')) as { context: typeof contextPayload };
  assert.deepEqual(saved.context, contextPayload);
  // 第二次建会话：注入已保存登录态
  const driver2 = new BrowserDriver({
    ...driverOptions, baseUrl: steel.baseUrl, stagingDir: staging(t),
    contextDir: dir, persistContext: true,
  });
  await driver2.observe();
  const createBody1 = JSON.parse(steel.requests.filter(request => request.method === 'POST' && request.path === '/v1/sessions').at(-1)!.body.toString('utf8')) as Record<string, unknown>;
  assert.deepEqual(createBody1.sessionContext, {
    ...contextPayload,
    localStorage: { 'https://example.com': { token: 't1' } },
  }, 'create 请求体携带 sessionContext（localStorage 键已规范化为 origin-form）');
  await driver2.dispose();
});

test('persistContext 关闭（默认）：不导出、不注入', async t => {
  const steel = await mockSteel({
    create: res => json(res, { id: nextSessionId(), status: 'idle' }),
    commands: (_id, _body, res) => json(res, observeResponse()),
    files: (method, _id, rest, res) => {
      if (method === 'GET' && rest === '/context') { throw new Error('persistContext 关闭时不应导出 /context'); }
      return false;
    },
  });
  t.after(() => steel.close());
  const dir = mkdtempSync(join(tmpdir(), 'orbit-browser-ctx-off-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl, stagingDir: staging(t), contextDir: dir });
  await driver.observe();
  await driver.dispose();
  assert.ok(!existsSync(join(dir, 'context.json')), '关闭时不落登录态文件');
  const createBody = JSON.parse(steel.requests.find(request => request.method === 'POST' && request.path === '/v1/sessions')!.body.toString('utf8')) as Record<string, unknown>;
  assert.equal(createBody.sessionContext, undefined);
});

test('空闲 TTL：超过 idleTtlMs 后下一次调用先释放旧会话再重建', async t => {
  const sessionIds: string[] = [];
  const released: string[] = [];
  const steel = await mockSteel({
    create: res => { const id = nextSessionId(); sessionIds.push(id); json(res, { id, status: 'idle' }); },
    commands: (id, _body, res) => { void id; return json(res, observeResponse()); },
    // release 走专门路由（mockSteel 默认应答），这里记录释放的会话 id。
    release: (id, res) => { released.push(id); json(res, { id, status: 'released' }); },
    files: () => false,
  });
  t.after(() => steel.close());
  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl, stagingDir: staging(t), idleTtlMs: 30 });
  await driver.observe();
  assert.equal(sessionIds.length, 1);
  await new Promise(resolve => setTimeout(resolve, 50)); // 超过 30ms TTL
  await driver.observe();
  assert.equal(sessionIds.length, 2, '空闲后懒重建新会话');
  assert.equal(released.length, 1, '旧会话被 release（先释放再重建）');
  assert.notEqual(sessionIds[0], sessionIds[1]);
  await driver.dispose();
});

test('空闲 TTL = 0：不自动释放', async t => {
  const steel = await mockSteel({
    create: res => json(res, { id: nextSessionId(), status: 'idle' }),
    commands: (_id, _body, res) => json(res, observeResponse()),
  });
  t.after(() => steel.close());
  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl, stagingDir: staging(t), idleTtlMs: 0 });
  await driver.observe();
  await new Promise(resolve => setTimeout(resolve, 30));
  await driver.observe();
  const creates = steel.requests.filter(request => request.path === '/v1/sessions' && request.method === 'POST').length;
  assert.equal(creates, 1, 'TTL=0 时复用同一会话');
  const releases = steel.requests.filter(request => request.path.endsWith('/release')).length;
  assert.equal(releases, 0, '无空闲释放');
  await driver.dispose();
});

test('P1-1 竞态：在飞操作 + 空闲到期 + dispose 交错——无 410 打断、单次 release、无孤儿会话', async t => {
  const sessionIds: string[] = [];
  const released: string[] = [];
  let pageBatches = 0;
  let releaseSlow: (() => void) | undefined;
  const slowHeld = new Promise<void>(resolve => { releaseSlow = resolve; });
  // 首个页面批挂起（在飞操作）；其余 commands（tab list、后续页面批）立即应答。
  const steel = await mockSteel({
    create: res => { const id = nextSessionId(); sessionIds.push(id); json(res, { id, status: 'idle' }); },
    commands: (_id, body, res) => {
      const isTabList = (body.commands as { command: string }[])[0]?.command === 'tab';
      if (isTabList) return json(res, { id: 'op-t', state: 'completed', results: [{ command: 'tab', ok: true, tabs: [] }] });
      pageBatches += 1;
      if (pageBatches === 1) {
        void slowHeld.then(() => json(res, observeResponse()));
        return true;
      }
      return json(res, observeResponse());
    },
    release: (id, res) => { released.push(id); json(res, { id, status: 'released' }); },
    files: () => false,
  });
  t.after(() => steel.close());
  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl, stagingDir: staging(t), idleTtlMs: 20 });
  const slowObserve = driver.observe(); // 建会话 A，页面批挂起（在飞）
  await new Promise(resolve => setTimeout(resolve, 40)); // 空闲 TTL 过期（在飞期间）
  // 与在飞操作并发：快 observe（空闲判定被 inFlight 门控，复用会话）+ dispose（等在飞清零后才收尾）。
  const quickObserve = driver.observe();
  const disposeDone = driver.dispose();
  await quickObserve;      // 快 observe 成功复用同一会话，未被释放打断
  releaseSlow!();          // 放行在飞操作
  const observation = await slowObserve;
  assert.ok(observation.url, '在飞操作成功完成（未被打成 410）');
  await disposeDone;       // dispose 在在飞清零后收尾
  assert.equal(sessionIds.length, 1, '无换绑、无孤儿会话（在飞期间不释放，dispose 后不再重建）');
  assert.equal(released.length, 1, `finalize 单飞：release 恰好一次（实际 ${released.length}）`);
  await steel.close();
});

test('P1-1 单飞：并发触发空闲释放只 release 一次', async t => {
  const sessionIds: string[] = [];
  const released: string[] = [];
  const steel = await mockSteel({
    create: res => { const id = nextSessionId(); sessionIds.push(id); json(res, { id, status: 'idle' }); },
    commands: (_id, _body, res) => json(res, observeResponse()),
    release: (id, res) => { released.push(id); json(res, { id, status: 'released' }); },
    files: () => false,
  });
  t.after(() => steel.close());
  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl, stagingDir: staging(t), idleTtlMs: 20 });
  await driver.observe();
  await new Promise(resolve => setTimeout(resolve, 40));
  // 两个并发调用同时命中空闲判定：共享同一次 finalize，release 只发一次。
  await Promise.all([driver.observe(), driver.observe()]);
  assert.equal(released.length, 1, `并发空闲判定只 release 一次（实际 ${released.length}）`);
  assert.equal(sessionIds.length, 2, '释放后只懒重建一个新会话');
  await driver.dispose();
  assert.equal(released.length, 2, 'dispose 收尾新会话（finalize 单飞路径）');
});

test('P1-2 persistContext：注入前把 localStorage host-form 键规范化为 origin-form（往返 mock）', async t => {
  // mock Steel 的导出形状照 VM130 实测：host-form 与 origin-form 混合。
  const exportedContext = {
    cookies: [{ name: 'sid', value: 'abc' }],
    localStorage: { 'example.net': { rt: 'LSV-host' }, 'www.iana.org': { k: 'V' }, 'https://example.com': { token: 't1' } },
    sessionStorage: {},
    indexedDB: {},
  };
  const steel = await mockSteel({
    create: res => json(res, { id: nextSessionId(), status: 'idle' }),
    commands: (_id, _body, res) => json(res, observeResponse()),
    files: (method, _id, rest, res) => {
      if (method === 'GET' && rest === '/context') return json(res, exportedContext);
      return false;
    },
  });
  t.after(() => steel.close());
  const dir = mkdtempSync(join(tmpdir(), 'orbit-browser-ctx-norm-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const driver = new BrowserDriver({
    ...driverOptions, baseUrl: steel.baseUrl, stagingDir: staging(t),
    contextDir: dir, persistContext: true,
  });
  await driver.observe();          // 会话 1（无注入）
  await driver.dispose();          // 导出 /context 落盘（原样 host-form 混合）
  const saved = JSON.parse(readFileSync(join(dir, 'context.json'), 'utf8')) as { context: typeof exportedContext };
  assert.deepEqual(saved.context, exportedContext, '导出落盘保持 Steel 原样');
  const driver2 = new BrowserDriver({
    ...driverOptions, baseUrl: steel.baseUrl, stagingDir: staging(t),
    contextDir: dir, persistContext: true,
  });
  await driver2.observe();         // 会话 2：create 注入规范化后的 context
  const createBody = JSON.parse(steel.requests.filter(request => request.method === 'POST' && request.path === '/v1/sessions').at(-1)!.body.toString('utf8')) as {
    sessionContext?: { localStorage?: Record<string, unknown> };
  };
  assert.deepEqual(createBody.sessionContext?.localStorage, {
    'https://example.net': { rt: 'LSV-host' },
    'https://www.iana.org': { k: 'V' },
    'https://example.com': { token: 't1' },
  }, '注入时 host-form 键已规范化为 origin-form');
  await driver2.dispose();
});

test('act 遇错中止：结果文本标注中止位置与未执行命令数（纯事实，无环境知识）', async t => {
  const steel = await mockSteel({
    create: res => json(res, { id: 's-abort', status: 'idle' }),
    // 服务端遇错即停：navigate 失败后 wait 不执行，results 只含第一条。
    commands: (_id, _body, res) => json(res, observeResponse({ ran: 1, results: [
      { command: 'navigate', ok: false, error: { code: 'navigation_failed', message: 'Navigation to https://x/64 failed: ERR_ABORTED' } },
    ] })),
  });
  t.after(() => steel.close());
  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl });
  const act = createBrowserTools(driver).find(tool => tool.name === 'browser_act')!;
  const commands = [{ command: 'navigate', url: 'https://x/64' }, { command: 'wait', download: true, timeoutSeconds: 5 }];
  const result = await act.execute('r1', { commands }, undefined, undefined, {} as never);
  const text = (result.content.find(part => part.type === 'text') as { text: string }).text;
  assert.match(text, /批次在第 1 条命令后中止（遇错即停），后续 1 条命令未执行。/);
  assert.match(text, /navigate: 失败 navigation_failed/);
});

test('act 全部成功：不出现中止标注', async t => {
  const steel = await mockSteel({
    create: res => json(res, { id: 's-ok', status: 'idle' }),
    commands: (_id, _body, res) => json(res, observeResponse({ ran: 1, results: [
      { command: 'wait', ok: true, waited: 'download', file: '/files/a.bin', bytes: 4 },
    ] })),
  });
  t.after(() => steel.close());
  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl, stagingDir: staging(t) });
  const act = createBrowserTools(driver).find(tool => tool.name === 'browser_act')!;
  const result = await act.execute('r2', { commands: [{ command: 'wait', download: true }] }, undefined, undefined, {} as never);
  const text = (result.content.find(part => part.type === 'text') as { text: string }).text;
  assert.doesNotMatch(text, /中止/);
  assert.match(text, /wait: ok\. 文件/);
});

test('实时画面不建会话，不与在飞命令竞争，旧会话 410 后停用', { timeout: 5000 }, async t => {
  const started = latch();
  const unblock = latch();
  let block = false;
  let expired = false;
  const steel = await mockSteel({
    commands: (_id, body, res) => {
      if (expired) return json(res, { error: { code: 'session_ended', message: 'ended' } }, 410);
      if (block) {
        started.resolve();
        void unblock.promise.then(() => json(res, observeResponse()));
        return true;
      }
      const [command] = body.commands as Record<string, unknown>[];
      return json(res, command.command === 'screenshot'
        ? observeResponse({ results: [screenshotResult(command.format)] })
        : observeResponse());
    },
  });
  t.after(() => steel.close());
  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl });
  assert.equal(driver.hasActiveSession(), false);
  assert.equal(await driver.captureLiveFrame(), undefined);
  await assert.rejects(driver.executeUserControl({ action: 'back' }), /没有运行中的浏览器会话/);
  assert.equal(steel.requests.length, 0);
  const first = await driver.observe();
  assert.equal(driver.hasActiveSession(), true);
  assert.equal(driver.lastObserved(), first);
  assert.deepEqual(driver.viewportSize, driverOptions.viewport);

  block = true;
  const act = driver.act([{ command: 'back' }]);
  await started.promise;
  let drained = false;
  const drain = driver.waitForInFlight().then(() => { drained = true; });
  const before = steel.requests.length;
  assert.equal(await driver.captureLiveFrame(), first);
  assert.deepEqual(await driver.executeUserControl({ action: 'move', x: 0.5, y: 0.5 }),
    { ok: true, observation: first });
  assert.equal(steel.requests.length, before);
  assert.equal(drained, false);
  unblock.resolve();
  const after = await act;
  assert.equal(driver.lastObserved(), after.observation);
  await drain;
  assert.equal(drained, true);
  block = false;
  const frame = await driver.captureLiveFrame();
  assert.deepEqual(frame?.screenshot, { base64: jpegFrame(), mimeType: 'image/jpeg', width: 1280, height: 632 });
  assert.equal(driver.lastObserved(), frame);
  expired = true;
  assert.equal(await driver.captureLiveFrame(), undefined);
  assert.equal(driver.hasActiveSession(), false);
  assert.equal(steel.requests.filter(request => request.method === 'POST' && request.path === '/v1/sessions').length, 1);
  await driver.dispose();
});

test('实时控制单批执行并以实际截图尺寸映射坐标，标签页操作立即刷新', async t => {
  type Command = Record<string, unknown>;
  const batches: { after?: string; commands: Command[] }[] = [];
  let tabs = [{ tab: 't1' }, { tab: 't2' }];
  const steel = await mockSteel({
    commands: (_id, body, res) => {
      const commands = body.commands as Command[];
      batches.push(body as typeof batches[number]);
      let tab = 't1';
      const results: NonNullable<SteelCommandsResponse['results']> = [];
      for (const command of commands) {
        if (typeof command.tab === 'string') tab = command.tab;
        if (command.command === 'press') {
          results.push({ command: 'press', ok: false, error: { code: 'invalid_key', message: '不支持的键' } });
          break;
        }
        if (command.command === 'screenshot') {
          results.push(screenshotResult(command.format));
        } else if (command.action === 'list') {
          results.push({ command: 'tab', ok: true, tabs });
        } else if (command.action === 'new') {
          tabs = [...tabs, { tab: 't3' }];
          results.push({ command: 'tab', ok: true, tab: 't3' });
        } else {
          if (command.action === 'close') tabs = tabs.filter(entry => entry.tab !== command.tab);
          results.push({ command: String(command.command), ok: true });
        }
      }
      return json(res, observeResponse({
        next: `next-${batches.length}`, page: { tab }, results,
        state: results.every(result => result.ok) ? 'completed' : 'failed',
      }));
    },
  });
  t.after(() => steel.close());
  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl });
  assert.equal((await driver.observe()).screenshot?.mimeType, 'image/png');
  const modelAct = await driver.act([{ command: 'screenshot', format: 'jpeg', quality: 72 }]);
  assert.deepEqual(batches.at(-1)?.commands, [{ command: 'screenshot', format: 'png' }]);
  assert.equal(modelAct.observation.screenshot?.mimeType, 'image/png');
  const shot = { command: 'screenshot', format: 'jpeg', quality: 72 };
  const frame = await driver.captureLiveFrame();
  assert.deepEqual(batches.at(-1)?.commands, [{ ...shot, tab: 't1' }]);
  assert.deepEqual(frame?.screenshot, { mimeType: 'image/jpeg', base64: jpegFrame(), width: 1280, height: 632 });

  const before = batches.length;
  const [click, scroll, skippedMove] = await Promise.all([
    driver.executeUserControl({ action: 'click', x: 1, y: 0.5, button: 'right', clickCount: 2 }),
    driver.executeUserControl({ action: 'scroll', x: 0, y: 1, deltaX: -3, deltaY: 40 }),
    driver.executeUserControl({ action: 'move', x: 0, y: 0 }),
  ]);
  assert.equal(click.ok, true);
  assert.deepEqual(click.observation?.screenshot, frame?.screenshot);
  assert.equal(scroll.ok, true);
  assert.deepEqual(skippedMove, { ok: true, observation: frame });
  assert.deepEqual(batches.slice(before).map(batch => batch.commands), [
    [
      { command: 'mouse', action: 'move', x: 1279, y: 316, tab: 't1' },
      { command: 'mouse', action: 'click', x: 1279, y: 316, button: 'right', clicks: 2, tab: 't1' },
      { ...shot, tab: 't1' },
    ],
    [
      { command: 'mouse', action: 'wheel', x: 0, y: 631, deltaX: -3, deltaY: 40, tab: 't1' },
      { ...shot, tab: 't1' },
    ],
  ]);

  assert.equal((await driver.executeUserControl({ action: 'tab_switch', tab: 't2' })).observation?.tab, 't2');
  assert.deepEqual(batches.at(-2)?.commands, [{ ...shot, tab: 't2' }]);
  const beforeMove = batches.length;
  assert.deepEqual(await driver.executeUserControl({ action: 'move', x: 0.5, y: 0.5 }),
    { ok: true, observation: driver.lastObserved() });
  assert.deepEqual(batches.slice(beforeMove).map(batch => batch.commands), [
    [{ command: 'mouse', action: 'move', x: 640, y: 316, tab: 't2' }],
  ]);
  assert.equal((await driver.executeUserControl({ action: 'type', text: '测试' })).ok, true);
  assert.deepEqual(batches.at(-1)?.commands, [
    { command: 'type', target: { css: ':focus' }, text: '测试', tab: 't2' }, { ...shot, tab: 't2' },
  ]);
  await driver.executeUserControl({ action: 'dialog', dialog: 'd-1', decision: 'accept', text: '' });
  assert.deepEqual(batches.at(-1)?.commands, [
    { command: 'dialog', dialog: 'd-1', action: 'accept', text: '' }, { ...shot, tab: 't2' },
  ]);
  const failed = await driver.executeUserControl({ action: 'press', key: 'Test' });
  assert.equal(failed.ok, false);
  assert.equal(failed.error, '不支持的键');
  assert.equal(driver.lastObserved(), failed.observation);
  const movedAfterFailure = await driver.executeUserControl({ action: 'move', x: 0.5, y: 1 });
  assert.equal(movedAfterFailure.ok, true);
  assert.deepEqual(batches.at(-1)?.commands, [{ command: 'mouse', action: 'move', x: 640, y: 631, tab: 't2' }]);

  const opened = await driver.executeUserControl({ action: 'tab_new', url: 'https://example.com/' });
  assert.equal(opened.observation?.tab, 't3');
  assert.deepEqual(batches.at(-2)?.commands, [{ command: 'tab', action: 'new', url: 'https://example.com/' }]);
  assert.deepEqual(batches.at(-1)?.commands, [{ command: 'tab', action: 'list' }, { ...shot, tab: 't3' }]);
  const closed = await driver.executeUserControl({ action: 'tab_close', tab: 't3' });
  assert.equal(closed.observation?.tab, 't1');
  assert.deepEqual(closed.observation?.tabs, [{ tab: 't1' }, { tab: 't2' }]);
  assert.deepEqual(batches.at(-2)?.commands, [
    { command: 'tab', action: 'close', tab: 't3' }, { ...shot, tab: 't1' },
  ]);
  batches.slice(1).forEach((batch, index) => assert.equal(batch.after, `next-${index + 1}`));
  await driver.dispose();
});

test('实时轮询每五秒刷新标签页，并能读取三种 JPEG SOF 尺寸', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let tabLists = 0;
  let captures = 0;
  const steel = await mockSteel({
    commands: (_id, body, res) => {
      const [command] = body.commands as Record<string, unknown>[];
      if (command.action === 'list') {
        tabLists++;
        return json(res, observeResponse());
      }
      assert.equal(command.format, 'jpeg');
      assert.equal(command.quality, 72);
      return json(res, observeResponse({ results: [screenshotResult('jpeg', jpegFrame(0xc0 + captures++))] }));
    },
  });
  t.after(() => steel.close());
  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl });
  await driver.ensure();
  for (const [elapsed, expectedLists] of [[0, 1], [4999, 1], [1, 2]] as const) {
    now += elapsed;
    const frame = await driver.captureLiveFrame();
    assert.equal(tabLists, expectedLists);
    assert.equal(frame?.screenshot?.width, 1280);
    assert.equal(frame?.screenshot?.height, 632);
  }
  assert.equal(captures, 3);
  await driver.dispose();
});

test('轮询在用户操作等待前序轮询时立即返回缓存，鼠标移动也不排队', { timeout: 5000 }, async t => {
  const pollStarted = latch();
  const finishPoll = latch();
  const actions: string[] = [];
  const steel = await mockSteel({
    commands: (_id, body, res) => {
      const [command] = body.commands as Record<string, unknown>[];
      actions.push(String(command.command));
      if (command.command === 'screenshot') {
        pollStarted.resolve();
        void finishPoll.promise.then(() => json(res, observeResponse({ results: [screenshotResult('jpeg')] })));
        return true;
      }
      if (command.command === 'press') {
        return json(res, observeResponse({ results: [{ command: 'press', ok: true }, screenshotResult('jpeg')] }));
      }
      return json(res, observeResponse());
    },
  });
  t.after(() => steel.close());
  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl });
  const first = await driver.observe();
  const poll = driver.captureLiveFrame();
  await pollStarted.promise;
  const control = driver.executeUserControl({ action: 'press', key: 'Enter' });
  try {
    assert.equal(await driver.captureLiveFrame(), first);
    assert.deepEqual(await driver.executeUserControl({ action: 'move', x: 0, y: 0 }), { ok: true, observation: first });
    assert.deepEqual(actions, ['snapshot', 'tab', 'screenshot']);
  } finally {
    finishPoll.resolve();
  }
  await poll;
  assert.equal((await control).ok, true);
  assert.deepEqual(actions, ['snapshot', 'tab', 'screenshot', 'press']);
  await driver.dispose();
});

test('工作台 HTTP 租约、实时画面、历史 PNG 与接管等待状态端到端', { timeout: 10000 }, async t => {
  let sessionEnded = false;
  let title = 'Orbit Browser';
  const steel = await mockSteel({
    commands: (_id, body, res) => {
      if (sessionEnded) return json(res, { error: { code: 'session_ended', message: 'ended' } }, 410);
      const [command] = body.commands as Record<string, unknown>[];
      if (command.command === 'back') title = '用户接管后的页面';
      const response = observeResponse({ page: { tab: 't1', title, url: 'https://example.com/' } });
      if (command.command === 'back') {
        response.results = [{ command: 'back', ok: true }, screenshotResult('jpeg')];
      }
      if (command.command === 'screenshot') response.results = [screenshotResult(command.format)];
      return json(res, response);
    },
  });
  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl });
  let turn = 0;
  const model = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      turn++;
      const item = turn % 2 ? { type: 'function_call', id: `fc_${turn}`, call_id: `call_${turn}`,
        name: turn === 1 ? 'browser_observe' : 'browser_act', arguments: turn === 1 ? '{}' : '{"commands":[{"command":"back"}]}',
        status: 'completed' } : { type: 'message', id: `msg_${turn}`, role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: '结束', annotations: [] }] };
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.end([
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { id: `resp_${turn}`, status: 'completed', output: [item] } },
      ].map(value => `data: ${JSON.stringify(value)}\n\n`).join(''));
    });
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  const modelAddress = model.address();
  assert(modelAddress && typeof modelAddress !== 'string');
  const root = mkdtempSync(join(tmpdir(), 'orbit-control-http-'));
  const registry = new SessionRegistry({ root, model: 'gpt-6-luna', eventRetention: 100, observationRetention: 2,
    async prepareAgent(workspace, _signal, modelId, write, sessionManager, _serviceTier, gate) {
      assert.equal(gate, workspace.controlGate);
      const agent = await createOrbitSession({ apiKey: 'test', baseUrl: `http://127.0.0.1:${modelAddress.port}/v1`, modelId },
        createBrowserTools(driver, gate), { sessionManager, onDiagnostic: write });
      const phone = new PhoneRuntimeHandle({ phoneAddress: 'http://127.0.0.1:8765', phoneRequestTimeoutMs: 5000,
        identity: () => ({ generation: 0 }), ensureDevice: async () => { throw new Error('测试不连接手机'); } });
      const computer = new ComputerDriver({ gatewayUrl: 'http://127.0.0.1:8871' });
      return { session: agent.session, environments: { browser: driver, phone, computer,
        beginTask() {}, dispose: () => driver.dispose() },
      async dispose() { await driver.dispose(); await agent.dispose(); } };
    },
  });
  const id = registry.list()[0].id;
  const workspace = registry.get(id)!;
  const app = createWorkspaceServer(registry, { host: '127.0.0.1', port: 0, browserApplication: 'Chrome',
    phoneAddress: 'http://127.0.0.1:8765', phoneDevicePort: 8765, phoneRequestTimeoutMs: 5000,
    eventRetention: 100, observationRetention: 2, heartbeatMs: 1000, maxRequestBytes: 1000 });
  t.after(async () => {
    await app.close();
    await steel.close();
    model.closeAllConnections();
    await new Promise<void>(resolve => model.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const address = app.server.address();
  assert(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const conversation = `/api/conversations/${id}`;
  const get = (path: string, headers?: Record<string, string>) => fetch(base + conversation + path, { headers });
  const post = (path: string, body = {}, origin = base) => fetch(base + path, { method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', Origin: origin } });
  const contact = (env: 'browser' | 'phone', action: 'acquire' | 'release') =>
    post(`${conversation}/environments/${env}/control/${action}`);
  const when = (predicate: (event: WorkspaceEvent) => boolean) => new Promise<void>(resolve => {
    const unsubscribe = workspace.subscribe(event => {
      if (predicate(event)) { unsubscribe(); resolve(); }
    });
  });

  assert.equal((await get('/environments/control')).status, 200);
  assert.equal((await get('/browser/frame', { Origin: 'https://other.example' })).status, 403);
  assert.equal((await get('/browser/state', { 'Sec-Fetch-Site': 'same-site' })).status, 403);
  assert.deepEqual(await (await get('/browser/frame')).json(), { active: false, tabs: [] });
  const viewportPath = conversation + '/browser/viewport';
  const viewport = { width: 520, height: 800 };
  assert.equal((await post(viewportPath, viewport, 'https://other.example')).status, 403);
  assert.equal((await post(viewportPath, { ...viewport, extra: 1 })).status, 400);
  assert.deepEqual(await (await post(viewportPath, viewport)).json(), { active: false, tabs: [], viewport });
  assert.equal(steel.requests.length, 0);
  assert.equal((await contact('browser', 'acquire')).status, 409);
  assert.equal((await post(conversation + '/browser/control', { action: 'back' })).status, 409);
  assert.equal((await post('/api/phone/control', { action: 'key', key: 'BACK' })).status, 409);
  const phoneRequest = { conversationId: id, action: 'tap' };
  const rejectedPhone = await post('/api/phone/control', phoneRequest);
  assert.equal(rejectedPhone.status, 409);
  assert.deepEqual(await rejectedPhone.json(), { message: '请先点击「控制手机」获取控制权。' });
  assert.equal((await (await contact('phone', 'acquire')).json()).phone.owner, 'user');
  assert.equal((await post('/api/phone/control', { ...phoneRequest, conversationId: 'other' })).status, 409);
  assert.equal((await post('/api/phone/control', phoneRequest)).status, 400, '通过租约后验证动作');
  assert.equal((await (await contact('phone', 'release')).json()).phone.owner, 'agent');
  assert.equal((await post('/api/phone/control', phoneRequest)).status, 409);

  let done = when(event => event.event === 'workspace_state' && event.busy === false);
  assert.equal((await post(conversation + '/messages', { prompt: '观察' })).status, 202);
  await done;
  const stored = workspace.eventsAfter(0).find(event => event.event === 'tool_execution_end');
  assert.equal(stored?.tool, 'browser_observe');
  const observation = stored.observation as { id: string; kind: string };
  assert.equal(observation.kind, 'browser');
  const state = await (await get('/browser/state')).json();
  assert.equal(state.active, true);
  assert.equal(state.latestObservationId, observation.id);
  assert.equal(state.title, 'Orbit Browser');
  const frame = await (await get('/browser/frame')).json();
  assert.deepEqual(frame.image, { width: 1280, height: 632 });
  assert.deepEqual(frame.screenshot, { data: jpegFrame(), mimeType: 'image/jpeg' });
  const resized = await post(viewportPath, { width: 1280, height: 632 });
  assert.equal(resized.status, 200);
  assert.deepEqual((await resized.json()).image, frame.image);
  assert.deepEqual(JSON.parse(steel.requests.find(r => r.method === 'POST' && r.path === '/v1/sessions')!.body.toString()).dimensions,
    { width: 520, height: 888 });
  const imagePath = `/observations/${encodeURIComponent(observation.id)}/image`;
  const screenshot = await get(imagePath);
  assert.equal(screenshot.status, 200);
  assert.equal(screenshot.headers.get('Content-Type'), 'image/png');
  assert.equal(screenshot.headers.get('Cache-Control'), 'private, max-age=3600');
  assert.deepEqual(Buffer.from(await screenshot.arrayBuffer()), Buffer.from(PNG_1PX, 'base64'));
  assert.equal((await get('/observations/missing/image')).status, 404);

  const other = registry.create().workspace;
  const otherId = other.summary().id;
  const acquireOtherPhone = await post(`/api/conversations/${encodeURIComponent(otherId)}/environments/phone/control/acquire`);
  assert.equal(acquireOtherPhone.status, 200);
  // 物理手机跨会话独占：另一会话持有控制租约时，当前会话无法抢占控制权或使用手机。
  assert.equal((await contact('phone', 'acquire')).status, 409);
  const phoneBlocked = new AbortController();
  const waitingPhone = registry.runAgentExclusive(workspace.summary().id, 'phone', phoneBlocked.signal, async () => {
    assert.fail('人工接管期间禁止主会话访问手机');
  });
  phoneBlocked.abort(new Error('测试取消等待'));
  await assert.rejects(waitingPhone, /测试取消等待/);
  assert.equal((await post(`/api/conversations/${encodeURIComponent(otherId)}/environments/phone/control/release`)).status, 200);
  assert.equal((await contact('phone', 'acquire')).status, 200);
  const runningPhone = latch();
  const finishPhone = latch();
  const manual = registry.controlPhone(workspace, async () => { runningPhone.resolve(); await finishPhone.promise; });
  await runningPhone.promise;
  try {
    await assert.rejects(registry.controlPhone(other, async () => {}), /未获取手机控制权/);
    const releasing = registry.releaseEnvironmentControl(workspace.summary().id, 'phone');
    assert.equal(workspace.controlGate.owner('phone'), 'user');
    await assert.rejects(registry.controlPhone(workspace, async () => {}), /获取控制权/);
    finishPhone.resolve();
    assert.equal((await releasing)!.phone.owner, 'agent');
  } finally {
    finishPhone.resolve();
    await manual;
  }

  assert.equal((await post(conversation + '/browser/control', { action: 'back' })).status, 409);
  const acquired = await contact('browser', 'acquire');
  assert.equal(acquired.status, 200);
  assert((await acquired.json()).browser.acquiredAt);
  assert.equal((await post(conversation + '/browser/control', { action: 'scroll', x: 2, y: 0, deltaY: 1 })).status, 400);
  assert.equal((await post(conversation + '/browser/control', { action: 'move', x: 0.5, y: -1 })).status, 400);
  assert.equal((await (await post(conversation + '/browser/control', { action: 'move', x: 0.5, y: 1 })).json()).ok, true);
  const waiting = when(event => event.event === 'workspace_state' && event.status === 'waiting');
  done = when(event => event.event === 'workspace_state' && event.busy === false);
  assert.equal((await post(conversation + '/messages', { prompt: '后退' })).status, 202);
  await waiting;
  assert.deepEqual(workspace.state().waiting, { kind: 'takeover', environment: 'browser', reason: '用户正在控制浏览器' });
  assert.equal((await (await get('/environments/control')).json()).browser.pausedAgent, true);
  const controlled = await (await post(conversation + '/browser/control', { action: 'back' })).json();
  assert.equal(controlled.ok, true);
  assert.equal(controlled.frame.title, '用户接管后的页面');
  assert.equal((await (await contact('browser', 'release')).json()).browser.owner, 'agent');
  await done;
  const stale = workspace.eventsAfter(0).find(event => event.event === 'tool_execution_end' && event.tool === 'browser_act');
  assert.deepEqual(stale?.result, { kind: 'browser_tool_error', error: 'user_took_over' });
  assert.equal(workspace.state().status, 'completed');
  assert(workspace.eventsAfter(0).some(event => event.event === 'environment_control_changed' && event.pausedAgent));

  sessionEnded = true;
  const inactive = await (await get('/browser/frame')).json();
  assert.equal(inactive.active, false);
  assert.equal(inactive.latestObservationId, observation.id);
  assert.equal(inactive.title, 'Orbit Browser');
  assert.equal(steel.requests.filter(request => request.method === 'POST' && request.path === '/v1/sessions').length, 1);
});

test('建会话前自动释放残留 live 会话，并忽略 pastSessions 历史幽灵行', async t => {
  const sequence: string[] = [];
  let activeSessions = [
    { id: 'stale-live-1', status: 'live' },
    { id: 'ghost-live-old', status: 'live' },
  ];
  const steel = await mockSteel({
    sessions: () => activeSessions,
    release: (id, res) => {
      sequence.push(`release:${id}`);
      if (id === 'stale-live-1') activeSessions = [{ id: 'idle-clean', status: 'idle' }, { id: 'ghost-live-old', status: 'live' }];
      return json(res, { id, status: 'released' });
    },
    create: res => {
      sequence.push('create');
      return json(res, { id: 'fresh-session', status: 'live' });
    },
    commands: (_id, _body, res) => json(res, observeResponse()),
  });
  t.after(() => steel.close());

  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl });
  await driver.ensure();
  assert.deepEqual(sequence, ['release:stale-live-1', 'create'], '只释放 sessions[0] 的 live 会话后再创建');
  await driver.dispose();

  sequence.length = 0;
  const driver2 = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl });
  await driver2.ensure();
  assert.deepEqual(sequence, ['create'], 'sessions[0] 为 idle 时不再额外 release，忽略 pastSessions 的旧 live 行');
  await driver2.dispose();
});

test('多标签页：点击打开新页签立即自动切换激活，异步弹窗在轮询刷新时自动切入，observe 遇 tab_required 自动兜底', async t => {
  type Command = Record<string, unknown>;
  const batches: Command[][] = [];
  let tabs = [{ tab: 't1', url: 'https://baidu.com/', title: '百度' }];
  const steel = await mockSteel({
    commands: (_id, body, res) => {
      const commands = body.commands as Command[];
      batches.push(commands);
      const results: NonNullable<SteelCommandsResponse['results']> = [];
      let pageTab: string | undefined;
      for (const command of commands) {
        if (typeof command.tab === 'string') pageTab = command.tab;
        if (command.command === 'snapshot') {
          if (!command.tab && tabs.length > 1) {
            results.push({ command: 'snapshot', ok: false, error: { code: 'tab_required', message: '2 tabs are open.' } });
            break;
          }
          results.push({ command: 'snapshot', ok: true, snapshot: `- link "热搜" [ref=e1]` });
        } else if (command.command === 'screenshot') {
          results.push(screenshotResult(command.format));
        } else if (command.command === 'tab' && command.action === 'list') {
          results.push({ command: 'tab', ok: true, tabs });
        } else if (command.command === 'mouse' && command.action === 'click') {
          tabs = [...tabs, { tab: 't2', url: 'https://captcha.example/', title: '百度安全验证' }];
          results.push({ command: 'mouse', ok: true, opened: ['t2'] });
        } else {
          results.push({ command: String(command.command), ok: true });
        }
      }
      const meta = tabs.find(entry => entry.tab === pageTab);
      return json(res, observeResponse({
        results,
        page: pageTab ? { tab: pageTab, url: meta?.url, title: meta?.title } : null,
      }));
    },
  });
  t.after(() => steel.close());

  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl });
  await driver.observe();
  await driver.captureLiveFrame();

  // 1. 点击链接打开 t2：立即自动切换到 t2 并返回 t2 的截图和完整 tabs
  const clicked = await driver.executeUserControl({ action: 'click', x: 0.4, y: 0.3, button: 'left', clickCount: 1 });
  assert.equal(clicked.ok, true);
  assert.equal(clicked.observation?.tab, 't2');
  assert.equal(clicked.observation?.title, '百度安全验证');
  assert.deepEqual(clicked.observation?.tabs.map(entry => entry.tab), ['t1', 't2']);
  assert.deepEqual(batches.at(-1), [
    { command: 'tab', action: 'list' },
    { command: 'screenshot', format: 'jpeg', quality: 72, tab: 't2' },
  ]);

  // 2. 异步弹窗 t3 出现在 5 秒后的 tab list 刷新中：自动激活 t3
  let now = Date.now() + 6000;
  t.mock.method(Date, 'now', () => now);
  tabs = [...tabs, { tab: 't3', url: 'https://popup.example/', title: '新窗口' }];
  const polled = await driver.captureLiveFrame();
  assert.equal(polled?.tab, 't3');
  assert.equal(polled?.title, '新窗口');

  // 3. 当 selectedUserTab 尚未确定且多标签页触发 tab_required 时，observe 自动选中最新标签页重试
  (driver as unknown as { selectedUserTab?: string }).selectedUserTab = undefined;
  const observed = await driver.observe();
  assert.equal(observed.tab, 't3');
  assert.equal(observed.screenshot?.mimeType, 'image/png');
  assert.equal(observed.snapshotText, '- link "热搜" [ref=e1]');
  await driver.dispose();
});

test('实时拖动：drag_start（含平滑插值）/ drag_move / drag_end 完整下发，且异常中断后 releaseHeldInput 释放按住状态', async t => {
  type Command = Record<string, unknown>;
  const batches: Command[][] = [];
  const steel = await mockSteel({
    commands: (_id, body, res) => {
      const commands = body.commands as Command[];
      batches.push(commands);
      const results: NonNullable<SteelCommandsResponse['results']> = commands.map(command => {
        if (command.command === 'screenshot') return screenshotResult(command.format);
        if (command.command === 'tab' && command.action === 'list') return { command: 'tab', ok: true, tabs: [{ tab: 't1' }] };
        return { command: String(command.command), ok: true };
      });
      return json(res, observeResponse({ results, page: { tab: 't1', url: 'https://captcha.example/' } }));
    },
  });
  t.after(() => steel.close());

  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl });
  await driver.observe();
  await driver.captureLiveFrame();
  batches.length = 0;

  const shot = { command: 'screenshot', format: 'jpeg', quality: 72, tab: 't1' };
  const started = await driver.executeUserControl({ action: 'drag_start', x: 0.1, y: 0.5, toX: 0.3, toY: 0.5, button: 'left' });
  assert.equal(started.ok, true);
  assert.deepEqual(batches.at(-1), [
    { command: 'mouse', action: 'move', x: 128, y: 316, tab: 't1' },
    { command: 'mouse', action: 'down', x: 128, y: 316, button: 'left', tab: 't1' },
    { command: 'mouse', action: 'move', x: 213, y: 316, tab: 't1' },
    { command: 'mouse', action: 'move', x: 299, y: 316, tab: 't1' },
    { command: 'mouse', action: 'move', x: 384, y: 316, tab: 't1' },
    shot,
  ]);

  const moved = await driver.executeUserControl({ action: 'drag_move', x: 0.5, y: 0.5 });
  assert.equal(moved.ok, true);
  assert.deepEqual(batches.at(-1), [
    { command: 'mouse', action: 'move', x: 640, y: 316, tab: 't1' },
    shot,
  ]);

  const ended = await driver.executeUserControl({ action: 'drag_end', x: 0.6, y: 0.5, button: 'left' });
  assert.equal(ended.ok, true);
  assert.deepEqual(batches.at(-1), [
    { command: 'mouse', action: 'move', x: 768, y: 316, tab: 't1' },
    { command: 'mouse', action: 'up', x: 768, y: 316, button: 'left', tab: 't1' },
    shot,
  ]);

  // 正常 drag_end 后 releaseHeldInput 为零开销 no-op
  const countBefore = batches.length;
  await driver.releaseHeldInput();
  assert.equal(batches.length, countBefore);

  // 拖动中途未收到 drag_end：releaseHeldInput 主动发送 release 防止鼠标卡死
  await driver.executeUserControl({ action: 'drag_start', x: 0.2, y: 0.5, toX: 0.21, toY: 0.5, button: 'left' });
  await driver.releaseHeldInput();
  assert.deepEqual(batches.at(-1), [{ command: 'release', tab: 't1' }]);
  await driver.dispose();
});

test('resize remembers lazy dimensions, calibrates chrome from JPEG, skips near match and clears ended session', async t => {
  let ended = false;
  const steel = await mockSteel({ commands: (_id, body, res) => {
    if (ended) return json(res, { error: { code: 'session_ended', message: 'ended' } }, 410);
    const [command] = body.commands as Record<string, unknown>[];
    assert.equal(command.format, 'jpeg');
    return json(res, observeResponse({ results: [screenshotResult('jpeg')] }));
  } });
  t.after(steel.close);
  const bounds: { width: number; height: number }[] = [];
  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl,
    async resizeWindow(url, token, size) {
      assert.equal(url, 'ws://steel.test/');
      assert.equal(token, driverOptions.token);
      bounds.push(size);
    } });
  assert.equal(await driver.resizeViewport(390, 844), undefined);
  assert.equal(steel.requests.length, 0);
  await driver.ensure();
  assert.deepEqual(JSON.parse(steel.requests.at(-1)!.body.toString()).dimensions, { width: 390, height: 932 });
  const frame = await driver.resizeViewport(1280, 640);
  assert.equal(frame?.screenshot?.mimeType, 'image/jpeg');
  assert.deepEqual(bounds, [{ width: 1280, height: 728 }]);
  const count = steel.requests.length;
  assert.equal(await driver.resizeViewport(1276, 636), frame);
  assert.equal(steel.requests.length, count);
  ended = true;
  assert.equal(await driver.resizeViewport(520, 800), undefined);
  assert.deepEqual(bounds[1], { width: 520, height: 896 });
  assert.equal(driver.hasActiveSession(), false);
  await driver.ensure();
  assert.deepEqual(JSON.parse(steel.requests.at(-1)!.body.toString()).dimensions, bounds[1]);
  await driver.dispose();
});

test('drawer changes during Steel session creation apply before the first operation', async t => {
  let accept!: (response: ServerResponse) => void;
  const received = new Promise<ServerResponse>(resolve => { accept = resolve; });
  const steel = await mockSteel({ create: accept });
  t.after(steel.close);
  const bounds: { width: number; height: number }[] = [];
  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl,
    async resizeWindow(url, _token, size) {
      assert.equal(url, steel.baseUrl.replace('http:', 'ws:'));
      bounds.push(size);
    } });
  const pending = driver.ensure();
  const response = await received;
  assert.equal(await driver.resizeViewport(410, 720), undefined);
  json(response, { id: 'creating' });
  await pending;
  assert.deepEqual(bounds, [{ width: 410, height: 808 }]);
  await driver.dispose();
});

test('Steel 保护持有中的浏览器，空闲交接后旧驱动无法调整新窗口', async t => {
  let activeId = '';
  const resizedBy: string[] = [];
  let heldByA = true;
  const steel = await mockSteel({
    sessions: () => (activeId ? [{ id: activeId, status: 'live' }] : []),
    create: res => {
      activeId = nextSessionId();
      return json(res, { id: activeId, status: 'live', websocketUrl: 'ws://steel.test/' });
    },
    release: (id, res) => {
      if (activeId === id) activeId = '';
      return json(res, { id, status: 'released' });
    },
    commands: (id, _body, res) => {
      if (id !== activeId) return json(res, { error: { code: 'session_ended', message: 'ended' } }, 410);
      return json(res, observeResponse({ results: [screenshotResult('jpeg')] }));
    },
  });
  t.after(steel.close);

  const driverA = new BrowserDriver({
    ...driverOptions, baseUrl: steel.baseUrl, holdSession: () => heldByA,
    async resizeWindow(_url, _token, size) { resizedBy.push('A'); return size; },
  });
  const driverB = new BrowserDriver({
    ...driverOptions, baseUrl: steel.baseUrl,
    async resizeWindow(_url, _token, size) { resizedBy.push('B'); return size; },
  });

  const sessionA = await driverA.ensure();
  await assert.rejects(driverB.ensure(), /浏览器正在由另一个任务/);
  assert.equal(activeId, sessionA);
  heldByA = false;
  assert.notEqual(await driverB.ensure(), sessionA);
  // 交接后的旧驱动不能触碰 B 的当前窗口。
  assert.equal(await driverA.resizeViewport(390, 700), undefined);
  assert.equal(driverA.hasActiveSession(), false);
  assert.deepEqual(resizedBy, []);
  await driverB.dispose();
});

test('P1-2 & P1-3 视口版本守卫：尺寸变更后拒绝过期像素坐标（Agent 与用户），ref 动作不受阻', async t => {
  const executed: Record<string, unknown>[][] = [];
  const steel = await mockSteel({
    commands: (_id, body, res) => {
      const commands = body.commands as Record<string, unknown>[];
      executed.push(commands);
      const results = commands.map(command => {
        if (command.command === 'screenshot') return screenshotResult(command.format);
        if (command.command === 'tab' && command.action === 'list') return { command: 'tab', ok: true, tabs: [{ tab: 't1' }] };
        if (command.command === 'snapshot') return { command: 'snapshot', ok: true, snapshot: '- button "Go" [ref=e1]' };
        return { command: String(command.command), ok: true };
      });
      return json(res, observeResponse({ results, page: { tab: 't1', url: 'https://example.com/' } }));
    },
  });
  t.after(steel.close);

  const driver = new BrowserDriver({
    ...driverOptions, baseUrl: steel.baseUrl,
    async resizeWindow(_url, _token, size) { return size; },
  });
  const actTool = createBrowserTools(driver).find(tool => tool.name === 'browser_act')!;
  await driver.observe();
  const revBefore = driver.currentViewportRevision;

  // 观察模式下用户拖动抽屉改变了视口尺寸
  await driver.resizeViewport(390, 700);
  const revAfter = driver.currentViewportRevision;
  assert.ok(revAfter > revBefore);

  // 1. Agent 使用旧截图的像素坐标发 mouse click -> 被拦并返回 viewport_changed
  const countBefore = executed.length;
  const staleAct = await actTool.execute('c1', { commands: [{ command: 'mouse', action: 'click', x: 600, y: 400 }] }, undefined, undefined, {} as never);
  assert.equal(staleAct.isError, true);
  assert.deepEqual((staleAct.details as { summary: unknown }).summary, { kind: 'browser_tool_error', error: 'viewport_changed' });
  assert.equal(executed.length, countBefore, '过期坐标命令不得发往 Steel');

  // 2. Agent 使用 ref 动作不受视口变更阻挡
  const refAct = await actTool.execute('c2', { commands: [{ command: 'click', target: 'e1' }] }, undefined, undefined, {} as never);
  assert.notEqual(refAct.isError, true);

  // 3. 用户提交带有过期 viewportRevision 的点击 -> 被拦并返回最新观察
  const staleUser = await driver.executeUserControl({ action: 'click', x: 0.5, y: 0.5, viewportRevision: revBefore });
  assert.equal(staleUser.ok, false);
  assert.match(staleUser.error ?? '', /页面尺寸已更新/);

  // 4. 用户提交匹配最新 viewportRevision 的点击 -> 正常执行
  const freshUser = await driver.executeUserControl({ action: 'click', x: 0.5, y: 0.5, viewportRevision: revAfter });
  assert.equal(freshUser.ok, true);
  await driver.dispose();
});

test('browser_act eval：小结果内联，超长结果自动落盘沙盒并优雅降级', async t => {
  const bigLinks = Array.from({ length: 80 }, (_, i) => ({ text: `论文目录 ${i}`, href: `https://example.com/download?id=${i.toString().padStart(32, '0')}` }));
  const bigText = 'A'.repeat(4500);
  const responses: unknown[] = [
    [{ text: 'short', href: 'https://example.com/a.pdf' }],
    bigLinks,
    bigText,
    bigLinks,
  ];
  let callIndex = 0;
  const steel = await mockSteel({
    commands: (_id, body, res) => {
      const commands = body.commands as Record<string, unknown>[];
      if (commands[0].command === 'snapshot' || commands[0].command === 'tab') {
        return json(res, observeResponse({
          results: [{ command: String(commands[0].command), ok: true, snapshot: '交互快照', tabs: [{ tab: 't1' }] }],
        }));
      }
      const results = commands.map(cmd => ({
        command: String(cmd.command),
        ok: true,
        value: responses[callIndex++],
      }));
      return json(res, observeResponse({ results, page: { tab: 't1', url: 'https://example.com/' } }));
    },
  });
  t.after(steel.close);

  const spilled: { content: string; ext: 'json' | 'txt' }[] = [];
  let failSpill = false;
  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl });
  const actTool = createBrowserTools(driver, undefined, {
    async spillEvalValue(content, ext) {
      if (failSpill) throw new Error('gateway offline');
      spilled.push({ content, ext });
      return `/workspace/.browser-eval/eval-${spilled.length}.${ext}`;
    },
  }).find(tool => tool.name === 'browser_act')!;

  const textOf = (res: { content: { type: string; text?: string }[] }) => res.content.find(part => part.type === 'text')?.text ?? '';

  // 1. 小结果完整内联，不落盘
  const small = await actTool.execute('e1', { commands: [{ command: 'eval', script: '1' }] }, undefined, undefined, {} as never);
  assert.equal(spilled.length, 0);
  assert.match(textOf(small), /https:\/\/example\.com\/a\.pdf/);

  // 2. 超长数组自动格式化为 .json 落盘，返回预览、总项数与沙盒路径
  const largeArr = await actTool.execute('e2', { commands: [{ command: 'eval', script: '2' }] }, undefined, undefined, {} as never);
  assert.equal(spilled.length, 1);
  assert.equal(spilled[0].ext, 'json');
  assert.deepEqual(JSON.parse(spilled[0].content), bigLinks);
  assert.match(textOf(largeArr), /数组共 80 项/);
  assert.match(textOf(largeArr), /\/workspace\/\.browser-eval\/eval-1\.json/);
  assert.match(textOf(largeArr), /computer_read/);

  // 3. 超长纯字符串按 .txt 原样落盘
  const largeStr = await actTool.execute('e3', { commands: [{ command: 'eval', script: '3' }] }, undefined, undefined, {} as never);
  assert.equal(spilled.length, 2);
  assert.equal(spilled[1].ext, 'txt');
  assert.equal(spilled[1].content, bigText);
  assert.match(textOf(largeStr), /\/workspace\/\.browser-eval\/eval-2\.txt/);

  // 4. 沙盒不可用时降级提示，不拦截 browser_act
  failSpill = true;
  const degraded = await actTool.execute('e4', { commands: [{ command: 'eval', script: '4' }] }, undefined, undefined, {} as never);
  assert.notEqual(degraded.isError, true);
  assert.match(textOf(degraded), /沙盒落盘失败：gateway offline/);
  await driver.dispose();
});

test('browser_act：遮挡错误与新标签跳过下载给出恢复指引，无图导航补拍 UI 预览图不增模型图片', async t => {
  let step = 0;
  const steel = await mockSteel({
    commands: (_id, body, res) => {
      const [command] = body.commands as Record<string, unknown>[];
      if (command.command === 'snapshot') return json(res, observeResponse({
        results: [{ command: 'snapshot', ok: true, snapshot: '交互快照' }],
      }));
      if (command.command === 'tab') return json(res, observeResponse({
        results: [{ command: 'tab', ok: true, tabs: [{ tab: 't1' }, { tab: 't2' }] }],
      }));
      step += 1;
      if (step === 1) {
        return json(res, observeResponse({
          results: [{ command: 'navigate', ok: true, effect: 'applied' }],
          page: { tab: 't1', url: 'https://www.ccf.org.cn/Academic_Evaluation/By_category/' },
        }));
      }
      if (step === 2) {
        return json(res, observeResponse({
          results: [{ command: 'click', ok: false, error: { code: 'not_actionable', message: 'Ref e1 is covered by <div class="fd-top"> at its click point.' } }],
          page: { tab: 't1', url: 'https://www.ccf.org.cn/Academic_Evaluation/By_category/' },
        }));
      }
      return json(res, observeResponse({
        results: [{ command: 'eval', ok: true, value: 'https://example.com/a.pdf', opened: ['t2'] }],
        page: { tab: 't1', url: 'https://www.ccf.org.cn/Academic_Evaluation/By_category/' },
      }));
    },
  });
  t.after(steel.close);

  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl });
  const previewShot = { base64: Buffer.from('jpg').toString('base64'), mimeType: 'image/jpeg' as const, width: 1280, height: 720 };
  const actTool = createBrowserTools(driver, undefined, {
    capturePreview: async () => previewShot,
  }).find(tool => tool.name === 'browser_act')!;
  const textOf = (res: { content: { type: string; text?: string }[] }) => res.content.find(part => part.type === 'text')?.text ?? '';

  // 1. navigate 后静默补拍 previewScreenshot 存入 details，但 content 不含 image
  const nav = await actTool.execute('n1', { commands: [{ command: 'navigate', url: 'https://www.ccf.org.cn/Academic_Evaluation/By_category/' }] }, undefined, undefined, {} as never);
  assert.equal(nav.content.filter(part => part.type === 'image').length, 0);
  assert.deepEqual((nav.details as { previewScreenshot?: unknown }).previewScreenshot, previewShot);

  // 2. click 被顶部栏遮挡时给出明确恢复指引
  const covered = await actTool.execute('n2', { commands: [{ command: 'click', target: 'e1' }, { command: 'wait', download: true, timeoutSeconds: 5 }] }, undefined, undefined, {} as never);
  assert.equal(covered.isError, true);
  assert.match(textOf(covered), /元素被顶部吸顶栏或浮层遮挡/);
  assert.match(textOf(covered), /target="_blank"/);

  // 3. eval 打开新标签页导致后续 wait(download) 被跳过时给出明确指引
  const opened = await actTool.execute('n3', { commands: [{ command: 'eval', script: 'click()' }, { command: 'wait', download: true, timeoutSeconds: 5 }] }, undefined, undefined, {} as never);
  assert.match(textOf(opened), /前序命令打开了新标签页，后续 wait\(download\) 未执行/);
  await driver.dispose();
});

test('browser_act 在接管 gate 和 Steel 请求前拒绝非法批次，保留上一帧观察', { timeout: 5000 }, async t => {
  const steel = await mockSteel();
  t.after(steel.close);
  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl });
  const gate = new EnvironmentControlGate();
  t.after(() => gate.dispose());
  await gate.acquire('browser');
  const [, actTool] = createBrowserTools(driver, gate);
  const commands = [
    { command: 'navigate', url: 'https://example.com/' },
    { command: 'wait', tab: 't289', seconds: 2, download: true },
  ];
  const result = await actTool.execute('bad-wait', { commands }, undefined, undefined, {} as never);
  assert.equal(result.isError, true);
  assert.deepEqual(result.details, { summary: { kind: 'browser_tool_error', error: 'invalid_request' } });
  const text = result.content.find(part => part.type === 'text')?.text ?? '';
  assert.match(text, /^invalid_request: commands\[1\]\nseconds 不能与 download 一起使用/);
  assert.match(text, /"tab": "t289"/);
  assert.match(text, /"timeoutSeconds": 2/);
  const aliasArgs = validateToolArguments(actTool as never, {
    id: 'old-timeout', name: 'browser_act', type: 'toolCall',
    arguments: { commands: [{ command: 'wait', download: true, timeout: 5000 }] },
  });
  const aliasError = await actTool.execute('old-timeout', aliasArgs, undefined, undefined, {} as never);
  assert.equal(aliasError.isError, true);
  assert.deepEqual(aliasError.details, result.details);
  assert.match(aliasError.content.find(part => part.type === 'text')?.text ?? '', /"timeoutSeconds": 5/);
  assert.equal(gate.snapshot().browser.pausedAgent, false);
  assert.deepEqual(steel.requests, []);
  assert.equal(driver.hasActiveSession(), false);
});

test('browser_act 将秒转换为 Steel 毫秒，422 只附出错命令的模型字段', async t => {
  const received: Record<string, unknown>[][] = [];
  const steel = await mockSteel({
    commands: (_id, body, res) => {
      const cmds = body.commands as Record<string, unknown>[];
      received.push(cmds);
      if (received.length === 1) {
        return json(res, observeResponse({
          results: cmds.map(cmd => ({ command: String(cmd.command), ok: true })),
        }));
      }
      return json(res, { error: { code: 'invalid_request', message: 'commands.1: ms maximum 30000, timeout maximum 50000' } }, 422);
    },
  });
  t.after(steel.close);
  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl });
  const [, actTool] = createBrowserTools(driver);
  const run = (commands: Record<string, unknown>[]) =>
    actTool.execute('act', { commands, observe: 'none' }, undefined, undefined, {} as never);

  const waited = await run([
    { command: 'wait', seconds: 1.5 },
    { command: 'wait', target: 'e1', state: 'visible', timeoutSeconds: 12 },
    { command: 'eval', script: 'document.title', timeoutSeconds: 5 },
  ]);
  assert.notEqual(waited.isError, true);
  assert.deepEqual(received[0], [
    { command: 'wait', ms: 1500 },
    { command: 'wait', target: 'e1', state: 'visible', timeout: 12000 },
    { command: 'eval', script: 'document.title', timeout: 5000 },
  ]);

  const rejected = await run([{ command: 'snapshot' }, { command: 'wait', seconds: 0.1 }]);
  assert.equal(received.length, 2);
  assert.equal(rejected.isError, true);
  assert.deepEqual(rejected.details, { summary: { kind: 'browser_tool_error', error: 'invalid_request' } });
  const text = rejected.content.find(part => part.type === 'text')?.text ?? '';
  assert.match(text, /commands.1: seconds maximum 30s, timeoutSeconds maximum 50s/);
  assert.match(text, /wait 合法字段/);
  assert.doesNotMatch(text, /snapshot 合法字段|\b(?:ms|timeout|30000|50000)\b/);
  await driver.dispose();
});

test('Commands 返回 state: "running" 时持续轮询至终态，完成下载取件并沿用终态 next', async t => {
  const payload = Buffer.from('polled-pdf');
  const seenAfter: (string | undefined)[] = [];
  let polls = 0;
  const steel = await mockSteel({
    commands: (_id, body, res) => {
      seenAfter.push(body.after as string | undefined);
      if (seenAfter.length === 1) {
        return json(res, { id: 'exec-run-1', state: 'running', results: [], execution: { id: 'exec-run-1', state: 'running' } });
      }
      return json(res, observeResponse({ next: 'op_done_2', results: [{ command: 'snapshot', ok: true, snapshot: '' }] }));
    },
    execution: (_id, execId, res) => {
      assert.equal(execId, 'exec-run-1');
      polls += 1;
      if (polls === 1) {
        return json(res, { id: execId, state: 'running', results: [] });
      }
      return json(res, observeResponse({
        id: execId,
        state: 'completed',
        next: 'op_after_poll',
        epoch: 5,
        results: [
          { command: 'eval', ok: true, value: 'clicked' },
          { command: 'wait', ok: true, waited: 'download', file: '/files/polled.pdf', bytes: payload.length },
        ],
      }));
    },
    files: (method, _id, rest, res) => {
      if (method === 'GET' && rest === '') return json(res, { data: [{ path: '/files/polled.pdf', size: payload.length }] });
      if (method === 'GET' && rest === '/polled.pdf') { res.writeHead(200); res.end(payload); return true; }
      return false;
    },
  });
  t.after(steel.close);
  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl, stagingDir: staging(t) });
  const result = await driver.act([
    { command: 'eval', script: 'click()' },
    { command: 'wait', download: true, timeoutSeconds: 40 },
  ]);
  assert.equal(polls, 2);
  assert.equal(result.state, 'completed');
  assert.equal(result.outcomes.length, 2);
  assert.equal(result.outcomes[1].file, '/files/polled.pdf');
  assert.equal(driver.sessionDownloads()[0]?.file, 'polled.pdf');
  await driver.act([{ command: 'snapshot' }]);
  assert.deepEqual(seenAfter, [undefined, 'op_after_poll']);
  await driver.dispose();
});

test('Commands 返回 state: "timeout" 与 stopped 时标记 isError 并发出下载超时/新标签提示', async t => {
  let step = 0;
  const steel = await mockSteel({
    commands: (_id, _body, res) => {
      step += 1;
      if (step === 1) {
        return json(res, observeResponse({
          state: 'timeout',
          stopped: { code: 'timeout', message: 'Download wait timed out' },
          ran: 1,
          results: [{ command: 'eval', ok: true, value: 'clicked' }],
        }));
      }
      return json(res, observeResponse({
        state: 'timeout',
        stopped: { code: 'timeout', message: 'Download wait timed out' },
        ran: 1,
        results: [{ command: 'click', ok: true, opened: ['t2'] }],
      }));
    },
  });
  t.after(steel.close);
  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl });
  const [, actTool] = createBrowserTools(driver);
  const textOf = (res: { content: { type: string; text?: string }[] }) => res.content.find(part => part.type === 'text')?.text ?? '';

  const directTimeout = await actTool.execute('t1', {
    commands: [{ command: 'eval', script: 'click()' }, { command: 'wait', download: true, timeoutSeconds: 40 }],
  }, undefined, undefined, {} as never);
  assert.equal(directTimeout.isError, true);
  assert.equal((directTimeout.details as any).summary.state, 'timeout');
  assert.deepEqual((directTimeout.details as any).summary.stopped, { code: 'timeout', message: 'Download wait timed out' });
  const directText = textOf(directTimeout);
  assert.match(directText, /批次提前终止（timeout — Download wait timed out），命令 2（wait）未完成/);
  assert.match(directText, /下载等待超时/);
  assert.doesNotMatch(directText, /第 1 条命令后中止/);

  const openedTimeout = await actTool.execute('t2', {
    commands: [{ command: 'click', target: 'e1' }, { command: 'wait', download: true, timeoutSeconds: 40 }, { command: 'snapshot' }],
  }, undefined, undefined, {} as never);
  assert.equal(openedTimeout.isError, true);
  const openedText = textOf(openedTimeout);
  assert.match(openedText, /后续 1 条命令未执行/);
  assert.match(openedText, /打开了新标签页.*target="_blank".*browser_observe/);
  await driver.dispose();
});

test('running 轮询期间外部 abort 或超限自动调用 /cancel', async t => {
  const cancelled: string[] = [];
  const pollStarted = latch();
  const steel = await mockSteel({
    commands: (_id, body, res) => {
      const cmd = (body.commands as Record<string, unknown>[])[0];
      const execId = cmd.command === 'reload' ? 'exec-abort' : 'exec-stuck';
      return json(res, { id: execId, state: 'running', results: [] });
    },
    execution: (_id, execId, res) => {
      if (execId === 'exec-abort') {
        pollStarted.resolve();
        // 保持挂起，等待外部 controller.abort()
        return true;
      }
      return json(res, { id: execId, state: 'running', results: [] });
    },
    cancel: (_id, execId, res) => {
      cancelled.push(execId);
      return json(res, { id: execId, state: 'cancelled' });
    },
  });
  t.after(steel.close);

  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl, executionTimeoutMs: 5000 });
  const controller = new AbortController();
  const abortedRun = driver.act([{ command: 'reload' }], controller.signal);
  await pollStarted.promise;
  controller.abort();
  await assert.rejects(() => abortedRun, (error: Error) => error.name === 'AbortError');
  assert.deepEqual(cancelled, ['exec-abort']);

  const [, actTool] = createBrowserTools(driver);
  const stuck = await actTool.execute('stuck', { commands: [{ command: 'snapshot' }] }, undefined, undefined, {} as never);
  assert.equal(stuck.isError, true);
  assert.equal((stuck.details as any).summary.kind, 'browser_act');
  assert.match(stuck.content.find(part => part.type === 'text')?.text ?? '', /长时间处于 running 状态/);
  assert.deepEqual(cancelled, ['exec-abort', 'exec-stuck']);
  await driver.dispose();
});

test('browser_act 端到端：timeoutSeconds: 60 经 validateToolArguments 放行并由 codec 返回修复 JSON（无 Received arguments）', async t => {
  const steel = await mockSteel();
  t.after(steel.close);
  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl });
  const [, actTool] = createBrowserTools(driver);
  const validated = validateToolArguments(actTool as never, {
    id: 'call-timeout-60',
    name: 'browser_act',
    type: 'toolCall',
    arguments: {
      commands: [
        { command: 'eval', script: 'document.title', tab: 't294' },
        { command: 'wait', download: true, timeoutSeconds: 60, tab: 't294' },
      ],
    },
  });
  const result = await actTool.execute('call-timeout-60', validated, undefined, undefined, {} as never);
  assert.equal(result.isError, true);
  const text = result.content.find(part => part.type === 'text')?.text ?? '';
  assert.match(text, /invalid_request: commands\[1\]/);
  assert.match(text, /timeoutSeconds 超出范围.*0\.1–50 秒/);
  assert.match(text, /"timeoutSeconds": 50/);
  assert.doesNotMatch(text, /Received arguments:/);
  assert.deepEqual(steel.requests, []);
});

test('browser_act 默认在批后补轻量快照，按最近新标签定位并仅截断自动快照', async t => {
  const batches: { commands: Record<string, unknown>[]; after?: string }[] = [];
  const longSnapshot = 'X'.repeat(1100);
  const steel = await mockSteel({
    commands: (_id, body, res) => {
      const commands = body.commands as Record<string, unknown>[];
      batches.push({ commands, after: body.after as string | undefined });
      const results = commands.map(command => {
        if (command.command === 'click') return { command: 'click', ok: true, opened: ['t2', 't3'] };
        if (command.command === 'tab') return { command: 'tab', ok: true, tabs: [{ tab: 't1' }, { tab: 't3' }] };
        return { command: 'snapshot', ok: true, snapshot: longSnapshot };
      });
      return json(res, observeResponse({
        results, next: `op_${batches.length}`,
        page: { tab: commands[0].tab as string ?? 't1', url: 'https://example.com' },
      }));
    },
  });
  t.after(steel.close);
  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl, maxCommandsPerBatch: 1, autoSnapshotMaxChars: 1000 });
  const result = await driver.act([{ command: 'click', target: 'e1' }]);
  assert.equal(result.outcomes.length, 1);
  assert.deepEqual(result.observe, { applied: 'snapshot', targetTab: 't3', truncated: true });
  assert.deepEqual(batches[1], {
    commands: [{ command: 'snapshot', interactive: true, compact: true, tab: 't3' }], after: 'op_1',
  });
  assert.equal(result.observation.tab, 't3');
  assert.deepEqual(result.observation.tabs.map(tab => tab.tab), ['t1', 't3']);
  assert.equal(result.observation.snapshotText,
    `${'X'.repeat(1000)}\n…（轻量快照已截断，原长 1100 字符；如需精查请用 snapshot(depth) 或 eval）`);
  assert.equal(driver.lastObserved(), result.observation);
  const explicit = await driver.act([{ command: 'snapshot', depth: 2, tab: 't3' }], undefined, { observe: 'snapshot' });
  assert.deepEqual(explicit.observe, { requested: 'snapshot', applied: 'explicit' });
  assert.equal(explicit.observation.snapshotText, longSnapshot);
  assert.equal(batches.length, 4);
  await driver.dispose();
});

test('browser_act both 按批尾最新帧补齐；补采失败留存回执、结果与已采集部分', async t => {
  const batches: Record<string, unknown>[][] = [];
  const steel = await mockSteel({
    commands: (_id, body, res) => {
      const commands = body.commands as Record<string, unknown>[];
      batches.push(commands);
      const results = commands.map(command => {
        if (command.command === 'snapshot') return { command: 'snapshot', ok: true, snapshot: command.compact ? '轻量快照' : '显式快照' };
        if (command.command === 'screenshot') return command.tab === 't1'
          ? { command: 'screenshot', ok: false, error: { code: 'capture_failed', message: 'no image' } }
          : { command: 'screenshot', ok: true, data: PNG_1PX };
        if (command.command === 'tab') return { command: 'tab', ok: true, tabs: [{ tab: 't1' }] };
        return { command: command.command as string, ok: true };
      });
      return json(res, observeResponse({ results, page: { tab: 't1', url: 'https://example.com' } }));
    },
  });
  t.after(steel.close);
  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl });
  const [, actTool] = createBrowserTools(driver);
  const partial = await actTool.execute('partial', { commands: [{ command: 'snapshot' }, { command: 'reload' }], observe: 'both' },
    undefined, undefined, {} as never);
  assert.notEqual(partial.isError, true);
  assert.deepEqual(batches[1], [
    { command: 'snapshot', interactive: true, compact: true, tab: 't1' },
    { command: 'screenshot', format: 'png', tab: 't1' },
  ]);
  assert.deepEqual((partial.details as { summary: { observe: unknown } }).summary.observe,
    { requested: 'both', applied: 'snapshot', targetTab: 't1', error: 'capture_failed — no image' });
  const [receipt, observation] = partial.content;
  assert(receipt.type === 'text' && observation.type === 'text');
  assert.match(receipt.text, /reload: ok.*\n后观察补采失败：capture_failed/);
  assert.match(observation.text, /轻量快照/);

  const explicit = await driver.act([{ command: 'reload' }, { command: 'snapshot' }, { command: 'screenshot' }],
    undefined, { observe: 'both' });
  assert.deepEqual(explicit.observe, { requested: 'both', applied: 'explicit' });
  assert.equal(explicit.observation.screenshot?.base64, PNG_1PX);
  assert.equal(batches.length, 4);

  const screenshot = await driver.act([{ command: 'screenshot' }], undefined, { observe: 'both' });
  assert.deepEqual(batches[5], [{ command: 'snapshot', interactive: true, compact: true, tab: 't1' }]);
  assert.deepEqual(screenshot.observe, { requested: 'both', applied: 'both', targetTab: 't1' });
  assert.equal(screenshot.observation.screenshot?.base64, PNG_1PX);
  await driver.dispose();
});

test('browser_act 跳过禁用、失败首动作、稳定只读批次与对话框；纪元前进时补采', async t => {
  const batches: Record<string, unknown>[][] = [];
  let epoch = 1;
  let dialog = false;
  let url = 'https://example.com';
  const steel = await mockSteel({
    commands: (_id, body, res) => {
      const commands = body.commands as Record<string, unknown>[];
      batches.push(commands);
      const results = commands.map(command => command.command === 'click'
        ? { command: 'click', ok: false, error: { code: 'stale_ref', message: 'stale' } }
        : { command: command.command as string, ok: true, snapshot: '新页面',
          tabs: [{ tab: 't1' }] });
      return json(res, observeResponse({ results, epoch, page: { tab: 't1', url },
        ...(dialog && { dialog: { id: 'd-1', type: 'alert', message: 'paused' } }) }));
    },
  });
  t.after(steel.close);
  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl });
  const read = [{ command: 'get', what: 'title' }];
  const none = await driver.act([{ command: 'reload' }], undefined, { observe: 'none' });
  assert.deepEqual(none.observe, { requested: 'none', applied: 'none' });
  assert.equal((await driver.act(read)).observe?.applied, 'none');
  assert.equal((await driver.act([{ command: 'click', target: 'e1' }])).observe?.applied, 'none');
  dialog = true;
  assert.equal((await driver.act([{ command: 'reload' }], undefined, { observe: 'both' })).observe?.applied, 'none');
  dialog = false;
  url = 'about:blank';
  assert.equal((await driver.act([{ command: 'reload' }], undefined, { observe: 'snapshot' })).observe?.applied, 'none');
  assert.equal(batches.length, 5);
  url = 'https://example.com';
  epoch++;
  assert.equal((await driver.act(read)).observe?.applied, 'snapshot');
  assert.equal(batches[6][0].command, 'snapshot');
  await driver.dispose();
});

test('execution 轮询期间遇到 410 清绑定并保留部分结果，且不重放整批命令', async t => {
  let commandPosts = 0;
  let sessionCount = 0;
  const steel = await mockSteel({
    create: res => { sessionCount += 1; json(res, { id: `s-${sessionCount}`, status: 'idle' }); },
    commands: (_id, body, res) => {
      commandPosts += 1;
      const commands = body.commands as { command: string }[];
      if (commands[0]?.command === 'click') {
        return json(res, observeResponse({
          id: 'exec-poll-410',
          state: 'running',
          ran: 1,
          epoch: 2,
          results: [{ command: 'click', ok: true }],
          execution: { id: 'exec-poll-410', state: 'running', ran: 1 },
        }));
      }
      return json(res, observeResponse({
        results: commands.map(c => c.command === 'screenshot'
          ? { command: 'screenshot', ok: true, format: 'png', data: PNG_1PX }
          : c.command === 'tab'
            ? { command: 'tab', ok: true, tabs: [{ tab: 't1', url: 'https://example.com' }] }
            : { command: 'snapshot', ok: true, snapshot: '新会话快照' }),
      }));
    },
    execution: (_sid, execId, res) => {
      assert.equal(execId, 'exec-poll-410');
      return json(res, { error: { code: 'session_ended', message: 'gone' } }, 410);
    },
  });
  t.after(steel.close);
  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl });
  const result = await driver.act([
    { command: 'click', target: 'e1' },
    { command: 'fill', target: 'e2', text: 'hi' },
  ]);
  assert.equal(commandPosts, 1, 'poll 410 不重放已提交的批');
  assert.equal(result.state, 'failed');
  assert.equal(result.stopped?.code, 'session_ended');
  assert.equal(result.outcomes.length, 1);
  assert.equal(result.outcomes[0].command, 'click');
  assert.equal(result.outcomes[0].ok, true);

  const nextObs = await driver.observe();
  assert.equal(sessionCount, 2, '旧绑定被清空，下次调用重建会话');
  assert.equal(nextObs.snapshotText, '新会话快照');
  await driver.dispose();
});

test('execution 轮询超时后调用 /cancel 并合并保留部分结果', async t => {
  let cancelledId = '';
  const steel = await mockSteel({
    commands: (_id, _body, res) => json(res, observeResponse({
      id: 'exec-partial',
      state: 'running',
      ran: 1,
      results: [{ command: 'click', ok: true }],
      execution: { id: 'exec-partial', state: 'running', ran: 1 },
    })),
    execution: (_sid, execId, res) => json(res, {
      id: execId,
      state: 'running',
      ran: 2,
      results: [{ command: 'click', ok: true }, { command: 'hover', ok: true }],
      page: { tab: 't1', url: 'https://example.com' },
    }),
    cancel: (_sid, execId, res) => {
      cancelledId = execId;
      return json(res, { id: execId, state: 'cancelled', ran: 2, results: [] });
    },
  });
  t.after(steel.close);
  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl, executionTimeoutMs: 80 });
  const [, actTool] = createBrowserTools(driver);
  const res = await actTool.execute('partial-timeout', {
    commands: [{ command: 'click', target: 'e1' }, { command: 'hover', target: 'e2' }],
    observe: 'none',
  }, undefined, undefined, {} as never);
  assert.equal(cancelledId, 'exec-partial');
  assert.equal(res.isError, true);
  const summary = (res.details as { summary: { kind: string; stopped?: { code?: string }; outcomes: { command: string; ok: boolean }[] } }).summary;
  assert.equal(summary.kind, 'browser_act');
  assert.equal(summary.stopped?.code, 'execution_timeout');
  assert.deepEqual(summary.outcomes.map(o => [o.command, o.ok]), [['click', true], ['hover', true]]);
  await driver.dispose();
});

test('browser_act 丢弃变更前截图与非目标标签快照，按目标终态帧补采', async t => {
  const batches: Record<string, unknown>[][] = [];
  let phase = 'before_nav';
  let currentTabs: { tab: string; url?: string; title?: string }[] = [{ tab: 't1' }];
  const steel = await mockSteel({
    commands: (_id, body, res) => {
      const commands = body.commands as Record<string, unknown>[];
      batches.push(commands);
      if (commands.some(c => c.command === 'navigate')) {
        currentTabs = [{ tab: 't1' }];
        const results = commands.map(c => c.command === 'screenshot'
          ? { command: 'screenshot', ok: true, format: 'png', data: PNG_1PX }
          : { command: 'navigate', ok: true, url: 'https://next.example' });
        return json(res, observeResponse({ results, page: { tab: 't1', url: 'https://next.example' } }));
      }
      if (commands.some(c => c.command === 'click')) {
        currentTabs = [{ tab: 't1' }, { tab: 't2' }];
        return json(res, observeResponse({
          results: [
            { command: 'click', ok: true, opened: ['t2'] },
            { command: 'snapshot', ok: true, tab: 't1', snapshot: '旧页 t1 快照' },
          ],
          page: { tab: 't1', url: 'https://t1.example' },
        }));
      }
      if (commands[0]?.command === 'tab') {
        return json(res, observeResponse({
          results: [{ command: 'tab', ok: true, tabs: currentTabs }],
          page: { tab: currentTabs.at(-1)?.tab ?? 't1', url: 'https://t2.example' },
        }));
      }
      const tab = commands[0]?.tab as string | undefined;
      const results = commands.map(c => c.command === 'screenshot'
        ? { command: 'screenshot', ok: true, format: 'png', data: PNG_1PX, tab }
        : { command: 'snapshot', ok: true, snapshot: `fresh-${tab ?? phase}`, tab });
      return json(res, observeResponse({
        results,
        page: { tab: tab ?? 't1', url: tab === 't2' ? 'https://t2.example' : 'https://next.example' },
      }));
    },
  });
  t.after(steel.close);
  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl });

  const noObsNav = await driver.act([
    { command: 'screenshot' },
    { command: 'navigate', url: 'https://next.example' },
  ], undefined, { observe: 'none' });
  assert.deepEqual(noObsNav.observe, { requested: 'none', applied: 'none' });
  assert.equal(noObsNav.observation.screenshot, undefined, 'navigate 前截图应被丢弃');

  const autoNav = await driver.act([
    { command: 'screenshot' },
    { command: 'navigate', url: 'https://next.example' },
  ]);
  assert.deepEqual(autoNav.observe, { applied: 'snapshot', targetTab: 't1' });
  assert.equal(autoNav.observation.screenshot, undefined, '不会误复用 navigate 前截图');
  assert.equal(autoNav.observation.snapshotText, 'fresh-t1');

  const crossTab = await driver.act([
    { command: 'click', target: 'e1', tab: 't1' },
    { command: 'snapshot', tab: 't1' },
  ], undefined, { observe: 'both' });
  assert.equal(batches.some(b =>
    b.length === 2
    && b[0]?.command === 'snapshot' && b[0]?.tab === 't2'
    && b[1]?.command === 'screenshot' && b[1]?.tab === 't2'), true);
  assert.deepEqual(crossTab.observe, { requested: 'both', applied: 'both', targetTab: 't2' });
  assert.equal(crossTab.observation.tab, 't2');
  assert.equal(crossTab.observation.snapshotText, 'fresh-t2');
  assert.equal(crossTab.observation.screenshot?.base64, PNG_1PX);
  await driver.dispose();
});

test('首动作失败即使 epoch 递增也跳过补采；tab(new) 从 result.tab 定位补采', async t => {
  const batches: Record<string, unknown>[][] = [];
  let epoch = 1;
  const steel = await mockSteel({
    commands: (_id, body, res) => {
      const commands = body.commands as Record<string, unknown>[];
      batches.push(commands);
      if (commands[0]?.command === 'click') {
        epoch += 1;
        return json(res, observeResponse({
          epoch,
          results: [{ command: 'click', ok: false, error: { code: 'stale_ref', message: 'bad' } }],
          page: { tab: 't1', url: 'https://example.com' },
        }));
      }
      if (commands[0]?.command === 'tab' && commands[0]?.action === 'new') {
        return json(res, observeResponse({
          epoch,
          results: [{ command: 'tab', ok: true, tab: 't9' }],
          page: { tab: 't1', url: 'https://example.com' },
        }));
      }
      if (commands[0]?.command === 'tab') {
        return json(res, observeResponse({
          epoch,
          results: [{ command: 'tab', ok: true, tabs: [{ tab: 't1' }, { tab: 't9' }] }],
          page: { tab: 't9', url: 'https://t9.example' },
        }));
      }
      const tab = commands[0]?.tab as string | undefined;
      return json(res, observeResponse({
        epoch,
        results: [{ command: 'snapshot', ok: true, snapshot: 't9-snapshot', tab }],
        page: { tab: tab ?? 't1', url: 'https://t9.example' },
      }));
    },
  });
  t.after(steel.close);
  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl });
  const failed = await driver.act([{ command: 'click', target: 'e1' }]);
  assert.deepEqual(failed.observe, { applied: 'none' });
  assert.equal(batches.length, 1);

  const openedTab = await driver.act([{ command: 'tab', action: 'new' }]);
  assert.deepEqual(openedTab.observe, { applied: 'snapshot', targetTab: 't9' });
  assert.equal(batches.some(b => b.length === 1 && b[0]?.command === 'snapshot' && b[0]?.tab === 't9'), true);
  await driver.dispose();
});

test('tab(list) 与成功 wait(download) 不触发 JPEG 预览截图', async t => {
  const steel = await mockSteel({
    commands: (_id, body, res) => {
      const commands = body.commands as { command: string }[];
      const results = commands.map(c => c.command === 'wait'
        ? { command: 'wait', ok: true, file: 'report.pdf', bytes: 12 }
        : c.command === 'tab'
          ? { command: 'tab', ok: true, tabs: [{ tab: 't1', url: 'https://example.com' }] }
          : { command: c.command, ok: true });
      return json(res, observeResponse({ results, page: { tab: 't1', url: 'https://example.com' } }));
    },
    files: (method, _sid, rest, res) => {
      if (method === 'GET' && rest === '') return json(res, { files: [] });
      if (method === 'GET') { res.writeHead(200); res.end('pdf-bytes'); return true; }
      return false;
    },
  });
  t.after(steel.close);
  const driver = new BrowserDriver({ ...driverOptions, baseUrl: steel.baseUrl, stagingDir: staging(t) });
  const [, actTool] = createBrowserTools(driver);

  const listRes = await actTool.execute('list', { commands: [{ command: 'tab', action: 'list' }] }, undefined, undefined, {} as never);
  const dlRes = await actTool.execute('dl', {
    commands: [{ command: 'wait', download: true, timeoutSeconds: 5 }],
  }, undefined, undefined, {} as never);

  assert.equal((listRes.details as { previewScreenshot?: unknown }).previewScreenshot, undefined);
  assert.equal((dlRes.details as { previewScreenshot?: unknown }).previewScreenshot, undefined);
  const jpegShots = steel.requests.filter(r => r.path.endsWith('/commands')
    && r.body.toString('utf8').includes('"format":"jpeg"'));
  assert.deepEqual(jpegShots, []);
  await driver.dispose();
});

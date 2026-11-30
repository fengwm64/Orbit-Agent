import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BrowserDriver } from '../src/browser/driver.js';
import { SteelRequestRejected, type SteelCommandsResponse } from '../src/browser/steel-client.js';

interface RecordedRequest { method: string; path: string; body: Buffer }

/** Steel 服务契约的最小 mock：记录请求，脚本化会话生命周期、commands 与 /files 应答。 */
async function mockSteel(handlers: {
  create?: (res: ServerResponse) => void;
  commands?: (sessionId: string, body: Record<string, unknown>, res: ServerResponse) => void;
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
      const filesMatch = /^\/v1\/sessions\/([^/]+)\/files(\/.*)?$/.exec(path);
      if (filesMatch) {
        const handled = handlers.files?.(req.method ?? 'GET', decodeURIComponent(filesMatch[1]), decodeURIComponent(filesMatch[2] ?? ''), res);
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
  const creates2 = steel.requests.filter(request => request.path === '/v1/sessions').length;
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

test('act：结果透传 ok:false，下载 file 记录进 pendingDownloads', async t => {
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
  // 文件名已记录：dispose 时应先取件（列表 + GET）再 release。
  steel.requests.length = 0;
  await driver.dispose();
  const listGet = steel.requests.find(request => request.method === 'GET' && request.path === `/v1/sessions/${sessionId}/files`);
  const fileGet = steel.requests.find(request => request.method === 'GET' && request.path === `/v1/sessions/${sessionId}/files/report.csv`);
  const releaseIndex = steel.requests.findIndex(request => request.path.endsWith('/release'));
  const fileGetIndex = steel.requests.indexOf(fileGet!);
  assert.ok(listGet && fileGet, 'dispose 触发了取件（列表 + GET）');
  assert.ok(releaseIndex >= 0);
  assert.ok(fileGetIndex < releaseIndex, '取件在 release 之前');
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
  const [download] = await driver.collectDownloads(['/files/report.csv']);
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
  await assert.rejects(() => driver.collectDownloads(['../../../tmp/pwned.txt']), /不在会话文件列表中/);
  await driver.dispose();
  assert.ok(!existsSync('/tmp/pwned.txt'));
});

test('dispose 取件失败：不阻塞 release，日志醒目', async t => {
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
    await driver.act([{ command: 'wait', download: true }]);
    await driver.dispose();
    assert.ok(steel.requests.some(request => request.path.endsWith('/release')), '取件失败仍 release');
    assert.ok(lines.some(line => line.includes('1 个下载取件失败，已随 release 丢失') && line.includes('lost.bin')), lines.join('\n'));
  } finally {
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

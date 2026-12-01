import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BrowserDriver } from '../src/browser/driver.js';
import { createBrowserTools } from '../src/browser/tools.js';
import { SteelRequestRejected, type SteelCommandsResponse } from '../src/browser/steel-client.js';

interface RecordedRequest { method: string; path: string; body: Buffer }

/** Steel 服务契约的最小 mock：记录请求，脚本化会话生命周期、commands 与 /files 应答。 */
async function mockSteel(handlers: {
  create?: (res: ServerResponse) => void;
  commands?: (sessionId: string, body: Record<string, unknown>, res: ServerResponse) => void;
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
  const createBody0 = JSON.parse(steel.requests.find(request => request.path === '/v1/sessions')!.body.toString('utf8')) as Record<string, unknown>;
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
  const createBody1 = JSON.parse(steel.requests.filter(request => request.path === '/v1/sessions').at(-1)!.body.toString('utf8')) as Record<string, unknown>;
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
  const createBody = JSON.parse(steel.requests.find(request => request.path === '/v1/sessions')!.body.toString('utf8')) as Record<string, unknown>;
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
  const createBody = JSON.parse(steel.requests.filter(request => request.path === '/v1/sessions').at(-1)!.body.toString('utf8')) as {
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
  const commands = [{ command: 'navigate', url: 'https://x/64' }, { command: 'wait', download: true, timeout: 5000 }];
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

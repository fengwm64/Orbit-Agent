import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { once } from 'node:events';

import { ComputerDriver, bashTimeoutMs, workspaceRelative } from '../src/computer/driver.js';
import { createComputerTools } from '../src/computer/tools.js';
import { ComputerDriverError, exitCodeFromSignal, isRecoverableDriverError } from '../src/computer/gateway-client.js';

interface RecordedRequest { url: string; body: Buffer; query: URLSearchParams }

/** M1 契约的最小 mock：记录请求，脚本化的 exec NDJSON 流与 fs 应答。 */
async function mockGateway(handlers: {
  exec?: (body: Record<string, unknown>, res: ServerResponse) => void;
  fs?: (route: string, body: Record<string, unknown>, res: ServerResponse, query: URLSearchParams) => boolean;
} = {}) {
  const requests: RecordedRequest[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk as Buffer));
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url ?? '/', 'http://gateway.test');
      requests.push({ url: url.pathname, body, query: url.searchParams });
      let parsed: Record<string, unknown> = {};
      try {
        // /fs/write 的 body 是原始字节（octet-stream），只有 JSON 请求才解析。
        if (String(req.headers['content-type'] ?? '').includes('application/json') && body.length > 0) {
          parsed = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
        }
        if (req.method === 'GET' && url.pathname === '/status') {
          json(res, { activeVms: 0, sessions: [] });
          return;
        }
        if (url.pathname === '/ensure') {
          json(res, { ok: true, created: true });
          return;
        }
        if (url.pathname === '/exec') {
          if (!handlers.exec) {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { code: 'internal_error', message: 'no exec handler' } }));
            return;
          }
          handlers.exec(parsed, res);
          return;
        }
        if (url.pathname.startsWith('/fs/') || url.pathname === '/close' || url.pathname === '/purge') {
          const handled = handlers.fs?.(url.pathname, parsed, res, url.searchParams);
          if (!handled) notFound(res);
          return;
        }
        notFound(res);
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'internal_error', message: error instanceof Error ? error.message : String(error) } }));
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  return {
    requests,
    gatewayUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>(resolve => {
      // exec 用例会留下未结束的连接：关闭时一并销毁，否则 close 永不回调。
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

function json(res: ServerResponse, payload: unknown): boolean {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
  return true;
}

function notFound(res: ServerResponse): void {
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { code: 'not_found', message: `no handler` } }));
}

/** 空目录 workspace 的常用 fs 应答：ls/read/edit 等可以走通整个 SDK 工具路径。 */
function emptyWorkspaceFs(route: string, body: Record<string, unknown>, res: ServerResponse): boolean {
  if (route === '/fs/stat') return json(res, { ok: true, kind: 'directory', size: 0, mode: 16877, mtimeMs: 1 });
  if (route === '/fs/access') return json(res, { ok: true });
  if (route === '/fs/readdir') return json(res, { ok: true, entries: [] });
  if (route === '/fs/read') {
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.end(Buffer.from(String(body.path ?? '') === 'note.md' ? 'a' : '', 'utf8'));
    return true;
  }
  if (route === '/fs/write' || route === '/fs/mkdir') return json(res, { ok: true });
  return false;
}

async function fixture(handlers: Parameters<typeof mockGateway>[0], driverOptions: { ttlMs?: number } = {}) {
  const gateway = await mockGateway(handlers);
  const driver = new ComputerDriver({ gatewayUrl: gateway.gatewayUrl, fetchFn: fetch, ...driverOptions });
  return { gateway, driver, tools: Object.fromEntries(createComputerTools(driver).map(tool => [tool.name, tool])) };
}

const ctx = {} as never;

test('工具面：7 个 computer_* 工具，schema 来自 SDK 工厂', () => {
  const driver = new ComputerDriver({ gatewayUrl: 'http://127.0.0.1:1' });
  const tools = createComputerTools(driver);
  assert.deepEqual(tools.map(tool => tool.name),
    ['computer_read', 'computer_write', 'computer_edit', 'computer_bash', 'computer_ls', 'computer_find', 'computer_grep']);
  for (const tool of tools) {
    const parameters = tool.parameters as { type: string; properties: Record<string, unknown> };
    assert.equal(parameters.type, 'object');
    assert.ok(Object.keys(parameters.properties).length > 0, `${tool.name} 必须有参数声明`);
    assert.ok(tool.label.trim() && tool.description.trim());
  }
});

test('懒绑定：创建驱动与工具不碰网关，首次执行才 ensure，且会话复用', async () => {
  const { gateway, driver, tools } = await fixture({ fs: emptyWorkspaceFs });
  assert.equal(gateway.requests.length, 0);
  const result = await tools.computer_ls!.execute('call-1', { }, undefined, undefined, ctx);
  assert.equal(result.isError, undefined);
  await tools.computer_ls!.execute('call-2', { }, undefined, undefined, ctx);
  const ensures = gateway.requests.filter(request => request.url === '/ensure');
  assert.equal(ensures.length, 1, '只 ensure 一次');
  assert.match(ensures[0].body.toString(), /"sessionId":"orbit-/);
  const statCalls = gateway.requests.filter(request => request.url === '/fs/stat');
  assert.equal(statCalls.length, 2);
  assert.equal(JSON.parse(statCalls[0].body.toString()).sessionId, JSON.parse(statCalls[1].body.toString()).sessionId);
  await driver.dispose();
  await gateway.close();
});

test('路径映射：/workspace 前缀转 workspace 相对路径', async () => {
  const { gateway, tools } = await fixture({ fs: emptyWorkspaceFs });
  await tools.computer_read!.execute('c', { path: '/workspace/src/a.ts' }, undefined, undefined, ctx);
  const read = gateway.requests.find(request => request.url === '/fs/read')!;
  assert.equal(JSON.parse(read.body.toString()).path, 'src/a.ts');
  await tools.computer_ls!.execute('c', { path: '/workspace' }, undefined, undefined, ctx);
  const stat = gateway.requests.find(request => request.url === '/fs/stat')!;
  assert.equal(JSON.parse(stat.body.toString()).path, '');
  await gateway.close();
});

test('路径映射：越界路径在驱动层显式拒绝并指引用 bash（SDK read 呈现为错误结果）', async () => {
  assert.throws(() => workspaceRelative('/tmp/x'), /workspace/);
  assert.throws(() => workspaceRelative('/etc/passwd'), /workspace/);
  assert.throws(() => workspaceRelative('/workspaceX'), /workspace/);
  assert.equal(workspaceRelative('/workspace'), '');
  assert.equal(workspaceRelative('/workspace/a/b.txt'), 'a/b.txt');
  const { gateway, tools } = await fixture({ fs: emptyWorkspaceFs });
  // SDK 工具不吞操作错误：越界拒绝按原样抛出，由 agent 循环转成错误结果。
  await assert.rejects(
    () => tools.computer_read!.execute('c', { path: '/tmp/x' }, undefined, undefined, ctx),
    /computer_bash/,
  );
  await gateway.close();
});

test('operations 映射：write/mkdir/find/edit 走对应 fs 端点并携带参数', async () => {
  const { gateway, tools } = await fixture({
    fs: (route, body, res) => {
      if (route === '/fs/glob') return json(res, { ok: true, matches: ['a.ts'], truncated: false });
      return emptyWorkspaceFs(route, body, res);
    },
  });
  await tools.computer_write!.execute('c', { path: 'note.md', content: '# 中文标题\n' }, undefined, undefined, ctx);
  const write = gateway.requests.find(request => request.url === '/fs/write')!;
  assert.equal(write.query.get('path'), 'note.md');
  assert.equal(write.body.toString('utf8'), '# 中文标题\n');

  await tools.computer_find!.execute('c', { pattern: '**/*.ts', path: 'src' }, undefined, undefined, ctx);
  const glob = gateway.requests.find(request => request.url === '/fs/glob')!;
  const globBody = JSON.parse(glob.body.toString());
  assert.deepEqual(globBody.patterns, ['**/*.ts']);
  assert.equal(globBody.cwd, 'src');
  assert.deepEqual(globBody.ignore, ['**/node_modules/**', '**/.git/**'], 'find 的 ignore 语义透传给网关');
  assert.equal(globBody.limit, 1000, 'find 默认 limit');

  await tools.computer_edit!.execute('c', { path: 'note.md', edits: [{ oldText: 'a', newText: 'b' }] }, undefined, undefined, ctx);
  const access = gateway.requests.filter(request => request.url === '/fs/access');
  // SDK edit 先做 exists 预检，再走 EditOperations.access（可读且可写）。
  assert.deepEqual(access.map(request => JSON.parse(request.body.toString()).mode), ['exists', 'read', 'write'], 'edit 要求存在且可读可写');
  const written = gateway.requests.filter(request => request.url === '/fs/write').at(-1)!;
  assert.equal(written.query.get('path'), 'note.md');
  await gateway.close();
});

test('NDJSON 解析：stdout/stderr 文本帧转 Buffer，utf-8 跨块不花', async () => {
  const { gateway, driver, tools } = await fixture({
    exec: (_body, res) => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      const payload = JSON.stringify({ type: 'stdout', text: '中文输出' }) + '\n';
      // 从多字节字符中间切开，验证客户端 TextDecoder 流式拼接。
      const bytes = Buffer.from(payload, 'utf8');
      res.write(bytes.subarray(0, 20));
      setTimeout(() => {
        res.write(bytes.subarray(20));
        res.write(JSON.stringify({ type: 'stderr', text: 'err' }) + '\n');
        res.end(JSON.stringify({ type: 'exit', exitCode: 0, signal: null, aborted: false, durationMs: 5 }) + '\n');
      }, 10);
    },
  });
  const chunks: Buffer[] = [];
  const result = await tools.computer_bash!.execute('c', { command: 'echo 中文' }, undefined, update => {
    for (const part of update.content) if (part.type === 'text') chunks.push(Buffer.from(part.text, 'utf8'));
  }, ctx);
  assert.equal(result.isError, undefined);
  const text = Buffer.concat(chunks).toString('utf8');
  assert.ok(text.includes('中文输出'), `应包含完整中文：${text}`);
  assert.ok(!text.includes('\uFFFD'), '不允许花字');
  assert.equal(gateway.requests.filter(request => request.url === '/exec').length, 1);
  await driver.dispose();
  await gateway.close();
});

test('exec 信号终止折算 128+n', async () => {
  const { gateway, tools } = await fixture({
    exec: (_body, res) => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.end(JSON.stringify({ type: 'exit', exitCode: null, signal: 'SIGKILL', aborted: false, durationMs: 5 }) + '\n');
    },
  });
  const result = await tools.computer_bash!.execute('c', { command: 'x' }, undefined, undefined, ctx);
  assert.equal(result.isError, true, '非零退出是错误结果');
  assert.match((result.content[0] as { text: string }).text, /137/);
  await gateway.close();
});

test('超时换算：秒 → timeoutMs 钳制进网关合法区间', () => {
  assert.equal(bashTimeoutMs(undefined), 600000);
  assert.equal(bashTimeoutMs(2), 2000);
  assert.equal(bashTimeoutMs(0.2), 1000, '低于网关下限时钳到 1000');
  assert.equal(bashTimeoutMs(100000), 600000, '超过网关硬顶时钳到 600000');
});

test('网关超时 → 驱动抛 timeout:N；请求携带钳制后的 timeoutMs；env 不透传', async () => {
  const { gateway, driver, tools } = await fixture({
    exec: (body, res) => {
      assert.equal(body.timeoutMs, 2000);
      assert.equal(body.env, undefined, '宿主 env 不进沙盒');
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.end(JSON.stringify({ type: 'exit', exitCode: null, signal: null, aborted: 'timeout', durationMs: 2000 }) + '\n');
    },
  });
  // 驱动层契约：网关超时折算为 timeout:N 抛出（SDK bash 工具会再包一层友好文案）。
  await assert.rejects(
    () => driver.execBash('sleep 100', '/workspace', { onData: () => {}, timeout: 2 }),
    /timeout:2/,
  );
  await gateway.close();
});

test('错误分类：sandbox_capacity 是可恢复错误，工具返回 isError + 指引而不抛出', async () => {
  const { gateway, tools } = await fixture({
    fs: (_route, _body, res) => {
      res.writeHead(409, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'sandbox_capacity', message: 'concurrent live VM limit reached (2)' } }));
      return true;
    },
  });
  const result = await tools.computer_ls!.execute('c', { }, undefined, undefined, ctx);
  assert.equal(result.isError, true);
  const text = (result.content[0] as { text: string }).text;
  assert.match(text, /沙盒容量已满/);
  assert.match(text, /稍后重试/);
  await gateway.close();
});

test('错误分类：网关不可达是可恢复错误', async () => {
  const driver = new ComputerDriver({ gatewayUrl: 'http://127.0.0.1:1' });
  const tools = Object.fromEntries(createComputerTools(driver).map(tool => [tool.name, tool]));
  const result = await tools.computer_ls!.execute('c', { }, undefined, undefined, ctx);
  assert.equal(result.isError, true);
  const text = (result.content[0] as { text: string }).text;
  assert.match(text, /沙盒/);
  assert.match(text, /稍后重试/);
});

test('错误分类：fs not_found → 驱动层 ENOENT 语义（SDK ls 呈现 Path not found）', async () => {
  const { gateway, driver } = await fixture({
    fs: (route, _body, res) => {
      if (route === '/fs/stat') {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'not_found', message: 'no such file' } }));
        return true;
      }
      return false;
    },
  });
  await assert.rejects(
    () => driver.stat('/workspace/missing'),
    (error: NodeJS.ErrnoException) => error.code === 'ENOENT',
  );
  await gateway.close();
});

test('purge 墓碑：410 后换新会话重试一次', async () => {
  let tombstones = 0;
  const sessionIds: string[] = [];
  const { gateway, driver, tools } = await fixture({
    fs: (route, body, res) => {
      if (route === '/fs/access' || route === '/fs/stat') {
        const sessionId = body.sessionId as string;
        // SDK ls 先 access exists 再 stat；墓碑只打给第一个会话的第一次请求。
        if (sessionIds.length === 0 && tombstones === 0 && !sessionIds.includes(sessionId)) {
          tombstones += 1;
          res.writeHead(410, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'session_purged', message: 'session was purged' } }));
          return true;
        }
        if (!sessionIds.includes(sessionId)) sessionIds.push(sessionId);
        if (route === '/fs/access') return json(res, { ok: true });
        return json(res, { ok: true, kind: 'directory', size: 0, mode: 16877, mtimeMs: 1 });
      }
      if (route === '/fs/readdir') return json(res, { ok: true, entries: [] });
      if (route === '/purge') return json(res, { ok: true });
      return false;
    },
  });
  const result = await tools.computer_ls!.execute('c', { path: 'x' }, undefined, undefined, ctx);
  assert.equal(result.isError, undefined, '重试后成功');
  assert.equal(tombstones, 1, '墓碑只命中一次');
  const ensures = gateway.requests.filter(request => request.url === '/ensure');
  assert.equal(ensures.length, 2, '重新 ensure 一次');
  const first = JSON.parse(ensures[0].body.toString()).sessionId as string;
  const second = JSON.parse(ensures[1].body.toString()).sessionId as string;
  assert.notEqual(first, second);
  assert.ok(sessionIds.every(id => id === second), '重试落在新会话上');
  assert.ok(isRecoverableDriverError(new ComputerDriverError('sandbox_unavailable', 'x')));
  await driver.purge();
  await gateway.close();
});

test('并发换绑：两个在飞调用先后收到 410，只换绑一次（无双开会话）', async () => {
  let firstSession: string | undefined;
  let statOnFirst = 0;
  const successSessions: string[] = [];
  const { gateway, driver } = await fixture({
    fs: (route, body, res) => {
      if (route === '/purge') return json(res, { ok: true });
      if (route !== '/fs/stat') return false;
      const sessionId = body.sessionId as string;
      firstSession ??= sessionId;
      if (sessionId === firstSession) {
        // 第二个 410 延迟返回，让第一个调用的换绑（ensure B + 重试）先完成，
        // 复现审查报告 §6-D 的「迟到 410」时序。
        statOnFirst += 1;
        const tombstone = () => {
          res.writeHead(410, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'session_purged', message: 'session was purged' } }));
        };
        if (statOnFirst > 1) setTimeout(tombstone, 60);
        else tombstone();
        return true;
      }
      successSessions.push(sessionId);
      return json(res, { ok: true, kind: 'directory', size: 0, mode: 16877, mtimeMs: 1 });
    },
  });
  const [r1, r2] = await Promise.all([driver.stat('/workspace/a'), driver.stat('/workspace/b')]);
  assert.ok(r1.isDirectory() && r2.isDirectory());
  const ensures = gateway.requests.filter(request => request.url === '/ensure');
  assert.equal(ensures.length, 2, '只 ensure A、B 两次，无双开');
  const sessionA = JSON.parse(ensures[0].body.toString()).sessionId as string;
  const sessionB = JSON.parse(ensures[1].body.toString()).sessionId as string;
  assert.notEqual(sessionA, sessionB);
  assert.equal(statOnFirst, 2, '两次 410 都落在旧会话 A');
  assert.ok(successSessions.length >= 2 && successSessions.every(id => id === sessionB), '两个重试都落在新会话 B');
  await driver.stat('/workspace/c');
  assert.equal(gateway.requests.filter(request => request.url === '/ensure').length, 2, '驱动最终绑定 B，不新开会话');
  await driver.purge();
  await gateway.close();
});

test('AbortSignal：exec 期间取消 → 抛出任务取消原因', async () => {
  const { gateway, tools } = await fixture({
    exec: (_body, res) => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.write(JSON.stringify({ type: 'stdout', text: 'start' }) + '\n');
      // 之后再不写帧：等客户端 abort 断开
    },
  });
  const controller = new AbortController();
  const pending = tools.computer_bash!.execute('c', { command: 'sleep 100' }, controller.signal, undefined, ctx);
  setTimeout(() => controller.abort(new Error('用户取消')), 30);
  await assert.rejects(() => pending, /用户取消/);
  await gateway.close();
});

test('computer_grep：服务端结果格式化为官方形状（file:line: 文本、上下文、通知）', async t => {
  await t.test('匹配与上下文分隔符', async () => {
    const { gateway, driver, tools } = await fixture({
      fs: (route, body, res) => {
        if (route === '/fs/search') {
          assert.equal(body.path, 'src');
          assert.equal(body.limit, 100);
          assert.deepEqual(body.ignore, ['**/node_modules/**', '**/.git/**'], 'grep 默认跳过依赖树与 VCS 元数据');
          return json(res, {
            ok: true,
            matches: [{ file: 'a.ts', line: 2, text: 'const 中文 = 1;', context: [
              { line: 1, text: 'let x;', match: false }, { line: 2, text: 'const 中文 = 1;', match: true } ] }],
            matchLimitReached: false,
            linesTruncated: false,
            skippedFiles: 0,
            truncated: false,
          });
        }
        return false;
      },
    });
    const result = await tools.computer_grep!.execute('c', { pattern: '中文', path: 'src' }, undefined, undefined, ctx);
    assert.equal((result.content[0] as { text: string }).text, 'a.ts-1- let x;\na.ts:2: const 中文 = 1;');
    assert.equal((result.details as Record<string, unknown> | undefined)?.matchLimitReached, undefined);
    await driver.dispose();
    await gateway.close();
  });
  await t.test('无匹配与截断通知', async () => {
    let searchCalls = 0;
    const { gateway, tools } = await fixture({
      fs: (route, _body, res) => {
        if (route === '/fs/search') {
          searchCalls += 1;
          if (searchCalls === 1) {
            return json(res, { ok: true, matches: [], matchLimitReached: false, linesTruncated: false, skippedFiles: 0, truncated: false });
          }
          return json(res, { ok: true, matches: [{ file: 'a.ts', line: 1, text: 'x', context: [{ line: 1, text: 'x', match: true }] }],
            matchLimitReached: true, linesTruncated: true, skippedFiles: 0, truncated: false });
        }
        return false;
      },
    });
    const empty = await tools.computer_grep!.execute('c', { pattern: 'x', path: 'missing-dir' }, undefined, undefined, ctx);
    assert.equal((empty.content[0] as { text: string }).text, 'No matches found');
    const notice = await tools.computer_grep!.execute('c', { pattern: 'x' }, undefined, undefined, ctx);
    assert.match((notice.content[0] as { text: string }).text, /\[100 matches limit reached\. long lines truncated\]/);
    await gateway.close();
  });
});

test('exitCodeFromSignal：信号名与 signal:N 形式都折算 128+n', () => {
  assert.equal(exitCodeFromSignal('SIGKILL'), 137);
  assert.equal(exitCodeFromSignal('SIGTERM'), 143);
  assert.equal(exitCodeFromSignal('signal:9'), 137);
  assert.equal(exitCodeFromSignal(null), null);
});

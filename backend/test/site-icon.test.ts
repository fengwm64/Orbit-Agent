import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createSiteIconFetcher, sniffImageType } from '../src/web/site-icon.js';
import { createWorkspaceServer, type UiConfig } from '../src/workspace/http-server.js';
import { SessionRegistry } from '../src/workspace/session-registry.js';

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const ICO_BYTES = Buffer.from([0x00, 0x00, 0x01, 0x00, 0x01, 0x00]);
const SVG_BYTES = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"></svg>');

test('sniffImageType 按魔数识别图片并拒绝 HTML 错误页', () => {
  assert.equal(sniffImageType(PNG_BYTES, 'application/octet-stream'), 'image/png');
  assert.equal(sniffImageType(ICO_BYTES, ''), 'image/x-icon');
  assert.equal(sniffImageType(SVG_BYTES, 'image/svg+xml'), 'image/svg+xml');
  assert.equal(sniffImageType(Buffer.from('<html><body>404</body></html>'), 'text/html'), null);
  assert.equal(sniffImageType(SVG_BYTES, 'text/html; charset=utf-8'), null);
});

test('createSiteIconFetcher 按 src -> favicon.ico -> 父域名 -> HTML link -> http 回退发现图标', async () => {
  const calls: string[] = [];
  const fetcher = createSiteIconFetcher({
    fetchFn: async input => {
      const url = String(input);
      calls.push(url);
      if (url === 'https://cdn.example.com/icon.png') return new Response(PNG_BYTES, { status: 200 });
      if (url === 'https://www.gov.cn/favicon.ico') return new Response(ICO_BYTES, { status: 200 });
      if (url === 'https://news.example.org/') {
        return new Response('<html><head><link rel="shortcut icon" href="/assets/logo.svg"></head></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        });
      }
      if (url === 'https://news.example.org/assets/logo.svg') {
        return new Response(SVG_BYTES, { status: 200, headers: { 'Content-Type': 'image/svg+xml' } });
      }
      if (url === 'http://legacy.example.net/favicon.ico') return new Response(ICO_BYTES, { status: 200 });
      return new Response('<html>404</html>', { status: 404, headers: { 'Content-Type': 'text/html' } });
    },
  });

  // 1. 优先使用显式 src
  const fromSrc = await fetcher.fetch('example.com', 'https://cdn.example.com/icon.png');
  assert.equal(fromSrc?.contentType, 'image/png');
  assert.equal(calls[0], 'https://cdn.example.com/icon.png');

  // 2. 子域名回退到父域名（big5.www.gov.cn -> www.gov.cn）
  const fromParent = await fetcher.fetch('big5.www.gov.cn');
  assert.equal(fromParent?.contentType, 'image/x-icon');
  assert(calls.includes('https://www.gov.cn/favicon.ico'));

  // 3. HTML <link rel="shortcut icon"> 探测
  const fromHtml = await fetcher.fetch('news.example.org');
  assert.equal(fromHtml?.contentType, 'image/svg+xml');
  assert(calls.includes('https://news.example.org/assets/logo.svg'));

  // 4. HTTP 兜底
  const fromHttp = await fetcher.fetch('legacy.example.net');
  assert.equal(fromHttp?.contentType, 'image/x-icon');
});

test('createSiteIconFetcher 拒绝内网主机、拦截 SSRF 重定向与超限响应并去重并发请求', async () => {
  const fetcher = createSiteIconFetcher({
    maxBytes: 32,
    fetchFn: async input => {
      const url = String(input);
      if (url === 'https://redir.example.com/favicon.ico') {
        return new Response(null, { status: 302, headers: { Location: 'http://127.0.0.1/secret.png' } });
      }
      if (url === 'https://huge.example.com/favicon.ico') {
        return new Response(Buffer.alloc(64), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    },
  });

  await assert.rejects(fetcher.fetch('127.0.0.1'), /公开网页/);
  await assert.rejects(fetcher.fetch('localhost'), /公开网页/);
  assert.equal(await fetcher.fetch('redir.example.com'), null);
  assert.equal(await fetcher.fetch('huge.example.com'), null);

  let concurrentCount = 0;
  const dedupeFetcher = createSiteIconFetcher({
    fetchFn: async () => {
      concurrentCount++;
      await new Promise(resolve => setTimeout(resolve, 20));
      return new Response(PNG_BYTES, { status: 200 });
    },
  });
  const [a, b] = await Promise.all([
    dedupeFetcher.fetch('dedupe.example.com'),
    dedupeFetcher.fetch('dedupe.example.com'),
  ]);
  assert.equal(concurrentCount, 1);
  assert.equal(a?.contentType, 'image/png');
  assert.equal(b?.contentType, 'image/png');
});

test('GET /api/web/icon 返回安全响应头并在无效主机/未命中时返回 400/404', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orbit-icon-'));
  const registry = new SessionRegistry({
    root: dir,
    model: 'm',
    models: [{ id: 'm', name: 'M', api: 'openai-responses', input: ['text'], thinkingLevels: ['off'], supportsFast: false }],
    eventRetention: 100,
    observationRetention: 10,
    prepareAgent: async () => { throw new Error('unused'); },
  });
  const config: UiConfig = {
    host: '127.0.0.1',
    port: 0,
    browserApplication: 'Google Chrome',
    phoneAddress: 'http://127.0.0.1:8765',
    phoneDevicePort: 8765,
    phoneRequestTimeoutMs: 5000,
    eventRetention: 100,
    observationRetention: 10,
    heartbeatMs: 10_000,
    maxRequestBytes: 65_536,
  };
  const app = createWorkspaceServer(registry, config, {
    iconFetchFn: async input => {
      if (String(input) === 'https://ok.example.com/favicon.ico') {
        return new Response(PNG_BYTES, { status: 200 });
      }
      return new Response('missing', { status: 404 });
    },
  });

  await new Promise<void>(resolve => app.server.listen(0, '127.0.0.1', resolve));
  try {
    const address = app.server.address();
    assert(address && typeof address !== 'string');
    const base = `http://127.0.0.1:${address.port}`;

    const hit = await fetch(`${base}/api/web/icon?host=ok.example.com`);
    assert.equal(hit.status, 200);
    assert.equal(hit.headers.get('content-type'), 'image/png');
    assert.equal(hit.headers.get('content-security-policy'), "default-src 'none'; sandbox");
    assert.equal(hit.headers.get('x-content-type-options'), 'nosniff');
    assert.match(hit.headers.get('cache-control') ?? '', /max-age=86400/);
    assert.deepEqual(Buffer.from(await hit.arrayBuffer()), PNG_BYTES);

    const bad = await fetch(`${base}/api/web/icon?host=127.0.0.1`);
    assert.equal(bad.status, 400);

    const miss = await fetch(`${base}/api/web/icon?host=miss.example.com`);
    assert.equal(miss.status, 404);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

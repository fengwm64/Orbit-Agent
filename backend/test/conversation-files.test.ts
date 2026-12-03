import assert from 'node:assert/strict';
import { once } from 'node:events';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ArtifactStore, MAX_ARTIFACT_BYTES } from '../src/artifacts/store.js';
import { BrowserDriver } from '../src/browser/driver.js';
import type { ComputerDriver } from '../src/computer/driver.js';
import { ConversationStore } from '../src/workspace/conversation-store.js';
import { createWorkspaceServer } from '../src/workspace/http-server.js';
import { prepareWorkspaceAgent } from '../src/workspace/prepare-agent.js';
import { SessionRegistry } from '../src/workspace/session-registry.js';
import { stubWeb } from './web-fixtures.js';

test('上传、消息、Pi 多模态上下文和交付卡片经过完整 HTTP / SDK 链路', { timeout: 20000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-files-'));
  const bodies: any[] = [];
  let deliverPath = '';
  const upstream = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    bodies.push(JSON.parse(body));
    const i = bodies.length;
    const item = i === 1 ? { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'artifact_deliver',
      arguments: JSON.stringify({ computerPath: deliverPath, title: '文档' }), status: 'completed' }
      : { type: 'message', id: 'msg_' + i, role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: '收到了', annotations: [] }] };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end([{ type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'resp_' + i, status: 'completed', output: [item] } },
    ].map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  const model = upstream.address(); assert(model && typeof model !== 'string');
  const workbench = join(root, 'workbench');
  const disk = new Map<string, Buffer>();
  let unavailable = false;
  let pauseWrite: (() => Promise<void>) | undefined;
  let purged = false;
  const computer = {
    bindingId: 'binding', mkdir: async () => {},
    async writeFileBytes(path: string, bytes: Blob, signal: AbortSignal) {
      await pauseWrite?.();
      if (unavailable) throw new Error('offline');
      signal.throwIfAborted();
      assert(bytes instanceof Blob);
      disk.set(path, Buffer.from(await bytes.arrayBuffer()));
      return this.bindingId;
    },
    async stat(path: string) { return { size: disk.get(path)!.length, isDirectory: () => false }; },
    async readFile(path: string) { return disk.get(path)!; }, dispose: async () => {}, purge: async () => { purged = true; disk.clear(); },
  };
  const config = { host: '127.0.0.1', port: 0, browserApplication: '', phoneAddress: '', phoneDevicePort: 0,
    phoneRequestTimeoutMs: 1000, eventRetention: 100, observationRetention: 10, heartbeatMs: 1000, maxRequestBytes: 10000 };
  const browser = { kind: 'browser' as const, label: '浏览器', endpoint: 'http://localhost' };
  const store = new ArtifactStore(join(root, 'artifacts'));
  const registry = new SessionRegistry({ root: workbench, model: 'gpt-6-luna', ...config, artifactStore: store,
    createComputer: () => computer as unknown as ComputerDriver,
    prepareAgent: (ws, signal, modelId, write, manager) => prepareWorkspaceAgent({
      apiKey: 'test', modelId, baseUrl: `http://127.0.0.1:${model.port}/v1`,
    }, { ...config, phoneDevice: { generation: 0 }, ensureDevice: async () => {}, web: stubWeb(),
      files: ws.files, sessionId: ws.summary().id, environments: { browser: {
        descriptor: browser, create: () => ({ kind: 'browser', descriptor: browser, beginTask() {}, async dispose() {},
          driver: new BrowserDriver({ baseUrl: browser.endpoint, token: '', viewport: { width: 800, height: 600 }, maxCommandsPerBatch: 3 }) }),
      } } }, signal, write, manager),
  });
  const app = createWorkspaceServer(registry, config, { libraryRoot: join(root, 'library') });
  app.server.listen(0, config.host); await once(app.server, 'listening');
  t.after(async () => { await app.close(); upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve())); await rm(root, { recursive: true, force: true }); });
  const address = app.server.address(); assert(address && typeof address !== 'string');
  const id = registry.list()[0].id;
  const base = `http://127.0.0.1:${address.port}/api/conversations/${id}`;
  const library = new URL('/api/library/files', base).href;
  const upload = (name: string, data: Uint8Array | string, mime: string, endpoint = base + '/uploads') => fetch(endpoint, {
    method: 'POST', body: typeof data === 'string' ? data : new Uint8Array(data),
    headers: { 'X-File-Name': encodeURIComponent(name), 'Content-Type': mime },
  });
  const post = (body: object, endpoint = base + '/messages') =>
    fetch(endpoint, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
  const send = async (body: object, endpoint?: string) => {
    const done = new Promise<void>(resolve => {
      const off = registry.subscribe(event => {
        if (event.event === 'workspace_state' && event.busy === false) { off(); resolve(); }
      });
    });
    const response = await post(body, endpoint);
    assert.equal(response.status, 202);
    await done;
    assert.equal(registry.get(id)!.state().status, 'completed');
    return (await response.json()).taskId;
  };

  assert.equal((await fetch(base + '/uploads', { method: 'POST', headers: { Origin: 'https://external.test' } })).status, 403);
  for (const endpoint of [base + '/uploads', library]) {
    const oversized = await new Promise<number | undefined>((resolve, reject) => {
      const req = httpRequest(endpoint, { method: 'POST', headers: {
        'X-File-Name': 'big', 'Content-Length': MAX_ARTIFACT_BYTES + 1,
      } }, res => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject); req.end();
    });
    assert.equal(oversized, 413);
    const chunked = await new Promise<number | undefined>((resolve, reject) => {
      const req = httpRequest(endpoint, { method: 'POST', headers: { 'X-File-Name': 'streamed.bin' } },
        res => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject);
      const chunk = Buffer.alloc(1024 * 1024);
      for (let size = 0; size < MAX_ARTIFACT_BYTES; size += chunk.length) req.write(chunk);
      req.end(Buffer.from([1]));
    });
    assert.equal(chunked, 413);
  }
  assert.deepEqual(await (await fetch(library)).json(), { files: [] });
  assert.equal((await store.list({ sessionId: id })).length, 0);
  assert.equal((await post({ attachments: [{}] })).status, 400);
  assert.equal((await post({ attachments: ['unknown'] })).status, 404);
  let started = 0;
  let bothStarted!: () => void;
  const occupied = new Promise<void>(resolve => { bothStarted = resolve; });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  pauseWrite = () => { if (++started === 2) bothStarted(); return gate; };
  const concurrent = [upload('one.txt', '1', 'text/plain'), upload('two.txt', '2', 'text/plain')];
  await occupied;
  try {
    assert.equal((await upload('third.txt', '3', 'text/plain')).status, 429);
    assert.equal((await upload('third.txt', '3', 'text/plain', library)).status, 429);
  }
  finally { release(); pauseWrite = undefined; }
  assert.deepEqual((await Promise.all(concurrent)).map(res => res.status), [201, 201]);
  const response = await upload('周 报.md', '# report', 'application/octet-stream');
  assert.equal(response.status, 201);
  const doc = await response.json();
  deliverPath = doc.sandboxPath;
  assert.equal(disk.get(deliverPath)?.toString(), '# report');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aTt0AAAAASUVORK5CYII=', 'base64');
  const imported = await upload('图.png', png, 'text/html', library);
  assert.equal(imported.status, 201);
  const original = await imported.json();
  assert.equal(original.mimeType, 'image/png');
  const reference = base + '/attachments/from-library';
  for (const body of [{}, { fileId: '' }, { fileId: 1 }, { fileId: original.fileId, extra: true }]) {
    assert.equal((await post(body, reference)).status, 400);
  }
  assert.equal((await post({ fileId: 'unknown' }, reference)).status, 404);
  const materialized = await post({ fileId: original.fileId }, reference);
  assert.equal(materialized.status, 201);
  const image = await materialized.json();
  assert.equal(image.libraryFileId, original.fileId);
  assert.equal(image.sha256, original.sha256);
  assert.deepEqual(disk.get(image.sandboxPath), png);
  assert.equal((await fetch(library + '/' + original.fileId, { method: 'DELETE' })).status, 204);
  assert.equal((await fetch(library + '/' + original.fileId, { method: 'DELETE' })).status, 404);
  assert.equal((await fetch(new URL(original.contentUrl, base))).status, 404);
  assert.deepEqual(Buffer.from(await (await fetch(new URL(image.contentUrl, base))).arrayBuffer()), png);
  const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
  const webpBytes = Buffer.from('RIFF0000WEBP');
  const jpeg = await (await upload('sample.jpeg', jpegBytes, 'application/octet-stream')).json();
  const webp = await (await upload('sample.webp', webpBytes, 'text/html')).json();
  const svg = await (await upload('图.svg', '<svg/>', 'image/svg+xml')).json();
  const gif = await (await upload('anim.gif', Buffer.from('GIF89a'), 'application/octet-stream')).json();
  unavailable = true;
  const html = await (await upload('page.html', '<p>hello</p>', 'text/html')).json();
  assert.equal(html.sandboxPath, undefined); assert.match(html.sandboxSyncError, /offline/);
  const content = (artifactId: string, inline = false) =>
    fetch(base + '/artifacts/' + artifactId + '/content' + (inline ? '?inline=1' : ''));
  const download = await content(doc.artifactId);
  assert.equal(download.headers.get('content-type'), 'text/markdown');
  assert.equal(await download.text(), '# report');
  assert.match(download.headers.get('content-disposition')!, /^attachment; filename="file.md"; filename\*=UTF-8''%/);
  for (const [file, mode] of [[doc, 'inline'], [image, 'inline'], [svg, 'attachment'], [html, 'attachment']] as const) {
    const result = await content(file.artifactId, true);
    assert(result.headers.get('content-disposition')?.startsWith(mode + ';'));
    assert.equal(result.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(result.headers.get('content-security-policy'), "sandbox; default-src 'none'");
    assert.equal(result.headers.get('cache-control'), 'private, no-store');
    await result.arrayBuffer();
  }
  for (const ext of ['cjs', 'mjs', 'js', 'html', 'htm', 'xhtml', 'svg', 'svgz', 'xml', 'bin', 'png', 'jpeg', 'webp', 'gif']) {
    const file = await (await upload('untrusted.' + ext, 'not an image', 'image/png')).json();
    assert.equal(file.previewable, false, ext);
    const res = await content(file.artifactId, true);
    assert.match(res.headers.get('content-disposition')!, /^attachment;/);
    await res.arrayBuffer();
  }
  const prefix = await fetch(base + '/artifacts/' + doc.artifactId + '/content?inline=1&maxBytes=3');
  assert.equal(prefix.headers.get('content-length'), '3');
  assert.equal(await prefix.text(), '# r');
  const ids = [doc, image, jpeg, webp, svg, html, gif].map(item => item.artifactId);
  const taskId = await send({ attachments: ids });
  const persisted = () => ConversationStore.load(join(workbench, id)).snapshot().events;
  const message = persisted().find(e => e.event === 'user_message')!;
  assert.equal((message.attachments as any[])[1].libraryFileId, original.fileId);
  assert.equal(message.text, '');
  assert.deepEqual((message.attachments as any[]).map(att => att.artifactId), ids);
  assert(!JSON.stringify(message).includes(png.toString('base64')));
  // 附件清单注入以 harness_context 事件留痕：确切清单正文 + 图片双轨报告（gif 不被模型支持 → 跳过）。
  const injection = persisted().find(e => e.event === 'harness_context' && e.kind === 'attachments')!;
  assert.equal(injection.summary, '7 附件 · 3 图内联 · 1 图跳过');
  assert.match(String(injection.text), /^附件清单（imageBlock 为随附图片的序号）：/);
  assert.deepEqual((injection.meta as { skippedImages?: unknown }).skippedImages,
    [{ name: 'anim.gif', reason: '模型不支持的图片类型（image/gif）' }]);
  assert.equal((injection.meta as { inlineImages?: number }).inlineImages, 3);
  const input = bodies[0].input.find((entry: any) => entry.role === 'user').content;
  assert.deepEqual(input.filter((part: any) => part.type === 'input_image').map((part: any) => part.image_url),
    ['data:image/png;base64,' + png.toString('base64'), 'data:image/jpeg;base64,' + jpegBytes.toString('base64'),
      'data:image/webp;base64,' + webpBytes.toString('base64')]);
  const text = input.find((part: any) => part.type === 'input_text').text;
  for (const value of [...ids, deliverPath, doc.name]) assert(text.includes(value));
  const manifest = JSON.parse(text.split('\n').find((line: string) => line.startsWith('[{"artifactId"')));
  for (const [file, bytes, block] of [[jpeg, jpegBytes, 2], [webp, webpBytes, 3]] as const) {
    const row = manifest.find((item: { artifactId: string }) => item.artifactId === file.artifactId);
    assert.equal(row.imageBlock, block);
    assert.equal(row.mimeType, file.mimeType);
    assert.equal(row.sandboxPath, file.sandboxPath);
    assert.deepEqual(disk.get(row.sandboxPath), bytes);
  }
  const delivery = persisted().find(e => e.event === 'tool_execution_end' && e.tool === 'artifact_deliver')!;
  assert.equal(delivery.isError, false);
  const listed = (await (await fetch(base + '/artifacts')).json()).artifacts;
  assert(listed.some((entry: any) => entry.artifactId === (delivery.result as any).artifactId &&
    entry.source === 'computer_file' && entry.delivered));
  const other = registry.create().workspace.summary().id;
  const foreign = base.replace(id, other);
  assert.equal((await fetch(foreign + '/artifacts/' + doc.artifactId + '/content')).status, 404);
  assert.equal((await post({ attachments: [doc.artifactId] }, foreign + '/messages')).status, 404);
  const save = (conversation: string, artifactId: string) => conversation + '/artifacts/' + artifactId + '/save-to-library';
  assert.equal((await post({}, save(foreign, doc.artifactId))).status, 404);
  const saved = await post({}, save(base, (delivery.result as any).artifactId));
  assert.equal(saved.status, 201);
  const favorite = await saved.json();
  const favoriteUrl = new URL(favorite.contentUrl, base);
  assert.equal(await (await fetch(favoriteUrl)).text(), '# report');
  const failedSync = await (await post({ fileId: favorite.fileId }, reference)).json();
  assert.match(failedSync.sandboxSyncError, /offline/);
  assert.equal(await (await fetch(new URL(failedSync.contentUrl, base))).text(), '# report');
  for (const endpoint of [library, reference, save(base, doc.artifactId)]) {
    assert.equal((await fetch(endpoint, { method: 'POST', headers: { Origin: 'https://other.test' } })).status, 403);
  }
  assert.equal((await fetch(library + '/' + favorite.fileId, { method: 'DELETE', headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  for (const ext of ['html', 'svg', 'js', 'png']) {
    const res = await upload('Untrusted.' + ext, '<tag/>', 'text/plain', library);
    assert.equal(res.status, 201);
    const item = await res.json();
    const prefix = await fetch(new URL(item.contentUrl + '?inline=1&maxBytes=3', base));
    assert.match(prefix.headers.get('content-disposition')!, /^attachment;/);
    assert.equal(prefix.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(prefix.headers.get('content-security-policy'), "sandbox; default-src 'none'");
    assert.equal(await prefix.text(), '<ta');
  }
  const results = (await (await fetch(library + '?q=TRUSTED')).json()).files;
  // 四个不同扩展名上传了相同字节内容，资料库按 sha256 合并并保留最新文件名。
  assert.equal(results.length, 1);
  assert.equal(results[0].name, 'Untrusted.png');
  const preview = await fetch(favoriteUrl.href + '?inline=1&maxBytes=3');
  assert.match(preview.headers.get('content-disposition')!, /^inline;/);
  assert.equal(await preview.text(), '# r');
  assert.equal((await fetch(favoriteUrl.href + '?maxBytes=0')).status, 400);
  await store.grant(id, doc.artifactId, other);
  assert.equal((await post({}, save(foreign, doc.artifactId))).status, 201);
  assert.equal(await (await fetch(foreign + '/artifacts/' + doc.artifactId + '/content')).text(), '# report');
  assert.deepEqual((await (await fetch(foreign + '/artifacts')).json()).artifacts, []);
  await send({ prompt: '下一轮' });
  assert(!JSON.stringify(bodies.at(-1).input).includes(png.toString('base64')));
  assert(JSON.stringify(bodies.at(-1).input).includes(doc.artifactId));
  await send({ prompt: '修改正文' }, base + '/messages/' + taskId + '/regenerate');
  const edited = persisted().filter(e => e.event === 'user_message');
  assert.equal(edited.length, 1);
  assert.deepEqual((edited[0].attachments as any[]).map(item => item.artifactId), ids);
  assert(JSON.stringify(bodies.at(-1).input).includes(png.toString('base64')));

  const otherFile = await store.put({ sessionId: other }, 'keep.txt', Buffer.from('keep'), { environment: 'host' });
  await store.grant(other, otherFile.artifactId, id);
  let writing!: () => void;
  const active = new Promise<void>(resolve => { writing = resolve; });
  const draining = new Promise<void>(resolve => { release = resolve; });
  pauseWrite = () => { writing(); return draining; };
  unavailable = false;
  const pending = upload('in-flight.txt', 'pending', 'text/plain');
  await active;
  const deletion = registry.delete(id);
  try {
    assert.equal((await post({ fileId: favorite.fileId }, reference)).status, 404);
    assert.equal((await upload('late.txt', 'late', 'text/plain')).status, 404);
  } finally { release(); }
  assert.equal((await pending).status, 409);
  assert.equal(await deletion, other);
  assert.equal(purged, true);
  assert.equal(await (await fetch(favoriteUrl)).text(), '# report');
  await assert.rejects(access(join(root, 'artifacts', id)), { code: 'ENOENT' });
  assert.equal((await fetch(foreign + '/artifacts/' + doc.artifactId + '/content')).status, 404);
  assert.deepEqual((await store.list({ sessionId: other }))[0].grants, []);
});

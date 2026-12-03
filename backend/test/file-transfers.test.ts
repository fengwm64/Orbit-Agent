import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { ReadStream } from 'node:fs';
import { access, mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { harnessConfig } from '../src/app/harness-config.js';
import { ArtifactStore } from '../src/artifacts/store.js';
import { LibraryStore } from '../src/library/store.js';
import { createWorkspaceServer } from '../src/workspace/http-server.js';
import { SessionRegistry } from '../src/workspace/session-registry.js';

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'orbit-transfer-'));
  const store = new ArtifactStore(join(root, 'artifacts'));
  const libraryRoot = join(root, 'library');
  const library = new LibraryStore(libraryRoot);
  const config = { host: '127.0.0.1', port: 0, browserApplication: '', phoneAddress: '', phoneDevicePort: 0,
    phoneRequestTimeoutMs: 1000, eventRetention: 100, observationRetention: 10, heartbeatMs: 1000, maxRequestBytes: 10000 };
  const registry = new SessionRegistry({ ...config, artifactStore: store, root: join(root, 'workbench'), model: 'test',
    prepareAgent: async () => { throw new Error('unexpected model call'); } });
  const app = createWorkspaceServer(registry, config, { libraryRoot });
  app.server.listen(0, config.host);
  await once(app.server, 'listening');
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
  const address = app.server.address();
  assert(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port + '/api';
  const sessionId = registry.list()[0].id;
  const convo = base + '/conversations/' + sessionId;
  const entry = await store.put({ sessionId }, 'doc.txt', Buffer.from('abc'), { environment: 'host' });
  async function* source() { yield Buffer.from('abc'); }
  const original = await library.put('doc.txt', source());
  const artifact = convo + '/artifacts/' + entry.artifactId;
  const lib = base + '/library/files';
  return { root, store, libraryRoot, sessionId, artifactDir: join(root, 'artifacts', sessionId), entry, original, convo,
    artifactContent: artifact + '/content', libraryContent: lib + '/' + original.fileId + '/content', lib,
    save: (signal?: AbortSignal) => fetch(artifact + '/save-to-library', { method: 'POST', signal }),
    attach: (signal?: AbortSignal) => fetch(convo + '/attachments/from-library', {
      method: 'POST', body: JSON.stringify({ fileId: original.fileId }), signal }),
  };
}

// Keep real file handles and the HTTP pipeline, controlling only when source bytes become available.
function pauseReads(t: TestContext, store: ArtifactStore | typeof LibraryStore, started: (stream: ReadStream) => void) {
  if (store instanceof ArtifactStore) {
    const open = store.openStream.bind(store);
    return t.mock.method(store, 'openStream', async (...args: Parameters<typeof open>) => {
      const file = await open(...args);
      if (file) file.stream._read = () => started(file.stream);
      return file;
    });
  }
  const open = LibraryStore.prototype.openStream;
  return t.mock.method(LibraryStore.prototype, 'openStream', async function(this: LibraryStore, ...args: Parameters<typeof open>) {
    const file = await open.call(this, ...args);
    if (file) file.stream._read = () => started(file.stream);
    return file;
  });
}

test('两条复制路由在客户端断连时关闭源流、清除暂存、释放全部写槽', { timeout: 10000 }, async t => {
  const files = await setup(t);
  let enter!: (stream: ReadStream) => void;
  const started = () => new Promise<ReadStream>(resolve => { enter = resolve; });
  pauseReads(t, files.store, stream => enter(stream));
  pauseReads(t, LibraryStore, stream => enter(stream));
  const controller = new AbortController();
  const closed = [];
  const requests = [];
  for (const copy of [files.attach, files.save]) {
    const ready = started();
    requests.push(assert.rejects(copy(controller.signal), { name: 'AbortError' }));
    closed.push(once(await ready, 'close'));
  }
  const upload = () => fetch(files.lib, { method: 'POST', headers: { 'X-File-Name': 'ok' }, body: 'ok' });
  assert.equal((await upload()).status, 429);
  controller.abort();
  await Promise.all([...requests, ...closed]);
  await t.waitFor(async () => {
    assert.deepEqual(new Set(await readdir(files.artifactDir)), new Set(['manifest.json', files.entry.artifactId]));
    assert.deepEqual(new Set(await readdir(files.libraryRoot)), new Set(['manifest.json', files.original.fileId]));
  });
  assert.deepEqual((await files.store.list(files)).map(entry => entry.artifactId), [files.entry.artifactId]);
  assert.deepEqual(await new LibraryStore(files.libraryRoot).list(), [files.original]);
  assert.equal((await upload()).status, 201);
});

test('删除会话拒绝新收藏并等待在途收藏退出，其他损坏清单保留并记录告警', { timeout: 10000 }, async t => {
  const files = await setup(t);
  const broken = join(files.root, 'artifacts', 'broken');
  await mkdir(broken);
  await writeFile(join(broken, 'manifest.json'), '{');
  const warn = t.mock.method(console, 'warn', () => {});
  const open = files.store.openStream.bind(files.store);
  let entered!: () => void, release!: () => void;
  const active = new Promise<void>(resolve => { entered = resolve; });
  const paused = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(files.store, 'openStream', async (...args: Parameters<typeof open>) => {
    const file = await open(...args);
    entered(); await paused;
    return file;
  });
  const saving = files.save();
  await active;
  const deleting = fetch(files.convo, { method: 'DELETE' });
  try {
    await t.waitFor(async () => assert.equal((await fetch(files.convo + '/artifacts')).status, 404));
    assert.equal((await files.save()).status, 404);
    await access(join(files.artifactDir, files.entry.artifactId));
  } finally { release(); }
  assert.equal((await saving).status, 409);
  assert.equal((await deleting).status, 200);
  assert(warn.mock.calls.some(call => JSON.stringify(call.arguments).includes(join(broken, 'manifest.json'))));
  await access(join(broken, 'manifest.json'));
  await assert.rejects(access(files.artifactDir), { code: 'ENOENT' });
  assert.deepEqual(await new LibraryStore(files.libraryRoot).list(), [files.original]);
});

test('资料库预览与工件下载共用独立读槽，断连和源流错误均释放槽位', { timeout: 10000 }, async t => {
  const files = await setup(t);
  const streams: ReadStream[] = [];
  const paused = pauseReads(t, files.store, stream => streams.push(stream));
  const limit = harnessConfig.attachments.maxConcurrentReads;
  const controller = new AbortController();
  const reads = Array.from({ length: limit }, () => assert.rejects(fetch(files.artifactContent, { signal: controller.signal })));
  await t.waitFor(() => assert.equal(streams.length, limit));
  assert.equal((await fetch(files.libraryContent + '?inline=1')).status, 429);
  assert.equal((await fetch(files.artifactContent)).status, 429);
  assert.equal((await fetch(files.lib, { method: 'POST', headers: { 'X-File-Name': 'ok' }, body: 'ok' })).status, 201);
  streams[0].destroy(new Error('broken stream'));
  await t.waitFor(async () => assert.equal(await (await fetch(files.libraryContent)).text(), 'abc'));
  controller.abort();
  await Promise.all(reads);
  paused.mock.restore();
  await t.waitFor(() => assert(streams.every(stream => stream.closed)));
  assert.equal(await (await fetch(files.artifactContent)).text(), 'abc');
});

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';
import { FileTooLarge, MAX_ARTIFACT_BYTES } from '../src/artifacts/file-storage.js';
import { LibraryStore } from '../src/library/store.js';

async function* chunks(data: Buffer) { yield data.subarray(0, 2); yield data.subarray(2); }

test('独立实例共享资料库，流式签名、并发登记和删除保持清单与文件一致', async t => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-library-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const library = new LibraryStore(root);
  const other = new LibraryStore(root);
  const pngA = Buffer.from('89504e470d0a1a0a01', 'hex');
  const pngB = Buffer.from('89504e470d0a1a0a02', 'hex');
  const [a, b] = await Promise.all([library.put('../图.PNG', chunks(pngA)), other.put('../图.PNG', chunks(pngB))]);
  assert.equal(a.name, '图.PNG');
  assert(a.previewable && a.isImage);
  assert.equal(a.sha256, createHash('sha256').update(pngA).digest('hex'));
  assert.deepEqual(new Set([a.safeName, b.safeName]), new Set(['file.PNG', 'file-2.PNG']));
  assert.equal((await other.list('FILE')).length, 2);
  const opened = await library.openStream(a.fileId);
  assert(opened);
  const [removed, , c] = await Promise.all([other.delete(a.fileId), library.delete(b.fileId), library.put('C', chunks(pngA))]);
  assert(removed);
  assert.deepEqual(await buffer(opened.stream), pngA);
  assert.deepEqual(await other.list(), [c]);
  assert.deepEqual(new Set(await readdir(root)), new Set(['manifest.json', c.fileId]));
});

test('相同内容重复上传时合并为新文件名且不占用额外磁盘空间', async t => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-library-dedup-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new LibraryStore(root);
  const content = Buffer.from('same payload content');
  const first = await store.put('旧报告.txt', chunks(content));
  const second = await store.put('新报告.md', chunks(content));
  assert.equal(second.fileId, first.fileId);
  assert.equal(second.name, '新报告.md');
  assert.equal(second.safeName, 'file.md');
  assert.equal(second.sha256, first.sha256);
  const listed = await store.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].name, '新报告.md');
  assert.deepEqual(new Set(await readdir(root)), new Set(['manifest.json', first.fileId]));
  const opened = await store.openStream(second.fileId);
  assert(opened);
  assert.deepEqual(await buffer(opened.stream), content);
});

test('中断和超限的流不会留下文件或清单记录', async t => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-library-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new LibraryStore(root);
  async function* broken() { yield Buffer.from('partial'); throw new Error('disconnected'); }
  async function* oversized() {
    const chunk = Buffer.alloc(1024 * 1024);
    for (let total = 0; total <= MAX_ARTIFACT_BYTES; total += chunk.length) yield chunk;
  }
  await assert.rejects(store.put('broken', broken()), /disconnected/);
  await assert.rejects(store.put('large', oversized()), FileTooLarge);
  assert.deepEqual(await readdir(root), []);
});

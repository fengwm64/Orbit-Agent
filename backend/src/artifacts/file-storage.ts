import { waitWithSignal } from '../runtime/abort.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

export const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;
export class FileTooLarge extends Error {
  constructor() { super('上传内容超过 64MiB 上限。'); }
}

export async function writeMeasuredFile(path: string, chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const hash = createHash('sha256');
  const head = Buffer.alloc(12);
  let bytes = 0;
  async function* measured() {
    for await (const chunk of chunks) {
      signal?.throwIfAborted();
      if (bytes + chunk.length > MAX_ARTIFACT_BYTES) throw new FileTooLarge();
      if (bytes < head.length) head.set(chunk.subarray(0, head.length - bytes), bytes);
      bytes += chunk.length;
      hash.update(chunk);
      yield chunk;
    }
  }
  await writeFile(path, measured(), { flag: 'wx', signal });
  return { bytes, head: head.subarray(0, bytes), sha256: hash.digest('hex') };
}

const writes = new Map<string, Promise<void>>();

export async function withManifestWrite<T>(path: string, operation: () => Promise<T>, signal?: AbortSignal) {
  const key = resolve(path);
  const previous = writes.get(key) ?? Promise.resolve();
  let release!: () => void;
  const turn = new Promise<void>(done => { release = done; });
  const tail = previous.then(() => turn);
  writes.set(key, tail);
  try {
    await waitWithSignal(previous, signal);
    signal?.throwIfAborted();
    return await operation();
  } finally {
    release();
    void tail.then(() => { if (writes.get(key) === tail) writes.delete(key); });
  }
}

export async function writeManifestFile(path: string, manifest: unknown, signal?: AbortSignal) {
  const tmp = path + '.' + randomUUID() + '.tmp';
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(tmp, JSON.stringify(manifest, null, 2), { encoding: 'utf8', signal });
    signal?.throwIfAborted();
    await rename(tmp, path);
  } finally { await rm(tmp, { force: true }); }
}

export type ByteRange = { start: number; end: number };

export async function openFileStream<T>(path: string, meta: T, range?: ByteRange) {
  if (range && (!Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) ||
      range.start < 0 || range.end < range.start)) throw new Error('无效的读取区间。');
  const handle = await open(path, 'r').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (!handle) return;
  try {
    const { size } = await handle.stat();
    const start = Math.min(range?.start ?? 0, size);
    const end = Math.min(range?.end ?? size - 1, size - 1);
    const length = Math.max(0, end - start + 1);
    const stream = handle.createReadStream(length ? { start, end } : { start: size });
    return { meta, stream, size, length };
  } catch (error) { await handle.close(); throw error; }
}

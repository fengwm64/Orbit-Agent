import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { videoArguments, ensureScrcpy, readMirrorConfig } from '../src/mirror/runtime.mjs';

test('投屏固定为只读、无音频，设备和视频参数来自调用方', async () => {
  const { video } = await readMirrorConfig();
  const args = videoArguments('device with spaces', video);
  assert.ok(args.includes('--serial=device with spaces'));
  assert.ok(args.includes('--no-control'));
  assert.ok(args.includes('--no-audio'));
  assert.ok(args.includes(`--max-size=${video.maxSize}`));
  assert.ok(args.includes(`--max-fps=${video.maxFps}`));
  assert.ok(args.includes(`--video-bit-rate=${video.bitRate}`));
});

test('安装校验后发布缓存，后续不下载；损坏下载不会发布且清理临时文件', async t => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-mirror-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = 'scrcpy-fixture';
  await mkdir(join(root, directory));
  await writeFile(join(root, directory, 'scrcpy'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const archive = join(root, 'fixture.tar.gz');
  execFileSync('tar', ['-czf', archive, '-C', root, directory]);
  const bytes = await readFile(archive);
  const download = t.mock.method(globalThis, 'fetch', async () => new Response(bytes));
  const config = {
    version: 'fixture', downloadTimeoutMs: 1000,
    releases: { [`${process.platform}-${process.arch}`]: {
      directory, url: 'https://example.invalid/fixture.tar.gz',
      sha256: createHash('sha256').update(bytes).digest('hex'),
    } },
  };
  const cacheDirectory = join(root, 'cache');
  const options = { config, cacheDirectory, log() {} };
  const binary = await ensureScrcpy(options);
  assert.equal(await readFile(binary, 'utf8'), '#!/bin/sh\nexit 0\n');
  assert.equal(await ensureScrcpy(options), binary);
  assert.equal(download.mock.callCount(), 1);
  assert.deepEqual(await readdir(cacheDirectory), [directory]);

  download.mock.mockImplementation(async () => new Response('corrupted archive'));
  const failedCache = join(root, 'failed-cache');
  await assert.rejects(ensureScrcpy({ ...options, cacheDirectory: failedCache }), /SHA-256/);
  assert.deepEqual(await readdir(failedCache), []);
});

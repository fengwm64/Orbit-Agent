import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { copyFile, mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { videoArguments, ensureScrcpy, readMirrorConfig } from '../src/mirror/runtime.mjs';

const phoneLauncher = fileURLToPath(new URL('../../Orbit-Phone.command', import.meta.url));
const mirrorEntry = fileURLToPath(new URL('../src/mirror.mjs', import.meta.url));
const adbTransport = fileURLToPath(new URL('../src/transport/adb.mjs', import.meta.url));

async function stagePhoneLauncher(t) {
  const root = await mkdtemp(join(tmpdir(), 'orbit-phone-launcher-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'host', 'src', 'transport'), { recursive: true });
  await Promise.all([
    copyFile(phoneLauncher, join(root, 'Orbit-Phone.command')),
    copyFile(mirrorEntry, join(root, 'host', 'src', 'mirror.mjs')),
    copyFile(adbTransport, join(root, 'host', 'src', 'transport', 'adb.mjs')),
  ]);
  return join(root, 'Orbit-Phone.command');
}

async function runPhoneLauncher(path, ...args) {
  return await new Promise((resolve, reject) => {
    const child = spawn('/bin/zsh', [path, ...args]);
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', code => resolve({ code, stdout, stderr }));
  });
}

test('缺少 host 依赖时帮助仍可用，实际投屏给出安装提示', async t => {
  const launcher = await stagePhoneLauncher(t);
  for (const argument of ['--help', '-h']) {
    const result = await runPhoneLauncher(launcher, argument);
    assert.equal(result.code, 0);
    assert.match(result.stdout, /^用法：npm run mirror -- \[--serial <设备>] \[--binary <scrcpy 路径>]/);
    assert.equal(result.stderr, '');
  }

  const result = await runPhoneLauncher(launcher);
  assert.notEqual(result.code, 0);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '缺少 phone-runtime/host 依赖。首次使用请在项目根目录执行：npm --prefix phone-runtime/host ci\n');
});

test('投屏 TOML 配置保留精确平台键与发行包信息', async () => {
  const { version, releases } = await readMirrorConfig();
  assert.equal(version, '5.0.1');
  assert.deepEqual(Object.keys(releases).sort(), ['darwin-arm64', 'darwin-x64']);
  assert.equal(releases['darwin-arm64'].directory, 'scrcpy-macos-aarch64-v5.0.1');
  assert.equal(releases['darwin-x64'].sha256, '31a5467a9e907f162b093267cbbab1276b15c6e709c2ea8159566a8d165beb50');
});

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

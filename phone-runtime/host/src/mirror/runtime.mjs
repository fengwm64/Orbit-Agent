import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { parseTomlConfig } from '../toml.mjs';

const exec = promisify(execFile);

export function verifyArchive(bytes, expectedHash) {
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== expectedHash) throw new Error('scrcpy 下载文件的 SHA-256 校验失败，未安装。');
}

/** 固定官方版本；临时下载与解压成功后才发布缓存，不保留压缩包。 */
export async function ensureScrcpy({ config, cacheDirectory, binary, log = console.info }) {
  if (binary) {
    const path = resolve(binary);
    await access(path, constants.X_OK);
    return path;
  }
  const release = config.releases[`${process.platform}-${process.arch}`];
  if (!release) throw new Error('此平台请先安装 scrcpy，再用 --binary <可执行文件路径> 启动。');
  const directory = join(cacheDirectory, release.directory);
  const executable = join(directory, 'scrcpy');
  try {
    await access(executable, constants.X_OK);
    return executable;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  await mkdir(cacheDirectory, { recursive: true });
  const staging = await mkdtemp(join(cacheDirectory, '.download-'));
  try {
    log(`首次启动：下载官方 scrcpy ${config.version} 便携包并校验，之后直接复用。`);
    const response = await fetch(release.url, { signal: AbortSignal.timeout(config.downloadTimeoutMs) });
    if (!response.ok) throw new Error(`scrcpy 下载失败：HTTP ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    verifyArchive(bytes, release.sha256);
    const archive = join(staging, 'scrcpy.tar.gz');
    await writeFile(archive, bytes);
    await exec('tar', ['-xzf', archive, '-C', staging]);
    await access(join(staging, release.directory, 'scrcpy'), constants.X_OK);
    await rename(join(staging, release.directory), directory);
    return executable;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export function videoArguments(serial, video) {
  return [
    `--serial=${serial}`,
    `--window-title=${video.title}`,
    '--no-control',
    '--no-audio',
    `--max-size=${video.maxSize}`,
    `--max-fps=${video.maxFps}`,
    `--video-bit-rate=${video.bitRate}`,
  ];
}

export async function readMirrorConfig() {
  return parseTomlConfig(await readFile(new URL('./config.toml', import.meta.url), 'utf8'), 'mirror/config.toml');
}

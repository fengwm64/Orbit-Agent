import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const launcherSource = fileURLToPath(new URL('../../Orbit-Workspace.command', import.meta.url));
const configSource = new URL('../ui.config.toml', import.meta.url);
const smolTomlDirectory = fileURLToPath(new URL('../node_modules/smol-toml/', import.meta.url));

async function stagedLauncher(t: { after: (fn: () => Promise<void>) => void }, source: string) {
  const root = await mkdtemp(join(tmpdir(), 'orbit-workspace-launcher-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const backend = join(root, 'backend');
  await mkdir(join(backend, 'node_modules'), { recursive: true });
  await Promise.all([
    copyFile(launcherSource, join(root, 'Orbit-Workspace.command')),
    writeFile(join(backend, 'ui.config.toml'), source),
    symlink(smolTomlDirectory, join(backend, 'node_modules', 'smol-toml'), 'dir'),
  ]);
  return join(root, 'Orbit-Workspace.command');
}

async function runLauncher(path: string) {
  return await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn('/bin/zsh', [path, '--help']);
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', code => resolve({ code, stdout, stderr }));
  });
}

test('启动器在 lsof、隧道或设备操作前拒绝非法 host 与端口', async t => {
  const current = await readFile(configSource, 'utf8');
  for (const [from, to, expected] of [
    ['port = 4331', 'port = 0', 'port 必须是 1 到 65535 的安全整数。'],
    ['host = "127.0.0.1"', 'host = "localhost"', '当前工作台仅支持监听 127.0.0.1。'],
  ]) {
    const launcher = await stagedLauncher(t, current.replace(from, to));
    const result = await runLauncher(launcher);
    assert.notEqual(result.code, 0);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.doesNotMatch(result.stderr, /redroid|adb|lsof/);
  }
});

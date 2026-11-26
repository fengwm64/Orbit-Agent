import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { harnessConfig } from '../src/app/harness-config.js';
import { loadUiConfig } from '../src/app/ui-config.js';

const uiConfigModule = fileURLToPath(new URL('../src/app/ui-config.ts', import.meta.url));
const tomlModule = fileURLToPath(new URL('../src/app/toml.ts', import.meta.url));
const uiConfigSource = new URL('../ui.config.toml', import.meta.url);
const smolTomlDirectory = fileURLToPath(new URL('../node_modules/smol-toml/', import.meta.url));

async function loadStagedUiConfig(t: { after: (fn: () => Promise<void>) => void }, source: string) {
  const root = await mkdtemp(join(tmpdir(), 'orbit-ui-config-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = join(root, 'src', 'app');
  await Promise.all([
    mkdir(app, { recursive: true }),
    mkdir(join(root, 'node_modules'), { recursive: true }),
  ]);
  await Promise.all([
    copyFile(uiConfigModule, join(app, 'ui-config.ts')),
    copyFile(tomlModule, join(app, 'toml.ts')),
    writeFile(join(root, 'ui.config.toml'), source),
    symlink(smolTomlDirectory, join(root, 'node_modules', 'smol-toml'), 'dir'),
  ]);
  const staged = await import(pathToFileURL(join(app, 'ui-config.ts')).href);
  return await staged.loadUiConfig();
}

test('运行时 TOML 配置保留联网、重试、语音和标题设置', async () => {
  assert.deepEqual(harnessConfig.retry, { maxRetries: 3, baseDelayMs: 2000, maxAgentDelayMs: 60000 });
  assert.deepEqual(harnessConfig.web.search, { defaultCount: 5, maxCount: 8 });

  const ui = await loadUiConfig();
  assert.equal(ui.asr?.endpoint, 'https://api.deepseek.com/v1/tools/asr');
  assert.equal(ui.asr?.maxAudioBytes, 8388608);
  assert.equal(ui.titleGeneration?.model, 'deepseek-flash');
  assert.equal(ui.titleGeneration?.prompt,
    '你是会话标题生成器。请根据用户的首条任务请求，生成一个尽量简短的中文会话标题：不超过 10 个汉字，捕捉核心动作或目标，可在关键处保留 App 名或专有名词。不要复述无关细节，不要写成完整句子。只输出标题正文，不要引号、Markdown、编号、前缀或任何解释。');
});

test('工作台配置在创建服务前拒绝非本机 host 与非法端口', async t => {
  const source = await readFile(uiConfigSource, 'utf8');
  await assert.rejects(loadStagedUiConfig(t, source.replace('host = "127.0.0.1"', 'host = "localhost"')), /仅支持监听 127\.0\.0\.1/);
  for (const port of ['0', '-1', '4331.5', '65536']) {
    await assert.rejects(loadStagedUiConfig(t, source.replace('port = 4331', `port = ${port}`)), /port 必须是 1 到 65535 的安全整数/);
  }
});

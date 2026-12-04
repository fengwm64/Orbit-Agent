import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadModelConfig, modelProvider, configureRuntime, type ModelConfig } from '../src/app/model-config.js';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { InMemoryCredentialStore, InMemoryModelsStore } from '@earendil-works/pi-ai';

function withToml(content: string, run: (path: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-model-config-'));
  const path = join(dir, 'models.toml');
  writeFileSync(path, content);
  try { run(path); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('按 provider 分组解析，模型字段继承 Pi 内置定义，api 锁定 openai-responses', () => {
  const config = loadModelConfig();
  assert.equal(config.defaultApi, 'openai-responses');
  assert.deepEqual(config.entries.map(entry => `${entry.provider}/${entry.id}`), [
    'openai/gpt-6-luna', 'openai/gpt-5.6-terra', 'deepseek/deepseek-flash',
    'moonshotai/kimi-k3', 'xiaomi/mimo-v2.6-flash', 'minimax/MiniMax-M3.1-Flash',
  ]);
  for (const entry of config.entries) {
    assert.equal(entry.api, 'openai-responses');
    assert.equal(entry.cost.input > 0, true, `${entry.id} 应有回退到的内置价格`);
    assert.equal(entry.definition.api, 'openai-responses');
  }
  assert.equal(config.providerOf.get('gpt-6-luna'), 'openai');
  assert.equal(config.providerOf.get('deepseek-flash'), 'deepseek');
});

test('contextWindow/maxTokens 与 thinkingLevelMap 回退内置，name 显示名生效', () => {
  const config = loadModelConfig();
  const terra = config.entries.find(entry => entry.id === 'gpt-5.6-terra')!;
  const terraDef = terra.definition as unknown as Record<string, unknown>;
  assert.equal(terraDef.contextWindow, 272000, '未在 TOML 覆盖时取 Pi 内置值');
  assert.equal(terraDef.maxTokens, 128000, '未在 TOML 覆盖时取 Pi 内置值');
  assert.equal((terraDef.thinkingLevelMap as Record<string, unknown>).minimal, null, '沿用 Pi 内置档位映射，不用 TOML 覆盖');
  const mimo = config.entries.find(entry => entry.id === 'mimo-v2.6-flash')!;
  const mimoDef = mimo.definition as unknown as Record<string, unknown>;
  assert.equal(mimoDef.contextWindow, 1048576, '未在 TOML 覆盖时取 Pi 内置值');
  assert.equal(mimoDef.maxTokens, 131072, '未在 TOML 覆盖时取 Pi 内置值');
  assert.deepEqual(config.entries.map(entry => entry.definition.name), [
    'GPT-6-Luna', 'GPT-5.6-Terra', 'DeepSeek-Flash', 'Kimi-K3', 'MiMo-V2.6-Flash', 'MiniMax-M3.1-Flash',
  ], 'name 用工作台友好显示名');
});

test('价格省略时回退 Pi 内置表，含 tiers；TOML 显式字段覆盖内置', () => {
  const config = loadModelConfig();
  const luna = config.entries.find(entry => entry.id === 'gpt-6-luna')!;
  assert.equal(luna.cost.input, 0.1);
  assert.equal(luna.cost.output, 0.5);
  assert(luna.cost.tiers && luna.cost.tiers.length > 0, 'gpt-6-luna 的内置阶梯价应被保留');

  withToml(`
    [defaults]
    api = "openai-responses"
    [[providers.openai.models]]
    id = "gpt-6-luna"
    [providers.openai.models.cost]
    input = 0.9
  `, path => {
    const overridden = loadModelConfig(path);
    const entry = overridden.entries[0];
    assert.equal(entry.cost.input, 0.9, 'TOML 写的价格应覆盖内置');
    assert.equal(entry.cost.output, 0.5, '未写的字段仍回退内置');
    assert(entry.cost.tiers && entry.cost.tiers.length > 0, 'tiers 未被 TOML 覆盖时应保留内置');
  });
});

test('内置目录没有的模型明确报错', () => {
  withToml(`
    [[providers.openai.models]]
    id = "not-in-catalog"
  `, path => assert.throws(() => loadModelConfig(path), /找不到/));
});

test('configureRuntime 按 provider 注入模型，保留 api/cost/tiers 与内置字段', async () => {
  const config: ModelConfig = loadModelConfig();
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(), refreshOnCreate: false,
  });
  await configureRuntime(runtime, config, { apiKey: 'test-key', baseUrl: 'https://gateway.example/v1' });
  for (const entry of config.entries) {
    const model = runtime.getModel(entry.provider, entry.id);
    assert(model, `${entry.provider}/${entry.id} 应可在运行时取到`);
    assert.equal(model.api, 'openai-responses');
    assert.equal(model.cost.input, entry.cost.input);
    assert.equal(model.baseUrl, 'https://gateway.example/v1');
  }
  const luna = runtime.getModel('openai', 'gpt-6-luna')!;
  assert(luna.cost.tiers && luna.cost.tiers.length > 0, '运行时模型应保留内置 tiers');
  assert(luna.thinkingLevelMap, '运行时模型应保留内置 thinkingLevelMap');
});

test('modelProvider 对未配置模型报错', () => {
  const config = loadModelConfig();
  assert.equal(modelProvider(config, 'deepseek-flash'), 'deepseek');
  assert.throws(() => modelProvider(config, 'unknown-model'), /未在 models.toml 中配置/);
});

test('defaultThinkingLevel 为 deepseek-flash 配置为 high，非法值或不支持档位报错', () => {
  const config = loadModelConfig();
  const deepseek = config.entries.find(entry => entry.id === 'deepseek-flash')!;
  const luna = config.entries.find(entry => entry.id === 'gpt-6-luna')!;
  assert.equal(deepseek.defaultThinkingLevel, 'high');
  assert.equal(luna.defaultThinkingLevel, undefined);
  assert.equal((deepseek.definition as unknown as Record<string, unknown>).defaultThinkingLevel, undefined);

  withToml(`
    [[providers.deepseek.models]]
    id = "deepseek-flash"
    defaultThinkingLevel = "turbo"
  `, path => assert.throws(() => loadModelConfig(path), /defaultThinkingLevel 无效/));

  withToml(`
    [[providers.deepseek.models]]
    id = "deepseek-flash"
    defaultThinkingLevel = "medium"
  `, path => assert.throws(() => loadModelConfig(path), /不在该模型支持的档位/));
});

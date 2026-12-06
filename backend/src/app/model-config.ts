import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { getSupportedThinkingLevels, type AnyModel, type ModelCost } from '@earendil-works/pi-ai';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { ProviderModelConfig } from '@earendil-works/pi-coding-agent';
import { isThinkingLevel, type ThinkingLevel } from '../agent/thinking.js';
import { backendDirectory } from './config.js';

export interface ModelConfigEntry {
  id: string;
  provider: string;
  api: string;
  cost: ModelCost;
  defaultThinkingLevel?: ThinkingLevel;
  /** 完整继承 Pi 内置定义后覆盖用户字段，用于注入 registerProvider。 */
  definition: ProviderModelConfig;
}

export interface ModelConfig {
  entries: ModelConfigEntry[];
  /** modelId -> provider，供各调用点替换硬编码 provider。 */
  providerOf: ReadonlyMap<string, string>;
  defaultApi: string;
}

const modelConfigPath = join(backendDirectory, 'models.toml');

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function positive(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
    throw new Error(`models.toml: ${field} 必须是非负有限数。`);
  return value;
}

/** cost 可整体或按字段覆盖；未写的字段回退内置，内置也没有则报错。 */
function resolveCost(provider: string, id: string, builtIn: AnyModel | undefined, raw: unknown): ModelCost {
  const base = builtIn?.cost;
  const table = isRecord(raw) ? raw : {};
  const rate = (field: 'input' | 'output' | 'cacheRead' | 'cacheWrite') => {
    const own = table[field];
    if (own !== undefined) return positive(own, `cost.${field}`);
    const inherited = base?.[field];
    if (inherited === undefined)
      throw new Error(`models.toml: ${provider}/${id} 的 cost.${field} 未在 TOML 或 Pi 内置价格表中配置。`);
    return inherited;
  };
  const cost: ModelCost = {
    input: rate('input'), output: rate('output'),
    cacheRead: rate('cacheRead'), cacheWrite: rate('cacheWrite'),
  };
  const tiers = table.tiers ?? base?.tiers;
  if (tiers !== undefined) cost.tiers = tiers as ModelCost['tiers'];
  return cost;
}

/** 解析 models.toml：模型字段继承 Pi 内置定义，价格 TOML 优先、否则回退内置。 */
export function loadModelConfig(path: string = modelConfigPath, { includeOffline = false } = {}): ModelConfig {
  const doc = parseToml(readFileSync(path, 'utf8')) as Record<string, unknown>;
  const defaults = isRecord(doc.defaults) ? doc.defaults : {};
  const defaultApi = typeof defaults.api === 'string' ? defaults.api : 'openai-responses';
  const providers = isRecord(doc.providers) ? doc.providers : {};
  const catalog = builtinModels();
  const entries: ModelConfigEntry[] = [];
  const providerOf = new Map<string, string>();

  for (const [provider, providerRaw] of Object.entries(providers)) {
    const models = isRecord(providerRaw) && Array.isArray(providerRaw.models) ? providerRaw.models : [];
    for (const modelRaw of models) {
      if (!isRecord(modelRaw)) throw new Error(`models.toml: ${provider} 的模型条目必须是对象。`);
      const id = modelRaw.id;
      if (typeof id !== 'string' || !id.trim()) throw new Error(`models.toml: ${provider} 的模型缺少 id。`);
      const { catalogId = id, offlineOnly = false } = modelRaw;
      if (typeof offlineOnly !== 'boolean') throw new Error(`models.toml: ${provider}/${id} 的 offlineOnly 必须是布尔值。`);
      if (typeof catalogId !== 'string' || !catalogId.trim()) {
        throw new Error(`models.toml: ${provider}/${id} 的 catalogId 必须是非空字符串。`);
      }
      const builtIn = catalog.getModel(provider, catalogId);
      if (!builtIn || builtIn.type !== 'chat')
        throw new Error(`models.toml: Pi 内置目录中找不到 ${provider}/${catalogId}，当前不支持自定义模型。`);
      const api = typeof modelRaw.api === 'string' ? modelRaw.api : defaultApi;
      const cost = resolveCost(provider, id, builtIn, modelRaw.cost);
      // 去掉内置 baseUrl：registerProvider 的 provider 级 baseUrl 才会生效（统一走自建网关）。
      const { baseUrl: _ignored, ...inherited } = builtIn;
      const definition = { ...inherited, id, api, cost } as ProviderModelConfig;
      const editable = definition as unknown as Record<string, unknown>;
      for (const field of ['name', 'reasoning', 'input', 'contextWindow', 'maxTokens', 'thinkingLevelMap', 'promptCache', 'inputLimits', 'compat'] as const) {
        if (modelRaw[field] !== undefined) editable[field] = modelRaw[field];
      }
      let defaultThinkingLevel: ThinkingLevel | undefined;
      if (modelRaw.defaultThinkingLevel !== undefined) {
        if (!isThinkingLevel(modelRaw.defaultThinkingLevel)) {
          throw new Error(`models.toml: ${provider}/${id} 的 defaultThinkingLevel 无效：${String(modelRaw.defaultThinkingLevel)}。`);
        }
        const supported = getSupportedThinkingLevels(definition as unknown as Parameters<typeof getSupportedThinkingLevels>[0]);
        if (!supported.includes(modelRaw.defaultThinkingLevel)) {
          throw new Error(`models.toml: ${provider}/${id} 的 defaultThinkingLevel (${modelRaw.defaultThinkingLevel}) 不在该模型支持的档位 [${supported.join(', ')}] 内。`);
        }
        defaultThinkingLevel = modelRaw.defaultThinkingLevel;
      }
      if (providerOf.has(id)) throw new Error(`models.toml: 模型 id ${id} 重复配置（${providerOf.get(id)} 与 ${provider}）。`);
      providerOf.set(id, provider);
      if (!offlineOnly || includeOffline) {
        entries.push({ id, provider, api, cost, ...(defaultThinkingLevel ? { defaultThinkingLevel } : {}), definition });
      }
    }
  }
  if (entries.length === 0) throw new Error('models.toml: 没有配置任何模型。');
  return { entries, providerOf: new Map(entries.map(entry => [entry.id, entry.provider])), defaultApi };
}

/** 返回某模型所属 provider；未配置的模型明确报错。 */
export function modelProvider(config: ModelConfig, modelId: string): string {
  const provider = config.providerOf.get(modelId);
  if (!provider) throw new Error(`模型 ${modelId} 未在 models.toml 中配置。`);
  return provider;
}

/** 默认路径配置的进程内缓存：启动后模型配置不变，避免切模型时反复读盘。 */
let cachedDefaultConfig: ModelConfig | undefined;
function defaultConfig(): ModelConfig {
  return cachedDefaultConfig ??= loadModelConfig();
}

/** 便捷入口：取某模型的 provider（用于只有 modelId 的调用点）。 */
export function providerForModel(modelId: string): string {
  return modelProvider(defaultConfig(), modelId);
}

/** 把配置注入 ModelRuntime：每个 provider 用同一网关地址与密钥，模型按 provider 分组注册。 */
export async function configureRuntime(
  runtime: ModelRuntime,
  config: ModelConfig,
  options: { apiKey: string; baseUrl: string },
): Promise<void> {
  const byProvider = new Map<string, ProviderModelConfig[]>();
  for (const entry of config.entries) {
    const list = byProvider.get(entry.provider) ?? [];
    list.push(entry.definition);
    byProvider.set(entry.provider, list);
  }
  for (const [provider, models] of byProvider) {
    runtime.registerProvider(provider, { baseUrl: options.baseUrl, api: config.defaultApi, models });
    await runtime.setRuntimeApiKey(provider, options.apiKey);
  }
}

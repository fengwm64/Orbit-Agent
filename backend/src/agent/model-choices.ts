import { getSupportedThinkingLevels, InMemoryCredentialStore, InMemoryModelsStore } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { configureRuntime, loadModelConfig } from '../app/model-config.js';
import { thinkingLevels as projectThinkingLevels, type ThinkingLevel } from './thinking.js';

export interface ModelChoice {
  id: string; name: string; api?: string; input?: readonly string[];
  /** 该模型在 UI 档位词表中实际支持的思考强度；顺序与 thinkingLevels 一致。 */
  thinkingLevels: ThinkingLevel[];
  /** 是否支持 fast 模式（service_tier=fast）；仅 openai provider 的 GPT 模型。 */
  supportsFast: boolean;
}

/** 只列 models.toml 中配置的模型，用 Pi 校验定义；不发送模型请求或读取全局凭据。 */
export async function loadModelChoices(defaultModel: string, options: { apiKey: string; baseUrl: string }): Promise<ModelChoice[]> {
  const config = loadModelConfig();
  const ids = [...new Set<string>([defaultModel, ...config.providerOf.keys()])];
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(), refreshOnCreate: false,
  });
  await configureRuntime(runtime, config, options);
  return ids.map(id => {
    const provider = config.providerOf.get(id);
    if (!provider) throw new Error(`默认模型 ${id} 未在 models.toml 中配置。`);
    const model = runtime.getModel(provider, id);
    if (!model) throw new Error(`模型 ${provider}/${id} 没有有效的 Pi 定义。`);
    // Pi 的支持档位可能含 UI 词表之外的 max；只暴露 UI 六档内的交集，顺序固定。
    const supported = getSupportedThinkingLevels(model);
    const thinkingLevels = projectThinkingLevels.filter(level => supported.includes(level));
    return { id: model.id, name: model.name, api: model.api, input: model.input, thinkingLevels,
      // 与 create-session 的注入条件一致：只有 openai-responses 才真正写 service_tier。
      supportsFast: provider === 'openai' && model.api === 'openai-responses' };
  });
}

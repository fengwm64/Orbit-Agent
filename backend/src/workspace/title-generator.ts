import { contentText, InMemoryCredentialStore, InMemoryModelsStore, type ModelsSimpleStreamOptions } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { join } from 'node:path';
import { backendDirectory, type AppConfig } from '../app/config.js';

export interface TitleGenerationConfig {
  model: string;
  prompt: string;
  timeoutMs: number;
  maxTokens: number;
  maxTitleLength: number;
  reasoning?: ModelsSimpleStreamOptions['reasoning'];
}
export type TitleGenerator = (prompt: string, signal: AbortSignal) => Promise<string>;

/** 无工具的一次性小模型请求，不创建 AgentSession，也不进入任何会话上下文。 */
export async function createTitleGenerator(config: AppConfig, options: TitleGenerationConfig): Promise<TitleGenerator> {
  if (!options.model.trim() || !options.prompt.trim()) throw new Error('标题模型和提示词不能为空。');
  for (const [name, value] of Object.entries({ timeoutMs: options.timeoutMs, maxTokens: options.maxTokens, maxTitleLength: options.maxTitleLength })) {
    if (!Number.isInteger(value) || value <= 0) throw new Error(`标题配置 ${name} 必须是正整数。`);
  }
  const runtime = await ModelRuntime.create({
    modelsPath: join(backendDirectory, 'models.json'), credentials: new InMemoryCredentialStore(),
    modelsStore: new InMemoryModelsStore(), refreshOnCreate: false,
  });
  runtime.registerProvider('openai', { baseUrl: config.baseUrl });
  await runtime.setRuntimeApiKey('openai', config.apiKey);
  const model = runtime.getModel('openai', options.model);
  if (!model) throw new Error(`标题模型 ${options.model} 没有有效的 Pi 定义。`);

  return async (prompt, signal) => {
    const reply = await runtime.completeSimple(model, {
      systemPrompt: options.prompt,
      messages: [{ role: 'user', content: prompt, timestamp: Date.now() }],
    }, {
      signal, timeoutMs: options.timeoutMs, maxTokens: options.maxTokens,
      maxRetries: 0, reasoning: options.reasoning ?? 'low', toolChoice: 'none',
    });
    if (reply.stopReason !== 'stop') throw new Error(reply.errorMessage || `标题生成失败：${reply.stopReason}`);
    return normalizeTitle(contentText(reply.content), options.maxTitleLength);
  };
}

export function normalizeTitle(value: string, maximum: number) {
  const cleaned = value.replace(/[*_`#]/g, '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim()
    .replace(/^(?:标题|会话标题)\s*[:：]\s*/i, '')
    .replace(/^(?:["'“‘「『【]+)/, '').replace(/(?:["'”’」』】]+)$/, '')
    .replace(/[。！？；\s]+$/g, '');
  if (!cleaned) throw new Error('标题模型返回了空标题。');
  return Array.from(cleaned).slice(0, maximum).join('');
}

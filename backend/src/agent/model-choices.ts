import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { InMemoryCredentialStore, InMemoryModelsStore } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { backendDirectory } from '../app/config.js';

export interface ModelChoice { id: string; name: string; api?: string; input?: readonly string[] }

/** 只列项目显式配置的模型，使用 Pi 校验模型定义；不发送模型请求或读取全局凭据。 */
export async function loadModelChoices(defaultModel: string): Promise<ModelChoice[]> {
  const modelsPath = join(backendDirectory, 'models.json');
  const config = JSON.parse(await readFile(modelsPath, 'utf8'));
  const provider = config.providers?.openai;
  const ids = [...new Set<string>([defaultModel, ...Object.keys(provider?.modelOverrides ?? {}),
    ...(provider?.models ?? []).map((model: { id: string }) => model.id)])];
  const runtime = await ModelRuntime.create({ modelsPath, credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(), refreshOnCreate: false });
  return ids.map(id => {
    const model = runtime.getModel('openai', id);
    if (!model) throw new Error(`项目中配置的模型 ${id} 没有有效的 Pi 定义。`);
    return { id: model.id, name: model.name, api: model.api, input: model.input };
  });
}

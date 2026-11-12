import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import type { AppConfig } from '../app/config.js';
import { backendDirectory } from '../app/config.js';
import { systemPrompt } from './system-prompt.js';
import { withSessionAffinity } from './session-affinity.js';
import { type ContextStrategy } from './context/config.js';
import { projectContext } from './context/project.js';
import { ModelInputDiagnostics } from '../diagnostics/model-input.js';
import type { EventWriter } from './events.js';

export interface SessionOptions {
  thinkingLevel?: import("./thinking.js").ThinkingLevel;
  contextStrategy?: ContextStrategy;
  onDiagnostic?: EventWriter;
}

/** 创建独立内存会话，显式声明模型、资源和工具。 */
export async function createOrbitSession(config: AppConfig, tools: ToolDefinition[], options: SessionOptions = {}) {
  const policy = { strategy: 'unified' as const };
  const diagnostics = new ModelInputDiagnostics(policy.strategy, options.onDiagnostic);
  const agentDir = await mkdtemp(join(tmpdir(), 'orbit-backend-'));
  try {
    const runtime = await ModelRuntime.create({
      authPath: join(agentDir, 'auth.json'),
      modelsPath: join(backendDirectory, 'models.json'),
    });
    const providerId = 'openai';
    runtime.registerProvider(providerId, {
      baseUrl: config.baseUrl,
    });
    await runtime.setRuntimeApiKey(providerId, config.apiKey);
    const model = runtime.getModel(providerId, config.modelId);
    if (!model) throw new Error(`Pi 内置目录和 backend/models.json 中均未找到 ${config.modelId}。`);

    const settings = SettingsManager.inMemory({
      images: { autoResize: false },
      compaction: { enabled: false },
      retry: { enabled: false },
    });
    const resources = new DefaultResourceLoader({
      cwd: backendDirectory,
      agentDir,
      settingsManager: settings,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPromptOverride: () => systemPrompt,
      appendSystemPromptOverride: () => [],
    });
    await resources.reload();

    const { session } = await createAgentSession({
      cwd: backendDirectory,
      agentDir,
      model,
      modelRuntime: runtime,
      thinkingLevel: options.thinkingLevel ?? 'medium',
      tools: tools.map(tool => tool.name),
      customTools: tools,
      resourceLoader: resources,
      sessionManager: SessionManager.inMemory(backendDirectory),
      settingsManager: settings,
    });

    const stream = diagnostics.wrap(withSessionAffinity(session.agent.streamFunction));
    session.agent.streamFunction = (model, context, streamOptions) => stream(model, context, {
      ...streamOptions, onPayload: async (payload, providerModel) => {
        const body = await streamOptions?.onPayload?.(payload, providerModel) ?? payload;
        if (model.api === 'openai-responses') originalImageDetail(body);
        return body;
      },
    });

    const previousFinish = session.agent.finishTurn;
    session.agent.finishTurn = async (turn, signal) => {
      const failure = turn.toolResults.flatMap(result => result.content).find(part => part.type === 'text' && (() => {
        try { return JSON.parse(part.text).stopTask === true; } catch { return false; }
      })());
      if (failure?.type === 'text') throw new Error(`观察失败，任务已停止；不要重做动作。${failure.text}`);
      return await previousFinish?.(turn, signal) || undefined;
    };

    const previousTransform = session.agent.transformContext;
    session.agent.transformContext = async (messages, signal) => {
      const original = previousTransform ? await previousTransform(messages, signal) : messages;
      const projected = projectContext(original);
      diagnostics.observeProjection(original, projected);
      return projected;
    };
    const unsubscribe = session.subscribe(event => {
      if (event.type === 'message_end' && event.message.role === 'assistant') diagnostics.observeUsage(event.message);
    });

    return {
      session,
      contextPolicy: policy,
      get model() { return session.model!; },
      async dispose() {
        try {
          unsubscribe();
          session.dispose();
        } finally {
          await rm(agentDir, { recursive: true, force: true });
        }
      },
    };
  } catch (error) {
    await rm(agentDir, { recursive: true, force: true });
    throw error;
  }
}

function originalImageDetail(value: unknown): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach(originalImageDetail);
    return;
  }
  const part = value as Record<string, unknown>;
  if (part.type === 'input_image') part.detail = 'original';
  else Object.values(part).forEach(originalImageDetail);
}

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type CustomEntry,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import type { FetchFunction } from '@earendil-works/pi-ai';
import type { AppConfig } from '../app/config.js';
import { backendDirectory } from '../app/config.js';
import { configureRuntime, loadModelConfig, modelProvider } from '../app/model-config.js';
import { systemPrompt } from './system-prompt.js';
import { withSessionAffinity } from './session-affinity.js';
import { harnessConfig } from '../app/harness-config.js';
import { applyToolLoopWarnings, detectToolLoop, loopWarningText } from './context/tool-loop.js';
import { ContextProjector, type ContextProjectionState } from './context/project.js';
import { ModelInputDiagnostics } from '../diagnostics/model-input.js';
import { compactionExtension } from './compaction.js';
import type { TraceScope } from '../trace/trace-uri.js';
import type { RunKey } from '../subagent/types.js';
import { createErrorRecoveryTracker } from '../memory/signals.js';
import type { EventWriter } from './events.js';

export interface SessionOptions {
  systemPrompt?: string;
  memorySecrets?: readonly string[];
  traceScope?: { kind: TraceScope; id: string };
  compactionAnchors?: () => readonly RunKey[];
  thinkingLevel?: import("./thinking.js").ThinkingLevel;
  onDiagnostic?: EventWriter;
  /** 工作台显式传入文件型会话；测试和一次性 CLI 可继续使用内存会话。 */
  sessionManager?: SessionManager;
  /** fast 模式的实时开关：每次请求前读取，openai-responses 时经 onPayload 注入 service_tier=fast。 */
  serviceTier?: () => 'fast' | undefined;
}

/** 创建独立内存会话，显式声明模型、资源和工具。 */
export async function createOrbitSession(config: AppConfig, tools: ToolDefinition[], options: SessionOptions = {}) {
  const diagnostics = new ModelInputDiagnostics(options.onDiagnostic);
  const agentDir = await mkdtemp(join(tmpdir(), 'orbit-backend-'));
  try {
    const runtime = await ModelRuntime.create({ authPath: join(agentDir, 'auth.json') });
    const modelConfig = loadModelConfig();
    const modelEntry = modelConfig.entries.find(entry => entry.id === config.modelId);
    await configureRuntime(runtime, modelConfig, { apiKey: config.apiKey, baseUrl: config.baseUrl });
    const model = runtime.getModel(modelProvider(modelConfig, config.modelId), config.modelId);
    if (!model) throw new Error(`Pi 内置目录和 backend/models.toml 中均未找到 ${config.modelId}。`);

    const settings = SettingsManager.inMemory({
      // 截图由手机端按 720P 预算输出，后端原样透传；关闭 SDK 自动缩放，避免任何二次处理。
      images: { autoResize: false },
      compaction: {
        enabled: harnessConfig.compaction.enabled,
        reserveTokens: harnessConfig.compaction.reserveTokens,
        keepRecentTokens: harnessConfig.compaction.keepRecentTokens,
      },
      retry: { enabled: true, ...harnessConfig.retry },
    });
    let session!: AgentSession;
    let compactionError: unknown;
    const resources = new DefaultResourceLoader({
      cwd: backendDirectory,
      agentDir,
      settingsManager: settings,
      noExtensions: true,
      extensionFactories: [compactionExtension(() => session, options.compactionAnchors, error => { compactionError = error; })],
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPromptOverride: () => options.systemPrompt ?? systemPrompt,
      appendSystemPromptOverride: () => [],
    });
    await resources.reload();

    ({ session } = await createAgentSession({
      cwd: backendDirectory,
      agentDir,
      model,
      modelRuntime: runtime,
      thinkingLevel: options.thinkingLevel ?? modelEntry?.defaultThinkingLevel ?? 'medium',
      tools: tools.map(tool => tool.name),
      customTools: tools,
      resourceLoader: resources,
      sessionManager: options.sessionManager ?? SessionManager.inMemory(backendDirectory),
      settingsManager: settings,
    }));

    // SDK 原生 onPayload 扩展点：由 agent-loop 作为 streamFn 的 options 传入，无需覆盖 streamFunction。
    // fast 模式在此写入 service_tier：Pi 1.4.0 的 streamSimple 不把 serviceTier 透传给 buildParams，
    // 只能由 onPayload 在编码后的请求体上补字段（计费倍率因此不会由 SDK 自动叠加，见下）。
    session.agent.onPayload = payload => {
      if (model.api === 'openai-responses') {
        originalImageDetail(payload);
        if (options.serviceTier?.() === 'fast') (payload as Record<string, unknown>).service_tier = 'fast';
      }
      return payload;
    };
    session.agent.streamFunction = diagnostics.wrap(withSessionAffinity(withSocketErrorDetails(session.agent.streamFunction)));

    const previousFinish = session.agent.finishTurn;
    session.agent.finishTurn = async (turn, signal) => {
      const failure = turn.toolResults.find(result =>
        (result.details as { stopTask?: boolean } | undefined)?.stopTask === true);
      if (failure) {
        const details = failure.details as { observationError?: unknown };
        const error = details.observationError;
        const message = typeof error === 'string' ? error : (error as { message?: string } | undefined)?.message ?? '';
        throw new Error(`观察失败，任务已停止；不要重做动作。${message}`);
      }
      return await previousFinish?.(turn, signal) || undefined;
    };

    const projectionEntryType = 'orbit_context_projection';
    const projectionEntry = () => session.sessionManager.getBranch().findLast((entry): entry is CustomEntry =>
      entry.type === 'custom' && entry.customType === projectionEntryType);
    const initialCheckpoint = projectionEntry();
    let checkpointId = initialCheckpoint?.id;
    let projector = new ContextProjector(readProjectionState(initialCheckpoint), undefined, options.traceScope);
    let lastSeenMessageCount = session.agent.state.messages.length;
    const emittedLoopCallIds = new Set<string>();
    const previousTransform = session.agent.transformContext;
    session.agent.transformContext = async (messages, signal) => {
      const original = previousTransform ? await previousTransform(messages, signal) : messages;
      const currentCheckpoint = projectionEntry();
      if (messages.length < lastSeenMessageCount || currentCheckpoint?.id !== checkpointId) {
        projector = new ContextProjector(readProjectionState(currentCheckpoint), undefined, options.traceScope);
        checkpointId = currentCheckpoint?.id;
        if (messages.length < lastSeenMessageCount) emittedLoopCallIds.clear();
      }
      lastSeenMessageCount = messages.length;
      const previous = projector.snapshot();
      const { messages: projectedContext, decision } = projector.project(original, session.model);
      if (decision.triggered) {
        checkpointId = session.sessionManager.appendCustomEntry(projectionEntryType, projector.snapshot());
      }
      if (decision.mode === 'watermark_sweep') {
        const {
          reason, imageWatermarkBefore, domWatermarkBefore, bashWatermarkBefore,
          reclaimedImages, reclaimedSnapshots, reclaimedBashOutputs, reclaimedEstimatedTokens,
          estimatedContextTokens, contextBudgetTokens, maxUnprunedImages, cacheRatio,
        } = decision;
        const reclaimedParts = [`${reclaimedImages} 图`, `${reclaimedSnapshots} 份大快照`];
        if (reclaimedBashOutputs > 0) reclaimedParts.push(`${reclaimedBashOutputs} 份命令输出`);
        options.onDiagnostic?.('harness_context', {
          kind: 'context_projection', title: '上下文水位线投影',
          summary: `清理 ${reclaimedParts.join(' · ')}（约 ${reclaimedEstimatedTokens} tok）`,
          note: '为平衡缓存命中率与上下文容量，在水位线处一次性占位回收旧截图、大体积旧 DOM 快照与较长旧命令输出，之后恢复追加。',
          meta: {
            reason, previousImageWatermark: previous.imageWatermarkBefore, imageWatermarkBefore,
            previousDomWatermark: previous.domWatermarkBefore, domWatermarkBefore,
            previousBashWatermark: previous.bashWatermarkBefore, bashWatermarkBefore,
            reclaimedImages, reclaimedSnapshots, reclaimedBashOutputs,
            reclaimedEstimatedTokens, estimatedContextTokens, contextBudgetTokens, maxUnprunedImages, cacheRatio,
          },
        });
      }
      // 循环警告既注入模型上下文，也以 harness_context 事件发布，供时间线展示注入正文。
      const detection = detectToolLoop(projectedContext, harnessConfig.loopDetection.repeatThreshold);
      for (const warning of detection.warnings) {
        if (emittedLoopCallIds.has(detection.latestCallId)) continue;
        emittedLoopCallIds.add(detection.latestCallId);
        options.onDiagnostic?.('harness_context', {
          kind: 'loop_warning', title: '循环提醒', summary: `${warning.tool} ×${warning.consecutiveCalls}`,
          text: loopWarningText(warning),
          note: '提醒文本追加到最近一次工具结果的请求副本中，供模型自查。',
          meta: { tool: warning.tool, consecutiveCalls: warning.consecutiveCalls },
        });
      }
      const projected = applyToolLoopWarnings(projectedContext, detection);
      diagnostics.observeProjection(original, projected, decision);
      return projected;
    };
    const trackRecovery = createErrorRecoveryTracker(session.sessionManager, [config.apiKey, ...(options.memorySecrets ?? [])],
      error => console.error('记忆恢复信号写入失败', error));
    const unsubscribe = session.subscribe(event => {
      trackRecovery(event);
      if (event.type === 'message_end' && event.message.role === 'assistant') diagnostics.observeUsage(event.message);
      if (event.type === 'compaction_end') {
        const result = event.result;
        const error = compactionError;
        compactionError = undefined;
        if (!result || event.aborted) {
          if (error) options.onDiagnostic?.('compaction_failed', { message: error instanceof Error ? error.message : String(error) });
          return;
        }
        queueMicrotask(() => {
          projector = new ContextProjector(undefined, undefined, options.traceScope);
          checkpointId = session.sessionManager.appendCustomEntry(projectionEntryType, projector.snapshot());
          lastSeenMessageCount = session.agent.state.messages.length;
          emittedLoopCallIds.clear();
          options.onDiagnostic?.('harness_context', {
            kind: 'compaction', title: '上下文压缩',
            summary: `${result.tokensBefore} → ${result.estimatedTokensAfter ?? '未知'} tok`,
            meta: { reason: event.reason, tokensBefore: result.tokensBefore, tokensAfter: result.estimatedTokensAfter },
          });
        });
      }
    });

    return {
      session,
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

function readProjectionState(entry: CustomEntry | undefined): ContextProjectionState | undefined {
  if (!entry) return undefined;
  const state = entry.data as Partial<ContextProjectionState> | undefined;
  const protectedIndexes = state?.protectedUserImageIndexes ?? [];
  if (state?.version !== 1 ||
      typeof state.imageWatermarkBefore !== 'number' || !Number.isSafeInteger(state.imageWatermarkBefore) || state.imageWatermarkBefore < 0 ||
      typeof state.domWatermarkBefore !== 'number' || !Number.isSafeInteger(state.domWatermarkBefore) || state.domWatermarkBefore < 0 ||
      typeof state.bashWatermarkBefore !== 'number' || !Number.isSafeInteger(state.bashWatermarkBefore) || state.bashWatermarkBefore < 0 ||
      !Array.isArray(state.tailPrunedCallIds) || state.tailPrunedCallIds.some(id => typeof id !== 'string') ||
      !Array.isArray(protectedIndexes) || protectedIndexes.some(index => typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0)) {
    throw new Error('Orbit 会话中的上下文投影状态无效。');
  }
  return {
    version: 1,
    imageWatermarkBefore: state.imageWatermarkBefore,
    domWatermarkBefore: state.domWatermarkBefore,
    bashWatermarkBefore: state.bashWatermarkBefore,
    tailPrunedCallIds: state.tailPrunedCallIds,
    protectedUserImageIndexes: protectedIndexes,
  };
}

function withSocketErrorDetails(stream: AgentSession['agent']['streamFunction']): AgentSession['agent']['streamFunction'] {
  return (model, context, options) => {
    const baseFetch = options?.fetch ?? globalThis.fetch;
    const fetchWithDetails: FetchFunction = async (input, init) => {
      let response: Response;
      try {
        response = await baseFetch(input, init);
      } catch (error) {
        throw preserveSocketError(error);
      }
      if (!response.body) return response;
      const reader = response.body.getReader();
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const { done, value } = await reader.read();
            if (done) controller.close();
            else controller.enqueue(value);
          } catch (error) {
            controller.error(preserveSocketError(error));
          }
        },
        cancel: reason => reader.cancel(reason),
      });
      return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    };
    return stream(model, context, { ...options, fetch: fetchWithDetails });
  };
}

/** 保留 fetch/Undici 的原始错误、cause 与 socket code，同时让 SDK 重试分类仍能识别原文。 */
function preserveSocketError(error: unknown): Error {
  if (!(error instanceof Error)) return new Error(String(error));
  const details = [`${error.name}: ${error.message}`];
  if (error.cause instanceof Error) details.push(`${error.cause.name}: ${error.cause.message}`);
  else if (error.cause !== undefined) details.push(String(error.cause));
  for (const value of [error, error.cause]) {
    const code = (value as { code?: unknown } | undefined)?.code;
    if (typeof code === 'string' || typeof code === 'number') details.push(`code=${code}`);
  }
  error.message = [...new Set(details)].join(' | ');
  return error;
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

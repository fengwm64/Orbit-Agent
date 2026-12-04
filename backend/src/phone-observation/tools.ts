import type { EnvironmentControlGate } from '../environment/control-gate.js';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { PhoneActionQueue } from '../devices/phone-action-queue.js';
import { createPhoneActionTools, phoneDragMetadata, phoneInputMetadata, phoneKeyMetadata, phoneScrollMetadata } from '../tools/phone-actions.js';
import { createPhoneAppTools, phoneAppsMetadata, phoneOpenAppMetadata } from '../tools/phone-apps.js';
import { createPhoneObserveTools, phoneObserveMetadata, phoneTapMetadata } from '../tools/phone-observe.js';
import type { ToolMetadata } from '../tools/tool-metadata.js';
import { ObservationRuntime } from './runtime.js';
import { withObservationPolicy } from '../tools/observed-tool.js';
import type { ObservedToolMetadata } from '../tools/tool-metadata.js';

/** 连接/网络特征的消息：补充 redroid 场景的重建指引（与 browser 恢复指引同风格）。 */
export function looksLikeConnectionFailure(message: string): boolean {
  return /fetch failed|econnrefused|etimedout|econnreset|ehostunreach|enetunreach|timeout|timed out|socket|forward|tunnel|超时|连接/i.test(message);
}

/** phone_unavailable 的指引文本：连接类失败追加 redroid 重建线索，非连接失败保持原文。 */
function phoneUnavailableText(message: string): string {
  const base = `手机不可用：${message}。可先用联网工具完成能完成的部分，或请用户处理手机连接。`;
  return looksLikeConnectionFailure(message)
    ? `${base}redroid 场景：工作台设备保障会自动重建隧道与 ADB 转发；若持续失败，请用户在工作台切换/重选设备触发恢复，或检查 SSH 隧道（127.0.0.1:15555）与无障碍绑定。`
    : base;
}

/** 纯装配：观察策略由各 tools/*.ts 的 observation 声明，横切逻辑只在 withObservationPolicy。 */
export function createUnifiedPhoneTools(phone: PhoneActionQueue, observations: ObservationRuntime): ToolDefinition[] {
  const tools = [...createPhoneObserveTools(observations), ...createPhoneActionTools(phone, observations), ...createPhoneAppTools(phone)];
  return tools.map(tool => {
    const policy = (tool as unknown as ObservedToolMetadata).observation;
    return policy ? withObservationPolicy(tool, policy, (signal, options) => observations.observe(signal, options)) : tool;
  });
}

/** 与真实手机工具一致的注册顺序；声明只从各自 tools/*.ts 的 metadata 投影。 */
const deferredMetadata: ToolMetadata[] = [
  phoneObserveMetadata, phoneTapMetadata, phoneKeyMetadata, phoneInputMetadata,
  phoneScrollMetadata, phoneDragMetadata, phoneAppsMetadata, phoneOpenAppMetadata,
];

/** 懒加载运行时的最小结构化接口：phone-observation 不依赖 agent/ 的具体实现。 */
export interface LazyPhoneRuntime {
  runInFlight<T>(operation: () => Promise<T>): Promise<T>;
  tool(name: string, signal?: AbortSignal): Promise<ToolDefinition>;
}

/**
 * 懒加载代理：声明与真实工具一致，首次执行才建立设备连接。
 * 真实工具内部仍走 withObservationPolicy，代理不再包装观察，避免双重后观察。
 */
export function createDeferredPhoneTools(handle: LazyPhoneRuntime, controlGate?: EnvironmentControlGate,
  runPhone?: <T>(signal: AbortSignal | undefined, operation: () => Promise<T>) => Promise<T>): ToolDefinition[] {
  return deferredMetadata.map((metadata): ToolDefinition => ({
    ...metadata,
    executionMode: 'sequential',
    async execute(requestId, params, signal, update, context) {
      const run = (tookOver = false) => {
        if (tookOver && metadata.name !== 'phone_observe' && metadata.name !== 'phone_list_apps') {
          const message = '用户在执行前接管并操作了手机，屏幕状态可能已变化。请先调用 phone_observe 观察最新画面，再决定下一步操作。';
          return { isError: true, content: [{ type: 'text' as const, text: message }],
            details: { summary: { status: 'rejected', dispatchAttempted: false, error: { code: 'user_took_over', message } } } };
        }
        return handle.runInFlight(async () => {
          let tool: ToolDefinition;
          try {
            tool = await handle.tool(metadata.name, signal);
          } catch (error) {
            signal?.throwIfAborted();
            // 初始化失败是可恢复的 rejected：不终止任务，模型可继续联网或求助。
            const failure = { code: 'phone_unavailable', message: error instanceof Error ? error.message : String(error) };
            return {
              isError: true,
              content: [{ type: 'text' as const, text: phoneUnavailableText(failure.message) }],
              details: { summary: { status: 'rejected', dispatchAttempted: false, error: failure },
                status: 'rejected', dispatchAttempted: false, error: failure },
            };
          }
          return tool.execute(requestId, params, signal, update, context);
        });
      };
      const execute = (tookOver: boolean) => runPhone ? runPhone(signal, async () => run(tookOver)) : run(tookOver);
      return controlGate ? controlGate.runForAgent('phone', signal, execute) : execute(false);
    },
  }));
}

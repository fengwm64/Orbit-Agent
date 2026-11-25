import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { PhoneActionQueue } from '../devices/phone-action-queue.js';
import { createPhoneActionTools, phoneDragMetadata, phoneInputMetadata, phoneKeyMetadata, phoneScrollMetadata } from '../tools/phone-actions.js';
import { createPhoneAppTools, phoneAppsMetadata, phoneOpenAppMetadata } from '../tools/phone-apps.js';
import { createPhoneObserveTools, phoneObserveMetadata, phoneTapMetadata } from '../tools/phone-observe.js';
import type { PhoneRuntimeHandle } from '../agent/phone-runtime-handle.js';
import type { ToolMetadata } from '../tools/tool-metadata.js';
import { ObservationRuntime } from './runtime.js';
import { withObservationPolicy } from '../tools/observed-tool.js';
import type { ObservedToolMetadata } from '../tools/tool-metadata.js';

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

/**
 * 懒加载代理：声明与真实工具一致，首次执行才建立设备连接。
 * 真实工具内部仍走 withObservationPolicy，代理不再包装观察，避免双重后观察。
 */
export function createDeferredPhoneTools(handle: PhoneRuntimeHandle): ToolDefinition[] {
  return deferredMetadata.map((metadata): ToolDefinition => ({
    ...metadata,
    executionMode: 'sequential',
    async execute(requestId, params, signal, update, context) {
      let tool: ToolDefinition;
      try {
        tool = await handle.tool(metadata.name, signal);
      } catch (error) {
        signal?.throwIfAborted();
        // 初始化失败是可恢复的 rejected：不终止任务，模型可继续联网或求助。
        const failure = { code: 'phone_unavailable', message: error instanceof Error ? error.message : String(error) };
        return {
          isError: true,
          content: [{ type: 'text' as const, text: `手机不可用：${failure.message}。可先用联网工具完成能完成的部分，或请用户处理手机连接。` }],
          details: { summary: { status: 'rejected', dispatchAttempted: false, error: failure },
            status: 'rejected', dispatchAttempted: false, error: failure },
        };
      }
      return tool.execute(requestId, params, signal, update, context);
    },
  }));
}

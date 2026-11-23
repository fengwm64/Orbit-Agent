import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { PhoneActionQueue } from '../devices/phone-action-queue.js';
import { createPhoneActionTools } from '../tools/phone-actions.js';
import { createPhoneAppTools } from '../tools/phone-apps.js';
import { createPhoneObserveTools } from '../tools/phone-observe.js';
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

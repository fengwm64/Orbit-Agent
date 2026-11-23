import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { harnessConfig } from '../app/harness-config.js';
import { createAgentWaitTool } from '../tools/agent-wait.js';
import { createAskHumanTool, type AskHumanChannel } from '../tools/ask-human.js';
import { withObservationPolicy, type Observe } from '../tools/observed-tool.js';
import type { ObservedToolMetadata } from '../tools/tool-metadata.js';

/** 纯装配：等待与提问声明了观察策略，与手机动作共用同一个组合器。 */
export function createHarnessTools(observe?: Observe, askHuman?: AskHumanChannel): ToolDefinition[] {
  const tools = [createAgentWaitTool(harnessConfig.wait), ...(askHuman ? [createAskHumanTool(askHuman)] : [])];
  if (!observe) return tools;
  return tools.map(tool => withObservationPolicy(tool, (tool as unknown as ObservedToolMetadata).observation, observe));
}

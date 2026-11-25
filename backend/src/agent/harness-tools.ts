import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { harnessConfig } from '../app/harness-config.js';
import { createAgentWaitTool } from '../tools/agent-wait.js';
import { createAskHumanTool, type AskHumanChannel } from '../tools/ask-human.js';
import { withObservationPolicy, type Observe } from '../tools/observed-tool.js';
import type { ObservedToolMetadata } from '../tools/tool-metadata.js';
import { createWebTools } from '../tools/web-search.js';
import type { WebGateway } from '../web/deepseek-web.js';
import { WebBudget } from '../web/budget.js';

export interface HarnessToolDependencies {
  /** 等待/提问后的观察通道；未提供，或本会话尚未使用手机时，不追加观察。 */
  observeAfter?: Observe;
  askHuman?: AskHumanChannel;
  web: WebGateway;
  /** 每会话预算：生产由 prepare-agent 注入并在 beginTask 重置；缺省只用于声明类测试。 */
  budget?: WebBudget;
}

/** 纯装配：等待与提问声明观察策略；联网工具不触碰手机，同轮的独立调用可并行。 */
export function createHarnessTools(deps: HarnessToolDependencies): ToolDefinition[] {
  const tools = [
    createAgentWaitTool(harnessConfig.wait),
    ...(deps.askHuman ? [createAskHumanTool(deps.askHuman)] : []),
    ...createWebTools(deps.web, deps.budget ?? new WebBudget(harnessConfig.web)),
  ];
  if (!deps.observeAfter) return tools;
  const observe = deps.observeAfter;
  return tools.map(tool => {
    const policy = (tool as unknown as ObservedToolMetadata).observation;
    return policy ? withObservationPolicy(tool, policy, observe) : tool;
  });
}

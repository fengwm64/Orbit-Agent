import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { harnessConfig } from '../app/harness-config.js';
import { createAgentWaitTool } from '../tools/agent-wait.js';
import { createAskHumanTool, type AskHumanChannel } from '../tools/ask-human.js';

type ToolExecute = ToolDefinition['execute'];
type AfterObservation = (signal?: AbortSignal) => ReturnType<ToolExecute>;

/** 基础工具执行后追加一次新观察（afterObservation）；观察失败则停止任务。 */
function withAfterObservation(tool: ToolDefinition, afterObservation: AfterObservation): ToolDefinition {
  return { ...tool, async execute(...args: Parameters<ToolExecute>) {
    const result = await tool.execute(...args);
    const summary = JSON.parse(result.content.find(part => part.type === 'text')!.text);
    try {
      const observed = await afterObservation(args[2]);
      const observationText = observed.content.find(part => part.type === 'text');
      const after = observationText?.type === 'text' ? JSON.parse(observationText.text) : null;
      return { ...result,
        content: [{ type: 'text' as const, text: JSON.stringify({ ...summary, afterObservation: after }) },
          ...observed.content.filter(part => part.type !== 'text')],
        details: { ...(observed.details as Record<string, unknown> | undefined), summary: { ...summary, afterObservation: after } } };
    } catch (error) {
      args[2]?.throwIfAborted();
      return { ...result, isError: true, content: [{ type: 'text' as const, text: JSON.stringify({ ...summary, stopTask: true, observationError: String(error) }) }] };
    }
  } };
}

export function createHarnessTools(afterObservation?: AfterObservation, askHuman?: AskHumanChannel) {
  const wait = createAgentWaitTool(harnessConfig.wait);
  const tools = [afterObservation ? withAfterObservation(wait, afterObservation) : wait];
  if (askHuman) {
    const ask = createAskHumanTool(askHuman);
    tools.push(afterObservation ? withAfterObservation(ask, afterObservation) : ask);
  }
  return tools;
}

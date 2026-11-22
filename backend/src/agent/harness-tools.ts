import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { harnessConfig } from '../app/harness-config.js';
import { createAgentWaitTool } from '../tools/agent-wait.js';
import { createAskHumanTool, type AskHumanChannel } from '../tools/ask-human.js';
import { modelObservation } from '../phone-observation/result.js';
import type { UnifiedObservation } from '../phone-observation/runtime.js';

type ToolExecute = ToolDefinition['execute'];
type AfterObservation = (signal?: AbortSignal) => ReturnType<ToolExecute>;
const textOf = (result: { content: ReadonlyArray<{ type: string; text?: string }> }) =>
  result.content.filter(part => part.type === 'text').map(part => part.text ?? '').join('\n');

/** 基础工具执行后追加一次新观察（afterObservation）；观察失败则停止任务。 */
function withAfterObservation(tool: ToolDefinition, afterObservation: AfterObservation): ToolDefinition {
  return { ...tool, async execute(...args: Parameters<ToolExecute>) {
    const result = await tool.execute(...args);
    const summary = (result.details as { summary?: Record<string, unknown> } | undefined)?.summary ?? {};
    try {
      const observed = await afterObservation(args[2]);
      const full = (observed.details as { summary?: UnifiedObservation } | undefined)?.summary;
      const text = [textOf(result), ...(full ? [JSON.stringify(modelObservation(full))] : [])].filter(Boolean).join('\n');
      return { ...result,
        content: [{ type: 'text' as const, text }, ...observed.content.filter(part => part.type !== 'text')],
        details: { ...(observed.details as Record<string, unknown> | undefined), summary: { ...summary, afterObservation: full } } };
    } catch (error) {
      args[2]?.throwIfAborted();
      const observationError = { code: 'capture_failed', message: String(error) };
      return { ...result, isError: true, details: { summary: { ...summary, observationError }, stopTask: true, observationError },
        content: [{ type: 'text' as const, text: `后观察失败，任务已停止：${observationError.message}` }] };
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

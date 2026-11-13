import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { harnessConfig } from '../app/harness-config.js';
import { createAgentWaitTool } from '../tools/agent-wait.js';

export function createHarnessTools(afterWait?: (signal?: AbortSignal) => ReturnType<ToolDefinition['execute']>) {
  const wait = createAgentWaitTool(harnessConfig.wait);
  if (!afterWait) return [wait];
  return [{ ...wait, async execute(...args: Parameters<typeof wait.execute>) {
    const result = await wait.execute(...args);
    try {
      const observed = await afterWait(args[2]);
      const observation = observed.content.find(part => part.type === 'text');
      const summary = JSON.parse(result.content.find(part => part.type === 'text')!.text);
      const afterObservation = observation?.type === 'text' ? JSON.parse(observation.text) : null;
      return { ...result,
        content: [{ type: 'text' as const, text: JSON.stringify({ ...summary, afterObservation }) },
          ...observed.content.filter(part => part.type !== 'text')],
        details: { ...(observed.details as Record<string, unknown> | undefined), summary: { ...summary, afterObservation } } };
    } catch (error) {
      args[2]?.throwIfAborted();
      return { ...result, isError: true, content: [{ type: 'text' as const, text: JSON.stringify({ kind: 'agent_wait',
        stopTask: true, observationError: String(error) }) }] };
    }
  } }];
}

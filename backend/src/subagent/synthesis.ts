import type { AgentSession, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { reportDeliverMarkdownMetadata } from '../tools/report-deliver-markdown.js';

export interface SynthesisScope {
  conversationId: string;
  batchId: string;
  artifactIds: ReadonlySet<string>;
}

const synthesisTools = new Set(['task_status', 'computer_read', 'computer_ls', 'computer_find', 'computer_grep', 'artifact_deliver', reportDeliverMarkdownMetadata.name]);

export const synthesisToolNames = (names: string[]) => names.filter(name => synthesisTools.has(name));

/** Pi persists tool loadout deltas. Limit their request projection to the active report scope. */
export function restrictSynthesisToolHistory(
  messages: Parameters<NonNullable<AgentSession['agent']['transformContext']>>[0], reporting: boolean,
) {
  const allows = (name: string) => reporting ? synthesisTools.has(name) : name !== reportDeliverMarkdownMetadata.name;
  return messages.map(message => {
    if (message.role !== 'system' || (!message.toolsAdded && !message.toolsRemoved)) return message;
    return { ...message, toolsAdded: message.toolsAdded?.filter(tool => allows(tool.name)),
      toolsRemoved: message.toolsRemoved?.filter(tool => allows(tool.name)) };
  });
}

export function guardSynthesisTool(tool: ToolDefinition, conversationId: string, scope: () => SynthesisScope | undefined): ToolDefinition {
  return { ...tool, async execute(id, params, signal, update, context) {
    const report = scope();
    if (report) {
      if (report.conversationId !== conversationId || !synthesisTools.has(tool.name)) {
        throw new Error('自动汇报期间不能调用此工具。');
      }
      if (tool.name === 'artifact_deliver') {
        if (!params || typeof params !== 'object') throw new Error('自动汇报的工件参数无效。');
        const artifactId = (params as { artifactId?: unknown }).artifactId;
        if (typeof artifactId !== 'string' || !report.artifactIds.has(artifactId) ||
            'computerPath' in params || 'browserDownload' in params || 'fileName' in params) {
          throw new Error('自动汇报只可通过 artifactId 原样交付本批已授权工件。');
        }
      }
    }
    return tool.execute(id, params, signal, update, context);
  } };
}

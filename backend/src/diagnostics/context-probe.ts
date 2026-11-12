import type { Message, AssistantMessage, Usage, JsonObject } from '@earendil-works/pi-ai';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { AppConfig } from '../app/config.js';
import { createOrbitSession } from '../agent/create-session.js';
import type { ContextStrategy } from '../agent/context/config.js';
import { writeSessionEvent, type EventWriter } from '../agent/events.js';
import { systemPrompt } from '../agent/system-prompt.js';

export const replayUsage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

export function replayCall(id: string, name: string, args: JsonObject, model: string): AssistantMessage {
  return { role: 'assistant', api: 'openai-responses', provider: 'openai', model, timestamp: 0,
    content: [{ type: 'toolCall', id, name, arguments: args }], usage: replayUsage, stopReason: 'toolUse' };
}

/** 恢复固定消息后由项目自身的 Pi 会话继续；所有可执行工具由探针调用方显式提供。 */
export async function runContextProbe(config: AppConfig, strategy: ContextStrategy, history: Message[],
  tools: ToolDefinition[], signal: AbortSignal, write: EventWriter, stopAfterTool?: string) {
  const agent = await createOrbitSession(config, tools, { contextStrategy: strategy, thinkingLevel: 'off', onDiagnostic: write });
  const abort = () => agent.session.agent.abort();
  const unsubscribe = agent.session.subscribe(event => writeSessionEvent(event, write));
  try {
    signal.throwIfAborted();
    agent.session.sessionManager.appendMessage({ role: 'system', content: systemPrompt, timestamp: 0,
      toolsAdded: tools.map(({ name, description, parameters }) => ({ name, description, parameters })) });
    for (const message of history) agent.session.sessionManager.appendMessage(message);
    agent.session.agent.state.messages = agent.session.sessionManager.buildSessionProjection().messages;
    const previousFinish = agent.session.agent.finishTurn;
    agent.session.agent.finishTurn = async (turn, turnSignal) => {
      if (stopAfterTool && turn.toolResults.some(result => result.toolName === stopAfterTool && !result.isError)) return { action: 'end' };
      const previous = await previousFinish?.(turn, turnSignal);
      return previous || undefined;
    };
    signal.addEventListener('abort', abort, { once: true });
    await agent.session.agent.continue();
    signal.throwIfAborted();
    const last = agent.session.messages.findLast(message => message.role === 'assistant');
    if (last?.role === 'assistant' && ['error', 'aborted'].includes(last.stopReason)) throw new Error(last.errorMessage ?? last.stopReason);
    return { sessionId: agent.session.sessionId,
      finalText: last?.role === 'assistant' ? last.content.filter(part => part.type === 'text').map(part => part.text).join('') : '' };
  } finally {
    signal.removeEventListener('abort', abort);
    unsubscribe();
    await agent.dispose();
  }
}

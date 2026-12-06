import { SessionManager } from '@earendil-works/pi-coding-agent';
import type { TextContent, ImageContent } from '@earendil-works/pi-ai';
import { dirname } from 'node:path';
import { backendDirectory, type AppConfig } from '../app/config.js';
import type { FrozenMemoryPrefix } from '../workspace/conversation-store.js';
import { prepareWorkspaceAgent } from '../workspace/prepare-agent.js';
import { runTask } from '../tasks/run-task.js';
import { sideChatArgs, type SideChatDeltaRedactor } from './events.js';
import type { TaskRun } from './ledger.js';
import type { SubagentInteraction } from './service.js';
import { argsFingerprint, childRunType, childSessionPath, persistedEntries, sideEffectDomain } from './recovery.js';

import { subagentCommandType as commandType } from '../trace/trace-data.js';
export function persistedCommandIds(sqlitePath: string, taskId: string) {
  const ids = new Set<string>();
  for (const entry of persistedEntries(childSessionPath(sqlitePath, taskId), { containing: ['"msgId"'] })) {
    const details = entry.type === 'custom_message' && entry.customType === commandType ? entry.details
      : entry.type === 'message' && entry.message?.role === 'toolResult' && entry.message.toolName === 'ask_human' &&
        !entry.message.isError ? entry.message.details : undefined;
    const msgId = (details as { msgId?: unknown } | undefined)?.msgId;
    if (typeof msgId === 'string') ids.add(msgId);
  }
  return ids;
}

export function createSubagentExecutor(config: AppConfig, options: Parameters<typeof prepareWorkspaceAgent>[1],
  sqlitePath: string, parentMemoryPrefix?: (conversationId: string) => FrozenMemoryPrefix | undefined) {
  return async (run: TaskRun, signal: AbortSignal, progress: (text: string) => void,
    onDispose: (dispose: () => Promise<void>) => void, interaction: SubagentInteraction) => {
    const file = childSessionPath(sqlitePath, run.taskId);
    const manager = SessionManager.open(file, dirname(file), backendDirectory);
    const callFingerprints = new Map<string, string>();
    const skillsIndex = parentMemoryPrefix?.(run.conversationId)?.skillsIndex;
    const agent = await prepareWorkspaceAgent({ ...config, modelId: run.model ?? config.modelId }, {
      ...options, sessionId: run.taskId,
      frozenMemoryPrefix: skillsIndex === undefined ? undefined : { skillsIndex },
      subagent: { capabilities: run.capabilities,
        admitTool: (id, name, args) => interaction.admitTool(name, args, callFingerprints.get(id)) },
      askHuman: interaction.askHuman,
      resourceOwner: { kind: 'subagent', id: run.taskId, runSeq: run.runSeq },
      runPhone: (toolSignal, operation) => interaction.runExclusive('phone', toolSignal, operation),
      runBrowser: (toolSignal, operation) => interaction.runExclusive('browser', toolSignal, operation),
    }, signal, undefined, manager);
    const { session } = agent;
    const { text: cleanText } = interaction;
    let deltaRedactor: SideChatDeltaRedactor | undefined;
    const writeDelta = (messageId: number, delta: string) => {
      if (delta) interaction.write('assistant_delta', { messageId: String(messageId), delta });
    };
    let failure: string | undefined;
    let finalText = '';
    const unsubscribe = session.subscribe(event => {
      switch (event.type) {
        case 'tool_execution_start':
          progress(`正在执行 ${event.toolName}`);
          interaction.write(event.type, { toolCallId: event.toolCallId, tool: event.toolName, args: sideChatArgs(event.args, cleanText) });
          break;
        case 'tool_execution_end': {
          const content: (TextContent | ImageContent)[] = event.result.content ?? [];
          interaction.write(event.type, { toolCallId: event.toolCallId, tool: event.toolName,
            result: cleanText(content.filter(part => part.type === 'text').map(part => part.text).join('\n'), 4096),
            isError: event.isError,
            durationMs: event.durationMs });
          break;
        }
        case 'turn_start':
          interaction.drain();
          progress('正在处理任务');
          break;
        case 'message_start':
          if (event.message.role === 'assistant') deltaRedactor = undefined;
          break;
        case 'message_update':
          if (event.assistantMessageEvent.type === 'text_delta') {
            deltaRedactor ??= interaction.deltaRedactor();
            writeDelta(event.message.timestamp, deltaRedactor.push(event.assistantMessageEvent.delta));
          }
          break;
        case 'message_end':
          if ((event.message.role === 'custom' && event.message.customType === commandType) ||
            (event.message.role === 'toolResult' && event.message.toolName === 'ask_human')) {
            // Pi listeners run before SessionManager appends the event.
            queueMicrotask(interaction.refreshApplied);
          }
          if (event.message.role === 'assistant') {
            // Compare retries against the durable arguments, before Pi coerces them.
            callFingerprints.clear();
            for (const part of event.message.content) {
              if (part.type === 'toolCall' && sideEffectDomain(part.name, part.arguments)) {
                callFingerprints.set(part.id, argsFingerprint(part.arguments));
              }
            }
            if (deltaRedactor) writeDelta(event.message.timestamp, deltaRedactor.flush());
            deltaRedactor = undefined;
            const text = event.message.content.filter(part => part.type === 'text').map(part => part.text).join('');
            const thinking = event.message.content.filter(part => part.type === 'thinking').map(part => part.thinking).join('');
            failure = event.message.stopReason === 'error' || event.message.stopReason === 'aborted'
              ? event.message.errorMessage || `模型响应结束：${event.message.stopReason}` : undefined;
            if (event.message.stopReason === 'stop') finalText = text;
            interaction.write('assistant_message', { messageId: String(event.message.timestamp), text: cleanText(text),
              ...(thinking ? { thinking: cleanText(thinking) } : {}),
              stopReason: event.message.stopReason });
          }
          break;
      }
    });
    const abort = () => { void session.abort(); };
    onDispose(async () => {
      unsubscribe();
      await agent.dispose();
    });
    interaction.attach({
      streaming: () => session.isStreaming,
      clearQueued: () => { session.clearQueue(); },
      async deliver(command, triggerTurn) {
        signal.throwIfAborted();
        if (triggerTurn) signal.addEventListener('abort', abort, { once: true });
        try {
          await session.sendCustomMessage({
            customType: commandType, content: command.text, display: false,
            details: { msgId: command.msgId, source: command.source, mode: command.type },
          }, { deliverAs: command.type === 'steer' ? 'steer' : 'followUp', ...(triggerTurn ? { triggerTurn } : {}) });
        } finally {
          if (triggerTurn) signal.removeEventListener('abort', abort);
        }
        if (triggerTurn) {
          signal.throwIfAborted();
          if (failure) throw new Error(failure);
        }
      },
      finalText: () => finalText,
    });
    agent.beginTask();
    manager.appendCustomEntry(childRunType, { taskId: run.taskId, runSeq: run.runSeq, instruction: run.instruction });
    interaction.write('task_started', { instruction: cleanText(run.instruction) });
    const prompt = [run.instruction, interaction.resumeNotice()].filter(Boolean).join('\n\n');
    const result = await runTask(session, prompt, signal, () => {});
    return result.finalText;
  };
}

import type { AgentSessionEvent, SessionManager } from '@earendil-works/pi-coding-agent';
import { traceText } from '../trace/trace-data.js';
import { redactMemoryText } from './redact.js';

export const memorySignalType = 'orbit_memory_signal';
export type MemoryCategory = 'preference' | 'fact' | 'skill_hint';
export type MemorySignal =
  | { kind: 'candidate_pref'; content: string; category?: MemoryCategory; sourceCallId?: string }
  | { kind: 'remember'; content: string; category?: MemoryCategory; sourceCallId?: string; ref?: string }
  | { kind: 'skill_used'; path: string; sourceCallId?: string }
  | { kind: 'error_recovery'; failedTool: string; error: string; recoveryTool: string; failedCallId: string; recoveryCallId: string };

export function appendMemorySignal(sessionManager: SessionManager, signal: MemorySignal, secrets: readonly string[] = []) {
  const data = Object.fromEntries(Object.entries(signal).map(([key, value]) =>
    [key, key !== 'kind' && key !== 'category' && typeof value === 'string' ? redactMemoryText(value, secrets) : value]));
  return sessionManager.appendCustomEntry(memorySignalType, data);
}

export function createErrorRecoveryTracker(sessionManager: SessionManager, secrets: readonly string[] = [],
  onError?: (error: unknown) => void) {
  let pending: { failedTool: string; failedCallId: string; error: string } | undefined;
  return (event: AgentSessionEvent) => {
    if (event.type === 'agent_end') pending = undefined;
    if (event.type !== 'tool_execution_end') return;
    if (event.isError) {
      pending = { failedTool: event.toolName, failedCallId: event.toolCallId,
        error: traceText(event.result?.content ?? []) || '工具执行失败。' };
    } else if (pending) {
      const signal: MemorySignal = { kind: 'error_recovery', ...pending,
        recoveryTool: event.toolName, recoveryCallId: event.toolCallId };
      pending = undefined;
      queueMicrotask(() => {
        try { appendMemorySignal(sessionManager, signal, secrets); }
        catch (error) { onError?.(error); }
      });
    }
  };
}

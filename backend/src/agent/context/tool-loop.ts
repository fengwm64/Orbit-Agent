import type { ContextMessages } from './evidence.js';

const phoneActions = new Set(['phone_tap', 'phone_scroll', 'phone_drag', 'phone_key', 'phone_input_text', 'phone_open_app']);

const LOOP_MESSAGE = '连续调用相同工具且执行参数相同，可能陷入循环。';

export interface ToolLoopWarning { tool: string; consecutiveCalls: number; message: string }

export interface AppliedToolLoopWarning extends ToolLoopWarning { callId: string }

export interface ToolLoopDetection {
  warnings: ToolLoopWarning[];
  applied: AppliedToolLoopWarning[];
  latestCallId: string;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
  return JSON.stringify(value);
}

/** 从本轮调用历史重算；保留历史已触发过的 callId 提醒，确保后续换参或换轮不回改旧前缀。 */
export function detectToolLoop(messages: ContextMessages, threshold: number): ToolLoopDetection {
  let previous = '', count = 0, latestId = '', latestName = '', latestTriggered: ToolLoopWarning | undefined;
  const applied: AppliedToolLoopWarning[] = [];
  for (const message of messages) {
    if (message.role === 'user') { previous = ''; count = 0; latestId = ''; latestTriggered = undefined; continue; }
    if (message.role !== 'assistant') continue;
    for (const part of message.content) {
      if (part.type !== 'toolCall') continue;
      // 观察绑定变化不影响实际动作；其他参数严格比较。
      const args = phoneActions.has(part.name)
        ? Object.fromEntries(Object.entries(part.arguments).filter(([key]) => key !== 'observationId'))
        : part.arguments;
      const signature = `${part.name}:${canonical(args)}`;
      count = signature === previous ? count + 1 : 1;
      previous = signature;
      latestId = part.id;
      latestName = part.name;
      if (count >= threshold) {
        const warning = { tool: latestName, consecutiveCalls: count, message: LOOP_MESSAGE };
        applied.push({ callId: latestId, ...warning });
        latestTriggered = warning;
      } else {
        latestTriggered = undefined;
      }
    }
  }
  return {
    warnings: latestTriggered ? [latestTriggered] : [],
    applied,
    latestCallId: latestId,
  };
}

/** 注入给模型的循环提醒文本；事件与请求副本共用同一处构造，保证可观测正文与实际注入一致。 */
export function loopWarningText(warning: ToolLoopWarning): string {
  return `循环提醒（${warning.tool}，连续 ${warning.consecutiveCalls} 次）：${warning.message}`;
}

/** 把历史及当前触发的循环警告按 toolCallId 稳定追加到对应 toolResult 的上下文文本中，供模型自查。 */
export function applyToolLoopWarnings(messages: ContextMessages, detection: ToolLoopDetection): ContextMessages {
  if (!detection.applied.length) return messages;
  const byCallId = new Map(detection.applied.map(item => [item.callId, item]));
  return messages.map(message => {
    if (message.role !== 'toolResult') return message;
    const warning = byCallId.get(message.toolCallId);
    return warning ? { ...message, content: [...message.content, { type: 'text' as const, text: loopWarningText(warning) }] } : message;
  });
}

export function warnToolLoop(messages: ContextMessages, threshold: number): ContextMessages {
  return applyToolLoopWarnings(messages, detectToolLoop(messages, threshold));
}

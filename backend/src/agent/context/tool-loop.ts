import type { ContextMessages } from './evidence.js';

const phoneActions = new Set(['phone_tap', 'phone_scroll', 'phone_drag', 'phone_key', 'phone_input_text', 'phone_open_app']);

const LOOP_MESSAGE = '可能陷入循环：连续调用相同工具且执行参数相同。先对照动作原因与最新观察核验实际进展，不要把 completed 当作业务成功。异步任务进行中应等待，不要重复点击进度控件；若无进展，请改变策略或向用户求助。有证据支持的合理重复可以继续。';

export interface ToolLoopWarning { tool: string; consecutiveCalls: number; message: string }

export interface ToolLoopDetection { warnings: ToolLoopWarning[]; latestCallId: string }

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
  return JSON.stringify(value);
}

/** 从本轮调用历史重算，不维护跨任务计数；达到阈值时给出针对最近一次已返回调用的循环警告。 */
export function detectToolLoop(messages: ContextMessages, threshold: number): ToolLoopDetection {
  let previous = '', count = 0, latestId = '', latestName = '';
  for (const message of messages) {
    if (message.role === 'user') { previous = ''; count = 0; latestId = ''; continue; }
    if (message.role !== 'assistant') continue;
    for (const part of message.content) {
      if (part.type !== 'toolCall') continue;
      // 观察绑定与决策文字不影响实际动作；其他工具严格比较全部参数。
      const args = phoneActions.has(part.name)
        ? Object.fromEntries(Object.entries(part.arguments).filter(([key]) => key !== 'observationId' && key !== 'reason'))
        : part.arguments;
      const signature = `${part.name}:${canonical(args)}`;
      count = signature === previous ? count + 1 : 1;
      previous = signature;
      latestId = part.id;
      latestName = part.name;
    }
  }
  if (count < threshold) return { warnings: [], latestCallId: latestId };
  return { warnings: [{ tool: latestName, consecutiveCalls: count, message: LOOP_MESSAGE }], latestCallId: latestId };
}

/** 把检测到的循环警告追加到对应 toolResult 的上下文文本中，供模型自查。 */
export function applyToolLoopWarnings(messages: ContextMessages, detection: ToolLoopDetection): ContextMessages {
  if (!detection.warnings.length) return messages;
  const warning = detection.warnings[0];
  return messages.map(message => message.role === 'toolResult' && message.toolCallId === detection.latestCallId
    ? { ...message, content: [...message.content, { type: 'text' as const, text: JSON.stringify({
      kind: 'tool_loop_warning', tool: warning.tool, consecutiveCalls: warning.consecutiveCalls, message: warning.message,
    }) }] } : message);
}

export function warnToolLoop(messages: ContextMessages, threshold: number): ContextMessages {
  return applyToolLoopWarnings(messages, detectToolLoop(messages, threshold));
}

import type { ContextMessages } from './evidence.js';

const phoneActions = new Set(['phone_tap', 'phone_swipe', 'phone_drag', 'phone_key', 'phone_input_text', 'phone_open_app']);

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
  return JSON.stringify(value);
}

/** 从本轮调用历史重算，不维护跨任务计数；只给最近一次已返回的重复调用加提示。 */
export function warnToolLoop(messages: ContextMessages, threshold: number): ContextMessages {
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
  if (count < threshold) return messages;
  return messages.map(message => message.role === 'toolResult' && message.toolCallId === latestId
    ? { ...message, content: [...message.content, { type: 'text' as const, text: JSON.stringify({
      kind: 'tool_loop_warning', tool: latestName, consecutiveCalls: count,
      message: '可能陷入循环：连续调用相同工具且执行参数相同。先对照动作原因与最新观察核验实际进展，不要把 completed 当作业务成功。异步任务进行中应等待，不要重复点击进度控件；若无进展，请改变策略或向用户求助。有证据支持的合理重复可以继续。',
    }) }] } : message);
}

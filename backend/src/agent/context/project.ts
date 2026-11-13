import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import { jsonObject, type ContextMessages } from './evidence.js';

const changesScreen = new Set(['phone_observe', 'phone_tap', 'phone_swipe', 'phone_drag',
  'phone_input_text', 'phone_key', 'phone_open_app']);
const isObservation = (value: Record<string, unknown> | undefined) => value?.kind === 'phone_observation' ||
  Array.isArray(value?.nodes) || value?.kind === 'screenshot';
const placeholder = { kind: 'observation_placeholder', message: '该观察已被替换；仅完整观察代表最新状态。' };

/** 仅投影请求副本：旧观察原位占位，任务事实与执行结论不搬移、不改写原始录制。 */
export function projectContext(messages: ContextMessages): ContextMessages {
  function visibleObservation(observation: Record<string, unknown>) {
    if (observation.kind !== 'phone_observation') return observation;
    const { components: _components, actionSpace: _actionSpace, ...metadata } = observation;
    return metadata;
  }
  let current = -1, latestTask = -1;
  for (const [index, message] of messages.entries()) {
    if (message.role === 'user') { current = -1; continue; }
    if (message.role !== 'toolResult') continue;
    if (changesScreen.has(message.toolName)) current = -1;
    for (const part of message.content) {
      const value = part.type === 'text' ? jsonObject(part.text) : undefined;
      const after = value?.afterObservation as Record<string, unknown> | undefined;
      const observed = isObservation(value) ? value : isObservation(after) ? after : undefined;
      if (observed) current = index;
      if (value?.kind === 'task_state') latestTask = index;
    }
  }
  // 每次请求只保留最新观察中的一张截图；模型不接触历史图片，也不需要做坐标换算。
  const currentMessage = current >= 0 ? messages[current] : undefined;
  let keptImage = -1;
  if (currentMessage?.role === 'toolResult')
    currentMessage.content.forEach((part, partIndex) => { if (part.type === 'image') keptImage = partIndex; });
  return messages.map((message, index) => {
    if (message.role !== 'toolResult') return message;
    const content = message.content.flatMap<TextContent | ImageContent>((part, partIndex) => {
      if (part.type === 'image') return index === current && partIndex === keptImage ? [part] : [];
      if (part.type !== 'text') return [part];
      const value = jsonObject(part.text);
      if (!value) return [part];
      if (value.kind === 'task_state' && index !== latestTask) return [{ type: 'text', text: JSON.stringify({ kind: 'superseded_task_state' }) }];
      if (index === current) {
        if (value.kind === 'phone_observation')
          return [{ type: 'text', text: JSON.stringify(visibleObservation(value)) }];
        const after = value.afterObservation as Record<string, unknown> | undefined;
        if (after?.kind === 'phone_observation')
          return [{ type: 'text', text: JSON.stringify({ ...value, afterObservation: visibleObservation(after) }) }];
        return [{ type: 'text', text: JSON.stringify(value) }];
      }
      if (isObservation(value)) return [{ type: 'text', text: JSON.stringify(placeholder) }];
      if (isObservation(value.afterObservation as Record<string, unknown> | undefined)) {
        return [{ type: 'text', text: JSON.stringify({ ...value, afterObservation: placeholder }) }];
      }
      return [{ type: 'text', text: JSON.stringify(value) }];
    });
    return { ...message, content };
  });
}

import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import { taskStateOf, type ContextMessages } from './evidence.js';
import { screenObservationOf } from '../../tools/result.js';

const changesScreen = new Set(['phone_observe', 'phone_tap', 'phone_scroll', 'phone_drag',
  'phone_input_text', 'phone_key', 'phone_open_app', 'browser_observe', 'browser_act']);
const observationPlaceholder = '该观察已被替换；仅最新观察代表当前状态。';
const taskPlaceholder = '此前的进度回执已归档。';

/** 仅投影请求副本：结构化状态来自 details，模型文本只负责展示，不再承担协议解析。 */
export function projectContext(messages: ContextMessages): ContextMessages {
  let current = -1, latestTask = -1;
  for (const [index, message] of messages.entries()) {
    if (message.role === 'user') { current = -1; latestTask = -1; continue; }
    if (message.role !== 'toolResult') continue;
    if (changesScreen.has(message.toolName)) current = -1;
    if (screenObservationOf(message)) current = index;
    if (taskStateOf(message)) latestTask = index;
  }
  // 每次请求只保留最新观察中的一张截图；模型不接触历史图片，也不需要做坐标换算。
  const currentMessage = current >= 0 ? messages[current] : undefined;
  let keptImage = -1;
  if (currentMessage?.role === 'toolResult')
    currentMessage.content.forEach((part, partIndex) => { if (part.type === 'image') keptImage = partIndex; });
  return messages.map((message, index) => {
    if (message.role !== 'toolResult') return message;
    if (index !== latestTask && taskStateOf(message))
      return { ...message, content: [{ type: 'text', text: taskPlaceholder }] };
    const content = message.content.flatMap<TextContent | ImageContent>((part, partIndex) => {
      if (part.type === 'image') return index === current && partIndex === keptImage ? [part] : [];
      if (part.type !== 'text') return [part];
      return [{ type: 'text', text: index !== current && screenObservationOf(message) ? observationPlaceholder : part.text }];
    });
    return { ...message, content };
  });
}

import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import { jsonObject, type ContextMessages } from './evidence.js';

const changesScreen = new Set(['phone_observe', 'phone_tap', 'phone_scroll', 'phone_drag',
  'phone_input_text', 'phone_key', 'phone_open_app']);
const isObservation = (value: Record<string, unknown> | undefined) =>
  typeof value?.observationId === 'string' && !!value.image;
const observationPlaceholder = '该观察已被替换；仅最新观察代表当前状态。';
const taskPlaceholder = '该任务清单已被后续提交替换。';
const jsonLines = (text: string) => text.split('\n').map(line => jsonObject(line)).filter(Boolean) as Record<string, unknown>[];
const taskStateOf = (message: ContextMessages[number]) => message.role === 'toolResult' ? message.content
  .flatMap(part => part.type === 'text' ? jsonLines(part.text) : [])
  .find(value => typeof value.objective === 'string' && Array.isArray(value.targets)) : undefined;

/** 仅投影请求副本：旧观察原位占位，任务事实与执行结论不搬移、不改写原始录制。 */
export function projectContext(messages: ContextMessages): ContextMessages {
  let current = -1, latestTask = -1;
  for (const [index, message] of messages.entries()) {
    if (message.role === 'user') { current = -1; continue; }
    if (message.role !== 'toolResult') continue;
    if (changesScreen.has(message.toolName)) current = -1;
    for (const part of message.content) {
      if (part.type !== 'text') continue;
      if (jsonLines(part.text).some(isObservation)) current = index;
    }
    if (message.toolName === 'task_state' && !message.isError && taskStateOf(message)) latestTask = index;
  }
  // 每次请求只保留最新观察中的一张截图；模型不接触历史图片，也不需要做坐标换算。
  const currentMessage = current >= 0 ? messages[current] : undefined;
  let keptImage = -1;
  if (currentMessage?.role === 'toolResult')
    currentMessage.content.forEach((part, partIndex) => { if (part.type === 'image') keptImage = partIndex; });
  return messages.map((message, index) => {
    if (message.role !== 'toolResult') return message;
    if (message.toolName === 'task_state' && index !== latestTask && taskStateOf(message))
      return { ...message, content: [{ type: 'text', text: taskPlaceholder }] };
    const content = message.content.flatMap<TextContent | ImageContent>((part, partIndex) => {
      if (part.type === 'image') return index === current && partIndex === keptImage ? [part] : [];
      if (part.type !== 'text') return [part];
      const text = part.text.split('\n').map(line =>
        isObservation(jsonObject(line)) && index !== current ? observationPlaceholder : line).join('\n');
      return [{ type: 'text', text }];
    });
    return { ...message, content };
  });
}

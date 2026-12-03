import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import { taskStateOf, type ContextMessages } from './evidence.js';
import { screenObservationOf } from '../../tools/result.js';

const changesScreen = new Set(['phone_observe', 'phone_tap', 'phone_scroll', 'phone_drag',
  'phone_input_text', 'phone_key', 'phone_open_app', 'browser_observe', 'browser_act']);
const observationPlaceholder = '该观察已被替换；仅最新观察代表当前状态。';
const taskPlaceholder = '此前的进度回执已归档。';

/** 仅投影请求副本：结构化状态来自 details，模型文本只负责展示，不再承担协议解析。 */
export function projectContext(messages: ContextMessages): ContextMessages {
  // 双轨（N2）：文本占位以「最新屏幕观察」为准（无图的动作/观察文本仍是最新信息，
  // 不被立即占位）；截图以「最近一次含图观察」为准——动作只使文本观察失效
  // （需重新观察确认），不顶掉上一张真实截图；新的用户回合才同时清空双轨。
  // 语义提示：动作后保留的截图对应动作前的画面（可能已过时），坐标动作前
  // 应重新观察获取最新截图（手机侧另有 observationId 门控兜底）。
  let current = -1, currentWithImage = -1, latestTask = -1;
  for (const [index, message] of messages.entries()) {
    if (message.role === 'user') { current = -1; currentWithImage = -1; latestTask = -1; continue; }
    if (message.role !== 'toolResult') continue;
    if (changesScreen.has(message.toolName)) current = -1; // 动作后旧观察文本失效；截图轨不受动作影响
    if (screenObservationOf(message)) {
      current = index;
      if (message.content.some(part => part.type === 'image')) currentWithImage = index;
    }
    if (taskStateOf(message)) latestTask = index;
  }
  // 每次请求只保留最新含图观察中的一张截图；模型不接触历史图片，也不需要做坐标换算。
  const imageMessage = currentWithImage >= 0 ? messages[currentWithImage] : undefined;
  let keptImage = -1;
  if (imageMessage?.role === 'toolResult')
    imageMessage.content.forEach((part, partIndex) => { if (part.type === 'image') keptImage = partIndex; });
  const latestUser = messages.findLastIndex(message => message.role === 'user');
  return messages.map((message, index) => {
    if (message.role === 'user' && index < latestUser && Array.isArray(message.content)) {
      return { ...message, content: message.content.map(part => part.type === 'image'
        ? { type: 'text' as const, text: '此前上传的图片已归档，见附件清单。' } : part) };
    }
    if (message.role !== 'toolResult') return message;
    if (index !== latestTask && taskStateOf(message))
      return { ...message, content: [{ type: 'text', text: taskPlaceholder }] };
    const content = message.content.flatMap<TextContent | ImageContent>((part, partIndex) => {
      if (part.type === 'image') return index === currentWithImage && partIndex === keptImage ? [part] : [];
      if (part.type !== 'text') return [part];
      return [{ type: 'text', text: index !== current && screenObservationOf(message) ? observationPlaceholder : part.text }];
    });
    return { ...message, content };
  });
}

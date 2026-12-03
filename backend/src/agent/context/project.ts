import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import { taskStateOf, type ContextMessages } from './evidence.js';
import { screenObservationOf, summaryOf } from '../../tools/result.js';

const changesScreen = new Set(['phone_observe', 'phone_tap', 'phone_scroll', 'phone_drag',
  'phone_input_text', 'phone_key', 'phone_open_app', 'browser_observe', 'browser_act']);
const observationPlaceholder = '该观察已被替换；仅最新观察代表当前状态。';
const taskPlaceholder = '此前的进度回执已归档。';

/** 未触达页面（如参数被校验拒绝、视口版本拦截）的浏览器错误不使上一帧有效观察失效。 */
function isUnappliedBrowserError(message: Extract<ContextMessages[number], { role: 'toolResult' }>): boolean {
  if (message.toolName !== 'browser_act' && message.toolName !== 'browser_observe') return false;
  if (summaryOf(message).kind === 'browser_tool_error') return true;
  return Boolean(message.isError && !screenObservationOf(message));
}

/** 仅投影请求副本：结构化状态来自 details，模型文本只负责展示，不再承担协议解析。 */
export function projectContext(messages: ContextMessages): ContextMessages {
  // 双轨（N2）+ 命令回执/观察拆轨：
  // - 文本观察轨以「最新屏幕观察」为准；browser_act 拆为「命令结果（Part 0）」与「观察帧（Part 1）」，
  //   旧观察仅替换观察帧，永久保留 eval/get/tab list/wait download 等命令返回值；
  // - 截图轨以「最近一次含图观察」为准，无图动作不顶掉上一张真实截图；
  // - 新的用户回合清空双轨（但 browser_act 的命令回执仍保留，不抹除历史数据结果）。
  let current = -1, currentWithImage = -1, latestTask = -1;
  for (const [index, message] of messages.entries()) {
    if (message.role === 'user') { current = -1; currentWithImage = -1; latestTask = -1; continue; }
    if (message.role !== 'toolResult') continue;
    if (changesScreen.has(message.toolName) && !isUnappliedBrowserError(message)) current = -1;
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
    const isStaleObservation = index !== current && Boolean(screenObservationOf(message));
    const textCount = message.content.filter(part => part.type === 'text').length;
    const preserveCommandOutcome = isStaleObservation && summaryOf(message).kind === 'browser_act' && textCount >= 2;
    let seenText = 0;
    const content = message.content.flatMap<TextContent | ImageContent>((part, partIndex) => {
      if (part.type === 'image') return index === currentWithImage && partIndex === keptImage ? [part] : [];
      if (part.type !== 'text') return [part];
      const textIndex = seenText++;
      if (!isStaleObservation || (preserveCommandOutcome && textIndex === 0)) return [part];
      return [{ type: 'text', text: observationPlaceholder }];
    });
    return { ...message, content };
  });
}

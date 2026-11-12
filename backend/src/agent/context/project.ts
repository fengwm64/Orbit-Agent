import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import type { ContextPolicy } from './config.js';
import { jsonObject, type ContextMessages } from './evidence.js';

const changesScreen = new Set(['phone_click', 'phone_tap', 'phone_swipe', 'phone_drag',
  'phone_input_text', 'phone_key', 'phone_open_app', 'agent_wait']);
const isObservation = (value: Record<string, unknown> | undefined) => value?.kind === 'phone_observation' ||
  Array.isArray(value?.nodes) || value?.kind === 'screenshot';
const placeholder = { kind: 'observation_placeholder', message: '该观察已被替换；仅完整观察代表最新状态。' };

/** 仅投影请求副本：旧观察原位占位，任务事实与执行结论不搬移、不改写原始录制。 */
export function projectContext(messages: ContextMessages, _policy?: ContextPolicy): ContextMessages {
  function visibleObservation(observation: Record<string, unknown>) {
    if (observation.kind !== 'phone_observation') return observation;
    const { components: _components, actionSpace: _actionSpace, ...metadata } = observation;
    return metadata;
  }
  let current = -1, latestTask = -1;
  for (const [index, message] of messages.entries()) {
    if (message.role === 'user') { current = -1; continue; }
    if (message.role !== 'toolResult') continue;
    if (changesScreen.has(message.toolName) || message.toolName === 'phone_observe') current = -1;
    for (const part of message.content) {
      const value = part.type === 'text' ? jsonObject(part.text) : undefined;
      const after = value?.afterObservation as Record<string, unknown> | undefined;
      const observed = isObservation(value) ? value : isObservation(after) ? after : undefined;
      if (observed) current = index;
      if (value?.kind === 'task_state') latestTask = index;
    }
  }
  return messages.map((message, index) => {
    if (message.role !== 'toolResult') return message;
    const content = message.content.flatMap<TextContent | ImageContent>(part => {
      if (part.type === 'image') return index === current ? [part] : [];
      if (part.type !== 'text') return [part];
      const value = jsonObject(part.text);
      if (!value) return [part];
      if (value.kind === 'phone_ui_page') return [{ type: 'text', text: JSON.stringify({ kind: 'ui_page_removed' }) }];
      if (value.kind === 'runtime_gui_context') return [];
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

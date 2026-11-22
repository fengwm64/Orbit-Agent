import type { ScreenshotMetadata } from '@orbit/phone-host';
import type { ContextMessages, TaskState } from '../src/agent/context/evidence.js';

export const task: TaskState = { kind: 'task_state', objective: '把两个图标放入文件夹', acceptance: '文件夹包含 A 和 B',
  targets: [{ key: 'a', label: 'A', status: 'pending', initialBounds: { left: 10, top: 10, right: 30, bottom: 30 } },
    { key: 'b', label: 'B', status: 'pending', initialBounds: { left: 50, top: 10, right: 70, bottom: 30 } }] };
export function observation(id: string) {
  return { kind: 'phone_observation', observationId: id, capturedAt: id, actionable: true,
    stability: 'stable', screenshotAvailable: true, screen: { width: 100, height: 200, rotation: 0 }, image: { width: 100, height: 200 } };
}
/** 模型可见的紧凑观察。 */
export function compact(id: string) {
  return { observationId: id, image: { width: 100, height: 200 }, actionable: true, inputFocusVerified: false, stability: 'stable' };
}
export function result(name: string, id: string, text: unknown, image?: string): ContextMessages[number] {
  return { role: 'toolResult', toolName: name, toolCallId: id, isError: false, timestamp: 0,
    content: [{ type: 'text', text: typeof text === 'string' ? text : JSON.stringify(text) },
      ...(image ? [{ type: 'image' as const, mimeType: 'image/png', data: Buffer.from(image).toString('base64') }] : [])] };
}
export function observed(name: string, id: string, observationId?: string, image?: string): ContextMessages[number] {
  const text = observationId ? `已完成。\n${JSON.stringify(compact(observationId))}` : '已完成。';
  return result(name, id, text, image);
}
export function taskResult(id: string, value: TaskState): ContextMessages[number] {
  const { kind: _kind, ...state } = value;
  return result('task_state', id, JSON.stringify(state));
}
export function shot(id: string, pkg = 'desktop') {
  return result('phone_observe', id, JSON.stringify(compact(id)), id);
}
export function fixture(): ContextMessages {
  return [{ role: 'user', content: '整理图标', timestamp: 0 },
    result('phone_observe', 'first-tree', JSON.stringify(compact('first'))), taskResult('task', task), shot('before'),
    observed('phone_drag', 'drag', 'after'), shot('after')];
}

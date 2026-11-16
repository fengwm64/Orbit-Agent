import type { ScreenshotMetadata } from '@orbit/phone-host';
import type { ContextMessages, TaskState } from '../src/agent/context/evidence.js';

export const task: TaskState = { kind: 'task_state', objective: '把两个图标放入文件夹', acceptance: '文件夹包含 A 和 B',
  targets: [{ key: 'a', label: 'A', status: 'pending', initialBounds: { left: 10, top: 10, right: 30, bottom: 30 } },
    { key: 'b', label: 'B', status: 'pending', initialBounds: { left: 50, top: 10, right: 70, bottom: 30 } }] };
export function observation(id: string) {
  return { kind: 'phone_observation', observationId: id, capturedAt: id, actionable: true,
    stability: 'stable', screenshotAvailable: true, screen: { width: 100, height: 200, rotation: 0 }, image: { width: 100, height: 200 } };
}
export function result(name: string, id: string, value: unknown, image?: string): ContextMessages[number] {
  return { role: 'toolResult', toolName: name, toolCallId: id, isError: false, timestamp: 0,
    content: [{ type: 'text', text: JSON.stringify(value) }, ...(image ? [{ type: 'image' as const, mimeType: 'image/png', data: Buffer.from(image).toString('base64') }] : [])] };
}
export function shot(id: string, pkg = 'desktop') {
  return result('phone_observe', id, observation(id), id);
}
export function fixture(): ContextMessages {
  return [{ role: 'user', content: '整理图标', timestamp: 0 },
    result('phone_observe', 'first-tree', observation('first')), result('task_state', 'task', task), shot('before'),
    result('phone_drag', 'drag', { status: 'completed', dispatchAttempted: true, afterObservation: observation('after') }),
    shot('after')];
}

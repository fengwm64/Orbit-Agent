import type { TaskState } from '../src/tools/task-state.js';
import type { ContextMessages } from '../src/agent/context/evidence.js';
import { observationText } from '../src/tools/result.js';

export const task: TaskState = { kind: 'task_snapshot', revision: 1, objective: '把两个图标放入文件夹',
  steps: [{ id: 'a', title: '整理图标', status: 'in_progress' }, { id: 'verify', title: '核验文件夹', status: 'pending' }] };
export function observation(id: string) {
  return { kind: 'phone_observation', observationId: id, capturedAt: id, actionable: true, inputFocusVerified: false,
    stability: 'stable', screenshotAvailable: true, summary: '当前手机截图',
    screen: { width: 100, height: 200, rotation: 0 }, image: { width: 100, height: 200 } };
}
export function result(name: string, id: string, text: unknown, image?: string, details?: unknown): ContextMessages[number] {
  return { role: 'toolResult', toolName: name, toolCallId: id, isError: false, timestamp: 0,
    content: [{ type: 'text', text: typeof text === 'string' ? text : JSON.stringify(text) },
      ...(image ? [{ type: 'image' as const, mimeType: 'image/png', data: Buffer.from(image).toString('base64') }] : [])],
    details: details as never };
}
export function observed(name: string, id: string, observationId?: string, image?: string): ContextMessages[number] {
  const full = observationId ? observation(observationId) : undefined;
  const text = full ? `设备动作：已提交（请用新观察核验任务效果）。\n${observationText(full as never)}` : '设备动作：已提交（请用新观察核验任务效果）。';
  return result(name, id, text, image, { summary: { status: 'completed', ...(full ? { afterObservation: full } : {}) } });
}
export function taskResult(id: string, value: TaskState): ContextMessages[number] {
  return result(value.revision === 1 ? 'task_plan' : 'task_progress', id, `当前任务：${value.objective}`, undefined, { summary: value });
}
export function shot(id: string, pkg = 'desktop') {
  const full = observation(id);
  return result('phone_observe', id, observationText(full as never), id, { summary: full });
}
export function fixture(): ContextMessages {
  return [{ role: 'user', content: '整理图标', timestamp: 0 },
    result('phone_observe', 'first-tree', observationText(observation('first') as never), undefined, { summary: observation('first') }),
    taskResult('task', task), shot('before'), observed('phone_drag', 'drag', 'after'), shot('after')];
}

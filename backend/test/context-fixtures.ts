import type { PhoneObservation, ScreenshotMetadata } from '@orbit/phone-host';
import type { ContextMessages, TaskState } from '../src/agent/context/evidence.js';

export const task: TaskState = { kind: 'task_state', objective: '把两个图标放入文件夹', acceptance: '文件夹包含 A 和 B',
  targets: [{ key: 'a', label: 'A', status: 'pending', initialBounds: { left: 10, top: 10, right: 30, bottom: 30 } },
    { key: 'b', label: 'B', status: 'pending', initialBounds: { left: 50, top: 10, right: 70, bottom: 30 } }] };
export function tree(id: string, pkg = 'desktop'): PhoneObservation {
  return { protocolVersion: 1, sessionEpoch: 'epoch', snapshotId: id, windowId: 1, packageName: pkg,
    capturedAt: id, contentVersion: 1, captureMs: 1, screen: { width: 100, height: 200, rotation: 0 },
    visitedNodes: 2, truncated: false, actionable: true,
    nodes: task.targets.map((target, index) => ({ nodeId: 'n' + index, parentId: null, className: 'Icon', resourceId: null,
      text: target.label, description: null, bounds: target.initialBounds!, enabled: true, clickable: true,
      editable: false, scrollable: false, checkable: false, checked: false, password: false })) };
}
export function result(name: string, id: string, value: unknown, image?: string): ContextMessages[number] {
  return { role: 'toolResult', toolName: name, toolCallId: id, isError: false, timestamp: 0,
    content: [{ type: 'text', text: JSON.stringify(value) }, ...(image ? [{ type: 'image' as const, mimeType: 'image/png', data: Buffer.from(image).toString('base64') }] : [])] };
}
export function shot(id: string, pkg = 'desktop') {
  const metadata: ScreenshotMetadata = { protocolVersion: 1, sessionEpoch: 'epoch', snapshotId: id, kind: 'screenshot',
    packageName: pkg, windowId: 1, actionable: true, capturedAt: id, capturedUptimeMs: 0, captureMs: 1, processingMs: 1,
    scope: 'display', mimeType: 'image/png', byteLength: id.length,
    screen: { width: 100, height: 200, rotation: 0 }, image: { width: 100, height: 200 }, imageToScreen: { scaleX: 1, scaleY: 1 } };
  return result('phone_screenshot', id, metadata, id);
}
export function fixture(): ContextMessages {
  return [{ role: 'user', content: '整理图标', timestamp: 0 },
    result('phone_observe', 'first-tree', tree('first-tree')), result('task_state', 'task', task), shot('before'),
    result('phone_drag', 'drag', { status: 'completed', dispatchAttempted: true, afterObservation: tree('after-tree') }),
    shot('after')];
}

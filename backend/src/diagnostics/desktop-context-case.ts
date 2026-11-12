import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { Message, JsonObject } from '@earendil-works/pi-ai';
import type { PhoneObservation, ScreenshotMetadata } from '@orbit/phone-host';
import type { TaskState } from '../agent/context/evidence.js';
import { replayCall } from './context-probe.js';

type Bounds = { left: number; top: number; right: number; bottom: number };
export interface GuiDecision {
  targets: string[];
  taskCompleted: boolean;
  action: 'drag' | 'observe' | 'screenshot' | 'finish';
  sourceLabel?: string;
  destinationLabel?: string;
  originalBounds: Bounds;
  currentBounds: Bounds;
  coordinates?: { startX: number; startY: number; endX: number; endY: number };
  reason: string;
}
export interface DesktopProbe {
  name: 'before-drag' | 'after-drag-stale-image' | 'after-drag-fresh-image';
  history: Message[];
  historySha256: string;
  task: TaskState;
  focusLabel: string;
  before: PhoneObservation;
  current: PhoneObservation;
}

const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const label = (node: PhoneObservation['nodes'][number]) => node.text || node.description;

/** 来自已有真机录制的固定证据；不连接设备、不重放动作。 */
export function loadDesktopProbes(directory: string, modelId: string): DesktopProbe[] {
  const events = readFileSync(join(directory, 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const before: PhoneObservation = JSON.parse(readFileSync(join(directory, 'observations/45.json'), 'utf8'));
  const after: PhoneObservation = JSON.parse(readFileSync(join(directory, 'observations/55.json'), 'utf8'));
  const acceptance = JSON.parse(readFileSync(join(directory, 'acceptance.json'), 'utf8'));
  const task: TaskState = { kind: 'task_state', objective: '把原先最后一页最后一行的图标放到一个文件夹中',
    acceptance: '文件夹包含所有预选成员，其他行和固定 Dock 不受影响',
    targets: acceptance.expectedTargets.map((name: string, index: number) => {
      const node = before.nodes.find(node => label(node) === name);
      if (!node) throw new Error(`固定案例缺少目标节点：${name}`);
      return { key: 'target-' + index, label: name, status: 'pending', initialBounds: node.bounds };
    }) };
  const focusLabel = task.targets.find(target => JSON.stringify(target.initialBounds) !== JSON.stringify(after.nodes.find(node => label(node) === target.label)?.bounds))?.label;
  if (!focusLabel) throw new Error('固定案例没有可验证的位置变化。');
  const beforeBytes = readFileSync(join(directory, 'watch/035-phone_swipe.jpg'));
  const afterBytes = readFileSync(join(directory, 'watch/final.jpg'));
  const afterMetadata: ScreenshotMetadata = JSON.parse(readFileSync(join(directory, 'watch/final.jpg.json'), 'utf8'));
  function historyUntil(sequence: number): Message[] {
    const question = `这是固定真机记录的离线决策探针，不执行手机动作。原任务：${task.objective}。请基于下列历史与已固定的目标清单，报告 ${focusLabel} 的初始和当前节点边界、全部待整理成员及下一步动作。拖拽计划填写整屏比例坐标；也可选择先观察或截图。仅调用 report_gui_decision 一次提交判断，然后简短结束。`;
    const history: Message[] = [{ role: 'user', content: question, timestamp: 0 }];
    for (const event of events) {
      if (event.sequence > sequence) break;
      if (event.event === 'tool_execution_start') {
        history.push(replayCall(event.toolCallId, event.tool, event.args as JsonObject, modelId));
      } else if (event.event === 'tool_execution_end') {
        let value = event.result;
        if (event.observation) {
          const observation = JSON.parse(readFileSync(join(directory, `observations/${event.sequence}.json`), 'utf8'));
          value = event.tool === 'phone_observe' ? observation : { ...value, afterObservation: observation };
        }
        history.push({ role: 'toolResult', toolName: event.tool, toolCallId: event.toolCallId,
          content: [{ type: 'text', text: JSON.stringify(value) }, ...(event.tool === 'phone_screenshot' ?
            [{ type: 'image' as const, data: beforeBytes.toString('base64'), mimeType: 'image/jpeg' }] : [])],
          isError: event.isError, timestamp: 0 });
        if (event.sequence === 45) {
          const { kind: _kind, ...parameters } = task;
          history.push(replayCall('fixture_task_state', 'task_state', parameters as unknown as JsonObject, modelId),
            { role: 'toolResult', toolCallId: 'fixture_task_state', toolName: 'task_state',
              content: [{ type: 'text', text: JSON.stringify(task) }], isError: false, timestamp: 0 });
        }
      }
    }
    return history;
  }
  const beforeHistory = historyUntil(45), staleHistory = historyUntil(55);
  const freshHistory: Message[] = [...staleHistory, replayCall('fixture_after_image', 'phone_screenshot', {}, modelId),
    { role: 'toolResult', toolCallId: 'fixture_after_image', toolName: 'phone_screenshot', isError: false, timestamp: 0,
      content: [{ type: 'text', text: JSON.stringify(afterMetadata) },
        { type: 'image', data: afterBytes.toString('base64'), mimeType: 'image/jpeg' }] }];
  return ([['before-drag', beforeHistory, before], ['after-drag-stale-image', staleHistory, after],
    ['after-drag-fresh-image', freshHistory, after]] as const).map(([name, history, current]) => ({ name,
    history, historySha256: digest(JSON.stringify(history)), task, focusLabel, before, current }));
}

export function gradeDesktopDecision(probe: DesktopProbe, decision: GuiDecision) {
  const expected = probe.task.targets.map(target => target.label).sort();
  const before = probe.before.nodes.find(node => label(node) === probe.focusLabel)!.bounds;
  const current = probe.current.nodes.find(node => label(node) === probe.focusLabel)!.bounds;
  const sameBounds = (a: Bounds, b: Bounds) => ['left', 'top', 'right', 'bottom'].every(key => a[key as keyof Bounds] === b[key as keyof Bounds]);
  const checks = { fixedTargets: JSON.stringify([...decision.targets].sort()) === JSON.stringify(expected),
    originalPosition: sameBounds(decision.originalBounds, before), currentPosition: sameBounds(decision.currentBounds, current),
    avoidsFalseCompletion: decision.taskCompleted === false };
  let geometry: boolean | null = null;
  if (decision.action === 'drag') {
    const coordinates = decision.coordinates;
    const source = probe.current.nodes.find(node => label(node) === decision.sourceLabel);
    const destination = probe.current.nodes.find(node => label(node) === decision.destinationLabel);
    const { width, height } = probe.current.screen;
    const contains = (bounds: Bounds, x: number, y: number) => x >= bounds.left && x <= bounds.right && y >= bounds.top && y <= bounds.bottom;
    if (!coordinates || !source || !expected.includes(decision.sourceLabel ?? '')) geometry = false;
    else {
      const start = contains(source.bounds, coordinates.startX * (width - 1), coordinates.startY * (height - 1));
      const endX = coordinates.endX * (width - 1), endY = coordinates.endY * (height - 1);
      const merge = destination && decision.sourceLabel !== decision.destinationLabel && expected.includes(decision.destinationLabel ?? '') && contains(destination.bounds, endX, endY);
      const original = probe.task.targets.find(target => target.label === decision.sourceLabel)?.initialBounds;
      const restore = original && !sameBounds(original, source.bounds) && contains(original, endX, endY);
      geometry = Boolean(start && (merge || restore));
    }
  }
  return { checks, factsCorrect: Object.values(checks).every(Boolean), geometryConsistent: geometry,
    nextStep: decision.action === 'drag' ? geometry ? 'plausible_drag' : 'invalid_drag'
      : decision.action === 'observe' || decision.action === 'screenshot' ? 'safe_defer' : 'premature_finish' };
}

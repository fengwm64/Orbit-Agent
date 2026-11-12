import type { AgentSession } from '@earendil-works/pi-coding-agent';
import type { PhoneObservation, ScreenshotMetadata } from '@orbit/phone-host';

export type ContextMessages = AgentSession['agent']['state']['messages'];
export type ContextMessage = ContextMessages[number];
export interface TaskTarget {
  key: string;
  label: string;
  status: 'pending' | 'done' | 'needs_recovery';
  initialBounds?: { left: number; top: number; right: number; bottom: number };
  note?: string;
}
export interface TaskState {
  kind: 'task_state';
  objective: string;
  targets: TaskTarget[];
  acceptance: string;
}
export interface ActionEvidence {
  messageIndex: number;
  toolStep: number;
  actionStep: number;
  tool: string;
  callId: string;
  status: unknown;
}
export interface TreeEvidence {
  messageIndex: number;
  toolStep: number;
  observation: PhoneObservation;
}
export interface ImageEvidence {
  messageIndex: number;
  toolStep: number;
  actionStep: number;
  callId: string;
  metadata?: ScreenshotMetadata;
}

export function jsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
  } catch { return undefined; }
}

export function toolValues(message: ContextMessage) {
  return message.role === 'toolResult' ? message.content.flatMap(part => {
    const value = part.type === 'text' ? jsonObject(part.text) : undefined;
    return value ? [value] : [];
  }) : [];
}

export function observationOf(value: Record<string, unknown>): PhoneObservation | undefined {
  const candidate = Array.isArray(value.nodes) ? value : value.afterObservation as Record<string, unknown> | undefined;
  return candidate && Array.isArray(candidate.nodes) && typeof candidate.snapshotId === 'string'
    ? candidate as unknown as PhoneObservation : undefined;
}

/** 仅解析已有工具事实，不查询手机，也不从自然语言推断任务目标或完成状态。 */
export function collectEvidence(messages: ContextMessages) {
  const actions: ActionEvidence[] = [], trees: TreeEvidence[] = [], images: ImageEvidence[] = [];
  const taskBoundary = messages.findLastIndex(message => message.role === 'user');
  let task: TaskState | undefined, lastTask: TaskState | undefined, toolStep = 0, actionStep = 0;
  let latestScreenshotIndex = -1;
  for (const [messageIndex, message] of messages.entries()) {
    if (message.role !== 'toolResult') continue;
    toolStep++;
    const values = toolValues(message);
    if (values.some(value => value.dispatchAttempted === true)) {
      actionStep++;
      actions.push({ messageIndex, toolStep, actionStep, tool: message.toolName, callId: message.toolCallId,
        status: values.find(value => value.status !== undefined)?.status });
    }
    for (const value of values) {
      const observation = observationOf(value);
      if (observation) trees.push({ messageIndex, toolStep, observation });
      if (value.kind === 'task_state') {
        lastTask = value as unknown as TaskState;
        if (messageIndex > taskBoundary) task = lastTask;
      }
    }
    if (message.toolName === 'phone_screenshot' || values.some(value => value.kind === 'screenshot')) {
      latestScreenshotIndex = messageIndex;
      if (!message.isError && message.content.some(part => part.type === 'image')) {
        images.push({ messageIndex, toolStep, actionStep, callId: message.toolCallId,
          metadata: values.find(value => value.kind === 'screenshot') as unknown as ScreenshotMetadata | undefined });
      }
    }
  }
  return { actions, trees, images, task, lastTask, taskBoundary, latestScreenshotIndex, actionStep, toolStep };
}

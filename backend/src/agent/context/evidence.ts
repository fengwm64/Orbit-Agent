import type { AgentSession } from '@earendil-works/pi-coding-agent';

export type ContextMessages = AgentSession['agent']['state']['messages'];
export type ContextMessage = ContextMessages[number];
export interface TaskTarget {
  key: string;
  label: string;
  status: 'pending' | 'in_progress' | 'done' | 'needs_recovery';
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
export interface ImageEvidence {
  messageIndex: number;
  toolStep: number;
  actionStep: number;
  callId: string;
  metadata?: { snapshotId: string; capturedAt?: string };
}

export function jsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
  } catch { return undefined; }
}

export function toolValues(message: ContextMessage) {
  return message.role === 'toolResult' ? message.content.flatMap(part => part.type === 'text'
    ? part.text.split('\n').flatMap(line => {
      const value = jsonObject(line);
      return value ? [value] : [];
    }) : []) : [];
}

/** 仅解析已有工具事实，不查询手机，也不从自然语言推断任务目标或完成状态。 */
export function collectEvidence(messages: ContextMessages) {
  const actions: ActionEvidence[] = [], images: ImageEvidence[] = [];
  const taskBoundary = messages.findLastIndex(message => message.role === 'user');
  let task: TaskState | undefined, lastTask: TaskState | undefined, toolStep = 0, actionStep = 0;
  let latestScreenshotIndex = -1;
  for (const [messageIndex, message] of messages.entries()) {
    if (message.role !== 'toolResult') continue;
    toolStep++;
    const values = toolValues(message);
    if (['phone_tap', 'phone_input_text', 'phone_key', 'phone_open_app', 'phone_scroll', 'phone_drag'].includes(message.toolName)) {
      actionStep++;
      actions.push({ messageIndex, toolStep, actionStep, tool: message.toolName, callId: message.toolCallId,
        status: values.find(value => value.status !== undefined)?.status });
    }
    if (message.toolName === 'task_state') {
      const value = values.find(item => typeof item.objective === 'string' && Array.isArray(item.targets));
      if (value) {
        lastTask = { kind: 'task_state', ...value } as unknown as TaskState;
        if (messageIndex > taskBoundary) task = lastTask;
      }
    }
    // 截图由 phone_observe 或动作工具的 afterObservation 一并返回，按模型可见的 image 部分识别。
    if (message.content.some(part => part.type === 'image')) {
      latestScreenshotIndex = messageIndex;
      if (!message.isError) images.push({ messageIndex, toolStep, actionStep, callId: message.toolCallId,
        metadata: values.flatMap(value => {
          const observation = typeof value.observationId === 'string' ? value : value.afterObservation as Record<string, unknown> | undefined;
          return typeof observation?.observationId === 'string' ? [{ snapshotId: observation.observationId, capturedAt: observation.capturedAt as string | undefined }] : [];
        })[0] });
    }
  }
  return { actions, images, task, lastTask, taskBoundary, latestScreenshotIndex, actionStep, toolStep };
}

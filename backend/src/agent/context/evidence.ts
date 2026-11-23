import type { TaskState } from '../../tools/task-state.js';
import type { AgentSession } from '@earendil-works/pi-coding-agent';
import { observationOf, summaryOf } from '../../tools/result.js';

export type ContextMessages = AgentSession['agent']['state']['messages'];
export type ContextMessage = ContextMessages[number];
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
  metadata?: { snapshotId: string };
}

export function taskStateOf(message: ContextMessage): TaskState | undefined {
  if (message.role !== 'toolResult' || !['task_plan', 'task_progress'].includes(message.toolName) || message.isError) return undefined;
  const summary = summaryOf(message);
  return summary.kind === 'task_snapshot' && typeof summary.objective === 'string' && Array.isArray(summary.steps)
    ? summary as unknown as TaskState : undefined;
}

/** 只读取工具 details 中的结构化事实，不解析模型可见文本。 */
export function collectEvidence(messages: ContextMessages) {
  const actions: ActionEvidence[] = [], images: ImageEvidence[] = [];
  const taskBoundary = messages.findLastIndex(message => message.role === 'user');
  let task: TaskState | undefined, toolStep = 0, actionStep = 0;
  let latestScreenshotIndex = -1;
  for (const [messageIndex, message] of messages.entries()) {
    if (message.role !== 'toolResult') continue;
    toolStep++;
    if (['phone_tap', 'phone_input_text', 'phone_key', 'phone_open_app', 'phone_scroll', 'phone_drag'].includes(message.toolName)) {
      actionStep++;
      actions.push({ messageIndex, toolStep, actionStep, tool: message.toolName, callId: message.toolCallId,
        status: summaryOf(message).status });
    }
    const state = taskStateOf(message);
    if (state && messageIndex > taskBoundary) task = state;
    // 截图由 phone_observe 或动作工具的 afterObservation 一并返回，按模型可见的 image 部分识别。
    if (message.content.some(part => part.type === 'image')) {
      latestScreenshotIndex = messageIndex;
      const observation = observationOf(message);
      if (!message.isError) images.push({ messageIndex, toolStep, actionStep, callId: message.toolCallId,
        metadata: observation ? { snapshotId: observation.observationId } : undefined });
    }
  }
  return { actions, images, task, taskBoundary, latestScreenshotIndex, actionStep, toolStep };
}

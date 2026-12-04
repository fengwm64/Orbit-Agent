import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { ToolMetadata } from './tool-metadata.js';
import type { AsyncTaskSummary, CancelOutcome } from '../subagent/types.js';

const taskId = Type.String({ minLength: 1, description: '派发回执中的子任务 ID。' });

const create = {
  name: 'task_create', label: '派发异步子任务',
  description: '派发可独立完成的后台工作并立即返回回执。完成后会自动汇报；派发后请回复用户。',
  parameters: Type.Object({
    title: Type.String({ minLength: 1, description: '用户能辨认的子任务短标题。' }),
    instruction: Type.String({ minLength: 1, description: '独立执行所需的目标、约束、交付物与核验标准。' }),
    capabilities: Type.Optional(Type.Array(Type.Union([Type.Literal('web'), Type.Literal('computer'), Type.Literal('browser')]), {
      uniqueItems: true, description: '允许的环境能力。省略时开放联网、电脑和浏览器。' })),
  }, { additionalProperties: false }),
} satisfies ToolMetadata;

const status = {
  name: 'task_status', label: '查看异步子任务',
  description: '查看当前会话的后台工作进度、结果与工件。',
  parameters: Type.Object({ taskId: Type.Optional(taskId) }, { additionalProperties: false }),
} satisfies ToolMetadata;

const cancel = {
  name: 'task_cancel', label: '取消异步子任务',
  description: '请求停止当前会话的子任务，并返回请求是否获受理。',
  parameters: Type.Object({
    taskId, reason: Type.Optional(Type.String({ description: '向用户说明取消缘由。' })),
  }, { additionalProperties: false }),
} satisfies ToolMetadata;

export const asyncTaskToolMetadata = [create, status, cancel];

export interface AsyncTaskActions {
  create(input: { title: string; instruction: string; capabilities?: ('web' | 'computer' | 'browser')[] }): AsyncTaskSummary;
  status(taskId?: string): { task: AsyncTaskSummary } | { tasks: AsyncTaskSummary[] };
  cancel(taskId: string, reason?: string): { task: AsyncTaskSummary; outcome: CancelOutcome };
}

function result(value: object, note = '') {
  return { content: [{ type: 'text' as const, text: [JSON.stringify(value), note].filter(Boolean).join('\n') }], details: { summary: value } };
}

export function createAsyncTaskTools(actions: AsyncTaskActions): ToolDefinition[] {
  const createTool: ToolDefinition<typeof create.parameters> = { ...create, executionMode: 'sequential',
    async execute(_id, input, signal) {
      signal?.throwIfAborted();
      const { taskId, runSeq, status, title } = actions.create(input);
      return result({ taskId, runSeq, status, title }, '后台结算后会自动汇报。现在继续当前工作或回复用户，无需轮询。');
    } };
  const statusTool: ToolDefinition<typeof status.parameters> = { ...status,
    async execute(_id, input, signal) {
      signal?.throwIfAborted();
      return result(actions.status(input.taskId));
    } };
  const cancelTool: ToolDefinition<typeof cancel.parameters> = { ...cancel, executionMode: 'sequential',
    async execute(_id, input, signal) {
      signal?.throwIfAborted();
      return result(actions.cancel(input.taskId, input.reason));
    } };
  return [createTool, statusTool, cancelTool];
}

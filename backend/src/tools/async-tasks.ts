import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { ToolMetadata } from './tool-metadata.js';
import { isRunSeq, type AsyncTaskCapability, type AsyncTaskGroupSummary, type AsyncTaskSummary, type CancelOutcome, type TaskResumeRejection } from '../subagent/types.js';

const taskId = Type.String({ minLength: 1, description: '派发回执中的子任务 ID。' });
const runSeq = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER,
  description: '从 task_create 或 task_status 回执取得的任务代次。' });

const create = {
  name: 'task_create', label: '派发异步子任务',
  description: '派发可独立完成的后台工作并立即返回回执。完成后会自动汇报；派发后请回复用户。',
  parameters: Type.Object({
    groupId: Type.Optional(Type.String({ minLength: 1, description: '已打开的任务组 ID。' })),
    title: Type.String({ minLength: 1, description: '用户能辨认的子任务短标题。' }),
    instruction: Type.String({ minLength: 1, description: '独立执行所需的目标、约束、交付物与核验标准。' }),
    capabilities: Type.Optional(Type.Array(Type.Union([Type.Literal('web'), Type.Literal('computer'), Type.Literal('browser'), Type.Literal('phone')]), {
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
    taskId, runSeq, reason: Type.Optional(Type.String({ description: '向用户说明取消缘由。' })),
  }, { additionalProperties: false }),
} satisfies ToolMetadata;

const instruction = Type.String({ minLength: 1, description: '新代次需要执行的目标、约束和交付要求。' });

const send = {
  name: 'task_send', label: '给子任务发送消息',
  description: '向当前代次补充指令。steer 在执行中引导方向，follow_up 在当前工作结束后继续处理；受理回执仅确认已登记。',
  parameters: Type.Object({
    taskId, runSeq, mode: Type.Union([Type.Literal('steer'), Type.Literal('follow_up')]), text: Type.String({ minLength: 1 }),
  }, { additionalProperties: false }),
} satisfies ToolMetadata;

const resume = {
  name: 'task_resume', label: '续跑子任务',
  description: '在已结束的子任务上下文中开始新代次并立即返回回执。',
  parameters: Type.Object({ taskId, runSeq, instruction }, { additionalProperties: false }),
} satisfies ToolMetadata;

const group = {
  name: 'task_group', label: '管理子任务组',
  description: '用 open 创建组，派发任务时传入 groupId。派发齐备后用 seal 封组，所有成员结束时统一汇报。',
  parameters: Type.Object({
    action: Type.Union([Type.Literal('open'), Type.Literal('seal')]),
    title: Type.Optional(Type.String({ minLength: 1 })),
    groupId: Type.Optional(Type.String({ minLength: 1 })),
  }, { additionalProperties: false }),
} satisfies ToolMetadata;

export const asyncTaskToolMetadata = [create, status, cancel, send, resume, group];

export interface AsyncTaskActions {
  create(input: { title: string; instruction: string; groupId?: string; capabilities?: AsyncTaskCapability[] }): AsyncTaskSummary;
  status(taskId?: string): { task: AsyncTaskSummary } | { tasks: AsyncTaskSummary[] };
  send(taskId: string, mode: 'steer' | 'follow_up', text: string, runSeq: number): object;
  resume(taskId: string, instruction: string, runSeq: number): AsyncTaskSummary | TaskResumeRejection;
  group(input: { action: 'open' | 'seal'; groupId?: string; title?: string }): AsyncTaskGroupSummary;
  cancel(taskId: string, runSeq: number, reason?: string): { task: AsyncTaskSummary; outcome: CancelOutcome; message?: string };
}

function result(value: object, note = '') {
  return { content: [{ type: 'text' as const, text: [JSON.stringify(value), note].filter(Boolean).join('\n') }], details: { summary: value } };
}

function prepareRunArguments<T>(args: unknown): T {
  // Pi coerces schema inputs during validation, including truncating fractional integers.
  if (!isRunSeq((args as { runSeq?: unknown } | null | undefined)?.runSeq)) {
    throw new Error('runSeq 必须为正整数。');
  }
  return args as T;
}

export function createAsyncTaskTools(actions: AsyncTaskActions): ToolDefinition[] {
  const createTool: ToolDefinition<typeof create.parameters> = { ...create, executionMode: 'sequential',
    async execute(_id, input, signal) {
      signal?.throwIfAborted();
      const { taskId, runSeq, status, title } = actions.create(input);
      return result({ taskId, runSeq, status, title },
        `后台结算后会自动汇报。现在继续当前工作或回复用户，无需轮询。回复中用 [子任务名](#subagent-${taskId}) 引用这个子任务。`);
    } };
  const statusTool: ToolDefinition<typeof status.parameters> = { ...status,
    async execute(_id, input, signal) {
      signal?.throwIfAborted();
      return result(actions.status(input.taskId));
    } };
  const cancelTool: ToolDefinition<typeof cancel.parameters> = { ...cancel, executionMode: 'sequential',
    prepareArguments: prepareRunArguments,
    async execute(_id, input, signal) {
      signal?.throwIfAborted();
      return result(actions.cancel(input.taskId, input.runSeq, input.reason));
    } };
  const sendTool: ToolDefinition<typeof send.parameters> = { ...send, executionMode: 'sequential',
    prepareArguments: prepareRunArguments,
    async execute(_id, input, signal) {
      signal?.throwIfAborted();
      return result(actions.send(input.taskId, input.mode, input.text, input.runSeq));
    } };
  const resumeTool: ToolDefinition<typeof resume.parameters> = { ...resume, executionMode: 'sequential',
    prepareArguments: prepareRunArguments,
    async execute(_id, input, signal) {
      signal?.throwIfAborted();
      const task = actions.resume(input.taskId, input.instruction, input.runSeq);
      if ('reason' in task) return result(task);
      return result({ taskId: task.taskId, runSeq: task.runSeq, status: task.status });
    } };
  const groupTool: ToolDefinition<typeof group.parameters> = { ...group, executionMode: 'sequential',
    async execute(_id, input, signal) {
      signal?.throwIfAborted();
      return result(actions.group(input));
    } };
  return [createTool, statusTool, cancelTool, sendTool, resumeTool, groupTool];
}

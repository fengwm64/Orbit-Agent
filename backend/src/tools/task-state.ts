import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { ToolMetadata } from './tool-metadata.js';

export interface TaskStep {
  id: string;
  title: string;
  status: 'pending' | 'in_progress' | 'done' | 'blocked';
  evidence?: string;
}
export interface TaskState {
  kind: 'task_snapshot';
  revision: number;
  objective: string;
  steps: TaskStep[];
}

const planParameters = Type.Object({
  objective: Type.String({ minLength: 1, maxLength: 300, description: '用户希望达成的结果。' }),
  steps: Type.Array(Type.Object({
    id: Type.String({ minLength: 1, maxLength: 80, description: '当前计划内唯一且稳定的步骤 ID。' }),
    title: Type.String({ minLength: 1, maxLength: 300, description: '一句可核验的步骤结果，不含坐标或操作日志。' }),
    status: Type.Optional(Type.Union([
      Type.Literal('done'), Type.Literal('in_progress'), Type.Literal('blocked'), Type.Literal('pending'),
    ], { description: '已有进度。已核验的连续前置步骤可标为 done，首个未完成步骤可标为 in_progress 或 blocked，其余保持 pending。省略时自动推进到首个未完成步骤。' })),
    evidence: Type.Optional(Type.String({ minLength: 1, maxLength: 300, description: '已有的简短核验事实与来源，或具体受阻原因。' })),
  }, { additionalProperties: false }), { minItems: 2, maxItems: 30, description: '按执行顺序排列的步骤。' }),
}, { additionalProperties: false });
const progressParameters = Type.Object({
  stepId: Type.String({ minLength: 1, maxLength: 80, description: '计划或进度回执给出的当前步骤 ID。' }),
  status: Type.Union([Type.Literal('done'), Type.Literal('blocked')], {
    description: 'done 表示已用最新观察核验完成，blocked 表示受阻。' }),
  evidence: Type.String({ minLength: 1, maxLength: 300, description: '一条简短的核验事实与来源，或具体受阻原因。' }),
}, { additionalProperties: false });

export const taskPlanMetadata = {
  name: 'task_plan', label: '创建任务计划', parameters: planParameters,
  description: '建立有序计划，可带入已有进度，并返回当前步骤。再次调用会替换原计划，仅在确需重新规划时使用。',
} satisfies ToolMetadata;
export const taskProgressMetadata = {
  name: 'task_progress', label: '报告步骤进度', parameters: progressParameters,
  description: '记录步骤结果。完成后推进并返回下一步，受阻时停在原步骤。',
} satisfies ToolMetadata;

function stateResult(state: TaskState, text: string) {
  return { content: [{ type: 'text' as const, text }], details: { summary: structuredClone(state) } };
}

const stepText = (step: Pick<TaskStep, 'id' | 'title'>) => `${step.title}（${step.id}）`;

/** Harness 持有完整任务状态；模型只创建计划和报告当前步骤结果。 */
export class TaskTracker {
  private state?: TaskState;
  reset() { this.state = undefined; }
  plan(objective: string, steps: (Omit<TaskStep, 'status'> & { status?: TaskStep['status'] })[]) {
    if (new Set(steps.map(step => step.id)).size !== steps.length) throw new Error('步骤 id 必须唯一。');
    const currentIndex = steps.findIndex(step => step.status !== 'done');
    const initialized = steps.map((step, index): TaskStep => {
      if (currentIndex < 0 || index < currentIndex) return { ...step, status: 'done' };
      if (index === currentIndex) return { ...step, status: step.status === 'blocked' ? 'blocked' : 'in_progress' };
      if (step.status && step.status !== 'pending') {
        throw new Error(`只有当前步骤可标为进行中或受阻，只有其前置步骤可标为完成：${stepText(steps[currentIndex])}。`);
      }
      return { ...step, status: 'pending' };
    });
    this.state = { kind: 'task_snapshot', revision: (this.state?.revision ?? 0) + 1, objective,
      steps: initialized };
    const current = initialized[currentIndex];
    const status = current
      ? `${current.status === 'blocked' ? '当前受阻' : '当前'}：${stepText(current)}`
      : '全部步骤已记录为完成。';
    return stateResult(this.state, `计划已建立（${steps.length} 步）。${status}`);
  }
  progress(stepId: string, status: 'done' | 'blocked', evidence: string) {
    const state = this.state;
    if (!state) throw new Error('请先用 task_plan 创建计划。');
    const step = state.steps.find(step => step.status !== 'done');
    if (!step) throw new Error('计划已完成，没有可更新的步骤。');
    if (step.id !== stepId) throw new Error(`只能更新当前步骤：${stepText(step)}。`);
    step.status = status;
    step.evidence = evidence;
    state.revision++;
    if (status === 'blocked') return stateResult(state, `步骤受阻：${stepText(step)}。解决后继续核验同一步骤。`);
    const next = state.steps.find(step => step.status === 'pending');
    if (next) next.status = 'in_progress';
    const text = next ? `步骤已完成：${step.title}\n下一步：${stepText(next)}`
      : `步骤已完成：${step.title}\n全部步骤已记录为完成。`;
    return stateResult(state, text);
  }
  tools(): ToolDefinition[] {
    const plan: ToolDefinition<typeof planParameters> = {
      ...taskPlanMetadata, executionMode: 'sequential',
      execute: async (_id, { objective, steps }) => this.plan(objective, steps),
    };
    const progress: ToolDefinition<typeof progressParameters> = {
      ...taskProgressMetadata, executionMode: 'sequential',
      execute: async (_id, { stepId, status, evidence }) => this.progress(stepId, status, evidence),
    };
    return [plan, progress];
  }
}

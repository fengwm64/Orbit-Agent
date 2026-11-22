import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

const bounds = Type.Object({
  left: Type.Number(), top: Type.Number(), right: Type.Number(), bottom: Type.Number(),
}, { additionalProperties: false });
const parameters = Type.Object({
  objective: Type.String({ minLength: 1, description: '当前用户任务的目标。' }),
  targets: Type.Array(Type.Object({
    key: Type.String({ minLength: 1, description: '任务内稳定标识，移动、翻页后不改变。' }),
    label: Type.String({ minLength: 1, description: '已观察到的目标名称或可辨识描述。' }),
    status: Type.Union([
      Type.Literal('pending'),
      Type.Literal('in_progress'),
      Type.Literal('done'),
      Type.Literal('needs_recovery'),
    ], { description: '步骤状态：尚未开始、正在执行、已核验完成或需要恢复。' }),
    initialBounds: Type.Optional(bounds),
    note: Type.Optional(Type.String({ description: '已核验的事实与来源、待确认问题，以及后续步骤需要保留的信息。' })),
  }, { additionalProperties: false })),
  acceptance: Type.String({ minLength: 1, description: '如何从实际界面核验本任务完成，例如文件夹包含全部预选成员。' }),
}, { additionalProperties: false });

export const taskStateTool: ToolDefinition<typeof parameters> = {
  name: 'task_state', label: '记录任务清单', executionMode: 'sequential', parameters,
  description: '记录或更新本轮任务的完整有序步骤、目标位置、进度与验收条件，不操作手机。两个及以上步骤时，在第一次设备动作前提交清单；执行中把当前步骤标为 in_progress，每次核验后更新为 done 或 needs_recovery，再进入下一步。多个对象的任务在动作前固定清单，界面变化不重新定义目标。',
  async execute(_id, parameters) {
    if (new Set(parameters.targets.map(target => target.key)).size !== parameters.targets.length) throw new Error('任务目标 key 必须唯一。');
    const value = { kind: 'task_state', ...parameters };
    return { content: [{ type: 'text', text: JSON.stringify(value) }], details: { summary: value } };
  },
};

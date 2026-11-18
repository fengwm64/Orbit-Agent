import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

const bounds = Type.Object({
  left: Type.Number(), top: Type.Number(), right: Type.Number(), bottom: Type.Number(),
}, { additionalProperties: false });
const parameters = Type.Object({
  objective: Type.String({ minLength: 1, description: '当前用户任务的目标；不是当前页面的描述。' }),
  targets: Type.Array(Type.Object({
    key: Type.String({ minLength: 1, description: '任务内稳定标识，移动、翻页后不改变。' }),
    label: Type.String({ minLength: 1, description: '已观察到的目标名称或可辨识描述，不编造。' }),
    status: Type.Union([
      Type.Literal('pending'),
      Type.Literal('in_progress'),
      Type.Literal('done'),
      Type.Literal('needs_recovery'),
    ], { description: '步骤状态：尚未开始、正在执行、已核验完成或需要恢复。' }),
    initialBounds: Type.Optional(bounds),
    note: Type.Optional(Type.String({ description: '已核验的进展、研究事实及来源（如帖子标题/作者），或待确认问题。旧观察退出请求前需在这里保留后续任务需要的信息；不把历史位置当当前坐标。' })),
  }, { additionalProperties: false })),
  acceptance: Type.String({ minLength: 1, description: '如何从实际界面核验本任务完成，例如文件夹包含全部预选成员。' }),
}, { additionalProperties: false });

export const taskStateTool: ToolDefinition<typeof parameters> = {
  name: 'task_state', label: '记录任务清单', executionMode: 'sequential', parameters,
  description: '记录或更新本轮任务的完整、有序步骤清单、原位置、实时进度与验收条件。不操作手机，不自动宣判成功。需要两个及以上步骤时，先在第一次设备动作前提交可执行的细粒度步骤（每个目标只做一件可核验的事），随后每完成或阻塞一个步骤就再次提交完整清单：将当前步骤标为 in_progress，核验后标为 done/needs_recovery，再开始下一步。不要等任务结束才一次性把所有步骤标为 done。多个对象的任务在动作前固定清单，后续布局变化不重新定义目标；只根据工具证据更新状态。上下文保留最近清单；旧截图和无障碍正文会退出请求，阅读调研时应在 note 记录已核验的事实、来源与缺失项，不能把未提取的信息当作已记住。',
  async execute(_id, parameters) {
    if (new Set(parameters.targets.map(target => target.key)).size !== parameters.targets.length) throw new Error('任务目标 key 必须唯一。');
    const value = { kind: 'task_state', ...parameters };
    return { content: [{ type: 'text', text: JSON.stringify(value) }], details: { summary: value } };
  },
};

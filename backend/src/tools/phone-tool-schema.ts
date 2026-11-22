import { Type } from 'typebox';

/** 模型可见的观察基准；设备层快照 ID 不暴露给模型。 */
export const observationId = Type.String({ minLength: 1,
  description: '要操作的最新观察 ID，须为 actionable=true。' });

/** 决策记录留在工具调用历史中，不传入设备 RPC。 */
export const actionReason = Type.String({ minLength: 1, pattern: '\\S',
  description: '当前画面事实、执行该动作的原因与预期变化。' });

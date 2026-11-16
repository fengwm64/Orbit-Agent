import { Type } from 'typebox';

/** 模型可见的观察基准；设备层快照 ID 不暴露给模型。 */
export const observationId = Type.String({ minLength: 1,
  description: '最新 actionable=true 观察的 ID；本次动作只对该观察有效，旧观察的坐标与状态不可复用。' });

/** 决策记录留在工具调用历史中，不传入设备 RPC。 */
export const actionReason = Type.String({ minLength: 1, pattern: '\\S',
  description: '简要记录当前观察到的事实、为什么现在执行此动作，以及预期的界面变化；意图不是已完成事实。' });
